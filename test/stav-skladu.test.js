// Stav skladu řečí obsluhy (src/stav-skladu.js) bez databáze a serveru:
// ikony, barvy, tooltipy seznamu, čipy, volby filtru, značky dlaždic a řádek
// Sklad na detailu včetně výzvy k Dorazilo (rozhodnutí majitele 16. 12. 2026).
//
//   node --test test/stav-skladu.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as S from '../src/stav-skladu.js';

const VSECHNY = ['k_objednani', 'objednano', 'naskladneno', 'ceka', 'blokovano', 'odeslano', 'vyrizeno', 'neplati'];
const ODESLANO = new Date('2026-12-14T05:02:00Z');

const objednavka = (prepis = {}) => ({
  id: 'o1', sklad_stav: 'neplati', status: 'Přijata', bez_zbozi: false, tracking_number: '',
  warehouse_sent_at: null, warehouse_dispatch_id: null, warehouse_hold_reason: '',
  created_at: new Date('2026-12-10T09:00:00Z'), ...prepis,
});
const vo = (prepis = {}) => ({
  cislo: 'VO26-0001', stav: 'rozpracovana', stavText: 'Rozpracovaná', otevrena: true, dorazilo: false,
  fakturaId: null, fakturaCislo: null, cekaNaDorazilo: false, url: '/ucetnictvi/vydane-objednavky/zbozi/x', ...prepis,
});

test('stavy, pořadí čipů a jen dva stavy, ze kterých jde do skladu', () => {
  assert.deepEqual([...S.STAVY_SKLADU], VSECHNY);
  assert.deepEqual([...S.STAVY_S_CIPEM], ['k_objednani', 'objednano', 'naskladneno', 'ceka', 'blokovano']);
  assert.deepEqual([...S.STAVY_K_ODESLANI], ['ceka', 'blokovano']);
  for (const stav of VSECHNY) assert.equal(S.lzeOdeslatDoSkladu(stav), ['ceka', 'blokovano'].includes(stav), stav);
  assert.equal(S.lzeOdeslatDoSkladu(undefined), false);
});

test('každý stav kromě Nezaplaceno má ikonu a barvu, Objednáno je modré', () => {
  const barvy = {
    k_objednani: 'var(--ton-varovani-text)', objednano: 'var(--ton-info-text)', naskladneno: 'var(--ton-ok-text)',
    ceka: 'var(--ton-varovani-text)', blokovano: 'var(--ton-chyba-text)', odeslano: 'var(--ton-ok-text)',
    vyrizeno: 'var(--ton-neutral-text)', neplati: 'var(--text-muted)',
  };
  for (const stav of VSECHNY) {
    assert.equal(S.barvaSkladu(stav), barvy[stav], stav);
    const svg = S.svgSkladu(stav);
    if (stav === 'neplati') {
      assert.equal(svg, '');
      assert.equal(S.tonSkladu(stav), null);
      continue;
    }
    // flex-shrink:0: ve flexu vedle dlouhého textu (řádek Sklad na telefonu) se ikona nezmenší.
    assert.match(svg, /^<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex-shrink:0">[\s\S]+<\/svg>$/, stav);
  }
  assert.equal(new Set(VSECHNY.filter((x) => x !== 'neplati').map((x) => S.svgSkladu(x))).size, 7, 'každý stav má jinou ikonu');
  assert.equal(S.barvaSkladu('nesmysl'), 'var(--text-muted)');
  assert.equal(S.svgSkladu('constructor'), '', 'jen vlastní klíče, ne z prototypu');
  assert.match(S.svgSkladu('odeslano', 20), /^<svg width="20" height="20"/);
  // Dnešní ikony seznamu zůstaly.
  assert.ok(S.svgSkladu('ceka').includes('<polyline points="12 6 12 12 16 14"/>'));
  assert.ok(S.svgSkladu('odeslano').includes('<polyline points="16 10 11 15 8 12"/>'));
  assert.ok(S.svgSkladu('blokovano').includes('<line x1="12" y1="17" x2="12.01" y2="17"/>'));
});

test('tooltipy seznamu: nové stavy podle zadání, staré beze změny', () => {
  const eshop = { kadence: { pristi: 'st 16. 12. 19:00' }, warehouse_dispatch_since: '2026-12-01' };
  const duvody = { 'balik-nepodan': 'Balík se nepodařilo podat' };
  const popis = (prepis, volby = { eshop, duvody }) => S.popisSkladuSeznam(objednavka(prepis), volby);
  assert.equal(popis({ sklad_stav: 'k_objednani' }), 'Zaplaceno – zboží je potřeba objednat u dodavatele');
  // Dobírka jde k objednání nezaplacená, zákazník platí až při převzetí.
  assert.equal(popis({ sklad_stav: 'k_objednani', payment_method: 'Dobírka' }), 'Dobírka – zboží je potřeba objednat u dodavatele');
  assert.equal(popis({ sklad_stav: 'k_objednani', payment_method: 'Bankovní převod' }), 'Zaplaceno – zboží je potřeba objednat u dodavatele');
  assert.equal(popis({ sklad_stav: 'objednano' }), 'Objednáno do skladu – čeká na zboží od dodavatele');
  assert.equal(popis({ sklad_stav: 'naskladneno' }), 'Zboží od dodavatele dorazilo – připraveno k odeslání zákazníkovi');
  // Značka „skladem“ (skladem_at ze SQL): kdy to Objednat u dodavatele zjistilo, pražským časem.
  assert.equal(popis({ sklad_stav: 'naskladneno', skladem_at: new Date('2026-12-17T05:49:00Z') }),
    'Zboží je skladem (zjištěno při Objednat u dodavatele 17. 12. v 6:49) – připraveno k odeslání zákazníkovi');
  assert.equal(popis({ sklad_stav: 'vyrizeno' }), 'Vyřízeno');
  assert.equal(popis({ sklad_stav: 'ceka' }), 'Zaplaceno – půjde do skladu v příští expedici (st 16. 12. 19:00), zásilka se podá při expedici');
  assert.equal(popis({ sklad_stav: 'ceka', tracking_number: 'Z123' }, { eshop: { ...eshop, kadence: { pristi: null } } }),
    'Zaplaceno – automat neposílá, do skladu jde jen ručně');
  assert.equal(popis({ sklad_stav: 'blokovano', warehouse_hold_reason: 'balik-nepodan' }), 'Nešlo do skladu: Balík se nepodařilo podat');
  assert.equal(popis({ sklad_stav: 'odeslano', warehouse_sent_at: ODESLANO, warehouse_dispatch_id: 5 }),
    `Odesláno do skladu ${ODESLANO.toLocaleString('cs-CZ')} (automatická expedice)`);
  assert.equal(popis({ sklad_stav: 'odeslano', warehouse_sent_at: ODESLANO, warehouse_dispatch_id: 5, sklad_beh: 'rucni' }),
    `Odesláno do skladu ${ODESLANO.toLocaleString('cs-CZ')} (ručně)`);
  assert.equal(popis({ status: 'Stornována' }), 'Stornováno – do skladu nejde');
  assert.equal(popis({ bez_zbozi: true }), 'Bez zboží (jen práce nebo doprava) – do skladu nejde, Vyřízenou ji označte ručně');
  // Před spuštěním expedice jen zaplacená (pred_spustenim ze SQL, predSpustenimSql v src/expedice.js);
  // stará nezaplacená píše Nezaplaceno, ať je přijata kdykoli.
  assert.equal(popis({ pred_spustenim: true }), 'Přijata před spuštěním expedice – sklad ji dostal ručně');
  assert.equal(popis({ created_at: new Date('2026-11-20T09:00:00Z'), pred_spustenim: false }), 'Nezaplaceno – do skladu nejde');
  assert.equal(popis({ status: 'Stornována', pred_spustenim: true }), 'Stornováno – do skladu nejde', 'storno má přednost');
  assert.equal(popis({}), 'Nezaplaceno – do skladu nejde');
  assert.equal(S.popisSkladuSeznam(objednavka({})), 'Nezaplaceno – do skladu nejde', 'bez e-shopu');
});

test('buňka seznamu: ikona s escapovaným tooltipem, bez ikony pomlčka', () => {
  const bunka = S.ikonaSkladuSeznam(objednavka({ sklad_stav: 'blokovano', warehouse_hold_reason: 'x' }), { duvody: { x: 'Zásilka "Z1" <neplatná> & spol.' } });
  assert.equal(bunka, '<span title="Nešlo do skladu: Zásilka &quot;Z1&quot; &lt;neplatná&gt; &amp; spol." aria-label="Nešlo do skladu: Zásilka &quot;Z1&quot; &lt;neplatná&gt; &amp; spol." '
    + `style="display:inline-flex;color:var(--ton-chyba-text);">${S.svgSkladu('blokovano')}</span>`);
  assert.equal(S.ikonaSkladuSeznam(objednavka({})), '<span title="Nezaplaceno – do skladu nejde" style="color:var(--text-muted);">–</span>');
  assert.match(S.ikonaSkladuSeznam(objednavka({ sklad_stav: 'objednano' })), /color:var\(--ton-info-text\);/);
});

test('čipy, volby filtru a značky dlaždic: jen nenulové, v pořadí stavů', () => {
  assert.deepEqual(S.cipySkladu({ ceka: 2, objednano: 1, odeslano: 9, neplati: 3, vyrizeno: 4, k_objednani: 0, naskladneno: 5 }), [
    { stav: 'objednano', n: 1, text: 'objednáno do skladu', ton: 'info' },
    { stav: 'naskladneno', n: 5, text: 'připraveno k odeslání', ton: 'ok' },
    { stav: 'ceka', n: 2, text: 'čeká na sklad', ton: 'varovani' },
  ]);
  assert.deepEqual(S.cipySkladu(), []);
  assert.deepEqual(S.cipySkladu({ k_objednani: 3, blokovano: 1 }).map((c) => [c.stav, c.text, c.ton]),
    [['k_objednani', 'k objednání', 'varovani'], ['blokovano', 'nešlo do skladu', 'chyba']]);
  assert.deepEqual(S.VOLBY_FILTRU_SKLADU.map((v) => [...v]), [
    ['', 'Sklad: vše'], ['k_objednani', 'K objednání u dodavatele'], ['objednano', 'Objednáno do skladu'],
    ['naskladneno', 'Připraveno k odeslání'], ['ceka', 'Čeká na sklad'], ['blokovano', 'Nešlo do skladu'],
    ['odeslano', 'Odesláno do skladu'],
  ]);
  assert.deepEqual(S.popisDlazdiceSkladu({ celkem: 10, dnes: 1, k_objednani: 2, objednano: 1, naskladneno: 1500, ceka: 0, blokovano: 1 }), [
    { text: '2 k objednání', ton: 'varovani' },
    { text: '1 objednáno do skladu', ton: 'info' },
    { text: `${(1500).toLocaleString('cs-CZ')} připraveno k odeslání`, ton: 'ok' },
    { text: '1 nešlo do skladu', ton: 'chyba' },
  ]);
  assert.deepEqual(S.popisDlazdiceSkladu({ celkem: 3, dnes: 0, ceka: 0, blokovano: 0 }), [], 'starý souhrn bez nových klíčů');
});

test('detail: K objednání, Objednáno se seznamem VO, Připraveno, Vyřízeno', () => {
  const detail = (prepis, volby) => S.popisSkladuDetail(objednavka(prepis), volby);
  const k = detail({ sklad_stav: 'k_objednani' });
  assert.equal(k.text, 'Zaplaceno – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.');
  assert.equal(detail({ sklad_stav: 'k_objednani', payment_method: 'Dobírka' }).text,
    'Dobírka – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.',
    'dobírka není zaplacená');
  assert.deepEqual([k.stav, k.ton, k.barva, k.odeslat, k.vyzva, k.upozorneni], ['k_objednani', 'varovani', 'var(--ton-varovani-text)', false, null, null]);
  assert.equal(k.svg, S.svgSkladu('k_objednani'));
  // Odznak Objednávka kompletní (src/skladem-objednavky.js): stav zůstává, text neradí objednávat.
  const kk = detail({ sklad_stav: 'k_objednani' }, { kompletni: true });
  assert.equal(kk.text, 'Zaplaceno – zboží je celé skladem, objednávat nic není potřeba. Jako Připraveno k odeslání ji označí akce Objednat u dodavatele v seznamu objednávek.');
  assert.deepEqual([kk.stav, kk.ton], ['k_objednani', 'varovani']);
  assert.equal(detail({ sklad_stav: 'objednano' }, { kompletni: true }).text, 'Objednáno do skladu – čeká na zboží od dodavatele', 'jiné stavy beze změny');

  const o = detail({ sklad_stav: 'objednano' }, {
    nakupy: [vo(), vo({ cislo: 'VO26-0002', stav: 'dodana', stavText: 'Dodaná', otevrena: false }), vo({ cislo: 'VO26-0003', stav: 'objednana', stavText: 'Objednaná' })],
  });
  assert.equal(o.text, 'Objednáno do skladu – čeká na zboží od dodavatele (VO26-0001, rozpracovaná; VO26-0003, objednaná)');
  assert.deepEqual([o.ton, o.odeslat, o.vyzva], ['info', false, null]);
  assert.equal(detail({ sklad_stav: 'objednano' }).text, 'Objednáno do skladu – čeká na zboží od dodavatele', 'bez načtených VO jen věta');

  const p = detail({ sklad_stav: 'naskladneno' }, {
    nakupy: [vo({ stav: 'dodana', stavText: 'Dodaná', otevrena: false }), vo({ cislo: 'VO26-0004', stav: 'zrusena', stavText: 'Zrušená', otevrena: false })],
  });
  assert.equal(p.text, 'Zboží od dodavatele dorazilo (VO26-0001) – připraveno k odeslání zákazníkovi.');
  assert.deepEqual([p.ton, p.odeslat, p.upozorneni], ['ok', false, null]);
  // Značka „skladem“ (Objednat u dodavatele nic objednat nedalo): kdy se to zjistilo, ne „dorazilo“.
  const sk = detail({ sklad_stav: 'naskladneno', skladem_at: '2026-12-16T22:05:00Z' }, { nakupy: [vo({ stav: 'zrusena', stavText: 'Zrušená', otevrena: false })] });
  assert.equal(sk.text, 'Zboží je skladem (zjištěno při Objednat u dodavatele 16. 12. v 23:05) – připraveno k odeslání zákazníkovi.');
  assert.deepEqual([sk.stav, sk.ton, sk.odeslat], ['naskladneno', 'ok', false]);

  const v = detail({ sklad_stav: 'vyrizeno', status: 'Vyřízena' });
  assert.deepEqual([v.text, v.ton, v.odeslat], ['Vyřízeno.', 'neutral', false]);
});

test('zakázka na míru (na_miru): připravené zboží nejde zákazníkovi, ale pletařce', () => {
  const nakupy = [vo({ stav: 'dodana', stavText: 'Dodaná', otevrena: false })];
  const texty = (prepis) => [
    S.popisSkladuSeznam(objednavka({ sklad_stav: 'naskladneno', ...prepis })),
    S.popisSkladuSeznam(objednavka({ sklad_stav: 'naskladneno', skladem_at: '2026-12-17T05:49:00Z', ...prepis })),
    S.popisSkladuDetail(objednavka({ sklad_stav: 'naskladneno', ...prepis }), { nakupy }).text,
    S.popisSkladuDetail(objednavka({ sklad_stav: 'naskladneno', skladem_at: '2026-12-17T05:49:00Z', ...prepis }), { nakupy }).text,
  ];
  assert.deepEqual(texty({ na_miru: true }), [
    'Zboží od dodavatele dorazilo – příze jde pletařce',
    'Zboží je skladem (zjištěno při Objednat u dodavatele 17. 12. v 6:49) – příze jde pletařce',
    'Zboží od dodavatele dorazilo (VO26-0001) – příze jde pletařce.',
    'Zboží je skladem (zjištěno při Objednat u dodavatele 17. 12. v 6:49) – příze jde pletařce.',
  ]);
  for (const jinak of [{}, { na_miru: false }, { na_miru: null }]) {
    for (const t of texty(jinak)) assert.match(t, / – připraveno k odeslání zákazníkovi\.?$/);
  }
  // Ostatní stavy jsou stejné, ať je objednávka na míru, nebo ne.
  for (const stav of VSECHNY.filter((x) => x !== 'naskladneno')) {
    const popis = (na_miru) => { const o = objednavka({ sklad_stav: stav, warehouse_sent_at: ODESLANO, na_miru }); return [S.popisSkladuSeznam(o), S.popisSkladuDetail(o)]; };
    assert.deepEqual(popis(true), popis(false), stav);
  }
});

test('detail: výzva k Dorazilo jen u Objednáno s přiřazenou fakturou bez příjemky, odkaz jen s právem Sklad', () => {
  const ceka = vo({ cislo: 'VO26-0007', stav: 'objednana', stavText: 'Objednaná', fakturaId: 'F/1 a', fakturaCislo: 'PF26-0012', cekaNaDorazilo: true });
  const s = S.popisSkladuDetail(objednavka({ sklad_stav: 'objednano' }), { nakupy: [vo(), ceka], smiSklad: true });
  assert.deepEqual(s.vyzva, {
    text: 'Faktura dodavatele PF26-0012 je přiřazená. Zkontrolujte, jestli dorazily všechny položky, a potvrďte dodávku.',
    fakturaId: 'F/1 a', fakturaCislo: 'PF26-0012', odkaz: '/obchod/sklad/dodavka?faktura=F%2F1%20a', popisek: '📦 Dorazilo',
  });
  const bezPrava = S.popisSkladuDetail(objednavka({ sklad_stav: 'objednano' }), { nakupy: [ceka] });
  assert.equal(bezPrava.vyzva.text, s.vyzva.text, 'výzvu vidí každý');
  assert.equal(bezPrava.vyzva.odkaz, null, 'odkaz jen s právem obchod.sklad');

  const nic = (nakupy, stav = 'objednano') => S.popisSkladuDetail(objednavka({ sklad_stav: stav }), { nakupy, smiSklad: true }).vyzva;
  assert.equal(nic([{ ...ceka, cekaNaDorazilo: false, dorazilo: true }]), null, 'dodávku už někdo potvrdil');
  assert.equal(nic([{ ...ceka, fakturaId: null, fakturaCislo: null, cekaNaDorazilo: false }]), null, 'bez faktury');
  assert.equal(nic([{ ...ceka, otevrena: false, stav: 'dodana' }]), null, 'uzavřená VO');
  for (const stav of ['ceka', 'odeslano', 'naskladneno', 'k_objednani']) assert.equal(nic([ceka], stav), null, `ve stavu ${stav} výzva není`);
});

test('detail: chybějící kusy jen u Připraveno k odeslání', () => {
  const chybejici = [{ kod: 'MT0101', kusu: 2 }, { kod: 'MT0202', kusu: 1 }, { kod: 'NULA', kusu: 0 }];
  const p = S.popisSkladuDetail(objednavka({ sklad_stav: 'naskladneno' }), { chybejici });
  assert.equal(p.upozorneni, 'Při dodávce chyběly: MT0101 2 ks, MT0202 1 ks.');
  assert.equal(S.popisSkladuDetail(objednavka({ sklad_stav: 'objednano' }), { chybejici }).upozorneni, null);
  assert.equal(S.popisSkladuDetail(objednavka({ sklad_stav: 'naskladneno' }), { chybejici: [] }).upozorneni, null);
});

test('detail: staré stavy píšou totéž co dřív a tlačítko jen u Čeká a Nešlo do skladu', () => {
  const detail = (prepis, volby = {}) => S.popisSkladuDetail(objednavka(prepis), { kadence: { pristi: 'po 6:00' }, duvody: { x: 'Chybí výdejní místo' }, ...volby });
  assert.deepEqual([detail({ sklad_stav: 'ceka' }).text, detail({ sklad_stav: 'ceka' }).odeslat],
    ['Čeká na příští expedici (po 6:00) – zásilka se podá až při expedici', true]);
  assert.equal(detail({ sklad_stav: 'ceka', tracking_number: 'Z1' }, { kadence: { pristi: null } }).text, 'Čeká na ruční odeslání – automat neposílá');
  assert.deepEqual([detail({ sklad_stav: 'blokovano', warehouse_hold_reason: 'x' }).text, detail({ sklad_stav: 'blokovano', warehouse_hold_reason: 'x' }).odeslat],
    ['Nešlo do skladu: Chybí výdejní místo', true]);
  const cas = ODESLANO.toLocaleString('cs-CZ');
  assert.equal(detail({ sklad_stav: 'odeslano', warehouse_sent_at: ODESLANO, warehouse_dispatch_id: 3 }).text, `Odesláno do skladu ${cas} automatickou expedicí`);
  assert.equal(detail({ sklad_stav: 'odeslano', warehouse_sent_at: ODESLANO, warehouse_dispatch_id: 3 }, { rucneOdeslano: true, sentBy: 'Jana Nová' }).text,
    `Odesláno do skladu ${cas} ručně – Jana Nová`);
  assert.equal(detail({ sklad_stav: 'odeslano', warehouse_sent_at: ODESLANO }).text, `Odesláno do skladu ${cas} ručně`);
  assert.equal(detail({ sklad_stav: 'odeslano', warehouse_sent_at: ODESLANO }).odeslat, false);
  assert.equal(detail({ status: 'Stornována' }).text, 'Stornováno – do skladu nejde');
  assert.equal(detail({}, { bezZbozi: true }).text, 'Bez zboží (jen práce nebo doprava) – do skladu nejde, Vyřízenou ji označte ručně');
  assert.equal(detail({ bez_zbozi: true, status: 'Vyřízena' }).text, 'Bez zboží (jen práce nebo doprava) – do skladu nejde', 'bez_zbozi z řádku');
  const n = detail({});
  assert.deepEqual([n.text, n.ton, n.barva, n.svg, n.odeslat], ['Nezaplaceno – do skladu nejde', null, 'var(--text-muted)', '', false]);
});

test('e-shop bez skladu (bez_skladu): texty mimo stavy skladu sklad nezmiňují, stará zaplacená nepíše Nezaplaceno', () => {
  const eshop = { kadence: { pristi: null }, warehouse_dispatch_since: '2026-12-01' };
  const stara = { created_at: new Date('2026-11-20T09:00:00Z'), pred_spustenim: true };
  const staraNezaplacena = { created_at: new Date('2026-11-20T09:00:00Z'), pred_spustenim: false };
  const seznam = (prepis) => S.popisSkladuSeznam(objednavka({ bez_skladu: true, ...prepis }), { eshop });
  const detail = (prepis, volby = {}) => S.popisSkladuDetail(objednavka({ bez_skladu: true, ...prepis }), { eshop, ...volby }).text;
  for (const [nazev, popis] of [['seznam', seznam], ['detail', detail]]) {
    assert.equal(popis({}), 'Nezaplaceno – čeká na platbu', nazev);
    assert.equal(popis({ status: 'Stornována' }), 'Stornováno', nazev);
    assert.equal(popis({ bez_zbozi: true }), 'Bez zboží (jen práce nebo doprava), Vyřízenou ji označte ručně', nazev);
    assert.equal(popis(stara), 'Přijata před spuštěním expedice – Vyřízenou ji označte ručně', nazev);
    assert.equal(popis(staraNezaplacena), 'Nezaplaceno – čeká na platbu', `${nazev}: stará nezaplacená`);
    assert.equal(popis({ ...stara, status: 'Stornována' }), 'Stornováno', `${nazev}: storno má přednost`);
  }
  assert.equal(detail({}, { bezZbozi: true }), 'Bez zboží (jen práce nebo doprava), Vyřízenou ji označte ručně', 'bezZbozi z routy');
  // Zakázka na míru s hotovým kusem v balíku (nese_kus) se vyřídí sama, podruhé už ne.
  const sama = 'vyřídí se sama, až Zásilkovna převezme balík s hotovým kusem';
  for (const popis of [seznam, detail]) {
    const kus = (prepis = {}) => popis({ bez_zbozi: true, na_miru: true, nese_kus: true, ...prepis });
    assert.equal(kus(), `Bez zboží (jen práce nebo doprava), ${sama}`);
    assert.equal(kus({ bez_skladu: false }), `Bez zboží (jen práce nebo doprava) – do skladu nejde, ${sama}`);
    assert.equal(kus({ status: 'Vyřízena' }), 'Bez zboží (jen práce nebo doprava)');
    assert.equal(kus({ status: 'Stornována' }), 'Stornováno');
    for (const rucne of [{ auto_fulfilled_at: ODESLANO }, { nese_kus: false }]) {
      assert.equal(kus(rucne), 'Bez zboží (jen práce nebo doprava), Vyřízenou ji označte ručně', JSON.stringify(rucne));
    }
    const zrusena = { nese_kus: false, poptavka_zrusena: true };
    assert.equal(kus(zrusena), 'Bez zboží (jen práce nebo doprava), poptávka je zrušená, stornujte i objednávku');
    assert.equal(kus({ ...zrusena, status: 'Vyřízena' }), 'Bez zboží (jen práce nebo doprava)');
    assert.equal(kus({ ...zrusena, status: 'Stornována' }), 'Stornováno');
  }
  assert.equal(S.ikonaSkladuSeznam(objednavka({ bez_skladu: true }), { eshop }),
    '<span title="Nezaplaceno – čeká na platbu" style="color:var(--text-muted);">–</span>');
  for (const t of [seznam({}), seznam({ status: 'Stornována' }), seznam({ bez_zbozi: true }), seznam(stara), detail(stara)]) {
    assert.ok(!/sklad/i.test(t), t);
  }
  // E-shop se skladem: detail stará objednávka jako seznam, ostatní beze změny.
  const seSkladem = (prepis) => S.popisSkladuDetail(objednavka(prepis), { eshop }).text;
  assert.equal(seSkladem(stara), 'Přijata před spuštěním expedice – sklad ji dostal ručně');
  assert.equal(seSkladem(staraNezaplacena), 'Nezaplaceno – do skladu nejde', 'stará nezaplacená');
  assert.equal(seSkladem({}), 'Nezaplaceno – do skladu nejde');
  assert.equal(S.popisSkladuDetail(objednavka(stara)).text, 'Přijata před spuštěním expedice – sklad ji dostal ručně', 'příznak ze SQL, e-shop netřeba');
});

test('po nejistém výsledku balíku: Čeká na sklad nic neslibuje a detail nemá tlačítko Odeslat do skladu', () => {
  // balik_nejisty doplní routa (podani_baliku.kod 'nejiste' bez čísla zásilky): expedice balík nepodá a objednávku zadrží.
  const eshop = { kadence: { pristi: 'st 16. 12. 19:00' }, warehouse_dispatch_since: '2026-12-01' };
  // Jedna věta pro seznam, detail i okno Vyřízena (skladPoNejistem), jen ikona jinde.
  assert.equal(S.skladPoNejistem(' na detailu'), 'do skladu nepůjde, dokud balík nepodáte ikonou na detailu: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží');
  assert.equal(S.SKLAD_PO_NEJISTEM, 'Do skladu nepůjde, dokud balík nepodáte ikonou v záhlaví: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží.');
  assert.equal(S.popisSkladuSeznam(objednavka({ sklad_stav: 'ceka', balik_nejisty: true }), { eshop }),
    'Zaplaceno – do skladu nepůjde, dokud balík nepodáte ikonou na detailu: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží');
  assert.equal(S.popisSkladuSeznam(objednavka({ sklad_stav: 'ceka', balik_nejisty: false }), { eshop }),
    'Zaplaceno – půjde do skladu v příští expedici (st 16. 12. 19:00), zásilka se podá při expedici', 'bez nejistého výsledku beze změny');
  const detail = (prepis, volby = {}) => S.popisSkladuDetail(objednavka(prepis), { kadence: { pristi: 'po 6:00' }, ...volby });
  for (const kadence of [{ pristi: 'po 6:00' }, { pristi: null }]) {
    const d = detail({ sklad_stav: 'ceka', balik_nejisty: true }, { kadence });
    assert.deepEqual([d.text, d.odeslat, d.stav], [S.SKLAD_PO_NEJISTEM, false, 'ceka'], `kadence ${kadence.pristi}`);
    assert.ok(!d.text.includes('zásilka se podá'), 'bez slibu podání při expedici');
  }
  // Zadržená po nejistém výsledku: důvod z duvod_skladu, tlačítko taky ne (expedice by ji zase zadržela).
  const duvody = { 'balik-nepodan': 'e-shop balík nepodal', 'balik-nepotvrzen': 'web e-shopu balík nepotvrdil' };
  const z = detail({ sklad_stav: 'blokovano', warehouse_hold_reason: 'balik-nepodan', duvod_skladu: 'balik-nepotvrzen', balik_nejisty: true }, { duvody });
  assert.deepEqual([z.text, z.odeslat], ['Nešlo do skladu: web e-shopu balík nepotvrdil', false]);
  assert.equal(detail({ sklad_stav: 'blokovano', warehouse_hold_reason: 'balik-nepodan' }, { duvody }).odeslat, true, 'jiný nepodaný balík s tlačítkem');
});

test('text důvodu zadržení: klíč z duvod_skladu, jinak z warehouse_hold_reason, neznámý doslova', () => {
  const duvody = { 'balik-nepodan': 'e-shop balík nepodal', 'balik-nepotvrzen': 'web e-shopu balík nepotvrdil' };
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: 'balik-nepodan', duvod_skladu: 'balik-nepotvrzen' }, duvody), 'web e-shopu balík nepotvrdil');
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: 'balik-nepodan', duvod_skladu: 'balik-nepodan' }, duvody), 'e-shop balík nepodal');
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: 'balik-nepodan' }, duvody), 'e-shop balík nepodal', 'bez duvod_skladu');
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: 'neco-jineho' }, duvody), 'neco-jineho');
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: 'balik-nepodan' }), 'balik-nepodan', 'bez textů');
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: '' }, duvody), '');
  assert.equal(S.textDuvoduSkladu(null, duvody), '');
  assert.equal(S.textDuvoduSkladu({ warehouse_hold_reason: 'toString' }, duvody), 'toString', 'jen vlastní klíče');
});

test('žádná dlouhá pomlčka v modulu ani v textech', () => {
  const zdroj = readFileSync(new URL('../src/stav-skladu.js', import.meta.url), 'utf8');
  assert.ok(!zdroj.includes('\u2014'), 'src/stav-skladu.js');
  const texty = [
    ...VSECHNY.map((stav) => S.popisSkladuSeznam(objednavka({ sklad_stav: stav, warehouse_sent_at: ODESLANO }), { eshop: { kadence: { pristi: 'x' } } })),
    ...VSECHNY.map((stav) => S.popisSkladuDetail(objednavka({ sklad_stav: stav, warehouse_sent_at: ODESLANO }), {
      nakupy: [vo({ stav: stav === 'naskladneno' ? 'dodana' : 'objednana', fakturaId: 'f', fakturaCislo: 'PF', cekaNaDorazilo: true })],
      chybejici: [{ kod: 'K', kusu: 1 }], smiSklad: true,
    })).flatMap((d) => [d.text, d.vyzva?.text ?? '', d.upozorneni ?? '']),
    ...S.VOLBY_FILTRU_SKLADU.map(([, popisek]) => popisek),
    ...S.cipySkladu(Object.fromEntries(VSECHNY.map((x) => [x, 1]))).map((c) => c.text),
  ];
  for (const text of texty) assert.ok(!text.includes('\u2014'), text);
});
