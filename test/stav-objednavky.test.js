// Výběr stavu v záhlaví detailu přijaté objednávky (src/stav-objednavky.js):
// volby a otázky potvrzovacího okna podle toho, co přepnutí opravdu udělá
// (vyridObjednavku v src/vyrizeni-objednavky.js, POST /stav v src/routes/toneracek.js,
// expedice do skladu jen u e-shopu s adresou skladu). Čisté funkce, bez databáze.
//
//   node --test test/stav-objednavky.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { VOLBA_EMAILU_STORNA, VYRIZENA_CEKA_NA_PLATBU, cekaNaPlatbu, volbyStavu } from '../src/stav-objednavky.js';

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

const PODAT = { stav: 'podat', zobrazeni: '' };
const NELZE = { stav: 'nelze', zobrazeni: '' };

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
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená.');

    assert.deepEqual([v['Stornována'].nadpis, v['Stornována'].ano, v['Stornována'].nebezpecne, v['Stornována'].volba, v['Stornována'].otazka],
      ['Stornovat objednávku #261001?', 'Stornovat', true, VOLBA_EMAILU_STORNA, '']);
    assert.equal(VOLBA_EMAILU_STORNA, 'send_email', 'routa čte send_email');
  });

  test('karta bez potvrzené platby: faktura se přesto vystaví jako zaplacená', () => {
    const { v } = volby(objednavka({ status: 'Přijata' }), { balik: NELZE });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.'
      + ' Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená.');
    assert.equal(v['Přijata'].vybrana, true);
    assert.equal(v['Přijata'].otazka, '', 'dnešní stav se neptá');
  });

  test('karta s nezdařenou platbou: okno to řekne, ne „zatím“', () => {
    const { v } = volby(objednavka({ status: 'Platba se nezdařila' }), { balik: NELZE });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.'
      + ' Platba kartou se nezdařila, faktura se přesto vystaví jako zaplacená.');
    const ceka = volby(objednavka({ status: 'Čeká na platbu' }), { balik: NELZE });
    assert.match(ceka.v['Vyřízena'].otazka, / Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená\.$/);
  });

  test('stornovaná karta: návrat na Přijata varuje před nezapočtenou platbou, jen když byla zaplacená', () => {
    // Zaplacená (paid_at) a omylem stornovaná: po návratu ji expedice ani balík nevezmou jako zaplacenou.
    let { v } = volby(objednavka({ status: 'Stornována', paid_at: '2026-12-16T09:00:00Z' }), { balik: NELZE });
    assert.equal(v['Přijata'].nadpis, 'Vrátit objednávku #261001 do stavu Přijata?');
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle. Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená.');
    // Nezaplacená: není co přestat počítat.
    ({ v } = volby(objednavka({ status: 'Stornována' }), { balik: NELZE }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.');
    // S číslem zásilky se karta počítá jako zaplacená dál.
    ({ v } = volby(objednavka({ status: 'Stornována', paid_at: '2026-12-16T09:00:00Z', tracking_number: 'Z1234567890' }), { balik: NELZE }));
    assert.equal(v['Přijata'].otazka, 'Zákazníkovi se nic nepošle.');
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
    // Číslo, které štítek neumí (volný text), storno zmíní tak, jak je uložené.
    const jine = volby(objednavka({ tracking_number: 'ručně 12' }), { balik: NELZE });
    assert.match(jine.v['Stornována'].otazka, /^Zásilku ručně 12 storno v One SEIL nezruší\.$/);
  });

  test('podání balíku bez odpovědi: e-mail odejde bez čísla, když nedorazí', () => {
    const { v } = volby(objednavka({ status: 'Zaplaceno' }), { balik: { stav: 'probiha', zobrazeni: '' } });
    assert.equal(v['Vyřízena'].otazka, 'Vystaví se faktura a zákazník ji dostane e-mailem. Předchozí podání balíku ještě nemá odpověď:'
      + ' když číslo zásilky do té doby nedorazí, e-mail odejde bez něj.');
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

  test('prázdný stav z e-shopu: první volba „Bez stavu“, vybraná a vypnutá', () => {
    const { seznam } = volby(objednavka({ status: '' }));
    assert.deepEqual([seznam[0].hodnota, seznam[0].popisek, seznam[0].vybrana, seznam[0].vypnuta], ['', 'Bez stavu', true, true]);
    assert.equal(seznam.filter((x) => x.vybrana).length, 1, 'vybraná je jen jedna volba');
  });

  test('vydané objednávky u dodavatele: storno vyjmenuje jen otevřené', () => {
    const { v } = volby(objednavka(), { nakupy: [{ cislo: 'VO26-0001', otevrena: true }, { cislo: 'VO26-0002', otevrena: true }, { cislo: 'VO26-0009', otevrena: false }] });
    assert.equal(v['Stornována'].otazka, 'Vydané objednávky VO26-0001, VO26-0002 u dodavatele zůstanou.');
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
    assert.match(v['Přijata'].otazka, / Do skladu pak nepůjde\.$/);

    // Nezaplacená karta: až Vyřízena ji pustí do expedice (příští běh, bez automatu ručně, zadrženou jen zkusí).
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }),
      { maSklad: true, skladPo: { Přijata: 'neplati', Vyřízena: 'ceka', Stornována: 'neplati' }, kadence, balik: NELZE }));
    assert.match(v['Vyřízena'].otazka, / Do skladu pak půjde v příští expedici \(st 16\. 12\. v 19:00\)\.$/);
    assert.equal(v['Stornována'].otazka, '', 'do skladu nešla a nepůjde');
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }),
      { maSklad: true, skladPo: { Vyřízena: 'ceka' }, kadence: { pristi: null }, balik: NELZE }));
    assert.match(v['Vyřízena'].otazka, / Do skladu ji pak půjde poslat ručně, automat neposílá\.$/);
    ({ v } = volby(objednavka({ status: 'Přijata', sklad_stav: 'neplati' }),
      { maSklad: true, skladPo: { Vyřízena: 'blokovano' }, kadence, balik: NELZE }));
    assert.match(v['Vyřízena'].otazka, / Příští expedice \(st 16\. 12\. v 19:00\) ji zkusí poslat znovu, minule ji zadržela\.$/);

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
