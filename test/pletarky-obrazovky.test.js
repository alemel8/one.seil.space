// Zakázka vybrané pletařky na obrazovkách One SEILu: karta Pletařky na detailu
// poptávky (views/pages/accounting/poptavka.ejs a includes/pletarky-zakazka.ejs),
// její data (src/pletarky-karta.js), routy tlačítek (src/routes/poptavky.js),
// značka v seznamu poptávek a živnost podle ARES (public/js/zivnost.js).
// Jádro hlídají test/pletarky-postup, -vraceni a -smlouva, dotazy na kartě
// test/pletarky-karta.test.js.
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
// výpadek jde vyzkoušet taky. Na ARES se nechodí. Plánovač testovacího serveru
// drží zarážka jako v test/pletarky-postup.test.js. Jen smyšlené údaje na
// doméně na-miru-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4175 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-obrazovky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { PRACE, zakazkyKTestu } from './pomocnici/na-miru.js';
import {
  DILNA, SEIL, alert, dekoduj, detail, formular, formulare, jenKeCteni, karta, kdy, odpovezeny, osl, vKarte,
} from './pomocnici/karta-pletarek.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { vykresliStranku } from './pomocnici/render.js';
import { drzet } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { JAZYKY } from '../src/routes/poptavky.js';
import { podminkyVCrm, zakazkaNaKarte, znackyPoptavek } from '../src/pletarky-karta.js';
import { DUVODY_VRACENI, DUVODY_VYMENY, moznostiVyberu } from '../src/pletarky-vraceni.js';
import { MAX_PRIZE, nactiZakazky, zpracujZakazky } from '../src/pletarky-postup.js';
import { prodlouzitNabidku, ulozSouhlas, zapsatDohodu } from '../src/pletarky-smlouva.js';
import { osloveniPoptavky } from '../src/pletarky-rozeslani.js';
import { vybratPletarku } from '../src/pletarky-zakazky.js';
import { KANALY, STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK } from '../src/poptavky.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { strankovani } from '../src/strankovani.js';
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
/** Zakázka vybrané ze zakazkaNaKarte(): vybraná u poptávky, na které ještě nic nestojí. */
const prace = (prepis = {}) => ({
  id: 11, cena: 1500, termin: '2027-01-20', potvrzeno: null, udaje: [], zivnost: false, vety: [],
  kroky: KROKY.map((nazev, i) => ({ nazev, stav: ['hotovo', 'ted'][i] ?? 'ceka' })), tlacitko: null, nejdriv: null,
  vyber: { akce: 'vratit', prekazka: null, duvody: DUVODY_VRACENI, varovani: [], varovaniDuvodu: {} },
  dohoda: { poPotvrzeni: false, hned: false }, platiDal: null, potvrzeni: null, bezPotvrzeni: '', ...prepis,
});
/** Krok z dalsiKrok(). */
const krok = (prepis = {}) => ({
  kod: 'nabidka', text: 'Pošlete zákazníkovi nabídku.', naliehave: false, tlacitko: null, poznamka: '', zprava: null, pripominka: null, ...prepis,
});
const PODKLADY = Object.freeze({ prize: 'Merino šedá 100 g × 6', prizeKontrola: false, prizeOd: '2026-12-28', prizeDo: '2027-01-07', terminTesny: false, dobirka: false });

/** Karta s vybranou pletařkou 11. `z` a `k` přepíšou její zakázku a krok, zbytek proměnné stránky. */
const vybrana = ({ z = {}, k = {}, o = {}, pletarky = {}, osloveni = [], ...prepis } = {}) => karta({
  osloveni: [osl(11, 'vybrana', { cena_prace: 900, termin: new Date('2027-01-05T00:00:00Z'), rozhodnuto_at: kdy(5), ...o }), ...osloveni], otazky: [], veHre: [],
  zakazka: { krok: k && krok(k), vybrana: z && prace(z), pletarky }, smiNastaveniEshopu: true, MAX_PRIZE, ...prepis,
});
/** Rámeček Co teď, a co je pod ním sbalené v Dalších možnostech. */
const ramecek = (html) => /<div class="pop-co-ted[^"]*">([\s\S]*?)(?=<details class="pop-odpoved" *(?:open)?>\s*<summary class="btn btn-outline btn-sm">Další možnosti|<\/section>)/.exec(html)?.[1] ?? '';
const moznosti = (html) => /<summary class="btn btn-outline btn-sm">Další možnosti…<\/summary>([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
const akce = (html) => formulare(html).map((f) => f.akce.replace(`${URL_P}/pletarky/`, '').replace(/#pletarky$/, ''));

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
    const nic = vKarte(await vybrana({ z: { dohoda: null, vyber: { akce: null, prekazka: 'odeslana', duvody: {}, varovani: [], varovaniDuvodu: {} } } }));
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

    // Krok, který zatím nemá na kartě své tlačítko, ukáže jen větu.
    const vety = vKarte(await vybrana({ k: { kod: 'balik', text: 'Balík nejde podat.' }, z: { tlacitko: 'podat-balik' } }));
    assert.ok(ramecek(vety).includes('Balík nejde podat.') && !ramecek(vety).includes('<button'));
  });

  test('vrátit výběr, nebo vyměnit pletařku, nikdy obojí; důvod vybírá obsluha', async () => {
    const vratit = vKarte(await vybrana());
    assert.ok(formular(vratit, '/11/vratit') && !formular(vratit, '/11/vymenit'));
    const vymena = { akce: 'vymenit', prekazka: null, duvody: DUVODY_VYMENY, varovani: ['Příze už k ní odešla.', 'Balík s <přízí>.'], varovaniDuvodu: { neozyva: 'Podle podmínek můžete odstoupit až od 4. 2. 2027.' } };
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
      z: { udaje: [{ text: 'Nabídka vypršela 20. 12. 2026', varovani: true }, { text: 'Podmínky odsouhlasila 1. 12. 2026', varovani: false }], zivnost: true, vety: ['Balík z objednávky už je podaný.'] },
      o: { potvrzeno_at: kdy(6) }, vetyPletarek: { 11: ['Práce <je> pod cenou.'], 12: ['Cizí věta.'] },
    }));
    assert.ok(k.includes('data-veta-pletarky>Práce &lt;je&gt; pod cenou.</div>') && !k.includes('Cizí věta.'), 'věty k ceně z nabídky');
    assert.ok(k.includes('<li class="pop-pletarky-chyba">Nabídka vypršela 20. 12. 2026</li>') && k.includes('<li class="">Podmínky odsouhlasila 1. 12. 2026</li>'));
    assert.ok(k.includes('<li data-zivnost="11" aria-live="polite" hidden></li>') && k.includes(`data-zivnost-adresa="${URL_P}/pletarky/zivnost"`));
    assert.ok(k.includes('data-veta-pletarky>Balík z objednávky už je podaný.</div>') && jenText(k).includes('závazně potvrzeno 6. 12. 2026'));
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
    for (const html of [await vybrana(), await vybrana({ z: { potvrzeno: kdy(6) }, k: null }), await karta(), bezKarty]) assert.ok(!uStavu(html).includes('Když zvolíte Zrušená'));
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
    const z = { id: 11, cena: 1800, termin: '2027-02-10', potvrzeno: kdy(6), udaje: [], zivnost: false, vety: [] };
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
        tlacitko: 'poslat-potvrzeni', platiDal: { do: '2027-01-27', hned: true }, potvrzeni: { ...PODKLADY, prize: `</textarea>${ZLO}` }, udaje: [{ text: ZLO, varovani: true }], vety: [ZLO],
        vyber: { akce: 'vymenit', prekazka: null, duvody: DUVODY_VYMENY, varovani: [ZLO], varovaniDuvodu: { neozyva: ZLO } },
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
/** Balík objednávky jde rovnou pletařce, je v něm příze. */
const PLETARCE = Object.freeze({ doruceni: 'prijemce', prijemce_jmeno: 'Drahomíra', prijemce_prijmeni: 'Smyšlená', prijemce_telefon: '+420608000111' });

describe('zakázka na kartě: databáze a server', { skip: PRESKOCIT }, () => {
  const shop = {};
  const u = {};
  const uklid = { users: [], sids: [], osloveni: [] };
  let sql;
  let zk;
  let zarazka;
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

  /** Uživatel: vse = správce se všemi systémy, zakazat = klíče bez přístupu, podprojekty = omezený na vybrané e-shopy. */
  async function uzivatel(klic, { vse = false, zakazat = [], podprojekty = null } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`obr-${klic}-${zk.r}@na-miru-test.cz`}, 'x', 'Olga', ${klic}, ${vse}, TRUE, ${podprojekty !== null}) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    if (vse) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    if (podprojekty) await dejPodprojekty(sql, x.id, podprojekty);
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    u[klic] = { ...x, ...pozadavky(cookie) };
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
    const nastaveni = { vyrobni_kroky: true, pletarky_odkaz: ODKAZ, podminky_odkaz: PODMINKY };
    shop.b = await zk.eshop(nastaveni);
    shop.c = await zk.eshop(nastaveni);
    shop.bezKroku = await zk.eshop({ ...nastaveni, vyrobni_kroky: false });
    shop.bezPodminek = await zk.eshop({ ...nastaveni, podminky_odkaz: '' });
    shop.neuplna = await zk.eshop(nastaveni, { email_from_name: '', email_from_address: '', email_reply_to: '' });
    const { podprojekt } = await projektSEshopy(sql, { firmaId: `obr-${zk.r}`, nazev: `Projekt ${zk.r}`, eshopy: [shop.c.id] });
    await uzivatel('vse', { vse: true });
    await uzivatel('bezPrava', { zakazat: ['ucetnictvi.poptavky'] });
    await uzivatel('bezPletarek', { vse: true, zakazat: ['crm.pletarky', 'nastaveni.eshopy'] });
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
    await zk.uklid();
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM projects WHERE company_id = ${`obr-${zk.r}`}`;
    await sql`DELETE FROM crm_companies WHERE id = ${`obr-${zk.r}`}`;
    await sql.end();
    await closeAll();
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
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
    const hotova = await naKarte(p);
    assert.deepEqual([hotova.krok, hotova.vybrana.cena, hotova.vybrana.termin, hotova.vybrana.udaje], [null, 1800, den(50), []]);
    assert.ok(!('vyber' in hotova.vybrana) && !('kroky' in hotova.vybrana), 'uzavřená: jen co platilo');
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

  test('výběr do objednávky, jejíž balík už je podaný: karta řekne, že kus půjde zvlášť', async () => {
    const VETA = 'Balík z objednávky už je podaný, zásilku s hotovým kusem založte ručně.';
    const vety = async (data) => (await naKarte((await pripad({ ...VYBRANA, ...ZAPLACENA, ...data })).p)).vybrana.vety;
    const podany = { nabidka: { zaplaceno_at: cas(-1), na_miru: false }, objednavka: { tracking_number: CISLO_ZASILKY } };
    assert.deepEqual(await vety(podany), [VETA]);
    assert.deepEqual(await vety({ ...podany, potvrdit_samo: false }), [VETA]);
    assert.deepEqual(await vety({}), []);
    assert.deepEqual(await vety({ objednavka: { tracking_number: CISLO_ZASILKY } }), [], 'balík zakázky na míru kus nese');
    assert.deepEqual(await vety({ nabidka: { zaplaceno_at: cas(-1), na_miru: false, ...PLETARCE }, objednavka: { tracking_number: CISLO_ZASILKY } }), [], 'v balíku je příze');
    assert.deepEqual(await vety({ nabidka: podany.nabidka }), [], 'balík ještě podaný není');
    assert.deepEqual(await vety({ ...podany, zasilka_cislo: 'Z9999999999' }), [], 'zásilka s kusem už je');
    assert.deepEqual(await vety({ ...podany, doruceno_at: cas(-1) }), [], 'kus už zákazník má');
    assert.deepEqual(await vety({ ...podany, poptavka: { stav: 'odeslana_zakaznikovi' } }), [], 'kus už jede');
    const kBaliku = await naKarte((await pripad({ ...VYBRANA, ...ZAPLACENA, ...podany, poptavka: { stav: 'poslat_zakaznikovi' } })).p);
    assert.deepEqual([kBaliku.krok.text, kBaliku.vybrana.vety], [VETA, []], 'podruhé to neopakuje');
    const primo = await pripad({ ...VYBRANA, poptavka: { stav: 'objednana' }, objednavka: { tracking_number: CISLO_ZASILKY } });
    await sql`UPDATE poptavky SET shop_order_id = ${primo.order} WHERE id = ${primo.p.id}`;
    assert.deepEqual((await naKarte(primo.p)).vybrana.vety, [], 'objednávka připojená bez nabídky: co v balíku je, se neví');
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
    assert.deepEqual([bez.krok.kod, bez.vybrana, bez.pletarky], ['bez-pletarky', null, { [o]: { vratit: true, potvrzeno: true, dohoda, cekaNaPrizi: true } }]);
    const zmena = { cena: 1800, termin: den(50) };
    await sql`UPDATE poptavky_pletarky SET zmeny = ${sql.json([{ kdy: cas(-2).toISOString(), kdo: null, ...zmena }])} WHERE id = ${o}`;
    const nova = await dalsi(p, VYBRANA);
    const s = await naKarte(p);
    assert.deepEqual([s.vybrana.id, s.pletarky], [nova.o, { [o]: { vratit: false, potvrzeno: true, dohoda: { ...zmena, posunuty: false }, cekaNaPrizi: true } }],
      'zakázku má jiná, od původní se pořád čeká příze a platí, na čem jsme se domluvili naposled');
    await sql`UPDATE poptavky_pletarky SET prize_zpet_at = NOW() WHERE id = ${o}`;
    assert.equal((await naKarte(p)).pletarky[o].cekaNaPrizi, false);
    const nepotvrzena = await pripad({ ...ZAPLACENA, stav: 'zrusena', rozhodnuto_at: cas(-1), duvod_zruseni: 'neozyva' });
    assert.deepEqual((await naKarte(nepotvrzena.p)).pletarky, { [nepotvrzena.o]: { vratit: true, potvrzeno: false, dohoda, cekaNaPrizi: false } });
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

  test('značky do seznamu: jen kde je na tahu obsluha, celá stránka stejným počtem dotazů', async () => {
    const chybiSouhlas = await pripad({ ...ZAPLACENA, ...VYBRANA, profil: { souhlas: null } });
    const ceka = await pripad({ ...NEZAPLACENA, ...VYBRANA });
    const bezPletarky = await pripad({ ...ZAPLACENA });
    const hotova = await potvrzena({ poptavka: { stav: 'hotova' } });
    const jinde = await pripad({ ...ZAPLACENA, ...VYBRANA, s: shop.bezKroku });
    const prize = await potvrzena();
    const vse = [chybiSouhlas, ceka, bezPletarky, hotova, jinde, prize].map((x) => x.p.id);
    assert.deepEqual(await znackyPoptavek(sql, vse), {
      [chybiSouhlas.p.id]: { znacka: 'Chybí souhlas pletařky', veta: 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.' },
      [bezPletarky.p.id]: { znacka: 'Vybrat pletařku', veta: 'Zakázka je zaplacená a nemá pletařku. Vyberte ji, a když není z koho, poptávku rozešlete.' },
      [prize.p.id]: { znacka: 'Poslat přízi', veta: `Pošlete přízi, ať dorazí do ${ceskeDatum(den(6))}. Přibalte štítek na výrobek.` },
    });
    let dotazu = 0;
    const pocitany = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {}, debug: () => { dotazu++; } });
    const kolik = async (ids) => { dotazu = 0; await znackyPoptavek(pocitany, ids); return dotazu; };
    try {
      await kolik([chybiSouhlas.p.id]);
      const [jedna, sest, zadna] = [await kolik([chybiSouhlas.p.id]), await kolik(vse), await kolik([])];
      assert.ok(jedna > 0 && sest === jedna, `jedna poptávka ${jedna}, šest ${sest}`);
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

  test('dvojklik: dvě odeslání naráz udělají každou akci jednou', async () => {
    const dvakrat = async (p, konec, pole) => {
      const f = formular(await kartaHtml(p), konec);
      const cesta = f.akce.slice(p.url.length + 1);
      return (await Promise.all([0, 1].map(() => posli(p, cesta, { ...f.hodnoty, ...pole })))).map((x) => x.replace('#pletarky', '')).sort();
    };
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
      ['dohoda', { cena: '1700', termin: den(45) }], ['potvrzeni', { prize: 'Merino', prize_do: den(9) }],
    ];
    const vse = [...NA_OSLOVENI.map(([x, telo]) => [`${o}/${x}`, telo]), ['zrusit', {}], ['prize-odeslana', {}]];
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
    for (const [cesta, telo] of [[`${o}/vratit`, { duvod: 'omyl' }], [`${o}/vymenit`, { duvod: 'chyba' }], [`${o}/vratit-zakazku`, {}], [`${o}/prize-zpet`, {}], [`${o}/plati-dal`, {}], ['zrusit', {}], ['prize-odeslana', {}]]) {
      assert.equal(await posli(p, `pletarky/${cesta}`, telo), '?error=pletarky-bez-pletarek', cesta);
    }
    for (const [cesta, telo, napsano] of [['dohoda', { cena: '1700', termin: den(45) }, `cena za práci 1700, termín ${den(45)}`], ['potvrzeni', { prize: 'Merino × 6', prize_do: den(9) }, 'Merino × 6']]) {
      const res = await u.vse.post(`${p.url}/pletarky/${o}/${cesta}`, telo);
      const html = await res.text();
      assert.deepEqual([res.status, jenKeCteni(html)], [422, [napsano]], cesta);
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
