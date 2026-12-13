// Archiv Airtable (P6): převod záznamů do CSV a JSON, názvy souborů.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bezpecnyNazev, bunkaCsv, csvTabulky, hodnotaDoCsv, nazevZaznamu, zaznamDoJson } from '../scripts/lib/archiv-airtable.js';

const tabulka = {
  id: 'tblA',
  primaryFieldId: 'fldN',
  fields: [
    { id: 'fldN', name: 'Název', type: 'singleLineText' },
    { id: 'fldC', name: 'Cena', type: 'currency' },
    { id: 'fldZ', name: 'Zobrazeno', type: 'checkbox' },
    { id: 'fldV', name: 'Kategorie', type: 'multipleRecordLinks', options: { linkedTableId: 'tblK' } },
    { id: 'fldP', name: 'Fotky', type: 'multipleAttachments' },
    { id: 'fldS', name: 'Štítky', type: 'multipleSelects' },
    { id: 'fldO', name: 'Vlastník', type: 'singleCollaborator' },
  ],
};

test('bezpečný název: bez diakritiky a zvláštních znaků, s délkou', () => {
  assert.equal(bezpecnyNazev('Dílna Vlněnka'), 'Dilna-Vlnenka');
  assert.equal(bezpecnyNazev('Aleš Melechovský - OSVČ'), 'Ales-Melechovsky-OSVC');
  assert.equal(bezpecnyNazev('../../etc/passwd'), 'etc-passwd');
  assert.equal(bezpecnyNazev(''), 'bez-nazvu');
  assert.equal(bezpecnyNazev('a'.repeat(100), 10), 'aaaaaaaaaa');
  assert.equal(bezpecnyNazev('ukázka práce.JPG', 80), 'ukazka-prace.JPG');
});

test('buňka CSV: uvozovky jen když je potřeba', () => {
  assert.equal(bunkaCsv('prosté'), 'prosté');
  assert.equal(bunkaCsv('a;b'), '"a;b"');
  assert.equal(bunkaCsv('řekl "ahoj"'), '"řekl ""ahoj"""');
  assert.equal(bunkaCsv('dva\nřádky'), '"dva\nřádky"');
  assert.equal(bunkaCsv(' mezera'), '" mezera"');
});

test('hodnota do CSV podle typu pole', () => {
  const kontext = {
    nazevZaznamu: (tbl, rec) => (tbl === 'tblK' && rec === 'recK1' ? 'Příze' : undefined),
    cestaPrilohy: (att) => (att === 'att1' ? 'prilohy/x/att1-a.jpg' : undefined),
  };
  const p = Object.fromEntries(tabulka.fields.map((f) => [f.name, f]));
  assert.equal(hodnotaDoCsv(['recK1', 'recNeznamy'], p.Kategorie, kontext), 'Příze, recNeznamy');
  assert.equal(hodnotaDoCsv([{ id: 'att1', filename: 'a.jpg' }, { id: 'att2', filename: 'b.png' }], p.Fotky, kontext), 'prilohy/x/att1-a.jpg | b.png');
  assert.equal(hodnotaDoCsv(true, p.Zobrazeno), 'ano');
  assert.equal(hodnotaDoCsv(false, p.Zobrazeno), '');
  assert.equal(hodnotaDoCsv(149.9, p.Cena), '149,9');
  assert.equal(hodnotaDoCsv(['A', 'B'], p['Štítky']), 'A, B');
  assert.equal(hodnotaDoCsv({ id: 'usr1', email: 'x@example.cz', name: 'Jana' }, p['Vlastník']), 'Jana');
  assert.equal(hodnotaDoCsv(undefined, p['Název']), '');
  assert.equal(hodnotaDoCsv({ neznamy: 1 }, p['Název']), '{"neznamy":1}');
});

test('CSV tabulky: BOM, hlavička v pořadí schématu, středník, CRLF', () => {
  const csv = csvTabulky(tabulka, [
    { id: 'rec1', createdTime: '2026-12-01T10:00:00.000Z', fields: { fldN: 'Merino; extra', fldC: 99.5, fldZ: true } },
  ]);
  assert.ok(csv.startsWith('﻿'));
  const [hlavicka, radek] = csv.slice(1).split('\r\n');
  assert.equal(hlavicka, 'ID záznamu (Airtable);Založeno v Airtable;Název;Cena;Zobrazeno;Kategorie;Fotky;Štítky;Vlastník');
  assert.equal(radek, 'rec1;2026-12-01T10:00:00.000Z;"Merino; extra";99,5;ano;;;;');
});

test('JSON: pole pod názvy, u příloh bez propadajících odkazů', () => {
  const z = zaznamDoJson({
    id: 'rec1', createdTime: '2026-12-01T10:00:00.000Z',
    fields: {
      fldN: 'Merino',
      fldP: [{ id: 'att1', filename: 'a.jpg', size: 10, type: 'image/jpeg', url: 'https://v5.airtableusercontent.com/x', thumbnails: { small: {} }, archiv: { cesta: 'prilohy/a' } }],
      fldNeznamy: 1,
    },
  }, tabulka);
  assert.deepEqual(z, {
    id: 'rec1', vytvoreno: '2026-12-01T10:00:00.000Z',
    pole: { 'Název': 'Merino', Fotky: [{ id: 'att1', filename: 'a.jpg', size: 10, type: 'image/jpeg', archiv: { cesta: 'prilohy/a' } }], fldNeznamy: 1 },
  });
});

test('název záznamu z primárního pole', () => {
  assert.equal(nazevZaznamu({ fields: { fldN: 'Merino' } }, tabulka), 'Merino');
  assert.equal(nazevZaznamu({ fields: {} }, tabulka), '');
  assert.equal(nazevZaznamu({ fields: { fldN: ['A', 'B'] } }, tabulka), 'A, B');
});
