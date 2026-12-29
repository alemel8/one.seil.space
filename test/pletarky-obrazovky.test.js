// Zakázka vybrané pletařky na obrazovkách One SEILu: karta Pletařky na detailu
// poptávky (views/pages/accounting/poptavka.ejs a includes/pletarky-zakazka.ejs),
// její data (src/pletarky-karta.js), routy tlačítek (src/routes/poptavky.js),
// řádek Balík zákazníkovi, značka v seznamu poptávek a živnost podle ARES
// (public/js/zivnost.js). Jádro hlídají test/pletarky-postup, -vraceni, -smlouva
// a -kus, dotazy na kartě test/pletarky-karta.test.js.
//
//   A) bez databáze: co karta ukáže a nabídne, co je sbalené, co řeknou
//      potvrzení, formulář, který neprošel, práva a skript živnosti;
//   B) nad databází: data karty u zakázky v každém stavu, a že to, co karta
//      předem slíbí, se po klepnutí opravdu stane;
//   C) proti serveru: každý formulář z karty projde tak, jak na ní je, dvojklik,
//      stará karta, práva a rozsah, seznam poptávek.
//
// Čas je skutečný: den rozhodnutí píše databáze. Server běží bez Resendu,
// e-mail se jen „odešle“; adresu na doméně .invalid odmítne email.js, takže
// výpadek jde vyzkoušet taky. Balík podává falešný web e-shopu na 127.0.0.1
// (test/pomocnici/web-eshopu.js), na ARES ani do Zásilkovny se nechodí. Plánovač
// testovacího serveru drží zarážka jako v test/pletarky-postup.test.js. Jen
// smyšlené údaje na doméně na-miru-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4175 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-obrazovky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import postgres from 'postgres';
import sharp from 'sharp';
import { BASE, PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { fotkyKTestu } from './pomocnici/fotky-kusu.js';
import { PRACE, zakazkyKTestu } from './pomocnici/na-miru.js';
import {
  DILNA, QID, SEIL, alert, dekoduj, detail, formular, formulare, jenKeCteni, karta, kdy, odpovezeny, osl, vKarte,
} from './pomocnici/karta-pletarek.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { hodnotyFormulare, vykresliStranku } from './pomocnici/render.js';
import { drzet } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { NEJISTE, webEshopu } from './pomocnici/web-eshopu.js';
import { JAZYKY } from '../src/routes/poptavky.js';
import { podminkyVCrm, zakazkaNaKarte, znackyPoptavek } from '../src/pletarky-karta.js';
import { DUVODY_VRACENI, DUVODY_VYMENY, moznostiVyberu } from '../src/pletarky-vraceni.js';
import { MAX_DOPLNIT } from '../src/pletarky-kus.js';
import { MAX_PRIZE, nactiZakazky, zpracujZakazky } from '../src/pletarky-postup.js';
import { bezOdmeny } from '../src/pletarky-odmeny.js';
import { prodlouzitNabidku, ulozSouhlas, zapsatDohodu } from '../src/pletarky-smlouva.js';
import { osloveniPoptavky } from '../src/pletarky-rozeslani.js';
import { vybratPletarku } from '../src/pletarky-zakazky.js';
import { sestavRetez } from '../src/navazane-doklady.js';
import { KANALY, STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK } from '../src/poptavky.js';
import { formatujCisloZasilky } from '../src/expedice.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { strankovani } from '../src/strankovani.js';
import { deleteAttachment } from '../src/attachments.js';
import { closeAll } from '../src/db.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;

const CESTA = '/ucetnictvi/poptavky';
const URL_P = `${CESTA}/pop1`;

// ── A) Šablony ─────────────────────────────────────────────────

/** Mezera v částkách je nezlomitelná; v testu na ní nezáleží. */
const mezery = (text) => text.replace(/\u00A0/g, ' ');
/** Text kusu HTML bez značek. */
const jenText = (html) => mezery(dekoduj(html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' '))).replace(/\s+/g, ' ').trim();
const potvrzeni = (f) => mezery(dekoduj(/data-potvrdit="([^"]*)"/.exec(f.html)?.[1] ?? ''));

const KROKY = ['Rezervace', 'Závazně potvrzeno', 'Příze', 'Upleteno', 'Balík', 'Doručeno'];
/** Hotový kus (kusNaKarte()) a dny předání a převzetí (dnyKusu()): pletařka zatím nic neoznámila a obsluha nemá co zapsat. */
const KUS = Object.freeze({ kdy: null, fotky: [], prize: null, upleteno: null, doplnit: null });
const DNY = Object.freeze({ predano: null, prevzato: null, prevzalPodle: null, odmena: null, text: '' });
/** Zakázka vybrané ze zakazkaNaKarte(): vybraná u poptávky, na které ještě nic nestojí. */
const prace = (prepis = {}) => ({
  id: 11, cena: 1500, termin: '2027-01-20', potvrzeno: null, udaje: [], zivnost: false,
  kus: KUS, dny: DNY, kroky: KROKY.map((nazev, i) => ({ nazev, stav: ['hotovo', 'ted'][i] ?? 'ceka' })), tlacitko: null, druhe: null, nejdriv: null,
  vyber: { akce: 'vratit', duvody: DUVODY_VRACENI, varovani: [], varovaniDuvodu: {} },
  dohoda: { poPotvrzeni: false, hned: false }, platiDal: null, potvrzeni: null, bezPotvrzeni: '', ...prepis,
});
/** Krok z dalsiKrok(). */
const krok = (prepis = {}) => ({
  kod: 'nabidka', text: 'Pošlete zákazníkovi nabídku.', naliehave: false, tlacitko: null, poznamka: '', zprava: null, pripominka: null, ...prepis,
});
const PODKLADY = Object.freeze({ prize: 'Merino šedá 100 g × 6', prizeKontrola: false, prizeOd: '2026-12-28', prizeDo: '2027-01-07', terminTesny: false, dobirka: false });

/** Řádek Balík zákazníkovi ze zakazkaNaKarte(): na kus se čeká a na řádku nic udělat nejde. */
const balik = (prepis = {}) => ({
  cislo: '', text: 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.', stitek: false, hlaska: null, misto: null, zapsatCislo: null,
  poslat: null, zkusit: null, napoveda: '', ...prepis,
});

/** Karta s vybranou pletařkou 11. `z` a `k` přepíšou její zakázku a krok, `b` řádek Balík (null = není), zbytek proměnné stránky. */
const vybrana = ({ z = {}, k = {}, b = null, o = {}, pletarky = {}, osloveni = [], ...prepis } = {}) => karta({
  osloveni: [osl(11, 'vybrana', { cena_prace: 900, termin: new Date('2027-01-05T00:00:00Z'), rozhodnuto_at: kdy(5), ...o }), ...osloveni], otazky: [], veHre: [],
  zakazka: { krok: k && krok(k), vybrana: z && prace(z), balik: b && balik(b), hlaskaBaliku: null, pletarky }, smiNastaveniEshopu: true, MAX_PRIZE, MAX_DOPLNIT, ...prepis,
});
const DALSI_MOZNOSTI = '<details class="pop-odpoved" *(?:open)?>\\s*<summary class="btn btn-outline btn-sm">Další možnosti';
/** Rámeček Co teď, pod ním řádky Balík zákazníkovi, Odměna a Hotový kus, a co je pod nimi sbalené v Dalších možnostech. */
const ramecek = (html) => new RegExp(`<div class="pop-co-ted[^"]*">([\\s\\S]*?)(?=<div class="pop-(?:balik|odmena|kus)"|${DALSI_MOZNOSTI}|</section>)`).exec(html)?.[1] ?? '';
const vBaliku = (html) => new RegExp(`<div class="pop-balik" data-balik-zakaznikovi>([\\s\\S]*?)(?=<div class="pop-(?:odmena|kus)"|${DALSI_MOZNOSTI}|</section>)`).exec(html)?.[1] ?? '';
const uOdmeny = (html) => new RegExp(`<div class="pop-odmena" data-odmena>([\\s\\S]*?)(?=<div class="pop-kus"|${DALSI_MOZNOSTI}|</li>|</section>)`).exec(html)?.[1] ?? '';
const uKusu = (html) => new RegExp(`<div class="pop-kus">([\\s\\S]*?)(?=${DALSI_MOZNOSTI}|</section>)`).exec(html)?.[1] ?? '';
const moznosti = (html) => /<summary class="btn btn-outline btn-sm">Další možnosti…<\/summary>([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
const akce = (html) => formulare(html).map((f) => f.akce.replace(`${URL_P}/pletarky/`, '').replace(/#pletarky$/, ''));
/** Akce karty podle toho, kde leží: v rámečku, v řádku Balík a v Dalších možnostech. */
const kdeJe = (k) => [akce(ramecek(k)), akce(vBaliku(k)), akce(moznosti(k))];
/** Zakázka, u které výběr vrátit, vyměnit ani jinak domluvit nejde: na kartě zbude jen to, o co v testu jde. */
const BEZ_VYBERU = { vyber: { akce: null, duvody: {}, varovani: [], varovaniDuvodu: {} }, dohoda: null };

describe('karta Pletařky: zakázka vybrané', () => {
  test('nahoře jméno, cena a termín, které platí teď, pruh kroků a Co teď; zbytek sbalený', async () => {
    const html = await vybrana({ z: { cena: 1800, termin: '2027-02-10' }, o: { jmeno: 'Božena Malá' }, osloveni: [osl(12, 'nevybrana')] });
    const k = vKarte(html);
    const poradi = ['>Božena Malá</a>', '1&nbsp;800', 'class="pop-kroky"', '>Co teď</h3>', 'Pošlete zákazníkovi nabídku.', '>Další možnosti…</summary>', '>Pletařka 12</a>']
      .map((x) => k.replace(/\u00A0/g, '&nbsp;').indexOf(x));
    assert.ok(poradi.every((x, i) => x > (poradi[i - 1] ?? -1)), JSON.stringify(poradi));
    assert.ok(jenText(k).includes('termín 10. 2. 2027') && !jenText(k).includes('900 Kč') && !jenText(k).includes('5. 1. 2027'), 'domluvená změna, ne původní nabídka');
    assert.equal(k.split('Božena Malá</a>').length, 2, 'v seznamu ostatních už není');

    const pruh = /<ol class="pop-kroky"[^>]*>([\s\S]*?)<\/ol>/.exec(k)[1];
    assert.equal(jenText(pruh), 'Rezervace (hotovo) Závazně potvrzeno Příze Upleteno Balík Doručeno');
    assert.match(pruh, /class="pop-krok-ted" aria-current="step">Závazně potvrzeno</);
    assert.equal(pruh.split('aria-current').length, 2);

    assert.match(k, /<details class="pop-odpoved" >\s*<summary class="btn btn-outline btn-sm">Další možnosti/, 'sbalené');
    assert.equal(akce(ramecek(k)).length, 0, 'krok bez tlačítka');
    assert.deepEqual(akce(moznosti(k)), ['11/vratit', '11/dohoda']);
    assert.ok(k.includes('<div class="pop-co-ted">'));
    assert.ok(vKarte(await vybrana({ k: { naliehave: true } })).includes('<div class="pop-co-ted pop-co-ted-hned">'), 'na tahu je obsluha');
  });

  test('hlavní tlačítko je v rámečku a podruhé v Dalších možnostech už ne', async () => {
    const vse = { platiDal: { do: '2027-01-27', hned: false }, potvrzeni: PODKLADY };
    for (const [kod, cesta] of [['dohoda', '11/dohoda'], ['prodlouzit', '11/plati-dal'], ['poslat-potvrzeni', '11/potvrzeni']]) {
      const k = vKarte(await vybrana({ z: { ...vse, tlacitko: kod } }));
      assert.deepEqual(akce(ramecek(k)), [cesta], kod);
      assert.deepEqual(akce(moznosti(k)).sort(), ['11/dohoda', '11/plati-dal', '11/potvrzeni', '11/vratit'].filter((x) => x !== cesta), kod);
      assert.match(ramecek(k), /class="btn btn-primary btn-sm"/, kod);
    }
    const bez = vKarte(await vybrana({ z: vse }));
    assert.deepEqual([akce(ramecek(bez)), akce(moznosti(bez))], [[], ['11/vratit', '11/dohoda', '11/plati-dal', '11/potvrzeni']]);
    // Jen to, co v tu chvíli jde.
    const nic = vKarte(await vybrana({ z: { dohoda: null, vyber: { akce: null, duvody: {}, varovani: [], varovaniDuvodu: {} } } }));
    assert.ok(!nic.includes('Další možnosti') && !akce(nic).length);
  });

  test('tlačítka, která vedou jinam, a posun stavu; bez práva řekne, kdo to udělá', async () => {
    const s = async (kod, prepis = {}) => ramecek(vKarte(await vybrana({ ...prepis, z: { tlacitko: kod, ...prepis.z } })));
    assert.ok((await s('zapsat-souhlas')).includes('<a class="btn btn-primary btn-sm" href="/crm/pletarky/pl11#podminky">Zapsat souhlas z e-mailu</a>'));
    assert.ok((await s('stitek')).includes('<a class="btn btn-primary btn-sm" href="/crm/pletarky/pl11?stitek=POP26-0007#novy-stitek">Vytvořit štítek Zásilkovny</a>'));
    assert.ok((await s('nastaveni')).includes('<a class="btn btn-primary btn-sm" href="/nastaveni/eshopy/2?tab=poptavky">Otevřít nastavení</a>'));
    for (const [kod, veta] of [
      ['zapsat-souhlas', 'Souhlas zapíše ten, kdo má přístup k Pletařkám v CRM.'], ['stitek', 'Štítek vytvoří ten, kdo má přístup k Pletařkám v CRM.'],
      ['nastaveni', 'Odkaz doplní ten, kdo má přístup do Nastavení → Eshopy.'],
    ]) {
      const bez = await s(kod, { smiPletarky: false, smiNastaveniEshopu: false });
      assert.ok(bez.includes(veta) && !bez.includes('<a '), `${kod}: ${bez}`);
    }
    for (const kod of ['zapsat-souhlas', 'stitek']) {
      const smazana = await s(kod, { o: { profil_smazan_at: kdy(6), jmeno: null } });
      assert.ok(!smazana.includes('/crm/pletarky/') && !smazana.includes('kdo má přístup'), 'profil už není, není kam jít');
    }

    const prize = formular(await s('prize-odeslana'), '/prize-odeslana');
    assert.equal(potvrzeni(prize), 'Příze už je na cestě? Stav poptávky se změní na Příze odeslaná.');
    const bezSmlouvy = formular(await s('prize-odeslana', { z: { bezPotvrzeni: 'Závazné potvrzení ještě neodešlo: chybí souhlas pletařky s podmínkami.' } }), '/prize-odeslana');
    assert.equal(potvrzeni(bezSmlouvy), 'Příze už je na cestě? Stav poptávky se změní na Příze odeslaná. Závazné potvrzení ještě neodešlo: chybí souhlas pletařky s podmínkami.');

    const zrusit = formular(await s('zrusit-poptavku'), '/pletarky/zrusit');
    assert.equal(potvrzeni(zrusit), 'Zrušit poptávku POP26-0007? Pletařka Pletařka 11 dostane e-mail, že zakázka končí. Zákazníkovi se nic neposílá.');
    const smlouva = formular(await s('zrusit-poptavku', { z: { potvrzeno: kdy(6) } }), '/pletarky/zrusit');
    assert.equal(potvrzeni(smlouva), 'Zrušit poptávku POP26-0007? Pletařka Pletařka 11 dostane e-mail, že zakázka končí a že jí zaplatíme, co má hotové. Zákazníkovi se nic neposílá.');

    // Krok, který na kartě nemá své tlačítko, ukáže jen větu.
    const vety = vKarte(await vybrana({ k: { kod: 'balik', text: 'Balík nejde podat.' }, z: { tlacitko: 'neznamy-kod' } }));
    assert.ok(ramecek(vety).includes('Balík nejde podat.') && !ramecek(vety).includes('<button'));
  });

  test('vrátit výběr, nebo vyměnit pletařku, nikdy obojí; důvod vybírá obsluha', async () => {
    const vratit = vKarte(await vybrana());
    assert.ok(formular(vratit, '/11/vratit') && !formular(vratit, '/11/vymenit'));
    const vymena = { akce: 'vymenit', duvody: DUVODY_VYMENY, varovani: ['Příze už k ní odešla.', 'Balík s <přízí>.'], varovaniDuvodu: { neozyva: 'Podle podmínek můžete odstoupit až od 4. 2. 2027.' } };
    const k = vKarte(await vybrana({ z: { vyber: vymena } }));
    assert.ok(formular(k, '/11/vymenit') && !formular(k, '/11/vratit'));

    for (const [html, cesta, duvody, veta] of [
      [vratit, '/11/vratit', DUVODY_VRACENI, 'Vrátit výběr pletařky Pletařka 11? Zakázka bude zase volná. Když jste ji vybrali omylem, dostane omluvný e-mail.'],
      [k, '/11/vymenit', DUVODY_VYMENY, 'Vyměnit pletařku Pletařka 11? Zakázka pro ni končí a dostane o tom e-mail. Potom hned vyberte jinou.'],
    ]) {
      const f = formular(html, cesta);
      const volby = [...f.html.matchAll(/<input type="radio" name="duvod" value="([^"]+)" required> ([^<]+)<\/label>/g)].map((m) => [m[1], m[2]]);
      assert.deepEqual(volby, Object.entries(duvody), 'žádný důvod není předem vybraný');
      assert.equal(potvrzeni(f), veta);
    }
    const f = formular(k, '/11/vymenit');
    assert.ok(f.html.includes('Příze už k ní odešla.') && f.html.includes('Balík s &lt;přízí&gt;.'));
    assert.ok(f.html.indexOf('můžete odstoupit až od') > f.html.indexOf('value="neozyva"') && f.html.indexOf('můžete odstoupit až od') < f.html.indexOf('value="dohoda"'),
      'varování je u svého důvodu');
    assert.ok(f.html.includes('Zákazníkovi se nic neposílá a cena pro něj zůstává.') && !formular(vratit, '/11/vratit').html.includes('cena pro něj'));
  });

  test('napsat ostatním jde, jen když jejich nabídky uzavřel tenhle výběr; samo se nezaškrtne', async () => {
    const pole = async (...osloveni) => formular(vKarte(await vybrana({ osloveni })), '/11/vratit');
    const s = await pole(osl(12, 'nevybrana', { rozhodnuto_at: kdy(5) }));
    assert.ok(s.html.includes('<input type="checkbox" name="napsat_ostatnim" value="1"> Napsat ostatním, že je zakázka zase volná</label>'));
    assert.equal(s.hodnoty.napsat_ostatnim, undefined);
    for (const [popis, o] of [['odmítla sama', osl(12, 'odmitla')], ['uzavřená dřív', osl(12, 'nevybrana', { rozhodnuto_at: kdy(1) })]]) {
      assert.ok(!(await pole(o)).html.includes('napsat_ostatnim'), popis);
    }
    assert.ok(!(await pole()).html.includes('napsat_ostatnim'));
  });

  test('jiná cena nebo termín: předvyplněné, co platí, a potvrzení řekne následek', async () => {
    const f = async (dohoda) => formular(vKarte(await vybrana({ z: { cena: 1800, termin: '2027-02-10', dohoda } })), '/11/dohoda#pletarky');
    const pred = await f({ poPotvrzeni: false, hned: false });
    assert.deepEqual(pred.hodnoty, { videna_dohoda: '1800|2027-02-10', cena: '1800', termin: '2027-02-10' });
    assert.equal(potvrzeni(pred), 'Zapsat jinou cenu nebo termín? Nabídka pletařky bude platit dalších 30 dnů.');
    assert.equal(potvrzeni(await f({ poPotvrzeni: false, hned: true })),
      'Zapsat jinou cenu nebo termín? Nabídka pletařky bude platit dalších 30 dnů. Když termín vyjde, odejde jí hned závazné potvrzení a vznikne smlouva.');
    assert.equal(potvrzeni(await f({ poPotvrzeni: true, hned: false })), 'Zapsat jinou cenu nebo termín? Smlouva s pletařkou se tím změní a dostane o tom e-mail.');
    assert.ok(pred.html.includes('>Předá dopravci do</label>') && pred.html.includes('Cena pro zákazníka se nezmění.'));
    assert.match(pred.html, /name="cena"[^>]* min="1" max="100000"[^>]* required/);
    assert.match(pred.html, new RegExp(`name="termin"[^>]* min="${prazskeDatum(new Date())}" required`), 'termín, který už uběhl, nejde vybrat');
  });

  test('nabídka platí dál: dokdy, a když hned vznikne smlouva, řekne to předem', async () => {
    const f = async (hned) => formular(vKarte(await vybrana({ z: { platiDal: { do: '2027-01-27', hned } } })), '/11/plati-dal');
    const veta = 'Platí nabídka pletařky Pletařka 11 dál? Zapište to, jen když vám to sama potvrdila. Nabídka 1 500 Kč s termínem 20. 1. 2027 bude platit do 27. 1. 2027.';
    assert.equal(potvrzeni(await f(false)), veta);
    assert.equal(potvrzeni(await f(true)), `${veta} Hned jí odejde závazné potvrzení a vznikne smlouva.`);
  });

  test('závazné potvrzení ručně: předvyplněná příze i den a jen políčka, která jsou potřeba', async () => {
    const f = async (p = {}) => formular(vKarte(await vybrana({ z: { potvrzeni: { ...PODKLADY, ...p } } })), '/11/potvrzeni#pletarky');
    const cisty = await f();
    assert.deepEqual(cisty.hodnoty, { prize: 'Merino šedá 100 g × 6', prize_do: '2027-01-07' });
    assert.match(cisty.html, /<input type="date" name="prize_do"[^>]*min="2026-12-28" max="2027-01-07" required/);
    assert.match(cisty.html, new RegExp(`name="prize"[^>]*maxlength="${MAX_PRIZE}" required`));
    assert.equal(potvrzeni(cisty), 'Poslat závazné potvrzení? Pletařka Pletařka 11 dostane e-mail a vznikne tím smlouva: 1 500 Kč za práci, předat dopravci do 20. 1. 2027.');
    for (const x of ['termin_overen', 'name="dobirka"', 'Z nabídky nejde poznat', 'name="znovu"', 'name="nalezy"']) assert.ok(!cisty.html.includes(x), x);

    const tesny = await f({ terminTesny: true });
    assert.ok(tesny.html.includes('> Pletařka termín potvrdila</label>') && tesny.hodnoty.termin_overen === undefined, 'zaškrtne ho obsluha');
    const dobirka = await f({ dobirka: true });
    assert.ok(dobirka.html.includes('> Zákazník platí dobírkou</label>') && dobirka.hodnoty.dobirka === undefined);
    const napovedy = ({ html }) => ['V nabídce žádná příze není.', 'Z nabídky nejde poznat, co všechno je příze.', 'Předvyplněné z nabídky pro zákazníka.'].map((x) => html.includes(x));
    assert.deepEqual(napovedy(cisty), [false, false, true]);
    assert.deepEqual(napovedy(await f({ prizeKontrola: true })), [false, true, true]);
    assert.deepEqual(napovedy(await f({ prize: '', prizeKontrola: true })), [true, false, false], 'v prázdném poli není co mazat ani co bylo předvyplněné');
    assert.deepEqual((await f({ prizeDo: null })).hodnoty, { prize: 'Merino šedá 100 g × 6' }, 'příze už odešla: na den se neptá');

    // Potvrzená: žádný formulář, jen poslat totéž znovu.
    const znovu = formular(vKarte(await vybrana({ z: { potvrzeno: kdy(6), dohoda: { poPotvrzeni: true, hned: false } } })), '/11/potvrzeni');
    assert.deepEqual(znovu.hodnoty, { znovu: '1' });
    assert.equal(potvrzeni(znovu), 'Poslat závazné potvrzení znovu? Pletařka dostane stejný e-mail jako poprvé. Když jste potom domluvili jinou cenu nebo termín, bude v něm i to.');
  });

  test('co udělat dřív: věta u kroku, u rozjeté zakázky u poznámky nad ním', async () => {
    const nejdriv = { text: 'Nejdřív ale potřebujete její souhlas s podmínkami.', tlacitko: 'zapsat-souhlas' };
    const naKroku = jenText(ramecek(vKarte(await vybrana({ k: { text: 'Pletařka už nespolupracuje.' }, z: { nejdriv, tlacitko: 'zapsat-souhlas' } }))));
    assert.equal(naKroku, 'Co teď Pletařka už nespolupracuje. Nejdřív ale potřebujete její souhlas s podmínkami. Zapsat souhlas z e-mailu');
    const rozjeta = ramecek(vKarte(await vybrana({ k: { text: 'Pošlete přízi.', poznamka: 'Poslat ho můžete ručně.' }, z: { nejdriv, tlacitko: 'stitek' } })));
    assert.equal(jenText(rozjeta), 'Co teď Poslat ho můžete ručně. Nejdřív ale potřebujete její souhlas s podmínkami. Zapsat souhlas z e-mailu Pošlete přízi. Vytvořit štítek Zásilkovny');
    assert.equal(rozjeta.split('#podminky"').length, 2, 'odkaz na souhlas je jednou');
    const bezPrava = ramecek(vKarte(await vybrana({ k: { text: 'Pošlete přízi.', poznamka: 'Poslat ho můžete ručně.' }, z: { nejdriv, tlacitko: 'stitek' }, smiPletarky: false })));
    assert.ok(bezPrava.includes('potřebujete její souhlas') && !bezPrava.includes('Zapsat souhlas z e-mailu'));
  });

  test('živnost, platnost, podmínky a upozornění u vybrané; po potvrzení čas', async () => {
    const k = vKarte(await vybrana({
      z: { udaje: [{ text: 'Nabídka vypršela 20. 12. 2026', varovani: true }, { text: 'Podmínky odsouhlasila 1. 12. 2026', varovani: false }], zivnost: true },
      o: { potvrzeno_at: kdy(6) }, vetyPletarek: { 11: ['Práce <je> pod cenou.'], 12: ['Cizí věta.'] },
    }));
    assert.ok(k.includes('data-veta-pletarky>Práce &lt;je&gt; pod cenou.</div>') && !k.includes('Cizí věta.'), 'věty k ceně z nabídky');
    assert.ok(k.includes('<li class="pop-pletarky-chyba">Nabídka vypršela 20. 12. 2026</li>') && k.includes('<li class="">Podmínky odsouhlasila 1. 12. 2026</li>'));
    assert.ok(k.includes('<li data-zivnost="11" aria-live="polite" hidden></li>') && k.includes(`data-zivnost-adresa="${URL_P}/pletarky/zivnost"`));
    assert.ok(jenText(k).includes('závazně potvrzeno 6. 12. 2026'));
    for (const udaje of [[], [{ text: 'Nabídka platí do 20. 1. 2027', varovani: false }]]) {
      assert.ok(!vKarte(await vybrana({ z: { udaje } })).includes('data-zivnost="'), 'bez IČO není co ověřovat');
    }
  });

  test('stav poptávky jde změnit i mimo kartu: u pole Stav je upozornění, že závazné potvrzení neodešlo', async () => {
    const VETA = 'Závazné potvrzení ještě neodešlo: chybí souhlas pletařky s podmínkami.';
    const uStavu = (html) => /<select[^>]*name="stav"[\s\S]*?<\/select>([\s\S]{0,300})/.exec(html)[1];
    assert.ok(uStavu(await vybrana({ z: { bezPotvrzeni: VETA } })).includes(VETA));
    for (const html of [await vybrana(), await karta(), await detail()]) assert.ok(!uStavu(html).includes('Závazné potvrzení'));
    // Zrušená z tužky se na nic neptá: co pletařce po závazném potvrzení odejde, je napsané u pole.
    const PO_ZRUSENI = 'Když zvolíte Zrušená, pletařce hned odejde e-mail, že zakázka končí a že jí zaplatíme, co má hotové.';
    assert.ok(uStavu(await vybrana({ z: { potvrzeno: kdy(6) } })).includes(PO_ZRUSENI));
    const bezKarty = await detail({ poptavka: { vyrobni_kroky: false } });
    const hotova = await vybrana({ z: { potvrzeno: kdy(6), kroky: undefined }, k: { kod: 'objednavka-nevyrizena', naliehave: true } });
    for (const html of [await vybrana(), hotova, await karta(), bezKarty]) assert.ok(!uStavu(html).includes('Když zvolíte Zrušená'));
  });

  test('naléhavé Co teď je i nahoře na stránce a vede na kartu; klidné ne', async () => {
    const nahore = (html) => /<div class="hlaska hlaska-varovani" data-co-ted><a href="#pletarky">([^<]*)<\/a><\/div>/.exec(html.slice(0, html.indexOf('<div class="card')))?.[1] ?? null;
    const text = 'Pošlete přízi, ať dorazí do 7. 1. 2027. Přibalte štítek na výrobek.';
    assert.equal(nahore(await vybrana({ k: { text, naliehave: true } })), `Co teď: ${text}`);
    const bezVybrane = { krok: krok({ text, naliehave: true }), vybrana: null, pletarky: {} };
    assert.equal(nahore(await karta({ zakazka: bezVybrane })), `Co teď: ${text}`, 'i když žádná vybraná není');
    for (const html of [await vybrana({ k: { text } }), await karta(), await detail(), await detail({ poptavka: { vyrobni_kroky: false }, zakazka: bezVybrane })]) assert.equal(nahore(html), null);
  });

  test('zodpovězené dotazy vybrané pletařky jsou u její zakázky, cizí ne', async () => {
    const k = vKarte(await vybrana({ otazky: [odpovezeny(1, 11), odpovezeny(2, 12, { odpoved: 'Šest klubek.' })], osloveni: [osl(12, 'nevybrana')], veHre: [11] }));
    const zakazka = /<section class="pop-zakazka"[\s\S]*?<\/section>/.exec(k)[0];
    assert.ok(zakazka.includes('Dlouhý, 62 cm.') && !zakazka.includes('Šest klubek.'));
  });

  test('časy jdou za sebou: výběr před závazným potvrzením, zrušení až po něm', async () => {
    const casy = (html) => [...html.matchAll(/pop-osloveni-casy sekundarni">([^<]*)</g)].map((m) => m[1]);
    const dny = { odpoved_at: kdy(3), potvrzeno_at: kdy(6) };
    assert.deepEqual(casy(vKarte(await vybrana({ o: { ...dny, rozhodnuto_at: kdy(5) } }))),
      ['odesláno 2. 12. 2026 10:00 · odpověď 3. 12. 2026 10:00 · rozhodnuto 5. 12. 2026 10:00 · závazně potvrzeno 6. 12. 2026 10:00']);
    const zrusena = await karta({ osloveni: [osl(11, 'zrusena', { ...dny, rozhodnuto_at: kdy(8) })], otazky: [], veHre: [] });
    assert.deepEqual(casy(vKarte(zrusena)),
      ['odesláno 2. 12. 2026 10:00 · odpověď 3. 12. 2026 10:00 · závazně potvrzeno 6. 12. 2026 10:00 · zrušeno 8. 12. 2026 10:00']);
  });

  test('uzavřená poptávka: jen jméno, cena a termín, žádný krok ani tlačítko', async () => {
    const z = { id: 11, cena: 1800, termin: '2027-02-10', potvrzeno: kdy(6), udaje: [], zivnost: false };
    const k = vKarte(await karta({ poptavka: { stav: 'hotova' }, osloveni: [osl(11, 'vybrana')], otazky: [], veHre: [], zakazka: { krok: null, vybrana: z, pletarky: {} } }));
    assert.ok(jenText(k).includes('1 800 Kč za práci termín 10. 2. 2027'));
    assert.ok(!k.includes('Co teď') && !k.includes('pop-kroky') && !k.includes('Další možnosti') && !akce(k).length);
  });

  test('bez vybrané pletařky je Co teď nahoře na kartě, bez pruhu kroků a dalších možností', async () => {
    const bez = (k, prepis = {}) => karta({ otazky: [], veHre: [], zakazka: { krok: krok(k), vybrana: null, pletarky: {} }, ...prepis });
    const k = vKarte(await bez({ kod: 'bez-pletarky', text: 'Zakázka je zaplacená a nemá pletařku. Vyberte ji.', naliehave: true }));
    assert.ok(k.indexOf('Vyberte ji.') > 0 && k.indexOf('Vyberte ji.') < k.indexOf('pop-pletarky-stav') && k.indexOf('Vyberte ji.') < k.indexOf('>Pletařka 11</a>'));
    assert.ok(!k.includes('class="pop-kroky"') && !k.includes('Další možnosti'));
    const storno = { kod: 'stornovana', text: 'Objednávka je stornovaná. Zrušte i poptávku.', naliehave: true, tlacitko: { kod: 'zrusit-poptavku', text: 'Zrušit poptávku' } };
    assert.equal(potvrzeni(formular(vKarte(await bez(storno)), '/pletarky/zrusit')),
      'Zrušit poptávku POP26-0007? Pletařky, které čekají (2), dostanou e-mail, že zakázka končí. Zákazníkovi se nic neposílá.');
    assert.equal(potvrzeni(formular(vKarte(await bez(storno, { osloveni: [osl(13, 'odmitla')] })), '/pletarky/zrusit')), 'Zrušit poptávku POP26-0007? Zákazníkovi se nic neposílá.');
  });

  test('co napsal člověk, je na stránce escapované', async () => {
    const ZLO = '<img src=x onerror=alert(1)>"\'';
    const html = await vybrana({
      o: { jmeno: ZLO }, k: { text: `Čekáme na doplnění: ${ZLO}`, poznamka: ZLO }, osloveni: [osl(12, 'zrusena', { jmeno: ZLO })], pletarky: { 12: { vratit: true, potvrzeno: true, cekaNaPrizi: true } },
      z: {
        tlacitko: 'poslat-potvrzeni', platiDal: { do: '2027-01-27', hned: true }, potvrzeni: { ...PODKLADY, prize: `</textarea>${ZLO}` }, udaje: [{ text: ZLO, varovani: true }],
        vyber: { akce: 'vymenit', duvody: DUVODY_VYMENY, varovani: [ZLO], varovaniDuvodu: { neozyva: ZLO } },
      },
    });
    assert.ok(!html.includes('<img src=x') && !html.includes('</textarea><img'));
    // Uvozovka z cizího textu by ukončila atribut a potvrzení by se neptalo celé.
    for (const m of vKarte(html).matchAll(/data-potvrdit="([^"]*)"([^>]*)>/g)) assert.match(m[2], /^(?: data-neodeslano| )*$/, m[0].slice(0, 200));
    assert.equal(formular(vKarte(html), '/11/potvrzeni#pletarky').hodnoty.prize, `</textarea>${ZLO}`);
    const zrusit = formular(vKarte(await vybrana({ o: { jmeno: ZLO }, z: { tlacitko: 'zrusit-poptavku' } })), '/pletarky/zrusit');
    assert.ok(potvrzeni(zrusit).includes(`Pletařka ${ZLO} dostane e-mail`) && !zrusit.html.includes('<img'));
  });
});

describe('karta Pletařky: balík zákazníkovi', () => {
  const VIDENO = '11|2026-12-20T09:00:00.000Z';
  const podani = (otazka, prepis = {}) => ({ otazka, videno: VIDENO, nejistyPokus: '', ...prepis });
  const ZAPSAT = { oprava: false, nasledek: 'Pletařce hned odejde e-mail s tímhle číslem.' };
  const MISTO = { id: '12345', nazev: 'Brno, trafika U Lípy' };

  test('řádek je mezi Co teď a Dalšími možnostmi: důvod, výdejní místo; kde balík není, není ani řádek', async () => {
    const k = vKarte(await vybrana({ b: { misto: MISTO } }));
    const poradi = ['class="pop-kroky"', '>Co teď</h3>', '>Balík zákazníkovi</h3>', '>Další možnosti…</summary>'].map((x) => k.indexOf(x));
    assert.ok(poradi.every((x, i) => x > (poradi[i - 1] ?? -1)), JSON.stringify(poradi));
    assert.ok(jenText(vBaliku(k)).startsWith('Balík zákazníkovi Balík se podá, až poptávku přepnete na Poslat zákazníkovi. Výdejní místo: Brno, trafika U Lípy Změnit výdejní místo…'), jenText(vBaliku(k)));
    assert.ok(!vBaliku(k).includes('Číslo zásilky') && !vBaliku(k).includes('/stitek'));
    assert.ok(jenText(vBaliku(vKarte(await vybrana({ b: { misto: { id: '', nazev: '' } } })))).includes('Výdejní místo: zatím žádné Vybrat výdejní místo…'));
    assert.ok(!vKarte(await vybrana()).includes('Balík zákazníkovi'));
  });

  test('číslo zásilky a štítek: odkaz jen u balíku objednávky a vždycky jen jeden', async () => {
    const CISLO = { cislo: 'Z 123 456 7890', text: '' };
    const ODKAZ_STITKU = `<a href="${URL_P}/stitek" target="_blank" rel="noopener">Štítek (PDF)</a>`;
    const sBalikem = vBaliku(vKarte(await vybrana({ b: { ...CISLO, stitek: true } })));
    assert.equal(jenText(sBalikem), 'Balík zákazníkovi Číslo zásilky Z 123 456 7890 · Štítek (PDF)');
    assert.ok(sBalikem.includes(ODKAZ_STITKU));
    assert.equal(jenText(vBaliku(vKarte(await vybrana({ b: CISLO })))), 'Balík zákazníkovi Číslo zásilky Z 123 456 7890', 'zásilku založila obsluha, štítek má u sebe');
    const hlaska = { ton: 'ok', text: 'Balík je podaný, číslo zásilky Z 123 456 7890.', stitek: true };
    const poPodani = vBaliku(vKarte(await vybrana({ b: { ...CISLO, stitek: true, hlaska } })));
    assert.equal(poPodani.split(`${URL_P}/stitek"`).length, 2);
    assert.ok(poPodani.includes(`<a href="${URL_P}/stitek" target="_blank" rel="noopener">Otevřít štítek</a>`) && !poPodani.includes('Štítek (PDF)'));
  });

  test('výsledek podání je v řádku, bez řádku nahoře na kartě; tón podle toho, jak to dopadlo', async () => {
    for (const [ton, role, znak] of [['ok', 'status', '✓'], ['varovani', 'alert', '⚠'], ['chyba', 'alert', '⚠']]) {
      const hlaska = { ton, text: 'Tak to dopadlo.', stitek: false };
      const HLASKA = new RegExp(`<div class="hlaska hlaska-${ton} pop-hlaska" role="${role}" data-balik-hlaska>${znak} Tak to dopadlo\\.</div>`);
      const vRadku = vKarte(await vybrana({ b: { hlaska } }));
      assert.ok(HLASKA.test(vBaliku(vRadku)) && vRadku.split('data-balik-hlaska').length === 2, ton);
      const bez = vKarte(await vybrana({ zakazka: { krok: null, vybrana: null, balik: null, hlaskaBaliku: hlaska, pletarky: {} } }));
      assert.ok(HLASKA.test(bez) && !bez.includes('class="pop-balik"'), ton);
    }
  });

  test('Poslat zákazníkovi a Zkusit znovu: v rámečku, nebo pod ním, nikdy dvakrát; formulář nese, co stránka ukazovala', async () => {
    const cesta = 'poslat-zakaznikovi';
    for (const [klic, kod, popisek, nadpis, mimo] of [
      ['poslat', 'poslat-zakaznikovi', 'Poslat zákazníkovi', 'Poslat kus zákazníkovi?', 2], ['zkusit', 'podat-balik', 'Zkusit znovu', 'Podat balík zákazníkovi?', 1],
    ]) {
      const b = { [klic]: podani('Opravdu "má" jít?', { nejistyPokus: 3 }) };
      const vRamecku = vKarte(await vybrana({ b, z: { ...BEZ_VYBERU, tlacitko: kod } }));
      assert.deepEqual(kdeJe(vRamecku), [[cesta], [], []], kod);
      assert.match(ramecek(vRamecku), /class="btn btn-primary btn-sm"/);
      const jinde = vKarte(await vybrana({ b, z: BEZ_VYBERU }));
      assert.deepEqual(kdeJe(jinde), [0, 1, 2].map((i) => (i === mimo ? [cesta] : [])), kod);
      for (const k of [vRamecku, jinde]) {
        const f = formular(k, `/${cesta}`);
        assert.deepEqual(f.hodnoty, { videno: VIDENO, nejisty_pokus: '3' });
        assert.equal(potvrzeni(f), 'Opravdu "má" jít?');
        assert.ok(f.html.includes(`data-potvrdit-nadpis="${nadpis}"`) && f.html.includes(`>${popisek}</button>`) && f.html.includes('data-dlouhe="Podávám balík…"'), f.html);
      }
    }
    assert.deepEqual(kdeJe(vKarte(await vybrana({ b: {}, z: BEZ_VYBERU }))), [[], [], []], 'co nejde, na kartě není');
  });

  test('zapsat číslo zásilky ručně: v rámečku, nebo v řádku, a potvrzení řekne, co se stane', async () => {
    const vRamecku = vKarte(await vybrana({ b: { zapsatCislo: ZAPSAT }, z: { ...BEZ_VYBERU, tlacitko: 'cislo-zasilky' } }));
    assert.deepEqual(kdeJe(vRamecku), [['cislo-zasilky'], [], []]);
    const k = vKarte(await vybrana({ b: { zapsatCislo: ZAPSAT }, z: BEZ_VYBERU }));
    assert.deepEqual(kdeJe(k), [[], ['cislo-zasilky'], []]);
    const f = formular(k, '/cislo-zasilky#pletarky');
    assert.deepEqual([f.otevreny, f.hodnoty], [false, { cislo: '' }]);
    assert.equal(potvrzeni(f), 'Zapsat číslo zásilky? Pletařce hned odejde e-mail s tímhle číslem.');
    assert.ok(jenText(vBaliku(k)).includes('Zapsat číslo zásilky ručně…'));
    const oprava = vKarte(await vybrana({ b: { zapsatCislo: { oprava: true, nasledek: '' } }, z: BEZ_VYBERU }));
    assert.ok(jenText(vBaliku(oprava)).includes('Opravit číslo zásilky…'));
    assert.equal(potvrzeni(formular(oprava, '/cislo-zasilky#pletarky')).trim(), 'Opravit číslo zásilky?');
  });

  test('výdejní místo: předvyplněné to uložené a potvrzení řekne, že se zákazníkovi nic neposílá', async () => {
    const f = formular(vKarte(await vybrana({ b: { misto: MISTO } })), '/vydejni-misto');
    assert.deepEqual(f.hodnoty, { misto_id: '12345', misto_nazev: 'Brno, trafika U Lípy' });
    assert.equal(potvrzeni(f), 'Změnit výdejní místo? Balík s hotovým kusem pojede tam. Zákazníkovi se nic neposílá, dejte mu vědět sami.');
    assert.match(f.html, /data-vyber-mista data-klic="[^"]+" data-povinne/);
  });

  test('Poslat číslo znovu a Označit jako hotovou: hlavní tlačítko jen v rámečku, potvrzení řekne následek', async () => {
    const b = { cislo: 'Z 123 456 7890', text: '', stitek: true };
    const chyba = vKarte(await vybrana({ b, z: { ...BEZ_VYBERU, cisloZnovu: true, tlacitko: 'poslat-cislo' } }));
    assert.deepEqual(kdeJe(chyba), [['11/poslat-cislo'], [], []]);
    const poslane = vKarte(await vybrana({ b, z: { ...BEZ_VYBERU, cisloZnovu: true } }));
    assert.deepEqual(kdeJe(poslane), [[], [], ['11/poslat-cislo']]);
    const f = formular(poslane, '/11/poslat-cislo');
    assert.equal(potvrzeni(f), 'Poslat číslo zásilky znovu? Pletařka dostane e-mail s číslem Z 123 456 7890.');
    assert.ok(f.html.includes('data-dlouhe="Posílám…"'), 'štítek se stahuje ze Zásilkovny');
    assert.deepEqual(kdeJe(vKarte(await vybrana({ b, z: BEZ_VYBERU }))), [[], [], []]);

    const hotova = formular(vKarte(await vybrana({ b, z: { ...BEZ_VYBERU, tlacitko: 'hotova' } })), '/pletarky/hotova');
    assert.equal(potvrzeni(hotova), 'Označit zakázku jako hotovou? Pletařce ani zákazníkovi nic neodejde.');
    assert.ok(hotova.html.includes('>Označit jako hotovou</button>'));
  });

  test('uzavřená poptávka a zakázka bez vybrané pletařky mají z balíku jen řádek', async () => {
    const b = balik({ cislo: 'Z 123 456 7890', text: '', stitek: true });
    const hotova = vKarte(await vybrana({ poptavka: { stav: 'hotova' }, k: null, b, z: { kroky: undefined } }));
    assert.ok(vBaliku(hotova).includes('Z 123 456 7890') && !hotova.includes('Co teď') && !hotova.includes('Další možnosti') && !hotova.includes('pop-kroky'));
    const bez = vKarte(await karta({ otazky: [], veHre: [], osloveni: [osl(11, 'zrusena')], zakazka: { krok: null, vybrana: null, balik: b, hlaskaBaliku: null, pletarky: {} } }));
    assert.ok(vBaliku(bez).includes('Z 123 456 7890') && !bez.includes('Další možnosti'));
    const zkusit = vKarte(await karta({
      otazky: [], veHre: [], osloveni: [osl(11, 'zrusena')],
      zakazka: { krok: krok({ tlacitko: { kod: 'podat-balik', text: 'Zkusit znovu' } }), vybrana: null, balik: balik({ zkusit: podani('Je kus upletený?') }), hlaskaBaliku: null, pletarky: {} },
    }));
    assert.deepEqual([akce(ramecek(zkusit)), akce(vBaliku(zkusit))], [['poslat-zakaznikovi'], []], 'balík jde podat, i když pletařka vybraná není');
  });

  test('výběr stavu: co udělá Poslat zákazníkovi, je napsané u pole; formulář nese stav, jaký byl při otevření', async () => {
    const uStavu = (html) => jenText(/<select[^>]*name="stav"[\s\S]*?<\/select>([\s\S]{0,600})/.exec(html)[1]);
    const NAPOVEDA = 'Když zvolíte Poslat zákazníkovi, založí se zásilka na jméno zákazníka a pletařka dostane její číslo.';
    const html = await vybrana({ poptavka: { stav: 'prize_odeslana' }, b: { napoveda: NAPOVEDA }, z: { potvrzeno: kdy(6) } });
    assert.ok(uStavu(html).startsWith(`Když zvolíte Zrušená, pletařce hned odejde e-mail, že zakázka končí a že jí zaplatíme, co má hotové. ${NAPOVEDA}`), uStavu(html));
    assert.ok(!uStavu(await vybrana({ b: {} })).includes('Když zvolíte'));
    const F = 'formPoptavka';
    assert.deepEqual([hodnotyFormulare(html, F).pred_stav, hodnotyFormulare(html, F).stav], ['prize_odeslana', 'prize_odeslana']);
    assert.ok(!('pred_stav' in hodnotyFormulare(await detail({ poptavka: { vyrobni_kroky: false } }), F)), 'jiný e-shop posílá, co posílal');
  });

  test('co je v řádku od lidí a z webu, je escapované', async () => {
    const ZLO = '<img src=x onerror=alert(1)>"\'';
    const html = await vybrana({
      z: { ...BEZ_VYBERU, tlacitko: 'podat-balik' },
      b: {
        cislo: ZLO, text: ZLO, stitek: true, hlaska: { ton: 'chyba', text: ZLO, stitek: false }, misto: { id: '1"2', nazev: ZLO }, napoveda: ZLO,
        zapsatCislo: { oprava: false, nasledek: ZLO }, zkusit: podani(ZLO, { videno: ZLO, nejistyPokus: ZLO }), poslat: podani(ZLO, { videno: ZLO }),
      },
    });
    assert.ok(!html.includes('<img src=x'));
    for (const m of vKarte(html).matchAll(/data-potvrdit="([^"]*)"([^>]*)>/g)) assert.match(m[2], /^(?: data-neodeslano| data-potvrdit-nadpis="[^"]*"| )*$/, m[0].slice(0, 200));
    assert.deepEqual(formulare(vKarte(html)).find((f) => f.akce.endsWith('/poslat-zakaznikovi')).hodnoty, { videno: ZLO, nejisty_pokus: ZLO });
  });

  test('číslo, které neprošlo: formulář otevřený v rámečku i v řádku s tím, co obsluha napsala; když už zapsat nejde, jen ke čtení', async () => {
    const otazka = { co: 'cislo', chyba: 'Tohle není číslo zásilky.', pole: ['cislo'], hodnoty: { cislo: '12 "34"' }, kdo: null, kdy: null };
    for (const tlacitko of ['cislo-zasilky', null]) {
      const k = vKarte(await vybrana({ b: { zapsatCislo: ZAPSAT }, z: { tlacitko }, otazka }));
      const f = formular(k, '/cislo-zasilky#pletarky');
      assert.ok(f.otevreny && /data-neodeslano/.test(f.html) && /name="cislo"[^>]*aria-invalid="true"/.test(f.html), `tlačítko ${tlacitko}`);
      assert.deepEqual(f.hodnoty, { cislo: '12 "34"' });
      assert.equal(alert(f.html), '⚠ Číslo zásilky se nezapsalo. Tohle není číslo zásilky.');
      assert.ok(!/<details class="pop-odpoved" open>\s*<summary class="btn btn-outline btn-sm">Další možnosti/.test(k), 'v Dalších možnostech není');
    }
    for (const b of [{ cislo: 'Z 123 456 7890' }, null]) {
      const k = vKarte(await vybrana({ b, otazka }));
      assert.ok(!formular(k, '/cislo-zasilky#pletarky') && alert(k).includes('Číslo zásilky se nezapsalo.'));
      assert.deepEqual(jenKeCteni(k), ['12 "34"']);
    }
  });
});

describe('karta Pletařky: odměna', () => {
  test('kroky odměny: tlačítko vede na ni, na její schválení, nebo na údaje pletařky v CRM; do CRM ne každý', async () => {
    const DETAIL = '/ucetnictvi/odmeny-pletarek/7f0c';
    const SCHVALENI = '/ucetnictvi/odmeny-pletarek/schvalit/11';
    const s = async (kod, text, adresa, prepis = {}) => vKarte(await vybrana({
      k: { kod: 'odmena', naliehave: true, tlacitko: { kod, text } }, ...prepis, z: { ...BEZ_VYBERU, tlacitko: kod, odmena: { stav: 'schválená', vety: [], adresa, tlacitko: 'Otevřít odměnu' }, ...prepis.z },
    }));
    const odkaz = (href, text) => `<a class="btn btn-primary btn-sm" href="${href}">${text}</a>`;
    assert.ok(ramecek(await s('odmena', 'Otevřít odměnu', DETAIL)).includes(odkaz(DETAIL, 'Otevřít odměnu')));
    assert.ok(ramecek(await s('schvalit-odmenu', 'Schválit odměnu', SCHVALENI)).includes(odkaz(SCHVALENI, 'Schválit odměnu')));
    assert.ok(ramecek(await s('schvalit-odmenu', 'Přiřadit fakturu', SCHVALENI)).includes(odkaz(SCHVALENI, 'Přiřadit fakturu')));
    const udaje = await s('udaje-vyplaty', 'Zapsat údaje za ni', SCHVALENI);
    assert.ok(ramecek(udaje).includes(odkaz('/crm/pletarky/pl11#vyplata', 'Zapsat údaje za ni')));

    const bezCrm = ramecek(await s('udaje-vyplaty', 'Zapsat údaje za ni', SCHVALENI, { smiPletarky: false }));
    assert.ok(bezCrm.includes('Údaje zapíše ten, kdo má přístup k Pletařkám v CRM.') && !bezCrm.includes('<a '));
    const smazana = ramecek(await s('udaje-vyplaty', 'Zapsat údaje za ni', SCHVALENI, { o: { profil_smazan_at: kdy(6), jmeno: null } }));
    assert.ok(!smazana.includes('/crm/pletarky/') && !smazana.includes('kdo má přístup'), 'profil už není, není kam jít');

    // Tentýž odkaz podruhé v řádku Odměna není, vedle jiného tlačítka ano.
    for (const kod of ['odmena', 'schvalit-odmenu']) assert.ok(!uOdmeny(await s(kod, 'Otevřít odměnu', DETAIL)).includes('<a '), kod);
    for (const kod of ['udaje-vyplaty', 'hotova', 'cislo-zasilky', null]) {
      assert.ok(uOdmeny(await s(kod, 'Zapsat údaje za ni', DETAIL)).includes(`<a class="btn btn-ghost btn-sm" href="${DETAIL}">Otevřít odměnu</a>`), String(kod));
    }
  });

  test('řádek Odměna: pod balíkem s nadpisem, u pletařky, která zakázku nemá, větou; bez práva jen stav', async () => {
    const SCHVALENI = '/ucetnictvi/odmeny-pletarek/schvalit/11';
    const b = { cislo: 'Z 123 456 7890', text: '' };
    const ceka = { stav: '777 Kč, zatím neschválená', vety: ['Schválit ji půjde 14. 1. 2027.'], varovani: false, adresa: SCHVALENI, tlacitko: 'Otevřít odměnu' };
    const u = async (odmena) => vKarte(await vybrana({ b, z: { odmena, kus: { ...KUS, kdy: kdy(5) } } }));
    const k = await u(ceka);
    const poradi = ['>Co teď</h3>', '>Balík zákazníkovi</h3>', '>Odměna</h3>', '>Hotový kus</h3>', '>Další možnosti…</summary>'].map((x) => k.indexOf(x));
    assert.ok(poradi.every((x, i) => x > (poradi[i - 1] ?? -1)), JSON.stringify(poradi));
    assert.equal(jenText(uOdmeny(k)), 'Odměna 777 Kč, zatím neschválená. Schválit ji půjde 14. 1. 2027. Otevřít odměnu');
    assert.ok(uOdmeny(k).includes('<div class="sekundarni">Schválit ji půjde') && !uOdmeny(k).includes('pop-pletarky-chyba'), 'čeká se, na tahu není nikdo');
    assert.ok(uOdmeny(await u({ ...ceka, varovani: true })).includes('<div class="pop-pletarky-chyba">Schválit ji půjde'));
    assert.equal(jenText(uOdmeny(await u({ stav: 'zatím neschválená' }))), 'Odměna Zatím neschválená.', 'bez práva jen slovem');
    assert.equal(jenText(uOdmeny(await u({ stav: 'bez odměny', vety: ['Důvod: kus <nedodělala>'], varovani: false, adresa: SCHVALENI, tlacitko: 'Otevřít odměnu' }))),
      'Odměna Bez odměny. Důvod: kus <nedodělala> Otevřít odměnu');
    assert.ok(!(await u(null)).includes('data-odmena'), 'kdo na odměnu nárok nemá, řádek nemá');

    // Zrušená a vyměněná: v řádku pletařky, bez nadpisu.
    const radek = async (odmena) => {
      const html = vKarte(await karta({
        osloveni: [osl(11, 'zrusena')], otazky: [], veHre: [], zakazka: { krok: null, vybrana: null, balik: null, hlaskaBaliku: null, pletarky: { 11: { vratit: false, potvrzeno: true, cekaNaPrizi: true, fotky: [], dny: DNY, odmena } } },
      }));
      assert.ok(html.indexOf('>Pletařka 11</a>') < html.indexOf('data-odmena') && html.indexOf('Čeká se na vrácení příze') < html.indexOf('data-odmena'));
      return uOdmeny(html);
    };
    const domluva = await radek({ stav: 'podle domluvy, zatím neschválená', vety: ['Domluvte se na části odměny a schvalte ji.'], varovani: true, adresa: SCHVALENI, tlacitko: 'Schválit odměnu' });
    assert.equal(jenText(domluva), 'Odměna podle domluvy, zatím neschválená. Domluvte se na části odměny a schvalte ji. Schválit odměnu');
    assert.ok(domluva.includes(`<a class="btn btn-ghost btn-sm" href="${SCHVALENI}">Schválit odměnu</a>`) && !domluva.includes('<h3'));
    assert.equal(jenText(await radek({ stav: 'bez odměny', vety: ['Důvod: chyba'], adresa: SCHVALENI, tlacitko: 'Otevřít odměnu' })), 'Bez odměny. Důvod: chyba Otevřít odměnu');
    assert.equal(jenText(await radek({ stav: 'zaplacená' })), 'Odměna zaplacená.');
  });
});

describe('karta Pletařky: hotový kus a co za pletařku zapisuje obsluha', () => {
  const MEZE = { od: '2026-12-10', do: '2026-12-29' };
  const PRIZE = { den: null, ...MEZE, slibeno: '2026-12-20' };
  const DOPLNIT = { videno: '2026-12-20T09:00:00.000Z|', text: '' };
  const fotka = (id, druh = 'kus', prepis = {}) => ({ id, verejneId: QID(id), druh, popis: { kus: 'Hotový kus', stitek: 'Přišitý štítek' }[druh], missing: false, ...prepis });
  /** Dny předání a převzetí, které jde zapsat (dnyKusu()). */
  const dny = (predano = null, prevzato = null, prepis = {}) => ({ predano: { den: predano, ...MEZE }, prevzato: { den: prevzato, ...MEZE }, prevzalPodle: null, text: '', ...prepis });
  /** Karta, na které jde jen to, co je v `kus` a `z`. */
  const sKusem = async (kus = {}, prepis = {}) => vKarte(await vybrana({ ...prepis, z: { ...BEZ_VYBERU, kus: { ...KUS, ...kus }, ...prepis.z } }));
  /** Tlačítka a odkazy: [vzhled, text]. */
  const tlacitka = (html) => [...html.matchAll(/<(?:summary|a|button)\b[^>]*\bclass="btn (btn-\w+) btn-sm"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]);
  const nasledkyDnu = (html) => formulare(html).map((f) => potvrzeni(f));

  test('druhé tlačítko kroku je v rámečku vedle hlavního a obrysové, podruhé v Dalších možnostech není', async () => {
    const kontrola = await sKusem({ doplnit: DOPLNIT }, {
      k: { naliehave: true }, b: { poslat: { otazka: 'Má jít?', videno: '11|', nejistyPokus: '' } }, z: { tlacitko: 'poslat-zakaznikovi', druhe: 'doplnit' },
    });
    assert.deepEqual(kdeJe(kontrola), [['poslat-zakaznikovi', '11/doplnit'], [], []]);
    assert.deepEqual(tlacitka(ramecek(kontrola)).slice(0, 2), [['btn-primary', 'Poslat zákazníkovi'], ['btn-outline', 'Vrátit k doplnění…']]);

    const prize = ramecek(await sKusem({}, { k: { naliehave: true }, z: { tlacitko: 'stitek', druhe: 'stitek-vyrobku' } }));
    assert.deepEqual(tlacitka(prize), [['btn-primary', 'Vytvořit štítek Zásilkovny'], ['btn-outline', 'Štítek na výrobek (tisk)']]);
    assert.ok(prize.includes(`href="${URL_P}/stitek-vyrobku" target="_blank" rel="noopener"`), 'tiskne se v nové záložce');

    // Dny předání: hlavní je, jen když je na tahu obsluha a jiné tlačítko tu není.
    for (const [naliehave, tlacitko, vzhled] of [[false, null, 'btn-outline'], [true, null, 'btn-primary'], [true, 'cislo-zasilky', 'btn-outline']]) {
      const k = await sKusem({}, { k: { naliehave }, b: { zapsatCislo: tlacitko && { oprava: false, nasledek: '' } }, z: { tlacitko, dny: dny(), druhe: 'dny' } });
      assert.deepEqual(kdeJe(k), [[...(tlacitko ? ['cislo-zasilky'] : []), '11/predano', '11/prevzato'], [], []]);
      assert.deepEqual(tlacitka(ramecek(k)).find(([, text]) => text.startsWith('Kus předán')), [vzhled, 'Kus předán a převzat dne…'], `${naliehave} ${tlacitko}`);
    }
  });

  test('Další možnosti: co obsluha zapisuje za pletařku je před výměnou; co nejde, tam není', async () => {
    const vse = await sKusem({ upleteno: { kus: 6, stitek: 2 }, prize: PRIZE, doplnit: DOPLNIT }, {
      b: { poslat: { otazka: 'Má jít?', videno: '11|', nejistyPokus: '' } },
      z: { vyber: { akce: 'vymenit', duvody: DUVODY_VYMENY, varovani: [], varovaniDuvodu: {} }, dohoda: { poPotvrzeni: true, hned: false }, dny: dny(), potvrzeno: kdy(6) },
    });
    assert.deepEqual(kdeJe(vse), [[], [], ['poslat-zakaznikovi', '11/upleteno', '11/prize', '11/doplnit', '11/predano', '11/prevzato', '11/vymenit', '11/dohoda', '11/potvrzeni']]);
    assert.ok(tlacitka(moznosti(vse)).filter(([vzhled]) => vzhled === 'btn-primary').every(([, text]) => !text.endsWith('…')), 'rozbalovací tlačítka jsou obrysová');
    assert.deepEqual(kdeJe(await sKusem()), [[], [], []]);
    assert.ok(!(await sKusem()).includes('Další možnosti'));
  });

  test('příze dorazila dne: meze, den, který stránka ukazuje, a potvrzení s následkem pro termín a stav', async () => {
    const f = async (prize, p = {}) => formular(await sKusem({ prize: { ...PRIZE, ...prize } }, { poptavka: p }), '/11/prize');
    const prvni = await f();
    assert.deepEqual([prvni.hodnoty, prvni.otevreny], [{ videno: '', dne: '' }, false]);
    assert.match(prvni.html, /<label class="form-label" for="prize-11">Příze k pletařce dorazila dne<\/label>\s*<input type="date" name="dne" id="prize-11"[^>]*min="2026-12-10" max="2026-12-29" required/);
    assert.ok(prvni.html.includes('Slíbili jsme ji do 20. 12. 2026. Když dorazila později, posune se o tolik dnů i termín.'));
    const NASLEDEK = 'Zapsat, kdy příze k pletařce dorazila? Když to bylo po 20. 12. 2026, posune se jí o tolik dnů termín.';
    assert.equal(potvrzeni(await f({}, { stav: 'objednana' })), `${NASLEDEK} Stav poptávky se změní na Příze odeslaná. Pletařce nic neodejde.`);
    assert.equal(potvrzeni(await f({}, { stav: 'prize_odeslana' })), `${NASLEDEK} Pletařce nic neodejde.`);
    const bezSlibu = await f({ slibeno: null }, { stav: 'prize_odeslana' });
    assert.ok(potvrzeni(bezSlibu) === 'Zapsat, kdy příze k pletařce dorazila? Pletařce nic neodejde.' && !bezSlibu.html.includes('form-hint'), 'rozjetá bez potvrzení: nic jsme neslíbili');

    // Zapsaný den jde opravit i smazat, obojí nese den, který stránka ukázala.
    const zapsany = formulare(await sKusem({ prize: { ...PRIZE, den: '2026-12-22' } }));
    assert.deepEqual(zapsany.map((x) => [x.akce, x.hodnoty]), [
      [`${URL_P}/pletarky/11/prize`, { videno: '2026-12-22', dne: '2026-12-22' }], [`${URL_P}/pletarky/11/prize#pletarky`, { videno: '2026-12-22', dne: '' }],
    ]);
    assert.equal(potvrzeni(zapsany[1]), 'Smazat den, kdy příze dorazila? Termín bude zase takový, jaký jste domluvili.');
  });

  test('zapsat upleteno: fotky kusu i štítku, kolik se jich ještě vejde; povinná je jen první fotka kusu', async () => {
    const f = async (kus, stitek, fotky = []) => formular(await sKusem({ upleteno: { kus, stitek }, fotky }), '/11/upleteno');
    const pole = ({ html }) => [...html.matchAll(/<input type="file" name="(\w+)"([^>]*)>/g)].map((m) => [m[1], / required\b/.test(m[2]), /data-nejvic="(\d+)"/.exec(m[2])[1]]);
    const prvni = await f(6, 2);
    assert.match(prvni.html, /^<form method="post"[^>]* enctype="multipart\/form-data"/);
    assert.ok(prvni.html.includes('data-dlouhe="Nahrávám fotky…"') && prvni.html.includes('accept="image/jpeg,image/png,image/webp" multiple'));
    assert.deepEqual(pole(prvni), [['fotky_kusu', true, '6'], ['fotky_stitku', false, '2']]);
    assert.equal(potvrzeni(prvni), 'Zapsat, že má pletařka upleteno? Pletařce nic neodejde. Potom fotky zkontrolujte a pošlete kus zákazníkovi, nebo ho vraťte k doplnění.');
    // Hlášku, která fotka neprošla, píše skript k poli.
    for (const name of ['fotky_kusu', 'fotky_stitku']) assert.ok(prvni.html.includes(`aria-describedby="${name}Chyba"`) && prvni.html.includes(`id="${name}Chyba" role="alert" hidden></div>`), name);
    assert.deepEqual([...prvni.html.matchAll(/Vejde se sem ([^,]+),/g)].map((m) => m[1]), ['6 fotek', '2 fotky']);

    const sFotkou = await f(5, 1, [fotka(1), fotka(2, 'stitek')]);
    assert.deepEqual(pole(sFotkou), [['fotky_kusu', false, '5'], ['fotky_stitku', false, '1']], 'jednu už tu má');
    assert.deepEqual(pole(await f(6, 1, [fotka(2, 'stitek')])), [['fotky_kusu', true, '6'], ['fotky_stitku', false, '1']], 'štítek fotku kusu nenahradí');
    const plno = await f(0, 0, [1, 2, 3, 4, 5, 6].map((id) => fotka(id)));
    assert.deepEqual([pole(plno), jenText(plno.html).includes('Fotky hotového kusu: víc se jich nevejde. Fotky přišitého štítku: víc se jich nevejde.')], [[], true]);
  });

  test('vrátit k doplnění: co stránka ukázala, předvyplněný předchozí text a potvrzení, co se stane se stavem', async () => {
    const strana = (doplnit, stav = 'prize_odeslana') => sKusem({ doplnit: { ...DOPLNIT, ...doplnit } }, { poptavka: { stav } });
    const prvni = await strana({});
    const f = formular(prvni, '/11/doplnit#pletarky');
    assert.deepEqual([f.hodnoty, f.otevreny], [{ videno: DOPLNIT.videno, text: '' }, false]);
    assert.match(f.html, new RegExp(`name="text"[^>]*maxlength="${MAX_DOPLNIT}" required`));
    assert.equal(potvrzeni(f), 'Vrátit kus k doplnění? Pletařka Pletařka 11 dostane e-mail s tím, co má doplnit.');
    assert.ok(tlacitka(moznosti(prvni)).some(([, text]) => text === 'Vrátit k doplnění…'));
    assert.equal(potvrzeni(formular(await strana({}, 'poslat_zakaznikovi'), '/11/doplnit#pletarky')),
      'Vrátit kus k doplnění? Pletařka Pletařka 11 dostane e-mail s tím, co má doplnit. Stav poptávky se vrátí na Příze odeslaná.');
    const podruhe = await strana({ text: 'Vyfoťte manžetu.' });
    assert.equal(formular(podruhe, '/11/doplnit#pletarky').hodnoty.text, 'Vyfoťte manžetu.');
    assert.ok(tlacitka(moznosti(podruhe)).some(([, text]) => text === 'Změnit, co má doplnit…'));
  });

  test('kus předán a převzat dne: pořadí dnů, odkud je den převzetí a co se zapsáním stane', async () => {
    const strana = (d, stav = 'poslat_zakaznikovi') => sKusem({}, { poptavka: { stav }, b: {}, z: { dny: d } });
    const prazdne = moznosti(await strana(dny()));
    assert.deepEqual(formulare(prazdne).map((f) => [f.akce, f.hodnoty]), ['predano', 'prevzato'].map((co) => [`${URL_P}/pletarky/11/${co}`, { videno: '', dne: '' }]));
    assert.deepEqual([...prazdne.matchAll(/<label class="form-label" for="[^"]+">([^<]+)</g)].map((m) => m[1]), ['Pletařka kus předala dopravci dne', 'Zákazník kus převzal dne']);
    const POTOM = 'Podle toho dne se počítá, do kdy zaplatit odměnu.';
    const NIC = 'Pletařce ani zákazníkovi nic neodejde.';
    assert.deepEqual(nasledkyDnu(prazdne), [
      `Zapsat, kdy pletařka kus předala? ${POTOM} Stav poptávky se změní na Odeslaná zákazníkovi. ${NIC}`,
      `Zapsat, kdy zákazník kus převzal? ${POTOM} Stav poptávky se změní na Odeslaná zákazníkovi. ${NIC}`,
    ]);
    assert.equal(nasledkyDnu(moznosti(await strana(dny(), 'odeslana_zakaznikovi')))[0], `Zapsat, kdy pletařka kus předala? ${POTOM} ${NIC}`, 'stav už sedí');

    const oba = formulare(moznosti(await strana(dny('2026-12-20', '2026-12-22'))));
    assert.deepEqual(oba.map((f) => [f.akce.replace(`${URL_P}/pletarky/11/`, ''), f.hodnoty]), [
      ['predano', { videno: '2026-12-20', dne: '2026-12-20' }], ['predano#pletarky', { videno: '2026-12-20', dne: '' }],
      ['prevzato', { videno: '2026-12-22', dne: '2026-12-22' }], ['prevzato#pletarky', { videno: '2026-12-22', dne: '' }],
    ]);
    assert.deepEqual([oba[0], oba[2]].map((f) => [/data-ne-pred="([^"]+)"/.exec(f.html)?.[1], /data-ne-po="([^"]+)"/.exec(f.html)?.[1]]), [[undefined, '2026-12-22'], ['2026-12-20', undefined]],
      'předání nejde po převzetí a převzetí před předáním');
    assert.ok(!prazdne.includes('data-ne-p'), 'bez druhého dne není s čím porovnat');
    assert.deepEqual([potvrzeni(oba[1]), potvrzeni(oba[3])], [
      'Smazat den, kdy pletařka kus předala? Do kdy zaplatit odměnu se pak spočítá jen z převzetí zákazníkem. Stav poptávky se nezmění.',
      'Smazat den, kdy zákazník kus převzal? Do kdy zaplatit odměnu se pak spočítá jen z předání. Stav poptávky se nezmění.',
    ]);

    // Den od Zásilkovny platí i bez zápisu: karta řekne, odkud je, a smazat ho nejde. Ručně zapsaný jiný den ano.
    const odDopravce = moznosti(await strana(dny('2026-12-20', '2026-12-22', { prevzalPodle: '2026-12-22' })));
    assert.ok(odDopravce.includes('Podle Zásilkovny ho převzal 22. 12. 2026.</small>') && formulare(odDopravce).filter((f) => f.akce.includes('/prevzato')).length === 1);
    const rucne = moznosti(await strana(dny('2026-12-20', '2026-12-24', { prevzalPodle: '2026-12-22' })));
    assert.ok(rucne.includes('Podle Zásilkovny ho převzal 22. 12. 2026. Jiný den zapište, jen když víte, že to bylo jinak.'));
    assert.equal(potvrzeni(formular(rucne, '/11/prevzato#pletarky')), 'Smazat den, kdy zákazník kus převzal? Zůstane den podle Zásilkovny, 22. 12. 2026. Stav poptávky se nezmění.');
  });

  test('kus předán a převzat dne, když už je o odměně rozhodnuto: otázka řekne, že ta se nezmění, ne odkdy se počítá', async () => {
    const SCHVALENA = 'Odměna už je schválená, tím se nezmění.';
    const odmena = { zapsat: SCHVALENA, smazat: `${SCHVALENA} Kdyby neplatila, zrušte ji zvlášť.` };
    const otazky = async (d) => {
      const [zapsatP, smazatP, zapsatK, smazatK] = nasledkyDnu(moznosti(await sKusem({}, { poptavka: { stav: 'odeslana_zakaznikovi' }, b: {}, z: { dny: d } })));
      return { zapsatP, smazatP, zapsatK, smazatK };
    };
    assert.deepEqual(await otazky(dny('2026-12-20', '2026-12-22', { odmena })), {
      zapsatP: `Zapsat, kdy pletařka kus předala? ${SCHVALENA} Pletařce ani zákazníkovi nic neodejde.`,
      smazatP: `Smazat den, kdy pletařka kus předala? ${SCHVALENA} Kdyby neplatila, zrušte ji zvlášť. Stav poptávky se nezmění.`,
      zapsatK: `Zapsat, kdy zákazník kus převzal? ${SCHVALENA} Pletařce ani zákazníkovi nic neodejde.`,
      smazatK: `Smazat den, kdy zákazník kus převzal? ${SCHVALENA} Kdyby neplatila, zrušte ji zvlášť. Stav poptávky se nezmění.`,
    });
    assert.equal((await otazky(dny('2026-12-20', '2026-12-24', { prevzalPodle: '2026-12-22', odmena }))).smazatK,
      `Smazat den, kdy zákazník kus převzal? Zůstane den podle Zásilkovny, 22. 12. 2026. ${SCHVALENA} Kdyby neplatila, zrušte ji zvlášť. Stav poptávky se nezmění.`);
    // Pletařka, která už zakázku nemá, má tytéž otázky.
    const zrusena = vKarte(await karta({
      osloveni: [osl(11, 'zrusena')], otazky: [], veHre: [],
      zakazka: { krok: null, vybrana: null, pletarky: { 11: { vratit: false, potvrzeno: true, cekaNaPrizi: false, fotky: [], dny: dny('2026-12-20', null, { odmena }) } } },
    }));
    assert.deepEqual(nasledkyDnu(zrusena).slice(0, 2), [
      `Zapsat, kdy pletařka kus předala? ${SCHVALENA} Stav poptávky se nezmění. Pletařce ani zákazníkovi nic neodejde.`,
      `Smazat den, kdy pletařka kus předala? ${SCHVALENA} Kdyby neplatila, zrušte ji zvlášť. Stav poptávky se nezmění.`,
    ]);
  });

  test('hotový kus: kdy ho oznámila a zmenšené fotky, celá se otevře v nové záložce; smazat jde jen do oznámení', async () => {
    const FOTKY = [fotka(5), fotka(6, 'stitek'), fotka(7, 'kus', { missing: true })];
    const k = await sKusem({ kdy: kdy(20), fotky: FOTKY }, { b: {}, z: { dny: dny() } });
    const poradi = ['>Co teď</h3>', '>Balík zákazníkovi</h3>', '>Hotový kus</h3>', '>Další možnosti…</summary>'].map((x) => k.indexOf(x));
    assert.ok(poradi.every((x, i) => x > (poradi[i - 1] ?? -1)), JSON.stringify(poradi));
    const kus = uKusu(k);
    assert.ok(jenText(kus).startsWith('Hotový kus Pletařka oznámila, že má upleteno, 20. 12. 2026 10:00.'), jenText(kus));
    for (const [id, popis] of [[5, 'Hotový kus'], [6, 'Přišitý štítek']]) {
      assert.ok(kus.includes(`<a href="/doklady/priloha/${id}" target="_blank" rel="noopener" title="Otevřít celou fotku"><img src="${URL_P}/prilohy/${id}/nahled" alt="${popis}" loading="lazy"`), popis);
    }
    assert.ok(kus.includes('<span class="pop-fotka-chybi">Soubor chybí</span>') && !kus.includes('/prilohy/7/') && !kus.includes('priloha/7"'));
    assert.deepEqual([akce(kus), kus.includes('<details')], [[], false], 'po oznámení se fotky nemažou a jsou vidět rovnou');

    const pred = uKusu(await sKusem({ fotky: FOTKY, upleteno: { kus: 4, stitek: 1 } }));
    assert.ok(jenText(pred).startsWith('Hotový kus Pletařka ještě neoznámila, že má upleteno.'));
    assert.deepEqual(akce(pred), [5, 6, 7].map((id) => `11/fotky/${QID(id)}/smazat`), 'i ta, které chybí soubor');
    assert.equal(potvrzeni(formulare(pred)[0]), 'Smazat fotku? Nejde vrátit. Zmizí i pletařce v účtu.');
    assert.ok(!(await sKusem()).includes('Hotový kus'), 'bez fotek a bez oznámení oddíl není');
  });

  test('vrácené k doplnění: fotka, která přibyla potom, je označená', async () => {
    const kus = uKusu(await sKusem({ fotky: [fotka(5, 'kus', { poVraceni: false }), fotka(6, 'stitek', { poVraceni: true })], upleteno: { kus: 5, stitek: 1 } }));
    const [stara, nova] = kus.split('<li>').slice(1);
    assert.deepEqual([stara, nova].map((x) => x.includes('<strong class="pop-pletarky-chyba">Přibylo po vrácení</strong>')), [false, true]);
  });

  /** Řetěz dokladů poptávky s objednávkou; `smi` = právo na Přijaté objednávky. */
  const sObjednavkou = (smi = true) => sestavRetez(
    { poptavka: { id: 'pop1', cislo: 'POP26-0007', stav: 'zrusena', prijato_at: kdy(1) }, order: { id: 'obj1', order_number: '2600123', status: 'Zaplaceno', payment_method: 'Platba kartou', created_at: kdy(2) } },
    { prava: { poptavka: true, nabidky: true, objednavka: smi, faktury: true }, kotva: { poptavkaId: 'pop1' } },
  );

  test('zrušená poptávka s otevřenou objednávkou: nahoře věta a odkaz na objednávku, pod ní dál, co se čeká od pletařky', async () => {
    const TEXT = 'Objednávka 2600123 je zaplacená a pořád platí. Stornujte ji a vraťte zákazníkovi peníze.';
    const strana = (prepis = {}) => karta({
      poptavka: { stav: 'zrusena' }, osloveni: [osl(11, 'zrusena')], otazky: [], veHre: [], retez: sObjednavkou(),
      zakazka: { krok: krok({ kod: 'objednavka-plati', text: TEXT, naliehave: true }), vybrana: null, balik: null, hlaskaBaliku: null,
        pletarky: { 11: { vratit: false, potvrzeno: true, cekaNaPrizi: true, fotky: [], dny: DNY } } }, ...prepis,
    });
    const html = await strana();
    const k = vKarte(html);
    assert.equal(jenText(ramecek(k)), `Co teď ${TEXT} Otevřít objednávku`);
    assert.ok(ramecek(k).includes('<a class="btn btn-primary btn-sm" href="/ucetnictvi/objednavky/obj1">') && k.includes('pop-co-ted-hned'));
    assert.ok(k.includes('Čeká se na vrácení příze') && html.includes(`<a href="#pletarky">Co teď: ${TEXT}</a>`));
    const bezPrava = ramecek(vKarte(await strana({ retez: sObjednavkou(false) })));
    assert.ok(!bezPrava.includes('<a ') && bezPrava.includes('Objednávku otevře ten, kdo má přístup k Přijatým objednávkám.'));
    assert.ok(!vKarte(await strana({ znackaPletarek: { chybi: ['email_reply_to'] } })).includes('Pletařkám teď nic neodejde'), 'u uzavřené už nic odejít nemá');
  });

  test('hotová poptávka: jen objednávka, dny u balíku a sbalené fotky; žádné kroky ani Další možnosti', async () => {
    const TEXT = 'Objednávka 2600123 ještě není vyřízená. Otevřete ji a přepněte na Vyřízena.';
    const VETA = 'Pletařka kus předala dopravci 20. 12. 2026.';
    const k = vKarte(await vybrana({
      poptavka: { stav: 'hotova' }, retez: sObjednavkou(), k: { kod: 'objednavka-nevyrizena', text: TEXT, naliehave: true }, b: { cislo: 'Z 123 456 7890', text: '' },
      z: { ...BEZ_VYBERU, kroky: undefined, dny: dny('2026-12-20', null, { text: VETA }), kus: { ...KUS, kdy: kdy(18), fotky: [fotka(5)] } },
    }));
    assert.equal(jenText(ramecek(k)), `Co teď ${TEXT} Otevřít objednávku`);
    assert.ok(!k.includes('class="pop-kroky"') && !k.includes('Další možnosti'));
    assert.ok(jenText(vBaliku(k)).startsWith(`Balík zákazníkovi Číslo zásilky Z 123 456 7890 ${VETA} Kus předán a převzat dne…`), jenText(vBaliku(k)));
    assert.equal(nasledkyDnu(vBaliku(k))[0], 'Zapsat, kdy pletařka kus předala? Podle toho dne se počítá, do kdy zaplatit odměnu. Stav poptávky se nezmění. Pletařce ani zákazníkovi nic neodejde.');
    assert.match(uKusu(k), /<details class="pop-odpoved">\s*<summary class="btn btn-ghost btn-sm">Fotky hotového kusu \(1\)<\/summary>/);
    const bez = vKarte(await vybrana({ poptavka: { stav: 'hotova' }, k: null, b: { cislo: 'Z 123 456 7890', text: '' }, z: { kroky: undefined, dny: DNY } }));
    assert.deepEqual([bez.includes('Co teď'), akce(bez)], [false, []], 'kus nikdy nepředala: den není k čemu');
  });

  test('pletařka, která už zakázku nemá: kdy kus předala, její fotky sbalené a dny k zapsání', async () => {
    const VETA = 'Pletařka kus předala dopravci 20. 12. 2026. Zákazník ho převzal 22. 12. 2026 podle Zásilkovny.';
    const radek = async (u) => vKarte(await karta({
      osloveni: [osl(11, 'zrusena')], otazky: [], veHre: [], zakazka: { krok: null, vybrana: null, pletarky: { 11: { vratit: false, potvrzeno: true, cekaNaPrizi: false, fotky: [], dny: DNY, ...u } } },
    }));
    const k = await radek({ fotky: [fotka(5), fotka(6, 'stitek')], dny: dny('2026-12-20', '2026-12-22', { prevzalPodle: '2026-12-22', text: VETA }) });
    assert.ok(k.indexOf('>Pletařka 11</a>') < k.indexOf(VETA) && k.indexOf(VETA) < k.indexOf('Fotky hotového kusu (2)</summary>'));
    assert.ok(k.includes(`<img src="${URL_P}/prilohy/5/nahled"`) && !akce(k).some((x) => x.includes('/smazat')));
    assert.deepEqual(akce(k), ['11/predano', '11/predano', '11/prevzato']);
    assert.ok(formulare(k).every((f) => !f.otevreny) && nasledkyDnu(k)[0].includes('Stav poptávky se nezmění.'));
    const nic = await radek({});
    assert.ok(!nic.includes('Fotky hotového kusu') && !akce(nic).length);
  });

  test('přílohy poptávky: fotka kusu po zrušené registraci je zmenšená, ostatní zůstaly, jak byly', async () => {
    const soubor = (id, category) => ({ id, category, original_name: `s${id}.jpg`, mime: 'image/jpeg', size: 1000, missing: false });
    const html = await karta({ soubory: [soubor(1, 'podklad'), soubor(2, 'hotovy-kus')] });
    assert.deepEqual([...html.matchAll(/<img src="([^"]*(?:priloh)[^"]*)"/g)].map((m) => m[1]), ['/doklady/priloha/1', `${URL_P}/prilohy/2/nahled`]);
  });

  test('skript, který hlídá fotky a dny, je na stránce, jen když má co hlídat', async () => {
    const SKRIPT = '<script src="/static/js/kus-pletarky.js" defer></script>';
    const sPletarkou = (u) => karta({ zakazka: { krok: null, vybrana: null, pletarky: { 11: u } } });
    for (const html of [
      await vybrana({ z: { kus: { ...KUS, upleteno: { kus: 6, stitek: 2 } } } }), await vybrana({ z: { dny: dny() } }),
      await sPletarkou({ vratit: false, potvrzeno: true, cekaNaPrizi: false, fotky: [], dny: dny('2026-12-20') }),
    ]) assert.equal(html.split(SKRIPT).length, 2);
    for (const html of [
      await vybrana(), await vybrana({ z: { kus: { ...KUS, prize: PRIZE, doplnit: DOPLNIT } } }), await karta(), await detail(), await detail({ poptavka: { vyrobni_kroky: false } }),
      await sPletarkou({ udaje: [], zivnost: false, poVyberu: [], platiDal: false }),
    ]) assert.ok(!html.includes('kus-pletarky.js'));
  });

  test('text k doplnění a jméno pletařky jsou escapované i v potvrzeních', async () => {
    const ZLO = '</textarea><img src=x onerror=alert(1)>"\'';
    const html = await vybrana({
      o: { jmeno: ZLO }, z: { kus: { ...KUS, fotky: [fotka(5)], upleteno: { kus: 5, stitek: 2 }, prize: PRIZE, doplnit: { videno: ZLO, text: ZLO } }, dny: dny('2026-12-20', '2026-12-22') },
    });
    assert.ok(!html.includes('<img src=x') && !html.includes('</textarea><img'));
    assert.deepEqual(formular(vKarte(html), '/11/doplnit#pletarky').hodnoty, { videno: ZLO, text: ZLO });
    assert.ok(potvrzeni(formular(vKarte(html), '/11/doplnit#pletarky')).includes(`Pletařka ${ZLO} dostane e-mail`));
    for (const m of vKarte(html).matchAll(/data-potvrdit="([^"]*)"([^>]*)>/g)) assert.match(m[2], /^(?: data-neodeslano| )*$/, m[0].slice(0, 200));
  });
});

describe('karta Pletařky: formulář zakázky, který neprošel', () => {
  const STAV = { kdo: null, kdy: null };
  const otazka = (co, prepis = {}) => ({ co, oid: 11, chyba: 'Vyplňte cenu.', pole: [], hodnoty: {}, ...STAV, ...prepis });

  test('jiná cena nebo termín: otevřený v rámečku i v Dalších možnostech, s napsanými hodnotami', async () => {
    const o = otazka('dohoda', { pole: ['cena'], hodnoty: { cena: '0', termin: '2027-03-01' } });
    for (const tlacitko of ['dohoda', null]) {
      const k = vKarte(await vybrana({ z: { tlacitko }, otazka: o }));
      const f = formular(k, '/11/dohoda#pletarky');
      assert.ok(f.otevreny, `tlačítko ${tlacitko}: rozbalené všechno, v čem formulář leží`);
      assert.deepEqual(f.hodnoty, { videna_dohoda: '1500|2027-01-20', cena: '0', termin: '2027-03-01' }, 'co obsluha napsala, ne co je uložené');
      assert.ok(alert(f.html).includes('Vyplňte cenu.') && /name="cena"[^>]*aria-invalid="true"/.test(f.html) && !/name="termin"[^>]*aria-invalid/.test(f.html));
      assert.match(f.html, /data-neodeslano/);
      const ostatni = formular(k, '/11/vratit');
      assert.equal(ostatni.otevreny, false, 'jiný formulář zůstane sbalený');
      assert.equal(/<details class="pop-odpoved" open>\s*<summary class="btn btn-outline btn-sm">Další možnosti/.test(k), tlacitko === null, 'Další možnosti se otevřou, jen když v nich formulář je');
    }
    const termin = formular(vKarte(await vybrana({ otazka: otazka('dohoda', { pole: ['termin'], hodnoty: { cena: '1900', termin: '' } }) })), '/11/dohoda#pletarky').html;
    assert.ok(/name="termin"[^>]*aria-invalid="true"/.test(termin) && !/name="cena"[^>]*aria-invalid/.test(termin));
  });

  test('závazné potvrzení s nálezy: text, co se v něm našlo, a políčko, že ho obsluha viděla', async () => {
    const hodnoty = { prize: 'Merino pro Janu × 2', prizeDo: '2027-01-02', terminOveren: true, dobirka: false };
    const nalezy = [{ pole: 'prize', druh: 'udaj', text: 'Janu' }];
    const k = vKarte(await vybrana({ z: { potvrzeni: { ...PODKLADY, terminTesny: true, dobirka: true } }, otazka: otazka('potvrzeni', { chyba: '', pole: ['prize'], hodnoty, nalezy, klic: 'otisk1' }) }));
    const f = formular(k, '/11/potvrzeni#pletarky');
    assert.ok(f.otevreny);
    assert.deepEqual(f.hodnoty, { prize: 'Merino pro Janu × 2', prize_do: '2027-01-02', termin_overen: '1', nalezy: 'otisk1' });
    assert.ok(alert(f.html).includes('V textu o přízi: „Janu“ je jméno'), alert(f.html));
    assert.ok(f.html.includes('name="potvrzeno" value="1"> Text je v pořádku, odeslat</label>'));
    assert.match(f.html, /data-neodeslano/);
    const chybna = (html) => ['prize', 'prize_do'].filter((pole) => new RegExp(`name="${pole}"[^>]*aria-invalid="true"`).test(html));
    assert.deepEqual(chybna(f.html), ['prize']);
    const spatnyDen = formular(vKarte(await vybrana({ z: { potvrzeni: PODKLADY }, otazka: otazka('potvrzeni', { pole: ['prizeDo'], hodnoty }) })), '/11/potvrzeni#pletarky').html;
    assert.deepEqual(chybna(spatnyDen), ['prize_do']);
    assert.ok(!spatnyDen.includes('name="nalezy"') && !spatnyDen.includes('Text je v pořádku'), 'bez nálezů není co potvrzovat');
  });

  test('co má pletařka doplnit: otevřený tam, kde je, s napsaným textem a políčkem k nálezům; když už to nejde, jen ke čtení', async () => {
    const doplnit = { videno: 'v2', text: 'starý text' };
    const o = otazka('doplnit', { chyba: '', pole: ['text'], hodnoty: { text: 'Zavolejte na 608 111 222.' }, nalezy: [{ pole: 'text', druh: 'telefon', text: '608 111 222' }], klic: 'otisk2' });
    for (const druhe of ['doplnit', null]) {
      const k = vKarte(await vybrana({ z: { kus: { ...KUS, doplnit }, druhe }, otazka: o }));
      const f = formular(k, '/11/doplnit#pletarky');
      assert.ok(f.otevreny, `druhé tlačítko ${druhe}`);
      assert.deepEqual(f.hodnoty, { videno: 'v2', text: 'Zavolejte na 608 111 222.', nalezy: 'otisk2' }, 'co obsluha napsala, ne co je uložené; co ukazuje stránka, je nové');
      assert.ok(alert(f.html).includes('Kus se k doplnění nevrátil.') && /name="text"[^>]*aria-invalid="true"/.test(f.html) && /data-neodeslano/.test(f.html), alert(f.html));
      assert.ok(f.html.includes('name="potvrzeno" value="1"> Text je v pořádku, odeslat</label>'));
      assert.equal(/<details class="pop-odpoved" open>\s*<summary class="btn btn-outline btn-sm">Další možnosti/.test(k), druhe === null);
      assert.deepEqual(jenKeCteni(k), []);
    }
    for (const prepis of [{ z: { kus: KUS } }, { z: { id: 99, kus: { ...KUS, doplnit } }, o: { id: 99 } }]) {
      const k = vKarte(await vybrana({ ...prepis, otazka: { ...o, nalezy: undefined, chyba: 'Zakázka se mezitím změnila.' } }));
      assert.ok(!formulare(k).some((f) => f.html.includes('data-neodeslano')) && alert(k).includes('Zakázka se mezitím změnila.'));
      assert.deepEqual(jenKeCteni(k), ['Zavolejte na 608 111 222.']);
    }
  });

  test('když už formulář nabídnout nejde: proč, a co obsluha napsala, jen ke čtení', async () => {
    const hodnoty = { prize: 'Merino <b>šedá</b> × 2', prizeDo: '2027-01-02', terminOveren: false, dobirka: false };
    for (const [popis, prepis] of [
      ['potvrzení mezitím odešlo', { z: { potvrzeni: null, potvrzeno: kdy(6) } }],
      ['vybraná je jiná', { z: { potvrzeni: PODKLADY, id: 99 }, o: { id: 99 } }],
    ]) {
      const html = await vybrana({ ...prepis, otazka: otazka('potvrzeni', { chyba: 'Tahle pletařka už vybraná není.', hodnoty }) });
      const k = vKarte(html);
      assert.ok(!formulare(k).some((f) => f.html.includes('data-neodeslano')), popis);
      assert.ok(alert(k).includes('Tahle pletařka už vybraná není.'), popis);
      assert.deepEqual(jenKeCteni(k), ['Merino <b>šedá</b> × 2'], popis);
      assert.ok(!k.includes('<b>šedá</b>'), popis);
    }
    const dohoda = vKarte(await vybrana({ z: { dohoda: null }, otazka: otazka('dohoda', { chyba: 'Kus už má dopravce.', hodnoty: { cena: '1900', termin: '2027-03-01' } }) }));
    assert.ok(alert(dohoda).includes('Kus už má dopravce.'));
    assert.deepEqual(jenKeCteni(dohoda), ['cena za práci 1900, termín 2027-03-01']);
    const jina = vKarte(await vybrana({ z: { id: 99 }, o: { id: 99 }, otazka: otazka('dohoda', { chyba: 'Vybraná pletařka se mezitím změnila.', hodnoty: { cena: '1900', termin: '' } }) }));
    assert.deepEqual([formular(jina, '/99/dohoda#pletarky').hodnoty.cena, jenKeCteni(jina)], ['1500', ['cena za práci 1900']], 'cizí cena se do formuláře jiné pletařky nedostane');
  });
});

describe('karta Pletařky: než je vybraná', () => {
  /** Karta s jednou pletařkou, která nabídla (11), a jednou, která ještě neodpověděla (12). */
  const pred = (u = {}, { o = {}, ...prepis } = {}) => karta({
    osloveni: [osl(11, 'nabidla', o), osl(12, 'odeslano')], otazky: [], veHre: [],
    zakazka: { krok: null, vybrana: null, pletarky: { 11: { udaje: [], zivnost: false, poVyberu: [], platiDal: false, ...u } } }, ...prepis,
  });
  const u = (text, varovani = false) => ({ text, varovani });

  test('u nabídky platnost, podmínky a živnost nebo pořadí bez IČO; varování jantarově', async () => {
    const k = vKarte(await pred({ udaje: [u('Nabídka vypršela 1. 12. 2026', true), u('Podmínky zatím neodsouhlasila')], zivnost: true }));
    const radek = k.slice(k.indexOf('>Pletařka 11</a>'), k.indexOf('>Pletařka 12</a>'));
    assert.match(radek, /<li class="pop-pletarky-chyba">Nabídka vypršela 1\. 12\. 2026<\/li>\s*<li class="">Podmínky zatím neodsouhlasila<\/li>/);
    assert.ok(radek.includes('<li data-zivnost="11" aria-live="polite" hidden></li>'), 'živnost doplní skript');
    assert.ok(!k.slice(k.indexOf('>Pletařka 12</a>')).includes('pop-osloveni-udaje'), 'kdo nenabídl, nemá co ověřovat');
    assert.ok(!vKarte(await pred()).includes('data-zivnost="'), 'bez IČO');
  });

  test('potvrzení výběru řekne, komu co odejde a co po výběru už nepůjde', async () => {
    const f = async (poVyberu, prepis) => potvrzeni(formular(vKarte(await pred({ poVyberu }, prepis)), '/11/vybrat'));
    const zaklad = 'Vybrat pletařku Pletařka 11? Cena za práci 1 500 Kč, termín 20. 1. 2027. Ostatní, které čekají (1), dostanou e-mail „Zakázku jsme zadali jinde“. Poptávka nemá předlohu, pletařka dostane jen zadání.';
    assert.equal(await f(['Výběr půjde vrátit jen do schválení nabídky.']), `${zaklad} Výběr půjde vrátit jen do schválení nabídky.`);
    const vety = ['Výběr už nepůjde vrátit, jen pletařku vyměnit.', 'Hned jí odejde závazné potvrzení za 1 500 Kč s termínem 20. 1. 2027 a vznikne smlouva.'];
    assert.equal(await f(vety), `${zaklad} ${vety.join(' ')}`);
    assert.ok(!(await pred()).includes('Výběr nejde vrátit.'), 'zrušená věta');
  });

  test('vybrat jde jen tu, která nabídla; u ostatních řekne, co udělat dřív', async () => {
    const VETA = 'Vybrat jde až po zapsání ceny a termínu.';
    const k = vKarte(await pred());
    const [nabidla, odeslano] = [k.slice(k.indexOf('>Pletařka 11</a>'), k.indexOf('>Pletařka 12</a>')), k.slice(k.indexOf('>Pletařka 12</a>'))];
    assert.ok(formular(nabidla, '/11/vybrat') && !nabidla.includes(VETA));
    assert.ok(!formular(odeslano, '/12/vybrat') && formular(odeslano, '/12/odpoved') && odeslano.includes(VETA));
    assert.ok(!vKarte(await pred({}, { poptavka: { stav: 'zrusena' } })).includes(VETA), 'uzavřená poptávka');
  });

  test('prošlá nabídka: hlavní je „Nabídka platí dál“, vybrat jde pořád; platná se neprodlužuje', async () => {
    const prosla = vKarte(await pred({ platiDal: true }));
    const dal = formular(prosla, '/11/plati-dal');
    assert.ok(dal.html.includes('class="btn btn-primary btn-sm">Nabídka platí dál</button>'));
    assert.equal(potvrzeni(dal), 'Platí nabídka pletařky Pletařka 11 dál? Zapište to, jen když vám to sama potvrdila. Nabídka bude platit dalších 30 dnů.');
    assert.ok(formular(prosla, '/11/vybrat').html.includes('class="btn btn-outline btn-sm">Vybrat</button>'), 'na stránce je u ní jedno hlavní tlačítko');
    const platna = vKarte(await pred());
    assert.ok(!formular(platna, '/11/plati-dal') && formular(platna, '/11/vybrat').html.includes('class="btn btn-primary btn-sm">Vybrat</button>'));
    // Pletařka, která přestala spolupracovat, a uzavřená poptávka: neprodlužuje se nic.
    assert.ok(!formular(vKarte(await pred({ platiDal: true }, { o: { pletarka_stav: 'nespolupracuje' } })), '/11/plati-dal'));
    assert.ok(!formular(vKarte(await pred({ platiDal: true }, { poptavka: { stav: 'zrusena' } })), '/11/plati-dal'));
  });

  test('odpověď za pletařku: kdy odpověděla a dokdy nabídka platí, prázdné nechá výchozí', async () => {
    const f = formular(vKarte(await pred({}, { o: { odeslano_at: new Date('2026-12-02T23:30:00Z') } })), '/11/odpoved');
    assert.deepEqual(f.hodnoty, {
      videna_odpoved: kdy(3).toISOString(), zajem: 'ano', cena: '1500', termin: '2027-01-20', odpoved_dne: '', plati_do: '', zprava: '',
    }, 'uložení beze změny platnost neposune');
    assert.match(f.html, /<label class="form-label" for="odpTermin11">Předá dopravci do<\/label>/);
    assert.match(f.html, /<label class="form-label" for="odpDne11">Odpověděla dne<\/label>\s*<input type="date" name="odpoved_dne"[^>]*min="2026-12-03" max="\d{4}-\d\d-\d\d"/, 'od odeslání podle pražského dne');
    assert.match(f.html, /<label class="form-label" for="odpPlatiDo11">Nabídka platí do<\/label>/);
    assert.ok(f.html.includes('Prázdné = dnes.') && f.html.includes('Prázdné = 30 dnů od odpovědi.'));
    const oprava = 'Když u platné nabídky opravíte jen zprávu, den odpovědi i platnost zůstanou.';
    const prvni = formular(vKarte(await pred({}, { osloveni: [osl(11, 'odeslano')] })), '/11/odpoved');
    assert.deepEqual([f, prvni].map((x) => x.html.includes(oprava)), [true, false], 'první odpověď nemá co opravovat');
    const chybne = formular(vKarte(await pred({}, { otazka: { co: 'zmena', oid: 11, chyba: 'x', pole: ['odpovedDne', 'platiDo'], hodnoty: { zajem: 'ano', cena: '1500', termin: '2027-01-20', odpovedDne: '2026-11-01', platiDo: '2027-09-09', zprava: '' } } })), '/11/odpoved');
    assert.deepEqual([chybne.hodnoty.odpoved_dne, chybne.hodnoty.plati_do], ['2026-11-01', '2027-09-09']);
    assert.ok(/name="odpoved_dne"[^>]*aria-invalid="true"/.test(chybne.html) && /name="plati_do"[^>]*aria-invalid="true"/.test(chybne.html));
    // Oslovení se mezitím zavřelo: co obsluha napsala, zůstane ke čtení.
    const napsano = (hodnoty) => pred({}, { osloveni: [osl(11, 'zrusena')], otazka: { co: 'zmena', oid: 11, chyba: 'x', pole: [], hodnoty: { zajem: 'ano', cena: '1500', termin: '2027-01-20', odpovedDne: '', platiDo: '', zprava: '', ...hodnoty } } });
    assert.deepEqual(jenKeCteni(await napsano({ odpovedDne: '2026-12-01', platiDo: '2027-01-05' })),
      ['Má zájem, cena za práci 1500, termín 2027-01-20, odpověděla dne 2026-12-01, nabídka platí do 2027-01-05']);
    assert.deepEqual(jenKeCteni(await napsano({})), ['Má zájem, cena za práci 1500, termín 2027-01-20']);
  });

  test('zrušená zakázka: příze, na kterou se čeká, a návrat téže pletařce', async () => {
    const zrusena = async (p, osloveni = [osl(12, 'odeslano')]) => vKarte(await karta({
      osloveni: [osl(11, 'zrusena', { cena_prace: 1500, termin: new Date('2027-01-20T00:00:00Z') }), ...osloveni], otazky: [], veHre: [], zakazka: { krok: null, vybrana: null, pletarky: { 11: { vratit: false, potvrzeno: false, cekaNaPrizi: false, ...p } } },
    }));
    assert.deepEqual(akce(await zrusena({})).filter((x) => x.startsWith('11/')), []);
    const prize = await zrusena({ cekaNaPrizi: true });
    assert.ok(prize.includes('Čeká se na vrácení příze</span>'));
    assert.equal(potvrzeni(formular(prize, '/11/prize-zpet')), 'Vrátila pletařka Pletařka 11 přízi? Zapíše se to k zakázce, nikomu nic neodejde.');
    assert.ok(formular(prize, '/11/prize-zpet').html.includes('>Příze je zpátky</button>') && !formular(prize, '/11/vratit-zakazku'));

    const domluvena = jenText(await zrusena({ potvrzeno: true, dohoda: { cena: 1800, termin: '2027-02-17', posunuty: false } }, []));
    assert.ok(domluvena.includes('1 800 Kč za práci termín 17. 2. 2027') && !domluvena.includes('1 500 Kč'), 'platná dohoda, ne původní nabídka');

    const navrat = formular(await zrusena({ vratit: true }), '/11/vratit-zakazku');
    assert.ok(navrat.html.includes('>Vrátit zakázku téže pletařce</button>'));
    assert.ok(!(await zrusena({ vratit: true })).includes('Čeká se na vrácení příze'));
    assert.equal(potvrzeni(navrat), 'Vrátit zakázku pletařce Pletařka 11? Její nabídka se zase otevře, potom pletařku znovu vyberte.');
    const sFotkami = { vratit: true, fotky: [1, 2, 3].map((id) => ({ id, verejneId: String(id).padStart(32, '0'), druh: 'kus', popis: 'Hotový kus', missing: false })) };
    assert.equal(potvrzeni(formular(await zrusena(sFotkami), '/11/vratit-zakazku')),
      'Vrátit zakázku pletařce Pletařka 11? Její nabídka se zase otevře, potom pletařku znovu vyberte. Fotky hotového kusu, které u zakázky už jsou (3), se tím natrvalo smažou.');
    assert.ok(!potvrzeni(formular(await zrusena({ ...sFotkami, potvrzeno: true }), '/11/vratit-zakazku')).includes('smažou'), 'se závazným potvrzením zůstanou');
    assert.equal(potvrzeni(formular(await zrusena({ vratit: true, potvrzeno: true }), '/11/vratit-zakazku')),
      'Vrátit zakázku pletařce Pletařka 11? Závazné potvrzení platí dál a pletařka dostane e-mail, že zakázka pokračuje. Ostatní, které čekají (1), dostanou e-mail „Zakázku jsme zadali jinde“.');
    assert.equal(potvrzeni(formular(await zrusena({ vratit: true, potvrzeno: true }, []), '/11/vratit-zakazku')),
      'Vrátit zakázku pletařce Pletařka 11? Závazné potvrzení platí dál a pletařka dostane e-mail, že zakázka pokračuje.');
  });

  test('bez identity e-mailů e-shopu: po výběru se řekne, že neodejde ani závazné potvrzení', async () => {
    const znackaPletarek = { chybi: ['email_reply_to'] };
    assert.ok(vKarte(await vybrana({ znackaPletarek })).includes('do té doby neodejde ani závazné potvrzení'));
    assert.ok(vKarte(await pred({}, { znackaPletarek })).includes('do té doby nejde rozeslat, vybrat ani poslat znovu'));
  });
});

describe('seznam poptávek: kde je na tahu obsluha', () => {
  const seznam = (prepis = {}) => vykresliStranku('accounting/poptavky', {
    total: 2, strany: strankovani({ cesta: CESTA, query: {}, celkem: 2, zachovat: [] }), filtry: { q: '', zdroj: '', kontakt: '', firma: '' },
    tab: 'nove', pocty: { nove: 2, rozpracovane: 0, uzavrene: 0, 'ke-smazani': 0, vse: 2 }, STAVY_POPISKY: STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK,
    KANALY, JAZYKY, shop: null, eshopy: [DILNA], vsechny: [DILNA], SEIL, souhrny: { celkem: { celkem: 2, nove: 2 } }, eshopPodleId: { 2: DILNA },
    kontaktFiltr: null, firmaFiltr: null, typy: [], dnes: '2026-12-28', smazano: false, presunuto: false, error: null,
    poptavky: ['pop1', 'pop2'].map((id) => ({ id, cislo: `POP26-${id}`, shop_id: 2, zdroj: 'eshop', typ: 'Upletení', nazev: 'Svetr', stav: 'objednana', jmeno: 'Jana', email: '',
      telefon: '', firma: '', prijato_at: kdy(1), smazat_po: null, shop_order_id: null, priloh: 0, ceka_dotaz: id === 'pop1' })), ...prepis,
  });
  const radek = (html, id) => html.slice(html.indexOf(`data-href="${CESTA}/${id}"`), html.indexOf('</tr>', html.indexOf(`data-href="${CESTA}/${id}"`)));

  test('značka u řádku vedle čekajícího dotazu, celá věta po najetí; bez značky nic', async () => {
    const html = await seznam({ znacky: { pop1: { znacka: 'Poslat přízi', veta: 'Pošlete přízi, ať dorazí do "7. 1."' } } });
    assert.match(radek(html, 'pop1'), /Dotaz pletařky<\/span> <span class="badge badge-varovani" style="margin-top:3px;" title="Pošlete přízi, ať dorazí do &#34;7\. 1\.&#34;">Poslat přízi<\/span><\/td>/);
    assert.ok(!radek(html, 'pop2').includes('badge-varovani'));
    assert.ok(!radek(await seznam(), 'pop2').includes('badge-varovani'), 'starší data bez proměnné');
  });
});

describe('živnost podle ARES na kartě (public/js/zivnost.js)', () => {
  const SKRIPT = readFileSync(new URL('../public/js/zivnost.js', import.meta.url), 'utf8');

  /** Spustí skript nad místy pro živnost. `odpovez` je fetch. Vrací { mista, dotazy, prubeh (texty hned po spuštění) }. */
  async function spust(ids, odpovez) {
    const mista = ids.map((id) => {
      const tridy = new Set();
      return { dataset: { zivnost: String(id) }, hidden: true, textContent: '', tridy, classList: { toggle: (t, ano) => { if (ano) tridy.add(t); else tridy.delete(t); } } };
    });
    const dotazy = [];
    const karty = { dataset: { zivnostAdresa: `${URL_P}/pletarky/zivnost` }, querySelectorAll: () => mista };
    const document = { querySelector: (s) => (s === '[data-zivnost-adresa]' ? karty : null) };
    new Function('document', 'fetch', SKRIPT)(document, async (adresa, volby) => { dotazy.push([adresa, volby.headers.Accept]); return odpovez(); });
    const prubeh = mista.map((m) => [m.textContent, m.hidden]);
    for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
    return { mista, dotazy, prubeh, vysledek: mista.map((m) => [m.textContent, m.hidden, m.tridy.has('pop-pletarky-chyba')]) };
  }
  const json = (data) => () => ({ ok: true, json: async () => data });

  test('stránka na ARES nečeká: nejdřív řekne, že ověřuje, potom výsledek; jantarově jen problém', async () => {
    const zivnosti = {
      1: { stav: 'plati', text: 'Volná živnost podle ARES platí.', dph: null }, 2: { stav: 'zanikla', text: 'Volná živnost podle ARES skončila.', dph: null },
      3: { stav: 'plati', text: 'Volná živnost podle ARES platí.', dph: 'Podle ARES je plátce DPH, zaškrtněte to na kartě pletařky.' },
      4: { stav: 'nezjisteno', text: 'Živnost se teď nepodařilo ověřit.', dph: null }, 6: { stav: 'neni', text: 'Podle ARES u tohoto IČO volná živnost není.', dph: null },
      7: { stav: 'prerusena', text: 'Volná živnost je podle ARES přerušená.', dph: null },
    };
    const { dotazy, prubeh, vysledek } = await spust([1, 2, 3, 4, 5, 6, 7], json(zivnosti));
    assert.deepEqual(dotazy, [[`${URL_P}/pletarky/zivnost`, 'application/json']], 'jeden dotaz na celou kartu');
    assert.deepEqual(prubeh, Array(7).fill(['Ověřuji živnost podle ARES…', false]));
    assert.deepEqual(vysledek, [
      ['Volná živnost podle ARES platí.', false, false], ['Volná živnost podle ARES skončila.', false, true],
      ['Volná živnost podle ARES platí. Podle ARES je plátce DPH, zaškrtněte to na kartě pletařky.', false, true],
      ['Živnost se teď nepodařilo ověřit.', false, false], ['', true, false], ['Podle ARES u tohoto IČO volná živnost není.', false, true],
      ['Volná živnost je podle ARES přerušená.', false, true],
    ]);
  });

  test('výpadek nebo vypršelé přihlášení: jen že se ověřit nepodařilo; bez míst se neptá', async () => {
    const nic = [['Živnost se teď nepodařilo ověřit.', false, false]];
    for (const odpovez of [
      () => { throw new Error('síť'); }, () => ({ ok: false, json: async () => ({ error: 'x' }) }), () => ({ ok: true, json: async () => { throw new SyntaxError('<html>'); } }),
    ]) assert.deepEqual((await spust([1], odpovez)).vysledek, nic);
    assert.deepEqual((await spust([], json({}))).dotazy, []);
  });

  test('skript je na stránce, jen když má co doplnit', async () => {
    const SKRIPT_NA_STRANCE = '<script src="/static/js/zivnost.js" defer></script>';
    const uNabidky = (zivnost) => karta({ zakazka: { krok: null, vybrana: null, pletarky: { 11: { udaje: [], zivnost, poVyberu: [], platiDal: false } } } });
    assert.ok((await uNabidky(true)).includes(SKRIPT_NA_STRANCE) && (await vybrana({ z: { zivnost: true } })).includes(SKRIPT_NA_STRANCE));
    for (const html of [await uNabidky(false), await vybrana(), await karta(), await detail({ poptavka: { vyrobni_kroky: false } })]) assert.ok(!html.includes('zivnost.js'));
  });
});

// ── B) Nad databází ────────────────────────────────────────────

const NOW = new Date();
const DNES = prazskeDatum(NOW);
const den = (n) => pridejDny(DNES, n);
const cas = (n) => new Date(NOW.getTime() + n * 86_400_000);
const ODKAZ = 'https://www.na-miru-test.cz/muj-ucet/zakazky';
const PODMINKY = 'https://www.na-miru-test.cz/podminky-pletarky';
const ZNENI = den(-60);
const CISLO_ZASILKY = 'Z1234567890';
const ICO = '27082440';
const MERINO = Object.freeze({ sku: 'VL-MERINO', nazev: 'Merino šedá 100 g', pocet: 6 });
/** Zaplacená zakázka na míru, závaznému potvrzení nic nebrání. */
const ZAPLACENA = Object.freeze({ poptavka: { stav: 'objednana' }, nabidka: { zaplaceno_at: cas(-1) }, objednavka: {} });
const NEZAPLACENA = Object.freeze({ poptavka: { stav: 'objednana' }, nabidka: {}, objednavka: {} });
const VYBRANA = Object.freeze({ stav: 'vybrana', rozhodnuto_at: cas(-4) });
/** Zaplacená objednávka s výdejním místem: podat balík nic nebrání. */
const K_PODANI = Object.freeze({ status: 'Zaplaceno', payment_method: 'Platba kartou', pickup_point_id: '12345', pickup_point_name: 'Brno, trafika U Lípy' });
/** Balík objednávky jde rovnou pletařce, je v něm příze. */
const PLETARCE = Object.freeze({ doruceni: 'prijemce', prijemce_jmeno: 'Drahomíra', prijemce_prijmeni: 'Smyšlená', prijemce_telefon: '+420608000111' });

describe('zakázka na kartě: databáze a server', { skip: PRESKOCIT }, () => {
  const shop = {};
  const u = {};
  const uklid = { users: [], sids: [], osloveni: [] };
  let sql;
  let web;
  let zk;
  let zarazka;
  let fotky;
  let poradi = 0;

  /** Spolupracující pletařka se jménem Drahomíra Smyšlená<pořadí>, výchozí bez IČO a se souhlasem před 20 dny. */
  async function pletarka({ s = shop.b, souhlas = ZNENI, email = null, sloupce = {}, ...profil } = {}) {
    const pl = await zk.pletarka(s, profil);
    const prijmeni = `Smyšlená${++poradi}`;
    await sql`UPDATE crm_contact_shops SET first_name = 'Drahomíra', last_name = ${prijmeni} WHERE shop_id = ${s.id} AND contact_id = (SELECT contact_id FROM pletarky WHERE id = ${pl.id})`;
    if (email) await sql`UPDATE crm_contacts SET email = ${email} WHERE id = (SELECT contact_id FROM pletarky WHERE id = ${pl.id})`;
    if (Object.keys(sloupce).length) await sql`UPDATE pletarky SET ${sql(sloupce)} WHERE id = ${pl.id}`;
    if (souhlas) {
      await sql`INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi, prohlaseni) VALUES (${pl.id}, ${souhlas}, ${cas(-20)}, 'ucet', TRUE, TRUE)`;
    }
    return { ...pl, jmeno: `Drahomíra ${prijmeni}` };
  }
  /** Oslovení, výchozí nabídka 1 500 Kč na termín za 40 dnů, platná ještě 25 dnů. */
  async function oslov(p, pl, sloupce = {}) {
    const o = Number(await zk.oslov(p, pl, {
      stav: 'nabidla', cena_prace: 1500, termin: den(40), odeslano_at: cas(-6), odpoved_at: cas(-5), podminky_verze: ZNENI, ...sloupce,
    }));
    uklid.osloveni.push(o);
    return o;
  }
  /** Další pletařka u téže poptávky. */
  const dalsi = async (p, sloupce = {}, profil = {}) => { const pl = await pletarka({ s: p.s, ...profil }); return { pl, o: await oslov(p, pl, sloupce) }; };

  /**
   * Poptávka s jednou pletařkou. `nabidka` a `objednavka` = sloupce schválené
   * nabídky zákazníkovi a objednávky (null = nejsou), `poptavka` sloupce poptávky,
   * `profil` pletařky, zbytek sloupce oslovení. Vrací { p, pl, o, n, order }.
   */
  async function pripad({ s = shop.b, profil = {}, poptavka: q = {}, nabidka = null, objednavka = null, polozky = [MERINO, PRACE], ...sloupce } = {}) {
    const { p: zaklad } = await zk.poptavka(s, { polozky: [], prijatoAt: cas(-7) });
    const p = { ...zaklad, s, url: await verejna(sql, `${CESTA}/${zaklad.id}`) };
    if (Object.keys(q).length) await sql`UPDATE poptavky SET ${sql(q)} WHERE id = ${p.id}`;
    const c = `${zk.r}-${++poradi}`;
    const [order, n] = [objednavka && `obr-o-${c}`, nabidka && `obr-n-${c}`];
    if (order) {
      await sql`INSERT INTO shop_orders ${sql({
        id: order, shop_id: s.id, order_number: `O${c}`, status: 'Přijata', payment_method: 'Bankovní převod', email: 'zakaznice@na-miru-test.cz', total_price: 4600, ...objednavka,
      })}`;
    }
    if (n) {
      await sql`INSERT INTO nabidky ${sql({
        id: n, cislo: `N${c}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: order, na_miru: true, rozhodnuto_at: cas(-2), ...nabidka,
      })}`;
      await sql`INSERT INTO nabidky_polozky ${sql(polozky.map(({ sku, nazev, pocet }, i) => ({ nabidka_id: n, poradi: i, sku, nazev, pocet })))}`;
    }
    const pl = await pletarka({ s, ...profil });
    return { p, pl, o: await oslov(p, pl, sloupce), n, order };
  }
  /** Snímek smlouvy v oslovení. */
  const snimek = (data = {}) => sql.json({
    cislo: 'POP26-0042', objednavka: '2600123', cena: 1500, termin: den(40), prize: 'Merino šedá 100 g × 6', prizeDo: den(6),
    zadani: { cislo: 'POP26-0042', coUplest: 'Svetr', velikost: '', poznamka: '' }, doplneni: [], predlohy: { pocet: 0, otisky: [] },
    verze: ZNENI, podminkyOdkaz: `${PODMINKY}/${ZNENI}`, pletarkaPlatceDph: false, kdo: null, ...data,
  });
  const potvrzena = ({ smlouva = {}, ...data } = {}) => pripad({ ...ZAPLACENA, ...VYBRANA, potvrzeni: snimek(smlouva), potvrzeno_at: cas(-1), ...data });
  /** Vytvořený štítek s přízí k zakázce. */
  const stitek = (p, pl) => sql`
    INSERT INTO pletarky_stitky (pletarka_id, shop_id, poptavka_id, klic, odesilatel, stav, jmeno, prijmeni, email, misto_id, misto_nazev, hodnota, hmotnost, packet_id)
    VALUES (${pl.id}, ${shop.b.id}, ${p.id}, ${crypto.randomUUID()}, 'na-miru-test.cz', 'vytvorena', 'Drahomíra', 'Smyšlená', ${pl.email}, '12345', 'Praha 7', 1250, 1, ${String(++poradi)})`;

  const naKarte = async (p, limitBezIco = 2) => zakazkaNaKarte(sql, { poptavkaId: p.id, osloveni: await osloveniPoptavky(sql, p.id), limitBezIco });
  const radek = async (o) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${o}`)[0];
  const stav = async (o) => (await radek(o))?.stav;
  const zaznam = async (p) => (await sql`SELECT stav, zhotovitel, modified_by FROM poptavky WHERE id = ${p.id}`)[0];
  const udalosti = async (p, akceUdalosti) => (await sql`
    SELECT detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND detail->>'akce' = ${akceUdalosti} ORDER BY id`).map((x) => [x.detail, x.created_by]);
  /** Podstrčený odesílatel: komu co odešlo. */
  const schranka = () => { const odeslane = []; return { odeslane, volby: { posli: async (z) => { odeslane.push(z); return { id: 'test' }; }, push: async () => {}, odstupMs: 0, cekej: async () => {} } }; };
  const zpracuj = (volby) => (db, zakazky) => zpracujZakazky(db, { ...zakazky, ...volby });

  /** Uživatel: vse = správce se všemi systémy, povolit a zakazat = klíče přístupu, podprojekty = omezený na vybrané e-shopy. */
  async function uzivatel(klic, { vse = false, povolit = [], zakazat = [], podprojekty = null } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`obr-${klic}-${zk.r}@na-miru-test.cz`}, 'x', 'Olga', ${klic}, ${vse}, TRUE, ${podprojekty !== null}) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of [...povolit, ...zakazat]) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, ${povolit.includes(k)})`;
    if (vse) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    if (podprojekty) await dejPodprojekty(sql, x.id, podprojekty);
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    u[klic] = { ...x, cookie, ...pozadavky(cookie) };
  }
  const detailHtml = async (p, dotaz = '', kdo = u.vse) => { const res = await kdo.get(`${p.url}${dotaz}`); assert.equal(res.status, 200); return res.text(); };
  const kartaHtml = async (p, dotaz = '', kdo = u.vse) => vKarte(await detailHtml(p, dotaz, kdo));
  /** Odešle formulář z karty tak, jak na ní je, `pole` jsou to, co doplní obsluha. Vrací adresu bez cesty na detail. */
  async function odesli(p, konec, pole = {}, kdo = u.vse) {
    const f = formular(await kartaHtml(p, '', kdo), konec);
    assert.ok(f, `formulář ${konec} na kartě je`);
    return posli(p, f.akce.slice(p.url.length + 1), { ...f.hodnoty, ...pole }, kdo);
  }
  async function posli(p, cesta, telo = {}, kdo = u.vse) {
    const res = await kdo.post(`${p.url}/${cesta.replace(/#.*$/, '')}`, telo);
    assert.equal(res.status, 302, res.status === 302 ? '' : alert(await res.text()));
    return res.headers.get('location').replace(p.url, '');
  }
  /** Počká, až server stojí na zámku, který drží spojení `pid` (nejvýš 10 vteřin). */
  async function serverCeka(pid) {
    for (let i = 0; i < 200; i++) {
      const [x] = await sql`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (x.n) return;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.fail('server na zámku nečeká');
  }
  const ulozeno = (kod) => `?saved=pletarky-${kod}#pletarky`;
  const chyba = (kod) => `?error=pletarky-${kod}#pletarky`;
  /** Hláška v kartě po přesměrování. */
  const hlaska = async (p, adresa) => jenText(/data-hlaska>([\s\S]*?)<\/div>/.exec(await kartaHtml(p, adresa.replace(/#.*$/, '')))?.[1] ?? '');
  /** Formulář neprošel: stav, a karta vykreslená znovu. */
  async function neprosel(p, cesta, telo, status = 422) {
    const res = await u.vse.post(`${p.url}/${cesta}`, telo);
    const html = await res.text();
    assert.equal(res.status, status, html.slice(0, 200));
    assert.ok(!html.includes(`${CESTA}/${p.id}`), 'adresy na stránce nesou veřejné ID');
    return vKarte(html);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    zk = zakazkyKTestu(sql);
    fotky = fotkyKTestu(sql);
    const nastaveni = { vyrobni_kroky: true, pletarky_odkaz: ODKAZ, podminky_odkaz: PODMINKY };
    shop.b = await zk.eshop(nastaveni);
    shop.c = await zk.eshop(nastaveni);
    shop.bezKroku = await zk.eshop({ ...nastaveni, vyrobni_kroky: false });
    shop.bezPodminek = await zk.eshop({ ...nastaveni, podminky_odkaz: '' });
    shop.neuplna = await zk.eshop(nastaveni, { email_from_name: '', email_from_address: '', email_reply_to: '' });
    // E-shopy, jejichž web podává balíky. Podací štítek server ze Zásilkovny nestáhne, nemá k ní heslo.
    web = await webEshopu(sql);
    shop.w = await zk.eshop({ ...nastaveni, stitek_v_emailu: false }, web.sloupce);
    shop.seStitkem = await zk.eshop(nastaveni, web.sloupce);
    const { podprojekt } = await projektSEshopy(sql, { firmaId: `obr-${zk.r}`, nazev: `Projekt ${zk.r}`, eshopy: [shop.c.id] });
    await uzivatel('vse', { vse: true });
    await uzivatel('odmeny', { vse: true, povolit: ['ucetnictvi.odmeny-pletarek'] });
    await uzivatel('bezPrava', { zakazat: ['ucetnictvi.poptavky'] });
    await uzivatel('bezPletarek', { vse: true, zakazat: ['crm.pletarky', 'nastaveni.eshopy', 'nastaveni.firma'] });
    await uzivatel('bezObjednavek', { zakazat: ['ucetnictvi.objednavky'] });
    await uzivatel('cizi');
    await uzivatel('omezeny', { podprojekty: [podprojekt.get(shop.c.id)] });
    // Nejstarší zakázka drží plánovač serveru, dokud test neskončí: k ostatním, které by měl co poslat, se nedostane.
    const nejstarsi = await pripad({ ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'objednana', created_at: new Date(0) } });
    zarazka = await drzet((tx) => tx`SELECT id FROM poptavky WHERE id = ${nejstarsi.p.id} FOR UPDATE`);
  });

  after(async () => {
    if (!sql) return;
    await zarazka?.konec();
    await sql`DELETE FROM notification_log WHERE event_type = 'pletarky_zakazka' AND split_part(event_key, ':', 2) = ANY(${uklid.osloveni.map(String)})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await fotky.uklid();
    await sql`DELETE FROM pletarky_odmeny WHERE osloveni_id = ANY(${uklid.osloveni})`;
    await zk.uklid();
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM projects WHERE company_id = ${`obr-${zk.r}`}`;
    await sql`DELETE FROM crm_companies WHERE id = ${`obr-${zk.r}`}`;
    await sql.end();
    await closeAll();
    await web?.konec();
  });

  // ── Před výběrem ─────────────────────────────────────────────

  test('tři nabídky: živnost u IČO, kolikátá zakázka bez IČO, prošlá s prodloužením; u ostatních nic', async () => {
    const { p, o } = await pripad({ profil: { ico: ICO } });
    const druha = await dalsi(p);
    await pripad({ ...ZAPLACENA, ...VYBRANA }).then(({ o: jina }) => sql`UPDATE poptavky_pletarky SET pletarka_id = ${druha.pl.id} WHERE id = ${jina}`);
    const prosla = await dalsi(p, { odpoved_at: cas(-31), odeslano_at: cas(-33) }, { souhlas: null });
    const bez = await dalsi(p, { stav: 'odeslano', cena_prace: null, termin: null, odpoved_at: null });
    const { krok: k, vybrana: v, pletarky } = await naKarte(p);
    assert.deepEqual([k, v, Object.keys(pletarky).map(Number).sort()], [null, null, [o, druha.o, prosla.o].sort()], bez.o);
    const texty = (id) => pletarky[id].udaje.map((x) => [x.text, x.varovani]);
    const souhlas = [`Podmínky odsouhlasila ${ceskeDatum(den(-20))}`, false];
    assert.deepEqual(texty(o), [[`Nabídka platí do ${ceskeDatum(den(25))}`, false], souhlas]);
    assert.deepEqual([pletarky[o].zivnost, pletarky[o].platiDal], [true, false]);
    assert.deepEqual(texty(druha.o), [[`Nabídka platí do ${ceskeDatum(den(25))}`, false], souhlas, ['Bez IČO, byla by to 2. zakázka za 12 měsíců (nejvýš 2).', false]]);
    assert.deepEqual([pletarky[druha.o].zivnost, pletarky[druha.o].platiDal], [false, false]);
    assert.deepEqual(texty(prosla.o), [[`Nabídka vypršela ${ceskeDatum(den(-1))}`, true], ['Podmínky zatím neodsouhlasila', false], ['Bez IČO, byla by to 1. zakázka za 12 měsíců (nejvýš 2).', false]]);
    assert.equal(pletarky[prosla.o].platiDal, true);
  });

  test('zakázky bez IČO: na limitu a s limitem nula varuje, výběr nezastaví', async () => {
    const { p, pl, o } = await pripad();
    const posledni = async (limit) => { const x = (await naKarte(p, limit)).pletarky[o]; return x.udaje.at(-1); };
    assert.deepEqual(await posledni(1), { text: 'Bez IČO, byla by to 1. zakázka za 12 měsíců (nejvýš 1).', varovani: false });
    assert.deepEqual(await posledni(0), { text: 'Bez IČO. Zakázku by měla dělat na živnost.', varovani: true });
    for (const [i, text] of [[1, 'Bez IČO už má 1 zakázku za 12 měsíců.'], [2, 'Bez IČO už má 2 zakázky za 12 měsíců.'], [5, 'Bez IČO už má 5 zakázek za 12 měsíců.']]) {
      for (let n = (await sql`SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE pletarka_id = ${pl.id} AND stav = 'vybrana'`)[0].n; n < i; n++) {
        const jina = await pripad({ ...ZAPLACENA, ...VYBRANA });
        await sql`UPDATE poptavky_pletarky SET pletarka_id = ${pl.id} WHERE id = ${jina.o}`;
      }
      assert.deepEqual(await posledni(i), { text: `${text} Další by měla dělat na živnost.`, varovani: true });
    }
    assert.equal((await vybratPletarku(sql, { osloveniId: o, ...schranka().volby })).ok, true);
  });

  test('prohlášení bez IČO a uběhlý termín: řekne, co chybí; nabídku s uběhlým terminem neprodlouží', async () => {
    const texty = async (data) => { const { p, o } = await pripad(data); const x = (await naKarte(p)).pletarky[o]; return [x.udaje.filter((y) => y.varovani).map((y) => y.text), x.platiDal]; };
    assert.deepEqual(await texty({ odpoved_at: cas(-31), odeslano_at: cas(-33), termin: den(-1) }), [[`Nabídka vypršela ${ceskeDatum(den(-1))}`, 'Termín už uběhl, domluvte nový a zapište ho'], false]);
    assert.deepEqual(await texty({ odpoved_at: cas(-31), odeslano_at: cas(-33), termin: DNES }), [[`Nabídka vypršela ${ceskeDatum(den(-1))}`], true], 'termín dnes ještě jde');
    assert.deepEqual(await texty({ odpoved_at: cas(-30), odeslano_at: cas(-33) }), [[], false], 'nabídka dnes ještě platí');
    assert.deepEqual(await texty({ termin: den(-1) }), [['Termín už uběhl, domluvte nový a zapište ho'], false], 'nabídka platí, termín už ne');
    const { p, pl, o } = await pripad();
    await sql`UPDATE pletarky_podminky SET prohlaseni = FALSE WHERE pletarka_id = ${pl.id}`;
    const varovani = async () => (await naKarte(p)).pletarky[o].udaje.filter((x) => x.varovani).map((x) => x.text);
    assert.deepEqual(await varovani(), ['Chybí prohlášení o práci bez IČO']);
    await sql`UPDATE pletarky_podminky SET prohlaseni = TRUE, potvrzeno_at = ${cas(-400)} WHERE pletarka_id = ${pl.id}`;
    const [veta] = await varovani();
    assert.match(veta, /^Prohlášení o práci bez IČO platilo do \d+\. \d+\. \d{4}$/);
    await sql`UPDATE pletarky SET ico = ${ICO} WHERE id = ${pl.id}`;
    assert.deepEqual(await varovani(), [], 's IČO prohlášení nepotřebuje');
  });

  test('co potvrzení výběru slíbí, to se po výběru stane: vrátit, vyměnit a hned závazné potvrzení', async () => {
    const VRATIT = 'Výběr půjde vrátit jen do schválení nabídky.';
    const VYMENIT = 'Výběr už nepůjde vrátit, jen pletařku vyměnit.';
    const ANI_JEDNO = 'Výběr už nepůjde vrátit.';
    const HNED = `Hned jí odejde závazné potvrzení za 1\u00A0500 Kč s termínem ${ceskeDatum(den(40))} a vznikne smlouva.`;
    const BEZ_PRACE = 'Ve schválené nabídce chybí řádek Práce pletařky a zákazník nedostal poučení, že od smlouvy nejde odstoupit. Nejdřív se s ním domluvte.';
    for (const [popis, data, vety] of [
      ['bez nabídky', {}, [VRATIT]],
      ['nabídka u zákazníka', { nabidka: { stav: 'odeslana', na_miru: false, rozhodnuto_at: null } }, [VRATIT]],
      ['schválená, nezaplacená', NEZAPLACENA, [VYMENIT]],
      ['zaplacená', ZAPLACENA, [VYMENIT, HNED]],
      ['zaplacená nabídka, která na míru ještě není', { ...ZAPLACENA, nabidka: { zaplaceno_at: cas(-1), na_miru: false }, polozky: [MERINO] }, [VYMENIT, BEZ_PRACE, HNED]],
      ['zaplacená, bez souhlasu', { ...ZAPLACENA, profil: { souhlas: null } }, [VYMENIT]],
      ['zaplacená, prošlá nabídka', { ...ZAPLACENA, plati_do: den(-1) }, [VYMENIT]],
      ['zaplacená, těsný termín', { ...ZAPLACENA, termin: den(12) }, [VYMENIT]],
      ['zaplacená, příze se nepozná', { ...ZAPLACENA, polozky: [PRACE] }, [VYMENIT]],
      ['zaplacená, e-shop bez podmínek', { ...ZAPLACENA, s: shop.bezPodminek }, [VYMENIT]],
      ['objednávka na dobírku', { ...NEZAPLACENA, objednavka: { payment_method: 'Dobírka' } }, [VYMENIT]],
      ['zaplacená, balík s kusem je podaný', { ...ZAPLACENA, objednavka: { tracking_number: CISLO_ZASILKY } }, [ANI_JEDNO, HNED]],
    ]) {
      const { p, o } = await pripad(data);
      const { poVyberu, hned } = (await naKarte(p)).pletarky[o];
      assert.deepEqual([poVyberu, hned], [vety, vety.includes(HNED)], popis);
      const s = schranka();
      assert.equal((await vybratPletarku(sql, { osloveniId: o, ...s.volby })).ok, true, popis);
      const [z] = await nactiZakazky(sql, { osloveniIds: [o] });
      assert.equal(z.potvrzeno_at !== null, poVyberu.includes(HNED), `${popis}: závazné potvrzení`);
      assert.equal(moznostiVyberu({ ...z, potvrzeno_at: null }).akce, { [VRATIT]: 'vratit', [VYMENIT]: 'vymenit', [ANI_JEDNO]: null }[poVyberu[0]], popis);
    }
  });

  // ── Vybraná ──────────────────────────────────────────────────

  test('vybraná podle toho, kde zakázka je: krok, hlavní tlačítko, co nejdřív a co ještě jde', async () => {
    const PROSLA = { odpoved_at: cas(-31), odeslano_at: cas(-33) };
    const NEJDRIV = {
      nastaveni: 'Nejdřív ale doplňte v nastavení e-shopu odkaz na podmínky spolupráce.', souhlas: 'Nejdřív ale potřebujete její souhlas s podmínkami.',
      platnost: 'Nejdřív ale ověřte, že její nabídka platí dál.', termin: 'Nejdřív ale domluvte nový termín a zapište ho.',
    };
    const ROZJETA = { potvrdit_samo: false };
    // [popis, data, krok, tlačítko, nejdřív, co jde: v = vrátit, V = vyměnit, d = dohoda, p = platí dál, z = závazné potvrzení]
    for (const [popis, data, kod, tlacitko, nejdriv, jde] of [
      ['bez nabídky', {}, 'nabidka', null, null, 'vdp'],
      ['před zaplacením', NEZAPLACENA, 'ceka-zaplaceni', null, null, 'Vdp'],
      ['před zaplacením, prošlá', { ...NEZAPLACENA, ...PROSLA }, 'ceka-zaplaceni', null, null, 'Vdp'],
      ['nabídka je čerstvá', { odpoved_at: cas(0) }, 'nabidka', null, null, 'vd'],
      ['nabídka od včerejška', { odpoved_at: cas(-1) }, 'nabidka', null, null, 'vdp'],
      ['dobírka', { ...NEZAPLACENA, objednavka: { payment_method: 'Dobírka' } }, 'ceka-zaplaceni', 'poslat-potvrzeni', null, 'Vdpz'],
      ['chybí souhlas', { ...ZAPLACENA, profil: { souhlas: null } }, 'souhlas', 'zapsat-souhlas', null, 'Vdp'],
      ['prošlá', { ...ZAPLACENA, ...PROSLA }, 'platnost', 'prodlouzit', null, 'Vdp'],
      ['prošlá i s termínem', { ...ZAPLACENA, ...PROSLA, termin: den(-2) }, 'termin', 'dohoda', null, 'Vd'],
      ['těsný termín a chybí souhlas', { ...ZAPLACENA, termin: den(12), profil: { souhlas: null } }, 'termin', 'dohoda', null, 'Vdp'],
      ['těsný termín', { ...ZAPLACENA, termin: den(12) }, 'termin', 'dohoda', null, 'Vdpz'],
      ['uběhlý termín', { ...ZAPLACENA, termin: den(-1), plati_do: den(3) }, 'termin', 'dohoda', null, 'Vd'],
      ['příze se nepozná', { ...ZAPLACENA, polozky: [PRACE] }, 'prize', 'poslat-potvrzeni', null, 'Vdpz'],
      ['nespolupracuje', { ...ZAPLACENA, profil: { sloupce: { stav: 'nespolupracuje' } } }, 'nespolupracuje', 'poslat-potvrzeni', null, 'Vdpz'],
      ['nespolupracuje a chybí souhlas', { ...ZAPLACENA, profil: { souhlas: null, sloupce: { stav: 'nespolupracuje' } } }, 'nespolupracuje', 'zapsat-souhlas', 'souhlas', 'Vdp'],
      ['nespolupracuje a prošlá', { ...ZAPLACENA, ...PROSLA, profil: { sloupce: { stav: 'nespolupracuje' } } }, 'nespolupracuje', 'prodlouzit', 'platnost', 'Vdp'],
      ['nespolupracuje a uběhl termín', { ...ZAPLACENA, ...PROSLA, termin: den(-2), profil: { sloupce: { stav: 'nespolupracuje' } } }, 'nespolupracuje', 'dohoda', 'termin', 'Vd'],
      ['bez odkazu na podmínky', { ...ZAPLACENA, s: shop.bezPodminek }, 'nastaveni', 'nastaveni', null, 'Vdp'],
      ['rozjetá', { ...ZAPLACENA, ...ROZJETA }, 'poslat-prizi', 'stitek', null, 'Vdz'],
      ['rozjetá a chybí souhlas', { ...ZAPLACENA, ...ROZJETA, profil: { souhlas: null } }, 'poslat-prizi', 'stitek', 'souhlas', 'Vd'],
      ['rozjetá a prošlá', { ...ZAPLACENA, ...ROZJETA, ...PROSLA }, 'poslat-prizi', 'stitek', 'platnost', 'Vdp'],
      ['rozjetá, prošlá i s termínem', { ...ZAPLACENA, ...ROZJETA, ...PROSLA, termin: den(-2) }, 'poslat-prizi', 'stitek', 'termin', 'Vd'],
      ['rozjetá, e-shop bez podmínek', { ...ZAPLACENA, ...ROZJETA, s: shop.bezPodminek }, 'poslat-prizi', 'stitek', null, 'Vd'],
      ['stornovaná', { ...ZAPLACENA, objednavka: { status: 'Stornována' } }, 'stornovana', 'zrusit-poptavku', null, 'Vdp'],
    ]) {
      const { p, o } = await pripad({ ...VYBRANA, ...data });
      const { krok: k, vybrana: v } = await naKarte(p);
      assert.equal(k.kod, kod, popis);
      assert.deepEqual([v.id, v.tlacitko, v.nejdriv?.text ?? null], [o, tlacitko, nejdriv && NEJDRIV[nejdriv]], popis);
      const moznostiKarty = [{ vratit: 'v', vymenit: 'V' }[v.vyber.akce], v.dohoda && 'd', v.platiDal && 'p', v.potvrzeni && 'z'].filter(Boolean).join('');
      assert.equal(moznostiKarty, jde, popis);
      // Tlačítko v rámečku nikdy nevede na nic, co by karta nemohla nabídnout.
      if (v.tlacitko === 'dohoda') assert.ok(v.dohoda, popis);
      if (v.tlacitko === 'prodlouzit') assert.ok(v.platiDal, popis);
      if (v.tlacitko === 'poslat-potvrzeni') assert.ok(v.potvrzeni, popis);
    }
  });

  test('po závazném potvrzení: cena a termín podle dohody, bez nabídky a živnosti; po předání už měnit nejde', async () => {
    const { p, o } = await potvrzena({ profil: { ico: ICO }, zmeny: sql.json([{ kdy: NOW.toISOString(), kdo: null, cena: 1800, termin: den(50) }]) });
    const { krok: k, vybrana: v } = await naKarte(p);
    assert.equal(k.kod, 'poslat-prizi');
    assert.deepEqual([v.cena, v.termin, v.udaje, v.zivnost, v.platiDal, v.potvrzeni, v.bezPotvrzeni], [1800, den(50), [], false, null, null, '']);
    assert.deepEqual([v.vyber.akce, v.dohoda], ['vymenit', { poPotvrzeni: true, hned: false }]);
    assert.ok(v.potvrzeno instanceof Date);
    await sql`UPDATE poptavky_pletarky SET predano_at = NOW() WHERE id = ${o}`;
    const po = (await naKarte(p)).vybrana;
    assert.deepEqual([po.vyber.akce, po.dohoda], [null, null]);
    // Kus jede, i když den předání v poptávce ještě není.
    for (const [popis, data] of [
      ['ručně na Odeslaná zákazníkovi', { poptavka: { stav: 'odeslana_zakaznikovi' } }],
      ['balík převzal dopravce', { poptavka: { stav: 'poslat_zakaznikovi' }, objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'departed' } }],
    ]) assert.equal((await naKarte((await potvrzena(data)).p)).vybrana.dohoda, null, popis);
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
    const hotova = await naKarte(p);
    assert.deepEqual([hotova.krok.kod, hotova.vybrana.cena, hotova.vybrana.termin, hotova.vybrana.udaje], ['objednavka-nevyrizena', 1800, den(50), []]);
    assert.ok(!('vyber' in hotova.vybrana) && !('kroky' in hotova.vybrana), 'uzavřená: jen co platilo, krok mluví o objednávce');
  });

  test('živnost a nabídka u vybrané jen do závazného potvrzení; rozjetá zakázka je neřeší', async () => {
    const pred = (await naKarte((await pripad({ ...NEZAPLACENA, ...VYBRANA, profil: { ico: ICO } })).p)).vybrana;
    assert.deepEqual([pred.zivnost, pred.udaje.map((x) => x.text)], [true, [`Nabídka platí do ${ceskeDatum(den(25))}`, `Podmínky odsouhlasila ${ceskeDatum(den(-20))}`]]);
    const rozjeta = (await naKarte((await pripad({ ...ZAPLACENA, ...VYBRANA, potvrdit_samo: false, profil: { ico: ICO } })).p)).vybrana;
    assert.deepEqual([rozjeta.zivnost, rozjeta.udaje], [false, []]);
    // Vybraná dřív, než poslala nabídku: o platnosti není co říct ani co prodlužovat.
    const bez = async (data) => { const v = (await naKarte((await pripad({ ...VYBRANA, ...data })).p)).vybrana; return [v.udaje.map((x) => x.text), v.platiDal, v.zivnost]; };
    assert.deepEqual(await bez({ cena_prace: null, termin: null, odpoved_at: null }), [[`Podmínky odsouhlasila ${ceskeDatum(den(-20))}`], null, false], 'bez IČO není co ověřovat');
    assert.equal((await bez({ cena_prace: null }))[1], null, 'bez ceny');
  });

  test('druhé tlačítko podle kroku; dny předání jen tam, kde je nezapíše sledování zásilek', async () => {
    const kus = (stavPoptavky) => ({ poptavka: { stav: stavPoptavky }, upleteno_at: cas(-2) });
    const sCislem = (data = {}) => ({ objednavka: { tracking_number: CISLO_ZASILKY, ...data } });
    const VLASTNI = { nabidka: { zaplaceno_at: cas(-1), ...PLETARCE }, zasilka_cislo: CISLO_ZASILKY };
    for (const [popis, { stitekSPrizi, ...data }, kod, druhe] of [
      ['příze se má poslat', {}, 'poslat-prizi', 'stitek-vyrobku'],
      ['štítek s přízí je vytvořený', { stitekSPrizi: true }, 'odeslat-prizi', 'stitek-vyrobku'],
      ['plete', { poptavka: { stav: 'prize_odeslana' } }, 'plete', null],
      ['fotky ke kontrole', kus('prize_odeslana'), 'kontrola', 'doplnit'],
      ['balík zatím není', kus('poslat_zakaznikovi'), 'balik', null],
      ['číslo má, kus jede v balíku objednávky', { ...kus('poslat_zakaznikovi'), ...sCislem() }, 'podani', null],
      ['číslo má, zásilku založila obsluha', { ...kus('poslat_zakaznikovi'), ...VLASTNI }, 'podani', 'dny'],
      ['na cestě, balík objednávky převzal dopravce', { ...kus('odeslana_zakaznikovi'), ...sCislem({ packet_status: 'departed', packet_status_at: cas(-1) }), predano_at: cas(-1) }, 'na-ceste', null],
      ['na cestě, dopravce o balíku neví', { ...kus('odeslana_zakaznikovi'), ...sCislem(), predano_at: cas(-1) }, 'na-ceste', 'dny'],
      ['na cestě, den předání chybí', kus('odeslana_zakaznikovi'), 'na-ceste', 'dny'],
      ['na cestě v zásilce, kterou založila obsluha', { ...kus('odeslana_zakaznikovi'), ...VLASTNI, predano_at: cas(-1) }, 'na-ceste', 'dny'],
      ['zákazník kus převzal', { ...kus('odeslana_zakaznikovi'), doruceno_at: cas(-1) }, 'odmena-vyrizuje', null],
    ]) {
      const { p, pl, o } = await potvrzena(data);
      if (stitekSPrizi) await stitek(p, pl);
      if (kod === 'podani') await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data, pokusu, odeslano_at) VALUES (${o}, 'kod', ${CISLO_ZASILKY}, '{}', 1, NOW())`;
      const { krok: k, vybrana: v } = await naKarte(p);
      assert.deepEqual([k.kod, v.druhe], [kod, druhe], popis);
      if (druhe === 'doplnit') assert.ok(v.kus.doplnit, popis);
      if (druhe === 'dny') assert.ok(v.dny.predano && v.dny.prevzato, popis);
    }
  });

  test('kdy kus předala a kdy ho zákazník převzal: věta na kartě, odkud den je, a co jde zapsat i po skončení', async () => {
    const kus = (stavPoptavky, data = {}) => ({ poptavka: { stav: stavPoptavky }, upleteno_at: cas(-4), ...data });
    const DORUCENO = { objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'delivered', packet_status_at: cas(-2), doruceno_at: cas(-2) } };
    const dny = async (data) => { const { p, o } = await potvrzena(data); const k = await naKarte(p); return (k.vybrana ?? k.pletarky[o]).dny; };
    const [predala, D1, D2, D3] = [`Pletařka kus předala dopravci ${ceskeDatum(den(-3))}.`, den(-1), den(-2), den(-3)];
    const zapis = (dne) => ({ den: dne, od: den(-4), do: DNES });

    assert.deepEqual(await dny(kus('prize_odeslana')), DNY, 'kus ještě nesmí k zákazníkovi');
    assert.deepEqual(await dny(kus('poslat_zakaznikovi')), { ...DNY, predano: zapis(null), prevzato: zapis(null) });
    assert.deepEqual(await dny(kus('odeslana_zakaznikovi', { ...DORUCENO, predano_at: cas(-3) })),
      { ...DNY, predano: zapis(D3), prevzato: zapis(null), prevzalPodle: D2, text: `${predala} Zákazník ho převzal ${ceskeDatum(D2)} podle Zásilkovny.` }, 'u zakázky zapsaný není, karta ho přesto ukáže');
    assert.deepEqual(await dny(kus('odeslana_zakaznikovi', { ...DORUCENO, predano_at: cas(-3), doruceno_at: cas(-1) })),
      { ...DNY, predano: zapis(D3), prevzato: zapis(D1), prevzalPodle: D2, text: `${predala} Zákazník ho převzal ${ceskeDatum(D1)}.` }, 'ručně zapsaný den platí před Zásilkovnou');
    assert.equal((await dny(kus('odeslana_zakaznikovi', { doruceno_at: cas(-1) }))).text, `Zákazník kus převzal ${ceskeDatum(D1)}.`);
    assert.deepEqual(await dny(kus('hotova', { predano_at: cas(-3) })), { ...DNY, predano: zapis(D3), prevzato: zapis(null), text: predala });
    // Zrušená, u které kus předala: dny jde opravit, v balíku objednávky po výměně jede kus od jiné.
    const skoncila = { stav: 'zrusena', rozhodnuto_at: cas(-1), predano_at: cas(-3) };
    const zrusena = await dny(kus('zrusena', { ...DORUCENO, ...skoncila }));
    assert.deepEqual([zrusena.predano.den, zrusena.prevzalPodle, zrusena.text], [D3, D2, `${predala} Zákazník ho převzal ${ceskeDatum(D2)} podle Zásilkovny.`]);
    const vymenena = await dny(kus('objednana', { ...DORUCENO, ...skoncila, duvod_zruseni: 'vratila' }));
    assert.deepEqual([vymenena.predano.den, vymenena.prevzalPodle, vymenena.text], [D3, null, predala]);
    assert.deepEqual(await dny(kus('zrusena', { stav: 'zrusena', rozhodnuto_at: cas(-1) })), DNY, 'kus nepředala ani nedostala číslo zásilky');
  });

  test('vrácené k doplnění: karta pozná fotku, která přibyla potom; po novém Mám upleteno už nic neoznačí', async () => {
    const x = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, doplnit_text: 'Vyfoťte manžetu.', doplnit_at: cas(-1) });
    const [stara, nova] = [await fotky.pridej(x.o), await fotky.pridej(x.o, 'stitek')];
    await sql`UPDATE attachments SET created_at = ${cas(-3)} WHERE id = ${stara.id}`;
    const naKusu = async () => { const { krok: k, vybrana: v } = await naKarte(x.p); return [k.kod, v.kus.fotky.map((f) => [f.id, f.poVraceni ?? false])]; };
    assert.deepEqual(await naKusu(), ['doplnit', [[stara.id, false], [nova.id, true]]]);
    await sql`UPDATE poptavky_pletarky SET upleteno_at = NOW() WHERE id = ${x.o}`;
    assert.deepEqual(await naKusu(), ['kontrola', [[stara.id, false], [nova.id, false]]]);
  });

  test('řádek Balík v každém stavu zakázky: číslo, proč není, a co s ním jde udělat', async () => {
    const [CEKA, BEZ_CISLA] = ['Balík se podá, až poptávku přepnete na Poslat zákazníkovi.', 'Zatím bez čísla zásilky.'];
    const RUCNE = 'Zásilku zákazníkovi založíte ručně, až bude kus hotový.';
    const PREDEM = 'Zásilka je založená předem, kus v ní zatím není. Pletařka dostane její číslo, až poptávku přepnete na Poslat zákazníkovi.';
    const NEUPLETENO = 'Pletařka ještě neoznámila, že má upleteno. Opravdu má kus poslat?';
    const ZALOZI = 'Založí se zásilka na jméno zákazníka a pletařka dostane její číslo.';
    const UZ_JE = 'Pletařka dostane číslo zásilky, balík už je podaný.';
    const SAMI = 'Zásilku na jméno zákazníka potom založte ručně a zapište její číslo.';
    const KUS = 'Založí se zásilka na jméno zákazníka. Je kus upletený?';
    const poptavka = (stav) => ({ poptavka: { stav } });
    const sCislem = (data = {}) => ({ objednavka: { tracking_number: CISLO_ZASILKY, ...data } });
    const PREVZATO = { packet_status: 'departed', packet_status_at: cas(-3) };
    const NENI_NA_MIRU = { nabidka: { zaplaceno_at: cas(-1), na_miru: false } };
    const K_PLETARCE = { nabidka: { zaplaceno_at: cas(-1), ...PLETARCE } };
    // [popis, data, text, číslo (č, se štítkem š), výdejní místo?, zápis čísla (n = nové, o = oprava), otázka Poslat zákazníkovi, otázka Zkusit znovu]
    for (const [popis, data, text, cislo, misto, zapsat, poslat, zkusit] of [
      ['nezaplacená', { ...NEZAPLACENA, potvrzeni: null, potvrzeno_at: null }, CEKA, '', true, 'n', null, null],
      ['závazně potvrzená', {}, CEKA, '', true, 'n', `${NEUPLETENO} ${ZALOZI}`, null],
      ['rozjetá bez potvrzení', { potvrzeni: null, potvrzeno_at: null, potvrdit_samo: false }, CEKA, '', true, 'n', `${NEUPLETENO} ${ZALOZI}`, null],
      ['příze odešla, upleteno', { ...poptavka('prize_odeslana'), upleteno_at: cas(-1) }, CEKA, '', true, 'n', ZALOZI, null],
      ['balík vznikl hned po zaplacení', { ...sCislem(), upleteno_at: cas(-1) }, PREDEM, 'š', false, null, UZ_JE, null],
      ['balík z doby před upletením už odešel', { ...sCislem(PREVZATO), upleteno_at: cas(-1) }, 'Balík z objednávky už odešel dřív a hotový kus v něm není. Nejdřív zapište číslo nové zásilky.', '', false, 'n', null, null],
      ['Poslat zákazníkovi bez čísla', poptavka('poslat_zakaznikovi'), BEZ_CISLA, '', true, 'n', null, KUS],
      ['Poslat zákazníkovi s číslem', { ...poptavka('poslat_zakaznikovi'), ...sCislem() }, '', 'š', false, null, null, null],
      ['zrušená zásilka', { ...poptavka('poslat_zakaznikovi'), ...sCislem({ packet_status: 'cancelled' }) }, BEZ_CISLA, '', false, 'n', null, null],
      ['na cestě', { ...poptavka('odeslana_zakaznikovi'), ...sCislem(PREVZATO) }, '', 'š', false, null, null, null],
      ['na cestě bez čísla', poptavka('odeslana_zakaznikovi'), 'Číslo zásilky není zapsané.', '', false, 'n', null, null],
      ['hotová s číslem', { ...poptavka('hotova'), ...sCislem(PREVZATO) }, '', 'š', false, null, null, null],
      ['hotová bez čísla', poptavka('hotova'), 'Číslo zásilky není zapsané.', '', false, null, null, null],
      ['stornovaná objednávka', { objednavka: { status: 'Stornována' } }, 'Objednávka je stornovaná, balík se nepodává.', '', false, null, null, null],
      ['balík jde pletařce', K_PLETARCE, `Balík z objednávky jde pletařce s přízí. ${RUCNE}`, '', false, null, `${NEUPLETENO} ${SAMI}`, null],
      ['balík s přízí už odešel', { ...K_PLETARCE, ...sCislem(PREVZATO) }, `Balík z objednávky jde pletařce s přízí. ${RUCNE}`, '', false, null, `${NEUPLETENO} ${SAMI}`, null],
      ['balík jde pletařce, kus se má poslat', { ...K_PLETARCE, ...poptavka('poslat_zakaznikovi') }, BEZ_CISLA, '', false, 'n', null, null],
      ['zásilku založila obsluha', { ...K_PLETARCE, ...poptavka('poslat_zakaznikovi'), zasilka_cislo: CISLO_ZASILKY }, '', 'č', false, 'o', null, null],
      ['nabídka není na míru', { ...NENI_NA_MIRU, ...sCislem() }, `Hotový kus v balíku z objednávky nejede. ${RUCNE}`, '', false, null, `${NEUPLETENO} ${SAMI}`, null],
      ['nabídka není na míru, kus se má poslat', { ...NENI_NA_MIRU, ...poptavka('poslat_zakaznikovi'), ...sCislem() }, BEZ_CISLA, '', false, 'n', null, null],
      ['nečitelné číslo', sCislem({ tracking_number: 'viz poznámka' }), 'Číslo zásilky „viz poznámka“ není číslo Zásilkovny, štítek nejde stáhnout.', '', false, 'n', `${NEUPLETENO} Balík se zatím nepodá. Číslo zásilky „viz poznámka“ není číslo Zásilkovny, štítek nejde stáhnout.`, null],
    ]) {
      const { p, o } = await potvrzena({ ...data, objednavka: { ...K_PODANI, ...data.objednavka } });
      const { balik: b, hlaskaBaliku } = await naKarte(p);
      const pole = { videno: `${o}|${data.upleteno_at?.toISOString() ?? ''}`, nejistyPokus: '' };
      assert.deepEqual([b.cislo, b.stitek], [cislo && 'Z 123 456 7890', cislo === 'š'], popis);
      assert.deepEqual([b.text, b.misto, b.zapsatCislo && (b.zapsatCislo.oprava ? 'o' : 'n')],
        [text, misto ? { id: '12345', nazev: 'Brno, trafika U Lípy' } : null, zapsat], popis);
      assert.deepEqual([b.poslat, b.zkusit], [poslat && { ...pole, otazka: poslat }, zkusit && { ...pole, otazka: zkusit }], popis);
      assert.deepEqual([b.hlaska, hlaskaBaliku], [null, null], popis);
    }
  });

  test('řádek Balík karta nemá: před schválením, u zrušené bez čísla a u zakázky, která balík nemá', async () => {
    for (const [popis, data] of [
      ['bez nabídky', VYBRANA], ['nabídka u zákazníka', { ...VYBRANA, poptavka: { stav: 'nabidka_odeslana' }, nabidka: { stav: 'odeslana', na_miru: false, rozhodnuto_at: null } }],
      ['zrušená', { ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'zrusena' } }], ['schválená bez pletařky, která na míru není', { ...ZAPLACENA, nabidka: { zaplaceno_at: cas(-1), na_miru: false } }],
    ]) assert.equal((await naKarte((await pripad(data)).p)).balik, null, popis);
    // Bez vybrané pletařky je v něm jen, co s balíkem je; Poslat zákazníkovi jde, až když ji zakázka má.
    const bez = await naKarte((await pripad({ ...ZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1) })).p);
    assert.deepEqual([bez.vybrana, bez.balik.text, bez.balik.poslat, bez.balik.zapsatCislo], [null, 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.', null, { oprava: false, nasledek: '' }]);
    const nezaplacena = await naKarte((await pripad({ ...NEZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1) })).p);
    assert.deepEqual([nezaplacena.krok, nezaplacena.balik.text], [null, bez.balik.text], 'řádek je i u nezaplacené');
    const zrusena = await naKarte((await pripad({ ...ZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1), poptavka: { stav: 'zrusena' }, objednavka: { tracking_number: CISLO_ZASILKY, status: 'Stornována' } })).p);
    assert.deepEqual([zrusena.krok, zrusena.balik.cislo, zrusena.balik.zapsatCislo], [null, 'Z 123 456 7890', null], 'číslo zásilky je vidět i po zrušení');
    assert.equal(zrusena.balik.text, 'Zakázka je zrušená. Jestli zásilka ještě neodešla, zrušte ji v Zásilkovně.');
    for (const prevzata of [{ packet_status: 'departed' }, { packet_status: 'delivered', doruceno_at: cas(-1) }, { packet_status: 'posted back' }]) {
      const { balik } = await naKarte((await pripad({ ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'zrusena' }, objednavka: { tracking_number: CISLO_ZASILKY, ...prevzata } })).p);
      assert.deepEqual([balik.cislo, balik.text], ['Z 123 456 7890', ''], `${prevzata.packet_status}: zrušit už nejde`);
    }
  });

  test('co se po zapsání čísla stane s pletařkou a co slíbí nápověda u výběru stavu', async () => {
    const radekBaliku = async (data) => (await naKarte((await potvrzena({ ...data, objednavka: { ...K_PODANI, ...data.objednavka } })).p)).balik;
    const nasledek = async (data) => (await radekBaliku(data)).zapsatCislo?.nasledek;
    assert.equal(await nasledek({}), 'Pletařka ho dostane, až poptávku přepnete na Poslat zákazníkovi.');
    assert.equal(await nasledek({ poptavka: { stav: 'poslat_zakaznikovi' } }), 'Pletařce hned odejde e-mail s tímhle číslem.');
    assert.equal(await nasledek({ poptavka: { stav: 'odeslana_zakaznikovi' } }), 'Pletařce se nic nepošle. Jestli balík podává ona, pošlete jí číslo i štítek sami.');

    const napoveda = async (data) => (await radekBaliku(data)).napoveda;
    const NEUPLETENO = ' Pletařka ještě neoznámila, že má upleteno.';
    assert.equal(await napoveda({}), `Když zvolíte Poslat zákazníkovi, založí se zásilka na jméno zákazníka a pletařka dostane její číslo.${NEUPLETENO}`);
    assert.equal(await napoveda({ upleteno_at: cas(-1), objednavka: { tracking_number: CISLO_ZASILKY } }), 'Když zvolíte Poslat zákazníkovi, pletařka dostane číslo zásilky, balík už je podaný.');
    assert.equal(await napoveda({ upleteno_at: cas(-1), nabidka: { zaplaceno_at: cas(-1), ...PLETARCE } }), 'Když zvolíte Poslat zákazníkovi, zásilku na jméno zákazníka potom založte ručně a zapište její číslo.');
    assert.equal(await napoveda({ upleteno_at: cas(-1), objednavka: { pickup_point_id: '' } }), 'Když zvolíte Poslat zákazníkovi, balík se zatím nepodá. Objednávka nemá výdejní místo Zásilkovny, balík nejde podat.');
    for (const stavPoptavky of ['poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova']) assert.equal(await napoveda({ poptavka: { stav: stavPoptavky } }), '', stavPoptavky);
    // Tlačítko karta zakázce bez platby nebo závazného potvrzení nenabízí, výběrem stavu ji ale poslat jde.
    const NEPOTVRZENA = { potvrzeni: null, potvrzeno_at: null };
    for (const [popis, data, veta] of [
      ['nepotvrzená', NEPOTVRZENA, 'založí se zásilka na jméno zákazníka a pletařka dostane její číslo.'],
      ['nezaplacená s číslem', { ...NEZAPLACENA, ...NEPOTVRZENA, objednavka: { tracking_number: CISLO_ZASILKY } }, 'pletařka dostane číslo zásilky, balík už je podaný.'],
    ]) {
      const b = await radekBaliku(data);
      assert.deepEqual([b.poslat, b.napoveda], [null, `Když zvolíte Poslat zákazníkovi, ${veta}${NEUPLETENO}`], popis);
    }
  });

  test('výsledek podání na kartě: chyba se ukáže, dokud číslo není; mezitím dorazilo, takže už neplatí', async () => {
    const naKarteS = async (p, kod) => zakazkaNaKarte(sql, { poptavkaId: p.id, osloveni: await osloveniPoptavky(sql, p.id), limitBezIco: 2, balik: kod });
    const { p, order } = await potvrzena({ poptavka: { stav: 'poslat_zakaznikovi' }, objednavka: K_PODANI });
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj) VALUES (${order}, 2, 'nejiste', 'Web nepotvrdil <balík>', NOW(), 'rucne')`;
    const nejiste = (await naKarteS(p, 'nejiste')).balik;
    assert.deepEqual([nejiste.hlaska.ton, nejiste.hlaska.stitek], ['varovani', false]);
    assert.ok(nejiste.hlaska.text.startsWith('Web e-shopu balík nepotvrdil: Web nepotvrdil <balík>. ') && nejiste.hlaska.text.includes('podejte balík tlačítkem Zkusit znovu') && !nejiste.hlaska.text.includes('ikon'), nejiste.hlaska.text);
    assert.match(nejiste.zkusit.otazka, /^Založí se zásilka na jméno zákazníka\. Je kus upletený\? Předchozí pokus \(.+\) skončil chybou: Web nepotvrdil <balík>\. Zásilka mohla v Zásilkovně vzniknout: /);
    assert.equal(nejiste.zkusit.nejistyPokus, '2', 'potvrzení varovalo před tímhle pokusem');
    assert.equal((await naKarteS(p, '')).balik.hlaska, null);
    assert.equal((await naKarteS(p, 'neco')).balik.hlaska, null);

    await sql`UPDATE shop_orders SET tracking_number = ${CISLO_ZASILKY} WHERE id = ${order}`;
    assert.equal((await naKarteS(p, 'nejiste')).balik.hlaska, null, 'číslo mezitím dorazilo');
    assert.deepEqual((await naKarteS(p, 'podano')).balik.hlaska, { ton: 'ok', text: 'Balík je podaný, číslo zásilky Z 123 456 7890.', stitek: true });
    assert.equal((await naKarteS(p, 'zmenila-se')).balik.hlaska.text, 'Zakázka se mezitím změnila a balík se nepodal. Podívejte se, co je s ní teď.', 'proč se nic nestalo, platí i s číslem');

    // Zakázku mezitím někdo zrušil: řádek není, výsledek přesto ano.
    const zrusena = await pripad({ ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'zrusena' } });
    const bez = await naKarteS(zrusena.p, 'poptavka-uzavrena');
    assert.deepEqual([bez.balik, bez.hlaskaBaliku.text], [null, 'Poptávka je uzavřená, balík se z ní nepodává. Když má kus ještě odejít, nejdřív změňte její stav.']);
  });

  test('co karta slíbí u „Nabídka platí dál“ a u jiné ceny, to se stane: závazné potvrzení hned, nebo ne', async () => {
    const PROSLA = { odpoved_at: cas(-31), odeslano_at: cas(-33) };
    for (const [popis, data, hned] of [
      ['zaplacená', { ...ZAPLACENA, ...PROSLA }, true],
      ['nezaplacená', { ...NEZAPLACENA, ...PROSLA }, false],
      ['zaplacená bez souhlasu', { ...ZAPLACENA, ...PROSLA, profil: { souhlas: null } }, false],
      ['zaplacená, nespolupracuje', { ...ZAPLACENA, ...PROSLA, profil: { sloupce: { stav: 'nespolupracuje' } } }, false],
      ['rozjetá', { ...ZAPLACENA, ...PROSLA, potvrdit_samo: false }, false],
    ]) {
      const { p, o } = await pripad({ ...VYBRANA, ...data });
      const { vybrana: v } = await naKarte(p);
      assert.deepEqual(v.platiDal, { do: den(30), hned }, popis);
      assert.equal(v.dohoda.hned, hned, popis);
      const s = schranka();
      const dal = await prodlouzitNabidku(sql, { osloveniId: o, zpracuj: zpracuj(s.volby) });
      await dal.pozadi;
      assert.deepEqual([dal.platiDo, (await radek(o)).potvrzeno_at !== null], [den(30), hned], popis);

      const druha = await pripad({ ...VYBRANA, ...data });
      await zapsatDohodu(sql, { osloveniId: druha.o, cena: 1700, termin: den(60), zpracuj: zpracuj(s.volby) });
      assert.equal((await radek(druha.o)).potvrzeno_at !== null, hned, `${popis}: jiná cena`);
    }
  });

  test('upozornění, že závazné potvrzení neodešlo, než se pošle příze; u nezaplacené, potvrzené a odeslané mlčí', async () => {
    const veta = async (data) => (await naKarte((await pripad({ ...VYBRANA, ...data })).p)).vybrana.bezPotvrzeni;
    assert.equal(await veta({ ...ZAPLACENA, profil: { souhlas: null } }), 'Závazné potvrzení ještě neodešlo: chybí souhlas pletařky s podmínkami.');
    assert.equal(await veta(NEZAPLACENA), '');
    assert.equal(await veta({ ...ZAPLACENA, poptavka: { stav: 'prize_odeslana' } }), '', 'příze už odešla');
    assert.equal((await naKarte((await potvrzena()).p)).vybrana.bezPotvrzeni, '');
  });

  test('zaplacená zakázka bez pletařky: krok ano, vybraná není; po výměně původní s návratem a přízí', async () => {
    const { p, o } = await pripad({ ...ZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1), duvod_zruseni: 'vratila', potvrzeni: snimek(), potvrzeno_at: cas(-3), prize_prijata_dne: den(-2) });
    const bez = await naKarte(p);
    const dohoda = { cena: 1500, termin: den(40), posunuty: false };
    const odmena = { stav: 'zatím neschválená' };
    assert.deepEqual([bez.krok.kod, bez.vybrana, bez.pletarky], ['bez-pletarky', null, { [o]: { vratit: true, potvrzeno: true, dohoda, cekaNaPrizi: true, fotky: [], dny: DNY, odmena } }]);
    const zmena = { cena: 1800, termin: den(50) };
    await sql`UPDATE poptavky_pletarky SET zmeny = ${sql.json([{ kdy: cas(-2).toISOString(), kdo: null, ...zmena }])} WHERE id = ${o}`;
    const nova = await dalsi(p, VYBRANA);
    const s = await naKarte(p);
    assert.deepEqual([s.vybrana.id, s.pletarky], [nova.o, { [o]: { vratit: false, potvrzeno: true, dohoda: { ...zmena, posunuty: false }, cekaNaPrizi: true, fotky: [], dny: DNY, odmena } }],
      'zakázku má jiná, od původní se pořád čeká příze a platí, na čem jsme se domluvili naposled');
    await sql`UPDATE poptavky_pletarky SET prize_zpet_at = NOW() WHERE id = ${o}`;
    assert.equal((await naKarte(p)).pletarky[o].cekaNaPrizi, false);
    const nepotvrzena = await pripad({ ...ZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1), duvod_zruseni: 'neozyva' });
    assert.deepEqual((await naKarte(nepotvrzena.p)).pletarky, { [nepotvrzena.o]: { vratit: true, potvrzeno: false, dohoda, cekaNaPrizi: false, fotky: [], dny: DNY, odmena: null } });
  });

  test('výběr změněný během načítání karty: rámeček nemluví o jiné pletařce, než která na kartě je', async () => {
    const { p, o } = await pripad({ ...ZAPLACENA, ...VYBRANA });
    const druha = await dalsi(p, { stav: 'nevybrana', rozhodnuto_at: cas(-4) });
    const osloveni = await osloveniPoptavky(sql, p.id);
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${o}`;
    const karta1 = await zakazkaNaKarte(sql, { poptavkaId: p.id, osloveni, limitBezIco: 2 });
    assert.deepEqual([karta1.krok, karta1.vybrana], [null, null], 'na kartě je vybraná, v databázi už nikdo');
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${druha.o}`;
    const karta2 = await zakazkaNaKarte(sql, { poptavkaId: p.id, osloveni, limitBezIco: 2 });
    assert.deepEqual([karta2.krok, karta2.vybrana], [null, null], 'v databázi je vybraná jiná');
    assert.equal((await naKarte(p)).vybrana.id, druha.o, 'nové načtení už sedí');
  });

  // ── Seznam a CRM ─────────────────────────────────────────────

  test('značky do seznamu: jen kde je na tahu obsluha, i u uzavřené s otevřenou objednávkou; celá stránka stejným počtem dotazů', async () => {
    const chybiSouhlas = await pripad({ ...ZAPLACENA, ...VYBRANA, profil: { souhlas: null } });
    const ceka = await pripad({ ...NEZAPLACENA, ...VYBRANA });
    const bezPletarky = await pripad({ ...ZAPLACENA });
    const hotova = await potvrzena({ poptavka: { stav: 'hotova' }, objednavka: { status: 'Vyřízena' } });
    const nevyrizena = await potvrzena({ poptavka: { stav: 'hotova' } });
    const zrusena = await pripad({ ...NEZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1), poptavka: { stav: 'zrusena' } });
    const jinde = await pripad({ ...ZAPLACENA, ...VYBRANA, s: shop.bezKroku });
    const prize = await potvrzena();
    const vse = [chybiSouhlas, ceka, bezPletarky, hotova, nevyrizena, zrusena, jinde, prize].map((x) => x.p.id);
    const objednavky = Object.fromEntries((await sql`SELECT id, order_number FROM shop_orders WHERE id = ANY(${[nevyrizena.order, zrusena.order]})`).map((x) => [x.id, x.order_number]));
    assert.deepEqual(await znackyPoptavek(sql, vse), {
      [chybiSouhlas.p.id]: { znacka: 'Chybí souhlas pletařky', veta: 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.' },
      [bezPletarky.p.id]: { znacka: 'Vybrat pletařku', veta: 'Zakázka je zaplacená a nemá pletařku. Vyberte ji, a když není z koho, poptávku rozešlete.' },
      [nevyrizena.p.id]: { znacka: 'Vyřídit objednávku', veta: `Objednávka ${objednavky[nevyrizena.order]} ještě není vyřízená. Otevřete ji a přepněte na Vyřízena.` },
      [zrusena.p.id]: { znacka: 'Stornovat objednávku', veta: `Objednávka ${objednavky[zrusena.order]} pořád platí. Stornujte ji.` },
      [prize.p.id]: { znacka: 'Poslat přízi', veta: `Pošlete přízi, ať dorazí do ${ceskeDatum(den(6))}. Přibalte štítek na výrobek.` },
    });
    let dotazu = 0;
    const pocitany = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {}, debug: () => { dotazu++; } });
    const kolik = async (ids) => { dotazu = 0; await znackyPoptavek(pocitany, ids); return dotazu; };
    try {
      await kolik([chybiSouhlas.p.id]);
      const [jedna, osm, zadna] = [await kolik([chybiSouhlas.p.id]), await kolik(vse), await kolik([])];
      assert.ok(jedna > 0 && osm === jedna, `jedna poptávka ${jedna}, osm ${osm}`);
      assert.equal(zadna, 0, 'prázdná stránka se neptá');
    } finally {
      await pocitany.end();
    }
  });

  test('podmínky na kartě v CRM: poslední souhlas, co nabídnout k zápisu a jestli po něm odejde závazné potvrzení', async () => {
    const s = await zk.eshop({ vyrobni_kroky: true, podminky_odkaz: `${PODMINKY}/` });
    const profil = (pl, ico = '') => ({ id: pl.id, shop_id: s.id, ico });
    assert.equal(await podminkyVCrm(sql, { id: 'x', shop_id: shop.bezKroku.id, ico: '' }), null, 'jen e-shop s výrobními kroky');

    const bez = await pletarka({ s, souhlas: null });
    assert.deepEqual(await podminkyVCrm(sql, profil(bez)), { souhlas: null, chybi: true, odkaz: PODMINKY, zneni: [], poSouhlasu: false, bezPotvrzeni: {} });

    // Znění, která už někdo odsouhlasil v účtu; zápis z e-mailu ani jiný e-shop se nepočítají.
    const [stare, nove, zEmailu] = [den(-90), den(-10), den(-5)];
    for (const [verze, zdroj] of [[stare, 'ucet'], [nove, 'ucet'], [nove, 'ucet'], [zEmailu, 'email']]) {
      const pl = await pletarka({ s, souhlas: null });
      await sql`INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi, prohlaseni, zapsal) VALUES (${pl.id}, ${verze}, ${cas(-1)}, ${zdroj}, TRUE, TRUE, ${zdroj === 'email' ? u.vse?.id ?? null : null})`;
    }
    assert.deepEqual((await podminkyVCrm(sql, profil(bez))).zneni, [nove, stare], 'od nejnovějšího, každé jednou');
    const starsi = await pletarka({ s, souhlas: den(-30) });
    const jeji = await podminkyVCrm(sql, profil(starsi));
    assert.deepEqual([jeji.zneni, jeji.chybi, jeji.souhlas.verze], [[nove, den(-30), stare], false, den(-30)], 'i starší, než jaké už odsouhlasila: platí, které odsouhlasí naposled');
    await sql`UPDATE pletarky_podminky SET potvrzeno_at = ${cas(-400)} WHERE pletarka_id = ${starsi.id}`;
    const poRoce = async (ico) => { const x = await podminkyVCrm(sql, profil(starsi, ico)); return [x.souhlas.verze, x.chybi]; };
    assert.deepEqual([await poRoce(''), await poRoce(ICO)], [[den(-30), true], [den(-30), false]], 'prohlášení bez IČO platí rok');

    // Slíbené závazné potvrzení po zápisu opravdu odejde, a naopak.
    for (const [popis, data, odejde, veta] of [
      ['zaplacená, chybí jen souhlas', ZAPLACENA, true, 'Závazné potvrzení ještě neodešlo: chybí souhlas pletařky s podmínkami.'],
      ['nezaplacená', NEZAPLACENA, false, null],
      ['zaplacená a prošlá', { ...ZAPLACENA, plati_do: den(-1) }, false, 'Závazné potvrzení ještě neodešlo: chybí souhlas pletařky s podmínkami.'],
    ]) {
      const { p, pl, o } = await pripad({ ...VYBRANA, ...data, s, profil: { souhlas: null } });
      const x = await podminkyVCrm(sql, profil(pl));
      assert.deepEqual([x.poSouhlasu, x.bezPotvrzeni], [odejde, veta ? { [p.id]: veta } : {}], popis);
      const po = schranka();
      const v = await ulozSouhlas(sql, { id: pl.id }, { verze: nove, podminky: true, vlastnictvi: true, prohlaseni: true }, { zdroj: 'email', zapsal: null, kdy: DNES, posli: po.volby.posli, zpracuj: zpracuj(po.volby) });
      await v.pozadi;
      assert.equal((await radek(o)).potvrzeno_at !== null, odejde, popis);
    }
  });

  // ── C) Proti serveru: tlačítka karty ─────────────────────────

  test('vrátit výběr a hned ho změnit: formulář z karty projde, ostatní se otevřou, původní je zase mezi nabídkami', async () => {
    const { p, pl, o } = await pripad(VYBRANA);
    const druha = await dalsi(p, { stav: 'nevybrana', rozhodnuto_at: (await radek(o)).rozhodnuto_at });
    let k = await kartaHtml(p);
    const poradiNaKarte = [`>${pl.jmeno}<`, 'class="pop-kroky"', '>Co teď</h3>', '>Další možnosti…</summary>', `>${druha.pl.jmeno}<`].map((x) => k.indexOf(x));
    assert.ok(poradiNaKarte.every((x, i) => x > (i ? poradiNaKarte[i - 1] : 0)), `${poradiNaKarte}`);
    assert.equal(formular(k, `/${o}/vratit`).otevreny, false, 'sbalené');
    assert.ok(!formular(k, `/${o}/vymenit`) && !formular(k, `/${druha.o}/vybrat`), 'dokud je vybraná, jiná se nevybírá');

    assert.equal(await odesli(p, `/${o}/vratit`), chyba('vraceni-duvod'), 'bez důvodu');
    assert.equal(await hlaska(p, chyba('vraceni-duvod')), '⚠ Vyberte důvod.');
    assert.equal(await stav(o), 'vybrana');

    assert.equal(await odesli(p, `/${o}/vratit`, { duvod: 'omyl', napsat_ostatnim: '1' }), ulozeno('vraceno'));
    assert.equal(await hlaska(p, ulozeno('vraceno')), '✓ Výběr je vrácený. Teď můžete vybrat jinou pletařku.');
    assert.deepEqual([await stav(o), await stav(druha.o), (await zaznam(p)).zhotovitel], ['nabidla', 'nabidla', '']);
    const [[detailUdalosti, kdo]] = await udalosti(p, 'vraceni');
    assert.deepEqual([detailUdalosti.duvod, detailUdalosti.otevreno, kdo], ['omyl', 1, u.vse.id]);
    k = await kartaHtml(p);
    assert.ok(formular(k, `/${o}/vybrat`) && formular(k, `/${druha.o}/plati-dal`), 'nabídka ostatních už neplatí, nabídne ji ověřit');
    assert.equal(await posli(p, `pletarky/${o}/vratit`, { duvod: 'omyl' }), chyba('vraceni-bez-vyberu'), 'stará karta');
    assert.equal(await hlaska(p, chyba('vraceni-bez-vyberu')), '⚠ Tahle pletařka už vybraná není.');

    // Ostatním se napíše, jen když to obsluha zaškrtne. Pozná se to podle adresy, na kterou poslat nejde.
    for (const [pole, adresa] of [[{}, ulozeno('vraceno')], [{ napsat_ostatnim: '1' }, chyba('vraceni-email')]]) {
      const x = await pripad(VYBRANA);
      const jina = await dalsi(x.p, { stav: 'nevybrana', rozhodnuto_at: (await radek(x.o)).rozhodnuto_at }, { email: `nejde-${++poradi}-${zk.r}@na-miru-test.invalid` });
      assert.equal(await odesli(x.p, `/${x.o}/vratit`, { duvod: 'omyl', ...pole }), adresa);
      assert.equal(await stav(jina.o), 'nabidla');
    }
  });

  test('výměna pletařky, příze zpátky, návrat téže pletařce', async () => {
    const { p, o } = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    let k = await kartaHtml(p);
    assert.ok(k.includes('Příze už k ní odešla.') && !formular(k, `/${o}/vratit`));
    assert.equal(await posli(p, `pletarky/${o}/vratit`, { duvod: 'omyl' }), chyba('vraceni-objednavka'), 'vrátit už nejde');
    assert.equal(await posli(p, `pletarky/${o}/vymenit`, { duvod: 'jiný text' }), chyba('vraceni-duvod'), 'jen důvod ze seznamu');
    assert.equal(await odesli(p, `/${o}/vymenit`, { duvod: 'vratila' }), ulozeno('vymeneno'));
    assert.equal(await hlaska(p, ulozeno('vymeneno')), '✓ Pletařka je vyměněná. Teď vyberte jinou.');
    assert.deepEqual([await stav(o), (await radek(o)).duvod_zruseni, (await zaznam(p)).stav], ['zrusena', 'vratila', 'objednana']);
    k = await kartaHtml(p);
    assert.ok(jenText(k).includes('Co teď Zakázka je zaplacená a nemá pletařku. Vyberte ji, a když není z koho, poptávku rozešlete.') && k.includes('Čeká se na vrácení příze'));

    assert.equal(await odesli(p, `/${o}/prize-zpet`), ulozeno('prize-zpet'));
    assert.ok((await radek(o)).prize_zpet_at);
    assert.ok(!formular(await kartaHtml(p), `/${o}/prize-zpet`));
    assert.equal(await posli(p, `pletarky/${o}/prize-zpet`), ulozeno('prize-zpet'), 'podruhé se nic neděje');
    assert.deepEqual((await udalosti(p, 'prize-zpet')).map(([, kdo]) => kdo), [u.vse.id]);

    assert.equal(await odesli(p, `/${o}/vratit-zakazku`), ulozeno('navrat'));
    assert.equal(await hlaska(p, ulozeno('navrat')), '✓ Zakázka je zpátky u stejné pletařky a závazné potvrzení platí dál.');
    assert.equal(await stav(o), 'vybrana');
    assert.deepEqual((await udalosti(p, 'navrat')).map(([, kdo]) => kdo), [u.vse.id]);
    assert.equal(await posli(p, `pletarky/${o}/vratit-zakazku`), chyba('vraceni-stav'));

    // Bez závazného potvrzení je zpátky jen nabídka.
    const bez = await pripad({ ...ZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1), duvod_zruseni: 'vratila' });
    assert.equal(await posli(bez.p, `pletarky/${bez.o}/prize-zpet`), chyba('vraceni-prize'));
    assert.equal(await odesli(bez.p, `/${bez.o}/vratit-zakazku`), ulozeno('navrat-nabidka'));
    assert.equal(await hlaska(bez.p, ulozeno('navrat-nabidka')), '✓ Nabídka pletařky je zase otevřená. Teď ji znovu vyberte.');
    assert.equal(await stav(bez.o), 'nabidla');
  });

  test('e-mail o vrácení a výměně neodešel: uloží se, a karta řekne, ať jí obsluha napíše', async () => {
    for (const [data, akceKarty, duvod, novy] of [[VYBRANA, 'vratit', 'omyl', 'nabidla'], [{ ...ZAPLACENA, ...VYBRANA }, 'vymenit', 'chyba', 'zrusena']]) {
      const { p, o } = await pripad({ ...data, profil: { email: `nejde-${++poradi}-${zk.r}@na-miru-test.invalid` } });
      assert.equal(await odesli(p, `/${o}/${akceKarty}`, { duvod }), chyba('vraceni-email'));
      assert.equal(await hlaska(p, chyba('vraceni-email')), '⚠ Uloženo, ale některé e-maily pletařkám neodešly (počet je v historii). Napište jim sami.');
      assert.equal(await stav(o), novy);
    }
  });

  test('nabídka platí dál: před výběrem i u vybrané; podruhé beze změny, uběhlý termín a stará karta řeknou proč', async () => {
    const PROSLA = { odpoved_at: cas(-31), odeslano_at: cas(-33) };
    const { p, o } = await pripad(PROSLA);
    assert.equal(await odesli(p, `/${o}/plati-dal`), ulozeno('plati-dal'));
    assert.equal(await hlaska(p, ulozeno('plati-dal')), '✓ Zapsáno, nabídka platí dalších 30 dnů.');
    assert.equal(jenDatum((await radek(o)).plati_do), den(30));
    assert.ok(!formular(await kartaHtml(p), `/${o}/plati-dal`), 'platná nabídka se neprodlužuje');
    assert.equal(await posli(p, `pletarky/${o}/plati-dal`), ulozeno('plati-dal-stejna'));
    assert.deepEqual((await udalosti(p, 'prodlouzeni')).map(([x, kdo]) => [x.zapsala_obsluha, kdo]), [[true, u.vse.id]], 'v historii je, kdo to zapsal');

    const vybranaProsla = await pripad({ ...ZAPLACENA, ...VYBRANA, ...PROSLA });
    const f = formular(await kartaHtml(vybranaProsla.p), `/${vybranaProsla.o}/plati-dal`);
    assert.ok(potvrzeni(f).endsWith('Hned jí odejde závazné potvrzení a vznikne smlouva.'));
    assert.equal(await odesli(vybranaProsla.p, `/${vybranaProsla.o}/plati-dal`), ulozeno('plati-dal'));
    for (let i = 0; i < 100 && !(await radek(vybranaProsla.o)).potvrzeno_at; i++) await new Promise((res) => setTimeout(res, 50));
    assert.ok((await radek(vybranaProsla.o)).potvrzeno_at, 'závazné potvrzení opravdu odešlo');

    const [termin, odmitla, uzavrena] = [await pripad({ ...PROSLA, termin: den(-1) }), await pripad({ stav: 'odmitla', cena_prace: null, termin: null }), await pripad({ ...PROSLA, poptavka: { stav: 'zrusena' } })];
    assert.equal(await posli(termin.p, `pletarky/${termin.o}/plati-dal`), chyba('termin-uplynul'));
    assert.equal(await hlaska(termin.p, chyba('termin-uplynul')), '⚠ Termín pletařky už uběhl. Domluvte nový a zapište ho.');
    assert.equal(await posli(odmitla.p, `pletarky/${odmitla.o}/plati-dal`), chyba('zmenila-se'));
    assert.equal(await posli(uzavrena.p, `pletarky/${uzavrena.o}/plati-dal`), chyba('uzavrena'));
  });

  test('jiná cena nebo termín: před potvrzením i po něm; co neprojde, zůstane ve formuláři', async () => {
    const { p, o } = await pripad({ ...NEZAPLACENA, ...VYBRANA });
    const cesta = `/${o}/dohoda#pletarky`;
    assert.equal(await odesli(p, cesta), ulozeno('dohoda-stejna'), 'předvyplněné je to, co platí');
    assert.equal(await odesli(p, cesta, { cena: '1 800', termin: den(50) }), ulozeno('dohoda'));
    assert.equal(await hlaska(p, ulozeno('dohoda')), '✓ Nová cena a termín jsou zapsané.');
    const r = await radek(o);
    assert.deepEqual([r.cena_prace, jenDatum(r.termin), jenDatum(r.plati_do)], [1800, den(50), den(30)]);

    for (const [telo, veta, chybna] of [
      [{ cena: '', termin: den(50) }, 'Cena za práci musí', ['cena']], [{ cena: '1900', termin: den(-1) }, 'Termín', ['termin']], [{ cena: '0', termin: 'zítra' }, 'Termín', ['cena', 'termin']],
    ]) {
      const k = await neprosel(p, `pletarky/${o}/dohoda`, telo);
      const f = formular(k, cesta);
      assert.ok(f.otevreny && alert(f.html).includes(veta), `${JSON.stringify(telo)}: ${alert(f.html)}`);
      assert.deepEqual(f.hodnoty, { videna_dohoda: `1800|${den(50)}`, ...telo });
      assert.deepEqual(['cena', 'termin'].filter((pole) => new RegExp(`name="${pole}"[^>]*aria-invalid="true"`).test(f.html)), chybna);
    }
    assert.equal((await radek(o)).cena_prace, 1800);

    const hotova = await potvrzena();
    assert.equal(await odesli(hotova.p, `/${hotova.o}/dohoda#pletarky`, { cena: '1700' }), ulozeno('dohoda-email'));
    assert.equal(await hlaska(hotova.p, ulozeno('dohoda-email')), '✓ Nová cena a termín jsou zapsané a pletařce odešel e-mail.');
    const zmena = (await radek(hotova.o)).zmeny.at(-1);
    assert.deepEqual([zmena.cena, zmena.kdo], [1700, u.vse.id]);
    assert.ok(jenText(await kartaHtml(hotova.p)).includes('1 700 Kč za práci'));

    // Druhá karta otevřená před změnou má předvyplněnou starou cenu. Dvojklik projde, zapsal už totéž.
    const videna = `1500|${den(40)}`;
    const stara = await neprosel(hotova.p, `pletarky/${hotova.o}/dohoda`, { videna_dohoda: videna, cena: '1500', termin: den(45) });
    const znovu = formular(stara, `/${hotova.o}/dohoda#pletarky`);
    assert.ok(alert(znovu.html).includes('Zakázka se mezitím změnila a nic se nezapsalo. Podívejte se, co je s ní teď.'), alert(znovu.html));
    assert.equal(znovu.hodnoty.videna_dohoda, `1700|${den(40)}`, 'formulář už ukazuje platnou dohodu a podruhé projde');
    assert.equal(await posli(hotova.p, `pletarky/${hotova.o}/dohoda`, { videna_dohoda: videna, cena: '1700', termin: den(40) }), ulozeno('dohoda-stejna'));
    assert.equal((await radek(hotova.o)).zmeny.length, 1);

    // Zakázka mezitím jinde: proč, a co obsluha psala, zůstane ke čtení.
    await sql`UPDATE poptavky_pletarky SET predano_at = NOW() WHERE id = ${hotova.o}`;
    let k = await neprosel(hotova.p, `pletarky/${hotova.o}/dohoda`, { cena: '1600', termin: den(45) });
    assert.ok(alert(k).includes('Kus už má dopravce. Cenu ani termín teď nejde změnit.'), alert(k));
    assert.deepEqual(jenKeCteni(k), [`cena za práci 1600, termín ${den(45)}`]);
    const nabidla = await pripad();
    k = await neprosel(nabidla.p, `pletarky/${nabidla.o}/dohoda`, { cena: '1600', termin: den(45) });
    assert.ok(alert(k).includes('Tahle pletařka už vybraná není.') && jenKeCteni(k).length === 1);
    const uzavrena = await pripad({ ...VYBRANA, poptavka: { stav: 'zrusena' } });
    assert.ok(alert(await neprosel(uzavrena.p, `pletarky/${uzavrena.o}/dohoda`, { cena: '1600', termin: den(45) })).includes('hotová nebo zrušená'));
  });

  test('dokud se závazné potvrzení posílá: jiná cena, výměna ani ruční potvrzení neprojdou a karta řekne proč', async () => {
    const VETA = 'Závazné potvrzení se právě posílá. Zkuste to za chvíli.';
    const { p, o } = await pripad({ ...ZAPLACENA, ...VYBRANA });
    await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, data, pokusu, pokus_at) VALUES (${o}, 'potvrzeni', '{}', 1, NOW())`;
    const dohoda = await neprosel(p, `pletarky/${o}/dohoda`, { cena: '1600', termin: den(45) });
    assert.ok(alert(dohoda).includes(VETA), alert(dohoda));
    const k = await neprosel(p, `pletarky/${o}/potvrzeni`, { prize: 'Merino šedá', prize_do: den(5) });
    assert.ok(alert(k).includes(VETA), alert(k));
    assert.deepEqual(jenKeCteni(k), ['Merino šedá']);
    assert.equal(await posli(p, `pletarky/${o}/vymenit`, { duvod: 'dohoda' }), chyba('vraceni-bezi'));
    assert.equal(await hlaska(p, chyba('vraceni-bezi')), `⚠ ${VETA}`);
    assert.deepEqual([(await radek(o)).cena_prace, await stav(o)], [1500, 'vybrana']);
  });

  test('e-mail o změně neodešel, e-shop bez identity e-mailů', async () => {
    const nejde = await potvrzena({ profil: { email: `nejde-${++poradi}-${zk.r}@na-miru-test.invalid` } });
    assert.equal(await odesli(nejde.p, `/${nejde.o}/dohoda#pletarky`, { cena: '1700' }), chyba('zmena-email'));
    assert.equal(await hlaska(nejde.p, chyba('zmena-email')), '⚠ Nová cena a termín jsou zapsané, ale e-mail pletařce neodešel. Napište jí prosím sami.');
    assert.equal((await radek(nejde.o)).zmeny.at(-1).cena, 1700, 'zapsané to je');
    const bez = await potvrzena({ s: shop.neuplna });
    const k = await neprosel(bez.p, `pletarky/${bez.o}/dohoda`, { cena: '1700', termin: den(40) });
    assert.ok(alert(k).includes('E-shop nemá vyplněnou identitu e-mailů'), alert(k));
    assert.deepEqual((await radek(bez.o)).zmeny, []);
  });

  test('závazné potvrzení z karty: předvyplněný formulář projde, podruhé se neposílá, znovu jen na tlačítko', async () => {
    const { p, o } = await pripad({ ...ZAPLACENA, ...VYBRANA, profil: { sloupce: { stav: 'nespolupracuje' } } });
    const f = formular(await kartaHtml(p), `/${o}/potvrzeni#pletarky`);
    assert.deepEqual(f.hodnoty, { prize: 'Merino šedá 100 g × 6', prize_do: den(10) });
    assert.equal(await odesli(p, `/${o}/potvrzeni#pletarky`, { prize_do: den(5) }), ulozeno('potvrzeni'));
    assert.equal(await hlaska(p, ulozeno('potvrzeni')), '✓ Závazné potvrzení odešlo.');
    const smlouva = await radek(o);
    assert.deepEqual([smlouva.potvrzeni.prize, smlouva.potvrzeni.prizeDo, smlouva.potvrzeni.kdo], ['Merino šedá 100 g × 6', den(5), u.vse.id]);
    assert.equal(await posli(p, `pletarky/${o}/potvrzeni`, f.hodnoty), ulozeno('potvrzeni-stejne'), 'dvojklik nebo stará karta');
    assert.equal(await hlaska(p, ulozeno('potvrzeni-stejne')), '✓ Závazné potvrzení už mezitím odešlo, podruhé se nic neposlalo.');
    const zprav = async () => (await sql`SELECT COUNT(*)::int AS n FROM pletarky_zpravy WHERE osloveni_id = ${o} AND druh = 'potvrzeni'`)[0].n;
    assert.equal(await zprav(), 1);
    assert.equal(await odesli(p, `/${o}/potvrzeni`), ulozeno('potvrzeni-znovu'));
    assert.deepEqual([await zprav(), (await radek(o)).potvrzeni], [2, smlouva.potvrzeni]);
  });

  test('závazné potvrzení, které neprošlo: políčka, příze, den i nálezy; po potvrzení nálezů odejde', async () => {
    const tesna = await pripad({ ...NEZAPLACENA, ...VYBRANA, objednavka: { payment_method: 'Dobírka' }, termin: den(12) });
    const cesta = `pletarky/${tesna.o}/potvrzeni`;
    const cil = `/${tesna.o}/potvrzeni#pletarky`;
    const plny = { prize: 'Merino šedá 100 g × 6', prize_do: den(10) };
    for (const [zmena, veta, pole] of [
      [{}, 'Zákazník platí dobírkou. Zaškrtněte to, ať je jasné, že o tom víte.', []],
      [{ dobirka: '1' }, 'Od příze do termínu zbývá méně než 7 dnů. Zeptejte se pletařky a zaškrtněte, že termín potvrdila.', []],
      [{ dobirka: '1', termin_overen: '1', prize: '' }, 'Napište, jakou přízi pletařka dostane.', ['prize']],
      [{ dobirka: '1', termin_overen: '1', prize: 'x'.repeat(MAX_PRIZE + 1) }, 'Text o přízi může mít nejvýš 1 000 znaků.', ['prize']],
      [{ dobirka: '1', termin_overen: '1', prize_do: den(11) }, 'Vyberte den, kdy příze dorazí: nejdřív dnes, nejpozději za 10 dnů.', ['prize_do']],
      [{ dobirka: '1', termin_overen: '1', prize: 'Merino, volejte 777 123 456' }, 'telefon', ['prize']],
    ]) {
      const telo = { ...plny, ...zmena };
      const f = formular(await neprosel(tesna.p, cesta, telo), cil);
      assert.ok(f.otevreny && mezery(alert(f.html)).includes(veta), `${veta}: ${alert(f.html)}`);
      const { nalezy, ...vyplneno } = f.hodnoty;
      assert.deepEqual(vyplneno, telo, 'co obsluha vyplnila a zaškrtla, zůstane');
      const chybna = [...f.html.matchAll(/name="(\w+)"[^>]*aria-invalid="true"/g)].map((m) => m[1]);
      assert.deepEqual(chybna, pole, veta);
    }
    assert.equal((await radek(tesna.o)).potvrzeno_at, null);

    // Jméno zákaznice v textu: ukáže ho a pustí, až ho obsluha potvrdí. Jiný text se potvrzuje znovu.
    const text = { ...plny, dobirka: '1', termin_overen: '1', prize: 'Merino, zvolila paní Zákaznice' };
    const nalez = formular(await neprosel(tesna.p, cesta, text), cil);
    assert.ok(alert(nalez.html).includes('„Zákaznice“') && nalez.hodnoty.nalezy);
    const jiny = formular(await neprosel(tesna.p, cesta, { ...nalez.hodnoty, potvrzeno: '1', prize: 'Merino, zvolila paní Jana Zákaznice' }), cil);
    assert.ok(alert(jiny.html).includes('Jana'), 'potvrzení platí jen pro nálezy, které obsluha viděla');
    assert.equal(await posli(tesna.p, cesta, { ...jiny.hodnoty, potvrzeno: '1' }), ulozeno('potvrzeni'));
    assert.equal((await radek(tesna.o)).potvrzeni.prize, 'Merino, zvolila paní Jana Zákaznice');
  });

  test('závazné potvrzení, které poslat nejde: řekne proč a napsaný text zůstane', async () => {
    const telo = { prize: 'Merino × 6', prize_do: den(10) };
    for (const [popis, data, veta] of [
      ['chybí souhlas', { ...ZAPLACENA, ...VYBRANA, profil: { souhlas: null } }, 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.'],
      ['uběhlý termín', { ...ZAPLACENA, ...VYBRANA, termin: den(-1) }, 'Pletařka by musela kus předat dřív, než k ní dorazí příze.'],
      ['není vybraná', { ...ZAPLACENA }, 'Tahle pletařka už vybraná není.'],
      ['uzavřená poptávka', { ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'hotova' } }, 'Poptávka je hotová nebo zrušená.'],
    ]) {
      const { p, o } = await pripad(data);
      const k = await neprosel(p, `pletarky/${o}/potvrzeni`, telo);
      assert.ok(alert(k).includes(veta), `${popis}: ${alert(k)}`);
      assert.deepEqual(jenKeCteni(k), ['Merino × 6'], popis);
    }
    const { p, o } = await pripad({ ...ZAPLACENA, ...VYBRANA, profil: { email: `nejde-${++poradi}-${zk.r}@na-miru-test.invalid` } });
    const f = formular(await neprosel(p, `pletarky/${o}/potvrzeni`, telo), `/${o}/potvrzeni#pletarky`);
    assert.ok(f.otevreny && alert(f.html).includes('Závazné potvrzení neodešlo. Důvod:'), alert(f.html));
    assert.ok(!alert(f.html).includes('@'), 'v hlášce není adresa');
    // Cizí poptávka a neexistující oslovení.
    const cizi = await pripad({ ...ZAPLACENA, ...VYBRANA });
    for (const oid of [cizi.o, 999_999_999]) {
      const k = await neprosel(p, `pletarky/${oid}/potvrzeni`, telo, 404);
      assert.deepEqual(jenKeCteni(k), ['Merino × 6']);
    }
    assert.equal((await radek(cizi.o)).potvrzeno_at, null);
  });

  test('zrušit stornovanou poptávku a Příze odeslaná: jen když to krok opravdu nabízí', async () => {
    const storno = await pripad({ ...ZAPLACENA, ...VYBRANA, objednavka: { status: 'Stornována' }, profil: { email: `nejde-${++poradi}-${zk.r}@na-miru-test.invalid` } });
    assert.equal(await odesli(storno.p, '/pletarky/zrusit'), ulozeno('zruseno'));
    assert.equal(await hlaska(storno.p, ulozeno('zruseno')), '✓ Poptávka je zrušená.');
    assert.deepEqual([(await zaznam(storno.p)).stav, (await zaznam(storno.p)).modified_by, await stav(storno.o)], ['zrusena', u.vse.id, 'zrusena']);
    assert.deepEqual((await udalosti(storno.p, 'email')).map(([x, kdo]) => [x.druh, x.chyby, kdo]), [['zrusena', 1, u.vse.id]], 'pletařce se o tom píše, na tuhle adresu to nejde');
    assert.equal(await posli(storno.p, 'pletarky/zrusit'), chyba('zmenila-se'), 'podruhé');

    // Karta otevřená před tím, než se storno vzalo zpátky.
    const zive = await pripad({ ...ZAPLACENA, ...VYBRANA });
    assert.equal(await posli(zive.p, 'pletarky/zrusit'), chyba('zmenila-se'));
    assert.equal(await hlaska(zive.p, chyba('zmenila-se')), '⚠ Zakázka se mezitím změnila a nic se nezapsalo. Podívejte se, co je s ní teď.');
    assert.equal((await zaznam(zive.p)).stav, 'objednana');

    const { p, pl, o } = await potvrzena();
    assert.equal(await posli(p, 'pletarky/prize-odeslana'), chyba('zmenila-se'), 'bez štítku se příze ještě neposílá');
    await stitek(p, pl);
    assert.equal(await odesli(p, '/pletarky/prize-odeslana'), ulozeno('prize-odeslana'));
    assert.equal((await zaznam(p)).stav, 'prize_odeslana');
    const [zmena] = await sql`SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = 'stav' ORDER BY id DESC LIMIT 1`;
    assert.deepEqual([zmena.text, zmena.detail, zmena.created_by], ['Stav: Objednaná → Příze odeslaná', { z: 'objednana', na: 'prize_odeslana' }, u.vse.id]);
    // Ze staré karty nejde stav vrátit zpátky.
    await sql`UPDATE poptavky SET stav = 'poslat_zakaznikovi' WHERE id = ${p.id}`;
    assert.equal(await posli(p, 'pletarky/prize-odeslana'), chyba('zmenila-se'));
    assert.deepEqual([(await zaznam(p)).stav, await stav(o)], ['poslat_zakaznikovi', 'vybrana']);
  });

  test('posun stavu se rozhoduje až pod zámkem: co se mezitím uložilo, platí', async () => {
    const storno = await pripad({ ...ZAPLACENA, ...VYBRANA, objednavka: { status: 'Stornována' } });
    const prize = await potvrzena();
    await stitek(prize.p, prize.pl);
    for (const [x, cesta, zmena, potom] of [
      [storno, 'zrusit', (tx) => tx`UPDATE shop_orders SET status = 'Přijata' WHERE id = ${storno.order}`, 'objednana'],
      [prize, 'prize-odeslana', (tx) => tx`UPDATE poptavky SET stav = 'poslat_zakaznikovi' WHERE id = ${prize.p.id}`, 'poslat_zakaznikovi'],
    ]) {
      const drzitel = await drzet((tx) => tx`SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`);
      try {
        const [{ pid }] = await drzitel.tx`SELECT pg_backend_pid() AS pid`;
        const odeslano = posli(x.p, `pletarky/${cesta}`);
        await serverCeka(pid);
        await zmena(drzitel.tx);
        await drzitel.pustit();
        assert.equal(await odeslano, chyba('zmenila-se'), cesta);
      } finally { await drzitel.konec(); }
      assert.deepEqual([(await zaznam(x.p)).stav, await stav(x.o)], [potom, 'vybrana'], cesta);
    }
  });

  // ── Balík zákazníkovi ────────────────────────────────────────

  /** Závazně potvrzená zakázka, které web e-shopu umí podat balík: { p, pl, o, n, order, cislo (objednávky) }. */
  async function kPodani({ s = shop.w, objednavka = {}, ...data } = {}) {
    const x = await potvrzena({ s, upleteno_at: cas(-1), ...data, objednavka: { ...K_PODANI, ...objednavka } });
    const [{ order_number: cislo }] = await sql`SELECT order_number FROM shop_orders WHERE id = ${x.order}`;
    return { ...x, cislo };
  }
  const objednavka = async (x) => (await sql`SELECT * FROM shop_orders WHERE id = ${x.order}`)[0];
  const zpravyKod = async (o) => sql`SELECT klic, pokusu, chyba, odeslano_at IS NOT NULL AS odeslana FROM pletarky_zpravy WHERE osloveni_id = ${o} AND druh = 'kod' ORDER BY id`;
  const poPodani = (kod) => `?balik=${kod}#pletarky`;
  /** Výsledek podání v řádku Balík po přesměrování. */
  const hlaskaPodani = async (p, adresa) => jenText(/data-balik-hlaska>([\s\S]*?)<\/div>/.exec(vBaliku(await kartaHtml(p, adresa.replace(/#.*$/, ''))))?.[1] ?? '');
  const zmenyStavu = async (p) => (await sql`SELECT text, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = 'stav' ORDER BY id`).map((x) => [x.text, x.created_by]);

  test('Poslat zákazníkovi z karty: balík je podaný, pletařka má číslo a karta ho ukáže; podruhé se nic nezakládá', async () => {
    const x = await kPodani({ poptavka: { stav: 'prize_odeslana' } });
    const f = formular(ramecek(await kartaHtml(x.p)), '/poslat-zakaznikovi');
    assert.equal(potvrzeni(f), 'Založí se zásilka na jméno zákazníka a pletařka dostane její číslo.', 'kontrola fotek: tlačítko je hlavní');
    assert.equal(await odesli(x.p, '/poslat-zakaznikovi'), poPodani('podano'));
    const { tracking_number: tracking } = await objednavka(x);
    assert.match(tracking, /^Z\d{10}$/);
    assert.equal(web.kolik(x.cislo), 1);
    assert.equal(await hlaskaPodani(x.p, poPodani('podano')), `✓ Balík je podaný, číslo zásilky ${formatujCisloZasilky(tracking)}. Otevřít štítek`);
    assert.equal((await zaznam(x.p)).stav, 'poslat_zakaznikovi');
    assert.deepEqual(await zmenyStavu(x.p), [['Stav: Příze odeslaná → Poslat zákazníkovi', u.vse.id]]);
    assert.deepEqual([...await zpravyKod(x.o)], [{ klic: tracking, pokusu: 1, chyba: '', odeslana: true }]);
    const k = await kartaHtml(x.p);
    assert.ok(jenText(ramecek(k)).endsWith('Pletařka má číslo zásilky, čekáme, až balík podá.') && jenText(vBaliku(k)).includes(`Číslo zásilky ${formatujCisloZasilky(tracking)} · Štítek (PDF)`));
    assert.ok(!formular(k, '/poslat-zakaznikovi'), 'číslo je, není co podávat');

    assert.equal(await posli(x.p, 'pletarky/poslat-zakaznikovi', f.hodnoty), poPodani('uz-ma'), 'stará karta');
    assert.deepEqual([web.kolik(x.cislo), (await zpravyKod(x.o)).length, (await zmenyStavu(x.p)).length], [1, 1, 1]);
  });

  test('než pletařka oznámí, že má upleteno, se Poslat zákazníkovi zeptá; mezitím vyměněná pletařka nebo vrácený kus balík zastaví', async () => {
    const x = await kPodani({ upleteno_at: null });
    const f = formular(moznosti(await kartaHtml(x.p)), '/poslat-zakaznikovi');
    assert.ok(potvrzeni(f).startsWith('Pletařka ještě neoznámila, že má upleteno. Opravdu má kus poslat? '), potvrzeni(f));
    // Stránka ukazovala jinou pletařku.
    assert.equal(await posli(x.p, 'pletarky/poslat-zakaznikovi', { ...f.hodnoty, videno: '999999|' }), poPodani('zmenila-se'));
    assert.equal(await hlaskaPodani(x.p, poPodani('zmenila-se')), '⚠ Zakázka se mezitím změnila a balík se nepodal. Podívejte se, co je s ní teď.');
    assert.deepEqual([(await zaznam(x.p)).stav, web.kolik(x.cislo)], ['objednana', 0]);
    // Oznámení, že má upleteno, přijít smělo.
    await sql`UPDATE poptavky_pletarky SET upleteno_at = NOW() WHERE id = ${x.o}`;
    assert.equal(await posli(x.p, 'pletarky/poslat-zakaznikovi', f.hodnoty), poPodani('podano'));

    const vraceny = await kPodani({ poptavka: { stav: 'prize_odeslana' } });
    const stara = formular(await kartaHtml(vraceny.p), '/poslat-zakaznikovi').hodnoty;
    await sql`UPDATE poptavky_pletarky SET upleteno_at = NULL WHERE id = ${vraceny.o}`;
    assert.equal(await posli(vraceny.p, 'pletarky/poslat-zakaznikovi', stara), poPodani('zmenila-se'), 'kus mezitím vrátili k doplnění');
    assert.deepEqual([(await zaznam(vraceny.p)).stav, web.kolik(vraceny.cislo)], ['prize_odeslana', 0]);
  });

  test('web balík nepotvrdil: poptávka je přepnutá, Zkusit znovu projde jen ze stránky, která před druhou zásilkou varovala', async () => {
    const x = await kPodani();
    web.chovani.set(x.cislo, NEJISTE);
    const prvni = formular(await kartaHtml(x.p), '/poslat-zakaznikovi').hodnoty;
    assert.equal(await odesli(x.p, '/poslat-zakaznikovi'), poPodani('nejiste'));
    assert.equal((await zaznam(x.p)).stav, 'poslat_zakaznikovi', 'chyba balíku stav nevrací');
    const hlaska = await hlaskaPodani(x.p, poPodani('nejiste'));
    assert.ok(hlaska.startsWith('⚠ Web e-shopu balík nepotvrdil:') && hlaska.includes('podejte balík tlačítkem Zkusit znovu') && !hlaska.includes('ikon'), hlaska);
    const f = formular(ramecek(await kartaHtml(x.p)), '/poslat-zakaznikovi');
    assert.deepEqual(f.hodnoty.nejisty_pokus, '1');
    assert.ok(f.html.includes('>Zkusit znovu</button>') && potvrzeni(f).startsWith('Založí se zásilka na jméno zákazníka. Je kus upletený? Předchozí pokus (') && potvrzeni(f).includes('zrušte ji v Zásilkovně'), potvrzeni(f));
    web.chovani.delete(x.cislo);
    assert.equal(await posli(x.p, 'pletarky/poslat-zakaznikovi', prvni), poPodani('nejiste-mezitim'), 'stará stránka nevarovala');
    assert.equal(web.kolik(x.cislo), 1);
    assert.equal((await zpravyKod(x.o)).length, 0, 'bez čísla není co posílat');
    assert.equal(await odesli(x.p, '/poslat-zakaznikovi'), poPodani('podano'));
    assert.deepEqual([web.kolik(x.cislo), (await zpravyKod(x.o)).map((m) => m.odeslana)], [2, [true]]);
  });

  test('číslo zásilky ručně: překlep zůstane ve formuláři, cizí číslo neprojde, správné hned odejde pletařce', async () => {
    const x = await kPodani({ poptavka: { stav: 'poslat_zakaznikovi' }, objednavka: { pickup_point_id: '' } });
    const cizi = await kPodani({ objednavka: { tracking_number: `Z${String(Date.now()).slice(-9)}7` } });
    const [cil, cesta] = ['/cislo-zasilky#pletarky', 'pletarky/cislo-zasilky'];
    for (const [cislo, veta] of [
      ['12 34', 'Tohle není číslo zásilky ze Zásilkovny. Vypadá třeba takhle: Z 123 456 7890.'],
      [(await objednavka(cizi)).tracking_number, 'Tohle číslo už má jiná zásilka. Zkontrolujte ho.'],
    ]) {
      const f = formular(await neprosel(x.p, cesta, { cislo }), cil);
      assert.ok(f.otevreny && alert(f.html).includes(veta), alert(f.html));
      assert.deepEqual(f.hodnoty, { cislo });
    }
    const cislo = `Z${String(Date.now()).slice(-9)}1`;
    assert.equal(await odesli(x.p, cil, { cislo: formatujCisloZasilky(cislo).toLowerCase() }), ulozeno('cislo'));
    assert.equal(await hlaska(x.p, ulozeno('cislo')), '✓ Číslo zásilky je zapsané.');
    assert.deepEqual([(await objednavka(x)).tracking_number, (await objednavka(x)).modified_by, web.kolik(x.cislo)], [cislo, u.vse.id, 0]);
    assert.deepEqual((await zpravyKod(x.o)).map((m) => [m.klic, m.odeslana]), [[cislo, true]]);
    assert.equal(await posli(x.p, cesta, { cislo }), ulozeno('cislo-stejne'));
    assert.equal(await hlaska(x.p, ulozeno('cislo-stejne')), '✓ Tohle číslo už zapsané je, nic se nezměnilo.');

    // Mezitím číslo dorazilo z webu: zapsat už nejde a napsané zůstane ke čtení.
    const mezitim = await kPodani({ objednavka: { tracking_number: CISLO_ZASILKY } });
    const k = await neprosel(mezitim.p, cesta, { cislo });
    assert.ok(alert(k).includes('Zakázka se mezitím změnila a nic se nezapsalo.') && !formular(k, cil));
    assert.deepEqual(jenKeCteni(k), [cislo]);
  });

  test('výdejní místo z karty: změní se objednávka, zákazníkovi nic; bez výběru, stejné a po podání balíku řekne proč ne', async () => {
    const x = await kPodani();
    assert.equal(await odesli(x.p, '/vydejni-misto'), ulozeno('misto-stejne'), 'předvyplněné je to uložené');
    assert.equal(await odesli(x.p, '/vydejni-misto', { misto_id: '98765', misto_nazev: 'Jihlava, papírnictví' }), ulozeno('misto'));
    assert.equal(await hlaska(x.p, ulozeno('misto')), '✓ Výdejní místo je změněné.');
    const o = await objednavka(x);
    assert.deepEqual([o.pickup_point_id, o.pickup_point_name, o.modified_by], ['98765', 'Jihlava, papírnictví', u.vse.id]);
    assert.ok(jenText(vBaliku(await kartaHtml(x.p))).includes('Výdejní místo: Jihlava, papírnictví'));
    assert.equal(await odesli(x.p, '/vydejni-misto', { misto_id: '', misto_nazev: '' }), chyba('misto-neplatne'));
    assert.equal(await hlaska(x.p, chyba('misto-neplatne')), '⚠ Výdejní místo se nezměnilo. Vyberte ho na mapě.');
    const stara = formular(await kartaHtml(x.p), '/vydejni-misto').hodnoty;
    assert.equal(await odesli(x.p, '/poslat-zakaznikovi'), poPodani('podano'));
    assert.equal(await posli(x.p, 'pletarky/vydejni-misto', { ...stara, misto_id: '11111' }), chyba('zmenila-se'));
    assert.equal((await objednavka(x)).pickup_point_id, '98765');
  });

  test('číslo zásilky se pletařce nepodařilo poslat: karta řekne proč a Poslat číslo znovu to zkusí', async () => {
    // Server nemá heslo do Zásilkovny, podací štítek do přílohy nestáhne a bez něj e-mail neodejde.
    const x = await kPodani({ s: shop.seStitkem });
    assert.equal(await odesli(x.p, '/poslat-zakaznikovi'), poPodani('podano'));
    assert.deepEqual((await zpravyKod(x.o)).map((m) => [m.pokusu, m.odeslana, m.chyba.startsWith('podací štítek se nepodařilo stáhnout')]), [[1, false, true]]);
    const k = await kartaHtml(x.p);
    assert.ok(jenText(ramecek(k)).startsWith('Co teď Číslo zásilky se zatím nepodařilo poslat: podací štítek se nepodařilo stáhnout'), jenText(ramecek(k)));
    assert.deepEqual(akce(ramecek(k)), [`${x.o}/poslat-cislo`].map((c) => `${x.p.url}/pletarky/${c}`));
    assert.equal(await odesli(x.p, `/${x.o}/poslat-cislo`), chyba('cislo-email'));
    assert.equal(await hlaska(x.p, chyba('cislo-email')), '⚠ E-mail s číslem zásilky pletařce neodešel. Zkuste to za chvíli, nebo jí číslo napište sami.');
    assert.deepEqual((await zpravyKod(x.o)).map((m) => m.pokusu), [2], 'pokračuje v téže zprávě');
    await sql`UPDATE shop_poptavky SET stitek_v_emailu = FALSE WHERE shop_id = ${shop.seStitkem.id}`;
    assert.equal(await odesli(x.p, `/${x.o}/poslat-cislo`), ulozeno('cislo-poslano'));
    assert.equal(await hlaska(x.p, ulozeno('cislo-poslano')), '✓ E-mail s číslem zásilky pletařce odešel.');
    assert.deepEqual((await zpravyKod(x.o)).map((m) => [m.pokusu, m.odeslana]), [[3, true]]);
    // Znovu na tlačítko jde i zpráva, která odešla.
    assert.equal(await odesli(x.p, `/${x.o}/poslat-cislo`), ulozeno('cislo-poslano'));
    assert.equal((await zpravyKod(x.o)).length, 1);
    await sql`UPDATE poptavky SET stav = 'odeslana_zakaznikovi' WHERE id = ${x.p.id}`;
    assert.equal(await posli(x.p, `pletarky/${x.o}/poslat-cislo`), chyba('zmenila-se'));
  });

  test('Označit jako hotovou: jen když je o odměně rozhodnuto', async () => {
    const jede = await kPodani({ poptavka: { stav: 'odeslana_zakaznikovi' }, predano_at: cas(-3) });
    assert.ok(!formular(await kartaHtml(jede.p), '/pletarky/hotova'));
    assert.equal(await posli(jede.p, 'pletarky/hotova', {}, u.odmeny), chyba('zmenila-se'));
    await sql`UPDATE poptavky_pletarky SET doruceno_at = NOW() WHERE id = ${jede.o}`;
    assert.ok(!formular(await kartaHtml(jede.p), '/pletarky/hotova'), 'odměna ještě není zaplacená');
    assert.equal(await posli(jede.p, 'pletarky/hotova', {}, u.odmeny), chyba('zmenila-se'));
    assert.equal((await bezOdmeny(sql, { osloveniId: jede.o, duvod: 'Zkouška' })).ok, true);
    assert.equal(await posli(jede.p, 'pletarky/hotova'), chyba('zmenila-se'), 'kdo na odměny nesmí, tlačítko nemá');
    assert.equal(await posli(jede.p, 'pletarky/hotova', {}, u.odmeny), ulozeno('hotova'));
    assert.equal(await hlaska(jede.p, ulozeno('hotova')), '✓ Zakázka je hotová.');
    assert.deepEqual([(await zaznam(jede.p)).stav, await stav(jede.o)], ['hotova', 'vybrana']);
  });

  // ── Hotový kus od obsluhy ────────────────────────────────────

  const kusNaKarte = async (p) => (await naKarte(p)).vybrana.kus;
  const historie = async (p, akceUdalosti) => (await sql`
    SELECT text, detail->>'zapsala_obsluha' AS obsluha, created_by FROM poptavky_udalosti
     WHERE poptavka_id = ${p.id} AND detail->>'akce' = ${akceUdalosti} ORDER BY id`).map((x) => [x.text, x.obsluha, x.created_by]);
  /** Obrázek z e-mailu pletařky, pokaždé jiný. */
  const obrazek = (format = 'jpeg') => sharp({ create: { width: 60 + (++poradi % 200), height: 40, channels: 3, background: '#8a5a44' } })[format]().toBuffer();
  /** Formulář Zapsat upleteno s fotkami: { fotky_kusu: [obsah], fotky_stitku: [obsah] }. Vrací adresu bez cesty na detail. */
  async function zapisUpleteno({ p, o }, soubory = {}) {
    const telo = new FormData();
    for (const [pole, obsahy] of Object.entries(soubory)) obsahy.forEach((obsah, i) => telo.append(pole, new Blob([obsah]), `IMG_${i} Drahomíra.jpg`));
    const res = await fetch(`${BASE}${p.url}/pletarky/${o}/upleteno`, { method: 'POST', headers: { cookie: u.vse.cookie }, body: telo, redirect: 'manual' });
    assert.equal(res.status, 302, res.status === 302 ? '' : await res.text());
    return res.headers.get('location').replace(p.url, '');
  }
  const fotkyDb = async (o) => {
    const radky = await sql`SELECT id, public_id, path, category, mime, original_name, uploaded_by FROM attachments WHERE osloveni_id = ${o} ORDER BY sort_order, id`;
    return radky;
  };
  const uklidFotek = async (o) => { for (const f of await fotkyDb(o)) await deleteAttachment(f.path); };

  test('příze dorazila dne: zapíše obsluha, posune termín i stav; stejný, chybný a cizí den a stará karta řeknou proč ne', async () => {
    const x = await potvrzena({ smlouva: { prizeDo: den(-2) }, potvrzeno_at: cas(-3) });
    const cesta = `pletarky/${x.o}/prize`;
    assert.deepEqual((await kusNaKarte(x.p)).prize, { den: null, od: den(-3), do: DNES, slibeno: den(-2) });
    assert.equal(await odesli(x.p, `/${x.o}/prize`, { dne: DNES }), ulozeno('den'));
    assert.equal(await hlaska(x.p, ulozeno('den')), '✓ Den je zapsaný.');
    assert.deepEqual([(await kusNaKarte(x.p)).prize.den, (await zaznam(x.p)).stav, (await naKarte(x.p)).vybrana.termin], [DNES, 'prize_odeslana', den(42)], 'o dva dny později, než jsme slíbili');
    assert.deepEqual(await historie(x.p, 'prize-dorazila'), [[`Příze dorazila k pletařce ${ceskeDatum(DNES)}, zapsala obsluha`, 'true', u.vse.id]]);

    assert.equal(await posli(x.p, cesta, { dne: DNES, videno: '' }), ulozeno('den-stejny'), 'dvojklik');
    assert.equal(await hlaska(x.p, ulozeno('den-stejny')), '✓ Den je stejný jako uložený, nic se nezměnilo.');
    assert.equal(await posli(x.p, cesta, { dne: den(-1), videno: '' }), chyba('zmenila-se'), 'karta ukazovala, že den zapsaný není');
    for (const telo of [{ dne: den(1) }, { dne: den(-4) }, { dne: '30. 2. 2026' }, {}]) {
      assert.equal(await posli(x.p, cesta, { ...telo, videno: DNES }), chyba('den'), JSON.stringify(telo));
    }
    assert.equal(await hlaska(x.p, chyba('den')), '⚠ Den se nezapsal. Může být nejdřív ten, kdy pletařka zakázku dostala, a nejpozději dnešek.');
    assert.equal((await kusNaKarte(x.p)).prize.den, DNES, 'neúplný požadavek nic nesmazal');
    assert.equal(await odesli(x.p, `/${x.o}/prize#pletarky`), ulozeno('den-zruseny'));
    assert.equal(await hlaska(x.p, ulozeno('den-zruseny')), '✓ Zapsaný den je smazaný.');
    assert.deepEqual([(await kusNaKarte(x.p)).prize.den, (await historie(x.p, 'prize-dorazila')).length], [null, 2]);
    await sql`UPDATE poptavky_pletarky SET upleteno_at = NOW() WHERE id = ${x.o}`;
    assert.equal(await posli(x.p, cesta, { dne: DNES, videno: '' }), chyba('zmenila-se'), 'kus už je upletený');
  });

  test('upleteno s fotkami z e-mailu: fotka štítku je nepovinná; co nejde uložit, se řekne a dobré fotky zůstanou', async () => {
    const x = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    assert.equal(formular(await kartaHtml(x.p), `/${x.o}/upleteno`).akce, `${x.p.url}/pletarky/${x.o}/upleteno`);
    const [prvni, druha, stitek] = [await obrazek(), await obrazek('png'), await obrazek('webp')];
    assert.equal(await zapisUpleteno(x), chyba('fotky-chybi'));
    assert.equal(await hlaska(x.p, chyba('fotky-chybi')), '⚠ Upleteno se nezapsalo. Přidejte aspoň jednu fotku hotového kusu.');
    assert.equal(await zapisUpleteno(x, { fotky_stitku: [stitek] }), chyba('fotky-chybi'), 'jen štítek nestačí');
    assert.equal(await zapisUpleteno(x, { fotky_kusu: [Buffer.from('%PDF-1.4 tohle fotka není'), prvni] }), chyba('fotky-nejde'));
    assert.equal(await hlaska(x.p, chyba('fotky-nejde')), '⚠ Upleteno se nezapsalo, některou fotku nejde uložit, může být poškozená. Fotky, které vidíte dole u Hotového kusu, uložené jsou. Tu, která chybí, uložte znovu jako JPG, velkou zmenšete, a nahrajte ji.');
    assert.equal(await zapisUpleteno(x, { fotky_kusu: [druha, Buffer.alloc(21 * 1024 * 1024, 1)] }), chyba('fotky-velke'));
    assert.equal(await hlaska(x.p, chyba('fotky-velke')), '⚠ Upleteno se nezapsalo a žádná fotka se neuložila. Některá je moc velká, nejvýš může mít 20 MB.');
    let k = await kusNaKarte(x.p);
    assert.deepEqual([k.kdy, k.fotky.map((f) => [f.druh, f.popis, f.missing]), k.upleteno], [null, [['stitek', 'Přišitý štítek', false], ['kus', 'Hotový kus', false]], { kus: 5, stitek: 1 }]);

    assert.equal(await zapisUpleteno(x, { fotky_kusu: [prvni, druha], fotky_stitku: [stitek], jine: [Buffer.from('x')] }), ulozeno('upleteno'), 'co už je uložené, se podruhé neuloží');
    assert.equal(await hlaska(x.p, ulozeno('upleteno')), '✓ Zapsáno, pletařka má upleteno.');
    const ulozene = await fotkyDb(x.o);
    assert.deepEqual(ulozene.map((f) => [f.category, f.mime, f.original_name, f.uploaded_by, fotky.naDisku(f)]),
      ['hotovy-stitek', 'hotovy-kus', 'hotovy-kus'].map((kategorie) => [kategorie, 'image/jpeg', 'fotka.jpg', u.vse.id, true]), 'jméno souboru z telefonu nikde');
    k = await kusNaKarte(x.p);
    assert.deepEqual([k.kdy instanceof Date, k.fotky.length, k.upleteno, k.prize, k.doplnit.text], [true, 3, null, null, '']);
    assert.deepEqual(await historie(x.p, 'upleteno'), [['Pletařka má upleteno (fotek kusu 2, štítku 1), zapsala obsluha', 'true', u.vse.id]]);
    assert.equal(await zapisUpleteno(x, { fotky_kusu: [prvni] }), ulozeno('upleteno-stejne'), 'dvojklik');
    assert.equal(await zapisUpleteno(x, { fotky_kusu: [await obrazek()] }), chyba('zmenila-se'), 'po oznámení už fotka přibýt nemůže');
    assert.equal((await fotkyDb(x.o)).length, 3);

    // V obecných přílohách nejsou, otevřít je smí jen ten, kdo smí na poptávku.
    const html = await detailHtml(x.p);
    const prilohy = html.slice(html.indexOf('>Přílohy</h2>'), html.indexOf('>Zákazník</h2>'));
    assert.ok(prilohy.includes('0 souborů') && prilohy.includes('Bez příloh.') && !prilohy.includes('fotka.jpg') && !prilohy.includes('Hotový kus'));
    for (const [kdo, status] of [['vse', 200], ['bezObjednavek', 404], ['cizi', 404], ['omezeny', 404], ['bezPrava', 403]]) {
      const res = await u[kdo].get(`/doklady/priloha/${ulozene[0].public_id}`);
      assert.deepEqual([res.status, res.headers.get('content-type')?.startsWith('image/jpeg')], [status, status === 200], kdo);
    }
    await sql`UPDATE poptavky SET vyrizuje = ${u.bezObjednavek.id} WHERE id = ${x.p.id}`;
    assert.equal((await u.bezObjednavek.get(`/doklady/priloha/${ulozene[0].public_id}`)).status, 200, 'kdo poptávku vyřizuje');
    await uklidFotek(x.o);

    // Nejvýš šest fotek kusu; bez závazného potvrzení, u zakázky rozjeté dřív, stačí jedna.
    const plno = await pripad({ ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'prize_odeslana' } });
    const sedm = await Promise.all(Array.from({ length: 7 }, () => obrazek()));
    assert.equal(await zapisUpleteno(plno, { fotky_kusu: sedm }), chyba('fotky-plno'));
    assert.equal(await hlaska(plno.p, chyba('fotky-plno')), '⚠ Upleteno se nezapsalo, fotek je moc. K zakázce patří nejvýš 6 fotek hotového kusu a 2 fotky štítku.');
    assert.deepEqual([(await fotkyDb(plno.o)).length, (await radek(plno.o)).upleteno_at], [6, null]);
    assert.equal(await zapisUpleteno(plno), ulozeno('upleteno'), 'fotky už uložené jsou');
    await uklidFotek(plno.o);
  });

  test('moc velká fotka a za ní další: hláška přijde hned a po tomtéž spojení jde otevřít další stránka', async () => {
    const x = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    // Jedno udržované spojení jako v prohlížeči.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const pozadavek = (method, cesta, typ, telo) => new Promise((hotovo, chybuj) => {
      const rq = http.request(`${BASE}${cesta}`, { method, agent, timeout: 10_000, headers: { cookie: u.vse.cookie, ...(typ && { 'content-type': typ }) } },
        (rs) => { rs.resume().on('end', () => hotovo([rs.statusCode, rs.headers.location ?? null])); });
      rq.on('timeout', () => rq.destroy(new Error(`${method} ${cesta}: bez odpovědi`))).on('error', chybuj).end(telo);
    });
    const telo = new FormData();
    for (const mb of [21, 1]) telo.append('fotky_kusu', new Blob([Buffer.alloc(mb * 1024 * 1024, 1)]), 'IMG.jpg');
    const formular = new Response(telo);
    try {
      const v = await pozadavek('POST', `${x.p.url}/pletarky/${x.o}/upleteno`, formular.headers.get('content-type'), Buffer.from(await formular.arrayBuffer()));
      assert.deepEqual(v, [302, `${x.p.url}${chyba('fotky-velke')}`]);
      assert.equal((await pozadavek('GET', x.p.url))[0], 200);
    } finally { agent.destroy(); }
    assert.equal((await fotkyDb(x.o)).length, 0);
  });

  test('smazat fotku kusu: jen do upletení a jen odsud; obecné smazání a nahrání příloh ji nepustí', async () => {
    const x = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    const [kus, stitek] = [await fotky.pridej(x.o), await fotky.pridej(x.o, 'stitek')];
    const smazat = (f, kdo = u.vse) => kdo.post(`${x.p.url}/pletarky/${x.o}/fotky/${f}/smazat`);
    for (const f of [kus, stitek]) {
      const res = await u.vse.post(`${x.p.url}/prilohy/${f.id}/smazat`);
      assert.deepEqual([res.status, await res.text(), await fotky.vDatabazi(f), fotky.naDisku(f)], [404, 'Příloha nenalezena', true, true]);
    }
    for (const spatna of [kus.id, 'x', '0'.repeat(32), (await fotky.pridej((await potvrzena()).o)).public_id]) {
      const res = await smazat(spatna);
      assert.deepEqual([res.status, await res.text()], [404, 'Fotka nenalezena'], String(spatna));
    }
    for (const [kdo, status] of [['cizi', 404], ['omezeny', 404], ['bezPrava', 403]]) assert.equal((await smazat(kus.public_id, u[kdo])).status, status, kdo);
    assert.equal(await fotky.vDatabazi(kus), true);
    const [{ verejneId }] = (await kusNaKarte(x.p)).fotky;
    assert.equal(await odesli(x.p, `/${x.o}/fotky/${verejneId}/smazat`), ulozeno('fotka'));
    assert.equal(await hlaska(x.p, ulozeno('fotka')), '✓ Fotka je smazaná.');
    assert.deepEqual([await fotky.vDatabazi(kus), fotky.naDisku(kus), await fotky.vDatabazi(stitek)], [false, false, true]);
    await sql`UPDATE poptavky_pletarky SET upleteno_at = NOW() WHERE id = ${x.o}`;
    assert.equal(await posli(x.p, `pletarky/${x.o}/fotky/${stitek.public_id}/smazat`), chyba('zmenila-se'));
    assert.equal(fotky.naDisku(stitek), true);

    // Druh z obecného formuláře se vybírá jen z příloh, i kdyby ho někdo podstrčil.
    const telo = new FormData();
    telo.set('category', 'hotovy-kus');
    telo.append('soubory', new Blob([Buffer.from('%PDF-1.4\n%test\n')]), 'podklad.pdf');
    const res = await fetch(`${BASE}${x.p.url}/prilohy`, { method: 'POST', headers: { cookie: u.vse.cookie }, body: telo, redirect: 'manual' });
    assert.equal(res.headers.get('location'), `${x.p.url}?saved=prilohy`);
    const [nahrana] = await sql`SELECT id, category, osloveni_id FROM attachments WHERE poptavka_id = ${x.p.id} AND original_name = 'podklad.pdf'`;
    assert.deepEqual([nahrana.category, nahrana.osloveni_id], ['podklad', null]);
    assert.equal((await u.vse.post(`${x.p.url}/prilohy/${nahrana.id}/smazat`)).headers.get('location'), `${x.p.url}?saved=priloha`);
  });

  test('náhled fotky kusu: zmenšený, jen fotka kusu téhle poptávky a jen pro toho, kdo na ni smí', async () => {
    const x = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    const velka = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#8a5a44' } }).jpeg().toBuffer();
    assert.equal(await zapisUpleteno(x, { fotky_kusu: [velka] }), ulozeno('upleteno'));
    const [f] = await fotkyDb(x.o);
    const nahled = async (id, { kdo = u.vse, p = x.p } = {}) => { const res = await kdo.get(`${p.url}/prilohy/${id}/nahled`); return { status: res.status, cache: res.headers.get('cache-control'), typ: res.headers.get('content-type'), telo: Buffer.from(await res.arrayBuffer()) }; };
    assert.ok(uKusu(await kartaHtml(x.p)).includes(`<a href="/doklady/priloha/${f.public_id}" target="_blank" rel="noopener" title="Otevřít celou fotku"><img src="${x.p.url}/prilohy/${f.id}/nahled"`));
    const maly = await nahled(f.id);
    const { width, height } = await sharp(maly.telo).metadata();
    assert.deepEqual([maly.status, maly.typ, maly.cache, width, height], [200, 'image/jpeg', 'private, max-age=86400', 720, 540]);
    for (const [kdo, status] of [['bezObjednavek', 404], ['cizi', 404], ['omezeny', 404], ['bezPrava', 403]]) assert.equal((await nahled(f.id, { kdo: u[kdo] })).status, status, kdo);

    const [podklad, bezSouboru] = [await fotky.pridej(x.o), await fotky.pridej(x.o)];
    await sql`UPDATE attachments SET category = 'podklad', osloveni_id = NULL WHERE id = ${podklad.id}`;
    await deleteAttachment(bezSouboru.path);
    for (const [popis, id, p] of [
      ['cizí poptávka', f.id, (await potvrzena()).p], ['jiná příloha poptávky', podklad.id, x.p], ['soubor na disku chybí', bezSouboru.id, x.p], ['neplatné číslo', 'x', x.p], ['neexistuje', 999_999_999, x.p],
    ]) {
      const { status, telo } = await nahled(id, { p });
      assert.deepEqual([status, telo.toString()], [404, 'Fotka nenalezena'], popis);
    }
    // Náhled, který zrovna nejde udělat: přijde celá a prohlížeč si ji neuloží.
    const cela = await nahled((await fotky.pridej(x.o)).id);
    assert.deepEqual([cela.status, cela.cache], [200, 'no-store']);
    await uklidFotek(x.o);
  });

  test('vrátit k doplnění: e-mail pletařce, poptávka zpátky z Poslat zákazníkovi; co neprojde, zůstane napsané', async () => {
    const TEXT = 'Vyfoťte ještě přišitý štítek.\nStačí jedna fotka.';
    const x = await potvrzena({ poptavka: { stav: 'poslat_zakaznikovi' }, upleteno_at: cas(-1) });
    const cesta = `pletarky/${x.o}/doplnit`;
    const { videno } = (await kusNaKarte(x.p)).doplnit;
    for (const [popis, text, proc] of [
      ['prázdný', '  ', 'Napište, co má pletařka doplnit.'], ['dlouhý', 'x'.repeat(MAX_DOPLNIT + 1), 'Text může mít nejvýš 1 000 znaků.'],
      ['e-mail zákazníka', `Napište na ${(await sql`SELECT email FROM poptavky WHERE id = ${x.p.id}`)[0].email}.`, 'Text obsahuje e-mail, telefon nebo IČO zákazníka (nebo pletařky). Takový text neodejde, vymažte je.'],
      ['cizí telefon', 'Zavolejte na 608 111 222.', 'V textu je něco, co vypadá jako kontakt, jméno nebo cena. Zkontrolujte ho a potvrďte.'],
    ]) {
      const k = await neprosel(x.p, cesta, { text, videno });
      const f = formular(k, `/${x.o}/doplnit#pletarky`);
      assert.ok(f.otevreny && mezery(alert(f.html)).includes(`Kus se k doplnění nevrátil. ${proc}`), `${popis}: ${alert(k)}`);
      const { nalezy, ...vyplneno } = f.hodnoty;
      assert.deepEqual([vyplneno, Boolean(nalezy), jenKeCteni(k)], [{ videno, text }, popis === 'cizí telefon', []], popis);
    }
    assert.ok((await radek(x.o)).upleteno_at, 'nic se nezapsalo');
    // Potvrdit jde jen nález, který obsluha viděla.
    const klic = (druh, text) => crypto.createHash('sha256').update(JSON.stringify(['text', druh, text])).digest('hex').slice(0, 16);
    const sTelefonem = { text: 'Zavolejte na 608 111 222.', videno, potvrzeno: '1' };
    await neprosel(x.p, cesta, { ...sTelefonem, nalezy: klic('telefon', '608 111 333') });
    assert.equal((await neprosel(x.p, cesta, { text: TEXT, videno: `${videno}x` })).includes('Zakázka se mezitím změnila a nic se nezapsalo.'), true, 'karta ukazovala něco jiného');
    assert.deepEqual([(await zaznam(x.p)).stav, (await historie(x.p, 'doplnit')).length], ['poslat_zakaznikovi', 0]);

    assert.equal(await posli(x.p, cesta, { ...sTelefonem, nalezy: klic('telefon', '608 111 222') }), ulozeno('doplnit'));
    assert.equal(await hlaska(x.p, ulozeno('doplnit')), '✓ Kus je vrácený k doplnění a pletařce odešel e-mail.');
    assert.deepEqual([(await zaznam(x.p)).stav, (await radek(x.o)).upleteno_at, (await radek(x.o)).doplnit_text], ['prize_odeslana', null, 'Zavolejte na 608 111 222.']);
    // Podruhé, než pletařka odpoví, s jiným textem; stejný text podruhé nic nepošle.
    const { videno: ted, text: posledni } = (await kusNaKarte(x.p)).doplnit;
    assert.equal(posledni, 'Zavolejte na 608 111 222.');
    assert.equal(await odesli(x.p, `/${x.o}/doplnit#pletarky`, { text: TEXT.replace('\n', '\r\n') }), ulozeno('doplnit'));
    assert.equal(await posli(x.p, cesta, { text: TEXT, videno: ted }), ulozeno('doplnit-stejne'));
    assert.equal(await hlaska(x.p, ulozeno('doplnit-stejne')), '✓ Kus už je vrácený k doplnění se stejným textem, e-mail se znovu neposlal. Jestli ho pletařka nedostala, napište jí sami.');
    assert.equal((await radek(x.o)).doplnit_text, TEXT);
    assert.deepEqual((await historie(x.p, 'doplnit')).map(([text, , kdo]) => [text, kdo]), [['Kus vrácený pletařce k doplnění', u.vse.id], ['Kus vrácený pletařce k doplnění', u.vse.id]]);

    const nejde = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, upleteno_at: cas(-1), profil: { email: `nejde-${++poradi}-${zk.r}@na-miru-test.invalid` } });
    assert.equal(await odesli(nejde.p, `/${nejde.o}/doplnit#pletarky`, { text: TEXT }), chyba('doplnit-email'), 'u kontroly fotek je v rámečku');
    assert.equal(await hlaska(nejde.p, chyba('doplnit-email')), '⚠ Kus je vrácený k doplnění, ale e-mail pletařce neodešel. Napište jí prosím sami.');
    assert.equal((await radek(nejde.o)).doplnit_text, TEXT, 'uložené to je');
  });

  test('kus předán a převzat dne: obsluha je zapíše, opraví i zruší, když sledování zásilky nestačí', async () => {
    const x = await potvrzena({ nabidka: { zaplaceno_at: cas(-1), ...PLETARCE }, poptavka: { stav: 'poslat_zakaznikovi' }, upleteno_at: cas(-2) });
    const zapis = (co, dne, videno = '') => posli(x.p, `pletarky/${x.o}/${co}`, { dne, videno });
    const NEZAPSANO = { den: null, od: den(-4), do: DNES };
    assert.deepEqual([(await kusNaKarte(x.p)).predano, (await kusNaKarte(x.p)).prevzato], [NEZAPSANO, NEZAPSANO]);
    assert.equal(await zapis('predano', den(-5)), chyba('den'), 'před výběrem');
    assert.equal(await odesli(x.p, `/${x.o}/predano`, { dne: den(-1) }), ulozeno('den'));
    assert.equal((await zaznam(x.p)).stav, 'odeslana_zakaznikovi');
    assert.equal(await zapis('prevzato', den(-2)), chyba('poradi-dnu'));
    assert.equal(await hlaska(x.p, chyba('poradi-dnu')), '⚠ Zákazník nemohl kus převzít dřív, než ho pletařka předala. Zkontrolujte oba dny.');
    assert.equal(await odesli(x.p, `/${x.o}/prevzato`, { dne: DNES }), ulozeno('den'));
    let k = await kusNaKarte(x.p);
    assert.deepEqual([k.predano.den, k.prevzato.den], [den(-1), DNES]);
    assert.equal(await zapis('predano', den(-2)), chyba('zmenila-se'), 'stará karta');
    assert.equal(await zapis('predano', den(-2), den(-1)), ulozeno('den'));
    assert.equal(await zapis('predano', den(-2), den(-2)), ulozeno('den-stejny'));
    assert.equal(await odesli(x.p, `/${x.o}/prevzato#pletarky`), ulozeno('den-zruseny'));
    k = await kusNaKarte(x.p);
    assert.deepEqual([k.predano.den, k.prevzato.den, (await zaznam(x.p)).stav], [den(-2), null, 'odeslana_zakaznikovi']);
    assert.deepEqual((await historie(x.p, 'predano')).map(([, , kdo]) => kdo), [u.vse.id, u.vse.id]);
    assert.deepEqual((await historie(x.p, 'prevzato')).map(([text]) => text), [`Zákazník kus převzal ${ceskeDatum(DNES)}, zapsala obsluha`, 'Den převzetí kusu zákazníkem zrušený, zapsala obsluha']);

    // Oba dny vyplněné spolu: zapíšou se oba, nebo žádný.
    const oba = (co, telo) => posli(x.p, `pletarky/${x.o}/${co}`, telo);
    assert.equal(await oba('predano', { dne: den(-1), videno: den(-2), druhy_dne: den(-3), druhy_videno: '' }), chyba('poradi-dnu'));
    assert.equal(await oba('predano', { dne: den(-1), videno: den(-2), druhy_dne: DNES, druhy_videno: den(-3) }), chyba('zmenila-se'), 'druhý den mezitím někdo změnil');
    k = await kusNaKarte(x.p);
    assert.deepEqual([k.predano.den, k.prevzato.den], [den(-2), null]);
    assert.equal(await oba('predano', { dne: den(-1), videno: den(-2), druhy_dne: DNES, druhy_videno: '' }), ulozeno('dny'));
    assert.equal(await hlaska(x.p, ulozeno('dny')), '✓ Oba dny jsou zapsané.');
    assert.equal(await oba('prevzato', { dne: den(-1), videno: DNES, druhy_dne: den(-3), druhy_videno: den(-1) }), ulozeno('dny'));
    k = await kusNaKarte(x.p);
    assert.deepEqual([k.predano.den, k.prevzato.den], [den(-3), den(-1)]);
    const drive = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, upleteno_at: cas(-2) });
    assert.equal(await posli(drive.p, `pletarky/${drive.o}/predano`, { dne: DNES }), chyba('zmenila-se'), 'kus ještě nesmí k zákazníkovi');

    // Zakázka skončila, odměna se z těch dnů počítá pořád.
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${x.p.id}`;
    assert.equal(await zapis('prevzato', DNES, den(-1)), ulozeno('den'));
    assert.deepEqual([(await kusNaKarte(x.p)).prevzato.den, (await zaznam(x.p)).stav], [DNES, 'hotova']);
    const zrus = async ({ p, o }) => {
      await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
      await sql`UPDATE poptavky_pletarky SET stav = 'zrusena', rozhodnuto_at = NOW() WHERE id = ${o}`;
    };
    await zrus(x);
    assert.equal(await zapis('predano', den(-1), den(-3)), ulozeno('den'));
    assert.equal(await hlaska(x.p, ulozeno('den')), '✓ Den je zapsaný.');
    assert.deepEqual([prazskeDatum((await radek(x.o)).predano_at), (await zaznam(x.p)).stav], [den(-1), 'zrusena']);
    await zrus(drive);
    assert.equal(await posli(drive.p, `pletarky/${drive.o}/predano`, { dne: DNES }), chyba('zmenila-se'), 'zrušená dřív, než kus předala');
  });

  test('kus předán a převzat dne u hotové a zrušené zakázky: dny se zapíšou z karty, stav zůstane a nikomu nic neodejde', async () => {
    const hotova = await potvrzena({ poptavka: { stav: 'hotova' }, upleteno_at: cas(-3) });
    const zrusena = await potvrzena({ poptavka: { stav: 'zrusena' }, stav: 'zrusena', potvrzeno_at: cas(-9), rozhodnuto_at: cas(-1), upleteno_at: cas(-3), predano_at: cas(-3) });
    for (const [x, stavy] of [[hotova, ['hotova', 'vybrana']], [zrusena, ['zrusena', 'zrusena']]]) {
      assert.equal(await odesli(x.p, `/${x.o}/predano`, { dne: den(-2) }), ulozeno('den'));
      assert.equal(await odesli(x.p, `/${x.o}/prevzato`, { dne: den(-1) }), ulozeno('den'));
      const k = await kartaHtml(x.p);
      assert.ok(k.includes(`Pletařka kus předala dopravci ${ceskeDatum(den(-2))}. Zákazník ho převzal ${ceskeDatum(den(-1))}.`), stavy[0]);
      assert.ok(potvrzeni(formular(k, `/${x.o}/predano`)).includes('Stav poptávky se nezmění.'));
      assert.equal(await odesli(x.p, `/${x.o}/prevzato#pletarky`), ulozeno('den-zruseny'));
      const r = await radek(x.o);
      assert.deepEqual([prazskeDatum(r.predano_at), r.doruceno_at, (await zaznam(x.p)).stav, r.stav], [den(-2), null, ...stavy]);
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM pletarky_zpravy WHERE osloveni_id = ${x.o}`)[0].n, 0);
    }
  });

  test('uzavřená poptávka s otevřenou objednávkou: karta na ni odkáže a po stornu nebo vyřízení mlčí', async () => {
    const zrusena = await potvrzena({ poptavka: { stav: 'zrusena', vyrizuje: u.bezObjednavek.id }, stav: 'zrusena', rozhodnuto_at: cas(-1) });
    const hotova = await potvrzena({ poptavka: { stav: 'hotova' } });
    for (const [x, veta, stavObjednavky] of [
      [zrusena, (c) => `Objednávka ${c} je zaplacená a pořád platí. Stornujte ji a vraťte zákazníkovi peníze.`, 'Stornována'],
      [hotova, (c) => `Objednávka ${c} ještě není vyřízená. Otevřete ji a přepněte na Vyřízena.`, 'Vyřízena'],
    ]) {
      const [o] = await sql`SELECT order_number FROM shop_orders WHERE id = ${x.order}`;
      const objednavka = await verejna(sql, `/ucetnictvi/objednavky/${x.order}`);
      const co = ramecek(await kartaHtml(x.p));
      assert.equal(jenText(co), `Co teď ${veta(o.order_number)} Otevřít objednávku`);
      assert.ok(co.includes(`href="${objednavka}"`) && (await u.vse.get(objednavka)).status === 200);
      await sql`UPDATE shop_orders SET status = ${stavObjednavky} WHERE id = ${x.order}`;
      assert.equal(ramecek(await kartaHtml(x.p)), '', stavObjednavky);
      await sql`UPDATE shop_orders SET status = 'Přijata' WHERE id = ${x.order}`;
    }
    const bezPrava = ramecek(await kartaHtml(zrusena.p, '', u.bezObjednavek));
    assert.ok(!bezPrava.includes('<a ') && bezPrava.includes('Objednávku otevře ten, kdo má přístup k Přijatým objednávkám.'));
  });

  test('štítek na výrobek: příze zakázky a výrobce z nastavení firmy; bez adresy řekne, co doplnit', async () => {
    const FIRMA = { name: 'Vzorová "Dílna" s.r.o.', address: 'Krátká 1', zip: '11000', city: 'Praha' };
    const [puvodni] = await sql`SELECT name, address, zip, city FROM company_settings LIMIT 1`;
    const nastav = (data) => sql`UPDATE company_settings SET ${sql(data)}`;
    const stranka = async (x, kdo = u.vse) => { const res = await kdo.get(`${x.p.url}/stitek-vyrobku`); return [res.status, await res.text()]; };
    const udaje = (html) => JSON.parse(dekoduj(/data-udaje="([^"]*)"/.exec(html)[1]));
    const radkyPrize = (html) => [...(/<ul class="stitek-prize">([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? '').matchAll(/<li>([^<]*)</g)].map((m) => dekoduj(m[1]));
    const x = await potvrzena({ smlouva: { prize: 'Merino <šedá> 50 g × 6\n\nAlpaka × 2' } });
    try {
      await nastav(FIRMA);
      assert.ok(ramecek(await kartaHtml(x.p)).includes(`href="${x.p.url}/stitek-vyrobku" target="_blank"`), 'odkaz z karty');
      const [status, html] = await stranka(x);
      const cislo = html.match(/id="stitekZakazka"[^>]*value="([^"]*)"/)[1];
      assert.deepEqual([status, cislo, radkyPrize(html)], [200, x.p.cislo, ['Merino <šedá> 50 g × 6', 'Alpaka × 2']]);
      assert.deepEqual(udaje(html), { znacka: shop.b.name, vyrobce: [FIRMA.name, 'Krátká 1', '110 00 Praha', shop.b.email_reply_to] });
      assert.ok(html.includes('<script src="/static/js/stitek-vyrobku.js"></script>') && html.includes(`href="${x.p.url}#pletarky"`));
      // Bez závazného potvrzení je příze z nabídky, bez pletařky a nabídky se stránka otevře taky.
      assert.deepEqual(radkyPrize((await stranka(await pripad({ ...ZAPLACENA, ...VYBRANA })))[1]), ['Merino šedá 100 g × 6']);
      assert.deepEqual(radkyPrize((await stranka(await pripad()))[1]), []);

      assert.equal((await stranka(x, u.bezPrava))[0], 403);
      for (const kdo of ['cizi', 'omezeny']) assert.equal((await stranka(x, u[kdo]))[0], 404, kdo);
      assert.deepEqual(await stranka(await potvrzena({ s: shop.bezKroku })), [404, 'Štítek nenalezen']);

      for (const chybi of Object.keys(FIRMA)) {
        await nastav({ ...FIRMA, [chybi]: '' });
        const [, bez] = await stranka(x);
        assert.ok(bez.includes('Na štítku musí být název a adresa výrobce') && bez.includes('<a href="/nastaveni/firma">') && !bez.includes('id="stitekVyrobku"'), chybi);
      }
      const [, nesmi] = await stranka(x, u.bezPletarek);
      assert.ok(nesmi.includes('Doplní je ten, kdo má do Nastavení firmy přístup.') && !nesmi.includes('href="/nastaveni/firma"'));
    } finally {
      await nastav(puvodni);
    }
  });

  test('fotky, které zůstaly: po výměně pletařky u ní, po zrušené registraci mezi přílohami pod vlastním nadpisem a bez smazání', async () => {
    const x = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    const [kus, stitek] = [await fotky.pridej(x.o), await fotky.pridej(x.o, 'stitek')];
    const vSeznamu = async () => {
      const seznam = await (await u.vse.get(`${CESTA}?tab=vse&q=${x.p.cislo}`)).text();
      assert.ok(seznam.includes(`class="radek-odkaz">${x.p.cislo}</a>`));
      return /📎 \d+/.exec(seznam)?.[0] ?? '';
    };
    assert.equal(await vSeznamu(), '', 'mezi přílohy se nepočítají');
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena', rozhodnuto_at = NOW(), duvod_zruseni = 'chyba' WHERE id = ${x.o}`;
    const { vybrana: nikdo, pletarky: ostatni } = await naKarte(x.p);
    assert.deepEqual([nikdo, ostatni[x.o].fotky.map((f) => [f.id, f.druh])], [null, [[kus.id, 'kus'], [stitek.id, 'stitek']]]);
    const prilohy = async () => { const html = await detailHtml(x.p); return html.slice(html.indexOf('>Přílohy</h2>'), html.indexOf('>Zákazník</h2>')); };
    assert.ok(!(await prilohy()).includes('fotka.jpg'));
    const uNi = await kartaHtml(x.p);
    assert.ok(uNi.includes('Fotky hotového kusu (2)</summary>') && uNi.includes(`<a href="/doklady/priloha/${stitek.public_id}"`) && uNi.includes(`<img src="${x.p.url}/prilohy/${stitek.id}/nahled"`), 'sbalené u jejího jména');

    // Se zrušenou registrací oslovení zmizí a fotky zůstanou bez něj (ON DELETE SET NULL).
    await sql`DELETE FROM poptavky_pletarky WHERE id = ${x.o}`;
    const html = await prilohy();
    assert.ok(html.includes('2 soubory') && !html.includes('Bez příloh.'));
    const [obecne, poNi] = html.split('Hotový kus (pletařka zrušila registraci)');
    assert.ok(!obecne.includes('fotka.jpg'), 'mezi obecnými přílohami ne');
    const popisy = [...poNi.matchAll(/pop-priloha-druh">([^<]*)</g)].map((m) => m[1]);
    assert.deepEqual([popisy, poNi.includes(`href="/doklady/priloha/${kus.public_id}"`), poNi.includes(`<img src="${x.p.url}/prilohy/${stitek.id}/nahled"`)], [['Hotový kus', 'Přišitý štítek'], true, true]);
    assert.ok(!formulare(html).some((f) => f.akce.includes('/smazat')), 'smazat nejde');
    assert.equal(await vSeznamu(), '📎 2');
    assert.equal((await u.vse.post(`${x.p.url}/prilohy/${kus.id}/smazat`)).status, 404);
    assert.equal(fotky.naDisku(kus), true);
  });

  test('smazání poptávky vezme i fotky kusu a otázka řekne kolik: u vybrané, po výměně i po zrušené registraci', async () => {
    // Domluvené mimo One SEIL: bez nabídky a objednávky jde zrušená poptávka smazat.
    const x = await pripad({ ...VYBRANA, poptavka: { stav: 'zrusena' } });
    const nahrane = [await fotky.pridej(x.o), await fotky.pridej(x.o, 'stitek')];
    const otazka = async () => /data-potvrdit="(Smazat poptávku [^"]+)"/.exec(await detailHtml(x.p))?.[1];
    const iSFotkami = `Smazat poptávku ${x.p.cislo} i s přílohami (2)? Akce nejde vrátit.`;
    assert.equal(await otazka(), iSFotkami, 'vybraná');
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${x.o}`;
    assert.equal(await otazka(), iSFotkami, 'vyměněná');
    await sql`DELETE FROM poptavky_pletarky WHERE id = ${x.o}`;
    assert.equal(await otazka(), iSFotkami, 'zrušená registrace');
    assert.equal((await u.vse.post(`${x.p.url}/smazat`)).status, 302);
    for (const f of nahrane) assert.deepEqual([fotky.naDisku(f), await fotky.vDatabazi(f)], [false, false]);
  });

  test('podací štítek pod poptávkou: jen u zakázky na míru s platným číslem, i pro toho, kdo objednávky nevidí', async () => {
    const stitekPdf = async (x, kdo = u.vse) => { const res = await kdo.get(`${x.p.url}/stitek`); return [res.status, (await res.text()).split(':')[0]]; };
    const NENI = [404, 'Štítek nenalezen'];
    // Server nemá heslo do Zásilkovny: dál než ke stažení štítku se test nedostane.
    const STAHUJE = [502, 'Štítek se nepodařilo stáhnout. Zkuste to za chvíli. Když jste zásilku založili jinde než v našem účtu Zásilkovny, stáhněte ho tam.'];
    const x = await kPodani({ poptavka: { stav: 'poslat_zakaznikovi', vyrizuje: u.bezObjednavek.id }, objednavka: { tracking_number: CISLO_ZASILKY } });
    assert.deepEqual(await stitekPdf(x), STAHUJE);
    assert.deepEqual(await stitekPdf(x, u.bezObjednavek), STAHUJE);
    for (const [popis, data] of [
      ['bez čísla', {}], ['zrušená zásilka', { objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'cancelled' } }],
      ['balík odešel před upletením', { objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'delivered' } }],
      ['balík jde pletařce', { nabidka: { zaplaceno_at: cas(-1), ...PLETARCE }, objednavka: { tracking_number: CISLO_ZASILKY } }],
      ['zásilku založila obsluha', { nabidka: { zaplaceno_at: cas(-1), ...PLETARCE }, zasilka_cislo: CISLO_ZASILKY, poptavka: { stav: 'poslat_zakaznikovi' } }],
      ['nabídka není na míru', { nabidka: { zaplaceno_at: cas(-1), na_miru: false }, objednavka: { tracking_number: CISLO_ZASILKY } }],
      ['e-shop bez výrobních kroků', { s: shop.bezKroku, objednavka: { tracking_number: CISLO_ZASILKY } }],
    ]) assert.deepEqual(await stitekPdf(await kPodani(data)), NENI, popis);
    assert.equal((await u.bezPrava.get(`${x.p.url}/stitek`)).status, 403);
    for (const kdo of ['cizi', 'omezeny']) assert.equal((await u[kdo].get(`${x.p.url}/stitek`)).status, 404, kdo);
  });

  test('dvojklik: dvě odeslání naráz udělají každou akci jednou', async () => {
    const dvakrat = async (p, konec, pole) => {
      const f = formular(await kartaHtml(p), konec);
      const cesta = f.akce.slice(p.url.length + 1);
      return (await Promise.all([0, 1].map(() => posli(p, cesta, { ...f.hodnoty, ...pole })))).map((x) => x.replace('#pletarky', '')).sort();
    };
    const balik1 = await kPodani();
    web.chovani.set(balik1.cislo, { zdrzeni: 300 });
    assert.deepEqual(await dvakrat(balik1.p, '/poslat-zakaznikovi'), ['?balik=podano', '?balik=uz-ma']);
    assert.deepEqual([web.kolik(balik1.cislo), (await zmenyStavu(balik1.p)).length, (await zpravyKod(balik1.o)).map((m) => [m.pokusu, m.odeslana])], [1, 1, [[1, true]]]);
    const hotova1 = await kPodani({ poptavka: { stav: 'odeslana_zakaznikovi' }, doruceno_at: cas(-1) });
    assert.equal((await bezOdmeny(sql, { osloveniId: hotova1.o, duvod: 'Zkouška' })).ok, true);
    assert.deepEqual((await Promise.all([0, 1].map(() => posli(hotova1.p, 'pletarky/hotova', {}, u.odmeny)))).sort(), [chyba('zmenila-se'), ulozeno('hotova')]);
    const a = await pripad(VYBRANA);
    assert.deepEqual(await dvakrat(a.p, `/${a.o}/vratit`, { duvod: 'omyl' }), ['?error=pletarky-vraceni-bez-vyberu', '?saved=pletarky-vraceno']);
    const b = await potvrzena();
    assert.deepEqual(await dvakrat(b.p, `/${b.o}/vymenit`, { duvod: 'chyba' }), ['?error=pletarky-vraceni-bez-vyberu', '?saved=pletarky-vymeneno']);
    assert.deepEqual(await dvakrat(b.p, `/${b.o}/vratit-zakazku`), ['?error=pletarky-vraceni-stav', '?saved=pletarky-navrat']);
    assert.deepEqual([(await udalosti(a.p, 'vraceni')).length, (await udalosti(b.p, 'vymena')).length, (await udalosti(b.p, 'navrat')).length], [1, 1, 1]);
    const c = await pripad({ ...ZAPLACENA, ...VYBRANA, objednavka: { status: 'Stornována' } });
    assert.deepEqual(await dvakrat(c.p, '/pletarky/zrusit'), ['?error=pletarky-zmenila-se', '?saved=pletarky-zruseno']);
    const d = await potvrzena();
    assert.deepEqual(await dvakrat(d.p, `/${d.o}/dohoda#pletarky`, { cena: '1700' }), ['?saved=pletarky-dohoda-email', '?saved=pletarky-dohoda-stejna']);
    assert.equal((await radek(d.o)).zmeny.length, 1);
    const e = await pripad({ odpoved_at: cas(-31), odeslano_at: cas(-33) });
    assert.deepEqual(await dvakrat(e.p, `/${e.o}/plati-dal`), ['?saved=pletarky-plati-dal', '?saved=pletarky-plati-dal-stejna']);
    // Co obsluha zapisuje za pletařku.
    const naraz = async (x, cesta, pole) => (await Promise.all([0, 1].map(() => posli(x.p, `pletarky/${x.o}/${cesta}`, pole)))).map((a) => a.replace('#pletarky', '')).sort();
    const f = await potvrzena();
    assert.deepEqual(await naraz(f, 'prize', { dne: DNES, videno: '' }), ['?saved=pletarky-den', '?saved=pletarky-den-stejny']);
    await fotky.pridej(f.o);
    assert.deepEqual(await naraz(f, 'upleteno', {}), ['?saved=pletarky-upleteno', '?saved=pletarky-upleteno-stejne']);
    assert.deepEqual(await naraz(f, 'doplnit', { text: 'Přidejte prosím fotku zblízka.', videno: (await kusNaKarte(f.p)).doplnit.videno }), ['?saved=pletarky-doplnit', '?saved=pletarky-doplnit-stejne']);
    assert.deepEqual(await Promise.all(['prize-dorazila', 'upleteno', 'doplnit'].map(async (a) => (await udalosti(f.p, a)).length)), [1, 1, 1]);
  });

  test('živnost pro kartu: jen nabídky s IČO, JSON; cizí poptávka 404, e-shop bez výrobních kroků nic', async () => {
    const { p, o } = await pripad({ profil: { ico: ICO } });
    await dalsi(p);
    const zivnost = async (q, kdo = u.vse) => kdo.get(`${q.url}/pletarky/zivnost`);
    const res = await zivnost(p);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    const [vysledek, ...dalsiVysledky] = Object.entries(await res.json());
    assert.deepEqual([vysledek[0], Object.keys(vysledek[1]).sort(), dalsiVysledky], [String(o), ['dph', 'stav', 'text'], []]);
    assert.ok((await kartaHtml(p)).includes(`data-zivnost="${o}"`) && (await kartaHtml(p)).includes(`data-zivnost-adresa="${p.url}/pletarky/zivnost"`));
    const jinde = await pripad({ s: shop.bezKroku, profil: { ico: ICO } });
    assert.deepEqual(await (await zivnost(jinde.p)).json(), {});
    assert.equal((await u.vse.get(`${CESTA}/${'0'.repeat(32)}/pletarky/zivnost`)).status, 404);
  });

  test('práva a rozsah: bez práva 403, mimo rozsah 404, cizí oslovení 404; nic se nezapíše', async () => {
    // Omezenému je poptávka i přidělená, e-shop ale v rozsahu nemá.
    const { p, o } = await pripad({ ...ZAPLACENA, ...VYBRANA, poptavka: { stav: 'objednana', vyrizuje: u.omezeny.id } });
    const jina = await pripad({ ...ZAPLACENA, ...VYBRANA });
    const NA_OSLOVENI = [
      ['vratit', { duvod: 'omyl' }], ['vymenit', { duvod: 'chyba' }], ['vratit-zakazku', {}], ['prize-zpet', {}], ['plati-dal', {}],
      ['dohoda', { cena: '1700', termin: den(45) }], ['potvrzeni', { prize: 'Merino', prize_do: den(9) }], ['poslat-cislo', {}],
      ['prize', { dne: DNES }], ['upleteno', {}], [`fotky/${'0'.repeat(32)}/smazat`, {}], ['doplnit', { text: 'Chybí fotka.' }],
      ['predano', { dne: DNES }], ['prevzato', { dne: DNES }],
    ];
    const vse = [
      ...NA_OSLOVENI.map(([x, telo]) => [`${o}/${x}`, telo]), ['zrusit', {}], ['prize-odeslana', {}], ['hotova', {}],
      ['poslat-zakaznikovi', { videno: `${o}|` }], ['cislo-zasilky', { cislo: CISLO_ZASILKY }], ['vydejni-misto', { misto_id: '1', misto_nazev: 'Praha' }],
    ];
    const pred = [await radek(o), await zaznam(p)];
    for (const [cesta, telo] of vse) {
      assert.equal((await u.bezPrava.post(`${p.url}/pletarky/${cesta}`, telo)).status, 403, cesta);
      for (const kdo of ['cizi', 'omezeny']) assert.equal((await u[kdo].post(`${p.url}/pletarky/${cesta}`, telo)).status, 404, `${kdo} ${cesta}`);
    }
    assert.equal((await u.bezPrava.get(`${p.url}/pletarky/zivnost`)).status, 403);
    for (const kdo of ['cizi', 'omezeny']) assert.equal((await u[kdo].get(`${p.url}/pletarky/zivnost`)).status, 404, kdo);
    for (const [x, telo] of NA_OSLOVENI) {
      for (const oid of [jina.o, 999_999_999]) assert.equal((await u.vse.post(`${p.url}/pletarky/${oid}/${x}`, telo)).status, 404, `${x} ${oid}`);
      for (const oid of ['0', 'x', '1.5']) {
        const res = await u.vse.post(`${p.url}/pletarky/${oid}/${x}`, telo);
        assert.deepEqual([res.status, await res.text()], [404, 'Oslovení nenalezeno'], `${x} ${oid}`);
      }
    }
    assert.deepEqual([await radek(o), await zaznam(p)], pred);
    assert.equal(await stav(jina.o), 'vybrana');
    // Kdo e-shop v rozsahu má, akci udělá.
    const jeho = await pripad({ s: shop.c, ...VYBRANA, poptavka: { vyrizuje: u.omezeny.id } });
    assert.equal(await odesli(jeho.p, `/${jeho.o}/vratit`, { duvod: 'omyl' }, u.omezeny), ulozeno('vraceno'));
  });

  test('e-shop, který výrobní kroky vypnul: tlačítka ze staré karty nic neudělají a napsaný text se neztratí', async () => {
    const { p, o } = await pripad({ s: shop.bezKroku, ...ZAPLACENA, ...VYBRANA });
    for (const [cesta, telo] of [[`${o}/vratit`, { duvod: 'omyl' }], [`${o}/vymenit`, { duvod: 'chyba' }], [`${o}/vratit-zakazku`, {}], [`${o}/prize-zpet`, {}], [`${o}/plati-dal`, {}], ['zrusit', {}], ['prize-odeslana', {}],
      ['hotova', {}], ['poslat-zakaznikovi', { videno: `${o}|` }], ['vydejni-misto', { misto_id: '1', misto_nazev: 'Praha' }], [`${o}/poslat-cislo`, {}],
      [`${o}/prize`, { dne: DNES }], [`${o}/upleteno`, {}], [`${o}/fotky/${'0'.repeat(32)}/smazat`, {}], [`${o}/predano`, { dne: DNES }], [`${o}/prevzato`, { dne: DNES }]]) {
      assert.equal(await posli(p, `pletarky/${cesta}`, telo), '?error=pletarky-bez-pletarek', cesta);
    }
    for (const [cesta, telo, napsano] of [
      [`${o}/dohoda`, { cena: '1700', termin: den(45) }, `cena za práci 1700, termín ${den(45)}`], [`${o}/potvrzeni`, { prize: 'Merino × 6', prize_do: den(9) }, 'Merino × 6'],
      ['cislo-zasilky', { cislo: CISLO_ZASILKY }, CISLO_ZASILKY], [`${o}/doplnit`, { text: 'Chybí fotka štítku.' }, 'Chybí fotka štítku.'],
    ]) {
      const res = await u.vse.post(`${p.url}/pletarky/${cesta}`, telo);
      const html = await res.text();
      assert.deepEqual([res.status, jenKeCteni(html), html.includes('E-shop poptávky nemá výrobní kroky, pletařky se mu neobesílají.')], [422, [napsano], true], cesta);
    }
    assert.deepEqual([await stav(o), (await zaznam(p)).stav], ['vybrana', 'objednana']);
  });

  test('bez práva na Pletařky a Nastavení: karta neodkazuje, kam obsluha nesmí, a řekne, kdo to udělá', async () => {
    const { p, pl } = await pripad({ ...ZAPLACENA, ...VYBRANA, profil: { souhlas: null } });
    const smi = await kartaHtml(p);
    const verejnaPletarka = await verejna(sql, `/crm/pletarky/${pl.id}`);
    assert.ok(smi.includes(`href="${verejnaPletarka}#podminky"`));
    const nesmi = await kartaHtml(p, '', u.bezPletarek);
    assert.ok(!nesmi.includes('/crm/pletarky/') && nesmi.includes('Souhlas zapíše ten, kdo má přístup k Pletařkám v CRM.'));
    const bezOdkazu = await pripad({ s: shop.bezPodminek, ...ZAPLACENA, ...VYBRANA });
    assert.ok((await kartaHtml(bezOdkazu.p)).includes('>Otevřít nastavení</a>'));
    const nesmiNastaveni = await kartaHtml(bezOdkazu.p, '', u.bezPletarek);
    assert.ok(!nesmiNastaveni.includes('/nastaveni/') && nesmiNastaveni.includes('Odkaz doplní ten, kdo má přístup do Nastavení → Eshopy.'));
  });

  test('chybí souhlas: z karty zakázky do CRM, tam se zapíše e-mail pletařky a závazné potvrzení hned odejde', async () => {
    // Nabídku poslala bez znění podmínek, ve smlouvě je to, které odsouhlasí teď.
    const { p, pl, o } = await pripad({ ...ZAPLACENA, ...VYBRANA, podminky_verze: null, profil: { souhlas: null } });
    const crm = await verejna(sql, `/crm/pletarky/${pl.id}`);
    assert.ok(ramecek(await kartaHtml(p)).includes(`<a class="btn btn-primary btn-sm" href="${crm}#podminky">Zapsat souhlas z e-mailu</a>`));
    const detailPletarky = async (dotaz = '') => (await u.vse.get(`${crm}${dotaz}`)).text();
    const f = formular(await detailPletarky(), '/podminky');
    assert.ok(potvrzeni(f).includes('Hned potom jí odejde i závazné potvrzení zakázky, která na souhlas čeká, a vznikne smlouva.'));
    const res = await u.vse.post(f.akce, { ...f.hodnoty, verze_den: den(-20), kdy: den(-1), podminky: '1', vlastnictvi: '1', prohlaseni: '1' });
    assert.equal(res.headers.get('location'), `${crm}?saved=podminky`);
    const smlouva = await radek(o);
    assert.ok(smlouva.potvrzeno_at, 'odešlo dřív, než se stránka vrátila');
    assert.deepEqual([smlouva.potvrzeni.verze, smlouva.potvrzeni.kdo], [den(-20), null]);
    assert.ok(!potvrzeni(formular(await detailPletarky(), '/podminky')).includes('závazné potvrzení'));
  });

  test('výběr z karty: věty potvrzení a výběr zaplacené zakázky; e-shop bez pletařek beze změny', async () => {
    const { p, o } = await pripad(ZAPLACENA);
    const f = formular(await kartaHtml(p), `/${o}/vybrat`);
    assert.ok(potvrzeni(f).endsWith(`Výběr už nepůjde vrátit, jen pletařku vyměnit. Hned jí odejde závazné potvrzení za 1 500 Kč s termínem ${ceskeDatum(den(40))} a vznikne smlouva.`), potvrzeni(f));
    assert.equal(await odesli(p, `/${o}/vybrat`), ulozeno('vyber'));
    for (let i = 0; i < 100 && !(await radek(o)).potvrzeno_at; i++) await new Promise((res) => setTimeout(res, 50));
    assert.ok((await radek(o)).potvrzeno_at);
    const k = await kartaHtml(p);
    assert.ok(jenText(k).includes('Rezervace (hotovo) Závazně potvrzeno (hotovo) Příze') && jenText(k).includes('závazně potvrzeno'));
    assert.ok(formular(k, `/${o}/potvrzeni`).html.includes('Poslat závazné potvrzení znovu'));

    const sLimitem = await pripad({ s: await zk.eshop({ vyrobni_kroky: true, zakazek_bez_ico: 3 }) });
    assert.ok(jenText(await kartaHtml(sLimitem.p)).includes('Bez IČO, byla by to 1. zakázka za 12 měsíců (nejvýš 3).'), 'kolik nejvýš, je v nastavení e-shopu');

    const jinde = await pripad({ s: shop.bezKroku, ...ZAPLACENA });
    const html = await detailHtml(jinde.p);
    assert.ok(!html.includes('id="pletarky"') && !html.includes('Co teď') && !html.includes('zivnost.js') && !html.includes('pop-kroky'));
  });

  test('výběr ze staré karty, která smlouvu neslibovala: nic se nevybere, nová karta ji ohlásí a výběr projde', async () => {
    const { p, o, n } = await pripad(NEZAPLACENA);
    const cil = `/${o}/vybrat`;
    const stara = formular(await kartaHtml(p), cil);
    assert.deepEqual([stara.hodnoty.hned, potvrzeni(stara).includes('vznikne smlouva')], ['', false]);
    await sql`UPDATE nabidky SET zaplaceno_at = NOW() WHERE id = ${n}`;
    assert.equal(await posli(p, `pletarky/${o}/vybrat`, stara.hodnoty), chyba('zmenila-se'));
    assert.deepEqual([await stav(o), (await radek(o)).potvrzeno_at], ['nabidla', null]);
    const nova = formular(await kartaHtml(p), cil);
    assert.deepEqual([nova.hodnoty.hned, potvrzeni(nova).includes('vznikne smlouva')], ['1', true]);
    assert.equal(await odesli(p, cil), ulozeno('vyber'));

    // Stránka otevřená před nasazením pole nemá, nic se neporovnává.
    const drive = await pripad(ZAPLACENA);
    const { hned, ...hodnoty } = formular(await kartaHtml(drive.p), `/${drive.o}/vybrat`).hodnoty;
    assert.equal(hned, '1');
    assert.equal(await posli(drive.p, `pletarky/${drive.o}/vybrat`, hodnoty), ulozeno('vyber'));
  });

  test('štítek z karty zakázky: na kartě pletařky je formulář otevřený a zakázka v něm vybraná; bez čísla a s cizím ne', async () => {
    const { p, pl } = await potvrzena();
    const crm = await verejna(sql, `/crm/pletarky/${pl.id}`);
    const odkaz = `${crm}?stitek=${p.cislo}#novy-stitek`;
    assert.ok(ramecek(await kartaHtml(p)).includes(`href="${odkaz}">Vytvořit štítek Zásilkovny</a>`));
    const stitekNaKarte = async (adresa) => {
      const html = await (await u.vse.get(adresa)).text();
      return [/<details[^>]* id="novy-stitek" open>/.test(html), formular(html, '/stitky').hodnoty.poptavka_id];
    };
    assert.deepEqual(await stitekNaKarte(odkaz.replace(/#.*$/, '')), [true, p.id]);
    const cizi = await potvrzena();
    for (const dotaz of ['', '?stitek=', `?stitek=${cizi.p.cislo}`]) assert.deepEqual(await stitekNaKarte(`${crm}${dotaz}`), [false, ''], dotaz);
  });

  test('odpověď za pletařku: kdy odpověděla a dokdy nabídka platí; prázdné nechá 30 dnů, chybný den se vrátí', async () => {
    const { p, o } = await pripad({ stav: 'odeslano', cena_prace: null, termin: null, odpoved_at: null, podminky_verze: null });
    const cil = `/${o}/odpoved`;
    const zapis = (pole) => ({ zajem: 'ano', cena: '1500', termin: den(40), ...pole });
    for (const [pole, chybna] of [[{ odpoved_dne: den(1) }, ['odpoved_dne']], [{ odpoved_dne: den(-8) }, ['odpoved_dne']], [{ plati_do: 'zítra' }, ['plati_do']]]) {
      const f = formular(await neprosel(p, `pletarky/${o}/odpoved`, { ...formular(await kartaHtml(p), cil).hodnoty, ...zapis(pole) }), cil);
      assert.deepEqual([...f.html.matchAll(/name="(\w+)"[^>]*aria-invalid="true"/g)].map((m) => m[1]), chybna, JSON.stringify(pole));
      assert.equal(f.hodnoty[chybna[0]], pole[chybna[0]]);
    }
    assert.equal(await odesli(p, cil, zapis({ odpoved_dne: den(-3), plati_do: den(12) })), ulozeno('odpoved'));
    let r = await radek(o);
    assert.deepEqual([prazskeDatum(r.odpoved_at), jenDatum(r.plati_do)], [den(-3), den(12)]);
    assert.ok(jenText(await kartaHtml(p)).includes(`Nabídka platí do ${ceskeDatum(den(12))}`));
    // Uložení beze změny z karty platnost ani den odpovědi neposune.
    assert.equal(await odesli(p, cil), ulozeno('odpoved-stejna'));
    r = await radek(o);
    assert.deepEqual([prazskeDatum(r.odpoved_at), jenDatum(r.plati_do)], [den(-3), den(12)]);
  });

  test('seznam: značka u zakázky, kde je na tahu obsluha, jen v rozsahu uživatele', async () => {
    const { p } = await pripad({ ...ZAPLACENA, ...VYBRANA, profil: { souhlas: null }, poptavka: { stav: 'objednana', vyrizuje: u.omezeny.id } });
    const ceka = await pripad({ ...NEZAPLACENA, ...VYBRANA });
    const html = await (await u.vse.get(`${CESTA}?tab=rozpracovane&eshop=${shop.b.slug}`)).text();
    const radekSeznamu = (q) => { const i = html.indexOf(`data-href="${q.url}"`); assert.ok(i > 0, `${q.cislo} v seznamu`); return html.slice(i, html.indexOf('</tr>', i)); };
    assert.match(radekSeznamu(p), /<span class="badge badge-varovani" title="Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami\.">Chybí souhlas pletařky<\/span>/);
    assert.ok(!radekSeznamu(ceka.p).includes('badge-varovani'));
    const jeho = await (await u.omezeny.get(`${CESTA}?tab=rozpracovane`)).text();
    assert.ok(!jeho.includes(p.url) && !jeho.includes('Chybí souhlas pletařky'));
  });
});
