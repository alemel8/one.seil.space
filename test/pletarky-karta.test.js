// Dotazy pletařek na obrazovkách One SEILu: karta Pletařky v detailu poptávky
// (views/pages/accounting/poptavka.ejs, src/routes/poptavky.js), upozornění
// v seznamu poptávek a odkaz do účtu pletařky v nastavení e-shopu. K tomu
// ukázky prací u pletařek, ze kterých obsluha vybírá. Jádro dotazů hlídá
// test/pletarky-otazky.test.js, prací test/pletarky-reference.test.js, kartu
// bez dotazů test/poptavky.test.js.
//
//   A) bez databáze: šablony (co obsluha vidí a co jí karta nabídne, otevřený
//      formulář po neúspěchu) a kontrola odkazu z nastavení;
//   B) proti místnímu serveru a databázi: všechny formuláře karty, co se stane
//      s napsaným textem, dvojklik, zastaralá karta, práva a rozsah, seznam
//      a nastavení. Server běží bez Resendu, e-mail se jen „odešle“; adresu na
//      doméně .invalid odmítne email.js, takže výpadek jde vyzkoušet taky.
//
// Jen smyšlené údaje na doméně pletarky-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4173 \
//   SESSION_SECRET=<stejný jako server> node --test test/pletarky-karta.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import sharp from 'sharp';
import { PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { hodnotyFormulare, vykresliStranku } from './pomocnici/render.js';
import {
  DILNA, QID, SEIL, alert, dekoduj, detail, dot, formular, formulare, jenKeCteni, karta, kdy, odpovezeny, osl, vKarte,
} from './pomocnici/karta-pletarek.js';
import { verejna } from './pomocnici/verejne.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { JAZYKY } from '../src/routes/poptavky.js';
import { STAVY_OSLOVENI } from '../src/pletarky-rozeslani.js';
import { pletarkaProEshop, pridejUkazku, registrujUcetEshopu, smazatPletarku, zalozPletarku } from '../src/pletarky.js';
import { pridatFotku, zalozPraci } from '../src/pletarky-reference.js';
import {
  KANALY, MAX_ODKAZ_PLETAREK, STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, normalizujOdkazPletarek, zalozPoptavku,
} from '../src/poptavky.js';
import { strankovani } from '../src/strankovani.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { deleteAttachment } from '../src/attachments.js';
import { closeAll } from '../src/db.js';

const CESTA = '/ucetnictvi/poptavky';
const VYNECHALI = 'Tři tečky (…) jsou místo údaje, který vypadal jako jméno, kontakt nebo cena. Někdy tak zmizí i velikost nebo počet ok, třeba 110/116/122. '
  + 'Porovnejte text s dotazem nahoře, chybějící čísla doplňte a zbylé tři tečky smažte.';
const ZMENENA = 'Pletařka mezitím odpověď změnila. Zkontrolujte ji a potvrďte znovu.';

// ── A) Šablony ─────────────────────────────────────────────────

const odpoved = (n) => `/otazky/${QID(n)}/odpoved#pletarky`;
const zakaznikovi = (n) => `/otazky/${QID(n)}/zakaznikovi#pletarky`;
const ZAPSAT = '/pletarky/otazka#pletarky';

describe('karta Pletařky: dotazy v šabloně', () => {
  test('bez nových proměnných (starší data) karta nabízí, co dřív, a nic o dotazech', async () => {
    const html = await detail({
      osloveni: [osl(11, 'nabidla'), osl(12, 'odeslano')], rozeslani: { rozeslat: false, predloha_pletarkam: false, rozeslano_at: kdy(2) },
      kandidatu: 0, znackaPletarek: null, predlohaPletarek: { pocet: 0, rucne: 0 }, STAVY_OSLOVENI, smiPletarky: true,
    });
    const k = vKarte(html);
    for (const nove of ['Zapsat dotaz…', 'Upřesnění pro všechny', 'Zeptat se zákazníka', 'data-neproslo', 'data-napsano']) assert.ok(!k.includes(nove), nove);
    assert.ok(!html.includes('Čeká na odpověď'));
    assert.deepEqual(formulare(k).map((f) => f.akce), ['11/vybrat', '11/odpoved', '12/odpoved'].map((a) => `${CESTA}/pop1/pletarky/${a}`));
    assert.ok(formulare(k).every((f) => !f.otevreny));
    // Odpověď, jak ji karta ukázala, nese Vybrat i Změnit odpověď.
    for (const co of ['vybrat', 'odpoved']) assert.equal(formular(k, `/11/${co}`).hodnoty.videna_odpoved, kdy(3).toISOString(), co);
    assert.equal(formular(k, '/12/odpoved').hodnoty.videna_odpoved, '', 'bez odpovědi prázdné');
  });

  test('pod záhlavím počet čekajících s odkazem na kartu, jen když nějaké čekají', async () => {
    const radek = (html) => dekoduj(/data-ceka-dotaz>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '');
    const s = (n) => karta({ otazky: Array.from({ length: n }, (_, i) => dot(i + 1, 12)) });
    assert.equal(radek(await s(1)), '<a href="#pletarky">Čeká na odpověď: 1 dotaz pletařky</a>');
    assert.equal(radek(await s(2)), '<a href="#pletarky">Čeká na odpověď: 2 dotazy pletařek</a>');
    const pet = await s(5);
    assert.equal(radek(pet), '<a href="#pletarky">Čeká na odpověď: 5 dotazů pletařek</a>');
    assert.ok(pet.indexOf('data-ceka-dotaz') < pet.indexOf('Co poslal zákazník'), 'nad kartami, hned pod záhlavím');
    // Zodpovězené a dotazy mimo hru se nepočítají.
    const bez = await karta({ otazky: [odpovezeny(1, 12), dot(2, 11, { ve_hre: false })], veHre: [] });
    assert.ok(!bez.includes('Čeká na odpověď'));
  });

  test('čekající dotazy nahoře v kartě: kdo, původní text, čas, kdo zapsal a dvě akce s adresou na kartu', async () => {
    const html = await karta({ otazky: [
      dot(1, 12, { text: 'Rukáv <b>dlouhý</b>?\nVolejte 608 111 222.', navrh_ostatnim: 'Rukáv <b>dlouhý</b>?\nVolejte ….', navrh_zakaznikovi: 'Rukáv <b>dlouhý</b>?\nVolejte ….' }),
      dot(2, 11, { z_uctu: false, zapsal_jmeno: 'Olga Obsluhová' }),
      odpovezeny(3, 13),
    ] });
    const k = vKarte(html);
    const seznam = k.slice(k.indexOf('class="pop-dotazy"'), k.indexOf('class="pop-pletarky-stav"'));
    assert.ok(seznam.length > 100, 'seznam čekajících je před stavem rozeslání');
    assert.ok(seznam.includes('Čeká na odpověď: 2 dotazy</h3>'));
    assert.ok(seznam.includes('href="/crm/pletarky/pl12">Pletařka 12</a>') && seznam.includes('Pletařka 11'));
    assert.ok(!seznam.includes('Pletařka 13') && !seznam.includes(QID(3)), 'zodpovězený dotaz nahoře není');
    assert.ok(seznam.includes('Rukáv &lt;b&gt;dlouhý&lt;/b&gt;?\nVolejte 608 111 222.') && !seznam.includes('<b>dlouhý'), 'původní znění, escapované');
    assert.ok(seznam.includes('4. 12. 2026 10:00 · zapsala obsluha (Olga Obsluhová)'), 'pražský čas a kdo zapsal');
    assert.equal((seznam.match(/zapsala obsluha/g) || []).length, 1, 'jen u dotazu, který obsluha zapsala');
    for (const n of [1, 2]) {
      const f = formular(seznam, odpoved(n));
      assert.ok(f && !f.otevreny, `Odpovědět ${n} zavřené`);
      assert.deepEqual([f.hodnoty.odpoved, 'komu' in f.hodnoty], ['', false], 'komu bez předvolby');
      assert.equal((f.html.match(/type="radio" name="komu" value="(?:ji|vsem)" required/g) || []).length, 2, 'volba je povinná');
      assert.ok(formular(seznam, zakaznikovi(n)), `Zeptat se zákazníka ${n}`);
    }
    // Vyčištěné znění a věta jen tam, kde se od původního liší.
    assert.equal(formular(seznam, odpoved(1)).hodnoty.text_ostatnim, 'Rukáv <b>dlouhý</b>?\nVolejte ….');
    assert.ok(formular(seznam, odpoved(1)).html.includes(VYNECHALI) && formular(seznam, zakaznikovi(1)).html.includes(VYNECHALI));
    assert.ok(!formular(seznam, odpoved(2)).html.includes(VYNECHALI) && !formular(seznam, zakaznikovi(2)).html.includes(VYNECHALI));
    const o = formular(seznam, odpoved(1)).html;
    assert.ok(o.includes('Jen jí</label>') && o.includes('Všem, které se ještě rozhodují (2)</label>'), 'počet i s tou, která se ptá a taky se rozhoduje');
    assert.ok(o.includes('Všechny dostanou stejný text, pište ho bez oslovení jménem.'));
    // Oslovení té, která se ptala, by u odpovědi všem prozradilo, kdo to byl.
    assert.ok(o.includes('Platí to i pro odpověď nahoře.') && o.includes('Pozdrav doplní e-mail sám.'));
    assert.ok(o.includes('Jméno ani kontakt zákazníka nepište. Jméno v jiném tvaru (třeba Novákové) kontrola nepozná.'));
    assert.ok(!o.includes('potvrzeno'), 'potvrzení až s varováním');
    const z = formular(seznam, zakaznikovi(1)).html;
    assert.ok(z.includes('Odejde na <strong>jana@pletarky-test.cz</strong>, kopie do schránky obchodu <strong>obchod@pletarky-test.cz</strong>.'));
    // Bez práva na pletařky jen jméno.
    assert.ok(!vKarte(await karta({ smiPletarky: false })).includes('/crm/pletarky/'));
    // Která zakázku odmítla, se mezi rozhodující nepočítá.
    assert.ok(formular(vKarte(await karta({ otazky: [dot(1, 13, { ostatnich: 2 })] })), odpoved(1)).html.includes('rozhodují (2)</label>'));
  });

  test('dotaz předaný zákazníkovi: co a kdy odešlo, znovu poslat nejde, odpovědět ano', async () => {
    const k = vKarte(await karta({ otazky: [dot(1, 12, { zakaznikovi_at: kdy(5), zakaznikovi_text: 'Rukáv <u>dlouhý</u>?', zakaznikovi_jmeno: 'Olga Obsluhová' })] }));
    assert.ok(k.includes('<strong>Čeká na zákazníka</strong>, posláno 5. 12. 2026 10:00 (Olga Obsluhová).'));
    assert.ok(k.includes('Dál pište zákazníkovi e-mailem.'));
    assert.ok(k.includes('Rukáv &lt;u&gt;dlouhý&lt;/u&gt;?'));
    assert.ok(!formular(k, zakaznikovi(1)) && formular(k, odpoved(1)));
    // Bez platné adresy zákazníka a u anglické poptávky.
    const bez = vKarte(await karta({ otazky: [dot(1, 12)], dotazZakaznikovi: { email: '', kopie: '', anglicky: false } }));
    assert.ok(!formular(bez, zakaznikovi(1)) && bez.includes('Zákazník nemá v poptávce platný e-mail'));
    const en = vKarte(await karta({ otazky: [dot(1, 12)], dotazZakaznikovi: { email: 'jana@pletarky-test.cz', kopie: '', anglicky: true } }));
    assert.ok(formular(en, zakaznikovi(1)).html.includes('E-mail odejde anglicky, napište anglicky i dotaz.'));
  });

  test('stejný dotaz od víc pletařek: předvyplní se poslední upřesnění, které přišlo až po něm, a „Jen jí“', async () => {
    const spolecne = [
      { id: QID(90), text: 'Starší', odpoved: 'První odpověď', odpoved_at: kdy(3), odpovedel_jmeno: 'Olga' },
      { id: QID(91), text: 'Rukáv?', odpoved: 'Druhá <b>odpověď</b>', odpoved_at: kdy(5), odpovedel_jmeno: 'Olga' },
      { id: QID(92), text: 'Rukáv?', odpoved: 'Třetí odpověď', odpoved_at: kdy(6), odpovedel_jmeno: 'Olga' },
    ];
    const k = vKarte(await karta({ otazky: [dot(1, 12, { polozena_at: kdy(4) }), dot(2, 11, { polozena_at: kdy(7) })], spolecne }));
    const prvni = formular(k, odpoved(1));
    assert.deepEqual([prvni.hodnoty.odpoved, prvni.hodnoty.komu], ['Třetí odpověď', 'ji']);
    assert.ok(prvni.html.includes('Předvyplnili jsme poslední upřesnění pro všechny, přišlo až po tomhle dotazu.'));
    const druhy = formular(k, odpoved(2));
    assert.deepEqual([druhy.hodnoty.odpoved, 'komu' in druhy.hodnoty], ['', false], 'upřesnění před dotazem na něj neodpovídá');
    assert.ok(!druhy.html.includes('Předvyplnili jsme'));

    // Blok upřesnění: všechny řádky nad seznamem oslovení, se zněním, odpovědí, časem a kdo odpověděl.
    const blok = k.slice(k.indexOf('class="pop-upresneni"'), k.indexOf('class="pop-osloveni"'));
    assert.ok(blok.includes('Upřesnění pro všechny</h3>'));
    for (const t of ['Starší', 'První odpověď', 'Druhá &lt;b&gt;odpověď&lt;/b&gt;', 'Třetí odpověď', 'odpověď 5. 12. 2026 10:00 (Olga)']) assert.ok(blok.includes(t), t);
    assert.ok(!formulare(blok).length, 'upřesnění se neopravuje');
    // Platí s odkazem do účtu i bez něj a řekne, že odmítnutá e-mail nedostala.
    assert.ok(blok.includes('E-mailem je dostaly pletařky, které se tehdy rozhodovaly. Dostanou je i ty, kterým zakázku pošlete později.'));
  });

  test('po výběru jen odpověď vybrané, bez volby komu', async () => {
    const k = vKarte(await karta({
      osloveni: [osl(11, 'vybrana', { cena_prace: 700, pletarka_stav: 'nespolupracuje' }), osl(12, 'nevybrana')], veHre: [11],
      otazky: [dot(1, 11, { lze_vsem: false, ostatnich: 0 }), dot(2, 12, { ve_hre: false })],
    }));
    const f = formular(k, odpoved(1));
    assert.equal(f.hodnoty.komu, 'ji');
    assert.ok(!f.html.includes('type="radio"') && !('text_ostatnim' in f.hodnoty));
    assert.ok(f.html.includes('Odpověď dostane jen vybraná pletařka.'));
    assert.deepEqual(formulare(k).map((x) => x.akce), [odpoved(1), zakaznikovi(1), ZAPSAT].map((a) => `${CESTA}/pop1${a}`), 'jinak karta nic nenabízí');
    assert.equal(formular(k, ZAPSAT).hodnoty.osloveni, '11', 'jediná možná pletařka je vybraná rovnou');
  });

  test('u oslovení zodpovězené dotazy; nezodpovězený mimo hru jen ke čtení', async () => {
    const k = vKarte(await karta({ osloveni: [osl(11, 'nabidla'), osl(12, 'odeslano'), osl(16, 'zrusena', { pletarka_stav: 'nespolupracuje' })], veHre: [11, 12],
      otazky: [
        odpovezeny(1, 12, { i_ostatnim: true, zakaznikovi_at: kdy(4, 15), zakaznikovi_text: 'Rukáv?' }), odpovezeny(2, 12, { z_uctu: false, zapsal_jmeno: 'Eva' }),
        dot(3, 16, { ve_hre: false, text: 'Už bez <i>odpovědi</i>' }),
      ] }));
    const radek = (id) => { const od = k.indexOf(`href="/crm/pletarky/pl${id}"`); return k.slice(od, k.indexOf('class="pop-osloveni-radek"', od) + 1 || undefined); };
    const dvanact = radek(12);
    assert.ok(dvanact.includes('dotaz 4. 12. 2026 10:00 · zákazníkovi posláno 4. 12. 2026 16:00'));
    assert.ok(dvanact.includes('Dlouhý, 62 cm.') && dvanact.includes('odpověď 5. 12. 2026 10:00 (Olga Obsluhová) · posláno i ostatním'));
    assert.equal((dvanact.match(/posláno i ostatním/g) || []).length, 1, 'jen u toho, který šel všem');
    assert.ok(dvanact.includes('zapsala obsluha (Eva)'));
    assert.ok(dvanact.includes('Oprava: zapište nový dotaz s opravou a odpovězte všem.'));
    const sestnact = radek(16);
    assert.ok(sestnact.includes('Už bez &lt;i&gt;odpovědi&lt;/i&gt;') && sestnact.includes('Bez odpovědi, na tenhle dotaz už se neodpovídá.'));
    assert.ok(!sestnact.includes('Oprava:') && !formulare(sestnact).length);
    // Odpověď šla jen jí: ostatní by dostaly opravu něčeho, co nikdy neviděly.
    const jenJi = vKarte(await karta({ otazky: [odpovezeny(1, 12)] }));
    assert.ok(jenJi.includes('Oprava: zapište nový dotaz s opravou a odpovězte na něj.') && !jenJi.includes('odpovězte všem'));
    assert.ok(!formular(k, odpoved(3)) && !k.includes('class="pop-dotazy"'), 'nic nečeká');
  });

  test('Zapsat dotaz: jednou pro celou kartu, jen pletařky ve hře, ID odeslání z vykreslení', async () => {
    const k = vKarte(await karta({ osloveni: [osl(11, 'nabidla', { jmeno: 'Anna <i>Bílá</i>' }), osl(12, 'odeslano'), osl(14, 'chyba', { odeslano_at: null })], veHre: [11, 12] }));
    const f = formular(k, ZAPSAT);
    assert.deepEqual(f.hodnoty, { externi_id: '0f9d3a52-0000-4000-8000-000000000001', osloveni: '', text: '' });
    assert.deepEqual([...f.html.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]), ['11', '12'], 'neodeslaná v nabídce není');
    assert.ok(f.html.includes('Anna &lt;i&gt;Bílá&lt;/i&gt;'));
    // Není to poznámka pro obsluhu: pletařka text uvidí a zpátky už ho vzít nejde.
    assert.ok(f.html.includes('uvidí ho ve svém účtu a dostane ho i v e-mailu s odpovědí.'), 'kdo zapsaný text uvidí');
    assert.ok(f.html.includes('Vlastní poznámky ani jméno zákazníka do něj nepište, jméno v jiném tvaru (třeba Novákové) kontrola nepozná.'));
    assert.ok(f.html.includes('Zkontrolujte ji, zapsaný dotaz už nejde změnit ani smazat.') && !f.html.includes('nic neodejde'));
    assert.ok(!formular(vKarte(await karta({ otazky: [], veHre: [] })), ZAPSAT), 'není za koho');
  });

  test('bez identity e-mailů e-shopu jde dotaz jen zapsat a karta řekne proč', async () => {
    const k = vKarte(await karta({ znackaPletarek: { chybi: ['email_reply_to'] } }));
    assert.ok(k.includes('Nejde ani odpovědět na dotazy.') && k.includes('adresa pro odpovědi'));
    assert.ok(formular(k, ZAPSAT) && !formular(k, odpoved(1)) && !formular(k, zakaznikovi(1)));
    assert.ok(k.includes('Čeká na odpověď: 2 dotazy</h3>'), 'dotazy jsou vidět dál');
  });
});

describe('karta Pletařky: formulář, který neprošel', () => {
  test('odpověď s nálezy: otevřený formulář, varování s nálezy a potvrzení, všechno napsané zůstává', async () => {
    const otazka = {
      co: 'odpoved', qid: QID(1), chyba: 'V textu je něco, co vypadá jako kontakt, jméno nebo cena. Zkontrolujte ho a potvrďte.', pole: ['odpoved', 'textOstatnim'],
      hodnoty: { odpoved: ' Paní <b>Jana</b>\n</textarea> má 2 500 Kč ', komu: 'vsem', textOstatnim: 'Rukáv …?' }, klic: 'aa bb',
      nalezy: [{ pole: 'odpoved', druh: 'udaj', text: 'Jana' }, { pole: 'odpoved', druh: 'castka', text: '2 500 Kč' }, { pole: 'textOstatnim', druh: 'vynechavka', text: '…' }],
    };
    const html = await karta({ otazka, kartaHlasky: 'pletarky' });
    const f = formular(html, odpoved(1));
    assert.ok(f.otevreny && f.html.includes('data-neodeslano'));
    assert.deepEqual(f.hodnoty, { odpoved: ' Paní <b>Jana</b>\n</textarea> má 2 500 Kč ', komu: 'vsem', text_ostatnim: 'Rukáv …?', nalezy: 'aa bb' }, 'potvrzení není zaškrtnuté předem');
    assert.match(f.html, /<input type="checkbox" name="potvrzeno" value="1"> Text je v pořádku, odeslat<\/label>/);
    const hlaska = alert(f.html);
    assert.ok(hlaska.includes('Odpověď neodešla. V textu je něco, co vypadá jako kontakt, jméno nebo cena.'), hlaska);
    assert.ok(hlaska.includes('V odpovědi: „Jana“ je jméno nebo jiný údaj zákazníka či pletařky'));
    assert.ok(hlaska.includes('V odpovědi: „2 500 Kč“ je částka') && hlaska.includes('Ve znění pro ostatní: „…“ zůstalo po vynechaném údaji'));
    assert.ok(hlaska.includes('Cenu zboží ani rozpočet zákazníka neposílejte, cenu za práci si pletařky určují samy.'));
    assert.equal((f.html.match(/aria-invalid="true"/g) || []).length, 2);
    assert.ok(!f.html.includes(VYNECHALI), 'věta o předvyplněném znění patří jen k němu');
    assert.equal(formulare(html).filter((x) => x.otevreny).length, 1, 'ostatní formuláře zavřené');
    assert.ok(!html.includes('href="?upravit=1"') && html.includes(`href="${CESTA}/pop1?upravit=1"`), 'tužka vede na detail i z adresy formuláře');
  });

  test('kontakt v textu neprojde ani s potvrzením: karta ho nenabídne', async () => {
    const otazka = {
      co: 'odpoved', qid: QID(1), chyba: 'Text obsahuje e-mail, telefon nebo IČO zákazníka (nebo pletařky). Takový text neodejde, vymažte je.',
      pole: ['textOstatnim'], kontakt: true, hodnoty: { odpoved: 'Ano', komu: 'vsem', textOstatnim: 'Pište na jana@pletarky-test.cz' },
    };
    const f = formular(await karta({ otazka }), odpoved(1));
    assert.ok(alert(f.html).includes('Takový text neodejde, vymažte je. Najdete je ve znění pro ostatní.'), alert(f.html));
    assert.ok(!f.html.includes('potvrzeno') && !f.html.includes('name="nalezy"'));
    assert.equal((f.html.match(/aria-invalid="true"/g) || []).length, 1);
  });

  test('dotaz zákazníkovi a zapsaný dotaz: otevřený formulář s textem a hláškou', async () => {
    const zak = await karta({ otazka: { co: 'zakaznikovi', qid: QID(2), chyba: 'E-mail zákazníkovi neodešel a nic se neuložilo. Zkuste to znovu.', pole: [], hodnoty: { text: 'Kapuci?' } } });
    const z = formular(zak, zakaznikovi(2));
    assert.ok(z.otevreny && z.hodnoty.text === 'Kapuci?' && !formular(zak, odpoved(2)).otevreny);
    assert.ok(alert(z.html).startsWith('⚠ Dotaz zákazníkovi neodešel. E-mail zákazníkovi neodešel a nic se neuložilo.'), alert(z.html));
    // Částka zákazníkovi patřit může, věta o cenách je jen u pletařek.
    const castka = await karta({ otazka: { co: 'zakaznikovi', qid: QID(2), chyba: 'x', pole: ['text'], hodnoty: { text: '500 Kč?' }, nalezy: [{ pole: 'text', druh: 'castka', text: '500 Kč' }], klic: 'k' } });
    assert.ok(!alert(castka).includes('Cenu zboží') && formular(castka, zakaznikovi(2)).html.includes('Text je v pořádku, odeslat'));

    const zapsat = await karta({ otazka: { co: 'zapsat', chyba: 'Vyberte pletařku, která se ptá.', pole: ['osloveni'], hodnoty: { osloveni: null, text: 'Kolik klubek?', externiId: 'stejne-id-1' } } });
    const f = formular(zapsat, ZAPSAT);
    assert.ok(f.otevreny && alert(f.html).includes('Dotaz se nezapsal. Vyberte pletařku'));
    assert.deepEqual(f.hodnoty, { externi_id: 'stejne-id-1', osloveni: '', text: 'Kolik klubek?' }, 'ID odeslání zůstává: opakování téhož dotaz nezdvojí');
    // Obsazené nebo neplatné ID odeslání formulář vymění, jinak by neprošel nikdy.
    const nove = await karta({ otazka: { co: 'zapsat', chyba: 'x', pole: ['externiId'], hodnoty: { osloveni: 12, text: 'Kolik klubek?', externiId: 'stejne-id-1' } } });
    assert.deepEqual(formular(nove, ZAPSAT).hodnoty, { externi_id: '0f9d3a52-0000-4000-8000-000000000001', osloveni: '12', text: 'Kolik klubek?' });
    // Její oslovení už ve hře není a zbývá jediná jiná: dotaz se jí sám nepodstrčí.
    const jina = await karta({ veHre: [11], otazka: { co: 'zapsat', chyba: 'x', pole: [], hodnoty: { osloveni: 12, text: 'Kolik klubek?', externiId: 'stejne-id-1' } } });
    assert.deepEqual(formular(jina, ZAPSAT).hodnoty, { externi_id: 'stejne-id-1', osloveni: '', text: 'Kolik klubek?' });
  });

  test('když už formulář nabídnout nejde: proč, co je uložené, a napsaný text jen ke čtení', async () => {
    const uz = await karta({ otazky: [odpovezeny(1, 12)], otazka: {
      co: 'odpoved', qid: QID(1), chyba: 'Na dotaz už je odpovězeno.', pole: [], hodnoty: { odpoved: 'Moje <b>delší</b> odpověď', komu: 'vsem', textOstatnim: 'Znění' },
      stav: { kdo: 'Eva Rychlá', kdy: kdy(5).toISOString(), odpoved: 'Dlouhý, 62 cm.', iOstatnim: true },
    } });
    const k = vKarte(uz);
    assert.ok(!formular(uz, odpoved(1)));
    assert.deepEqual(jenKeCteni(k), ['Moje <b>delší</b> odpověď', 'Znění']);
    assert.ok(!k.includes('<b>delší'));
    const hlaska = alert(k);
    assert.ok(hlaska.includes('Uložená odpověď (Eva Rychlá, 5. 12. 2026 10:00, poslaná i ostatním): Dlouhý, 62 cm.'), hlaska);
    assert.ok(k.indexOf('data-neproslo') < k.indexOf('pop-pletarky-stav'), 'nahoře v kartě');

    const predano = await karta({ otazky: [dot(1, 12, { zakaznikovi_at: kdy(5), zakaznikovi_text: 'Kapuci?' })], otazka: {
      co: 'zakaznikovi', qid: QID(1), chyba: 'Zákazníka se na to už někdo zeptal, podruhé to odsud nejde. Dál mu pište e-mailem.', pole: [], hodnoty: { text: 'Chcete kapuci?' },
      stav: { kdy: kdy(5).toISOString(), text: 'Kapuci?' },
    } });
    assert.deepEqual(jenKeCteni(predano), ['Chcete kapuci?']);
    assert.ok(alert(predano).includes('Zákazníkovi odešlo 5. 12. 2026 10:00: Kapuci?'));

    // E-shop mezitím vypnul výrobní kroky: karta není, text je nahoře na stránce.
    const bezKarty = await detail({ poptavka: { vyrobni_kroky: false }, otazka: { co: 'zapsat', chyba: 'E-shop už poptávky pletařkám neposílá.', pole: [], hodnoty: { text: 'Kolik klubek?' } } });
    assert.ok(!bezKarty.includes('id="pletarky"'));
    assert.deepEqual(jenKeCteni(bezKarty), ['Kolik klubek?']);
  });

  test('změna odpovědi pletařky: napsané hodnoty a vedle nich, co platí teď', async () => {
    const zmena = await karta({ otazka: { co: 'zmena', oid: 11, chyba: ZMENENA, pole: ['cena'], hodnoty: {
      zajem: 'ano', cena: '1 200', termin: '2027-02-01', odpovedDne: '2026-12-02', platiDo: '2027-01-15', zprava: 'Ranní <b>e-mail</b>',
    } } });
    const f = formular(zmena, '/11/odpoved');
    assert.ok(f.otevreny && !formular(zmena, '/12/odpoved').otevreny);
    assert.deepEqual(f.hodnoty, {
      videna_odpoved: kdy(3).toISOString(), zajem: 'ano', cena: '1 200', termin: '2027-02-01', odpoved_dne: '2026-12-02', plati_do: '2027-01-15',
      zprava: 'Ranní <b>e-mail</b>',
    });
    // Zpráva zapsaná za pletařku je v jejím účtu, není to místo pro poznámky obsluhy.
    assert.ok(f.html.includes('Pletařka ji uvidí ve svém účtu. Jméno zákazníka ani vlastní poznámky do ní nepište.'));
    assert.match(alert(f.html), /Odpověď pletařky se nezapsala\. Pletařka mezitím odpověď změnila\. Zkontrolujte ji a potvrďte znovu\. Uloženo teď: má zájem, cena za práci 1\s500 Kč, termín 20\. 1\. 2027\./);
    // Po výběru už změnit nejde, napsané zůstane ke čtení.
    const pozde = await karta({ osloveni: [osl(11, 'vybrana', { cena_prace: 1500 })], veHre: [11], otazky: [],
      otazka: { co: 'zmena', oid: 11, chyba: 'x', pole: [], hodnoty: { zajem: 'ano', cena: '1200', termin: '2027-02-01', odpovedDne: '', platiDo: '2027-01-15', zprava: 'Ranní e-mail' } } });
    assert.deepEqual(jenKeCteni(pozde), ['Má zájem, cena za práci 1200, termín 2027-02-01, nabídka platí do 2027-01-15', 'Ranní e-mail']);
    // Vybrat ze staré karty: hláška řekne, co platí teď.
    const vyber = vKarte(await karta({ kartaHlasky: 'pletarky', error: ZMENENA, zmenenaOdpoved: 11 }));
    assert.match(alert(vyber), /potvrďte znovu\. Pletařka 11 teď: má zájem, cena za práci 1\s500 Kč, termín 20\. 1\. 2027 \./);
  });

  test('odchod s rozepsaným textem hlídá skript jen na stránce s kartou; adresu formuláře vymění za adresu detailu', async () => {
    const s = await karta();
    assert.ok(s.includes("addEventListener('beforeunload'") && s.includes('.pop-odpoved-form'));
    assert.ok(!(await detail({ poptavka: { vyrobni_kroky: false } })).includes('beforeunload'));

    // Jinak by „← Zpět“ po opravě vedlo na adresu, kterou GET nezná, a obnovení stránky by formulář poslalo znovu.
    assert.ok(!s.includes('history.replaceState'));
    const otazka = { co: 'zapsat', chyba: 'x', pole: [], hodnoty: { text: 'Kolik klubek?' } };
    for (const html of [await karta({ otazka }), await detail({ poptavka: { vyrobni_kroky: false }, otazka })]) {
      const skript = /<script>([^<]*history\.replaceState[^<]*)<\/script>/.exec(html)?.[1];
      for (const konec of ['/pletarky/otazka', '/pletarky/12/odpoved', `/otazky/${QID(1)}/odpoved`, `/otazky/${QID(1)}/zakaznikovi`]) {
        let adresa = null;
        new Function('history', 'location', skript)({ state: null, replaceState: (_s, _t, a) => { adresa = a; } }, { pathname: `${CESTA}/pop1${konec}` });
        assert.equal(adresa, `${CESTA}/pop1#pletarky`, konec);
      }
    }
  });
});

describe('seznam poptávek: upozornění na dotazy', () => {
  const seznam = (prepis = {}) => vykresliStranku('accounting/poptavky', {
    poptavky: [], total: 0, strany: strankovani({ cesta: CESTA, query: {}, celkem: 0, zachovat: [] }), filtry: { q: '', zdroj: '', kontakt: '', firma: '' },
    tab: 'nove', pocty: { nove: 0, rozpracovane: 0, uzavrene: 0, 'ke-smazani': 0, vse: 0 }, STAVY_POPISKY: STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK,
    KANALY, JAZYKY, shop: null, eshopy: [DILNA], vsechny: [DILNA], SEIL, souhrny: { celkem: { celkem: 0, nove: 0 } }, eshopPodleId: { 2: DILNA },
    kontaktFiltr: null, firmaFiltr: null, typy: [], dnes: '2026-12-28', smazano: false, presunuto: false, error: null, ...prepis,
  });
  const radekDotazu = (html) => /data-cekaji-dotazy>([\s\S]*?)<\/div>/.exec(html)?.[1].replace(/\s+/g, ' ').trim() ?? null;

  test('řádek nad seznamem jen s dotazy, od nejvýš dvaceti odkazů na kartu; štítek u řádku poptávky', async () => {
    assert.equal(radekDotazu(await seznam()), null, 'starší data bez proměnné');
    assert.equal(radekDotazu(await seznam({ sDotazem: [] })), null);
    const dva = await seznam({ sDotazem: [{ id: 'pop1', cislo: 'POP26-0007' }, { id: 'pop2', cislo: 'POP26-0009' }] });
    assert.equal(radekDotazu(dva), `Na odpověď čekají dotazy pletařek: <a href="${CESTA}/pop1#pletarky">POP26-0007</a>, <a href="${CESTA}/pop2#pletarky">POP26-0009</a>`);
    assert.ok(dva.indexOf('data-cekaji-dotazy') < dva.indexOf('<table'), 'nad seznamem');
    const moc = radekDotazu(await seznam({ sDotazem: Array.from({ length: 23 }, (_, i) => ({ id: `p${i}`, cislo: `POP26-${i}` })) }));
    assert.equal((moc.match(/<a /g) || []).length, 20);
    assert.ok(moc.endsWith('</a> a další (3)'), moc.slice(-40));

    const radek = (id, ceka) => ({ id, cislo: 'POP26-0007', shop_id: 2, zdroj: 'eshop', typ: 'Upletení', nazev: 'Svetr', stav: 'nova', jmeno: 'Jana', email: '', telefon: '',
      firma: '', prijato_at: kdy(1), smazat_po: null, shop_order_id: null, priloh: 0, ...(ceka === undefined ? {} : { ceka_dotaz: ceka }) });
    const html = await seznam({ poptavky: [radek('pop1', true), radek('pop2', false), radek('pop3')], total: 3 });
    assert.equal((html.match(/<span class="badge badge-varovani">Dotaz pletařky<\/span>/g) || []).length, 1);
    assert.ok(html.indexOf('Dotaz pletařky</span>') < html.indexOf(`${CESTA}/pop2`), 'u řádku poptávky s dotazem');
  });
});

describe('odkaz do účtu pletařky z nastavení', () => {
  test('prázdný nebo https:// bez hesla, dotazu a kotvy; lomítko na konci pryč', () => {
    const o = (v, volby) => normalizujOdkazPletarek(v, { produkce: true, ...volby });
    assert.equal(o(''), '');
    assert.equal(o('   '), '');
    assert.equal(o(undefined), '');
    assert.equal(o('https://dilnavlnenka.cz/muj-ucet/zakazky'), 'https://dilnavlnenka.cz/muj-ucet/zakazky');
    assert.equal(o('  https://DilnaVlnenka.cz/muj-ucet/zakazky//  '), 'https://dilnavlnenka.cz/muj-ucet/zakazky');
    assert.equal(o(['https://a.cz/x', 'https://b.cz/x']), 'https://a.cz/x', 'z opakovaného pole první');
    for (const spatny of [
      'dilnavlnenka.cz/muj-ucet', 'http://dilnavlnenka.cz/muj-ucet', 'ftp://dilnavlnenka.cz', 'javascript:alert(1)', 'https:dilnavlnenka.cz', 'https:///muj-ucet',
      'https://uzivatel:heslo@dilnavlnenka.cz/x', 'https://uzivatel@dilnavlnenka.cz/x', 'https://dilnavlnenka.cz/x?a=1', 'https://dilnavlnenka.cz/x?',
      'https://dilnavlnenka.cz/x#kotva', 'https://dilnavlnenka.cz/x#', 'https://dilnavlnenka.cz/moje zakazky', 'https://dilnavlnenka.cz/x\nhttps://jinde.cz', 'https://',
      'http://127.0.0.1:3000/x', 'http://localhost:3000/x',
      // Bez cesty by tlačítko vedlo na https://dilnavlnenka.cz/105.
      'https://dilnavlnenka.cz', 'https://dilnavlnenka.cz/', 'https://dilnavlnenka.cz//',
    ]) assert.equal(o(spatny), null, spatny);
    const presne = `https://dilnavlnenka.cz/${'a'.repeat(MAX_ODKAZ_PLETAREK - 24)}`;
    assert.equal(presne.length, MAX_ODKAZ_PLETAREK);
    assert.equal(o(presne), presne);
    assert.equal(o(`${presne}a`), null, 'nejvýš 300 znaků');
  });

  test('s adresou e-shopu jen na jeho web, bez ohledu na www', () => {
    const o = (v, web) => normalizujOdkazPletarek(v, { produkce: true, web });
    for (const web of ['https://dilnavlnenka.cz', 'https://www.DilnaVlnenka.cz/', 'http://dilnavlnenka.cz/uvod']) {
      assert.equal(o('https://www.dilnavlnenka.cz/muj-ucet/zakazky/', web), 'https://www.dilnavlnenka.cz/muj-ucet/zakazky', web);
      assert.equal(o('https://dilnavlnenka.cz/muj-ucet/zakazky', web), 'https://dilnavlnenka.cz/muj-ucet/zakazky', web);
      for (const cizi of ['https://dilnavlenka.cz/muj-ucet/zakazky', 'https://dilnavlnenka.cz.jinde.cz/x', 'https://ucet.dilnavlnenka.cz/x']) assert.equal(o(cizi, web), null, cizi);
    }
    for (const web of ['', undefined, 'dilnavlnenka.cz', 'nesmysl']) {
      assert.equal(o('https://dilnavlnenka.cz/x', web), 'https://dilnavlnenka.cz/x', 'e-shop bez platné adresy: není s čím porovnat');
    }
    assert.equal(normalizujOdkazPletarek('http://127.0.0.1:4174/x', { produkce: false, web: 'https://dilnavlnenka.cz' }), 'http://127.0.0.1:4174/x', 'místní web na zkoušku');
  });

  test('mimo produkci projde i místní web na http, cizí ne', () => {
    const o = (v) => normalizujOdkazPletarek(v, { produkce: false });
    assert.equal(o('http://127.0.0.1:4174/muj-ucet/zakazky/'), 'http://127.0.0.1:4174/muj-ucet/zakazky');
    assert.equal(o('http://localhost:3000/muj-ucet/zakazky'), 'http://localhost:3000/muj-ucet/zakazky');
    for (const spatny of ['http://dilnavlnenka.cz/x', 'http://127.0.0.1.jinde.cz/x', 'http://localhost.jinde.cz/x', 'http://a:b@localhost/x']) assert.equal(o(spatny), null, spatny);
  });
});

// ── B) Proti serveru a databázi ────────────────────────────────

const ZAKAZNICE = Object.freeze({ jmeno: 'Jana Nováková', email: 'zakaznice@pletarky-test.cz', telefon: '+420 777 123 456' });

describe('dotazy pletařek proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], kontakty: [] };
  const shop = {};
  const pl = {};
  const u = {};
  let sql;

  const TERMIN = pridejDny(prazskeDatum(new Date()), 20);
  // 30 dní zpátky: plánovač serveru tyhle poptávky nerozešle.
  const PRED = new Date(Date.now() - 30 * 86_400_000);

  async function eshop(klic, { identita = true, vyrizuje = null } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`karta-${klic}-${r}`}, ${`Karta ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE, ${identita ? `Dílna ${r}` : ''},
              ${identita ? `dilna-${r}@pletarky-test.cz` : ''}, ${identita ? `obchod-${r}@pletarky-test.cz` : ''}) RETURNING *`;
    uklid.shops.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, vyrizuje) VALUES (${s.id}, TRUE, ${vyrizuje})`;
    shop[klic] = s;
  }

  async function pletarka(s, klic, jmeno, { domena = 'pletarky-test.cz' } = {}) {
    pl[klic] = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email: `karta-${klic}-${r}@pletarky-test.cz`, jmeno, prijmeni: `Pletařka ${klic}`, telefon: '+420 608 000 111' });
      uklid.kontakty.push(ucet.contactId);
      return zalozPletarku(tx, { contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(), profil: { dovednosti: ['svetry'], kapacita: '1' } });
    });
    // Adresu, která nemůže existovat, email.js odmítne: e-mail neodejde.
    if (domena !== 'pletarky-test.cz') await sql`UPDATE crm_contacts SET email = ${`karta-${klic}-${r}@${domena}`} WHERE id = ${pl[klic].contact_id}`;
  }

  /** Uživatel s právy: vse = Všechny systémy (jen správce), podprojekty = omezený na vybrané e-shopy. */
  async function uzivatel(klic, { vse = false, admin = false, zakazat = [], podprojekty = null } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`karta-${klic}-${r}@pletarky-test.cz`}, 'x', 'Olga', ${klic}, ${admin}, TRUE, ${podprojekty !== null}) RETURNING id, public_id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    if (vse) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    if (podprojekty) await dejPodprojekty(sql, x.id, podprojekty);
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    u[klic] = { ...x, ...pozadavky(cookie) };
  }

  /** Poptávka z e-shopu, `url` je její adresa s veřejným ID. */
  async function poptavka(klic = 'b', prepis = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: shop[klic].id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: PRED, typ: 'Upletení', nazev: `Svetr ${r}`, ...ZAKAZNICE,
      zprava: 'Volnější střih.', udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }], polozky: [], ...prepis,
    }, { prilohy: [] });
    return { ...p, url: await verejna(sql, `${CESTA}/${p.id}`) };
  }
  async function osloveni(p, klic, stav = 'odeslano', sloupce = {}) {
    const nabidka = ['nabidla', 'vybrana'].includes(stav);
    const [o] = await sql`INSERT INTO poptavky_pletarky ${sql({
      poptavka_id: p.id, pletarka_id: pl[klic].id, stav, cena_prace: nabidka ? 1500 : null, termin: nabidka ? TERMIN : null, odeslano_at: PRED,
      odpoved_at: nabidka || stav === 'odmitla' ? PRED : null, ...sloupce })} RETURNING id`;
    return Number(o.id);
  }
  async function dotaz(p, o, text = 'Jak dlouhý má být rukáv?', sloupce = {}) {
    const [t] = await sql`INSERT INTO poptavky_otazky ${sql({ poptavka_id: p.id, osloveni_id: o, externi_id: crypto.randomUUID(), text, z_uctu: true, polozena_at: PRED, ...sloupce })} RETURNING public_id`;
    return t.public_id;
  }
  const radek = async (qid) => (await sql`SELECT * FROM poptavky_otazky WHERE public_id = ${qid}`)[0];
  const oslov = async (id) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${id}`)[0];
  const pocet = async (p) => (await sql`SELECT COUNT(*)::int AS n FROM poptavky_otazky WHERE poptavka_id = ${p.id}`)[0].n;
  const akci = async (p, akce) => (await sql`SELECT COUNT(*)::int AS n FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND detail->>'akce' = ${akce}`)[0].n;
  const detailHtml = async (p, kdo = u.vse) => { const res = await kdo.get(p.url); assert.equal(res.status, 200); return res.text(); };

  /** Odeslal se formulář? Přesměrování na kartu s kódem hlášky; vrací stránku po něm. */
  async function presmeruje(res, p, dotazAdresy) {
    assert.equal(res.status, 302, res.status === 302 ? '' : alert(await res.text()));
    assert.equal(res.headers.get('location'), `${p.url}?${dotazAdresy}#pletarky`);
    return (await u.vse.get(`${p.url}?${dotazAdresy}`)).text();
  }
  /** Neprošel: detail se stavem 422 (nebo jiným), hláškou a bez relativních odkazů. */
  async function neprosel(res, p, stav = 422) {
    const html = await res.text();
    assert.equal(res.status, stav, html.slice(0, 200));
    assert.ok(html.includes('role="alert"') && html.includes('data-neproslo'), 'hláška');
    assert.ok(!html.includes('href="?upravit=1"') && html.includes(`href="${p.url}?upravit=1"`), 'tužka vede na detail poptávky');
    // Z adresy formuláře by relativní odkaz nebo akce vedly na stránku, která neexistuje.
    assert.deepEqual([...html.matchAll(/\s(?:href|action|formaction)="([^"]*)"/g)].map((m) => m[1]).filter((x) => !/^(?:\/|#|https?:|mailto:|tel:)/.test(x)), []);
    assert.ok(!html.includes(`${CESTA}/${p.id}`), 'adresy na stránce nesou veřejné ID');
    assert.match(html, /data-rezim="zobrazeni"/);
    return html;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    await uzivatel('vyrizuje');
    await eshop('b');
    await eshop('c', { vyrizuje: u.vyrizuje.id });
    await eshop('neuplna', { identita: false });
    await pletarka(shop.b, 'a', 'Božena');
    await pletarka(shop.b, 'b', 'Květa');
    await pletarka(shop.b, 'spatna', 'Zita', { domena: 'pletarky-test.invalid' });
    await pletarka(shop.c, 'c', 'Ludmila');
    await pletarka(shop.neuplna, 'n', 'Nina');
    const { podprojekt } = await projektSEshopy(sql, { firmaId: `karta-${r}`, nazev: `Projekt karty ${r}`, eshopy: [shop.b.id, shop.c.id] });
    await uzivatel('vse', { vse: true, admin: true });
    await uzivatel('cizi');
    await uzivatel('bezPrava', { zakazat: ['ucetnictvi.poptavky'] });
    await uzivatel('obe');
    await uzivatel('omezeny', { podprojekty: [podprojekt.get(shop.b.id)] });
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    await sql`DELETE FROM shop_poptavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM projects WHERE company_id = ${`karta-${r}`}`;
    await sql`DELETE FROM crm_companies WHERE id = ${`karta-${r}`}`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor);
    await sql.end();
    await closeAll();
  });

  // ── Zapsat dotaz ─────────────────────────────────────────────

  test('Zapsat dotaz: zapíše se jednou i po dvojkliku, neúspěch nechá formulář otevřený s textem', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const uzavrene = await osloveni(p, 'b', 'chyba', { odeslano_at: null });
    const f = formular(await detailHtml(p), ZAPSAT);
    assert.match(f.hodnoty.externi_id, /^[0-9a-f-]{36}$/);
    assert.ok(!f.html.includes(`value="${uzavrene}"`), 'pletařka, které zadání neodešlo, ve výběru není');
    const telo = { ...f.hodnoty, osloveni: String(o), text: '  Kolik klubek\r\nmi pošlete?  ' };

    // Neúspěchy: bez pletařky, prázdný a dlouhý text, pletařka mimo hru, neplatné ID odeslání.
    for (const [zmena, veta] of [
      [{ osloveni: '' }, 'Vyberte pletařku, která se ptá.'], [{ osloveni: 'x' }, 'Vyberte pletařku, která se ptá.'],
      [{ text: '   ' }, 'Napište text, nejvýš 2 000 znaků.'], [{ text: 'a'.repeat(2001) }, 'Napište text, nejvýš 2 000 znaků.'],
      [{ osloveni: String(uzavrene) }, 'Oslovení už je uzavřené'], [{ osloveni: '999999999' }, 'Pletařka mezitím zrušila registraci nebo má smazaný profil, u zakázky už není.'],
      [{ externi_id: 'krátké' }, 'Formulář vypršel, odešlete ho prosím znovu.'],
    ]) {
      const odeslano = { ...telo, ...zmena };
      const html = await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, odeslano), p);
      const zpet = formular(html, ZAPSAT);
      assert.ok(zpet.otevreny && alert(zpet.html).includes(veta), `${veta}: ${alert(zpet.html)}`);
      assert.equal(zpet.hodnoty.text, odeslano.text.replace(/\r\n/g, '\n'), 'text, jak ho obsluha napsala');
      assert.equal(zpet.hodnoty.externi_id === telo.externi_id, !('externi_id' in zmena), 'nové ID jen místo neplatného');
    }
    assert.equal(await pocet(p), 0);

    const html = await presmeruje(await u.vse.post(`${p.url}/pletarky/otazka`, telo), p, 'saved=pletarky-dotaz');
    assert.ok(vKarte(html).includes('✓ Dotaz zapsán.') && vKarte(html).includes('Čeká na odpověď: 1 dotaz</h3>'));
    assert.ok(vKarte(html).includes('zapsala obsluha (Olga vse)'));
    await presmeruje(await u.vse.post(`${p.url}/pletarky/otazka`, telo), p, 'saved=pletarky-dotaz');
    assert.equal(await pocet(p), 1, 'dvojklik');
    const [t] = await sql`SELECT text, z_uctu, zapsal FROM poptavky_otazky WHERE poptavka_id = ${p.id}`;
    assert.deepEqual({ ...t }, { text: 'Kolik klubek\nmi pošlete?', z_uctu: false, zapsal: u.vse.id });

    // Týž formulář s jiným textem (Zpět v prohlížeči): zapíše se až s novým ID, text zůstane.
    const obsazeno = await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, { ...telo, text: 'Jiný dotaz' }), p);
    const znovu = formular(obsazeno, ZAPSAT);
    assert.ok(alert(znovu.html).includes('Tenhle formulář už jeden dotaz zapsal.'));
    assert.deepEqual([znovu.hodnoty.text, znovu.hodnoty.osloveni, znovu.hodnoty.externi_id === telo.externi_id], ['Jiný dotaz', String(o), false]);
    await presmeruje(await u.vse.post(`${p.url}/pletarky/otazka`, znovu.hodnoty), p, 'saved=pletarky-dotaz');
    assert.equal(await pocet(p), 2);
  });

  test('bez identity e-mailů e-shopu: dotaz jde zapsat, odpověď i dotaz zákazníkovi se vrátí s textem', async () => {
    const p = await poptavka('neuplna');
    const o = await osloveni(p, 'n');
    const f = formular(await detailHtml(p), ZAPSAT);
    await presmeruje(await u.vse.post(`${p.url}/pletarky/otazka`, { ...f.hodnoty, osloveni: String(o), text: 'Rukáv?' }), p, 'saved=pletarky-dotaz');
    const [{ public_id: qid }] = await sql`SELECT public_id FROM poptavky_otazky WHERE poptavka_id = ${p.id}`;
    const html = await detailHtml(p);
    assert.ok(!formular(html, `/${qid}/odpoved#pletarky`) && vKarte(html).includes('Nejde ani odpovědět na dotazy.'));
    // Karta otevřená před vymazáním identity: odeslání text nezahodí.
    for (const [co, telo, pole, druhy] of [['odpoved', { odpoved: 'Dlouhý.', komu: 'ji' }, 'odpoved', 'zakaznikovi'], ['zakaznikovi', { text: 'Rukáv dlouhý?' }, 'text', 'odpoved']]) {
      const stranka = await neprosel(await u.vse.post(`${p.url}/otazky/${qid}/${co}`, telo), p);
      const zpet = formular(stranka, `/${qid}/${co}#pletarky`);
      assert.ok(!formular(stranka, `/${qid}/${druhy}#pletarky`), 'druhá akce bez identity dál není');
      assert.ok(zpet.otevreny && zpet.hodnoty[pole] === telo[pole] && alert(zpet.html).includes('nemá vyplněnou identitu e-mailů'), co);
    }
    assert.deepEqual([(await radek(qid)).odpoved_at, (await radek(qid)).zakaznikovi_at], [null, null]);
  });

  // ── Odpovědět ────────────────────────────────────────────────

  test('Odpovědět jen jí: povinná volba, dvojklik bez druhého e-mailu, jiná odpověď ukáže uloženou', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const qid = await dotaz(p, o);
    const cil = `/${qid}/odpoved#pletarky`;
    const adresa = `${p.url}/otazky/${qid}/odpoved`;

    for (const [telo, veta] of [
      [{ odpoved: 'Dlouhý, 62 cm.' }, 'Vyberte, komu odpověď pošlete.'], [{ odpoved: 'Dlouhý, 62 cm.', komu: 'nikomu' }, 'Vyberte, komu odpověď pošlete.'],
      [{ odpoved: ' ', komu: 'ji' }, 'Napište odpověď, nejvýš 4 000 znaků.'], [{ odpoved: 'a'.repeat(4001), komu: 'ji' }, 'Napište odpověď, nejvýš 4 000 znaků.'],
      [{ odpoved: 'Dlouhý.', komu: 'vsem', text_ostatnim: ' ' }, 'Napište znění dotazu pro ostatní, nejvýš 2 000 znaků.'],
    ]) {
      const f = formular(await neprosel(await u.vse.post(adresa, telo), p), cil);
      assert.ok(f.otevreny && alert(f.html).includes(veta), `${veta}: ${alert(f.html)}`);
      assert.deepEqual([f.hodnoty.odpoved, f.hodnoty.komu], [telo.odpoved, ['ji', 'vsem'].includes(telo.komu) ? telo.komu : undefined]);
    }
    assert.equal((await radek(qid)).odpoved_at, null);

    const telo = { odpoved: 'Dlouhý, 62 cm.', komu: 'ji', text_ostatnim: 'předvyplněné znění se neposílá' };
    let html = await presmeruje(await u.vse.post(adresa, telo), p, 'saved=pletarky-dotaz-odpoved');
    assert.ok(vKarte(html).includes('✓ Odpověď je uložená a e-mail odešel.'));
    assert.ok(!html.includes('Čeká na odpověď') && vKarte(html).includes('(Olga vse)'));
    const prvni = await radek(qid);
    assert.deepEqual([prvni.odpoved, prvni.odpovedel, prvni.spolecna_id], ['Dlouhý, 62 cm.', u.vse.id, null]);

    html = await presmeruje(await u.vse.post(adresa, telo), p, 'saved=pletarky-dotaz-odpoved-stejna');
    assert.ok(vKarte(html).includes('Odpověď už je uložená, podruhé se nic neposlalo.'));
    // Kolega se starou kartou píše něco jiného: vidí, kdo a co odpověděl, a svůj text jen ke čtení.
    html = await neprosel(await u.vse.post(adresa, { odpoved: 'Krátký, zákaznice volala.', komu: 'ji' }), p);
    assert.ok(!formular(html, cil));
    assert.deepEqual(jenKeCteni(html), ['Krátký, zákaznice volala.']);
    assert.match(alert(html), /Na dotaz už je odpovězeno\. Uložená odpověď \(Olga vse, [^)]+\): Dlouhý, 62 cm\./);
    assert.deepEqual([(await radek(qid)).odpoved, +(await radek(qid)).odpoved_at, await akci(p, 'dotaz-odpoved')], ['Dlouhý, 62 cm.', +prvni.odpoved_at, 1]);
  });

  test('kontakt neprojde ani s potvrzením, ostatní nálezy obsluha potvrdí; potvrzení platí jen pro to, co viděla', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    await osloveni(p, 'b', 'nabidla');
    const qid = await dotaz(p, o, 'Jak dlouhý má být rukáv? Píše Božena, 608 000 111.');
    const cil = `/${qid}/odpoved#pletarky`;
    const adresa = `${p.url}/otazky/${qid}/odpoved`;
    const posli = async (telo) => formular(await neprosel(await u.vse.post(adresa, telo), p), cil);

    // Předvyplněné znění pro ostatní je bez jména a telefonu té, která se ptala.
    const uvod = formular(await detailHtml(p), cil);
    assert.equal(uvod.hodnoty.text_ostatnim, 'Jak dlouhý má být rukáv? Píše …, ….');

    const kontakt = await posli({ odpoved: 'Volejte 777 123 456.', komu: 'ji', potvrzeno: '1', nalezy: 'cokoli' });
    assert.ok(alert(kontakt.html).includes('Takový text neodejde, vymažte je.') && !kontakt.html.includes('name="potvrzeno"'));
    const obe = await posli({ odpoved: 'Ano, dlouhý.', komu: 'vsem', text_ostatnim: `Pište na ${ZAKAZNICE.email}`, potvrzeno: '1' });
    assert.ok(alert(obe.html).includes('Najdete je ve znění pro ostatní.'), 'u odpovědi všem i kde');

    // Částka: varování, potvrzení bez zobrazených nálezů nestačí.
    const text = 'Rukáv 62 cm, příze do 900 Kč. Děkuji, Božena se ptala dobře.';
    let f = await posli({ odpoved: text, komu: 'ji', potvrzeno: '1' });
    assert.ok(alert(f.html).includes('„900 Kč“ je částka') && alert(f.html).includes('cenu za práci si pletařky určují samy'));
    assert.ok(!alert(f.html).includes('Božena'), 'její vlastní jméno v odpovědi jen jí nevadí');
    assert.ok(!('potvrzeno' in f.hodnoty), 'zaškrtnout musí obsluha znovu');
    // Přepnutí na „všem“ po varování přidá nález, který obsluha neviděla: jméno té, která se ptala.
    f = await posli({ ...f.hodnoty, komu: 'vsem', text_ostatnim: 'Jak dlouhý má být rukáv?', potvrzeno: '1' });
    assert.ok(alert(f.html).includes('V odpovědi: „Božena“ je jméno nebo jiný údaj zákazníka či pletařky'), alert(f.html));
    assert.equal(await akci(p, 'dotaz-odpoved'), 0);
    // Bez potvrzení se zeptá znovu, s ním odejde přesně její text.
    f = await posli(f.hodnoty);
    const html = await presmeruje(await u.vse.post(adresa, { ...f.hodnoty, potvrzeno: '1' }), p, 'saved=pletarky-dotaz-odpoved-vsem');
    assert.ok(vKarte(html).includes('✓ Odpověď je uložená, e-maily odcházejí.') && vKarte(html).includes('Upřesnění pro všechny</h3>'));
    assert.ok(vKarte(html).includes('posláno i ostatním'));
    const [spolecna] = await sql`SELECT text, odpoved FROM poptavky_otazky WHERE poptavka_id = ${p.id} AND osloveni_id IS NULL`;
    assert.deepEqual({ ...spolecna }, { text: 'Jak dlouhý má být rukáv?', odpoved: text });
    // Dvojklik i na odpověď všem: druhé upřesnění nevznikne.
    await presmeruje(await u.vse.post(adresa, { ...f.hodnoty, potvrzeno: '1' }), p, 'saved=pletarky-dotaz-odpoved-stejna');
    assert.equal(await pocet(p), 2);
  });

  test('e-mail té, která se ptala, neodešel: odpověď zůstane uložená a karta to řekne', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'spatna');
    const qid = await dotaz(p, o);
    const html = await presmeruje(await u.vse.post(`${p.url}/otazky/${qid}/odpoved`, { odpoved: 'Dlouhý.', komu: 'ji' }), p, 'error=pletarky-dotaz-email');
    assert.ok(alert(vKarte(html)).includes('Odpověď je uložená, ale e-mail pletařce neodešel. Napište jí prosím sami.'));
    assert.equal((await radek(qid)).odpoved, 'Dlouhý.');
    // Ostatním odchází dál, jen ona to musí dostat jinak.
    await osloveni(p, 'a');
    const druhy = await dotaz(p, o, 'A výstřih?');
    const vsem = await presmeruje(await u.vse.post(`${p.url}/otazky/${druhy}/odpoved`, { odpoved: 'Do véčka.', komu: 'vsem', text_ostatnim: 'Výstřih?' }), p, 'error=pletarky-dotaz-email-vsem');
    assert.ok(alert(vKarte(vsem)).includes('Odpověď je uložená, ale e-mail pletařce neodešel. Napište jí prosím sami. Ostatním e-maily odcházejí.'));
  });

  test('vybraná pletařka dostane odpověď, i když už nespolupracuje; volba „všem“ ze staré karty neprojde', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a', 'vybrana');
    const nevybrana = await osloveni(p, 'b', 'nevybrana');
    const qid = await dotaz(p, o, 'Můžu použít jinou barvu na patu?');
    const jine = await dotaz(p, nevybrana, 'Kdy se rozhodnete?');
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${pl.a.id}`;
    try {
      const f = formular(await detailHtml(p), `/${qid}/odpoved#pletarky`);
      assert.deepEqual([f.hodnoty.komu, f.html.includes('type="radio"')], ['ji', false]);
      let html = await neprosel(await u.vse.post(`${p.url}/otazky/${qid}/odpoved`, { odpoved: 'Ano.', komu: 'vsem', text_ostatnim: 'Jiná barva?' }), p);
      assert.ok(alert(html).includes('Pletařka už je vybraná, ostatním se neodpovídá.'));
      const zpet = formular(html, `/${qid}/odpoved#pletarky`);
      assert.deepEqual([zpet.hodnoty.odpoved, zpet.hodnoty.komu], ['Ano.', 'ji']);
      assert.deepEqual(jenKeCteni(zpet.html), ['Jiná barva?'], 'napsané znění pro ostatní se neztratí');
      html = await presmeruje(await u.vse.post(`${p.url}/otazky/${qid}/odpoved`, zpet.hodnoty), p, 'saved=pletarky-dotaz-odpoved');
      assert.equal((await radek(qid)).odpoved, 'Ano.');

      // Dotaz nevybrané je jen ke čtení a odpovědět na něj nejde ani rovnou.
      assert.ok(!formular(html, `/${jine}/odpoved#pletarky`) && vKarte(html).includes('Bez odpovědi, na tenhle dotaz už se neodpovídá.'));
      html = await neprosel(await u.vse.post(`${p.url}/otazky/${jine}/odpoved`, { odpoved: 'Vybrali jsme jinou.', komu: 'ji' }), p);
      assert.deepEqual(jenKeCteni(html), ['Vybrali jsme jinou.']);
      assert.equal((await radek(jine)).odpoved_at, null);
    } finally {
      await sql`UPDATE pletarky SET stav = 'spolupracuje' WHERE id = ${pl.a.id}`;
    }
  });

  test('poptávka mezitím zrušená nebo e-shop bez výrobních kroků: text zůstane ke čtení', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const qid = await dotaz(p, o);
    const zapsat = formular(await detailHtml(p), ZAPSAT).hodnoty;
    const akce = [
      ['pletarky/otazka', { ...zapsat, osloveni: String(o), text: 'Napsaný dotaz' }, 'Napsaný dotaz'],
      [`otazky/${qid}/odpoved`, { odpoved: 'Napsaná odpověď', komu: 'ji' }, 'Napsaná odpověď'],
      [`otazky/${qid}/zakaznikovi`, { text: 'Napsaný dotaz zákazníkovi' }, 'Napsaný dotaz zákazníkovi'],
      [`pletarky/${o}/odpoved`, { videna_odpoved: '', zajem: 'ano', cena: '1500', termin: TERMIN, zprava: 'Napsaná zpráva' }, 'Napsaná zpráva'],
    ];
    await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
    for (const [cesta, telo, text] of akce) {
      const html = await neprosel(await u.vse.post(`${p.url}/${cesta}`, telo), p);
      assert.ok(jenKeCteni(vKarte(html)).includes(text), cesta);
      assert.ok(!formulare(vKarte(html)).length, `${cesta}: uzavřená poptávka nenabízí nic`);
    }
    await sql`UPDATE poptavky SET stav = 'nova' WHERE id = ${p.id}`;
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${shop.b.id}`;
    try {
      for (const [cesta, telo, text] of akce) {
        const html = await neprosel(await u.vse.post(`${p.url}/${cesta}`, telo), p);
        assert.ok(!html.includes('id="pletarky"') && jenKeCteni(html).includes(text), `${cesta}: bez karty je text nahoře na stránce`);
      }
    } finally {
      await sql`UPDATE shop_poptavky SET vyrobni_kroky = TRUE WHERE shop_id = ${shop.b.id}`;
    }
    assert.deepEqual([await pocet(p), (await radek(qid)).odpoved_at, (await radek(qid)).zakaznikovi_at, (await oslov(o)).stav], [1, null, null, 'odeslano']);
  });

  // ── Zeptat se zákazníka ──────────────────────────────────────

  test('Zeptat se zákazníka: předvyplněné znění s „…“ se musí potvrdit, dvojklik pošle jeden e-mail, výpadek nic neuloží', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const qid = await dotaz(p, o, 'Jak dlouhý má být rukáv? Božena, 608 000 111');
    const cil = `/${qid}/zakaznikovi#pletarky`;
    const adresa = `${p.url}/otazky/${qid}/zakaznikovi`;
    const uvod = formular(await detailHtml(p), cil);
    assert.equal(uvod.hodnoty.text, 'Jak dlouhý má být rukáv? …, …');
    assert.ok(uvod.html.includes(`<strong>${ZAKAZNICE.email}</strong>`) && uvod.html.includes(`<strong>obchod-${r}@pletarky-test.cz</strong>`) && uvod.html.includes(VYNECHALI));

    const f = formular(await neprosel(await u.vse.post(adresa, uvod.hodnoty), p), cil);
    assert.ok(f.otevreny && alert(f.html).includes('V textu: „…“ zůstalo po vynechaném údaji'));
    assert.equal((await radek(qid)).zakaznikovi_at, null);

    // E-mail zákazníkovi neodejde: nic se neuloží a text zůstane ve formuláři.
    await sql`UPDATE poptavky SET email = 'zakaznice@pletarky-test.invalid' WHERE id = ${p.id}`;
    const vypadek = formular(await neprosel(await u.vse.post(adresa, { text: 'Jak dlouhý chcete rukáv?' }), p), cil);
    assert.ok(alert(vypadek.html).includes('E-mail zákazníkovi neodešel a nic se neuložilo. Zkuste to znovu.') && vypadek.hodnoty.text === 'Jak dlouhý chcete rukáv?');
    await sql`UPDATE poptavky SET email = '' WHERE id = ${p.id}`;
    const bezAdresy = await neprosel(await u.vse.post(adresa, { text: 'Jak dlouhý chcete rukáv?' }), p);
    assert.deepEqual(jenKeCteni(bezAdresy), ['Jak dlouhý chcete rukáv?']);
    await sql`UPDATE poptavky SET email = ${ZAKAZNICE.email} WHERE id = ${p.id}`;
    assert.deepEqual([(await radek(qid)).zakaznikovi_at, await akci(p, 'dotaz-zakaznikovi')], [null, 0]);

    let html = await presmeruje(await u.vse.post(adresa, vypadek.hodnoty), p, 'saved=pletarky-dotaz-zakaznikovi');
    assert.ok(vKarte(html).includes('Dotaz odešel zákazníkovi. Odpověď přijde do schránky obchodu, potom ji předejte pletařce.'));
    assert.ok(vKarte(html).includes('<strong>Čeká na zákazníka</strong>') && !formular(html, cil));
    const poslano = await radek(qid);
    await presmeruje(await u.vse.post(adresa, vypadek.hodnoty), p, 'saved=pletarky-dotaz-zakaznikovi');
    html = await neprosel(await u.vse.post(adresa, { text: 'A výstřih?' }), p);
    assert.ok(alert(html).startsWith('⚠ Dotaz zákazníkovi neodešel. Zákazníka se na to už někdo zeptal, podruhé to odsud nejde. Dál mu pište e-mailem.'), alert(html));
    assert.ok(alert(html).includes('Jak dlouhý chcete rukáv?'), 'co zákazníkovi odešlo');
    assert.deepEqual(jenKeCteni(html), ['A výstřih?']);
    assert.deepEqual([+(await radek(qid)).zakaznikovi_at, await akci(p, 'dotaz-zakaznikovi')], [+poslano.zakaznikovi_at, 1], 'odešel jednou');
  });

  // ── Zastaralá karta ──────────────────────────────────────────

  test('Vybrat ze staré karty: pletařka mezitím změnila cenu, nic se nevybere a karta ukáže novou', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a', 'nabidla');
    const adresa = `${p.url}/pletarky/${o}/vybrat`;
    const stara = formular(await detailHtml(p), `/${o}/vybrat`).hodnoty;
    assert.equal(stara.videna_odpoved, PRED.toISOString());
    await sql`UPDATE poptavky_pletarky SET cena_prace = 1800, odpoved_at = NOW() WHERE id = ${o}`;
    const html = await presmeruje(await u.vse.post(adresa, stara), p, `error=pletarky-zakazka-zmenena&vyber=${o}`);
    assert.match(alert(vKarte(html)), /Pletařka mezitím odpověď změnila\. Zkontrolujte ji a potvrďte znovu\. Božena Pletařka a teď: má zájem, cena za práci 1\s800 Kč, termín /);
    assert.equal((await oslov(o)).stav, 'nabidla');
    // S čerstvou kartou projde; potvrzení uvede cenu a termín, které obsluha vybírá.
    const cerstva = formular(html, `/${o}/vybrat`);
    assert.match(cerstva.html, /data-potvrdit="Vybrat pletařku Božena Pletařka a\? Cena za práci 1\s800 Kč, termín [\d. ]+\. /);
    await presmeruje(await u.vse.post(adresa, cerstva.hodnoty), p, 'saved=pletarky-vyber');
    assert.equal((await oslov(o)).stav, 'vybrana');

    // Dokud neodpověděla, Vybrat na kartě není. Stránka otevřená přes nasazení ho ještě má: s prázdnou
    // odpovědí, když pletařka mezitím odpověděla, a ještě starší bez pole, jako dřív.
    const q = await poptavka();
    const o2 = await osloveni(q, 'a');
    assert.equal(formular(await detailHtml(q), `/${o2}/vybrat`), undefined);
    await presmeruje(await u.vse.post(`${q.url}/pletarky/${o2}/vybrat`, { videna_odpoved: '' }), q, 'error=pletarky-zakazka-bez-nabidky');
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla', cena_prace = 900, termin = ${TERMIN}, odpoved_at = NOW() WHERE id = ${o2}`;
    await presmeruje(await u.vse.post(`${q.url}/pletarky/${o2}/vybrat`, { videna_odpoved: '' }), q, `error=pletarky-zakazka-zmenena&vyber=${o2}`);
    assert.equal((await oslov(o2)).stav, 'nabidla');
    await presmeruje(await u.vse.post(`${q.url}/pletarky/${o2}/vybrat`), q, 'saved=pletarky-vyber');
    assert.equal((await oslov(o2)).stav, 'vybrana');
  });

  test('Změnit odpověď ze staré karty: novější odpověď se nepřepíše, napsané zůstane ve formuláři', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a', 'nabidla');
    const cil = `/${o}/odpoved`;
    const adresa = `${p.url}/pletarky/${o}/odpoved`;
    const stara = formular(await detailHtml(p), cil).hodnoty;
    await sql`UPDATE poptavky_pletarky SET cena_prace = 1800, zprava = 'Nově i s čepicí', odpoved_at = NOW() WHERE id = ${o}`;
    const pred = await oslov(o);
    const napsano = { ...stara, zajem: 'ano', cena: '1200', termin: TERMIN, zprava: 'Z ranního e-mailu' };
    const f = formular(await neprosel(await u.vse.post(adresa, napsano), p), cil);
    assert.ok(f.otevreny && alert(f.html).includes(ZMENENA));
    assert.match(alert(f.html), /Uloženo teď: má zájem, cena za práci 1\s800 Kč, termín /);
    assert.deepEqual(f.hodnoty, { ...napsano, videna_odpoved: pred.odpoved_at.toISOString() });
    assert.deepEqual(await oslov(o), pred, 'nic se nezapsalo');

    // Chybné pole: hodnoty zůstanou taky.
    const spatne = formular(await neprosel(await u.vse.post(adresa, { ...f.hodnoty, cena: '0' }), p), cil);
    assert.deepEqual([spatne.hodnoty.cena, spatne.hodnoty.zprava, (spatne.html.match(/aria-invalid/g) || []).length], ['0', 'Z ranního e-mailu', 1]);
    // Odeslat znovu s tím, co karta ukázala, projde; dvojklik nic nezmění.
    await presmeruje(await u.vse.post(adresa, f.hodnoty), p, 'saved=pletarky-odpoved');
    assert.equal(Number((await oslov(o)).cena_prace), 1200);
    await presmeruje(await u.vse.post(adresa, f.hodnoty), p, 'saved=pletarky-odpoved-stejna');
    // Bez pole (stránka otevřená přes nasazení) jako dřív: zápis bez porovnání, chyba přesměruje.
    const { videna_odpoved: _, ...bezPole } = napsano;
    await presmeruje(await u.vse.post(adresa, { ...bezPole, cena: '1300' }), p, 'saved=pletarky-odpoved');
    await presmeruje(await u.vse.post(adresa, { ...bezPole, cena: '0' }), p, `error=pletarky-odpoved-cena&osloveni=${o}`);
  });

  test('Zapsat dotaz ze staré karty: kolega mezitím vybral jinou, dotaz se jí nezapíše ani druhým odesláním', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const jina = await osloveni(p, 'b', 'nabidla');
    const telo = { ...formular(await detailHtml(p), ZAPSAT).hodnoty, osloveni: String(o), text: 'Vejde se to i na 110?' };
    await presmeruje(await u.vse.post(`${p.url}/pletarky/${jina}/vybrat`, { videna_odpoved: PRED.toISOString() }), p, 'saved=pletarky-vyber');
    const f = formular(await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, telo), p), ZAPSAT);
    assert.ok(f.otevreny && alert(f.html).includes('Pletařka už je vybraná, ostatním se neodpovídá.'));
    assert.deepEqual([f.hodnoty.osloveni, f.hodnoty.text], ['', 'Vejde se to i na 110?'], 'kdo se ptá, vybírá obsluha');
    const podruhe = formular(await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, f.hodnoty), p), ZAPSAT);
    assert.ok(alert(podruhe.html).includes('Vyberte pletařku, která se ptá.'));
    assert.equal(await pocet(p), 0);
  });

  test('pletařka mezitím zrušila registraci: všechny formuláře řeknou proč a napsaný text zůstane ke čtení', async () => {
    await pletarka(shop.b, 'zrusi', 'Cecílie');
    const p = await poptavka();
    await osloveni(p, 'a');
    const o = await osloveni(p, 'zrusi');
    const qid = await dotaz(p, o);
    const zapsat = formular(await detailHtml(p), ZAPSAT).hodnoty;
    assert.equal((await smazatPletarku(sql, pl.zrusi.id)).ok, true);
    const DUVOD = 'Pletařka mezitím zrušila registraci nebo má smazaný profil, u zakázky už není.';
    for (const [cesta, telo, texty, stav] of [
      [`otazky/${qid}/odpoved`, { odpoved: 'Dlouhý.', komu: 'ji' }, ['Dlouhý.'], 404],
      [`otazky/${qid}/zakaznikovi`, { text: 'Jak dlouhý rukáv?' }, ['Jak dlouhý rukáv?'], 404],
      [`pletarky/${o}/odpoved`, { videna_odpoved: '', zajem: 'ano', cena: '900', termin: TERMIN, zprava: 'Z ranního e-mailu' },
        [`Má zájem, cena za práci 900, termín ${TERMIN}`, 'Z ranního e-mailu'], 404],
    ]) {
      const html = await neprosel(await u.vse.post(`${p.url}/${cesta}`, telo), p, stav);
      assert.ok(alert(vKarte(html)).includes(DUVOD), `${cesta}: ${alert(vKarte(html))}`);
      assert.deepEqual(jenKeCteni(html), texty, cesta);
    }
    // Zapsat dotaz jde za jinou pletařku dál, formulář proto zůstane otevřený.
    const f = formular(await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, { ...zapsat, osloveni: String(o), text: 'Kapuci?' }), p), ZAPSAT);
    assert.ok(f.otevreny && alert(f.html).includes(DUVOD));
    assert.deepEqual([f.hodnoty.osloveni, f.hodnoty.text], ['', 'Kapuci?']);
    // Stránka otevřená přes nasazení (bez videna_odpoved) dostane odpověď jako dřív.
    const bezPole = await u.vse.post(`${p.url}/pletarky/${o}/odpoved`, { zajem: 'ne' });
    assert.deepEqual([bezPole.status, await bezPole.text()], [404, 'Oslovení nenalezeno']);
  });

  // ── Dvojklik ─────────────────────────────────────────────────

  test('dvojklik na každý formulář karty: dvě odeslání naráz zapíšou a pošlou všechno jednou', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const druhe = await osloveni(p, 'b');
    /** Totéž dvakrát najednou; vrací obě přesměrování seřazená. */
    const dvakrat = async (cesta, telo) => {
      const odpovedi = await Promise.all([0, 1].map(() => u.vse.post(`${p.url}/${cesta}`, telo)));
      return Promise.all(odpovedi.map(async (res) => {
        assert.equal(res.status, 302, res.status === 302 ? '' : alert(await res.text()));
        return res.headers.get('location').replace(`${p.url}?`, '');
      })).then((adresy) => adresy.sort());
    };
    const naKarte = async (konec) => formular(await detailHtml(p), konec).hodnoty;

    assert.deepEqual(await dvakrat('pletarky/otazka', { ...(await naKarte(ZAPSAT)), osloveni: String(o), text: 'Rukáv?' }), Array(2).fill('saved=pletarky-dotaz#pletarky'));
    const [{ public_id: qid }, ...dalsi] = await sql`SELECT public_id FROM poptavky_otazky WHERE poptavka_id = ${p.id}`;
    assert.equal(dalsi.length, 0);

    assert.deepEqual(await dvakrat(`otazky/${qid}/zakaznikovi`, await naKarte(`/${qid}/zakaznikovi#pletarky`)), Array(2).fill('saved=pletarky-dotaz-zakaznikovi#pletarky'));
    assert.deepEqual(await dvakrat(`otazky/${qid}/odpoved`, { odpoved: 'Dlouhý.', komu: 'vsem', text_ostatnim: 'Rukáv?' }),
      ['saved=pletarky-dotaz-odpoved-stejna#pletarky', 'saved=pletarky-dotaz-odpoved-vsem#pletarky']);
    assert.deepEqual([await pocet(p), await akci(p, 'dotaz'), await akci(p, 'dotaz-zakaznikovi'), await akci(p, 'dotaz-odpoved')], [2, 1, 1, 1]);

    const zapsana = { ...(await naKarte(`/${o}/odpoved`)), zajem: 'ano', cena: '1500', termin: TERMIN };
    assert.deepEqual(await dvakrat(`pletarky/${o}/odpoved`, zapsana), ['saved=pletarky-odpoved#pletarky', 'saved=pletarky-odpoved-stejna#pletarky']);
    assert.deepEqual(await dvakrat(`pletarky/${o}/vybrat`, await naKarte(`/${o}/vybrat`)), ['error=pletarky-zakazka-vybrana#pletarky', 'saved=pletarky-vyber#pletarky']);
    assert.deepEqual([(await oslov(o)).stav, (await oslov(druhe)).stav, await akci(p, 'odpoved'), await akci(p, 'vyber')], ['vybrana', 'nevybrana', 1, 1]);
  });

  // ── Cizí dotaz, práva a rozsah ───────────────────────────────

  test('dotaz jiné poptávky a společné upřesnění 404 s napsaným textem, neplatná adresa 404', async () => {
    const p = await poptavka();
    const jina = await poptavka();
    await osloveni(p, 'a');
    const cizi = await dotaz(jina, await osloveni(jina, 'a'));
    const [{ public_id: upresneni }] = await sql`
      INSERT INTO poptavky_otazky (poptavka_id, text, odpoved, odpoved_at) VALUES (${p.id}, 'Rukáv?', 'Dlouhý', NOW()) RETURNING public_id`;
    for (const qid of [cizi, upresneni, '0'.repeat(32)]) {
      for (const [co, telo, text] of [['odpoved', { odpoved: 'Moje odpověď', komu: 'ji' }, 'Moje odpověď'], ['zakaznikovi', { text: 'Můj dotaz' }, 'Můj dotaz']]) {
        const html = await neprosel(await u.vse.post(`${p.url}/otazky/${qid}/${co}`, telo), p, 404);
        assert.deepEqual(jenKeCteni(html), [text], `${qid} ${co}`);
        assert.ok(!html.includes(jina.cislo));
      }
    }
    for (const qid of ['1', 'A'.repeat(32), cizi.slice(1), `${cizi}0`]) {
      for (const co of ['odpoved', 'zakaznikovi']) {
        const res = await u.vse.post(`${p.url}/otazky/${qid}/${co}`, { odpoved: 'x', komu: 'ji', text: 'x' });
        assert.deepEqual([res.status, await res.text()], [404, 'Dotaz nenalezen'], `${qid} ${co}`);
      }
    }
    assert.deepEqual([(await radek(cizi)).odpoved_at, (await radek(cizi)).zakaznikovi_at], [null, null]);
    // Oslovení jiné poptávky v těle Zapsat dotaz.
    const [{ id: ciziOsloveni }] = await sql`SELECT id FROM poptavky_pletarky WHERE poptavka_id = ${jina.id}`;
    const zpet = formular(await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, { osloveni: String(ciziOsloveni), text: 'Dotaz', externi_id: crypto.randomUUID() }), p), ZAPSAT);
    assert.deepEqual([zpet.hodnoty.osloveni, zpet.hodnoty.text], ['', 'Dotaz'], 'pletařku vybírá obsluha, jiná se nepodstrčí');
    assert.equal(await pocet(jina), 1);
  });

  test('bez práva 403, mimo rozsah 404, ve všech třech routách; nic se nezapíše', async () => {
    const p = await poptavka('c');
    const o = await osloveni(p, 'c');
    const qid = await dotaz(p, o);
    // Omezený na e-shop b tuhle poptávku i vyřizuje, ale e-shop c do jeho rozsahu nepatří.
    await sql`UPDATE poptavky SET vyrizuje = ${u.omezeny.id} WHERE id = ${p.id}`;
    const akce = [
      ['pletarky/otazka', { osloveni: String(o), text: 'Dotaz', externi_id: crypto.randomUUID() }],
      [`otazky/${qid}/odpoved`, { odpoved: 'Odpověď', komu: 'ji' }], [`otazky/${qid}/zakaznikovi`, { text: 'Dotaz' }],
    ];
    for (const [cesta, telo] of akce) {
      assert.equal((await u.bezPrava.post(`${p.url}/${cesta}`, telo)).status, 403, cesta);
      for (const kdo of ['cizi', 'omezeny']) {
        const res = await u[kdo].post(`${p.url}/${cesta}`, telo);
        assert.equal(res.status, 404, `${kdo} ${cesta}`);
        assert.match(await res.text(), /^(?:Poptávka nenalezena|Nenalezeno)$/, 'bez detailu a bez textů poptávky');
      }
    }
    assert.deepEqual([await pocet(p), (await radek(qid)).odpoved_at, (await radek(qid)).zakaznikovi_at], [1, null, null]);
    // Člověk systému c smí.
    assert.equal((await u.vyrizuje.post(`${p.url}/otazky/${qid}/odpoved`, { odpoved: 'Odpověď', komu: 'ji' })).status, 302);
  });

  // ── Ukázky prací při výběru ──────────────────────────────────

  test('Ukázky prací: z prací i ukázek pletařky, jen co je na disku, jen s právem k Pletařkám a dokud jde vybírat', async () => {
    const fotka = () => sharp(crypto.randomBytes(48 * 32 * 3), { raw: { width: 48, height: 32, channels: 3 } }).jpeg().toBuffer();
    await pletarka(shop.b, 'prace', 'Alena');
    await uzivatel('bezPletarek', { vse: true, admin: true, zakazat: ['crm.pletarky'] });
    const p = await poptavka();
    await osloveni(p, 'prace');
    const druha = await osloveni(p, 'a', 'nabidla');
    /** [počet v závorce, adresy náhledů, popisky] u každé pletařky, která ukázky má. */
    const ukazky = (html) => [...vKarte(html).matchAll(/<summary[^>]*>Ukázky prací \((\d+)\)<\/summary>([\s\S]*?)<\/details>/g)]
      .map((m) => [Number(m[1]), [...m[2].matchAll(/<img src="([^"]+)"/g)].map((x) => x[1]), [...m[2].matchAll(/<span>([^<]*)<\/span>/g)].map((x) => dekoduj(x[1]))]);
    assert.deepEqual(ukazky(await detailHtml(p)), [], 'bez obrázku se nic nekreslí');

    // Starší práce se dvěma fotkami (jedna na disku chybí), novější s jednou a ukázka od obsluhy.
    const profil = await pletarkaProEshop(sql, shop.b.id, pl.prace.contact_id);
    for (const [nazev, fotek] of [['Svetr <b>s copánky</b>', 2], ['Zimní čepice', 1]]) {
      const { prace } = await zalozPraci(sql, profil, { externiId: crypto.randomUUID(), nazev, druh: 'jine', rok: null, popis: '' });
      for (let i = 0; i < fotek; i++) await pridatFotku(sql, profil, prace.id, { obsahBase64: (await fotka()).toString('base64') });
    }
    const ukazka = await pridejUkazku(sql, pl.prace.id, { buf: await fotka(), mime: 'image/jpeg' });
    const fotky = await sql`SELECT id, path FROM attachments WHERE pletarka_id = ${pl.prace.id} AND category = 'reference' ORDER BY id`;
    await deleteAttachment(fotky[1].path);
    const naKarte = await verejna(sql, `/crm/pletarky/${pl.prace.id}`);
    const nahled = (id) => `${naKarte}/prilohy/${id}/nahled`;

    const html = await detailHtml(p);
    const ocekavane = [[3, [fotky[2].id, fotky[0].id, ukazka.id].map(nahled), ['Zimní čepice', 'Svetr <b>s copánky</b>']]];
    assert.deepEqual(ukazky(html), ocekavane, 'práce od nejnovější s názvem, potom ukázky');
    assert.ok(vKarte(html).includes(`<a href="${naKarte}">Karta pletařky →</a>`) && !html.includes(pl.prace.id));
    for (const adresa of ocekavane[0][1]) {
      const res = await u.vse.get(adresa);
      assert.deepEqual([res.status, res.headers.get('content-type')], [200, 'image/jpeg'], adresa);
    }
    // Formulář, který neprošel, vykreslí kartu znovu i s nimi.
    const neulozeno = await neprosel(await u.vse.post(`${p.url}/pletarky/otazka`, { osloveni: '', text: 'Dotaz', externi_id: crypto.randomUUID() }), p);
    assert.deepEqual(ukazky(neulozeno), ocekavane);

    // Bez práva k Pletařkám kartu vidí, ukázky ne, a neotevře je ani přímo.
    const bezPrava = await detailHtml(p, u.bezPletarek);
    assert.ok(vKarte(bezPrava).includes('Alena Pletařka prace') && !bezPrava.includes('Ukázky prací') && !bezPrava.includes('/nahled'));
    assert.equal((await u.bezPletarek.get(nahled(ukazka.id))).status, 403);
    // Omezený na e-shop b: ukázka pletařky z e-shopu c pro něj není, svoji otevře.
    const jinde = await pridejUkazku(sql, pl.c.id, { buf: await fotka(), mime: 'image/jpeg' });
    const cizi = `${await verejna(sql, `/crm/pletarky/${pl.c.id}`)}/prilohy/${jinde.id}/nahled`;
    const stavy = async (adresa) => [(await u.omezeny.get(adresa)).status, (await u.vse.get(adresa)).status];
    assert.deepEqual([await stavy(nahled(ukazka.id)), await stavy(cizi)], [[200, 200], [404, 200]]);

    // Víc než dvanáct obrázků: počet je celý, náhledů jen dvanáct.
    for (let i = 0; i < 12; i++) await pridejUkazku(sql, pl.prace.id, { buf: await fotka(), mime: 'image/jpeg', archive: true });
    const [[celkem, nahledy]] = ukazky(await detailHtml(p));
    assert.deepEqual([celkem, nahledy.length, nahledy.slice(0, 3)], [15, 12, ocekavane[0][1]]);

    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${druha}`;
    assert.deepEqual(ukazky(await detailHtml(p)), [], 'po výběru už není z čeho vybírat');
  });

  // ── Seznam ───────────────────────────────────────────────────

  test('seznam: řádek s odkazy na každé záložce a štítek, jen v rozsahu uživatele a jen dotazy, na které jde odpovědět', async () => {
    const starsi = new Date(PRED.getTime() - 86_400_000);
    const mojeB = await poptavka('b', { nazev: `Seznam B ${r}` });
    const mojeC = await poptavka('c', { nazev: `Seznam C ${r}`, prijatoAt: starsi });
    const bezDotazu = await poptavka('b', { nazev: `Bez dotazu ${r}` });
    const nevybrana = await poptavka('b', { nazev: `Nevybraná ${r}` });
    const vyrizuje = (kdo) => sql`UPDATE poptavky SET vyrizuje = ${u[kdo].id} WHERE id = ANY(${[mojeB, mojeC, bezDotazu, nevybrana].map((p) => p.id)})`;
    await dotaz(mojeB, await osloveni(mojeB, 'a'));
    await dotaz(mojeC, await osloveni(mojeC, 'c', 'vybrana'));
    await sql`UPDATE poptavky SET stav = 'domlouva_se' WHERE id = ${mojeC.id}`;
    await osloveni(bezDotazu, 'a');
    await dotaz(nevybrana, await osloveni(nevybrana, 'a', 'nevybrana'));
    await vyrizuje('obe');

    const nactiSeznam = async (kdo, query = '') => {
      const res = await u[kdo].get(`${CESTA}${query}`);
      assert.equal(res.status, 200);
      return res.text();
    };
    const radekSDotazy = (html) => (/data-cekaji-dotazy>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim();
    const odkaz = (p) => `<a href="${p.url}#pletarky">${p.cislo}</a>`;
    // Na každé záložce i s filtrem, od nejstarší, odkazy s veřejným ID; nevybraná už se neptá.
    for (const tab of ['', '?tab=rozpracovane', '?tab=uzavrene', '?tab=ke-smazani', '?tab=vse', `?q=${r}nic`]) {
      assert.equal(radekSDotazy(await nactiSeznam('obe', tab)), `Na odpověď čekají dotazy pletařek: ${odkaz(mojeC)}, ${odkaz(mojeB)}`, tab || 'nove');
    }
    const stitek = async (kdo, p) => {
      const html = await nactiSeznam(kdo, `?tab=vse&q=${p.cislo}`);
      const zacatek = html.indexOf(`data-href="${p.url}"`);
      assert.ok(zacatek > 0, `${p.cislo} je v seznamu`);
      return html.slice(zacatek, html.indexOf('</tr>', zacatek)).includes('Dotaz pletařky');
    };
    assert.deepEqual([await stitek('obe', mojeB), await stitek('obe', mojeC), await stitek('obe', bezDotazu), await stitek('obe', nevybrana)], [true, true, false, false]);
    assert.ok(await stitek('vse', mojeB), 'se Všemi systémy taky');

    // Kdo vyřizuje systém c, vidí i odtud jen jeho dotazy; cizí nic, bez práva 403.
    const systemC = radekSDotazy(await nactiSeznam('vyrizuje', '?tab=uzavrene'));
    assert.ok(systemC.includes(mojeC.cislo) && !systemC.includes(mojeB.cislo));
    assert.equal(radekSDotazy(await nactiSeznam('cizi')), '');
    assert.equal((await u.bezPrava.get(CESTA)).status, 403);
    // Omezený na e-shop b vyřizuje obě, vidí jen tu z b.
    await vyrizuje('omezeny');
    assert.equal(radekSDotazy(await nactiSeznam('omezeny')), `Na odpověď čekají dotazy pletařek: ${odkaz(mojeB)}`);
    await vyrizuje('obe');

    // E-shop bez výrobních kroků kartu nemá, upozornění by nevedlo nikam.
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${shop.c.id}`;
    try {
      assert.equal(radekSDotazy(await nactiSeznam('obe')), `Na odpověď čekají dotazy pletařek: ${odkaz(mojeB)}`);
      assert.equal(await stitek('obe', mojeC), false);
    } finally {
      await sql`UPDATE shop_poptavky SET vyrobni_kroky = TRUE WHERE shop_id = ${shop.c.id}`;
    }
  });

  // ── Nastavení ────────────────────────────────────────────────

  test('nastavení: odkaz do účtu se uloží bez lomítka, chybný neuloží nic, chybějící pole nechá uložený', async () => {
    const adr = await verejna(sql, `/nastaveni/eshopy/${shop.neuplna.id}`);
    const nastaveni = async () => (await sql`SELECT * FROM shop_poptavky WHERE shop_id = ${shop.neuplna.id}`)[0];
    const stranka = async (dotazAdresy = '') => (await u.vse.get(`${adr}?tab=poptavky${dotazAdresy}`)).text();
    const uloz = async (pole) => {
      const res = await u.vse.post(`${adr}/poptavky`, { uchovani_mesicu: '12', povolene_domeny: '', email_upozorneni: '', vyrizuje: '', vyrobni_kroky: '1', ...pole });
      assert.equal(res.status, 302);
      return res.headers.get('location');
    };
    const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';
    let html = await stranka('&upravit=1');
    assert.ok(html.includes('name="pletarky_odkaz"') && html.includes('Vyplňte až po spuštění stránek na webu. E-maily pletařkám pak dostanou tlačítko do účtu.'));
    assert.ok(html.includes('placeholder="https://www.pletarky-test.cz/muj-ucet/zakazky"'), 'ukázka z adresy e-shopu');
    const NA_MIRU = 'Zakázku na míru jde zaplatit jen předem: příze jde pletařce a balík zákazníkovi vznikne, až poptávku přepnete na Poslat zákazníkovi.';
    assert.ok(html.includes(NA_MIRU), 'nápověda přepínače Zakázky z nabídky');
    const expedice = async () => (await u.vse.get(`${adr}?tab=expedice`)).text();
    const BALIK = 'Balík zákazníkovi ze zakázky na míru vznikne, až poptávku přepnete na Poslat zákazníkovi. Starší zaplacené objednávky';
    assert.ok((await expedice()).includes(BALIK), 'nápověda přepínače Balík po zaplacení převodem');

    assert.equal(await uloz({ pletarky_odkaz: ` ${ODKAZ}/ ` }), `${adr}?tab=poptavky&saved=1`);
    assert.equal((await nastaveni()).pletarky_odkaz, ODKAZ);
    assert.equal(hodnotyFormulare(await stranka('&upravit=1'), 'formPoptavky').pletarky_odkaz, ODKAZ);

    const pred = await nastaveni();
    for (const spatny of ['http://www.pletarky-test.cz/muj-ucet', `${ODKAZ}?a=1`, `${ODKAZ}#x`, 'https://a:b@www.pletarky-test.cz/x', 'muj-ucet/zakazky', `https://www.pletarky-test.cz/${'a'.repeat(300)}`,
      // Překlep v doméně a adresa bez stránky: tlačítko v e-mailech by vedlo jinam.
      'https://www.pletarky-tset.cz/muj-ucet/zakazky', 'https://www.pletarky-test.cz', 'https://www.pletarky-test.cz/']) {
      assert.equal(await uloz({ pletarky_odkaz: spatny, uchovani_mesicu: '24' }), `${adr}?tab=poptavky&error=poptavky-odkaz&upravit=1`, spatny.slice(0, 60));
    }
    assert.deepEqual(await nastaveni(), pred, 'chybný odkaz neuloží ani ostatní pole');
    html = await stranka('&error=poptavky-odkaz&upravit=1');
    assert.ok(html.includes('Odkaz do účtu pletařky musí začínat https:// a vést na stránku na webu e-shopu'));
    // Bez www je to tentýž web.
    assert.equal(await uloz({ pletarky_odkaz: ODKAZ.replace('www.', '') }), `${adr}?tab=poptavky&saved=1`);
    await uloz({ pletarky_odkaz: ODKAZ });

    // Formulář bez pole (stránka otevřená přes nasazení, e-shop bez výrobních kroků).
    await uloz({ uchovani_mesicu: '18' });
    assert.deepEqual([(await nastaveni()).pletarky_odkaz, (await nastaveni()).uchovani_mesicu], [ODKAZ, 18]);
    await uloz({ vyrobni_kroky: '' });
    assert.deepEqual([(await nastaveni()).pletarky_odkaz, (await nastaveni()).vyrobni_kroky], [ODKAZ, false]);
    html = await stranka('&upravit=1');
    assert.ok(!html.includes('name="pletarky_odkaz"') && !html.includes(NA_MIRU), 'bez výrobních kroků pole ani nápověda není');
    html = await expedice();
    assert.ok(html.includes('se balík nepodá nikdy. Starší zaplacené objednávky') && !html.includes('zakázky na míru'), 'ani výjimka u balíku');
    await uloz({ vyrobni_kroky: '1' });
    // Vymazání vrátí e-maily k podobě bez tlačítka.
    await uloz({ pletarky_odkaz: '' });
    assert.equal((await nastaveni()).pletarky_odkaz, '');
    assert.ok((await stranka()).includes('Nevyplněný: e-maily pletařkám jsou bez tlačítka do účtu'));
    // Místní web pro zkoušky projde jen mimo produkci (testy běží s NODE_ENV=test).
    await uloz({ pletarky_odkaz: 'http://127.0.0.1:4174/muj-ucet/zakazky' });
    assert.equal((await nastaveni()).pletarky_odkaz, 'http://127.0.0.1:4174/muj-ucet/zakazky');

    // E-shop, který řádek nastavení ještě nemá: první uložení bez pole založí prázdný odkaz.
    const [novy] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address) VALUES (${`karta-novy-${r}`}, ${`Karta nový ${r}`}, 'https://www.pletarky-test.cz', FALSE, '', '') RETURNING id`;
    uklid.shops.push(novy.id);
    const adrNovy = await verejna(sql, `/nastaveni/eshopy/${novy.id}`);
    assert.equal((await u.vse.post(`${adrNovy}/poptavky`, { uchovani_mesicu: '12', povolene_domeny: '', email_upozorneni: '' })).status, 302);
    const VYCHOZI = { pletarky_odkaz: '', prirazka_prace: 0, zakazek_bez_ico: 2, podminky_odkaz: '', nabidka_priloha: '', stitek_v_emailu: true };
    assert.deepEqual({ ...(await sql`SELECT pletarky_odkaz, prirazka_prace, zakazek_bez_ico, podminky_odkaz, nabidka_priloha, stitek_v_emailu FROM shop_poptavky WHERE shop_id = ${novy.id}`)[0] }, VYCHOZI);
  });

  test('nastavení práce pletařek: přirážka, zakázky bez IČO, podmínky, příloha a štítek; chybné neuloží nic, chybějící nechá uložené', async () => {
    const adr = await verejna(sql, `/nastaveni/eshopy/${shop.neuplna.id}`);
    const POLE = ['prirazka_prace', 'zakazek_bez_ico', 'podminky_odkaz', 'nabidka_priloha', 'stitek_v_emailu'];
    const nastaveni = async () => ({ ...(await sql`SELECT prirazka_prace, zakazek_bez_ico, podminky_odkaz, nabidka_priloha, stitek_v_emailu, uchovani_mesicu FROM shop_poptavky WHERE shop_id = ${shop.neuplna.id}`)[0] });
    const stranka = async (dotazAdresy = '') => (await u.vse.get(`${adr}?tab=poptavky${dotazAdresy}`)).text();
    const uloz = async (pole) => {
      const telo = { uchovani_mesicu: '12', povolene_domeny: '', email_upozorneni: '', vyrizuje: '', vyrobni_kroky: '1', ...pole };
      const res = await u.vse.post(`${adr}/poptavky`, Object.entries(telo).flatMap(([k, v]) => [v].flat().map((x) => [k, x])));
      assert.equal(res.status, 302);
      return res.headers.get('location');
    };
    const ulozeno = `${adr}?tab=poptavky&saved=1`;
    const WEB = 'https://www.pletarky-test.cz';
    const dobre = { prirazka_prace: 25, zakazek_bez_ico: 3, podminky_odkaz: `${WEB}/podminky-spoluprace`, nabidka_priloha: `${WEB}/dokumenty/obchodni-podminky.pdf`, stitek_v_emailu: false, uchovani_mesicu: 12 };

    await uloz({});
    let html = await stranka();
    for (const text of ['Nevyplněný: závazné potvrzení zakázky pletařkám neodchází', 'Nevyplněná: nabídka odchází bez přílohy', 'V příloze e-mailu s číslem zásilky', 'Nejvýš 2', '0 %']) assert.ok(html.includes(text), text);
    html = await stranka('&upravit=1');
    for (const text of ['Přirážka k práci pletařky (%)', 'Zakázek bez IČO za 12 měsíců', 'Změna čísla znamená i nové znění podmínek a text na webu.', 'Odkaz na podmínky spolupráce', 'Příloha nabídky (PDF)', 'Podací štítek posílat pletařce e-mailem']) {
      assert.ok(html.includes(text), text);
    }
    const h = hodnotyFormulare(html, 'formPoptavky');
    assert.deepEqual([h.prirazka_prace, h.zakazek_bez_ico, h.podminky_odkaz, h.nabidka_priloha, h.stitek_v_emailu], ['0', '2', '', '', '1']);

    // Vypnutý přepínač pošle jen skryté prázdné pole, zapnutý obojí.
    assert.equal(await uloz({ prirazka_prace: ' 25 ', zakazek_bez_ico: '3', podminky_odkaz: `${WEB}/podminky-spoluprace/`, nabidka_priloha: dobre.nabidka_priloha, stitek_v_emailu: '' }), ulozeno);
    assert.deepEqual(await nastaveni(), dobre);
    html = await stranka();
    for (const text of ['25 %', 'Nejvýš 3', dobre.podminky_odkaz, dobre.nabidka_priloha, 'Neposílá se, v e-mailu je jen číslo zásilky']) assert.ok(html.includes(text), text);
    assert.equal(hodnotyFormulare(await stranka('&upravit=1'), 'formPoptavky').stitek_v_emailu, '', 'vypnutý přepínač formulář pošle, ne vynechá');

    const CIZI = [`http://www.pletarky-test.cz/x`, `${WEB}/x?a=1`, `${WEB}/x#y`, 'https://a:b@www.pletarky-test.cz/x', 'https://www.pletarky-tset.cz/x', WEB, 'podminky'];
    for (const [pole, kod, spatne, text] of [
      ['prirazka_prace', 'prirazka', ['', '-1', '501', '12,5', '1e2', 'x'], 'Přirážka k práci pletařky musí být celé číslo od 0 do 500. Nic se neuložilo.'],
      ['zakazek_bez_ico', 'bez-ico', ['', '-1', '51', '2.5'], 'Zakázek bez IČO za 12 měsíců musí být celé číslo od 0 do 50. Nic se neuložilo.'],
      ['podminky_odkaz', 'podminky', CIZI, 'Odkaz na podmínky spolupráce musí začínat https:// a vést na stránku na webu e-shopu'],
      ['nabidka_priloha', 'priloha', CIZI, 'Adresa přílohy nabídky musí začínat https:// a vést na PDF na webu e-shopu'],
    ]) {
      for (const hodnota of spatne) {
        assert.equal(await uloz({ [pole]: hodnota, uchovani_mesicu: '24' }), `${adr}?tab=poptavky&error=poptavky-${kod}&upravit=1`, `${pole}: ${hodnota}`);
      }
      assert.ok((await stranka(`&error=poptavky-${kod}&upravit=1`)).includes(text), kod);
    }
    assert.deepEqual(await nastaveni(), dobre, 'chybné neuloží ani ostatní pole');
    for (const [pole, krajni] of [['prirazka_prace', ['0', '500']], ['zakazek_bez_ico', ['0', '50']]]) {
      for (const hodnota of krajni) { assert.equal(await uloz({ [pole]: hodnota }), ulozeno); assert.equal((await nastaveni())[pole], Number(hodnota)); }
    }

    // Bez polí v těle (stránka otevřená přes nasazení, vypnuté výrobní kroky) zůstane uložené.
    await uloz({ ...dobre, stitek_v_emailu: ['', '1'] });
    const vse = { ...dobre, stitek_v_emailu: true };
    assert.deepEqual(await nastaveni(), vse);
    await uloz({ uchovani_mesicu: '18' });
    await uloz({ uchovani_mesicu: '18', vyrobni_kroky: '' });
    assert.deepEqual(await nastaveni(), { ...vse, uchovani_mesicu: 18 });
    html = await stranka('&upravit=1');
    for (const pole of POLE) assert.ok(!html.includes(`name="${pole}"`), `bez výrobních kroků ${pole} není`);
    // Adresy jde smazat.
    await uloz({ podminky_odkaz: '', nabidka_priloha: '' });
    assert.deepEqual([(await nastaveni()).podminky_odkaz, (await nastaveni()).nabidka_priloha], ['', '']);
  });
});
