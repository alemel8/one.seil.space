// E-maily pletařce o zakázce a o souhlasu s podmínkami
// (src/pletarky-emaily.js) a co o podmínkách říká e-mail se zadáním
// (src/pletarky-zadani.js). Jen čisté funkce, bez databáze.
//
//   • dokud e-shop nemá účet pletařky i podmínky spolupráce, zůstávají dnešní
//     e-maily byte po bytu stejné (otisky HTML);
//   • výběr: do závazného potvrzení je zakázka jen rezervace, co k němu zbývá;
//   • závazné potvrzení, „zbývá jedna věc“, číslo zásilky, kopie souhlasu;
//   • výměna a zrušení: odměna a příze podle toho, jak daleko zakázka došla;
//   • kus k doplnění: co obsluha napsala a jak poslat další fotky;
//   • všechny dohromady: bez rodu, bez dlouhé pomlčky, vždycky s cestou i bez
//     účtu, odkazy jen na web e-shopu, text ze zadání se escapuje.
//
//   node --test test/pletarky-emaily.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DRUHY_EMAILU, PROHLASENI_BEZ_ICO, SABLONY_ZPRAV, emailKod, emailKopieSouhlasu, emailPotvrzeni, emailRozhodnuti, emailZbyva,
} from '../src/pletarky-emaily.js';
import { VETA_PRIHLASENI, adresaStranky, emailZadaniPletarce, souhlasKOdepsani, zadaniProPletarku } from '../src/pletarky-zadani.js';
import { emailZmenyZakazky } from '../src/pletarky-smlouva.js';

const ZNACKA = Object.freeze({
  name: 'Dílna Test', url: 'https://www.pletarky-test.cz', email_from_name: 'Dílna Test',
  email_from_address: 'dilna@pletarky-test.cz', email_reply_to: 'obchod@pletarky-test.cz',
  support_email: '', support_phone: '', support_phone_link: '', tagline: '', claim: '',
  logo_mark_url: '', logo_wordmark_url: '', color_primary: '#334155', color_primary_dark: '#1e293b',
  color_primary_light: '#475569', color_on_primary_soft: '#cbd5e1',
});
const ZADANI = zadaniProPletarku({
  cislo: 'POP26-0042', zprava: 'Prosím volnější střih.\nDruhý řádek & konec.', udaje: [
    { klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr <s límcem>' },
    { klic: 'velikost', popisek: 'Velikost a míry', hodnota: 'M, hrudník 96 cm\nrukáv 62 cm' },
    { klic: 'prize', popisek: 'Příze', hodnota: 'Merino šedá, 6 klubek' },
    { klic: 'termin', popisek: 'Termín', hodnota: 'do 20. 12. 2026' },
  ],
}, [{ nazev: 'Merino šedá 100 g', pocet: 6 }, { nazev: 'Jehlice 4 mm', pocet: 1 }]);
const PREDLOHA = Object.freeze({ povolena: true, pocet: 2, prilohy: [{}], vynechano: [{ n: 2, duvod: 'pdf' }] });
const DOPLNENI = Object.freeze([{ dotaz: 'Jak dlouhý má být rukáv?', odpoved: 'Dlouhý, 62 cm.\n<do zápěstí>' }]);
const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';
const PODMINKY = 'https://www.pletarky-test.cz/podminky-pletarky';
const PENEZENKA = 'https://www.pletarky-test.cz/muj-ucet/zakazky/penezenka';
/** Vybraná a ostatní druhy tak, jak je volá e-shop s účtem i podmínkami. */
const OBE = Object.freeze({ odkaz: ODKAZ, podminkyOdkaz: PODMINKY });

const sha = (html) => createHash('sha256').update(html).digest('hex');
/** Text e-mailu, jak ho čte člověk: bez značek a s jednou mezerou, entity zpátky. */
const holyText = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<title>[\s\S]*?<\/title>/g, '')
  .replace(/<\/?(?:strong|a)\b[^>]*>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|\u00A0/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const rozhodnuti = (druh, data = {}) =>
  emailRozhodnuti(druh, { brand: ZNACKA, zadani: ZADANI, predloha: { uzMa: true }, osloveniId: 17, ...data });
const text = (druh, data) => holyText(rozhodnuti(druh, data).html);
const zadani = (data = {}) => emailZadaniPletarce({ brand: ZNACKA, zadani: ZADANI, predloha: PREDLOHA, ...data });
/** Jsou věty v textu, v tomhle pořadí? */
function vPoradi(t, vety) {
  let od = 0;
  for (const veta of vety) {
    const kde = t.indexOf(veta, od);
    assert.ok(kde >= 0, `„${veta}“ v textu není, nebo je dřív: ${t}`);
    od = kde + veta.length;
  }
}

const SOUHLAS = 'Souhlasím s Podmínkami spolupráce a s tím, že příze i kus patří SEIL s.r.o. (bod 4.2)';

const ZPRAVA_ZBYVA = Object.freeze({
  brand: ZNACKA, cislo: 'POP26-0042', coUplest: 'Svetr <s límcem>', cena: 12500, termin: '2027-02-20', odkaz: `${ODKAZ}/17`, podminkyOdkaz: PODMINKY,
});
/** Snímek smlouvy, jak ho skládá dalsiKrok(), a k němu adresa zakázky v účtu. */
const SNIMEK = Object.freeze({
  cislo: 'POP26-0042', objednavka: '2600123', cena: 12500, termin: '2027-02-20', prize: 'Merino <šedá> 100 g × 6\nKnoflíky × 5', prizeDo: '2027-01-15',
  zadani: { cislo: 'POP26-0042', coUplest: 'Svetr <s límcem>', velikost: 'M, hrudník 96 cm\nrukáv 62 cm', poznamka: 'Prosím volnější střih.' },
  doplneni: DOPLNENI, predlohy: { pocet: 2, otisky: ['a', 'b'] }, verze: '2027-01-02', podminkyOdkaz: `${PODMINKY}/2027-01-02`,
  pletarkaPlatceDph: false, kdo: null, odkaz: `${ODKAZ}/17`,
});
const potvrzeni = (data = {}) => emailPotvrzeni({ brand: ZNACKA, ...SNIMEK, ...data });
/** Zpráva s číslem zásilky, jak ji skládá dalsiKrok(). */
const cisloZasilky = (data = {}) => emailKod({
  brand: ZNACKA, cislo: 'POP26-0042', coUplest: 'Svetr <s límcem>', zasilka: 'Z1234567890', upleteno: true, stitek: true, bezIco: true,
  odkaz: `${ODKAZ}/17`, jineCislo: false, ...data,
});

// ── Bez podmínek beze změny ────────────────────────────────────

describe('e-shop bez podmínek nebo bez účtu pletařky', () => {
  // Otisky e-mailů s odkazem do účtu a upřesněním, jaké odcházely před podmínkami spolupráce.
  const S_UCTEM = Object.freeze({
    zadani: '0b475c31b227d40a83bb77e4ac0a4888518857763f4e160ffdef163e8a27c550',
    vybrana: 'b4b9c1c533fd516bc4096b88051348fd0c875c011922678d5999b91ab04d41be',
    nevybrana: 'e013717ed932ff3d9aef0e47df2b6f5e5b841277016bb7dc0e78ce0e6a0188d3',
    neaktualni: '14a7d9adb738e569cce48c00016dab3f575dc160652f3aeb216683f9276a04f9',
    zrusena: '93e5cb8574daad346cbae73ed16b1e1efe1e6cb9c7725714abddcc8b4dbcce07',
  });
  // Co o zakázce ví volající vždycky, i když e-shop podmínky nemá.
  const VI = Object.freeze({
    podminkyOdkaz: '', bezIco: true, zaplaceno: true, platiDo: '2026-12-31', vyprsela: true, chybiSouhlas: true, kod: false, predano: false, prize: true,
  });

  test('s účtem a s prázdným odkazem na podmínky odcházejí dnešní e-maily byte po bytu', () => {
    assert.equal(sha(zadani({ odkaz: ODKAZ, doplneni: DOPLNENI, podminkyOdkaz: '', bezIco: true }).html), S_UCTEM.zadani);
    for (const druh of ['vybrana', 'nevybrana', 'neaktualni', 'zrusena']) {
      assert.equal(sha(rozhodnuti(druh, { odkaz: ODKAZ, doplneni: DOPLNENI, ...VI }).html), S_UCTEM[druh], druh);
    }
  });

  test('jen s odkazem na podmínky, bez účtu, jsou jako bez obojího', () => {
    assert.deepEqual(zadani({ podminkyOdkaz: PODMINKY, bezIco: true }), zadani());
    for (const druh of ['vybrana', 'nevybrana', 'neaktualni', 'zrusena']) {
      assert.deepEqual(rozhodnuti(druh, { ...VI, podminkyOdkaz: PODMINKY }), rozhodnuti(druh), druh);
    }
  });

  test('adresa z nastavení: bez lomítka na konci a jen webová, jinak žádná', () => {
    assert.equal(adresaStranky(` ${PODMINKY}// `), PODMINKY);
    for (const hodnota of ['', null, undefined, 'javascript:alert(1)', 'www.pletarky-test.cz/podminky']) assert.equal(adresaStranky(hodnota), '', String(hodnota));
  });

  test('nevybraná a neaktuální o podmínkách nemluví ani s nimi', () => {
    for (const druh of ['nevybrana', 'neaktualni']) assert.deepEqual(rozhodnuti(druh, { ...VI, ...OBE }), rozhodnuti(druh), druh);
  });
});

// ── Zadání ─────────────────────────────────────────────────────

test('zadání s podmínkami: jak dlouho nabídka platí, co je termín a jak podmínky odsouhlasit', () => {
  const dnes = zadani({ odkaz: ODKAZ });
  const sIco = zadani(OBE);
  assert.equal(sIco.subject, dnes.subject);
  const vety = [
    'Můžete také odpovědět na tento e-mail.', 'Otevřít moje zakázky', VETA_PRIHLASENI,
    'Nabídka platí 30 dnů. Termín je den, kdy kus předáte dopravci.',
    `Před první nabídkou prosím odsouhlaste Podmínky spolupráce v účtu, nebo do odpovědi připište: ${SOUHLAS}.`,
  ];
  vPoradi(holyText(sIco.html), vety);
  assert.ok(sIco.html.includes(`<a href="${PODMINKY}"`), 'odkaz na podmínky');
  assert.ok(!sIco.html.includes('13.2'), 's IČO prohlášení nepotřebuje');
  vPoradi(holyText(zadani({ ...OBE, bezIco: true }).html), [...vety.slice(0, -1), `připište: ${SOUHLAS}, a potvrzuji prohlášení z bodu 13.2.`]);
  assert.equal(souhlasKOdepsani({ zneni: ' ze dne …', bezIco: true }),
    'Souhlasím s Podmínkami spolupráce ze dne … a s tím, že příze i kus patří SEIL s.r.o. (bod 4.2), a potvrzuji prohlášení z bodu 13.2.');
});

// ── Výběr ──────────────────────────────────────────────────────

describe('výběr s podmínkami', () => {
  const NEKUPUJTE = 'Do té doby prosím nic nekupujte a nezačínejte plést.';
  const POTVRDTE = 'Než zakázku závazně potvrdíme, potvrďte prosím, že vaše nabídka pořád platí. Jde to v účtu, nebo stačí odepsat: Nabídka platí dál.';
  const CHYBI = 'Než zakázku závazně potvrdíme, potřebujeme váš souhlas s Podmínkami spolupráce.';

  test('nezaplaceno: držíme ji, závazná bude až potvrzením; do kdy nabídka platí, po vypršení ať ji potvrdí', () => {
    const e = rozhodnuti('vybrana', { ...OBE, platiDo: '2027-01-27', doplneni: DOPLNENI });
    assert.equal(e.subject, 'Vybrali jsme vás: Svetr <s límcem> (POP26-0042)');
    const t = holyText(e.html);
    vPoradi(t, [
      'zakázku POP26-0042 pro vás držíme. Závazná bude, až ji zákazník zaplatí a my vám pošleme závazné potvrzení s cenou, termínem a zadáním.',
      NEKUPUJTE,
      'Vaše nabídka platí do 27. 1. 2027. Dokud vám potvrzení nepošleme, můžete ji změnit nebo vzít zpět, stačí nám napsat.',
      '6 × Merino šedá 100 g', 'Upřesnění zadání', 'Předlohu od zákazníka už máte z prvního e-mailu.', 'Otevřít zakázku',
      'Když máte dotaz nebo si to rozmyslíte, napište nám v účtu, nebo odpovězte na tento e-mail.',
    ]);
    assert.ok(e.html.includes(`href="${ODKAZ}/17"`));
    for (const cizi of [POTVRDTE, CHYBI, 'Zákazník už zaplatil', 'domluvíme, jak k vám dorazí příze']) assert.ok(!t.includes(cizi), cizi);

    const prosla = text('vybrana', { ...OBE, platiDo: '2026-12-20', vyprsela: true });
    vPoradi(prosla, [NEKUPUJTE, POTVRDTE]);
    assert.ok(!prosla.includes('Vaše nabídka platí') && !prosla.includes('20. 12. 2026.'), 'den, který už prošel, se neříká');
    assert.ok(!text('vybrana', OBE).includes('Vaše nabídka platí'), 'bez odpovědi není do kdy');
  });

  test('zaplaceno: potvrzení přijde zvlášť, prošlou nabídku má potvrdit', () => {
    const veta = 'zakázku POP26-0042 pro vás držíme. Zákazník už zaplatil. Závazné potvrzení s cenou, termínem a přízí vám pošleme zvlášť. '
      + 'Než přijde, prosím nic nekupujte a nezačínejte plést.';
    const t = text('vybrana', { ...OBE, platiDo: '2027-01-27', zaplaceno: true });
    assert.ok(t.includes(veta), t);
    for (const cizi of [NEKUPUJTE, POTVRDTE, CHYBI, 'až ji zákazník zaplatí', 'Vaše nabídka platí']) assert.ok(!t.includes(cizi), cizi);
    vPoradi(text('vybrana', { ...OBE, platiDo: '2026-12-20', zaplaceno: true, vyprsela: true, chybiSouhlas: true }), [veta, POTVRDTE, CHYBI]);
  });

  test('chybí souhlas: tlačítko, věta k odepsání a bez IČO celé prohlášení', () => {
    const e = rozhodnuti('vybrana', { ...OBE, platiDo: '2027-01-27', chybiSouhlas: true });
    vPoradi(holyText(e.html), [
      CHYBI, 'Odsouhlasit podmínky', VETA_PRIHLASENI,
      `Bez účtu stačí odepsat: ${SOUHLAS.replace('spolupráce a', 'spolupráce ze dne … a')}.`,
      'Místo teček dopište datum, od kterého podmínky platí. Najdete ho na jejich stránce.', 'Číslo zakázky',
    ]);
    assert.ok(e.html.includes(`<a href="${PODMINKY}"`) && e.html.includes(`href="${ODKAZ}/17"`));
    assert.ok(!holyText(e.html).includes('Otevřít zakázku'), 'druhé tlačítko na totéž místo není');
    assert.ok(!e.html.includes('13.2') && !e.html.includes(PROHLASENI_BEZ_ICO[0]), 's IČO bez prohlášení');

    const bez = text('vybrana', { ...OBE, chybiSouhlas: true, bezIco: true });
    vPoradi(bez, ['a potvrzuji prohlášení z bodu 13.2.', 'Prohlášení potřebujeme, protože nemáte IČO. Potvrzujete v něm, že:', ...PROHLASENI_BEZ_ICO, 'Číslo zakázky']);
    assert.equal(PROHLASENI_BEZ_ICO.length, 5);
    assert.ok(!text('vybrana', { ...OBE, bezIco: true }).includes('13.2'), 'souhlas má: o prohlášení se nemluví');
  });
});

// ── Zprávy k potvrzení ─────────────────────────────────────────

describe('zprávy, které musí odejít právě jednou', () => {
  test('šablonu má potvrzení, zbývá i číslo zásilky', () => {
    assert.deepEqual(SABLONY_ZPRAV, { potvrzeni: emailPotvrzeni, zbyva: emailZbyva, kod: emailKod });
  });

  test('závazné potvrzení: cena, termín, příze, znění podmínek, zadání a co bude dál', () => {
    const e = potvrzeni();
    assert.equal(e.subject, 'Závazné potvrzení: Svetr <s límcem> (POP26-0042)');
    vPoradi(holyText(e.html), [
      'závazně vám potvrzujeme zakázku POP26-0042 (Svetr <s límcem>). Tímto potvrzením vzniká smlouva o dílo.',
      'Cena za celou zakázku 12 500 Kč Předat dopravci nejpozději 20. 2. 2027 Příze Merino <šedá> 100 g × 6 Knoflíky × 5 '
        + 'Příze k vám dorazí nejpozději 15. 1. 2027 Podmínky spolupráce ve znění od 2. 1. 2027',
      'Zadání', 'Velikost a míry M, hrudník 96 cm rukáv 62 cm', 'Prosím volnější střih.',
      'Upřesnění zadání', 'Dotaz: Jak dlouhý má být rukáv?', 'Odpověď: Dlouhý, 62 cm. <do zápěstí>',
      'K zadání patří i předloha od zákazníka. Když ji od nás ještě nemáte, napište nám prosím.',
      'Když příze dorazí později, termín se o stejný počet dnů posouvá.',
      'K přízi přibalíme štítek, přišijte ho prosím na kus.',
      'Až bude kus hotový, vyfoťte ho i se štítkem a v účtu klepněte na Mám upleteno, nebo nám fotky pošlete v odpovědi na tento e-mail. '
        + 'Do 2 pracovních dnů odpovíme, jestli ho můžete odeslat.',
      'Otevřít zakázku', VETA_PRIHLASENI, 'Když v potvrzení něco nesedí, napište nám prosím hned. Stačí odepsat na tento e-mail.',
    ]);
    assert.ok(e.html.includes(`<a href="${PODMINKY}/2027-01-02"`), 'odkaz na tohle znění');
    assert.ok(e.html.includes('Merino &lt;šedá&gt; 100 g × 6<br>Knoflíky × 5'), 'příze po řádcích, escapovaná');
    assert.ok(!e.html.includes('2600123') && !holyText(e.html).includes('bez DPH'));
  });

  test('potvrzení: plátce DPH, bez předlohy, bez upřesnění a bez účtu', () => {
    assert.ok(holyText(potvrzeni({ pletarkaPlatceDph: true }).html).includes('Cena za celou zakázku 12 500 Kč bez DPH'));
    const t = holyText(potvrzeni({ odkaz: '', predlohy: { pocet: 0, otisky: [] }, doplneni: [] }).html);
    for (const neni of ['předloha', 'Upřesnění', 'Otevřít zakázku', 'v účtu', VETA_PRIHLASENI]) assert.ok(!t.includes(neni), neni);
    assert.ok(t.includes('Až bude kus hotový, vyfoťte ho i se štítkem a fotky nám pošlete v odpovědi na tento e-mail. Do 2 pracovních dnů'), t);
  });

  test('potvrzení zakázky, které už příze odešla: den, posun termínu ani štítek neslibuje', () => {
    const t = holyText(potvrzeni({ prizeDo: null }).html);
    vPoradi(t, ['Příze Merino <šedá> 100 g × 6 Knoflíky × 5 Podmínky spolupráce ve znění od 2. 1. 2027', 'Přízi jsme vám už poslali.', 'Až bude kus hotový']);
    for (const neni of ['dorazí', 'posouvá', 'přibalíme', 'null']) assert.ok(!t.includes(neni), neni);
    assert.ok(!holyText(potvrzeni().html).includes('už poslali'), 's dnem příchodu příze teprve odejde');
  });

  test('potvrzení poslané znovu po změně: za původními údaji řekne, co platí teď', () => {
    const dohoda = { cena: 13900, termin: '2027-03-05' };
    vPoradi(holyText(potvrzeni({ dohoda }).html), [
      'Cena za celou zakázku 12 500 Kč Předat dopravci nejpozději 20. 2. 2027',
      'Potom jsme se domluvili na změně. Teď platí: cena 13 900 Kč, předat dopravci nejpozději 5. 3. 2027.', 'Zadání',
    ]);
    assert.ok(holyText(potvrzeni({ dohoda, pletarkaPlatceDph: true }).html).includes('Teď platí: cena 13 900 Kč bez DPH, předat dopravci'));
    assert.ok(!holyText(potvrzeni().html).includes('na změně'), 'beze změny je to týž e-mail');
  });

  test('zbývá souhlas: tlačítko, věta k odepsání, bez IČO prohlášení', () => {
    const e = emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'souhlas' });
    assert.equal(e.subject, 'Zákazník zaplatil, zbývá jedna věc: Svetr <s límcem> (POP26-0042)');
    vPoradi(holyText(e.html), [
      'zákazník zaplatil zakázku POP26-0042 (Svetr <s límcem>). Závazně vám zakázku potvrdíme, jakmile odsouhlasíte Podmínky spolupráce.',
      'Odsouhlasit podmínky', VETA_PRIHLASENI, 'Bez účtu stačí odepsat: Souhlasím s Podmínkami spolupráce ze dne …',
      'Než potvrzení přijde, prosím nic nekupujte a nezačínejte plést.',
    ]);
    assert.ok(e.html.includes(`<a href="${PODMINKY}"`) && e.html.includes(`href="${ODKAZ}/17"`));
    assert.ok(!e.html.includes('13.2'));
    vPoradi(holyText(emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'souhlas', bezIco: true }).html), ['z bodu 13.2.', ...PROHLASENI_BEZ_ICO, 'Než potvrzení přijde']);
    const bezUctu = holyText(emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'souhlas', odkaz: '' }).html);
    assert.ok(bezUctu.includes('Stačí odepsat na tento e-mail: Souhlasím') && !bezUctu.includes('Odsouhlasit podmínky'), bezUctu);
  });

  test('zbývá potvrdit nabídku: připomene ji a řekne, co stačí odepsat', () => {
    const e = emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'platnost' });
    vPoradi(holyText(e.html), [
      'Potvrďte prosím, že vaše nabídka pořád platí, nebo nám napište jinou cenu či termín.',
      'Vaše nabídka: 12 500 Kč, předat dopravci nejpozději 20. 2. 2027.', 'Otevřít zakázku', VETA_PRIHLASENI,
      'Bez účtu stačí odepsat: Nabídka platí dál. Závazné potvrzení vám pak pošleme.', 'Než potvrzení přijde, prosím nic nekupujte a nezačínejte plést.',
    ]);
    assert.ok(!e.html.includes('Souhlasím') && !e.html.includes(PODMINKY));
    assert.ok(holyText(emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'platnost', pletarkaPlatceDph: true }).html).includes('Vaše nabídka: 12 500 Kč bez DPH, předat dopravci'));
    const bez = holyText(emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'platnost', odkaz: '', cena: null }).html);
    assert.ok(bez.includes('Stačí odepsat na tento e-mail: Nabídka platí dál.') && !bez.includes('Otevřít zakázku'), bez);
    assert.ok(!bez.includes('Vaše nabídka:') && !bez.includes('null'), 'cena chybí: nabídku nezopakuje');
  });

  test('číslo zásilky: kus může odejít, kde ho podat, štítek z přílohy a co čekáme potom', () => {
    const e = cisloZasilky();
    assert.equal(e.subject, 'Kus můžete poslat: Svetr <s límcem> (POP26-0042)');
    vPoradi(holyText(e.html), [
      'píšeme vám k zakázce POP26-0042 (Svetr <s límcem>). Na fotkách nevidíme zjevnou vadu, kus můžete poslat.',
      'Podejte ho prosím v Zásilkovně. Číslo zásilky: Z1234567890',
      'Podací štítek je v příloze, vytiskněte ho a nalepte na balík. Je na něm jméno zákazníka, použijte ho jen k odeslání.',
      'Dopravu platíme my. Zbytek příze prosím přibalte. Když chcete, přidejte kartičku se svým jménem.',
      'Odměnu pošleme převodem. Napište nám prosím v odpovědi jméno, adresu, datum narození a číslo účtu.',
      'Otevřít zakázku', VETA_PRIHLASENI, 'Když něco nesedí, stačí odepsat na tento e-mail.',
    ]);
    assert.ok(e.html.includes(`href="${ODKAZ}/17"`));
    // E-mail může výjimečně přijít dvakrát, druhý nesmí vypadat jako jiná zásilka.
    assert.ok(!/nov(?:á|é|ou)(?!\p{L})|jin(?:á|é|ou)(?!\p{L})|dřív|nepoužívejte/iu.test(holyText(e.html)), holyText(e.html));
    assert.equal(e.attachments, undefined, 'štítek přidá až odeslání');
  });

  test('číslo zásilky: bez fotek, bez štítku, s IČO a bez účtu', () => {
    const bezFotek = holyText(cisloZasilky({ upleteno: false }).html);
    assert.ok(bezFotek.includes('(Svetr <s límcem>). Kus můžete poslat. ') && !bezFotek.includes('fotk'), bezFotek);
    assert.ok(!/štítek|příloz|jméno zákazníka/.test(holyText(cisloZasilky({ stitek: false }).html)), 'nic, co v e-mailu není');
    const sIco = holyText(cisloZasilky({ bezIco: false }).html);
    assert.ok(sIco.includes('Fakturu nám prosím pošlete do 15 dnů od předání kusu.') && !/datum narození|převodem/.test(sIco), sIco);
    const bezUctu = holyText(cisloZasilky({ odkaz: '' }).html);
    assert.ok(!bezUctu.includes('Otevřít zakázku') && bezUctu.includes('stačí odepsat na tento e-mail'), bezUctu);
  });

  test('číslo zásilky: když jí mohlo dřív přijít jiné, řekne, že neplatí', () => {
    vPoradi(holyText(cisloZasilky({ jineCislo: true }).html), ['Číslo zásilky: Z1234567890', 'Číslo zásilky, které jsme vám poslali dřív, už nepoužívejte.', 'Podací štítek']);
  });

  test('kopie souhlasu zapsaného obsluhou: co, kdy, znění a odkaz na ně', () => {
    const e = emailKopieSouhlasu({ brand: ZNACKA, den: '2027-01-05', verze: '2027-01-02', podminkyOdkaz: PODMINKY, prohlaseni: true });
    assert.equal(e.subject, 'Kopie vašeho souhlasu');
    vPoradi(holyText(e.html), [
      'děkujeme za souhlas s Podmínkami spolupráce. Uložili jsme ho a posíláme vám jeho kopii.', 'Dne 5. 1. 2027 Podmínky spolupráce ve znění od 2. 1. 2027',
      'Zapsali jsme váš souhlas takto:', 'Souhlasím s Podmínkami spolupráce ve znění od 2. 1. 2027.',
      'Souhlasím, že příze, rozpracovaný i hotový kus patří po celou dobu společnosti SEIL s.r.o. (bod 4.2).',
      'Potvrzuji prohlášení z bodu 13.2.', ...PROHLASENI_BEZ_ICO, 'Když něco nesedí, stačí odepsat na tento e-mail.',
    ]);
    assert.ok(e.html.includes(`<a href="${PODMINKY}/2027-01-02"`));
    const sIco = emailKopieSouhlasu({ brand: ZNACKA, den: '2027-01-05', verze: '2027-01-02' });
    assert.ok(!sIco.html.includes('13.2') && !sIco.html.includes(PROHLASENI_BEZ_ICO[0]), 's IČO prohlášení nedala');
    assert.ok(holyText(sIco.html).includes('ve znění od 2. 1. 2027') && !sIco.html.includes('/2027-01-02'), 'bez adresy podmínek jen datum');
  });
});

// ── Peněženka ──────────────────────────────────────────────────

describe('co e-maily říkají o odměně', () => {
  const DOKLADY = ['doklad', 'vyuctovani', 'faktura'];
  const ODEPSAT = {
    doklad: 'Bez účtu stačí odepsat jméno, adresu, datum narození a číslo účtu.',
    vyuctovani: 'Bez účtu stačí odepsat jméno, sídlo a číslo účtu.',
    faktura: 'Bez účtu stačí odepsat číslo účtu.',
  };
  /** Kolikrát je v e-mailu tlačítko na adresu. */
  const tlacitek = (html, adresa) => html.split(`href="${adresa}"`).length - 1;

  test('bez odkazu do Peněženky odcházejí potvrzení a číslo zásilky byte po bytu jako dřív', () => {
    // Otisky z doby, než e-maily o Peněžence věděly.
    const DRIV = [
      ['1f4a152bb498be00416314778e3a437ae7d03563bb89d5cd08f621add3e9e487', (d) => potvrzeni(d)],
      ['660f326fb7b99b2b3001dc767552e05596c1c632a519c913f15a076fd881f756', (d) => potvrzeni({ odkaz: '', ...d })],
      ['606382ac458deb9245072acc4d21b573e43be19c33555d1ddb2fd0f56c1571fe', (d) => cisloZasilky(d)],
      ['edef7eba1d68908a83752751412f8b7c3269c721752963414a591516fc5d0b60', (d) => cisloZasilky({ bezIco: false, ...d })],
      ['9113f9b4a5c7125936c4d209a6a8bda357bed6f4a21ce0f454169efbaebdc8a3',
        (d) => cisloZasilky({ odkaz: '', upleteno: false, stitek: false, jineCislo: true, ...d })],
    ];
    for (const [otisk, slozit] of DRIV) {
      assert.equal(sha(slozit({}).html), otisk);
      for (const doklad of DOKLADY) {
        for (const udajeChybi of [true, false]) {
          assert.equal(sha(slozit({ doklad, udajeChybi, penezenka: '', fakturaKam: 'faktury@pletarky-test.cz' }).html), otisk, `${doklad}, chybí: ${udajeChybi}`);
        }
      }
    }
  });

  test('kam poslat odměnu: vlastní e-mail, nic o nabídce ani o pletení', () => {
    for (const doklad of DOKLADY) {
      const e = emailZbyva({ brand: ZNACKA, duvod: 'udaje', cislo: 'POP26-0042', coUplest: 'Svetr <s límcem>', doklad, udajeChybi: true, penezenka: PENEZENKA });
      assert.equal(e.subject, 'Kam máme poslat odměnu?');
      const t = holyText(e.html);
      vPoradi(t, [
        'Kam máme poslat odměnu?', 'POP26-0042', 'Dobrý den,',
        'odměna za zakázku POP26-0042 (Svetr <s límcem>) je na řadě. Vyplňte si prosím v účtu, kam ji máme poslat.',
        'Otevřít Peněženku', VETA_PRIHLASENI, ODEPSAT[doklad],
      ]);
      for (const jiny of DOKLADY.filter((d) => d !== doklad)) assert.ok(!t.includes(ODEPSAT[jiny]), `${doklad}: ${jiny}`);
      assert.equal(tlacitek(e.html, PENEZENKA), 1);
      assert.ok(!e.html.includes('<s límcem>'));
      assert.doesNotMatch(t, /nabídk|nekupujte|nezačínejte|zákazník|závazn|Kč/i);
    }
  });

  test('číslo zásilky s Peněženkou: co chybí vyplnit, kdo vystaví doklad a kam poslat fakturu', () => {
    const DOPRAVA = 'Když chcete, přidejte kartičku se svým jménem.';
    const VYPLNIT = 'Vyplňte si prosím v účtu, kam máme odměnu poslat.';
    const VETY = {
      doklad: [],
      vyuctovani: ['Vyúčtování vystavíme za vás, vlastní fakturu neposílejte.'],
      faktura: ['Fakturu nám prosím pošlete na faktury@pletarky-test.cz do 15 dnů od předání kusu, na každou zakázku zvlášť.'],
    };
    const NEKONCI = ['Otevřít zakázku', VETA_PRIHLASENI, 'Když něco nesedí, stačí odepsat na tento e-mail.'];
    const kod = (data) => cisloZasilky({ penezenka: PENEZENKA, fakturaKam: 'faktury@pletarky-test.cz', bezIco: data.doklad === 'doklad', ...data });
    for (const doklad of DOKLADY) {
      const chybi = kod({ doklad, udajeChybi: true });
      const t = holyText(chybi.html);
      assert.ok(t.includes([DOPRAVA, VYPLNIT, 'Otevřít Peněženku', ODEPSAT[doklad], ...VETY[doklad], ...NEKONCI].join(' ')), `${doklad}: ${t}`);
      assert.deepEqual([tlacitek(chybi.html, PENEZENKA), tlacitek(chybi.html, `${ODKAZ}/17`)], [1, 1]);
      const maVse = kod({ doklad, udajeChybi: false });
      assert.ok(holyText(maVse.html).includes([DOPRAVA, ...VETY[doklad], ...NEKONCI].join(' ')), `${doklad}: ${holyText(maVse.html)}`);
      assert.equal(tlacitek(maVse.html, PENEZENKA), 0, 'co je vyplněné, znovu nechce');
      for (const e of [chybi, maVse]) assert.doesNotMatch(holyText(e.html), /Odměnu pošleme převodem|Napište nám prosím v odpovědi/);
    }
    // Bez adresy zakázek je v e-mailu jediné tlačítko a pod ním, jak se přihlásit.
    const bezZakazek = holyText(kod({ doklad: 'doklad', udajeChybi: true, odkaz: '' }).html);
    assert.ok(bezZakazek.includes([VYPLNIT, 'Otevřít Peněženku', VETA_PRIHLASENI, ODEPSAT.doklad, NEKONCI[2]].join(' ')), bezZakazek);
    // Bez e-mailu pro faktury adresa pro odpovědi e-shopu.
    assert.ok(holyText(kod({ doklad: 'faktura', fakturaKam: '' }).html).includes('Fakturu nám prosím pošlete na obchod@pletarky-test.cz do 15 dnů'));
  });

  test('závazné potvrzení s Peněženkou: připomene údaje, jen dokud chybí', () => {
    const e = potvrzeni({ doklad: 'doklad', udajeChybi: true, penezenka: PENEZENKA });
    vPoradi(holyText(e.html), ['Otevřít zakázku', VETA_PRIHLASENI, 'Vyplňte si prosím v účtu, kam odměnu poslat.', 'Když v potvrzení něco nesedí']);
    assert.ok(e.html.includes(`<a href="${PENEZENKA}"`) && e.html.includes('>v účtu</a>, kam odměnu poslat.'));
    assert.deepEqual(potvrzeni({ doklad: 'faktura', udajeChybi: false, penezenka: PENEZENKA }), potvrzeni());
  });
});

// ── Konec zakázky ──────────────────────────────────────────────

describe('výměna, vrácení a zrušení', () => {
  const NEPRACUJTE = 'Prosíme, dál na ní nepracujte.';
  const CAST = 'Zaplatíme vám část odměny podle toho, jakou část kusu máte hotovou, za dokončený kus celou. Pošlete nám prosím fotku v odpovědi na tento e-mail.';
  const PRIZE = 'Přízi a rozpracovaný kus nám prosím pošlete zpět na naše náklady. Odpovězte na tento e-mail a domluvíme se, jak.';
  const KUS = 'Kus a zbytek příze nám prosím pošlete na naše náklady. Odpovězte na tento e-mail a domluvíme se, jak.';
  const CISLO = 'Číslo zásilky, které jsme vám poslali, už nepoužívejte.';
  const ODMENY = /odměn/i;

  test('zrušení po potvrzení: část odměny, příze jen když odešla; s číslem zásilky celá a kus k nám; po předání jen celá', () => {
    const po = (data) => text('zrusena', { ...OBE, potvrzeno: true, ...data });
    const zacatek = 'zakázka POP26-0042 (Svetr <s límcem>), kterou jsme vám zadali, byla zrušena.';
    vPoradi(po({}), [`${zacatek} ${NEPRACUJTE}`, CAST, 'Omlouváme se za komplikace a děkujeme za pochopení.']);
    assert.ok(!/příz/i.test(po({})), 'příze jí neodešla');
    vPoradi(po({ prize: true }), [`${zacatek} ${NEPRACUJTE}`, CAST, PRIZE]);
    const sCislem = po({ prize: true, kod: true });
    vPoradi(sCislem, [zacatek, 'Odměnu vám zaplatíme celou. Kus zákazníkovi už neposílejte, pošlete ho na naše náklady nám. Odpovězte na tento e-mail a domluvíme se, jak.']);
    assert.ok(!sCislem.includes(NEPRACUJTE) && !sCislem.includes('část odměny'), 'hotový kus: není na čem pracovat');
    for (const predano of [{ predano: true }, { predano: true, prize: true, kod: true }]) {
      const t = po(predano);
      assert.ok(t.includes('Odměnu vám zaplatíme celou.') && !/příz|pošlete|nepracujte/i.test(t), `po předání o přízi ani kusu nic: ${t}`);
    }
    // Závazné potvrzení má, i když e-shop podmínky mezitím vypnul.
    assert.ok(text('zrusena', { potvrzeno: true }).includes(CAST));
  });

  test('zrušení a výměna, když má upleteno: celá odměna a hotový kus k nám, fotku ani rozpracovaný kus nechceme', () => {
    const zruseni = text('zrusena', { ...OBE, potvrzeno: true, prize: true, upleteno: true });
    vPoradi(zruseni, ['kterou jsme vám zadali, byla zrušena.', `Odměnu vám zaplatíme celou. ${KUS}`]);
    const vymena = (duvod, data = {}) => text('vymenena', { ...OBE, podminkyOdkaz: SNIMEK.podminkyOdkaz, duvod, potvrzeno: true, prize: true, upleteno: true, ...data });
    for (const duvod of ['chyba', 'neozyva']) vPoradi(vymena(duvod), ['rušíme.', 'Odměnu vám zaplatíme celou.', KUS]);
    vPoradi(vymena('vratila'), ['Odměna za hotovou část platí tak, jak jsme se domluvili.', KUS]);
    const odstoupeni = vymena('neozyva', { poLhute: true });
    vPoradi(odstoupeni, ['od smlouvy odstupujeme', KUS]);
    assert.ok(!ODMENY.test(odstoupeni), 'po odstoupení se odměna neslibuje ani za hotový kus');
    for (const t of [zruseni, vymena('chyba'), vymena('vratila'), odstoupeni]) assert.ok(!/část odměny|fotku|rozpracovan/.test(t), t);
    // Číslo zásilky už má: ať kus zákazníkovi neposílá.
    assert.ok(text('zrusena', { ...OBE, potvrzeno: true, prize: true, upleteno: true, kod: true }).includes('Kus zákazníkovi už neposílejte, pošlete ho na naše náklady nám.'));
  });

  test('zrušení, když už je o odměně rozhodnuto: nic dalšího neslibuje ani nechce', () => {
    for (const data of [{ predano: true }, { predano: true, kod: true, prize: true }, { prize: true }, { upleteno: true }]) {
      const t = text('zrusena', { ...OBE, potvrzeno: true, maOdmenu: true, ...data });
      vPoradi(t, ['zakázka POP26-0042 (Svetr <s límcem>), kterou jsme vám zadali, byla zrušena.', 'Na domluvě o odměně se tím nic nemění.', 'Omlouváme se za komplikace']);
      assert.ok(!/zaplatíme|fotku|příz|pošlete|nepracujte/i.test(t), t);
    }
  });

  test('číslo zásilky, které dostala, už nemá použít: výměna i zrušení, dokud kus nepředala', () => {
    for (const potvrzeno of [true, false]) {
      const zrusena = (data) => text('zrusena', { ...OBE, potvrzeno, ...data });
      assert.ok(zrusena({ kod: true }).includes(CISLO), `zrušení, potvrzeno ${potvrzeno}`);
      assert.ok(!zrusena({ kod: true, predano: true }).includes(CISLO), 'kus už má dopravce');
      assert.ok(!zrusena({ prize: true }).includes(CISLO), 'číslo jí neodešlo');
      for (const duvod of ['vratila', 'neozyva', 'dohoda', 'chyba', 'vzala-zpet']) {
        const vymena = (data) => text('vymenena', { ...OBE, podminkyOdkaz: SNIMEK.podminkyOdkaz, duvod, potvrzeno, poLhute: true, ...data });
        assert.ok(vymena({ kod: true, prize: true }).includes(CISLO), `výměna ${duvod}, potvrzeno ${potvrzeno}`);
        assert.ok(!vymena({ prize: true }).includes(CISLO), duvod);
      }
    }
  });

  test('zrušení bez potvrzení: dnešní text bez rodu, o odměně nic, dokud kus nepředala', () => {
    const t = text('zrusena', { ...OBE, prize: true, kod: true, upleteno: true });
    vPoradi(t, [`byla zrušena. ${NEPRACUJTE}`, 'Pokud už pletete nebo vám přišla příze, odpovězte prosím na tento e-mail a domluvíme se, co dál.',
      'Omlouváme se za komplikace a děkujeme za pochopení.']);
    assert.ok(!ODMENY.test(t) && !t.includes('začala'), t);
  });

  test('bez potvrzení, ale předala: odměna je její celá, na zakázce už pracovat nemůže', () => {
    const zruseni = text('zrusena', { ...OBE, prize: true, kod: true, predano: true });
    vPoradi(zruseni, ['kterou jsme vám zadali, byla zrušena.', 'Odměnu vám zaplatíme celou.', 'Omlouváme se za komplikace a děkujeme za pochopení.']);
    for (const duvod of ['vratila', 'neozyva', 'dohoda', 'chyba', 'vzala-zpet']) {
      const vymena = text('vymenena', { ...OBE, duvod, prize: true, kod: true, predano: true, poLhute: true });
      assert.ok(vymena.includes('Odměnu vám zaplatíme celou.') && !/příz|pošlete/i.test(vymena) && !vymena.includes(CISLO), `${duvod}: ${vymena}`);
    }
    assert.ok(!/příz|pošlete|nepracujte|domluvíme/i.test(zruseni) && !zruseni.includes(CISLO), zruseni);
  });

  test('kus vrácený k doplnění hotový není, i když číslo zásilky už má: část odměny a rozpracovaný kus zpátky', () => {
    const doplnuje = { ...OBE, potvrzeno: true, prize: true, kod: true, doplnuje: true };
    vPoradi(text('zrusena', doplnuje), [`byla zrušena. ${NEPRACUJTE}`, CAST, PRIZE, CISLO]);
    vPoradi(text('vymenena', { ...doplnuje, duvod: 'chyba' }), [NEPRACUJTE, CISLO, CAST, PRIZE]);
    vPoradi(text('vymenena', { ...doplnuje, duvod: 'vratila' }), [CISLO, 'Odměna za hotovou část platí tak, jak jsme se domluvili.', PRIZE]);
    assert.ok(!ODMENY.test(text('vymenena', { ...doplnuje, duvod: 'neozyva', poLhute: true })), 'odstoupení');
  });

  test('výměna, když už je o odměně rozhodnuto: nic dalšího neslibuje ani nechce', () => {
    const t = text('vymenena', { ...OBE, podminkyOdkaz: SNIMEK.podminkyOdkaz, duvod: 'chyba', potvrzeno: true, prize: true, predano: true, maOdmenu: true });
    vPoradi(t, ['rušíme.', 'Na domluvě o odměně se tím nic nemění.']);
    assert.ok(!/zaplatíme|fotku|příz|pošlete/i.test(t), t);
  });

  test('výměna s potvrzením: odstoupení, zrušení, nebo dohoda', () => {
    const po = (duvod, data = {}) => text('vymenena', { ...OBE, podminkyOdkaz: SNIMEK.podminkyOdkaz, duvod, potvrzeno: true, ...data });
    const odstoupeni = rozhodnuti('vymenena', { ...OBE, podminkyOdkaz: SNIMEK.podminkyOdkaz, duvod: 'neozyva', potvrzeno: true, poLhute: true, prize: true });
    assert.equal(odstoupeni.subject, 'Zakázku zadáme jinde: Svetr <s límcem> (POP26-0042)');
    vPoradi(holyText(odstoupeni.html), [
      'kus ze zakázky POP26-0042 (Svetr <s límcem>) nebyl předaný ani do 14 dnů po termínu, a proto od smlouvy odstupujeme (bod 8.2 podmínek).', NEPRACUJTE, PRIZE,
    ]);
    assert.ok(odstoupeni.html.includes(`<a href="${SNIMEK.podminkyOdkaz}"`), 'odkaz na znění, kterým se smlouva řídí');
    assert.ok(!ODMENY.test(holyText(odstoupeni.html)), 'po odstoupení se odměna neslibuje');

    vPoradi(po('neozyva', { prize: true }), [`zakázku POP26-0042 (Svetr <s límcem>) rušíme. ${NEPRACUJTE}`, CAST, PRIZE]);
    vPoradi(po('chyba', { poLhute: true }), ['rušíme. Je to naše chyba, omlouváme se.', NEPRACUJTE, CAST]);
    vPoradi(po('chyba', { kod: true }), [NEPRACUJTE, 'Odměnu vám zaplatíme celou.', KUS]);
    for (const duvod of ['vratila', 'dohoda']) {
      const t = po(duvod, { poLhute: true, prize: true });
      vPoradi(t, ['smlouvu ukončujeme dohodou.', NEPRACUJTE, 'Odměna za hotovou část platí tak, jak jsme se domluvili.', PRIZE]);
      assert.ok(!t.includes(CAST) && !t.includes('rušíme') && !t.includes('odstupujeme'), t);
    }
    for (const duvod of ['neozyva', 'chyba', 'vratila', 'dohoda']) assert.ok(!po(duvod).includes(PRIZE), `${duvod}: příze jí neodešla`);
  });

  test('výměna bez potvrzení: žádná smlouva, odměna ani odstoupení', () => {
    const bez = (duvod, data = {}) => text('vymenena', { ...OBE, duvod, ...data });
    for (const duvod of ['vratila', 'dohoda']) assert.ok(bez(duvod).includes(`(Svetr <s límcem>) podle naší domluvy zadáme jinde. ${NEPRACUJTE}`), duvod);
    assert.ok(bez('neozyva', { poLhute: true }).includes(`(Svetr <s límcem>) zadáme jinde. ${NEPRACUJTE}`), 'na ničem jsme se nedomluvili');
    assert.ok(bez('chyba').includes(`zadáme jinde. Je to naše chyba, omlouváme se. ${NEPRACUJTE}`));
    assert.ok(bez('vzala-zpet').includes(`podle vaší zprávy nabídka už neplatí. Zadáme ji jinde. ${NEPRACUJTE}`));
    for (const duvod of ['vratila', 'neozyva', 'dohoda', 'chyba', 'vzala-zpet']) {
      const t = bez(duvod, { poLhute: true });
      assert.ok(!/smlouv|odměn|příz/i.test(t), t);
      assert.ok(bez(duvod, { prize: true }).includes(PRIZE), `${duvod}: přízi už má`);
    }
  });

  test('vrácení omylem, zakázka zase volná a zrušení vzaté zpět', () => {
    const omylem = rozhodnuti('omylem', OBE);
    assert.equal(omylem.subject, 'Zakázka zatím není zadaná: Svetr <s límcem> (POP26-0042)');
    assert.ok(holyText(omylem.html).includes('zakázku POP26-0042 (Svetr <s límcem>) jsme vám přiřadili omylem, omlouváme se. Zatím ji nemá nikdo. Ozveme se, až se rozhodne.'));

    const volna = rozhodnuti('volna', OBE);
    assert.equal(volna.subject, 'Zakázka je zase volná: Svetr <s límcem> (POP26-0042)');
    vPoradi(holyText(volna.html), [
      'zakázka POP26-0042 (Svetr <s límcem>) je zase volná. Jestli o ni máte zájem, potvrďte v účtu, že vaše nabídka platí dál, nebo nám to napište v odpovědi na tento e-mail.',
      'Otevřít zakázku', VETA_PRIHLASENI, 'Bez účtu stačí odepsat: Nabídka platí dál.',
    ]);
    assert.ok(volna.html.includes(`href="${ODKAZ}/17"`));
    const bezNabidky = text('volna', { ...OBE, nabidla: false });
    assert.ok(bezNabidky.includes('nabídněte v účtu cenu za práci a termín, nebo nám je napište v odpovědi na tento e-mail.') && !bezNabidky.includes('platí dál'), bezNabidky);
    assert.ok(text('volna').includes('Jestli o ni máte zájem, potvrďte, že vaše nabídka platí dál. Stačí odepsat na tento e-mail: Nabídka platí dál.'));
    assert.ok(text('volna', { nabidla: false }).includes('napište nám cenu za práci a termín v odpovědi na tento e-mail.'));

    const pokracuje = rozhodnuti('pokracuje', OBE);
    assert.equal(pokracuje.subject, 'Zakázka pokračuje: Svetr <s límcem> (POP26-0042)');
    vPoradi(holyText(pokracuje.html), [
      'zakázka POP26-0042 (Svetr <s límcem>) platí dál podle závazného potvrzení. Předchozí e-mail o zrušení prosím neberte v úvahu, omlouváme se.',
      'Otevřít zakázku', 'Když máte dotaz, stačí odepsat na tento e-mail.',
    ]);
    assert.ok(!text('pokracuje').includes('Otevřít zakázku'), 'bez účtu bez tlačítka');
  });
});

// ── Hotový kus ─────────────────────────────────────────────────

test('kus k doplnění: co obsluha napsala, tlačítko do účtu a fotky i odpovědí; bez účtu jen odpovědí', () => {
  const e = rozhodnuti('doplnit', { ...OBE, doplnit: 'Chybí fotka štítku.\nA prosím <rukáv> zblízka.' });
  assert.equal(e.subject, 'Ještě jedna věc ke kusu: Svetr <s límcem> (POP26-0042)');
  vPoradi(holyText(e.html), [
    'než kus ze zakázky POP26-0042 (Svetr <s límcem>) pošlete zákazníkovi, potřebujeme ještě jednu věc:', 'Co je potřeba doplnit',
    'Chybí fotka štítku.', 'A prosím <rukáv> zblízka.', 'Otevřít zakázku', VETA_PRIHLASENI,
    'Až to doplníte, klepněte v účtu znovu na Mám upleteno, nebo nám fotky pošlete v odpovědi na tento e-mail.',
  ]);
  assert.ok(e.html.includes('Chybí fotka štítku.<br>A prosím &lt;rukáv&gt; zblízka.'), 'řádky zůstanou, text se escapuje');
  assert.ok(e.html.includes(`href="${ODKAZ}/17"`));
  const bezUctu = text('doplnit', { doplnit: 'Chybí fotka štítku.' });
  assert.ok(!bezUctu.includes('Otevřít zakázku') && !bezUctu.includes('Mám upleteno') && bezUctu.includes('Fotky můžete poslat v odpovědi na tento e-mail.'), bezUctu);
});

// ── Všechny dohromady ──────────────────────────────────────────

describe('každý e-mail', () => {
  const stavy = [
    {}, { zaplaceno: true }, { vyprsela: true, platiDo: '2026-12-20' }, { chybiSouhlas: true, bezIco: true }, { platiDo: '2027-01-27', chybiSouhlas: true },
  ];
  const vsechny = [
    ['zadání', zadani(OBE)], ['zadání bez IČO', zadani({ ...OBE, bezIco: true })],
    ...stavy.map((s, i) => [`výběr ${i + 1}`, rozhodnuti('vybrana', { ...OBE, ...s })]),
    ...['nevybrana', 'neaktualni', 'omylem', 'volna', 'pokracuje', 'zrusena'].map((druh) => [druh, rozhodnuti(druh, OBE)]),
    ['volná bez účtu', rozhodnuti('volna')], ['volná bez nabídky', rozhodnuti('volna', { ...OBE, nabidla: false })],
    ...[OBE, {}].map((s) => ['k doplnění', rozhodnuti('doplnit', { ...s, doplnit: 'Chybí fotka štítku.' })]),
    ...[{}, { prize: true }, { kod: true }, { predano: true }, { upleteno: true }, { predano: true, maOdmenu: true }].map((s, i) => [
      `zrušení ${i + 1}`, rozhodnuti('zrusena', { ...OBE, potvrzeno: true, ...s }),
    ]),
    ...['vratila', 'neozyva', 'dohoda', 'chyba', 'vzala-zpet'].flatMap((duvod) => [[true, true], [true, false], [false, false]].map(([potvrzeno, poLhute]) => [
      `výměna ${duvod} ${potvrzeno} ${poLhute}`, rozhodnuti('vymenena', { ...OBE, duvod, potvrzeno, poLhute, prize: true }),
    ])),
    ['výměna s hotovým kusem', rozhodnuti('vymenena', { ...OBE, duvod: 'chyba', potvrzeno: true, upleteno: true })],
    ['potvrzení', potvrzeni()], ['potvrzení bez účtu', potvrzeni({ odkaz: '', pletarkaPlatceDph: true })],
    ...['souhlas', 'platnost'].flatMap((duvod) => ['', `${ODKAZ}/17`].map((odkaz) => [`zbývá ${duvod}`, emailZbyva({ ...ZPRAVA_ZBYVA, duvod, odkaz, bezIco: true })])),
    ...['doklad', 'vyuctovani', 'faktura'].flatMap((doklad) => [
      [`kam poslat odměnu, ${doklad}`, emailZbyva({ ...ZPRAVA_ZBYVA, duvod: 'udaje', doklad, penezenka: PENEZENKA })],
      ...[true, false].map((udajeChybi) => [`číslo zásilky s Peněženkou, ${doklad}`, cisloZasilky({ doklad, udajeChybi, penezenka: PENEZENKA })]),
    ]),
    ['potvrzení s Peněženkou', potvrzeni({ udajeChybi: true, penezenka: PENEZENKA })],
    ['číslo zásilky', cisloZasilky()], ['číslo zásilky bez účtu', cisloZasilky({ odkaz: '', upleteno: false, stitek: false, bezIco: false, jineCislo: true })],
    ['změna', emailZmenyZakazky({ brand: ZNACKA, zadani: ZADANI, cena: 1500, termin: '2027-02-20', odkaz: ODKAZ, osloveniId: 17 })],
    ['kopie souhlasu', emailKopieSouhlasu({ brand: ZNACKA, den: '2027-01-05', verze: '2027-01-02', podminkyOdkaz: PODMINKY, prohlaseni: true })],
  ];
  // „jste začala“, „nemohl byste“: podle příčestí v jednotném čísle se pozná rod.
  const ROD = /(?<!\p{L})(?:jste|byste|kdybyste)\s+(?:\p{L}+\s+){0,3}\p{L}+la?(?!\p{L})|(?<!\p{L})\p{L}+la?\s+(?:jste|byste)(?!\p{L})/iu;

  test('je bez rodu a bez dlouhé pomlčky', () => {
    assert.ok(ROD.test(text('zrusena')) && ROD.test(text('vybrana')), 'dnešní texty rod mají, výraz ho pozná');
    for (const [popis, { subject, html }] of vsechny) {
      const t = `${subject} ${holyText(html)}`;
      assert.ok(!ROD.test(t), `${popis}: ${ROD.exec(t)?.[0]}`);
      assert.ok(!html.includes('\u2014') && !subject.includes('\u2014'), `${popis}: dlouhá pomlčka`);
      assert.ok(!/undefined|null|NaN|\[object/.test(html), `${popis}: díra v textu`);
    }
  });

  test('má číslo zakázky v předmětu i v textu, ale nic, co by zákazníka prozradilo', () => {
    for (const [popis, { subject, html }] of vsechny.filter(([p]) => p !== 'kopie souhlasu')) {
      if (!popis.startsWith('kam poslat odměnu')) assert.ok(subject.endsWith(': Svetr <s límcem> (POP26-0042)'), `${popis}: ${subject}`);
      assert.ok(holyText(html).includes('POP26-0042'), popis);
      assert.ok(!html.includes('<s límcem>'), `${popis}: text zákazníka se escapuje`);
    }
  });

  test('jde vyřídit i bez účtu a vede jen na web e-shopu', () => {
    const CESTA = /odpov(?:ědi|ězte|ědět|ědi připište)|odepsat|v odpovědi/i;
    for (const [popis, { html }] of vsechny) {
      const t = holyText(html);
      if (t.includes(VETA_PRIHLASENI) || t.includes('Otevřít')) assert.ok(CESTA.test(t), `${popis}: jen s účtem`);
      for (const [, adresa] of html.matchAll(/href="([^"]*)"/g)) {
        assert.ok(adresa.startsWith('https://www.pletarky-test.cz') || adresa.startsWith('mailto:'), `${popis}: ${adresa}`);
      }
    }
  });

  test('druhy po rozhodnutí: každý má nadpis, neznámý vyhodí', () => {
    assert.deepEqual(Object.values(DRUHY_EMAILU).map((d) => d.nazev), [
      'Zakázka je vaše', 'Zakázku jsme zadali jinde', 'Poptávka už není aktuální', 'Zakázka byla zrušena',
      'Zakázka zatím není zadaná', 'Zakázka je zase volná', 'Zakázku zadáme jinde', 'Zakázka pokračuje', 'Ještě jedna věc ke kusu',
    ]);
    for (const [druh, { nazev }] of Object.entries(DRUHY_EMAILU)) assert.ok(text(druh).includes(nazev), druh);
    assert.throws(() => rozhodnuti('jiny'), /Neznámý druh/);
  });
});
