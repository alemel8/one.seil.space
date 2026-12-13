// Jádro nákupních dokladů bez databáze (src/nakupni-doklady.js): konfigurace
// druhů, desetinná čísla z formuláře, parser řádků, součet, hlavička,
// překážky mazání a upozornění na platnost.
//
//   node --test test/nakupni-doklady-jadro.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRUHY_NAKUPU, MENY, konfiguraceNakupu, smiNakup, popisStavuNakupu, jePoPlatnostiNakupu,
  desetinneCislo, soucetNakupu, penize, mnozstvi, radkyNakupu, hlavickaNakupu,
  prekazkaSmazaniNakupu, PROC_NELZE_SMAZAT_NAKUP,
} from '../src/nakupni-doklady.js';
import { accessItem, FINANCNI_KLICE } from '../src/access.js';
import { tonStavu } from '../src/stavy.js';

describe('konfigurace druhů', () => {
  test('tři druhy, cesta a právo z katalogu, předpony VP, PN a VO, řetěz předchůdců', () => {
    assert.deepEqual(Object.keys(DRUHY_NAKUPU), ['vydana_poptavka', 'prijata_nabidka', 'vydana_objednavka']);
    for (const cfg of Object.values(DRUHY_NAKUPU)) {
      const polozka = accessItem(cfg.pravo);
      assert.ok(polozka, `${cfg.pravo} je v katalogu`);
      assert.equal(polozka.path, cfg.cesta);
      assert.equal(polozka.finance, false, 'nákup Finanční přehled neotevře');
      assert.ok(!FINANCNI_KLICE.includes(cfg.pravo));
      assert.ok(cfg.rucne.every(s => cfg.stavy.some(([k]) => k === s)), 'ruční stavy jsou stavy druhu');
      assert.ok(cfg.stavy.some(([k]) => k === cfg.vychozi));
      for (const [k] of cfg.stavy) assert.notEqual(tonStavu(k, 'nakup'), undefined, `${k} má barvu`);
    }
    assert.equal(DRUHY_NAKUPU.vydana_poptavka.predpona, 'VP');
    assert.equal(DRUHY_NAKUPU.prijata_nabidka.predpona, 'PN');
    assert.equal(DRUHY_NAKUPU.vydana_objednavka.predpona, 'VO');
    assert.ok(!DRUHY_NAKUPU.vydana_poptavka.rucne.includes('zodpovezena'), 'Zodpovězenou dělá jen nabídka');
    // Řetěz VP → PN → VO: následník jednoho je předchůdce druhého.
    for (const cfg of Object.values(DRUHY_NAKUPU)) {
      if (cfg.naslednik) assert.equal(DRUHY_NAKUPU[cfg.naslednik].predchozi, cfg.druh, `${cfg.druh} → ${cfg.naslednik}`);
      if (cfg.predchozi) assert.equal(DRUHY_NAKUPU[cfg.predchozi].naslednik, cfg.druh, `${cfg.predchozi} → ${cfg.druh}`);
      if (cfg.sCenami) assert.ok(cfg.cisloDodavatelePopisek, `${cfg.druh}: popisek čísla dodavatele`);
    }
    // Objednávka zboží je záložka Vydaných objednávek a v menu pod nimi.
    assert.equal(accessItem('ucetnictvi.vydane-objednavky-zbozi').menuPod, 'ucetnictvi.vydane-objednavky');
    assert.ok(DRUHY_NAKUPU.vydana_objednavka.cesta.startsWith('/ucetnictvi/vydane-objednavky/'));
    assert.deepEqual(MENY, ['CZK', 'EUR', 'USD']);
  });

  test('neznámý druh spadne, i zděděné klíče objektu', () => {
    for (const druh of ['jiny', '__proto__', 'toString', undefined]) assert.throws(() => konfiguraceNakupu(druh), /Neznámý druh/);
  });

  test('právo agendy: správce i člen s výchozím „vidí“, zákaz platí i pro správce', () => {
    assert.equal(smiNakup({ is_admin: true, access: {} }, 'vydana_poptavka'), true);
    assert.equal(smiNakup({ is_admin: false, access: {} }, 'prijata_nabidka'), true);
    assert.equal(smiNakup({ is_admin: true, access: { 'ucetnictvi.vydane-poptavky': false } }, 'vydana_poptavka'), false);
    assert.equal(smiNakup(null, 'vydana_poptavka'), false);
  });

  test('popis stavu podle druhu', () => {
    assert.equal(popisStavuNakupu('vydana_poptavka', 'zodpovezena'), 'Zodpovězená');
    assert.equal(popisStavuNakupu('prijata_nabidka', 'odmitnuta'), 'Odmítnutá');
    assert.equal(popisStavuNakupu('prijata_nabidka', 'neznamy'), 'neznamy');
  });

  test('po platnosti jen Nová nabídka s uplynulým datem', () => {
    const dnes = '2026-12-07';
    assert.equal(jePoPlatnostiNakupu({ druh: 'prijata_nabidka', stav: 'nova', plati_do: '2026-12-06' }, dnes), true);
    assert.equal(jePoPlatnostiNakupu({ druh: 'prijata_nabidka', stav: 'nova', plati_do: '2026-12-07' }, dnes), false, 'dnes ještě platí');
    assert.equal(jePoPlatnostiNakupu({ druh: 'prijata_nabidka', stav: 'schvalena', plati_do: '2026-01-01' }, dnes), false);
    assert.equal(jePoPlatnostiNakupu({ druh: 'prijata_nabidka', stav: 'nova', plati_do: null }, dnes), false);
    assert.equal(jePoPlatnostiNakupu({ druh: 'vydana_poptavka', stav: 'odeslana', plati_do: '2026-01-01' }, dnes), false);
  });
});

describe('čísla z formuláře', () => {
  test('desetinná čárka i tečka, mezery pryč, meze číslic', () => {
    const c = (v) => desetinneCislo(v, { mist: 2, cele: 12 });
    assert.equal(c('1 234,50'), '1234.50');
    assert.equal(c('1 234.5'), '1234.5');
    assert.equal(c('1 000'), '1000');
    assert.equal(c(''), '');
    assert.equal(c('   '), '');
    assert.equal(c(undefined), '');
    assert.equal(c('12,345'), null, 'tři desetinná místa');
    assert.equal(c('1,2,3'), null);
    assert.equal(c('abc'), null);
    assert.equal(c('1e3'), null);
    assert.equal(c('1234567890123'), null, 'třináct číslic');
    assert.equal(c(['5', '6']), '5', 'pole z ?a=1&a=2 bere první');
    assert.equal(desetinneCislo('2,125', { mist: 3, cele: 9 }), '2.125');
  });

  test('součet v haléřích, řádky bez ceny se nepočítají, bez cen null', () => {
    assert.equal(soucetNakupu([{ pocet: '2.500', cena_za_jednotku: '1234.50' }, { pocet: '1', cena_za_jednotku: null }]), 3086.25);
    assert.equal(soucetNakupu([{ pocet: '3', cena: '0.10' }, { pocet: '3', cena: '0.20' }]), 0.9, 'bez chyby plovoucí čárky');
    assert.equal(soucetNakupu([{ pocet: '1', cena: null }, { pocet: '2', cena: '' }]), null);
    assert.equal(soucetNakupu([]), null);
  });

  test('peníze v měně dokladu a množství', () => {
    assert.match(penize(3086.25, 'EUR'), /^3\s086,25\s€$/);
    assert.match(penize('1234.5', 'CZK'), /^1\s234,50\sKč$/);
    assert.equal(penize(null, 'CZK'), '–');
    assert.match(penize(10, 'XYZ'), /10,00\sXYZ/);
    assert.equal(mnozstvi('2.500'), '2,5');
    assert.equal(mnozstvi('3.000'), '3');
  });
});

describe('řádky z formuláře', () => {
  const telo = (radky) => Object.fromEntries(radky.flatMap((r, i) => Object.entries(r).map(([k, v]) => [`polozka_${i}_${k}`, v])));

  test('poptávka: ceny ignoruje, prázdný počet = 1, řádek bez názvu se neuloží, pořadí podle indexu', () => {
    const b = { ...telo([{ nazev: ' Merino ', kod: ' M-1 ', pocet: '2,5', jednotka: 'kg', cena: '99', poznamka: ' bílá ' }]),
      polozka_10_nazev: 'Desátý', polozka_2_nazev: 'Druhý', polozka_2_pocet: '', polozka_3_nazev: '  ', polozka_3_kod: 'smazaný' };
    assert.deepEqual(radkyNakupu(b, { sCenami: false }).polozky, [
      { nazev: 'Merino', kod: 'M-1', pocet: '2.5', jednotka: 'kg', cena: null, poznamka: 'bílá' },
      { nazev: 'Druhý', kod: '', pocet: '1', jednotka: '', cena: null, poznamka: '' },
      { nazev: 'Desátý', kod: '', pocet: '1', jednotka: '', cena: null, poznamka: '' },
    ]);
  });

  test('nabídka: cena desetinná, prázdná = bez ceny', () => {
    const { polozky } = radkyNakupu(telo([{ nazev: 'A', pocet: '1', cena: '1 234,50' }, { nazev: 'B', cena: '' }]), { sCenami: true });
    assert.deepEqual(polozky.map(p => [p.nazev, p.pocet, p.cena]), [['A', '1', '1234.50'], ['B', '1', null]]);
  });

  test('chyby: nulový, záporný a nečíselný počet, špatná cena, dlouhé, víc než 200 řádků', () => {
    for (const pocet of ['0', '-1', 'x', '0,000']) assert.deepEqual(radkyNakupu(telo([{ nazev: 'A', pocet }]), { sCenami: false }), { chyba: 'polozky' }, pocet);
    assert.deepEqual(radkyNakupu(telo([{ nazev: 'A', cena: '1,234' }]), { sCenami: true }), { chyba: 'polozky' });
    assert.deepEqual(radkyNakupu(telo([{ nazev: 'A', cena: '1,234' }]), { sCenami: false }).polozky.length, 1, 'poptávka cenu nečte');
    assert.deepEqual(radkyNakupu(telo([{ nazev: 'x'.repeat(301) }]), { sCenami: false }), { chyba: 'dlouhe' });
    assert.deepEqual(radkyNakupu(telo([{ nazev: 'A', jednotka: 'x'.repeat(21) }]), { sCenami: false }), { chyba: 'dlouhe' });
    const mnoho = telo(Array.from({ length: 201 }, (_, i) => ({ nazev: `R${i}` })));
    assert.deepEqual(radkyNakupu(mnoho, { sCenami: false }), { chyba: 'polozek' });
    assert.deepEqual(radkyNakupu({ polozka_99999_nazev: 'pětimístný index se nečte' }, { sCenami: false }).polozky, []);
    assert.deepEqual(radkyNakupu(undefined, { sCenami: false }).polozky, []);
  });
});

describe('hlavička z formuláře', () => {
  const zaklad = { nazev: ' Příze ', datum: '2026-12-07', mena: 'eur', text: 'A\r\nB', poznamka: '', firma: 'f1', kontakt: '', system: '3', stav: 'odeslana' };

  test('poptávka: termín Odpověď do, bez čísla dodavatele a ceny s DPH', () => {
    const { data } = hlavickaNakupu({ ...zaklad, odpoved_do: '2027-01-10', cislo_dodavatele: 'X', ceny_s_dph: '1' }, 'vydana_poptavka');
    assert.deepEqual(data, {
      nazev: 'Příze', datum: '2026-12-07', odpoved_do: '2027-01-10', mena: 'EUR', text: 'A\nB', poznamka: '',
      firma: 'f1', kontakt: null, system: 3, stav: 'odeslana',
    });
  });

  test('nabídka: Platí do, číslo dodavatele, ceny s DPH jen při zaškrtnutí', () => {
    const { data } = hlavickaNakupu({ ...zaklad, plati_do: '', cislo_dodavatele: ' N-1 ', ceny_s_dph: 'on' }, 'prijata_nabidka');
    assert.equal(data.plati_do, null);
    assert.equal(data.cislo_dodavatele, 'N-1');
    assert.equal(data.ceny_s_dph, true);
    assert.equal(hlavickaNakupu({ ...zaklad }, 'prijata_nabidka').data.ceny_s_dph, false);
  });

  test('chyby: datum, termín, měna, výběr, délka; původní měna mimo nabídku projde', () => {
    const d = 'vydana_poptavka';
    assert.deepEqual(hlavickaNakupu({ ...zaklad, datum: '' }, d), { chyba: 'datum' });
    assert.deepEqual(hlavickaNakupu({ ...zaklad, datum: '2026-02-30' }, d), { chyba: 'datum' });
    assert.deepEqual(hlavickaNakupu({ ...zaklad, odpoved_do: 'zítra' }, d), { chyba: 'datum' });
    assert.deepEqual(hlavickaNakupu({ ...zaklad, mena: 'GBP' }, d), { chyba: 'mena' });
    assert.equal(hlavickaNakupu({ ...zaklad, mena: 'GBP' }, d, { puvodniMena: 'GBP' }).data.mena, 'GBP');
    assert.equal(hlavickaNakupu({ ...zaklad, mena: '' }, d).data.mena, 'CZK');
    assert.deepEqual(hlavickaNakupu({ ...zaklad, system: 'x' }, d), { chyba: 'vyber' });
    assert.deepEqual(hlavickaNakupu({ ...zaklad, firma: 'a b' }, d), { chyba: 'vyber' });
    assert.deepEqual(hlavickaNakupu({ ...zaklad, nazev: 'x'.repeat(301) }, d), { chyba: 'dlouhe' });
    assert.deepEqual(hlavickaNakupu({ ...zaklad, text: 'x'.repeat(10_001) }, d), { chyba: 'dlouhe' });
    assert.equal(hlavickaNakupu({ ...zaklad, firma: '', system: '' }, d).data.firma, null);
    assert.equal(hlavickaNakupu({ ...zaklad, firma: '', system: '' }, d).data.system, null);
  });
});

describe('mazání', () => {
  test('poptávka jen bez nabídky, nabídka jen Nová a bez objednávky, objednávka jen rozpracovaná', () => {
    assert.equal(prekazkaSmazaniNakupu({ druh: 'vydana_poptavka', stav: 'zodpovezena' }, { maNaslednika: true }), 'nabidka');
    assert.equal(prekazkaSmazaniNakupu({ druh: 'vydana_poptavka', stav: 'zrusena' }), null);
    assert.equal(prekazkaSmazaniNakupu({ druh: 'prijata_nabidka', stav: 'nova' }), null);
    assert.equal(prekazkaSmazaniNakupu({ druh: 'prijata_nabidka', stav: 'schvalena' }), 'stav');
    assert.equal(prekazkaSmazaniNakupu({ druh: 'prijata_nabidka', stav: 'odmitnuta' }), 'stav');
    assert.equal(prekazkaSmazaniNakupu({ druh: 'prijata_nabidka', stav: 'nova' }, { maNaslednika: true }), 'objednavka');
    assert.equal(prekazkaSmazaniNakupu({ druh: 'prijata_nabidka', stav: 'schvalena' }, { maNaslednika: true }), 'objednavka');
    assert.equal(prekazkaSmazaniNakupu({ druh: 'vydana_objednavka', stav: 'rozpracovana' }), null);
    for (const stav of ['objednana', 'dodana', 'zrusena']) {
      assert.equal(prekazkaSmazaniNakupu({ druh: 'vydana_objednavka', stav }), 'stavObjednavky', stav);
    }
    for (const kod of ['nabidka', 'stav', 'objednavka', 'stavObjednavky']) assert.ok(PROC_NELZE_SMAZAT_NAKUP[kod], kod);
  });
});
