// Zákazník schválil vydanou nabídku (src/nabidky-objednavka.js).
//
// Část A jde bez serveru a databáze: údaje z formuláře, předvyplnění ze
// snímku nabídky, režim a upozornění schválení a karta na detailu nabídky.
// Část B s lokální databází v procesu testu: překážky, schválení převodem
// i dobírkou (objednávka z řádků nabídky, kód dodavatele z poslední
// objednávky, poznámka, poptávka Objednaná bez lhůty mazání, sourozenci
// Zrušení, CRM, zálohovka i se SHOP_SENDS_PAYMENT_EMAIL), povinné potvrzení
// po úpravě odeslané nabídky, zábor odesílání, souběhy (dvojí schválení,
// sourozenci, schválení s odesláním a se založením nabídky, zálohovka
// dvakrát) a zaznamenání schválení bez e-shopu, balík pletařce (doručovací
// údaje z evidence nebo z formuláře, snímek na nabídce, odmítnutí: přepínač
// e-shopu, řádek bez SKU, výběr, smazaný profil, cizí e-shop, chybějící údaje;
// dobírka bez zboží, odpis skladu po schválení dobírky). Zakázka na míru:
// jen předem, výchozí doručení zákazníkovi, zápis na_miru i v souběhu
// s výběrem pletařky, potvrzení změněného termínu dodání; schválení a smazání
// profilu pletařky se nezaseknou.
// Část C proti běžícímu serveru: routa, právo, rozsah, návrat na nabídku
// a balík pletařce (kontakty jen s crm.pletarky, Příjemce balíku na
// detailu objednávky).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/nabidka-objednavka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { vykresliStranku } from './pomocnici/render.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import {
  PLATBY_OBJEDNAVKY, PREKAZKY_DORUCENI, PREKAZKY_SCHVALENI, doruceniKFormulari, jeRadekZbozi, prekazkaSchvaleni,
  rezimSchvaleni, schvalitNabidku, udajeObjednavkyZFormulare, upozorneniSchvaleni, vychoziUdajeObjednavky, vystavZalohovou,
  zaznamenatSchvaleni,
} from '../src/nabidky-objednavka.js';
import { registrujUcetEshopu, zalozPletarku } from '../src/pletarky.js';
import { odeslatNabidku } from '../src/nabidky-odeslani.js';
import { zalozNabidku } from '../src/nabidky.js';
import { issueProformaForOrder } from '../src/routes/eshop-api.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { closeAll } from '../src/db.js';
import { closeBrowser } from '../src/pdf.js';

// Odeslání v procesu testu nesmí nikdy dojít do Resendu.
delete process.env.RESEND_API_KEY;

const FORMULAR = {
  jmeno: 'Jana', prijmeni: 'Nováková', firma: '', ico: '', dic: '', email: 'jana@example.invalid', telefon: '777 123 456',
  ulice: 'Dlouhá 1', mesto: 'Brno', psc: '602 00', stat: '', vydejni_misto_id: '12345', vydejni_misto_nazev: 'Brno, Dlouhá 1 (trafika)',
  platba: 'transfer',
};

// ── A) bez serveru ──────────────────────────────────────────

describe('údaje objednávky z formuláře', () => {
  test('platné údaje: IČO po kontrole, DIČ bez mezer, stát výchozí', () => {
    const { udaje, chyba } = udajeObjednavkyZFormulare({ ...FORMULAR, ico: '279 31 811', dic: 'cz 27931811' });
    assert.equal(chyba, undefined);
    assert.equal(udaje.ico, '27931811');
    assert.equal(udaje.dic, 'CZ27931811');
    assert.equal(udaje.stat, 'Česká republika');
    assert.equal(udaje.platba, 'transfer');
  });

  test('chyby: jméno i příjmení, e-mail, IČO, výdejní místo, platba, délka', () => {
    const kod = (prepis) => udajeObjednavkyZFormulare({ ...FORMULAR, ...prepis }).chyba;
    assert.equal(kod({ prijmeni: '' }), 'jmeno', 'Zásilkovna bez příjmení balík nepřijme');
    assert.equal(kod({ email: 'jana@' }), 'email');
    assert.equal(kod({ ico: '12345678' }), 'ico');
    assert.equal(kod({ vydejni_misto_id: 'Z-BOX 12' }), 'misto');
    assert.equal(kod({ vydejni_misto_nazev: '' }), 'misto');
    assert.equal(kod({ platba: 'card' }), 'platba', 'kartou se platí v pokladně e-shopu');
    assert.equal(kod({ platba: '__proto__' }), 'platba');
    assert.equal(kod({ mesto: 'x'.repeat(101) }), 'dlouhe');
    assert.equal(kod({ platba: 'cod' }), undefined);
  });

  test('doručení pletařce: výdejní místo zákazníka se nebere, údaje pletařky jen s crm.pletarky', () => {
    const pletarce = { ...FORMULAR, doruceni: 'prijemce', vydejni_misto_id: '', vydejni_misto_nazev: '' };
    const bezPrava = udajeObjednavkyZFormulare({ ...pletarce, prijemce_telefon: '111', prijemce_jmeno: 'Podvrh' });
    assert.equal(bezPrava.chyba, undefined);
    assert.equal(bezPrava.udaje.doruceni, 'prijemce');
    assert.equal(bezPrava.udaje.prijemce, null, 'bez práva doplní údaje server z evidence, formulář se nebere');
    assert.deepEqual([bezPrava.udaje.vydejni_misto_id, bezPrava.udaje.vydejni_misto_nazev], ['', '']);

    const kontakty = { prijemce_jmeno: 'Marie', prijemce_prijmeni: 'Pletená', prijemce_telefon: '+420 608 000 111', prijemce_email: '',
      prijemce_misto_id: '123456789012', prijemce_misto_nazev: 'Jihlava (trafika)' };
    const sPravem = udajeObjednavkyZFormulare({ ...pletarce, ...kontakty, vydejni_misto_id: '999' }, { smiPletarky: true });
    assert.deepEqual(sPravem.udaje.prijemce, { jmeno: 'Marie', prijmeni: 'Pletená', telefon: '+420 608 000 111', email: '',
      misto_id: '123456789012', misto_nazev: 'Jihlava (trafika)' });
    assert.equal(sPravem.udaje.vydejni_misto_id, '', 'výdejní místo zákazníka u pletařky nejde do objednávky');

    const kod = (prepis) => udajeObjednavkyZFormulare({ ...pletarce, ...kontakty, ...prepis }, { smiPletarky: true }).chyba;
    assert.equal(kod({ prijemce_telefon: '' }), 'pletarkaFormular');
    assert.equal(kod({ prijemce_prijmeni: ' ' }), 'pletarkaFormular');
    assert.equal(kod({ prijemce_misto_id: '1234567890123' }), 'pletarkaFormular', 'nejvýš 12 číslic');
    assert.equal(kod({ prijemce_misto_id: 'Z-BOX' }), 'pletarkaFormular');
    assert.equal(kod({ prijemce_misto_nazev: '' }), 'pletarkaFormular');
    assert.equal(kod({ prijemce_email: 'marie@' }), 'pletarkaFormular');
    assert.equal(kod({ prijemce_email: 'marie@example.invalid' }), undefined, 'e-mail volitelný, ale platný');
    assert.equal(kod({ doruceni: 'soused' }), 'doruceni');
    assert.equal(kod({ doruceni: '__proto__' }), 'doruceni');
    assert.equal(udajeObjednavkyZFormulare(FORMULAR).udaje.doruceni, 'zakaznik', 'bez volby zákazníkovi jako dřív');
    assert.ok(PREKAZKY_DORUCENI.pletarkaFormular && PREKAZKY_DORUCENI.doruceni);
  });

  test('řádek zboží: SKU mimo pseudopoložky, řádek bez SKU se počítá jako zboží', () => {
    assert.equal(jeRadekZbozi({ sku: 'Prize-1' }), true);
    assert.equal(jeRadekZbozi({ sku: '' }), true);
    for (const sku of ['PRACE', ' prace ', 'DOPRAVA', 'doprava', 'DOBIRKA', 'SLEVA-REG']) assert.equal(jeRadekZbozi({ sku }), false, sku);
  });

  test('předvyplnění ze snímku nabídky: jméno se dělí, e-mail místo jména se nebere', () => {
    const o = vychoziUdajeObjednavky({ jmeno: 'Petr van Dijk', email: 'petr@example.invalid', telefon: '603', firma: 'Hotel', ico: '27931811' });
    assert.deepEqual([o.jmeno, o.prijmeni, o.email, o.ico, o.platba], ['Petr', 'van Dijk', 'petr@example.invalid', '27931811', 'transfer']);
    assert.equal(vychoziUdajeObjednavky({ jmeno: 'x@example.invalid' }).jmeno, '');
  });

  test('režim: aktivní e-shop objednávka, bez e-shopu nebo neaktivní jen zaznamenat', () => {
    assert.equal(rezimSchvaleni({ id: 1, active: true }), 'objednavka');
    assert.equal(rezimSchvaleni({ id: 1, active: false }), 'zaznamenat');
    assert.equal(rezimSchvaleni(null), 'zaznamenat');
  });

  test('jiná schválená nabídka téže poptávky schválení zastaví (druhá ruční faktura)', async () => {
    const n = { id: 'n2', stav: 'rozpracovana', odesila_od: null };
    const p = { shop_order_id: null };
    assert.equal(await prekazkaSchvaleni(n, p, [], null, [{ id: 'n1', stav: 'schvalena' }, n]), 'schvalena');
    assert.equal(await prekazkaSchvaleni(n, p, [], null, [{ id: 'n1', stav: 'zrusena' }, n]), null);
    assert.ok(PREKAZKY_SCHVALENI.schvalena);
  });

  test('upozornění: neodeslaná, po platnosti, změna od odeslání', () => {
    const radky = [{ sku: 'A', nazev: 'A', pocet: 1, cena_za_kus: 100 }];
    const snimek = { radky: [{ sku: 'A', nazev: 'A', pocet: 1, cena: 100 }], soucet: 100 };
    assert.deepEqual(upozorneniSchvaleni({ stav: 'rozpracovana' }, radky, null, '2026-12-07'), { neodeslana: true, poPlatnosti: false, zmena: false });
    assert.deepEqual(upozorneniSchvaleni({ stav: 'odeslana', plati_do: '2026-12-06' }, radky, snimek, '2026-12-07'), { neodeslana: false, poPlatnosti: true, zmena: false });
    assert.deepEqual(upozorneniSchvaleni({ stav: 'odeslana', plati_do: null }, [{ ...radky[0], cena_za_kus: 120 }], snimek, '2026-12-07'),
      { neodeslana: false, poPlatnosti: false, zmena: true });
  });

  test('upozornění na změněný termín dodání jen tam, kde ho zákazník dostal', () => {
    const radky = [{ sku: 'PRACE', nazev: 'Práce', pocet: 1, cena_za_kus: 100 }];
    const snimek = { radky: [{ sku: 'PRACE', nazev: 'Práce', pocet: 1, cena: 100 }], soucet: 100 };
    const u = (dodani_do, posledni, stav = 'odeslana') => upozorneniSchvaleni({ stav, plati_do: null, dodani_do }, radky, posledni, '2026-12-07');
    const bezZmeny = { neodeslana: false, poPlatnosti: false, zmena: false };
    const zmenaTerminu = { neodeslana: false, poPlatnosti: false, zmena: true, dodani: true };
    assert.deepEqual(u(new Date('2027-01-20T00:00:00Z'), { ...snimek, dodani_do: '2027-01-20' }), bezZmeny);
    assert.deepEqual(u('2027-01-21', { ...snimek, dodani_do: '2027-01-20' }), zmenaTerminu);
    assert.deepEqual(u(null, { ...snimek, dodani_do: '2027-01-20' }), zmenaTerminu, 'termín zmizel');
    assert.deepEqual(u('2027-01-20', { ...snimek, dodani_do: null }), zmenaTerminu, 'termín přibyl');
    assert.deepEqual(u('2027-01-20', snimek), bezZmeny, 'odeslaná dřív, než termín v nabídkách byl');
    assert.deepEqual(u('2027-01-21', { ...snimek, dodani_do: '2027-01-20' }, 'rozpracovana'),
      { neodeslana: true, poPlatnosti: false, zmena: false }, 'neodeslanou zákazník neviděl');
  });
});

describe('karta Rozhodnutí zákazníka', () => {
  const N = { id: 'n1', cislo: 'Q26-0001', stav: 'odeslana', shop_id: 2, poptavka_id: 'p1', poptavka_cislo: 'POP26-0001', email: 'a@b.cz' };
  const vykresli = (schvaleni, prepis = {}) => vykresliStranku('../includes/schvaleni-nabidky', {
    schvaleni, n: { ...N, ...prepis }, url: '/ucetnictvi/vydane-nabidky/n1', e: { name: 'Dílna' },
    kc: (x) => `${x} Kč`, soucet: 4589, polozky: [{}, {}], PLATBY_OBJEDNAVKY, PREKAZKY_SCHVALENI, PREKAZKY_DORUCENI,
  });
  const PLETARKA = { id: 'pl1', jmeno: 'Marie Pletená' };
  const KONTAKTY = { jmeno: 'Marie', prijmeni: 'Pletená', telefon: '+420 608 000 111', email: '', misto_id: '4321', misto_nazev: 'Jihlava (trafika)' };
  const sDorucenim = (doruceni, prepis = {}) => ({
    rezim: 'objednavka', prekazka: null, upozorneni: {}, udaje: vychoziUdajeObjednavky({ jmeno: 'Jana Nová', email: 'j@x.cz' }),
    maZbozi: true, bezSku: false, doruceni: { zapnuto: true, pletarka: PLETARKA, duvod: null, kontakty: null, vychozi: 'prijemce', smiPletarky: false, ...doruceni },
    ...prepis,
  });

  test('doručení pletařce bez crm.pletarky: jen jméno, sada zákazníka vypnutá, dobírka skrytá', async () => {
    const html = await vykresli(sDorucenim({}));
    assert.match(html, /name="doruceni" value="prijemce" checked/);
    assert.ok(html.includes('Marie Pletená'));
    assert.match(html, /data-doruceni-sada="zakaznik" hidden disabled/);
    assert.doesNotMatch(html, /name="prijemce_telefon"|608 000 111/, 'kontakty pletařky bez práva ne');
    assert.match(html, /data-platba-dobirka hidden><input type="radio" name="platba" value="cod"\s+disabled>/);
    assert.match(html, /name="platba" value="transfer" checked/);
  });

  test('doručení pletařce s crm.pletarky: kontakty k úpravě; bez výběru pletařky jen důvod a zákazník', async () => {
    const html = await vykresli(sDorucenim({ kontakty: KONTAKTY, smiPletarky: true }));
    assert.match(html, /name="prijemce_telefon"[^>]*value="\+420 608 000 111"[^>]*required/);
    // Výdejní místo jen z mapy Zásilkovny: skrytá pole jen ke čtení, povinný výběr.
    assert.match(html, /data-vyber-mista data-klic="testovaciklic123" data-povinne>\s*<span class="form-label required" id="schPrMisto-popisek">Výdejní místo pletařky<\/span>/);
    assert.match(html, /<input type="text" name="prijemce_misto_id" id="schPrMisto-id" value="4321" maxlength="12" data-vyber-mista-id hidden readonly/);
    assert.match(html, /<input type="text" name="prijemce_misto_nazev" id="schPrMisto-nazev" value="Jihlava \(trafika\)" maxlength="300" data-vyber-mista-nazev hidden readonly/);
    assert.doesNotMatch(html, /name="(prijemce_misto_id|vydejni_misto_id)"[^>]*class="form-control/, 'místo se ručně nezadává');
    // Bez klíče widgetu (server bez PACKETA_API_PASSWORD) ruční pole, ať formulář jde odeslat.
    const bezKlice = await vykresliStranku('../includes/schvaleni-nabidky', {
      schvaleni: sDorucenim({ kontakty: KONTAKTY, smiPletarky: true }), n: N, url: '/ucetnictvi/vydane-nabidky/n1', e: { name: 'Dílna' },
      kc: (x) => `${x} Kč`, soucet: 4589, polozky: [{}, {}], PLATBY_OBJEDNAVKY, PREKAZKY_SCHVALENI, PREKAZKY_DORUCENI, packetaKlic: '',
    });
    assert.match(bezKlice, /name="prijemce_misto_id"[^>]*class="form-control mono"[^>]*value="4321"[^>]*pattern="\[0-9\]\{1,12\}"[^>]*required/);
    assert.match(bezKlice, /Mapa Zásilkovny teď nejde otevřít/);
    const bez = await vykresli(sDorucenim({ pletarka: null, duvod: 'pletarkaVyber', vychozi: 'zakaznik' }));
    assert.match(bez, /name="doruceni" value="prijemce"\s+disabled/);
    assert.ok(bez.includes(PREKAZKY_DORUCENI.pletarkaVyber));
    assert.doesNotMatch(bez, /data-doruceni-sada="prijemce"/);
    assert.match(bez, /name="doruceni" value="zakaznik" checked/);
    assert.doesNotMatch(bez, /data-doruceni-sada="zakaznik" hidden/);
  });

  test('bez přepínače e-shopu volba doručení chybí; bez zboží dobírka nejde', async () => {
    const vypnuto = await vykresli(sDorucenim({ zapnuto: false, pletarka: null, vychozi: 'zakaznik' }));
    assert.doesNotMatch(vypnuto, /name="doruceni"/);
    assert.match(vypnuto, /<input type="text" name="vydejni_misto_id" id="schMisto-id" value="" maxlength="10" data-vyber-mista-id hidden readonly/);
    assert.match(vypnuto, /data-vyber-mista data-klic="testovaciklic123" data-povinne>\s*<span class="form-label required" id="schMisto-popisek">Výdejní místo zákazníka<\/span>/);
    const bezZbozi = await vykresli(sDorucenim({ zapnuto: false, pletarka: null, vychozi: 'zakaznik' }, { maZbozi: false }));
    assert.doesNotMatch(bezZbozi, /value="cod"/);
    assert.match(bezZbozi, /data-platba-bez-zbozi/);
  });

  test('zakázka na míru: platí se předem, příze jde pletařce a balík zákazníkovi až po přepnutí', async () => {
    const html = await vykresli(sDorucenim({ naMiru: true, vychozi: 'zakaznik' }));
    assert.doesNotMatch(html, /value="cod"|data-platba-bez-zbozi|do skladu|u dobírky/);
    assert.match(html, /data-platba-na-miru>Zakázku na míru jde zaplatit jen předem\.<\/p>/);
    assert.match(html, /name="platba" value="transfer" checked/);
    assert.ok(html.includes('Po zaplacení dostane fakturu a příze půjde pletařce.'));
    assert.ok(html.includes('na jméno, e-mail a telefon z fakturace, až poptávku přepnete na Poslat zákazníkovi. Místo'));
    assert.ok(html.includes('<li>Po zaplacení One SEIL požádá web e-shopu o odpis skladu'));
    // Balík pletařce zůstává na výběr, jen není předvolený.
    assert.match(html, /name="doruceni" value="zakaznik" checked/);
    assert.match(html, /name="doruceni" value="prijemce"\s*>/);
    assert.match(html, /data-doruceni-sada="prijemce" hidden disabled/);

    const bezZbozi = await vykresli(sDorucenim({ naMiru: true, vychozi: 'zakaznik' }, { maZbozi: false }));
    assert.ok(bezZbozi.includes('data-platba-na-miru') && !bezZbozi.includes('data-platba-bez-zbozi'), 'jediný důvod');

    // Ostatní nabídky mají texty o skladu a dobírku jako dřív.
    const zbozi = await vykresli(sDorucenim({ naMiru: false, vychozi: 'zakaznik' }));
    assert.ok(zbozi.includes('Po zaplacení dostane fakturu a objednávka půjde do skladu.') && zbozi.includes('Po zaplacení (u dobírky hned) One SEIL'));
    assert.match(zbozi, /value="cod"/);
    assert.doesNotMatch(zbozi, /data-platba-na-miru|fakturu a příze půjde|přepnete na Poslat zákazníkovi/);
    assert.equal(await vykresli(sDorucenim({ vychozi: 'zakaznik' })), zbozi, 'bez příznaku totéž');
  });

  test('zakázka na míru bez vybrané pletařky a s věcmi, které nevychází: řekne to a neblokuje', async () => {
    const html = await vykresli(sDorucenim({ naMiru: true, pletarka: null, duvod: 'pletarkaVyber', vychozi: 'zakaznik' },
      { bezPletarky: true, varovaniPrace: ['V nabídce chybí řádek <Práce>.'] }));
    const seznam = html.match(/data-schvaleni-varovani[^>]*>([\s\S]*?)<\/ul>/)[1];
    assert.deepEqual([...seznam.matchAll(/<li>(.*?)<\/li>/g)].map((x) => x[1]), [
      'Poptávka nemá vybranou pletařku. Vyberte ji, jinak po zaplacení nebude mít kdo plést.', 'V nabídce chybí řádek &lt;Práce&gt;.']);
    assert.match(html, /<button type="submit" class="btn btn-primary"/, 'schválit jde dál');
    const zaznamenat = await vykresli({ rezim: 'zaznamenat', prekazka: null, upozorneni: {}, udaje: {}, bezPletarky: true }, { shop_id: null });
    assert.ok(zaznamenat.includes('Poptávka nemá vybranou pletařku.') && zaznamenat.includes('Zaznamenat schválení'));
  });

  test('změněný termín dodání: varování i souhlas ho jmenují', async () => {
    for (const rezim of ['objednavka', 'zaznamenat']) {
      const html = await vykresli({ rezim, prekazka: null, upozorneni: { zmena: true, dodani: true }, udaje: {} });
      assert.ok(html.includes('Řádky, součet nebo termín dodání se od posledního odeslání změnily.'), rezim);
      assert.ok(html.includes('required> Zákazník souhlasí s aktuálními položkami, cenou a termínem dodání</label>'), rezim);
      const bez = await vykresli({ rezim, prekazka: null, upozorneni: { zmena: true }, udaje: {} });
      assert.ok(bez.includes('Řádky nebo součet se od posledního odeslání změnily.') && bez.includes('required> Zákazník souhlasí s aktuálními položkami a cenou</label>'), rezim);
    }
  });

  test('objednávka: formulář s předvyplněnými údaji, bez varování a bez souhlasu', async () => {
    const html = await vykresli({ rezim: 'objednavka', prekazka: null, upozorneni: {}, udaje: vychoziUdajeObjednavky({ jmeno: 'Jana Nová', email: 'j@x.cz' }) });
    assert.match(html, /data-schvaleni="objednavka"/);
    assert.ok(html.includes('action="/ucetnictvi/vydane-nabidky/n1/schvalit"'));
    assert.match(html, /name="jmeno"[^>]*value="Jana"/);
    assert.doesNotMatch(html, /data-schvaleni-varovani|name="souhlas"/);
  });

  test('změna po odeslání: varování a povinný souhlas; zaznamenat bez formuláře zákazníka', async () => {
    const html = await vykresli({ rezim: 'objednavka', prekazka: null, upozorneni: { zmena: true }, udaje: {} });
    assert.match(html, /data-schvaleni-varovani/);
    assert.match(html, /name="souhlas" value="1" required/);
    const seil = await vykresli({ rezim: 'zaznamenat', prekazka: null, upozorneni: { neodeslana: true }, udaje: {} }, { shop_id: null });
    assert.ok(seil.includes('Zaznamenat schválení'));
    assert.ok(seil.includes('Nabídka je bez e-shopu (SEIL)'));
    assert.ok(seil.includes('Nabídka zákazníkovi zatím neodešla'));
    assert.doesNotMatch(seil, /name="jmeno"/);
  });

  test('s překážkou jen důvod', async () => {
    const html = await vykresli({ rezim: 'objednavka', prekazka: 'identita', upozorneni: {}, udaje: {} });
    assert.ok(html.includes(PREKAZKY_SCHVALENI.identita));
    assert.doesNotMatch(html, /<form/);
  });
});

// ── B) s lokální databází, v procesu testu ──────────────────

describe('schválení nabídky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { shops: [], poptavky: [], kontakty: [] };
  let sql; let eshop; let bezIdentity; let neaktivni;
  const log = { chyby: [], info() {}, warn() {}, error(o, zprava) { this.chyby.push({ ...o, zprava }); } };

  // Doména bez RESEND_API_KEY skončí v [DEV EMAIL], nikam neodejde.
  const email = (kdo) => `${kdo}-${r}@schvaleni-test.cz`;
  /** Poptávka a k ní nabídka (řádky z košíku); vrací { p, n }. */
  async function zaloz(prepis = {}) {
    const { stavNabidky, ...pole } = prepis;
    const p = await zalozPoptavku(sql, {
      shopId: eshop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Schválení ${r}`, jmeno: 'Jana Schválená',
      email: email('jana'), telefon: '777 000 111', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [
        { sku: 'Prize-1', nazev: 'Příze Merino', pocet: 1, cenaZaKus: 4500, poznamka: 'šedá' },
        { sku: 'DOPRAVA', nazev: 'Doprava', pocet: 1, cenaZaKus: 89, poznamka: '' },
      ],
      ...pole,
    });
    uklid.poptavky.push(p.id);
    const z = await zalozNabidku(sql, p.id);
    if (stavNabidky) await sql`UPDATE nabidky SET stav = ${stavNabidky} WHERE id = ${z.id}`;
    return { p, n: z };
  }
  const udaje = (prepis = {}) => udajeObjednavkyZFormulare({ ...FORMULAR, email: email('jana'), ...prepis }).udaje;
  const poptavka = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];
  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];
  const objednavka = async (id) => (await sql`SELECT * FROM shop_orders WHERE id = ${id}`)[0];
  const udalostiNabidky = (id) => sql`SELECT druh, text, detail FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY created_at, id`;
  const udalostiPoptavky = (id) => sql`SELECT druh, text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} ORDER BY created_at, id`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    const shops = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to) VALUES
        (${`sch-ok-${r}`}, ${`Obchod ${r}`}, 'https://obchod.example.invalid', TRUE, ${`Obchod ${r}`}, 'noreply@obchod.example.invalid', 'ahoj@obchod.example.invalid'),
        (${`sch-bez-${r}`}, ${`Bez identity ${r}`}, 'https://bez.example.invalid', TRUE, '', '', ''),
        (${`sch-neakt-${r}`}, ${`Neaktivní ${r}`}, 'https://neakt.example.invalid', FALSE, ${`Neaktivní ${r}`}, 'noreply@neakt.example.invalid', '')
      RETURNING *`;
    [eshop, bezIdentity, neaktivni] = shops;
    uklid.shops.push(...shops.map((s) => s.id));
    // Vlastní řada objednávek: bez ní by první objednávka byla 10001 a záložní
    // číslo zálohovky ZF-<rok>-10001 by se mohlo srazit s jinou v databázi.
    await sql`
      INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
      VALUES (${`Test ${r}`}, '', ${eshop.id}, 'objednavka', ${`s${r}NNNN`}, 0, 4, TRUE)`;
    // Starší objednávka e-shopu s kódem dodavatele příze (SKU jinou velikostí písmen).
    const [stara] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, total_price, created_at)
      VALUES (${`stara${r}`}, ${eshop.id}, ${`stara${r}`}, 'Vyřízena', 'Bankovní převod', ${email('stara')}, 100, NOW() - interval '30 days')
      RETURNING id`;
    await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price)
              VALUES (${stara.id}, 'PRIZE-1', 'DOD-777', 'Příze Merino', 1, 100)`;
  });

  after(async () => {
    delete process.env.SHOP_SENDS_PAYMENT_EMAIL;
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`;
    const ids = obj.map((o) => o.id);
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky}) OR shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky}) OR shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty}) OR email LIKE ${`%-${r}@schvaleni-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    await closeBrowser(); // PDF zálohovky drží prohlížeč, jinak by proces testu neskončil
  });

  test('překážky: bez identity, uzavřená, poptávka s objednávkou, zábor odesílání, neexistující', async () => {
    const bez = await zaloz({ shopId: bezIdentity.id });
    assert.deepEqual(await schvalitNabidku(sql, bez.n.id, udaje(), { log }), { chyba: 'identita' });
    const zrusena = await zaloz({ stavNabidky: 'zrusena' });
    assert.deepEqual(await schvalitNabidku(sql, zrusena.n.id, udaje(), { log }), { chyba: 'stav' });
    const zabor = await zaloz();
    await sql`UPDATE nabidky SET odesila_od = NOW() WHERE id = ${zabor.n.id}`;
    assert.deepEqual(await schvalitNabidku(sql, zabor.n.id, udaje(), { log }), { chyba: 'odesilaSe' }, 'během odesílání ne');
    const neakt = await zaloz({ shopId: neaktivni.id });
    assert.deepEqual(await schvalitNabidku(sql, neakt.n.id, udaje(), { log }), { chyba: 'rezim' }, 'neaktivní e-shop jen zaznamenat');
    assert.deepEqual(await schvalitNabidku(sql, 'neexistuje-0000', udaje(), { log }), { nenalezena: true });
    assert.equal((await poptavka(bez.p.id)).shop_order_id, null);
  });

  test('převodem: objednávka z řádků nabídky s kódem dodavatele, poptávka Objednaná, sourozenec Zrušený, zálohovka odejde', async () => {
    process.env.SHOP_SENDS_PAYMENT_EMAIL = '1';
    const { p, n } = await zaloz({ smazatPo: '2027-06-30' });
    const sourozenec = await zalozNabidku(sql, p.id);
    await sql`UPDATE nabidky_polozky SET cena_za_kus = 4600 WHERE nabidka_id = ${sourozenec.id} AND sku = 'Prize-1'`;

    const v = await schvalitNabidku(sql, n.id, udaje({ ico: '27931811' }), { log });
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(v.upozorneni, []);

    const o = await objednavka(v.orderId);
    assert.equal(o.shop_id, eshop.id);
    assert.equal(o.status, 'Přijata');
    assert.equal(o.payment_method, 'Bankovní převod');
    assert.equal(Number(o.total_price), 4589);
    assert.deepEqual([o.first_name, o.last_name, o.email, o.ic], ['Jana', 'Nováková', email('jana'), '27931811']);
    assert.equal(o.notes, `Z nabídky ${n.cislo} (poptávka ${p.cislo}).`);
    assert.match(v.orderNumber, new RegExp(`^s${r}0001$`), 'číslo z řady e-shopu');
    const polozky = await sql`SELECT sku, supplier_code, name, quantity, price FROM shop_order_items WHERE order_id = ${o.id} ORDER BY id`;
    assert.deepEqual(polozky.map((x) => [x.sku, x.supplier_code, x.name, x.quantity, Number(x.price)]),
      [['Prize-1', 'DOD-777', 'Příze Merino', 1, 4500], ['DOPRAVA', '', 'Doprava', 1, 89]], 'kód dodavatele z poslední objednávky téhož SKU');

    const nPo = await nabidka(n.id);
    assert.equal(nPo.stav, 'schvalena');
    assert.equal(nPo.shop_order_id, o.id);
    assert.ok(nPo.rozhodnuto_at);
    assert.equal((await nabidka(sourozenec.id)).stav, 'zrusena', 'otevřený sourozenec zrušen');

    const po = await poptavka(p.id);
    assert.equal(po.shop_order_id, o.id);
    assert.equal(po.stav, 'objednana');
    assert.equal(po.smazat_po, null, 'lhůtu teď řídí objednávka');
    assert.ok(o.crm_contact_id);
    uklid.kontakty.push(o.crm_contact_id);

    const [zf] = await sql`SELECT id, number, total_amount FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'proforma'`;
    assert.ok(zf, 'zálohová faktura vystavená');
    assert.equal(Number(zf.total_amount), 4589);
    const un = await udalostiNabidky(n.id);
    assert.ok(un.some((x) => x.druh === 'rozhodnuti' && x.text.includes(`vytvořena objednávka #${v.orderNumber}`)
      && x.text.includes('nabídka zákazníkovi neodešla')), 'schváleno s upozorněním, že neodešla');
    assert.ok(un.some((x) => x.text === `Zálohová faktura ${zf.number} odeslána na ${email('jana')}`), 'e-mail se zálohovkou odešel i s přepínačem');
    const up = await udalostiPoptavky(p.id);
    assert.ok(up.some((x) => x.druh === 'objednavka' && x.text.startsWith(`Zákazník schválil nabídku ${n.cislo}, vytvořena objednávka`)));
    assert.ok(up.some((x) => x.druh === 'stav' && x.detail.na === 'objednana'));
    assert.ok((await udalostiNabidky(sourozenec.id)).some((x) => x.text.includes(`Zákazník schválil jinou nabídku (${n.cislo})`)));

    // Zálohovka podruhé (tlačítko na kartě řetězu) nic nezdvojí.
    assert.equal(await vystavZalohovou(sql, log, { nabidkaId: n.id, orderId: o.id, orderNumber: v.orderNumber, email: email('jana') }), 'uz');
    assert.equal((await sql`SELECT 1 FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'proforma'`).length, 1);
  });

  test('dobírkou: bez zálohovky', async () => {
    const { n } = await zaloz({ email: email('dobirka') });
    const v = await schvalitNabidku(sql, n.id, udaje({ platba: 'cod', email: email('dobirka') }), { log });
    assert.equal(v.ok, true);
    const o = await objednavka(v.orderId);
    assert.equal(o.payment_method, 'Dobírka');
    assert.equal((await sql`SELECT 1 FROM accounting_invoices WHERE order_id = ${o.id}`).length, 0);
    uklid.kontakty.push(o.crm_contact_id);
  });

  test('po úpravě odeslané nabídky chce schválení potvrzení zákazníka', async () => {
    const { n } = await zaloz({ email: email('zmena') });
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    await sql`UPDATE nabidky_polozky SET cena_za_kus = 4000 WHERE nabidka_id = ${n.id} AND sku = 'Prize-1'`;
    const u = udaje({ platba: 'cod', email: email('zmena') });
    assert.deepEqual(await schvalitNabidku(sql, n.id, u, { log }), { chyba: 'potvrzeni' });
    const v = await schvalitNabidku(sql, n.id, u, { log, potvrzeno: true });
    assert.equal(v.ok, true);
    assert.equal(Number((await objednavka(v.orderId)).total_price), 4089, 'objednávka z aktuálních řádků');
    assert.ok((await udalostiNabidky(n.id)).some((x) => x.druh === 'rozhodnuti' && x.text.includes('zákazník souhlasí s aktuálními položkami a cenou')));
  });

  test('souběh: dvojí schválení i dva sourozenci dají jednu objednávku a žádnou otevřenou nabídku', async () => {
    const { p, n } = await zaloz({ email: email('dvojklik') });
    const u = udaje({ platba: 'cod', email: email('dvojklik') });
    const vysledky = await Promise.all([schvalitNabidku(sql, n.id, u, { log }), schvalitNabidku(sql, n.id, u, { log })]);
    assert.equal(vysledky.filter((v) => v.ok).length, 1);
    assert.equal(vysledky.filter((v) => v.chyba === 'stav').length, 1);

    const druha = await zaloz({ email: email('sourozenci') });
    const s2 = await zalozNabidku(sql, druha.p.id);
    const u2 = udaje({ platba: 'cod', email: email('sourozenci') });
    const oba = await Promise.all([schvalitNabidku(sql, druha.n.id, u2, { log }), schvalitNabidku(sql, s2.id, u2, { log })]);
    assert.equal(oba.filter((v) => v.ok).length, 1);
    assert.deepEqual(oba.filter((v) => !v.ok).map((v) => v.chyba), ['stav'], 'druhý najde svou nabídku zrušenou');
    const stavy = (await sql`SELECT stav FROM nabidky WHERE poptavka_id = ${druha.p.id} ORDER BY stav`).map((x) => x.stav);
    assert.deepEqual(stavy, ['schvalena', 'zrusena']);
    assert.equal((await sql`SELECT 1 FROM shop_orders WHERE notes LIKE ${`%(poptávka ${druha.p.cislo}).`}`).length, 1);
    assert.equal((await sql`SELECT 1 FROM shop_orders WHERE notes LIKE ${`%(poptávka ${p.cislo}).`}`).length, 1);
  });

  test('souběh se odesláním a se založením nabídky: žádný deadlock, pod Objednanou nic otevřeného', async () => {
    const { p, n } = await zaloz({ email: email('soubeh') });
    const u = udaje({ platba: 'cod', email: email('soubeh') });
    const [schvaleni, odeslani, zalozeni] = await Promise.all([
      schvalitNabidku(sql, n.id, u, { log }),
      odeslatNabidku(sql, n.id),
      zalozNabidku(sql, p.id).catch((err) => ({ chyba: err.message })),
    ]);
    assert.ok(schvaleni.ok || schvaleni.chyba === 'odesilaSe', JSON.stringify(schvaleni));
    assert.ok(odeslani.ok || ['stav', 'brzy'].includes(odeslani.chyba), JSON.stringify(odeslani));
    assert.ok(zalozeni, 'založení doběhlo');
    const pop = await poptavka(p.id);
    if (pop.stav === 'objednana') {
      const otevrene = await sql`SELECT 1 FROM nabidky WHERE poptavka_id = ${p.id} AND stav IN ('rozpracovana', 'odeslana')`;
      assert.equal(otevrene.length, 0, 'pod Objednanou poptávkou žádná otevřená nabídka');
    }
  });

  test('bez e-shopu (SEIL) a u neaktivního e-shopu jen Schválená, poptávka bez lhůty mazání', async () => {
    const seil = await zaloz({ shopId: null });
    assert.deepEqual(await schvalitNabidku(sql, seil.n.id, udaje(), { log }), { chyba: 'rezim' });
    assert.deepEqual(await zaznamenatSchvaleni(sql, seil.n.id, { log }), { ok: true });
    const n = await nabidka(seil.n.id);
    assert.equal(n.stav, 'schvalena');
    assert.equal(n.shop_order_id, null);
    const p = await poptavka(seil.p.id);
    assert.equal(p.smazat_po, null);
    assert.equal(p.shop_order_id, null);
    assert.ok((await udalostiNabidky(n.id)).some((x) => x.text.includes('fakturu je potřeba vystavit ručně')));
    // Schválená nabídka SEIL objednávku nemá: další nabídka k poptávce by vedla k druhé faktuře.
    assert.deepEqual(await zalozNabidku(sql, seil.p.id), { chyba: 'schvalena' });

    const neakt = await zaloz({ shopId: neaktivni.id });
    assert.deepEqual(await zaznamenatSchvaleni(sql, neakt.n.id, { log }), { ok: true });
    const aktivni = await zaloz();
    assert.deepEqual(await zaznamenatSchvaleni(sql, aktivni.n.id, { log }), { chyba: 'rezim' }, 'u aktivního e-shopu vzniká objednávka');
  });

  test('přepínač bez poslatVzdy zálohovku jen vystaví (chování API beze změny)', async () => {
    process.env.SHOP_SENDS_PAYMENT_EMAIL = '1';
    const { n } = await zaloz({ email: email('api') });
    const v = await schvalitNabidku(sql, n.id, udaje({ platba: 'cod', email: email('api') }), { log });
    const z = await issueProformaForOrder(sql, log, v.orderId);
    assert.ok(z.proforma);
    assert.equal(z.odeslano, false);
    assert.equal(z.chyba, null);
  });
});

describe('balík pletařce', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { shops: [], poptavky: [] };
  let sql; let zap; let vyp; let cizi; let bezKroku;
  const log = { info() {}, warn() {}, error() {} };
  const email = (kdo) => `${kdo}-${r}@pletarce-test.cz`;
  const odpisy = [];
  const odpisSkladu = async (_sql, _log, o) => { odpisy.push(o.orderId); return []; };
  const MISTO = 'Jihlava, Masarykovo nám. 1 (trafika)';
  const S_PRACI = [
    { sku: 'Prize-1', nazev: 'Příze Merino', pocet: 3, cenaZaKus: 300, poznamka: '' },
    { sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1, cenaZaKus: 2500, poznamka: '' },
  ];

  async function eshop(klic, zakazky, kroky = true) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`plb-${klic}-${r}`}, ${`Pletařce ${klic} ${r}`}, 'https://pletarce.example.invalid', TRUE, ${`Pletařce ${r}`}, 'noreply@pletarce.example.invalid', '')
      RETURNING *`;
    uklid.shops.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, zakazky_z_nabidky) VALUES (${s.id}, ${kroky}, ${zakazky})`;
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Pl ${klic} ${r}`}, '', ${s.id}, 'objednavka', ${`${klic}${r}NNNN`}, 0, 4, TRUE)`;
    return s;
  }
  async function pletarka(s, klic, { telefon = '+420 608 000 111', misto = '4321', stav = 'spolupracuje' } = {}) {
    return sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email: email(`pl-${klic}`), jmeno: 'Marie', prijmeni: `Pletařka ${klic}`, telefon });
      return zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', stav, emailOverenAt: new Date(),
        profil: { vydejni_misto_id: misto, vydejni_misto: misto ? MISTO : '' },
      });
    });
  }
  async function zaloz(s, { polozky = S_PRACI, vybrana = null, stavOsloveni = 'vybrana' } = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: s.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Svetr ${r}`, jmeno: 'Jana Zákaznice',
      email: email('jana'), telefon: '777 000 111', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [], polozky,
    });
    uklid.poptavky.push(p.id);
    if (vybrana) await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${p.id}, ${vybrana.id}, ${stavOsloveni})`;
    const n = await zalozNabidku(sql, p.id);
    return { p, n };
  }
  const pletarce = (prepis = {}, volby = {}) => udajeObjednavkyZFormulare({
    ...FORMULAR, email: email('jana'), doruceni: 'prijemce', vydejni_misto_id: '', vydejni_misto_nazev: '', ...prepis,
  }, volby).udaje;
  const schval = (n, u) => schvalitNabidku(sql, n.id, u, { log, odpisSkladu });
  const objednavka = async (id) => (await sql`SELECT * FROM shop_orders WHERE id = ${id}`)[0];
  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    zap = await eshop('z', true);
    vyp = await eshop('v', false);
    cizi = await eshop('c', true);
    bezKroku = await eshop('b', true, false);
  });

  after(async () => {
    if (!sql) return;
    const ids = (await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${uklid.shops})`).map((o) => o.id);
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM pletarky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@pletarce-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    await closeBrowser(); // zálohovka u balíku pletařce znovu spustila prohlížeč PDF
  });

  test('převodem pletařce: doručovací údaje pletařky bez adresy, fakturace zákazníka, snímek na nabídce, odpis až po platbě', async () => {
    const pl = await pletarka(zap, 'a');
    const { n } = await zaloz(zap, { vybrana: pl });
    const v = await schval(n, pletarce());
    assert.equal(v.ok, true, JSON.stringify(v));
    const o = await objednavka(v.orderId);
    assert.deepEqual([o.first_name, o.last_name, o.email, o.phone, o.address, o.city], ['Jana', 'Nováková', email('jana'), '777 123 456', 'Dlouhá 1', 'Brno'],
      'fakturace, e-mail a doklady zákazníkovi');
    assert.deepEqual([o.shipping_first_name, o.shipping_last_name, o.shipping_phone], ['Marie', 'Pletařka a', '+420 608 000 111']);
    assert.deepEqual([o.shipping_company, o.shipping_address, o.shipping_city, o.shipping_zip], ['', '', '', ''], 'adresa pletařky se neposílá');
    assert.deepEqual([o.pickup_point_id, o.pickup_point_name], ['4321', MISTO]);
    assert.equal(o.payment_method, 'Bankovní převod');

    const nPo = await nabidka(n.id);
    assert.equal(nPo.doruceni, 'prijemce');
    assert.equal(nPo.prijemce_pletarka_id, pl.id);
    assert.deepEqual([nPo.prijemce_jmeno, nPo.prijemce_prijmeni, nPo.prijemce_telefon, nPo.prijemce_email],
      ['Marie', 'Pletařka a', '+420 608 000 111', email('pl-a')], 'snímek z evidence, e-mail z kontaktu');
    const [u] = await sql`SELECT text, detail FROM nabidky_udalosti WHERE nabidka_id = ${n.id} AND druh = 'rozhodnuti'`;
    assert.ok(u.text.includes('balík pletařce Marie Pletařka a'), u.text);
    assert.equal(u.detail.pletarkaId, pl.id);
    assert.ok((await sql`SELECT 1 FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'proforma'`).length, 'zálohovka');
    assert.ok(!odpisy.includes(o.id), 'převod odepíše sklad až po zaplacení');

    // Snímek drží, i když se profil pletařky později změní.
    await sql`UPDATE pletarky SET vydejni_misto_id = '9999' WHERE id = ${pl.id}`;
    assert.equal((await objednavka(v.orderId)).pickup_point_id, '4321');
  });

  test('odmítnutí: přepínač e-shopu, řádek bez SKU, bez výběru, smazaný profil, cizí e-shop, chybějící údaje', async () => {
    const plV = await pletarka(vyp, 'v');
    assert.deepEqual(await schval((await zaloz(vyp, { vybrana: plV })).n, pletarce()), { chyba: 'pletarkaEshop' });

    const pl = await pletarka(zap, 'b');
    const bezSku = await zaloz(zap, { vybrana: pl, polozky: [{ sku: '', nazev: 'Svetr', pocet: 1, cenaZaKus: 4500, poznamka: '' }] });
    assert.deepEqual(await schval(bezSku.n, pletarce()), { chyba: 'pletarkaSku' });

    assert.deepEqual(await schval((await zaloz(zap)).n, pletarce()), { chyba: 'pletarkaVyber' });
    assert.deepEqual(await schval((await zaloz(zap, { vybrana: pl, stavOsloveni: 'nabidla' })).n, pletarce()), { chyba: 'pletarkaVyber' },
      'jen vybraná, ne ta, která nabídla');

    const plS = await pletarka(zap, 's');
    const smazana = await zaloz(zap, { vybrana: plS });
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${plS.id}`;
    assert.deepEqual(await schval(smazana.n, pletarce()), { chyba: 'pletarkaSmazana' });

    const plC = await pletarka(cizi, 'c');
    assert.deepEqual(await schval((await zaloz(zap, { vybrana: plC })).n, pletarce()), { chyba: 'pletarkaCiziEshop' });

    const plT = await pletarka(zap, 't', { telefon: '' });
    const bezTelefonu = await zaloz(zap, { vybrana: plT });
    assert.deepEqual(await schval(bezTelefonu.n, pletarce()), { chyba: 'pletarkaUdaje' }, 'bez práva z evidence, telefon chybí');
    const plM = await pletarka(zap, 'm', { misto: '' });
    assert.deepEqual(await schval((await zaloz(zap, { vybrana: plM })).n, pletarce()), { chyba: 'pletarkaUdaje' }, 'výdejní místo chybí');
    assert.equal((await sql`SELECT 1 FROM poptavky WHERE id = ${bezTelefonu.p.id} AND shop_order_id IS NOT NULL`).length, 0, 'nic nevzniklo');

    // S crm.pletarky doplní obsluha telefon ve formuláři; platí jen pro tuto zásilku.
    const sPravem = pletarce({ prijemce_jmeno: 'Marie', prijemce_prijmeni: 'Pletařka t', prijemce_telefon: '+420 777 999 888',
      prijemce_email: '', prijemce_misto_id: '4321', prijemce_misto_nazev: MISTO }, { smiPletarky: true });
    const v = await schval(bezTelefonu.n, sPravem);
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal((await objednavka(v.orderId)).shipping_phone, '+420 777 999 888');
    assert.equal((await nabidka(bezTelefonu.n.id)).prijemce_telefon, '+420 777 999 888');
  });

  test('pletařka přepnutá na nespolupracuje vybranou zakázku dokončí', async () => {
    const pl = await pletarka(zap, 'n');
    const { n } = await zaloz(zap, { vybrana: pl });
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${pl.id}`;
    const v = await schval(n, pletarce());
    assert.equal(v.ok, true, JSON.stringify(v));
  });

  const zakaznikovi = (prepis = {}) => udajeObjednavkyZFormulare({ ...FORMULAR, email: email('jana'), ...prepis }).udaje;
  const [PRIZE, PRACE] = S_PRACI;
  const DOPRAVA = { sku: 'doprava', nazev: 'Doprava', pocet: 1, cenaZaKus: 89, poznamka: '' };

  test('dobírka zákazníkovi: bez zboží odmítnuta, se zbožím odpis skladu hned po schválení', async () => {
    const jenDoprava = await zaloz(zap, { polozky: [DOPRAVA] });
    assert.deepEqual(await schval(jenDoprava.n, zakaznikovi({ platba: 'cod' })), { chyba: 'dobirkaBezZbozi' });
    const prevodem = await schval(jenDoprava.n, zakaznikovi());
    assert.equal(prevodem.ok, true, 'bez zboží převodem jde, jen nepůjde do skladu');

    const { n } = await zaloz(zap, { polozky: [PRIZE, DOPRAVA] });
    const v = await schval(n, zakaznikovi({ platba: 'cod' }));
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.ok(odpisy.includes(v.orderId), 'dobírka žádá odpis hned po schválení');
    const nPo = await nabidka(n.id);
    assert.deepEqual([nPo.doruceni, nPo.prijemce_jmeno, nPo.prijemce_pletarka_id, nPo.na_miru], ['zakaznik', '', null, false]);
    const o = await objednavka(v.orderId);
    assert.deepEqual([o.shipping_first_name, o.pickup_point_id], ['Jana', '12345'], 'zákazníkovi jako dřív');
  });

  test('zakázka na míru jen předem: s řádkem práce i jen s vybranou pletařkou, zákazníkovi i pletařce', async () => {
    assert.equal(PREKAZKY_DORUCENI['dobirka-zakazka'], 'Zakázku na míru jde zaplatit jen předem.');
    const pl = await pletarka(zap, 'd');
    const pripady = [
      [await zaloz(zap), zakaznikovi({ platba: 'cod' })],
      [await zaloz(zap, { polozky: [PRACE, DOPRAVA] }), zakaznikovi({ platba: 'cod' })],
      [await zaloz(zap, { vybrana: pl, polozky: [PRIZE] }), zakaznikovi({ platba: 'cod' })],
      [await zaloz(zap, { vybrana: pl }), pletarce({ platba: 'cod' })],
      [await zaloz(vyp), zakaznikovi({ platba: 'cod' })],
    ];
    for (const [{ p, n }, u] of pripady) {
      assert.deepEqual(await schval(n, u), { chyba: 'dobirka-zakazka' });
      assert.deepEqual([(await nabidka(n.id)).stav, (await nabidka(n.id)).na_miru], ['rozpracovana', false]);
      assert.equal((await sql`SELECT shop_order_id FROM poptavky WHERE id = ${p.id}`)[0].shop_order_id, null, 'nic nevzniklo');
    }
    // Převodem projde, i když ještě není nikdo vybraný (první případ).
    for (const [{ n }] of [pripady[0], pripady[2]]) {
      const v = await schval(n, zakaznikovi());
      assert.equal(v.ok, true, JSON.stringify(v));
      const nPo = await nabidka(n.id);
      assert.deepEqual([nPo.na_miru, nPo.doruceni, nPo.prijemce_pletarka_id], [true, 'zakaznik', null]);
      assert.ok(!odpisy.includes(v.orderId), 'sklad odepíše až zaplacení');
    }
  });

  test('e-shop bez výrobních kroků: práce v nabídce nic nemění, dobírka i předvolba jako dřív', async () => {
    const pl = await pletarka(bezKroku, 'k');
    assert.deepEqual(await schval((await zaloz(bezKroku, { vybrana: pl })).n, pletarce({ platba: 'cod' })), { chyba: 'pletarkaDobirka' });
    const { p, n } = await zaloz(bezKroku, { vybrana: pl });
    const volba = await doruceniKFormulari(sql, { shop_id: bezKroku.id, poptavka_id: p.id }, { polozky: [{ sku: 'PRACE' }] });
    assert.deepEqual([volba.naMiru, volba.vychozi, volba.duvod], [false, 'prijemce', null]);
    const v = await schval(n, zakaznikovi({ platba: 'cod' }));
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal((await nabidka(n.id)).na_miru, false);
  });

  test('souběh s výběrem: platí to, co je pravda ve chvíli schválení', async () => {
    const pl = await pletarka(zap, 'x');
    /** Schválení čeká na zámek poptávky, dokud druhá transakce výběr nezmění. */
    const soucasne = async (z, zmena, schvaleni) => (await soubeh(sql, async (tx) => {
      await tx`SELECT 1 FROM poptavky WHERE id = ${z.p.id} FOR UPDATE`;
      await zmena(tx);
    }, [schvaleni]))[0];
    const naDobirku = (z) => (s) => schvalitNabidku(s, z.n.id, zakaznikovi({ platba: 'cod' }), { log, odpisSkladu });
    const vyber = (z) => (tx) => tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${z.p.id}, ${pl.id}, 'vybrana')`;

    const pribyla = await zaloz(zap, { polozky: [PRIZE] });
    assert.deepEqual(await soucasne(pribyla, vyber(pribyla), naDobirku(pribyla)), { chyba: 'dobirka-zakazka' });
    const ubyla = await zaloz(zap, { polozky: [PRIZE], vybrana: pl });
    const v = await soucasne(ubyla, (tx) => tx`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE poptavka_id = ${ubyla.p.id}`, naDobirku(ubyla));
    assert.deepEqual([v.ok, (await nabidka(ubyla.n.id)).na_miru], [true, false], JSON.stringify(v));

    const neaktivni = await eshop('n', false);
    await sql`UPDATE shops SET active = FALSE WHERE id = ${neaktivni.id}`;
    const bezObjednavky = await zaloz(neaktivni, { polozky: [PRIZE] });
    assert.deepEqual(await soucasne(bezObjednavky, vyber(bezObjednavky), (s) => zaznamenatSchvaleni(s, bezObjednavky.n.id, { log })), { ok: true });
    assert.equal((await nabidka(bezObjednavky.n.id)).na_miru, true);
  });

  test('souběh se smazáním profilu: schválení zamyká nejdřív profil, potom oslovení, stejně jako smazání', async () => {
    const pl = await pletarka(zap, 'zamek');
    const { n } = await zaloz(zap, { vybrana: pl });
    // Smazání má profil a teprve pak sáhne na oslovení.
    const mazani = await drzet((tx) => tx`SELECT 1 FROM pletarky WHERE id = ${pl.id} FOR UPDATE`);
    let schvaleni;
    try {
      const [{ pid }] = await mazani.tx`SELECT pg_backend_pid() AS pid`;
      schvaleni = schval(n, pletarce());
      for (let i = 0; !(await sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`).length; i++) {
        assert.ok(i < 200, 'schválení čeká na profil');
        await new Promise((res) => setTimeout(res, 50));
      }
      await mazani.tx`SELECT 1 FROM poptavky_pletarky WHERE pletarka_id = ${pl.id} FOR UPDATE NOWAIT`;
      await mazani.pustit();
      assert.equal((await schvaleni).ok, true);
    } finally {
      await mazani.konec();
      await Promise.allSettled([schvaleni]);
    }
    assert.equal((await nabidka(n.id)).prijemce_pletarka_id, pl.id);
  });

  test('změněný termín dodání chce potvrzení zákazníka, nabídka odeslaná bez něj ne', async () => {
    const { n } = await zaloz(zap);
    const radky = [{ sku: 'Prize-1', nazev: 'Příze Merino', pocet: 3, cena: 300 }, { sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1, cena: 2500 }];
    const odeslana = (id, detail) => sql`
      INSERT INTO nabidky_udalosti (nabidka_id, druh, text, detail) VALUES (${id}, 'odeslana', 'Odeslána', ${sql.json({ radky, soucet: 3400, ...detail })})`;
    await odeslana(n.id, { na_miru: true, dodani_do: '2099-01-20' });
    await sql`UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW(), dodani_do = '2099-01-30' WHERE id = ${n.id}`;
    assert.deepEqual(await schval(n, zakaznikovi()), { chyba: 'potvrzeni-termin' });
    await sql`UPDATE nabidky SET dodani_do = '2099-01-20' WHERE id = ${n.id}`;
    await sql`UPDATE nabidky_polozky SET cena_za_kus = 2600 WHERE nabidka_id = ${n.id} AND sku = 'PRACE'`;
    assert.deepEqual(await schval(n, zakaznikovi()), { chyba: 'potvrzeni' }, 'jen cena');
    await sql`UPDATE nabidky SET dodani_do = NULL WHERE id = ${n.id}`;
    const v = await schvalitNabidku(sql, n.id, zakaznikovi(), { log, odpisSkladu, potvrzeno: true });
    assert.equal(v.ok, true, JSON.stringify(v));
    const [u] = await sql`SELECT text FROM nabidky_udalosti WHERE nabidka_id = ${n.id} AND druh = 'rozhodnuti'`;
    assert.ok(u.text.endsWith('(obsluha potvrdila, že zákazník souhlasí s aktuálními položkami, cenou a termínem dodání)'), u.text);

    // Snímek bez termínu: nabídka odešla dřív, než termín v nabídkách byl.
    const drive = await zaloz(zap);
    await odeslana(drive.n.id, {});
    await sql`UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW(), dodani_do = '2099-01-30' WHERE id = ${drive.n.id}`;
    assert.equal((await schval(drive.n, zakaznikovi())).ok, true);
  });

  test('volba doručení pro formulář: přepínač, výběr, kontakty jen s právem, chybějící údaje blokují jen bez práva', async () => {
    const pl = await pletarka(zap, 'f');
    const { p } = await zaloz(zap, { vybrana: pl });
    const nn = { shop_id: zap.id, poptavka_id: p.id };
    const bez = await doruceniKFormulari(sql, nn);
    assert.deepEqual([bez.naMiru, bez.zapnuto, bez.pletarka, bez.duvod, bez.kontakty, bez.vychozi],
      [true, true, { id: pl.id, jmeno: 'Marie Pletařka f' }, null, null, 'zakaznik'], 'pletařce jde zvolit, předvolený je zákazník');
    const s = await doruceniKFormulari(sql, nn, { smiPletarky: true });
    assert.deepEqual(s.kontakty, { jmeno: 'Marie', prijmeni: 'Pletařka f', telefon: '+420 608 000 111', email: email('pl-f'), misto_id: '4321', misto_nazev: MISTO });
    assert.equal(s.vychozi, 'zakaznik');

    const vypnuto = { shop_id: vyp.id, poptavka_id: (await zaloz(vyp)).p.id };
    assert.deepEqual(await doruceniKFormulari(sql, vypnuto, { polozky: [{ sku: 'PRACE' }] }),
      { naMiru: true, zapnuto: false, pletarka: null, duvod: null, kontakty: null, vychozi: 'zakaznik' }, 'na míru i bez balíku pletařce');
    assert.equal((await doruceniKFormulari(sql, vypnuto)).naMiru, false, 'jen zboží');
    const bezVyberu = await doruceniKFormulari(sql, { shop_id: zap.id, poptavka_id: (await zaloz(zap)).p.id });
    assert.deepEqual([bezVyberu.naMiru, bezVyberu.duvod, bezVyberu.vychozi], [false, 'pletarkaVyber', 'zakaznik']);

    const plT = await pletarka(zap, 'ft', { telefon: '' });
    const t = { shop_id: zap.id, poptavka_id: (await zaloz(zap, { vybrana: plT })).p.id };
    assert.deepEqual([(await doruceniKFormulari(sql, t)).duvod, (await doruceniKFormulari(sql, t)).vychozi], ['pletarkaUdaje', 'zakaznik']);
    const tPravo = await doruceniKFormulari(sql, t, { smiPletarky: true });
    assert.deepEqual([tPravo.duvod, tPravo.vychozi, tPravo.kontakty.telefon], [null, 'zakaznik', ''], 'kdo právo má, telefon doplní ve formuláři');
  });
});

// ── C) proti serveru ────────────────────────────────────────

describe('schválení přes routu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], poptavky: [], shops: [] };
  let sql; let shop; let koordinatorka; let cizi;

  async function uzivatel(klic, zakazat = []) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`sch-${klic}-${r}@example.invalid`}, 'x', 'Sch', ${`${klic} ${r}`}, FALSE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  async function nabidkaKSchvaleni(pripona) {
    const id = `sch${r}${pripona}`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id, zdroj, jmeno, email, prijato_at, smazat_po)
              VALUES (${id}, ${`SCH${r}-${pripona}`}, ${shop.id}, 'rucne', 'Jana Routová', ${`jana-${pripona}-${r}@schvaleni-test.cz`}, NOW(), CURRENT_DATE + 30)`;
    await sql`INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus) VALUES (${id}, 0, '', 'Svetr', 1, 4500)`;
    uklid.poptavky.push(id);
    const n = await zalozNabidku(sql, id);
    return { pid: id, nid: n.id };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`sch-r-${r}`}, ${`Routa ${r}`}, 'https://routa.example.invalid', TRUE, ${`Routa ${r}`}, 'noreply@routa.example.invalid', 'ahoj@routa.example.invalid')
      RETURNING *`;
    uklid.shops.push(shop.id);
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Routa ${r}`}, '', ${shop.id}, 'objednavka', ${`r${r}NNNN`}, 0, 4, TRUE)`;
    // Koordinátorka: Vydané nabídky a Přijaté poptávky ano, Přijaté objednávky ne;
    // přiřazená k systému, ať nabídky vidí.
    koordinatorka = await uzivatel('K', ['ucetnictvi.objednavky']);
    await sql`INSERT INTO shop_poptavky (shop_id, uchovani_mesicu, vyrizuje) VALUES (${shop.id}, 12, ${koordinatorka.id})
              ON CONFLICT (shop_id) DO UPDATE SET vyrizuje = EXCLUDED.vyrizuje`;
    cizi = await uzivatel('C');
  });

  after(async () => {
    if (!sql) return;
    const obj = await sql`SELECT id FROM shop_orders WHERE shop_id = ${shop?.id ?? 0}`;
    const ids = obj.map((o) => o.id);
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@schvaleni-test.cz`}`;
    await sql`DELETE FROM shop_poptavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  const formular = (prepis = {}) => new URLSearchParams({ ...FORMULAR, platba: 'cod', ...prepis });

  test('detail ukáže formulář schválení s předvyplněným jménem', async () => {
    const { nid } = await nabidkaKSchvaleni('d');
    const html = await (await koordinatorka.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`))).text();
    assert.match(html, /data-schvaleni="objednavka"/);
    assert.match(html, /name="prijmeni"[^>]*value="Routová"/);
  });

  test('koordinátorka bez Přijatých objednávek schválí a vrátí se na nabídku s výsledkem', async () => {
    const { nid } = await nabidkaKSchvaleni('k');
    const res = await koordinatorka.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular());
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?saved=schvalena#rozhodnuti`));
    const html = await (await koordinatorka.req.get(res.headers.get('location'))).text();
    assert.match(html, /data-rozhodnuti="schvalena"/);
    assert.ok(html.includes('Zákazník schválil, objednávka je vytvořená'));
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${nid}`)[0].stav, 'schvalena');
  });

  test('s Přijatými objednávkami vede schválení na záložku Doklady detailu objednávky s výsledkem', async () => {
    // Správce se všemi systémy (poptávky vidí bez přiřazení) a s právem Přijaté objednávky.
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`sch-S-${r}@example.invalid`}, 'x', 'Sch', ${`S ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    const spravce = pozadavky(cookie);

    const { nid } = await nabidkaKSchvaleni('o');
    const res = await spravce.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular());
    assert.equal(res.status, 302);
    const [n] = await sql`SELECT shop_order_id FROM nabidky WHERE id = ${nid}`;
    assert.ok(n.shop_order_id, 'objednávka vznikla');
    const kam = res.headers.get('location');
    const detail = await verejna(sql, `/ucetnictvi/objednavky/${n.shop_order_id}`);
    assert.ok(kam.startsWith(`${detail}?tab=doklady&prevod=`), kam);
    const html = await (await spravce.get(kam)).text();
    assert.ok(html.includes('aria-current="page">Doklady</a>'), 'otevřená záložka Doklady');
    assert.ok(html.includes('data-retez') && html.includes('id="navazane"'), 'karta Navázané doklady, na kterou hlášky odkazují');
    // Hlášky převodu (dobírka: bez zálohovky) nad pruhem záložek.
    const TEXTY = { ok: '✓ Objednávka vytvořena ze schválené nabídky.', crm: '⚠ Objednávka je vytvořená, ale zápis zákazníka do CRM se nepovedl.' };
    const kody = new URL(kam, 'http://x').searchParams.get('prevod').split(',');
    assert.ok(kody.length && kody.every((k) => TEXTY[k]), kody.join(','));
    for (const k of kody) {
      const kde = html.indexOf(TEXTY[k]);
      assert.ok(kde > 0 && kde < html.indexOf('<nav class="tabs"'), `hláška ${k} nad záložkami`);
    }
  });

  test('chyba formuláře vrátí kód a otevřenou kartu; mimo rozsah 404', async () => {
    const { nid } = await nabidkaKSchvaleni('ch');
    const res = await koordinatorka.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular({ vydejni_misto_id: '' }));
    assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?error=schvaleni-misto#rozhodnuti`));
    const html = await (await koordinatorka.req.get(res.headers.get('location'))).text();
    assert.match(html, /<details class="pop-prevod" data-schvaleni="objednavka" open>/);
    assert.equal((await cizi.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular())).status, 404);
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${nid}`)[0].stav, 'rozpracovana');
  });
});

describe('balík pletařce přes routu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], poptavky: [], shops: [] };
  let sql; let shop; let koordinatorka; let spravce; let pl;
  const MISTO = 'Jihlava (trafika)';

  async function uzivatel(klic, { zakazat = [], povolit = [], admin = false } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`plr-${klic}-${r}@example.invalid`}, 'x', 'Plr', ${`${klic} ${r}`}, ${admin}, TRUE) RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  async function nabidkaSPletarkou(pripona) {
    const id = `plr${r}${pripona}`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id, zdroj, jmeno, email, prijato_at, smazat_po)
              VALUES (${id}, ${`PLR${r}-${pripona}`}, ${shop.id}, 'rucne', 'Jana Routová', ${`jana-${pripona}-${r}@pletarce-routa.cz`}, NOW(), CURRENT_DATE + 30)`;
    await sql`INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus)
              VALUES (${id}, 0, 'Prize-1', 'Příze', 3, 300), (${id}, 1, 'PRACE', 'Práce pletařky', 1, 2500)`;
    await sql`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${id}, ${pl.id}, 'vybrana')`;
    uklid.poptavky.push(id);
    const n = await zalozNabidku(sql, id);
    return { pid: id, nid: n.id };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`plr-${r}`}, ${`Pletařce ${r}`}, 'https://plr.example.invalid', TRUE, ${`Pletařce ${r}`}, 'noreply@plr.example.invalid', '')
      RETURNING *`;
    uklid.shops.push(shop.id);
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Plr ${r}`}, '', ${shop.id}, 'objednavka', ${`l${r}NNNN`}, 0, 4, TRUE)`;
    // Koordinátorka: nabídky ano, Přijaté objednávky a Pletařky ne.
    koordinatorka = await uzivatel('K', { zakazat: ['ucetnictvi.objednavky', 'crm.pletarky'] });
    // Správce s podprávem Všechny systémy (nabídky systému, který vyřizuje koordinátorka).
    spravce = await uzivatel('A', { admin: true, povolit: ['ucetnictvi.poptavky-vse'] });
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, zakazky_z_nabidky, vyrizuje) VALUES (${shop.id}, TRUE, TRUE, ${koordinatorka.id})`;
    pl = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, shop, { email: `marie-${r}@pletarce-routa.cz`, jmeno: 'Marie', prijmeni: 'Routová-Pletená', telefon: '+420 608 000 222' });
      return zalozPletarku(tx, { contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', emailOverenAt: new Date(),
        profil: { vydejni_misto_id: '4321', vydejni_misto: MISTO } });
    });
  });

  after(async () => {
    if (!sql) return;
    const ids = (await sql`SELECT id FROM shop_orders WHERE shop_id = ${shop?.id ?? 0}`).map((o) => o.id);
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    if (ids.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM pletarky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@pletarce-routa.cz`}`;
    await sql`DELETE FROM shop_poptavky WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  const formular = (prepis = {}) => new URLSearchParams({
    ...FORMULAR, doruceni: 'prijemce', vydejni_misto_id: '', vydejni_misto_nazev: '', platba: 'transfer', ...prepis,
  });

  test('detail: bez crm.pletarky jen jméno pletařky, s právem kontakty k úpravě; editor má práci pletařky', async () => {
    const { nid } = await nabidkaSPletarkou('d');
    const k = await (await koordinatorka.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`))).text();
    assert.match(k, /name="doruceni" value="zakaznik" checked/, 'hotový kus jde zákazníkovi');
    assert.match(k, /name="doruceni" value="prijemce"\s*>/, 'balík pletařce jde pořád zvolit');
    assert.ok(k.includes('Marie Routová-Pletená'));
    assert.doesNotMatch(k, /name="prijemce_telefon"|608 000 222/, 'telefon pletařky bez práva Pletařky ne');
    const a = await (await spravce.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`))).text();
    assert.match(a, /name="prijemce_telefon"[^>]*value="\+420 608 000 222"/);
    const upravy = await (await spravce.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?upravit=1`))).text();
    assert.match(upravy, /data-pridat-praci>Přidat práci pletařky/);
  });

  test('schválení bez crm.pletarky vezme údaje z evidence, ne z formuláře; detail objednávky ukáže příjemce', async () => {
    const { nid } = await nabidkaSPletarkou('s');
    const res = await koordinatorka.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`,
      formular({ prijemce_jmeno: 'Podvrh', prijemce_prijmeni: 'Cizí', prijemce_telefon: '111', prijemce_misto_id: '1', prijemce_misto_nazev: 'X' }));
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), new RegExp(`${await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`)}\\?saved=schvalena`));
    const [n] = await sql`SELECT shop_order_id, doruceni, prijemce_telefon FROM nabidky WHERE id = ${nid}`;
    assert.deepEqual([n.doruceni, n.prijemce_telefon], ['prijemce', '+420 608 000 222']);
    const [o] = await sql`SELECT shipping_first_name, shipping_last_name, shipping_phone, pickup_point_id FROM shop_orders WHERE id = ${n.shop_order_id}`;
    assert.deepEqual([o.shipping_first_name, o.shipping_last_name, o.shipping_phone, o.pickup_point_id], ['Marie', 'Routová-Pletená', '+420 608 000 222', '4321']);

    const detail = await (await spravce.req.get(await verejna(sql, `/ucetnictvi/objednavky/${n.shop_order_id}`))).text();
    assert.match(detail, /Příjemce balíku<\/dt>/);
    assert.match(detail, /data-prijemce-baliku>Marie Routová-Pletená <span class="sekundarni">\(pletařka\)<\/span>/);
    assert.ok(detail.includes('+420 608 000 222'));
    const nabidkaPo = await (await koordinatorka.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`))).text();
    assert.match(nabidkaPo, /data-doruceni-pletarce>Balík jde pletařce <strong>Marie Routová-Pletená<\/strong>/);
  });

  test('detail: zakázka bez vybrané pletařky to u schválení řekne, s ní a jen se zbožím ne', async () => {
    const VETA = '<li>Poptávka nemá vybranou pletařku. Vyberte ji, jinak po zaplacení nebude mít kdo plést.</li>';
    const { pid, nid } = await nabidkaSPletarkou('v');
    const detail = async () => (await koordinatorka.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`))).text();
    assert.ok(!(await detail()).includes(VETA));
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE poptavka_id = ${pid}`;
    const jenRadek = await detail();
    assert.ok(jenRadek.includes(VETA));
    assert.ok(jenRadek.includes('data-platba-na-miru') && !jenRadek.includes('value="cod"'), 'na míru je i podle samotného řádku práce');
    await sql`UPDATE shops SET active = FALSE WHERE id = ${shop.id}`;
    try {
      const html = await detail();
      assert.ok(html.includes(VETA) && html.includes('Zaznamenat schválení'), 'i když objednávka nevzniká');
    } finally {
      await sql`UPDATE shops SET active = TRUE WHERE id = ${shop.id}`;
    }
    await sql`DELETE FROM nabidky_polozky WHERE nabidka_id = ${nid} AND sku = 'PRACE'`;
    const zbozi = await detail();
    assert.ok(!zbozi.includes(VETA) && zbozi.includes('value="cod"'));
  });

  test('dobírka u zakázky na míru: kód chyby a hláška na kartě, nic nevznikne', async () => {
    const { nid } = await nabidkaSPletarkou('c');
    const res = await koordinatorka.req.post(`/ucetnictvi/vydane-nabidky/${nid}/schvalit`, formular({ platba: 'cod' }));
    assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?error=schvaleni-dobirka-zakazka#rozhodnuti`));
    const html = await (await koordinatorka.req.get(res.headers.get('location'))).text();
    assert.equal(html.split(PREKAZKY_DORUCENI['dobirka-zakazka']).length - 1, 2, 'hláška nad formulářem a věta u platby');
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${nid}`)[0].stav, 'rozpracovana');
  });
});
