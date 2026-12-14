// Publikum Emailingu bez databáze (src/emailing-publikum.js): čtení CSV
// s kontakty, data v obou zápisech, sloučení stejné adresy a odhlášení.
//
//   node --test test/emailing-publikum.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ZDROJ, kontaktyZCsv, nactiDatum, normalizujZdroj, rozdelCsv } from '../src/emailing-publikum.js';

describe('CSV', () => {
  test('oddělovač podle první řádky, uvozovky jako v Excelu, BOM a CRLF', () => {
    assert.deepEqual(rozdelCsv('﻿a;b;c\r\n1;"x;y";"řekl ""ahoj"""\r\n'), [['a', 'b', 'c'], ['1', 'x;y', 'řekl "ahoj"']]);
    assert.deepEqual(rozdelCsv('a,b\n1,2\n\n3,4'), [['a', 'b'], ['1', '2'], ['3', '4']], 'prázdný řádek se přeskočí');
    assert.deepEqual(rozdelCsv('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
    assert.deepEqual(rozdelCsv('a;b\n"víc\nřádků";2'), [['a', 'b'], ['víc\nřádků', '2']]);
    assert.deepEqual(rozdelCsv(''), []);
  });

  test('datum ISO, s časem i české, nesmysl je null', () => {
    assert.equal(nactiDatum('2023-07-30'), '2023-07-30');
    assert.equal(nactiDatum('2016-09-22T13:35:41.070'), '2016-09-22');
    assert.equal(nactiDatum('30.7.2023'), '2023-07-30');
    assert.equal(nactiDatum('1. 2. 2019'), '2019-02-01');
    assert.equal(nactiDatum('31.2.2023'), null);
    assert.equal(nactiDatum('ano'), null);
    assert.equal(nactiDatum(''), null);
    assert.equal(nactiDatum('1899-01-01'), null);
  });
});

describe('kontakty ze souboru', () => {
  test('názvy sloupců bez ohledu na diakritiku a velikost, adresa malými písmeny', () => {
    const csv = [
      'E-mail;Jméno;Objednávek;Poslední objednávka;Souhlas;Odhlášeno;Firma',
      ' Jana.Nova@Example.CZ ;Jana Nová;2;2019-05-01;;;',
      'petr@example.cz;Petr;0;;2018-05-29;;1',
      'neplatna-adresa;X;1;;;;',
      'odhlaseny@example.cz;Y;1;2020-01-01;2018-05-29;2021-07-06;',
    ].join('\n');
    const { kontakty, preskoceno, chybiSloupec } = kontaktyZCsv(csv);
    assert.equal(chybiSloupec, false);
    assert.equal(preskoceno, 1);
    assert.deepEqual(kontakty, [
      { email: 'jana.nova@example.cz', jmeno: 'Jana Nová', objednavek: 2, posledni_objednavka: '2019-05-01', souhlas_at: null, odhlaseno: false, firma: false },
      { email: 'petr@example.cz', jmeno: 'Petr', objednavek: 0, posledni_objednavka: null, souhlas_at: '2018-05-29', odhlaseno: false, firma: true },
      { email: 'odhlaseny@example.cz', jmeno: 'Y', objednavek: 1, posledni_objednavka: '2020-01-01', souhlas_at: '2018-05-29', odhlaseno: true, firma: false },
    ]);
  });

  test('stejná adresa dvakrát: objednávky se sečtou, novější data, odhlášení vyhrává', () => {
    const { kontakty } = kontaktyZCsv('email,objednavek,posledni_objednavka,odhlaseno\na@x.cz,1,2018-01-01,\nA@x.cz,2,2020-03-03,ano\n');
    assert.deepEqual(kontakty, [{ email: 'a@x.cz', jmeno: '', objednavek: 3, posledni_objednavka: '2020-03-03', souhlas_at: null, odhlaseno: true, firma: false }]);
  });

  test('odhlaseno „0“ nebo „ne“ neodhlásí', () => {
    const { kontakty } = kontaktyZCsv('email;odhlaseno\na@x.cz;0\nb@x.cz;ne\nc@x.cz;1');
    assert.deepEqual(kontakty.map((k) => [k.email, k.odhlaseno]), [['a@x.cz', false], ['b@x.cz', false], ['c@x.cz', true]]);
  });

  test('víc sloupců pro jedno pole: první neprázdná hodnota', () => {
    const { kontakty } = kontaktyZCsv('E-mail;Souhlas udělen;Datum udělení souhlasu\na@x.cz;;2018-05-29\nb@x.cz;;');
    assert.deepEqual(kontakty.map((k) => [k.email, k.souhlas_at]), [['a@x.cz', '2018-05-29'], ['b@x.cz', null]]);
  });

  test('bez sloupce email nic, prázdný soubor nic', () => {
    assert.equal(kontaktyZCsv('jmeno;objednavek\nJana;1').chybiSloupec, true);
    assert.equal(kontaktyZCsv('').chybiSloupec, true);
    assert.deepEqual(kontaktyZCsv('email\n').kontakty, []);
  });

  test('řídicí znaky ve jménu pryč, počet objednávek jen celé nezáporné číslo', () => {
    const { kontakty } = kontaktyZCsv('email;jmeno;objednavek\na@x.cz;"Jana\u0007  Nová";-3\nb@x.cz;B;abc\nc@x.cz;C;1 200');
    assert.deepEqual(kontakty.map((k) => [k.jmeno, k.objednavek]), [['Jana Nová', 0], ['B', 0], ['C', 1200]]);
  });
});

test('popisek nahrání: jeden řádek, oříznutý', () => {
  assert.equal(normalizujZdroj('  Starý\nobchod   2016 '), 'Starý obchod 2016');
  assert.equal(normalizujZdroj('x'.repeat(200)).length, MAX_ZDROJ);
  assert.equal(normalizujZdroj(null), '');
});
