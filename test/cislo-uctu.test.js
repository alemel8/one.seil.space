// České číslo účtu (src/cislo-uctu.js). Podle něj odcházejí peníze, takže se
// hlídá hlavně to, co projít nesmí: překlep, prohozené číslice, cizí účet
// a IBAN s kontrolou, která nejde vydat. Tytéž příklady má test webu e-shopu
// (src/__tests__/cislo-uctu.test.ts), tabulka je v docs/api.md.
//
//   node --test test/cislo-uctu.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ctiUcet, konecUctu, naIban, uprav } from '../src/cislo-uctu.js';

/** Zkušební účet z tabulky, vždycky v témže výsledku. */
const S_PREDCISLIM = ['19-2000145399/0800', 'CZ6508000000192000145399', '5399/0800'];
const BEZ_PREDCISLI = ['2000145399/0800', 'CZ7908000000002000145399', '5399/0800'];

/** [vstup, jeden tvar, IBAN, konec] */
const PLATNE = [
  ['19-2000145399/0800', ...S_PREDCISLIM],
  [' 19 - 2000145399 / 0800 ', ...S_PREDCISLIM],
  ['000019-2000145399/0800', ...S_PREDCISLIM],
  ['CZ65 0800 0000 1920 0014 5399', ...S_PREDCISLIM],
  ['2000145399/0800', ...BEZ_PREDCISLI],
  // Mezera, která se při psaní neláme, malá písmena a IBAN dohromady.
  ['19-2000\u00a0145\u00a0399/0800', ...S_PREDCISLIM],
  ['cz6508000000192000145399', ...S_PREDCISLIM],
  ['CZ79 0800 0000 0020 0014 5399', ...BEZ_PREDCISLI],
  // Nuly na začátku předčíslí i čísla.
  ['000000-2000145399/0800', ...BEZ_PREDCISLI],
  ['0-2000145399/0800', ...BEZ_PREDCISLI],
  ['0000000019/0800', '19/0800', 'CZ3308000000000000000019', '19/0800'],
  ['19/0800', '19/0800', 'CZ3308000000000000000019', '19/0800'],
  ['CZ33 0800 0000 0000 0000 0019', '19/0800', 'CZ3308000000000000000019', '19/0800'],
];

const NEPLATNE = [
  ['19-2000145398/0800', 'překlep v poslední číslici'],
  ['19-2000154399/0800', 'prohozené číslice'],
  ['18-2000145399/0800', 'předčíslí s vlastní chybou'],
  ['2000000003/2010', 'součet nesedí'],
  ['0/0800', 'jediná nula'],
  ['0000000000/0800', 'samé nuly'],
  ['19-0000000000/0800', 'samé nuly za předčíslím'],
  ['5/0800', 'jediná číslice'],
  ['19-2000145399/800', 'krátký kód banky'],
  ['19-2000145399/08000', 'dlouhý kód banky'],
  ['19-2000145399', 'bez banky'],
  ['19-2000145399/', 'prázdná banka'],
  ['/0800', 'prázdné číslo'],
  ['19-/0800', 'předčíslí bez čísla'],
  ['-2000145399/0800', 'pomlčka bez předčíslí'],
  ['19--2000145399/0800', 'pomlčka navíc'],
  ['19-2000-145399/0800', 'pomlčka uvnitř čísla'],
  ['19-2000145399/0800-', 'pomlčka na konci'],
  ['19-2000145399//0800', 'lomítko navíc'],
  ['0000000-2000145399/0800', 'předčíslí o sedmi číslicích'],
  ['20001453990/0800', 'číslo o jedenácti číslicích'],
  ['20001453990800', 'číslo a banka bez lomítka'],
  ['účet 19-2000145399/0800', 'text navíc'],
  ['I9-2000145399/0800', 'písmeno místo číslice'],
  ['19-2000145399/O800', 'písmeno v bance'],
  ['19-2000145399/0800 2000145399/0800', 'dva účty'],
  ['CZ66 0800 0000 1920 0014 5399', 'IBAN s cizí kontrolou'],
  ['CZ92 0800 0000 1920 0014 5398', 'IBAN, který sedí, ale účet v něm ne'],
  ['CZ61 0800 0000 0000 0000 0000', 'IBAN se samými nulami'],
  // Kontroly 00, 01 a 99 vyjdou po dělení 97 stejně jako 97, 98 a 02, banka je ale nevydá.
  ['CZ00 0800 0000 0010 0000 2131', 'IBAN s nemožnou kontrolou 00'],
  ['CZ01 0800 0000 0010 0001 0940', 'IBAN s nemožnou kontrolou 01'],
  ['CZ99 0800 0000 0010 0000 2289', 'IBAN s nemožnou kontrolou 99'],
  ['CZ65 0800 0000 1920 0014 539', 'krátký IBAN'],
  ['CZ65 0800 0000 1920 0014 53999', 'dlouhý IBAN'],
  ['DE89 3704 0044 0532 0130 00', 'zahraniční IBAN'],
  ['SK31 1200 0000 1987 4263 7541', 'slovenský IBAN'],
  ['', 'prázdné'],
  ['   ', 'jen mezery'],
];

for (const [vstup, tvar, iban, konec] of PLATNE) {
  test(`platný účet: „${vstup}“`, () => {
    const ucet = ctiUcet(vstup);
    assert.ok(ucet);
    assert.deepEqual([uprav(ucet), naIban(ucet), konecUctu(ucet)], [tvar, iban, konec]);
    // Uložený tvar i IBAN se přečtou zase na tentýž účet.
    assert.deepEqual(ctiUcet(tvar), ucet);
    assert.deepEqual(ctiUcet(iban), ucet);
  });
}

for (const [vstup, proc] of NEPLATNE) {
  test(`neplatný účet, ${proc}: „${vstup}“`, () => assert.equal(ctiUcet(vstup), null));
}

test('rozebraný účet má předčíslí a číslo bez nul, chybějící předčíslí je prázdné', () => {
  assert.deepEqual(ctiUcet('000019-2000145399/0800'), { predcisli: '19', cislo: '2000145399', banka: '0800' });
  assert.deepEqual(ctiUcet('000000-0000000019/0100'), { predcisli: '', cislo: '19', banka: '0100' });
});

test('co není text, účet není', () => {
  for (const vstup of [undefined, null, 0, 190800, true, {}, ['19-2000145399/0800']]) assert.equal(ctiUcet(vstup), null);
});

test('nemožné kontroly 00, 01 a 99: zbytek po dělení 97 u nich vyjde, platná je jen jedna', () => {
  const zbytek = (iban) => BigInt(`${iban.slice(4)}1235${iban.slice(2, 4)}`) % 97n;
  for (const [nemozny, spravny] of [
    ['CZ0008000000001000002131', 'CZ9708000000001000002131'], ['CZ0108000000001000010940', 'CZ9808000000001000010940'],
    ['CZ9908000000001000002289', 'CZ0208000000001000002289'],
  ]) {
    assert.deepEqual([zbytek(nemozny), zbytek(spravny)], [1n, 1n], nemozny);
    assert.equal(ctiUcet(nemozny), null, nemozny);
    assert.equal(naIban(ctiUcet(spravny)), spravny);
  }
});

test('každý překlep v jedné číslici a každé prohozené sousední číslice kontrola pozná', () => {
  const [predcisli, cislo] = ['19', '2000145399'];
  const zkus = (p, c) => ctiUcet(`${p}-${c}/0800`);
  assert.ok(zkus(predcisli, cislo));
  for (const [cast, sloz] of [[predcisli, (x) => zkus(x, cislo)], [cislo, (x) => zkus(predcisli, x)]]) {
    for (let i = 0; i < cast.length; i++) {
      for (let d = 0; d <= 9; d++) {
        const zmena = cast.slice(0, i) + d + cast.slice(i + 1);
        if (zmena !== cast) assert.equal(sloz(zmena), null, zmena);
      }
      const prohozene = cast.slice(0, i) + (cast[i + 1] ?? '') + cast[i] + cast.slice(i + 2);
      if (prohozene !== cast) assert.equal(sloz(prohozene), null, prohozene);
    }
  }
});

test('náhodné účty: tvar i IBAN se vracejí na tentýž účet a kontrola IBANu sedí i jiným výpočtem', () => {
  // Pevné pořadí náhodných čísel, ať jde spadlý test zopakovat.
  let stav = 20270401;
  const nahodne = (n) => { stav = (stav * 48271) % 2147483647; return stav % n; };
  const cislice = (n) => Array.from({ length: n }, () => nahodne(10)).join('');
  let platnych = 0;
  for (let i = 0; i < 6000; i++) {
    const p = nahodne(2) ? cislice(1 + nahodne(6)) : '';
    const text = `${p && `${p}-`}${cislice(2 + nahodne(9))}/${cislice(4)}`;
    const ucet = ctiUcet(text);
    if (!ucet) continue;
    platnych++;
    const iban = naIban(ucet);
    assert.match(iban, /^CZ\d{22}$/);
    assert.equal(BigInt(`${iban.slice(4)}1235${iban.slice(2, 4)}`) % 97n, 1n, text);
    assert.deepEqual([ctiUcet(iban), ctiUcet(uprav(ucet))], [ucet, ucet], text);
    assert.doesNotMatch(uprav(ucet), /^0|-0/, text);
  }
  assert.ok(platnych > 200, `platných ${platnych}`);
});
