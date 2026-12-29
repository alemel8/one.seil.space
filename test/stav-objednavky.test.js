// Výběr stavu v záhlaví detailu přijaté objednávky (src/stav-objednavky.js):
// volby a otázky potvrzovacího okna podle toho, co přepnutí opravdu udělá
// (vyridObjednavku v src/vyrizeni-objednavky.js, POST /stav v src/routes/toneracek.js,
// expedice do skladu jen u e-shopu s adresou skladu). Čisté funkce, bez databáze.
//
//   node --test test/stav-objednavky.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { VOLBA_DOBROPISU, VOLBA_EMAILU_STORNA, VYRIZENA_CEKA_NA_PLATBU, cekaNaPlatbu, vetaZrusteIPoptavku, volbyStavu } from '../src/stav-objednavky.js';
import { radaPoNejistem } from '../src/expedice.js';
import { UPOZORNENI_NEJISTE } from '../src/balik-po-zaplaceni.js';

const STAVY = ['Přijata', 'Vyřízena', 'Stornována'];

/** Objednávka s rozumnými výchozími hodnotami, `prepis` přepíše cokoli. */
const objednavka = (prepis = {}) => ({
  id: 'o1', order_number: '261001', status: 'Přijata', email: 'jana@example.invalid',
  payment_method: 'Platba kartou', paid_at: null, tracking_number: '', warehouse_sent_at: null, sklad_stav: 'neplati',
  ...prepis,
});

/** Volby jako mapa podle hodnoty, ať test čte jen tu, o kterou jde. */
const volby = (order, moznosti = {}) => {
  const seznam = volbyStavu(order, { stavy: STAVY, ...moznosti });
  return { seznam, v: Object.fromEntries(seznam.map((x) => [x.hodnota, x])) };
};

// Balík ze stavBalikuProDetail: stav ikony a co s balíkem udělá vyřízení (priVyrizeni).
const PODAT = { stav: 'podat', zobrazeni: '', priVyrizeni: 'podat', cekaDo: null, posledni: null };
const NELZE = { stav: 'nelze', zobrazeni: '', priVyrizeni: 'nelze', cekaDo: null, posledni: null };
/** Karta bez potvrzené platby: ikona šedá (nezaplaceno), vyřízení balík podá (prekazkaBalikuSql s `vyrizeni`). */
const KARTA_BEZ_PLATBY = { ...NELZE, prekazka: 'nezaplaceno', priVyrizeni: 'podat' };
/** Po nejistém výsledku (kód 'nejiste'): ikona podá po otázce, vyřízení ne. */
const NEJISTE = { ...PODAT, priVyrizeni: 'nejiste', posledni: { kod: 'nejiste', chyba: 'Balík se nepodařilo podat' } };
/** Žádost bez odpovědi z 9:41 pražského času, okno do 9:46. */
const PROBIHA = {
  stav: 'probiha', zobrazeni: '', priVyrizeni: 'probiha', cekaDo: new Date('2026-12-16T08:46:00Z'),
  posledni: { kod: 'bez-odpovedi', chyba: 'fetch failed' },
};
/** Rada po nejistém výsledku doslova, táž jako řádek Balík a hlášky (radaPoNejistem v src/expedice.js). */
const RADA = 'když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou';
const VYRIZENI_PO_NEJISTEM = 'Balík se nepodá: web e-shopu ho minule nepotvrdil a zásilka mohla v Zásilkovně vzniknout.'
  + ' Vystaví se faktura a zákazník ji dostane e-mailem bez sledovacího čísla zásilky.'
  + ` Nejdřív zvolte Zpět a zkontrolujte Zásilkovnu: ${RADA}.`;
/** Karta bez potvrzené platby po nejistém výsledku: ikona šedá (nezaplaceno), vyřízení balík nepodá. */
const KARTA_NEJISTE = { ...KARTA_BEZ_PLATBY, priVyrizeni: 'nejiste', posledni: NEJISTE.posledni };
/** Okno Vyřízena u ní: šedou ikonou balík podat nejde, až po vyřízení (Vyřízena se u karty počítá jako zaplacená). */
const VYRIZENI_PO_NEJISTEM_BEZ_IKONY = 'Balík se nepodá: web e-shopu ho minule nepotvrdil a zásilka mohla v Zásilkovně vzniknout.'
  + ' Vystaví se faktura a zákazník ji dostane e-mailem bez sledovacího čísla zásilky.'
  + ` Zkontrolujte Zásilkovnu: ${RADA}. Ikonou balík podáte až po vyřízení (teď je ikona vypnutá).`;
/** Storno po nejistém výsledku nebo žádosti bez odpovědi: z rady jen zrušení vzniklé zásilky. */
const STORNO_PO_NEJISTEM = 'Zásilka mohla v Zásilkovně vzniknout (poslední podání balíku nemá jistý výsledek) a storno v One SEIL ji nezruší:'
  + ' zkontrolujte Zásilkovnu a vzniklou zásilku zrušte.';
const SKLAD_PO_NEJISTEM = 'Do skladu nepůjde, dokud balík nepodáte ikonou v záhlaví: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží.';

describe('volbyStavu', () => {
  test('karta zaplacená na e-shopu: stav z e-shopu vybraný a vypnutý, Vyřízena podá balík, storno s e-mailem', () => {
    const { seznam, v } = volby(objednavka({ status: 'Zaplaceno', paid_at: '2026-12-16T09:00:00Z' }), { balik: PODAT });
    assert.deepEqual(seznam.map((x) => [x.hodnota, x.popisek, x.vybrana, x.vypnuta]), [
      ['Zaplaceno', 'Zaplaceno', true, true],
      ['Přijata', 'Přijata', false, false],
      ['Vyřízena', 'Vyřízena', false, false],
      ['Stornována', 'Stornována', false, false],
    ]);
    assert.deepEqual([seznam[0].otazka, seznam[0].nadpis, seznam[0].ano], ['', '', ''], 'stav z e-shopu se neptá');

    assert.equal(v['Vyřízena'].nadpis, 'Vyřídit objednávku #261001?');
    assert.equal(v['Vyřízena'].ano, 'Vyřídit');
    assert.equal(v['Vyřízena'].nebezpecne, false);
    assert.equal(v['Vyřízena'].otazka, 'Nejdřív se přes web e-shopu podá balík do Zásilkovny, pak se vystaví faktura'
      + ' a zákazník ji dostane e-mailem se sledovacím číslem. Když se balík nepodá, e-mail odejde bez něj.');

    assert.equal(v['Přijata'].nadpis, 'Přepnout objednávku #261001 na Přijata?');
    assert.equal(v['Přijata'].ano, 'Přepnout');
    // Platbu ohlásil web (paid_at): balík ji bere i po přepnutí, expedice u e-shopu bez skladu není.
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.');

    assert.deepEqual([v['Stornována'].nadpis, v['Stornována'].ano, v['Stornována'].nebezpecne, v['Stornována'].volba, v['Stornována'].otazka],
      ['Stornovat objednávku #261001?', 'Stornovat', true, VOLBA_EMAILU_STORNA, '']);
    assert.equal(VOLBA_EMAILU_STORNA, 'send_email', 'routa čte send_email');
  });

  test('karta bez potvrzené platby: vyřízení balík podá a fakturu vystaví jako zaplacenou, i když ikona je šedá', () => {
    const { v } = volby(objednavka({ status: 'Přijata' }), { balik: KARTA_BEZ_PLATBY });
    assert.equal(v['Vyřízena'].otazka, 'Nejdřív se přes web e-shopu podá balík do Zásilkovny, pak se vystaví faktura'
      + ' a zákazník ji dostane e-mailem se sledovacím číslem. Když se balík nepodá, e-mail odejde bez něj.'
      + ' Platba kartou zatím není potvrzená, balík se přesto podá a faktura se vystaví jako zaplacená.');
    assert.equal(v['Přijata'].vybrana, true);
    assert.equal(v['Přijata'].otazka, '', 'dnešní stav se neptá');
    // S jinou překážkou (třeba bez výdejního místa) balík nevznikne ani při vyřízení.
    const bezMista = volby(objednavka({ status: 'Přijata' }), { balik: NELZE });
    assert.equal(bezMista.v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.'
      + ' Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená.');
  });

  test('karta s nezdařenou platbou nebo čekající na platbu: okno to řekne a balík se podá', () => {
    const { v } = volby(objednavka({ status: 'Platba se nezdařila' }), { balik: KARTA_BEZ_PLATBY });
    assert.match(v['Vyřízena'].otazka, /^Nejdřív se přes web e-shopu podá balík do Zásilkovny/);
    assert.match(v['Vyřízena'].otazka, / Platba kartou se nezdařila, balík se přesto podá a faktura se vystaví jako zaplacená\.$/);
    const ceka = volby(objednavka({ status: 'Čeká na platbu' }), { balik: KARTA_BEZ_PLATBY });
    assert.match(ceka.v['Vyřízena'].otazka, /^Nejdřív se přes web e-shopu podá balík do Zásilkovny/);
    assert.match(ceka.v['Vyřízena'].otazka, / Platba kartou zatím není potvrzená, balík se přesto podá a faktura se vystaví jako zaplacená\.$/);
    const bezMista = volby(objednavka({ status: 'Platba se nezdařila' }), { balik: NELZE });
    assert.equal(bezMista.v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.'
      + ' Platba kartou se nezdařila, faktura se přesto vystaví jako zaplacená.');
  });

  test('po nejistém výsledku: vyřízení balík nepodá a okno radí nejdřív zkontrolovat Zásilkovnu', () => {
    const { v } = volby(objednavka({ status: 'Zaplaceno', paid_at: '2026-12-16T09:00:00Z' }), { balik: NEJISTE });
    assert.equal(v['Vyřízena'].otazka, VYRIZENI_PO_NEJISTEM);
    assert.doesNotMatch(v['Vyřízena'].otazka, /Nejdřív se přes web e-shopu podá balík/);
    // Karta čekající na platbu: ikona šedá, vyřízení po nejistém výsledku balík nepodá taky
    // a ikonou ho jde podat až po vyřízení (víc v dalším testu).
    const karta = volby(objednavka({ status: 'Čeká na platbu' }), { balik: KARTA_NEJISTE });
    assert.equal(karta.v['Vyřízena'].otazka, `${VYRIZENI_PO_NEJISTEM_BEZ_IKONY} Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená.`);
    // Převod a dobírka stejně.
    const prevod = volby(objednavka({ payment_method: 'Bankovní převod' }), { proforma: { status: 'Zaplacena' }, balik: NEJISTE });
    assert.equal(prevod.v['Vyřízena'].otazka, VYRIZENI_PO_NEJISTEM);
    const dobirka = volby(objednavka({ payment_method: 'Dobírka' }), { balik: NEJISTE });
    assert.equal(dobirka.v['Vyřízena'].otazka, `${VYRIZENI_PO_NEJISTEM} Faktura bude nezaplacená, zákazník platí při převzetí.`);
    // Storno: zásilka mohla vzniknout a storno ji nezruší, balík se stornované nepodává.
    assert.equal(v['Stornována'].otazka, STORNO_PO_NEJISTEM);
    assert.doesNotMatch(v['Stornována'].otazka, /podejte/);
    // S číslem zásilky (podala ji ikona) už nejistý výsledek neplatí.
    const sCislem = volby(objednavka({ status: 'Zaplaceno', tracking_number: 'Z1234567890' }), {
      balik: { stav: 'stitek', zobrazeni: 'Z 123 456 7890', priVyrizeni: '', cekaDo: null, posledni: { kod: '', chyba: '' } },
    });
    assert.equal(sCislem.v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem se sledovacím číslem zásilky.');
    assert.equal(sCislem.v['Stornována'].otazka, 'Zásilku Z 123 456 7890 storno v One SEIL nezruší.');
  });

  test('po nejistém výsledku radí okno Vyřízena totéž co řádek Balík a hlášky (radaPoNejistem), bez staré rady', () => {
    assert.equal(radaPoNejistem(' v záhlaví'), RADA, 'rada se nezměnila jen v jednom místě');
    assert.ok(UPOZORNENI_NEJISTE.endsWith(`Zkontrolujte Zásilkovnu: ${RADA}.`), 'řádek Balík radí totéž');
    const ikonou = volby(objednavka({ status: 'Zaplaceno', paid_at: '2026-12-16T09:00:00Z' }), { balik: NEJISTE }).v['Vyřízena'].otazka;
    const sedou = volby(objednavka({ status: 'Přijata' }), { balik: KARTA_NEJISTE }).v['Vyřízena'].otazka;
    for (const otazka of [ikonou, sedou]) {
      assert.ok(otazka.includes(`Zkontrolujte Zásilkovnu: ${RADA}.`) || otazka.includes(`zkontrolujte Zásilkovnu: ${RADA}.`), otazka);
      // Rada před 7fead88 (odeslat ze Zásilkovny, vyřídit) ani slib e-mailu v radě.
      for (const stare of ['odešlete', 'vyřiďte', 'nový nezakládejte', 'e-mail s fakturou odejde', 'e-mail nepošle']) {
        assert.ok(!otazka.includes(stare), `bez „${stare}“: ${otazka}`);
      }
    }
    assert.match(ikonou, /Nejdřív zvolte Zpět a zkontrolujte Zásilkovnu: /);
    assert.match(sedou, /Ikonou balík podáte až po vyřízení \(teď je ikona vypnutá\)\./);
  });

  test('po nejistém výsledku u karty bez potvrzené platby: šedou ikonou nejde nic, okno radí podat balík až po vyřízení', () => {
    // Přijata, Čeká na platbu i Platba se nezdařila bez paid_at: ikona 'nelze' (nezaplaceno),
    // vyřízení překážku nemá a po něm se karta počítá jako zaplacená, takže ikona pak podá.
    for (const [stav, platba] of [['Přijata', 'Platba kartou zatím není potvrzená'], ['Čeká na platbu', 'Platba kartou zatím není potvrzená'],
      ['Platba se nezdařila', 'Platba kartou se nezdařila']]) {
      const { v } = volby(objednavka({ status: stav }), { balik: KARTA_NEJISTE });
      assert.equal(v['Vyřízena'].otazka, `${VYRIZENI_PO_NEJISTEM_BEZ_IKONY} ${platba}, faktura se přesto vystaví jako zaplacená.`, stav);
      assert.doesNotMatch(v['Vyřízena'].otazka, /zvolte Zpět/, `${stav}: šedou ikonou balík podat nejde`);
    }
    // Se skladem: věta o skladu (podat ikonou, pak expedice) za radou zůstává, po vyřízení ikona jde.
    const sklad = volby(objednavka({ status: 'Přijata' }), {
      balik: KARTA_NEJISTE, maSklad: true, skladPo: { Vyřízena: 'ceka' }, kadence: { pristi: 'st 16. 12. v 19:00' },
    });
    assert.equal(sklad.v['Vyřízena'].otazka,
      `${VYRIZENI_PO_NEJISTEM_BEZ_IKONY} Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená. ${SKLAD_PO_NEJISTEM}`);
    // Karta Zaplaceno bez paid_at: ikona jde, rada Zpět a podat ikonou platí dál.
    const zaplacena = volby(objednavka({ status: 'Zaplaceno' }), { balik: NEJISTE });
    assert.equal(zaplacena.v['Vyřízena'].otazka, VYRIZENI_PO_NEJISTEM);
  });

  test('stornovaná karta: návrat na Přijata varuje před nezapočtenou platbou, jen když byla zaplacená a e-shop má sklad', () => {
    // Zaplacená (paid_at) a omylem stornovaná: po návratu ji expedice do skladu nevezme jako zaplacenou, balík ano (paid_at).
    let { v } = volby(objednavka({ status: 'Stornována', paid_at: '2026-12-16T09:00:00Z' }), { balik: NELZE, maSklad: true });
    assert.equal(v['Přijata'].nadpis, 'Vrátit objednávku #261001 do stavu Přijata?');
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici do skladu nepočítá jako zaplacená, pro podání balíku ano.');
    // E-shop bez skladu: balík ji bere jako zaplacenou, expedice není.
    ({ v } = volby(objednavka({ status: 'Stornována', paid_at: '2026-12-16T09:00:00Z' }), { balik: NELZE }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.');
    // Nezaplacená: není co přestat počítat.
    ({ v } = volby(objednavka({ status: 'Stornována' }), { balik: NELZE, maSklad: true }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.');
    // S číslem zásilky se karta počítá jako zaplacená dál.
    ({ v } = volby(objednavka({ status: 'Stornována', paid_at: '2026-12-16T09:00:00Z', tracking_number: 'Z1234567890' }), { balik: NELZE, maSklad: true }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.');
  });

  test('karta Zaplaceno bez paid_at: po přepnutí na Přijata se nepočítá pro balík, se skladem ani pro expedici', () => {
    let { v } = volby(objednavka({ status: 'Zaplaceno' }), { balik: PODAT, maSklad: true });
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená.');
    ({ v } = volby(objednavka({ status: 'Zaplaceno' }), { balik: PODAT }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro podání balíku nepočítá jako zaplacená.');
    // S paid_at a skladem jen expedice.
    ({ v } = volby(objednavka({ status: 'Zaplaceno', paid_at: '2026-12-16T09:00:00Z' }), { balik: PODAT, maSklad: true }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici do skladu nepočítá jako zaplacená, pro podání balíku ano.');
  });

  test('převod bez zaplacené zálohovky: Vyřízena vypnutá s popiskem, bez otázky', () => {
    for (const proforma of [{ status: 'Nezaplacena' }, null]) {
      const order = objednavka({ payment_method: 'Bankovní převod' });
      const { v } = volby(order, { proforma, balik: NELZE });
      assert.deepEqual([v['Vyřízena'].popisek, v['Vyřízena'].vypnuta, v['Vyřízena'].otazka, v['Vyřízena'].nadpis],
        [VYRIZENA_CEKA_NA_PLATBU, true, '', ''], `zálohovka ${proforma?.status ?? 'žádná'}`);
      assert.equal(VYRIZENA_CEKA_NA_PLATBU, 'Vyřízena (čeká na platbu)');
      assert.equal(cekaNaPlatbu(order, { proforma }), true);
      assert.equal(v['Stornována'].vypnuta, false, 'storno jde i bez platby');
    }
  });

  test('převod se zaplacenou zálohovkou: Vyřízena jde, faktura e-mailem', () => {
    const order = objednavka({ payment_method: 'Bankovní převod' });
    const proforma = { status: 'Zaplacena' };
    assert.equal(cekaNaPlatbu(order, { proforma }), false);
    const { v } = volby(order, { proforma, balik: PODAT });
    assert.equal(v['Vyřízena'].vypnuta, false);
    assert.equal(v['Vyřízena'].popisek, 'Vyřízena');
    assert.match(v['Vyřízena'].otazka, /^Nejdřív se přes web e-shopu podá balík do Zásilkovny/);
  });

  test('dobírka: faktura bude nezaplacená', () => {
    const { v } = volby(objednavka({ payment_method: 'Dobírka' }), { balik: PODAT });
    assert.match(v['Vyřízena'].otazka, / Faktura bude nezaplacená, zákazník platí při převzetí\.$/);
    assert.doesNotMatch(v['Vyřízena'].otazka, /Platba kartou/);
  });

  test('s fakturou: vyřízení jen stav, storno ani návrat fakturu nezruší', () => {
    const invoice = { number: 'FV26-0042' };
    // Převod s fakturou (stará objednávka): faktura má přednost, vyřízení nic nevystaví.
    const nezaplaceny = objednavka({ payment_method: 'Bankovní převod' });
    assert.equal(cekaNaPlatbu(nezaplaceny, { invoice, proforma: { status: 'Nezaplacena' } }), false);
    let { v } = volby(nezaplaceny, { invoice, proforma: { status: 'Nezaplacena' }, balik: PODAT });
    assert.equal(v['Vyřízena'].vypnuta, false);
    assert.equal(v['Vyřízena'].otazka, 'Faktura FV26-0042 už existuje, nová nevznikne a zákazníkovi se nic nepošle.');
    assert.equal(v['Stornována'].otazka, 'Faktura FV26-0042 zůstane, storno ji nezruší.');

    ({ v } = volby(objednavka({ status: 'Vyřízena', tracking_number: 'Z1234567890' }), { invoice, balik: { stav: 'stitek', zobrazeni: 'Z 123 456 7890' } }));
    assert.equal(v['Přijata'].nadpis, 'Vrátit objednávku #261001 do stavu Přijata?');
    assert.equal(v['Přijata'].ano, 'Vrátit');
    assert.equal(v['Přijata'].otazka, 'Faktura FV26-0042 zůstane a zákazníkovi se nic nepošle.');
    assert.equal(v['Vyřízena'].vybrana, true);
  });

  test('s číslem zásilky: e-mail se sledovacím číslem, storno zásilku nezruší ani automat nevyřídí', () => {
    const order = objednavka({ status: 'Zaplaceno', tracking_number: 'Z1234567890' });
    const { v } = volby(order, { balik: { stav: 'stitek', zobrazeni: 'Z 123 456 7890' }, sledovani: { ceka: true } });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem se sledovacím číslem zásilky.');
    assert.equal(v['Stornována'].otazka, 'Zásilku Z 123 456 7890 storno v One SEIL nezruší. Po převzetí zásilky se už sama nevyřídí.');
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.', 'se zásilkou se karta počítá jako zaplacená dál');
    // Zakázka na míru se vyřídí sama, i když balík ještě nemá: o převzetí zásilky pak storno nemluví.
    const bezZasilky = volby(objednavka({ status: 'Zaplaceno' }), { balik: NELZE, sledovani: { ceka: true } });
    assert.doesNotMatch(bezZasilky.v['Stornována'].otazka, /převzetí/);
    // Číslo, které štítek neumí (volný text), storno zmíní tak, jak je uložené.
    const jine = volby(objednavka({ tracking_number: 'ručně 12' }), { balik: NELZE });
    assert.match(jine.v['Stornována'].otazka, /^Zásilku ručně 12 storno v One SEIL nezruší\.$/);
  });

  test('žádost o balík bez odpovědi: vyřízení ho do konce okna nepodá, e-mail odejde bez čísla, když nedorazí', () => {
    const { v } = volby(objednavka({ status: 'Zaplaceno' }), { balik: PROBIHA });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem. Předchozí žádost o balík ještě nemá odpověď'
      + ' a vyřízení ho do 9:46 znovu nepodá: když číslo zásilky mezitím nedorazí, e-mail odejde bez něj.');
    assert.equal(v['Stornována'].otazka, STORNO_PO_NEJISTEM);
    // Karta čekající na platbu: ikona šedá (nezaplaceno), vyřízení přesto čeká na odpověď.
    const karta = volby(objednavka({ status: 'Čeká na platbu' }), { balik: { ...PROBIHA, stav: 'nelze', prekazka: 'nezaplaceno' } });
    assert.match(karta.v['Vyřízena'].otazka, /^Vystaví se faktura a zákazník ji dostane e-mailem\. Předchozí žádost o balík ještě nemá odpověď a vyřízení ho do 9:46 znovu nepodá/);
    assert.match(karta.v['Vyřízena'].otazka, / Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená\.$/);
    // Bez času konce okna věta jen bez něj.
    const bezCasu = volby(objednavka({ status: 'Zaplaceno' }), { balik: { ...PROBIHA, cekaDo: null } });
    assert.match(bezCasu.v['Vyřízena'].otazka, / a vyřízení ho znovu nepodá: /);
  });

  test('z nabídky: faktura po zaplacení už je, automat po převzetí s ní jen vyřídí', () => {
    const invoice = { number: 'FD26-0007' };
    const order = objednavka({ payment_method: 'Bankovní převod', tracking_number: 'Z2222222222', sklad_stav: 'odeslano' });
    const { v } = volby(order, {
      invoice, proforma: { status: 'Zaplacena' }, balik: { stav: 'stitek', zobrazeni: 'Z 222 222 2222' }, sledovani: { ceka: true },
      nakupy: [{ cislo: 'VO26-0003', otevrena: true }, { cislo: 'VO26-0001', otevrena: false }],
    });
    assert.equal(v['Vyřízena'].otazka, 'Faktura FD26-0007 už existuje, nová nevznikne a zákazníkovi se nic nepošle.');
    assert.equal(v['Stornována'].otazka, 'Faktura FD26-0007 zůstane, storno ji nezruší. Zásilku Z 222 222 2222 storno v One SEIL nezruší.'
      + ' Po převzetí zásilky se už sama nevyřídí. Vydaná objednávka VO26-0003 u dodavatele zůstane.');
  });

  test('bez zboží (jen práce a doprava): faktura e-mailem, bez zmínky o balíku', () => {
    const { v } = volby(objednavka({ payment_method: 'Bankovní převod' }), { proforma: { status: 'Zaplacena' }, bezZbozi: true, balik: NELZE });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem.');
  });

  test('bez e-mailu: nic se nepošle a okno storna zaškrtávátko nemá', () => {
    const { v } = volby(objednavka({ email: '  ', status: 'Zaplaceno' }), { balik: PODAT });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura. Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
    assert.equal(v['Stornována'].otazka, 'Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
    assert.equal(v['Stornována'].volba, '');
  });

  test('storno s fakturou a dobropisem: okno má e-mail i dobropis, otázka dobropis vysvětlí', () => {
    const dobropis = { zbyva: 321, dobropisy: [] };
    const faktura = { number: 'FV26-0001' };
    const { v } = volby(objednavka(), { invoice: faktura, dobropis });
    assert.equal(v['Stornována'].volba, VOLBA_EMAILU_STORNA, 'skryté pole e-mailu beze změny');
    assert.equal(v['Stornována'].volbyOkna, `${VOLBA_EMAILU_STORNA} ${VOLBA_DOBROPISU}`);
    assert.equal(v['Stornována'].otazka, 'Faktura FV26-0001 zůstane, storno ji samo nezruší. Zaškrtnutý dobropis ji opraví'
      + ' a po uložení se otevře s postupem vrácení peněz, s odesláním e-mailu ho zákazník dostane hned.'
      + ' Jen část vrátíte dobropisem z detailu faktury.');
    assert.equal(v['Vyřízena'].volbyOkna, undefined, 'dobropis jen u storna');
    // Bez e-mailu jen dobropis a bez věty o e-mailu.
    const bez = volby(objednavka({ email: '' }), { invoice: faktura, dobropis }).v['Stornována'];
    assert.equal(bez.volba, '');
    assert.equal(bez.volbyOkna, VOLBA_DOBROPISU);
    assert.ok(bez.otazka.startsWith('Objednávka nemá e-mail, zákazníkovi se nic nepošle. Faktura FV26-0001 zůstane'));
    assert.ok(!bez.otazka.includes('s odesláním e-mailu'));
    // Bez dobropisu (nic nezbývá) i bez faktury jako dřív.
    assert.equal(volby(objednavka(), { invoice: faktura }).v['Stornována'].otazka, 'Faktura FV26-0001 zůstane, storno ji nezruší.');
    assert.equal(volby(objednavka(), { invoice: faktura }).v['Stornována'].volbyOkna, VOLBA_EMAILU_STORNA);
    assert.equal(volby(objednavka(), { dobropis }).v['Stornována'].volbyOkna, VOLBA_EMAILU_STORNA, 'bez faktury dobropis ne');
    assert.ok(!/\u2014/.test(JSON.stringify(v)), 'bez dlouhé pomlčky');
  });

  test('prázdný stav z e-shopu: první volba „Bez stavu“, vybraná a vypnutá', () => {
    const { seznam } = volby(objednavka({ status: '' }));
    assert.deepEqual([seznam[0].hodnota, seznam[0].popisek, seznam[0].vybrana, seznam[0].vypnuta], ['', 'Bez stavu', true, true]);
    assert.equal(seznam.filter((x) => x.vybrana).length, 1, 'vybraná je jen jedna volba');
  });

  test('vydané objednávky u dodavatele: storno vyjmenuje jen otevřené', () => {
    const { v } = volby(objednavka(), { nakupy: [{ cislo: 'VO26-0001', otevrena: true }, { cislo: 'VO26-0002', otevrena: true }, { cislo: 'VO26-0009', otevrena: false }] });
    assert.equal(v['Stornována'].otazka, 'Vydané objednávky VO26-0001, VO26-0002 u dodavatele zůstanou.');
  });

  test('zakázka, kterou plete pletařka: storno připomene poptávku, ostatní volby ne; bez ní beze změny', () => {
    const balik = { ...NELZE, priVyrizeni: 'nelze', prekazkaVyrizeni: 'ceka-na-kus' };
    const nakupy = [{ cislo: 'VO26-0001', otevrena: true }];
    const { v } = volby(objednavka({ status: 'Zaplaceno' }), { balik, nakupy, poptavka: { cislo: 'P26-0012' } });
    assert.equal(v['Stornována'].otazka, 'Vydaná objednávka VO26-0001 u dodavatele zůstane. Zrušte i poptávku P26-0012, jinak pletařka plete dál.');
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.');
    // Kdo poptávku nevidí, dostane větu bez čísla.
    assert.equal(volby(objednavka(), { poptavka: { cislo: '' } }).v['Stornována'].otazka, vetaZrusteIPoptavku());
    assert.equal(vetaZrusteIPoptavku(), 'Zrušte i poptávku, jinak pletařka plete dál.');
    // Hotový kus pletařka dál neplete, poptávku je ale potřeba zrušit i tak.
    assert.equal(volby(objednavka(), { poptavka: { cislo: 'P26-0012', upleteno: true } }).v['Stornována'].otazka, 'Zrušte i poptávku P26-0012.');
    assert.equal(vetaZrusteIPoptavku('', { upleteno: true }), 'Zrušte i poptávku.');
    for (const poptavka of [null, undefined]) assert.ok(!volby(objednavka(), { nakupy, poptavka }).v['Stornována'].otazka.includes('poptávku'));
  });

  test('e-shop bez skladu (Dílna): o skladu ani slovo, i když stav skladu po přepnutí je', () => {
    const skladPo = { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' };
    const { seznam } = volby(objednavka({ status: 'Zaplaceno', sklad_stav: 'ceka', warehouse_sent_at: '2026-12-15T09:00:00Z' }),
      { maSklad: false, skladPo, kadence: { pristi: 'st 16. 12. v 19:00' }, balik: PODAT });
    for (const x of seznam) assert.doesNotMatch(x.otazka, /sklad/i, x.hodnota);
  });

  test('e-shop se skladem: dopad na expedici podle stavu skladu po přepnutí', () => {
    const kadence = { pristi: 'st 16. 12. v 19:00' };
    // Zaplacená karta čeká na expedici: vyřízení ji nevyřadí, storno a návrat ano.
    let { v } = volby(objednavka({ status: 'Zaplaceno', sklad_stav: 'ceka' }),
      { maSklad: true, skladPo: { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' }, kadence, balik: PODAT });
    assert.match(v['Vyřízena'].otazka, / Vyřízení ji z expedice do skladu nevyřadí\.$/);
    assert.match(v['Stornována'].otazka, /^Do skladu už nepůjde\.$/);
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená. Do skladu pak nepůjde.');

    // Nezaplacená karta: až Vyřízena ji pustí do expedice (příští běh, bez automatu ručně, zadrženou jen zkusí).
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }),
      { maSklad: true, skladPo: { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' }, kadence, balik: KARTA_BEZ_PLATBY }));
    assert.match(v['Vyřízena'].otazka, / Do skladu pak půjde v příští expedici \(st 16\. 12\. v 19:00\)\.$/);
    assert.equal(v['Stornována'].otazka, '', 'do skladu nešla a nepůjde');
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }),
      { maSklad: true, skladPo: { Vyřízena: 'ceka' }, kadence: { pristi: null }, balik: KARTA_BEZ_PLATBY }));
    assert.match(v['Vyřízena'].otazka, / Do skladu ji pak půjde poslat ručně, automat neposílá\.$/);
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }),
      { maSklad: true, skladPo: { Vyřízena: 'blokovano' }, kadence, balik: KARTA_BEZ_PLATBY }));
    assert.match(v['Vyřízena'].otazka, / Příští expedice \(st 16\. 12\. v 19:00\) ji zkusí poslat znovu, minule ji zadržela\.$/);

    // Po nejistém výsledku nic neslibuje: expedice balík nepodá a objednávku zadrží.
    ({ v } = volby(objednavka({ status: 'Zaplaceno', sklad_stav: 'ceka' }),
      { maSklad: true, skladPo: { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' }, kadence, balik: NEJISTE }));
    assert.equal(v['Vyřízena'].otazka, `${VYRIZENI_PO_NEJISTEM} ${SKLAD_PO_NEJISTEM}`);
    assert.match(v['Přijata'].otazka, / Do skladu pak nepůjde\.$/);
    for (const [ted, po, popis] of [['blokovano', 'blokovano', 'zadržená'], ['neplati', 'ceka', 'příští expedice'], ['neplati', 'blokovano', 'zkusí znovu']]) {
      ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: ted }), { maSklad: true, skladPo: { Vyřízena: po }, kadence, balik: KARTA_NEJISTE }));
      assert.ok(v['Vyřízena'].otazka.endsWith(` ${SKLAD_PO_NEJISTEM}`), `${popis}: ${v['Vyřízena'].otazka}`);
      assert.doesNotMatch(v['Vyřízena'].otazka, /příští expedici|zkusí poslat znovu|nevyřadí|zvolte Zpět/, popis);
    }
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }), { maSklad: true, skladPo: { Vyřízena: 'ceka' }, kadence: { pristi: null }, balik: NEJISTE }));
    assert.ok(v['Vyřízena'].otazka.endsWith(` ${SKLAD_PO_NEJISTEM}`), 'bez automatu ani ručně');

    // Sklad ji už dostal: storno mu obsluha řekne sama, jinak o skladu nic.
    ({ v } = volby(objednavka({ status: 'Zaplaceno', sklad_stav: 'odeslano', warehouse_sent_at: '2026-12-15T09:00:00Z', tracking_number: 'Z1234567890' }),
      { maSklad: true, skladPo: { Přijata: 'odeslano', Vyřízena: 'odeslano', Stornována: 'odeslano' }, kadence, balik: { stav: 'stitek', zobrazeni: 'Z 123 456 7890' } }));
    assert.match(v['Stornována'].otazka, / Sklad ji dostal 15\. 12\. 2026, storno mu dejte vědět sami\.$/);
    assert.doesNotMatch(v['Vyřízena'].otazka, /sklad/i);

    // Bez spočítaného stavu po přepnutí (chyba dotazu) se o expedici mlčí.
    ({ v } = volby(objednavka({ status: 'Zaplaceno', sklad_stav: 'ceka' }), { maSklad: true, skladPo: {}, kadence, balik: PODAT }));
    assert.doesNotMatch(v['Vyřízena'].otazka + v['Stornována'].otazka + v['Přijata'].otazka, /sklad/i);
  });

  test('každá volba k přepnutí má nadpis s otazníkem a popisek tlačítka, texty bez dlouhé pomlčky', () => {
    const pripady = [
      [objednavka({ status: 'Zaplaceno' }), { balik: PODAT }],
      [objednavka({ status: 'Vyřízena' }), { invoice: { number: 'F1' } }],
      [objednavka({ status: 'Stornována', payment_method: 'Dobírka' }), { balik: NELZE }],
      [objednavka({ status: 'Zaplaceno', sklad_stav: 'ceka' }), { balik: NEJISTE, maSklad: true, skladPo: { Vyřízena: 'ceka', Přijata: 'neplati' }, kadence: { pristi: 'st 16. 12. v 19:00' } }],
      [objednavka({ status: 'Čeká na platbu' }), { balik: PROBIHA }],
      [objednavka({ status: 'Čeká na platbu', payment_method: 'Bankovní převod' }), { proforma: { status: 'Zaplacena' }, maSklad: true, skladPo: { Vyřízena: 'ceka' }, kadence: { pristi: 'st 16. 12. v 19:00' } }],
    ];
    for (const [order, moznosti] of pripady) {
      const seznam = volbyStavu(order, { stavy: STAVY, ...moznosti });
      assert.equal(seznam.filter((x) => x.vybrana).length, 1, `${order.status}: vybraná je právě jedna volba`);
      for (const x of seznam.filter((y) => !y.vybrana && !y.vypnuta)) {
        assert.match(x.nadpis, /^[^?]+\?$/, `${order.status} → ${x.hodnota}`);
        assert.ok(x.ano, `${order.status} → ${x.hodnota}: popisek tlačítka`);
      }
      assert.doesNotMatch(JSON.stringify(seznam), /\u2014/);
    }
    // Výchozí stavy jsou tytéž jako v routě (ORDER_STATUSES).
    assert.deepEqual(volbyStavu(objednavka()).map((x) => x.hodnota), STAVY);
  });
});
