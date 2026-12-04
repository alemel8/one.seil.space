// Klient Airtable (scripts/lib/airtable.js) bez sítě: fetch je nahrazený.
// Hlídá, že dohledání podle ID čte jen jedno pole (u pletařky jméno, ne
// e-mail a telefon), jen platná ID a po padesáti.
//
//   node --test test/airtable-klient.test.js

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const puvodniFetch = globalThis.fetch;
const puvodniKlic = process.env.AIRTABLE_API_KEY;
process.env.AIRTABLE_API_KEY = 'pat-test-jen-cteni';
const { hodnotyPodleId, zaznamy } = await import('../scripts/lib/airtable.js');

after(() => {
  globalThis.fetch = puvodniFetch;
  if (puvodniKlic === undefined) delete process.env.AIRTABLE_API_KEY;
  else process.env.AIRTABLE_API_KEY = puvodniKlic;
});

const odpoved = (telo) => new Response(JSON.stringify(telo), { status: 200, headers: { 'content-type': 'application/json' } });
const id = (n) => `rec${String(n).padStart(14, '0')}`;

test('hodnoty podle ID: jedno pole, vzorec z platných ID, po padesáti, objekt i text', async () => {
  const dotazy = [];
  globalThis.fetch = async (url, volby) => {
    const u = new URL(url);
    dotazy.push(u);
    assert.equal(volby.headers.Authorization, 'Bearer pat-test-jen-cteni');
    const ids = [...u.searchParams.get('filterByFormula').matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map(m => m[1]);
    return odpoved({ records: ids.map((x, i) => ({ id: x, fields: { fldJmeno: i % 2 ? { id: 'selA', name: ` Jméno ${x} ` } : ` Jméno ${x} ` } })) });
  };
  const ids = [...Array.from({ length: 51 }, (_, i) => id(i)), id(0), "rec') OR TRUE() OR ('", 'cizi'];
  const mapa = await hodnotyPodleId('appTest', 'tblPletarky', ids, 'fldJmeno');

  assert.equal(dotazy.length, 2, '51 platných ID = dva dotazy');
  for (const u of dotazy) {
    assert.equal(u.pathname, '/v0/appTest/tblPletarky');
    assert.deepEqual(u.searchParams.getAll('fields[]'), ['fldJmeno'], 'jen požadované pole');
    assert.equal(u.searchParams.get('returnFieldsByFieldId'), 'true');
    assert.match(u.searchParams.get('filterByFormula'), /^OR\(RECORD_ID\(\)='rec\d{14}'(,RECORD_ID\(\)='rec\d{14}')*\)$/, 'jen platná ID, nic navíc');
  }
  assert.equal(mapa.size, 51);
  assert.equal(mapa.get(id(0)), `Jméno ${id(0)}`);
  assert.equal(mapa.get(id(1)), `Jméno ${id(1)}`, 'volba jako objekt');
});

test('záznamy: stránkování přes offset, vzorec jen když je zadaný', async () => {
  const dotazy = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    dotazy.push(u);
    return odpoved(u.searchParams.get('offset')
      ? { records: [{ id: id(2), fields: {} }] }
      : { records: [{ id: id(1), fields: {} }], offset: 'dalsi' });
  };
  const vsechny = [];
  for await (const rec of zaznamy('appTest', 'tblPoptavky')) vsechny.push(rec.id);
  assert.deepEqual(vsechny, [id(1), id(2)]);
  assert.equal(dotazy[0].searchParams.has('filterByFormula'), false);
  assert.equal(dotazy[1].searchParams.get('offset'), 'dalsi');
});
