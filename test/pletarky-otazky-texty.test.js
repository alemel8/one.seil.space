// Texty kolem dotazů pletařek, bez databáze: čištění a kontrola
// (src/pletarky-otazky.js, src/pletarky-zadani.js) a e-maily pletařkám
// i zákazníkovi.
//
// Čištění: webové adresy a přezdívky navíc k tomu, co čistí vycistiText(),
// a běžné věty o pletení, které musí zůstat celé. Kontrola: nalezyTextu()
// a vycistiText() se nesmí rozejít, obsahujeKontakt() pozná e-mail, telefon
// a IČO té osoby v jakémkoli zápisu, ale ne velikosti 110/116/122.
//
// E-maily: dosavadní e-maily bez odkazu do účtu a bez upřesnění musí zůstat
// byte po bytu stejné (otisky HTML), s odkazem a upřesněním nové znění.
// Dotaz zákazníkovi jen za značku e-shopu, s kopií do schránky obchodu a bez
// zmínky o pletařce. Jen smyšlené údaje na doméně pletarky-test.cz.
//
//   node --test test/pletarky-otazky-texty.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  vycistiOtazku, zneniProPletarku, emailOdpovedi, DUVODY_OTAZEK, CHYBY_OTAZEK, DRUHY_EMAILU_OTAZEK, MAX_OTAZKA, MAX_ODPOVED,
  MAX_NEZODPOVEZENYCH,
} from '../src/pletarky-otazky.js';
import {
  vycistiText, citliveUdaje, nalezyTextu, obsahujeKontakt, zadaniProPletarku, emailZadaniPletarce, blokZadani, VETA_PRIHLASENI,
} from '../src/pletarky-zadani.js';
import { emailRozhodnuti } from '../src/pletarky-zakazky.js';
import { emailDotazuZakaznikovi, zpravaDotazuZakaznikovi } from '../src/email.js';
import { text as normalizuj } from '../src/poptavky.js';

const ZNACKA = Object.freeze({
  name: 'Dílna Test', url: 'https://www.pletarky-test.cz', email_from_name: 'Dílna Test',
  email_from_address: 'dilna@pletarky-test.cz', email_reply_to: 'obchod@pletarky-test.cz',
  support_email: '', support_phone: '', support_phone_link: '', tagline: '', claim: '',
  logo_mark_url: '', logo_wordmark_url: '', color_primary: '#334155', color_primary_dark: '#1e293b',
  color_primary_light: '#475569', color_on_primary_soft: '#cbd5e1',
});
const ZAKAZNIK = Object.freeze({
  jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '+420 777 123 456',
  firma: 'Pletení Nováková s.r.o.', ico: '12345678',
});
const PLETARKA = Object.freeze({
  jmeno: 'Božena Tichá', email: 'bozena.ticha@pletarky-test.cz', telefon: '608 555 444', firma: 'Božena Tichá', ico: '87654321',
});
const UDAJE = Object.freeze([
  { klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr <s límcem>' },
  { klic: 'velikost', popisek: 'Velikost a míry', hodnota: 'M, hrudník 96 cm\nrukáv 62 cm' },
  { klic: 'prize', popisek: 'Příze', hodnota: 'Merino šedá, 6 klubek' },
  { klic: 'termin', popisek: 'Termín', hodnota: 'do 20. 12. 2026' },
]);
const ZADANI = zadaniProPletarku({ cislo: 'POP26-0042', zprava: 'Prosím volnější střih.\nDruhý řádek & konec.', udaje: UDAJE },
  [{ nazev: 'Merino šedá 100 g', pocet: 6 }, { nazev: 'Jehlice 4 mm', pocet: 1 }]);
const HOLE_ZADANI = zadaniProPletarku({ cislo: 'POP26-0043', zprava: '', udaje: UDAJE.slice(0, 1) }, []);
const PREDLOHA = Object.freeze({ povolena: true, pocet: 2, prilohy: [{}], vynechano: [{ n: 2, duvod: 'pdf' }] });
const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';

const sha = (html) => createHash('sha256').update(html).digest('hex');
/** Text e-mailu bez značek: odstavce za sebou, jedna mezera. */
const holyText = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

// ── Čištění dotazu ─────────────────────────────────────────────

describe('čištění dotazu', () => {
  test('webové adresy, i bez https://', () => {
    for (const [vstup, ceka] of [
      ['Vzorky mám na https://www.fler.cz/shop/bozena, podívejte se.', 'Vzorky mám na …, podívejte se.'],
      ['Vzor je na http://pleteni.test/?id=1&b=2.', 'Vzor je na ….'],
      ['Web www.pletenibozena.cz.', 'Web ….'],
      ['Najdete mě na fler.cz/bozena.', 'Najdete mě na ….'],
      ['Mám stránku pletenibozena.cz, tam je to vidět.', 'Mám stránku …, tam je to vidět.'],
      ['instagram.com/bozena_plete', '…'],
      ['Piště přes wa.me/420608555444', 'Piště přes …'],
      ['Eshop bozena.shop?ref=1 a BOZENA.CZ', 'Eshop … a …'],
    ]) assert.equal(vycistiOtazku(vstup), ceka, vstup);
  });

  test('přezdívky na sítích', () => {
    for (const [vstup, ceka] of [
      ['IG: bozena.plete', '…'],
      ['ig bozena_plete', '…'],
      ['Můj instagram @bozena, díky', 'Můj …, díky'],
      ['FB - Božena Tichá, napište mi', '…, napište mi'],
      ['instagram bozenaplete', '…'],
      ['Facebook: Božena Tichá', '…'],
      ['na Instagramu jako bozena.plete', 'na …'],
      ['Prodávám na Fleru pod jménem BozenaPlete a doma.', 'Prodávám na … a doma.'],
      ['Napište @bozena.plete.', 'Napište ….'],
      ['Jsem bozena_plete, ozvěte se.', 'Jsem …, ozvěte se.'],
      ['Skype live:bozena.ticha', '…'],
      ['WhatsApp 608 555 444', 'WhatsApp …'],
    ]) assert.equal(vycistiOtazku(vstup), ceka, vstup);
  });

  test('běžný dotaz k pletení zůstane celý', () => {
    for (const veta of [
      'Rukáv 62 cm, příze 100 g/250 m, jehlice 4 mm nebo 4,5 mm?',
      'Mají být záda hladce, nebo vzorem jako předek?',
      'Má to být velikost S/M a 50/50 vlna/akryl?',
      'Na Ravelry najdete návod „Flax“, myslíte tenhle?',
      'Facebook nemám, pošlete to prosím sem.',
      'Na Facebooku Dílny jsem viděla čepici, má být stejná?',
      'Je to ten vzor z IG?',
      'Na fotce IMG_2041 není vidět límec.',
      'Soubor navod.pdf jsem nenašla, přijde zvlášť?',
      'Termín do 20. 12. 2026 stíhám, resp. o den dřív.',
      'Kapuce ano?Nebo jen límec.Děkuji',
      'Vzor DROPS 171-1, verze 2.0',
    ]) assert.equal(vycistiOtazku(veta), veta);
  });

  test('k tomu všechno, co čistí zadání: kontakty, částky a údaje osoby', () => {
    assert.equal(vycistiOtazku('Tady Božena Tichá, 608 555 444, bozena.ticha@pletarky-test.cz. Za 1 500 Kč to udělám.', citliveUdaje(PLETARKA)),
      'Tady …, …, …. Za … to udělám.');
    assert.equal(vycistiOtazku(null), '');
    assert.equal(vycistiOtazku('  Dva\r\nřádky  '), 'Dva\nřádky');
  });

  test('vlastní dotaz z účtu v původním znění, zapsaný obsluhou bez údajů zákazníka', () => {
    const text = 'Paní Jana Nováková, 777 123 456, chce rukáv 62 cm? Za 1 500 Kč.';
    const citlive = citliveUdaje(ZAKAZNIK);
    assert.equal(zneniProPletarku({ z_uctu: true, text }, citlive), text);
    assert.equal(zneniProPletarku({ z_uctu: false, text }, citlive), 'Paní …, …, chce rukáv 62 cm? Za ….');
  });
});

// ── Kontrola ───────────────────────────────────────────────────

describe('kontrola textu', () => {
  const TEXTY = [
    'Rukáv 62 cm, příze 100 g.', 'Velikosti 110/116/122?', 'Volejte 777 123 456 nebo +420 608 555 444.',
    'jana@pletarky-test.cz', 'Jana chce svetr', 'IČO 123 45 678', 'DIČ CZ12345678', 'Za 1 500 Kč nebo 200,-', 'Cena v Kč',
    'Pletení Nováková s.r.o. platí', 'Text s … výpustkou', 'NOVAKOVA', '0777 123 456', 'řádek\nJana\nřádek', '',
  ];

  test('nálezy jsou přesně to, co by čištění vynechalo', () => {
    const citlive = citliveUdaje(ZAKAZNIK);
    for (const vstup of TEXTY) {
      const t = normalizuj(vstup);
      assert.equal(nalezyTextu(t, citlive).length === 0, vycistiText(t, citlive) === t, vstup);
      assert.equal(nalezyTextu(t).length === 0, vycistiText(t) === t, `bez údajů: ${vstup}`);
    }
    const druhy = (t) => nalezyTextu(t, citlive).map((n) => [n.druh, n.text]);
    assert.deepEqual(druhy('Jana, 777 123 456, a@pletarky-test.cz, 1 500 Kč'),
      [['email', 'a@pletarky-test.cz'], ['telefon', '777 123 456'], ['udaj', 'Jana'], ['castka', '1 500 Kč']]);
    assert.deepEqual(druhy('Velikosti 110/116/122?'), [['telefon', '110/116/122']], 'vypadá jako telefon, obsluha ho potvrdí');
    assert.deepEqual(druhy('IČO 123 45 678'), [['udaj', '123 45 678']]);
  });

  test('kontakt osoby v jakémkoli zápisu', () => {
    for (const t of [
      'Volejte 777 123 456.', 'tel. 777123456', '+420777123456', '00420 777 123 456', '777-123-456', '777 / 123 / 456',
      '0777 123 456', 'číslo7 7 7 1 2 3 4 5 6', '7 7 7, 1 2 3, 4 5 6', 'do 20. 12. 777 123 456', '777 123 456', 'x777123456x',
      'pište na zakaznice.novakova@pletarky-test.cz', 'ZAKAZNICE.NOVAKOVA@PLETARKY-TEST.CZ', 'zakaznice.novakova @ pletarky-test.cz',
      'IČO 12345678', 'DIČ CZ12345678', '123 45 678', '12.345.678',
    ]) assert.equal(obsahujeKontakt(t, ZAKAZNIK), true, t);
    for (const t of [
      'Velikosti 110/116/122', '96 cm, 62 cm, 100 g', 'do 20. 12. 2026', '777 123 455', 'Jana Nováková', 'novakova@jinde.test',
      'Pletení Nováková s.r.o.', '12 345 679', '', '1234567', '777123',
    ]) assert.equal(obsahujeKontakt(t, ZAKAZNIK), false, t);
  });

  test('kontakt: chybějící údaje nic neblokují, IČO i bez úvodních nul, víc čísel v jednom poli', () => {
    for (const o of [{}, undefined, { email: '', telefon: '', ico: '' }, { email: 'bez zavináče', telefon: '12', ico: '1' }]) {
      assert.equal(obsahujeKontakt('777 123 456, 12, 1, bez zavináče', o), false, JSON.stringify(o));
    }
    assert.equal(obsahujeKontakt('IČO 1234567', { ico: '01234567' }), true);
    const dve = { telefon: '608 555 444, 777 123 456' };
    assert.equal(obsahujeKontakt('608555444', dve), true);
    assert.equal(obsahujeKontakt('+420 777 123 456', dve), true);
    assert.equal(obsahujeKontakt('+421 905 123 456', { telefon: '0905 123 456' }), true, 'slovenské číslo s domácí nulou');
    assert.equal(obsahujeKontakt('0905 123 456', { telefon: '+421 905 123 456' }), true);
  });

  test('každý kód má větu a žádná nemá dlouhou pomlčku', () => {
    assert.deepEqual(Object.keys(DUVODY_OTAZEK).sort(), [
      'bez-emailu', 'bezi', 'email', 'externi-id-obsazeno', 'kontakt', 'mnoho', 'nenalezeno', 'nespolupracuje', 'stav',
      'uz-odpovezeno', 'uz-predano', 'uzavrena', 'vybrana', 'zkontrolujte', 'zmenena', 'znacka',
    ]);
    assert.deepEqual(Object.keys(CHYBY_OTAZEK).sort(), ['externiId', 'odpoved', 'proVsechny', 'text', 'textOstatnim']);
    for (const veta of [...Object.values(DUVODY_OTAZEK), ...Object.values(CHYBY_OTAZEK), ...Object.values(DRUHY_EMAILU_OTAZEK).map((d) => d.nazev)]) {
      assert.ok(veta.length > 5 && !veta.includes('—'), veta);
    }
    assert.equal(DUVODY_OTAZEK.zmenena, 'Pletařka mezitím odpověď změnila. Zkontrolujte ji a potvrďte znovu.');
    assert.equal(DUVODY_OTAZEK.bezi, 'Poptávka se právě rozesílá, zkuste to za chvíli.');
    assert.equal(DUVODY_OTAZEK.kontakt, 'Text obsahuje e-mail, telefon nebo IČO zákazníka (nebo pletařky). Takový text neodejde, vymažte je.');
    assert.deepEqual([MAX_OTAZKA, MAX_ODPOVED, MAX_NEZODPOVEZENYCH], [2000, 4000, 5]);
  });
});

// ── E-maily pletařkám ──────────────────────────────────────────

/** Otisky HTML z kódu před odkazem do účtu a upřesněním: [zadání, druh, sha256]. */
const DOSAVADNI = Object.freeze([
  ['plne', 'zadani', '46dc5995324e07cef0679d77f61173ef263803317f55d648bf2cddcad24bb0d6'],
  ['plne', 'vybrana', '197e28d0bcc4d9f19663cbbb745b25cd6c47b367193680264ee6a14ade87c368'],
  ['plne', 'nevybrana', 'e013717ed932ff3d9aef0e47df2b6f5e5b841277016bb7dc0e78ce0e6a0188d3'],
  ['plne', 'neaktualni', '14a7d9adb738e569cce48c00016dab3f575dc160652f3aeb216683f9276a04f9'],
  ['plne', 'zrusena', '93e5cb8574daad346cbae73ed16b1e1efe1e6cb9c7725714abddcc8b4dbcce07'],
  ['hole', 'zadani', '273c6339717b4aa7799866b09fcdf48115e985fc21c7a23265e56fd5ab311419'],
  ['hole', 'vybrana', '63b2b3274e188b0e811501f513086cf74c950395cfcee2be10dec65612fdfa70'],
  ['hole', 'nevybrana', '7f98a6a0f4fff133a30d7c82dae387e6832b894a7982af2bcdd4d42cff2973dd'],
  ['hole', 'neaktualni', '06ffab0dee0119a84375beac9c24f2f40a877c880d2e625931e48ccaec8d5639'],
  ['hole', 'zrusena', '3d1c96e9d928113790565434047d2dcfd30f6e5c45f8083a0956c29f7da73a0e'],
]);

describe('e-maily pletařkám', () => {
  const zadaniEmailu = { plne: ZADANI, hole: HOLE_ZADANI };
  const DOPLNENI = [{ dotaz: 'Jak dlouhý má být rukáv?', odpoved: 'Dlouhý, 62 cm.\n<do zápěstí>' }];

  test('dosavadní e-maily bez odkazu a upřesnění jsou byte po bytu stejné', () => {
    for (const [klic, druh, otisk] of DOSAVADNI) {
      const zadani = zadaniEmailu[klic];
      const e = druh === 'zadani'
        ? emailZadaniPletarce({ brand: ZNACKA, zadani, predloha: PREDLOHA })
        : emailRozhodnuti(druh, { brand: ZNACKA, zadani, predloha: { uzMa: true } });
      assert.equal(sha(e.html), otisk, `${klic} ${druh}`);
    }
  });

  test('prázdný odkaz a prázdné upřesnění nic nemění; ostatní druhy je nečtou vůbec', () => {
    const prazdne = { odkaz: '', doplneni: [], osloveniId: 17 };
    assert.deepEqual(emailZadaniPletarce({ brand: ZNACKA, zadani: ZADANI, predloha: PREDLOHA, odkaz: '', doplneni: [] }),
      emailZadaniPletarce({ brand: ZNACKA, zadani: ZADANI, predloha: PREDLOHA }));
    assert.equal(blokZadani(ZADANI, { doplneni: [] }), blokZadani(ZADANI));
    const bez = emailRozhodnuti('vybrana', { brand: ZNACKA, zadani: ZADANI, predloha: { uzMa: true } });
    assert.deepEqual(emailRozhodnuti('vybrana', { brand: ZNACKA, zadani: ZADANI, predloha: { uzMa: true }, ...prazdne }), bez);
    // Upřesnění má vybraná i bez odkazu, jinak se e-mail nemění.
    const sUpresnenim = emailRozhodnuti('vybrana', { brand: ZNACKA, zadani: ZADANI, predloha: { uzMa: true }, doplneni: DOPLNENI });
    assert.ok(holyText(sUpresnenim.html).includes('Upřesnění zadání'), 'upřesnění v e-mailu vybrané');
    assert.deepEqual({ ...sUpresnenim, html: sUpresnenim.html.replace(blokZadani(ZADANI, { doplneni: DOPLNENI }), blokZadani(ZADANI)) }, bez);
    for (const druh of ['nevybrana', 'neaktualni', 'zrusena']) {
      assert.deepEqual(emailRozhodnuti(druh, { brand: ZNACKA, zadani: ZADANI, odkaz: ODKAZ, osloveniId: 17, doplneni: DOPLNENI }),
        emailRozhodnuti(druh, { brand: ZNACKA, zadani: ZADANI }), druh);
    }
  });

  test('zadání s odkazem do účtu a s upřesněním', () => {
    const { subject, html } = emailZadaniPletarce({ brand: ZNACKA, zadani: ZADANI, predloha: PREDLOHA, odkaz: ODKAZ, doplneni: DOPLNENI });
    assert.equal(subject, 'Nová zakázka k upletení: Svetr <s límcem> (POP26-0042)');
    const t = holyText(html);
    assert.ok(t.includes('Máte o zakázku zájem? Ve svém účtu nabídnete cenu za práci a termín, zeptáte se na podrobnosti, nebo zakázku odmítnete. '
      + 'Můžete také odpovědět na tento e-mail.'), t);
    assert.ok(!t.includes('odpovězte na tento e-mail cenou'), 'dosavadní výzva s odkazem není');
    assert.ok(html.includes(`href="${ODKAZ}"`) && t.includes('Otevřít moje zakázky'), 'tlačítko na seznam zakázek');
    assert.ok(t.includes(VETA_PRIHLASENI));
    assert.equal(VETA_PRIHLASENI, 'Přihlásíte se adresou, na kterou vám tento e-mail přišel. Když heslo nemáte nebo neznáte, zvolte Zapomenuté heslo.');
    assert.ok(t.includes('Upřesnění zadání') && t.includes('Dotaz: Jak dlouhý má být rukáv?'), 'upřesnění v bloku zadání');
    assert.ok(html.includes('Odpověď: Dlouhý, 62 cm.<br>&lt;do zápěstí&gt;'), 'text se escapuje a řádky zůstanou');
    assert.ok(html.indexOf('Zboží k zakázce') < html.indexOf('Upřesnění zadání'));
  });

  test('vybraná s odkazem: rezervace do zaplacení, ne „Zakázka je vaše“', () => {
    const { subject, html } = emailRozhodnuti('vybrana', {
      brand: ZNACKA, zadani: ZADANI, predloha: { uzMa: true }, odkaz: ODKAZ, osloveniId: 17, doplneni: DOPLNENI,
    });
    assert.equal(subject, 'Vybrali jsme vás: Svetr <s límcem> (POP26-0042)');
    const t = holyText(html);
    for (const veta of [
      'Vybrali jsme vás', 'zakázku POP26-0042 pro vás držíme. Závazná bude, až ji zákazník zaplatí. Potom se vám ozveme a domluvíme, jak k vám dorazí příze.',
      'Do té doby prosím nic nekupujte a nezačínejte plést.', 'Upřesnění zadání', '6 × Merino šedá 100 g',
      'Předlohu od zákazníka už máte z prvního e-mailu.', 'Otevřít zakázku',
      'Když máte dotaz nebo si to rozmyslíte, napište nám v účtu, nebo odpovězte na tento e-mail.',
    ]) assert.ok(t.includes(veta), veta);
    assert.ok(html.includes(`href="${ODKAZ}/17"`), 'tlačítko na tuhle zakázku');
    assert.ok(!/zakázka je vaše|rozhodli zadat vám/i.test(t), t);
  });

  test('odpověď na dotaz a upřesnění pro ostatní', () => {
    const zaklad = { brand: ZNACKA, zadani: ZADANI, dotaz: 'Rukáv <dlouhý>?', odpoved: 'Ano.\nDo zápěstí.', odkaz: ODKAZ, osloveniId: 17 };
    const odpoved = emailOdpovedi('odpoved', zaklad);
    assert.equal(odpoved.subject, 'Odpověď na váš dotaz: Svetr <s límcem> (POP26-0042)');
    let t = holyText(odpoved.html);
    for (const veta of ['Odpověď na váš dotaz', 'POP26-0042 (Svetr &lt;s límcem&gt;)', 'Váš dotaz', 'Rukáv &lt;dlouhý&gt;?', 'Otevřít zakázku',
      VETA_PRIHLASENI, 'Můžete také odpovědět na tento e-mail.']) assert.ok(t.includes(veta), veta);
    assert.ok(odpoved.html.includes('Ano.<br>Do zápěstí.') && odpoved.html.includes(`href="${ODKAZ}/17"`));

    const upresneni = emailOdpovedi('upresneni', zaklad);
    assert.equal(upresneni.subject, 'Upřesnění zakázky: Svetr <s límcem> (POP26-0042)');
    t = holyText(upresneni.html);
    assert.ok(!/pletařk|váš dotaz|ptala/i.test(t), `že se ptala jiná pletařka, v něm není: ${t}`);
    assert.ok(!t.includes('Jestli upřesnění mění vaši cenu'), 'bez nabídky není co upravovat');
    assert.ok(t.includes('Můžete také odpovědět na tento e-mail.') && t.includes(VETA_PRIHLASENI));
    t = holyText(emailOdpovedi('upresneni', { ...zaklad, nabidla: true }).html);
    assert.ok(t.includes('Jestli upřesnění mění vaši cenu nebo termín, upravte prosím svou odpověď.'));

    // Bez stránek na webu jde další dotaz i změna ceny jen odpovědí na e-mail.
    for (const druh of ['odpoved', 'upresneni']) {
      t = holyText(emailOdpovedi(druh, { ...zaklad, odkaz: '' }).html);
      assert.ok(t.includes('Když máte další dotaz, odpovězte na tento e-mail.') && !t.includes('Můžete také'), t);
      assert.ok(!t.includes('Otevřít zakázku') && !t.includes('Přihlásíte'), druh);
    }
    t = holyText(emailOdpovedi('upresneni', { ...zaklad, odkaz: '', nabidla: true }).html);
    assert.ok(t.includes('Jestli upřesnění mění vaši cenu nebo termín, napište nám to v odpovědi na tento e-mail.') && !t.includes('upravte prosím'), t);
    assert.throws(() => emailOdpovedi('jiny', zaklad), /Neznámý druh/);
  });
});

// ── Dotaz zákazníkovi ──────────────────────────────────────────

describe('dotaz zákazníkovi', () => {
  const issuer = { name: 'SEIL Test s.r.o.', address: 'Testovací 1', zip: '111 11', city: 'Testov', ico: '12345679' };
  const poptavka = (z = {}) => ({ cislo: 'POP26-0042', email: ZAKAZNIK.email, jazyk: 'cs', ...z });

  test('česky a anglicky; že se ptá pletařka, se nepíše', () => {
    const cs = emailDotazuZakaznikovi({ brand: ZNACKA, issuer, poptavka: poptavka(), text: 'Jaký chcete límec?\n<stojáček>' });
    assert.equal(cs.subject, 'Dotaz k vaší poptávce POP26-0042');
    assert.equal(cs.jazyk, 'cs');
    let t = holyText(cs.html);
    for (const veta of ['Dobrý den,', 'k vaší poptávce potřebujeme upřesnit:',
      'Odpovězte prosím na tento e-mail. Vaše upřesnění předáme těm, kterým zakázku nabízíme, bez vašeho jména a kontaktu.']) {
      assert.ok(t.includes(veta), veta);
    }
    assert.ok(cs.html.includes('Jaký chcete límec?<br>&lt;stojáček&gt;'));
    assert.ok(!/pletař|knitter/i.test(t), t);

    const en = emailDotazuZakaznikovi({ brand: ZNACKA, issuer, poptavka: poptavka({ jazyk: 'en' }), text: 'Which collar?' });
    assert.equal(en.subject, 'A question about your request POP26-0042');
    t = holyText(en.html);
    for (const veta of ['Hello,', 'we need to clarify one thing about your request:', 'Which collar?',
      'Please reply to this e-mail. We will pass your answer on to the people we offer the job to, without your name or contact details.']) {
      assert.ok(t.includes(veta), veta);
    }
    assert.ok(en.html.includes('<html lang="en">') && !/pletař|knitter/i.test(t));
  });

  test('odesílatel a odpovědi jen značky e-shopu, kopie do schránky obchodu, jedna adresa', () => {
    const z = zpravaDotazuZakaznikovi({ brand: ZNACKA, issuer, poptavka: poptavka(), text: 'Jaký límec?' });
    assert.deepEqual({ ...z, html: '' }, {
      audience: 'customer', from: 'Dílna Test <dilna@pletarky-test.cz>', replyTo: 'obchod@pletarky-test.cz',
      to: ZAKAZNIK.email, bcc: 'obchod@pletarky-test.cz', subject: 'Dotaz k vaší poptávce POP26-0042', html: '',
    });
    const zprava = (over) => () => zpravaDotazuZakaznikovi({ brand: ZNACKA, issuer, poptavka: poptavka(), text: 'x', ...over });
    assert.throws(zprava({ brand: null }), /chybí značka/);
    assert.throws(zprava({ brand: { ...ZNACKA, email_from_address: '' } }), /chybí značka/);
    assert.throws(zprava({ brand: { ...ZNACKA, email_reply_to: '', support_email: '' } }), /nemá adresu pro odpovědi/);
    for (const email of ['', 'a@pletarky-test.cz, b@pletarky-test.cz']) {
      assert.throws(zprava({ poptavka: poptavka({ email }) }), /jedinou adresu/, email);
    }
  });
});
