// Klient Airtable pro archiv základen (scripts/lib/airtable.js) bez sítě:
// fetch je nahrazený. Hlídá stránkování a obnovení propadlého odkazu na přílohu.
//
//   node --test test/airtable-klient.test.js

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const puvodniFetch = globalThis.fetch;
const puvodniKlic = process.env.AIRTABLE_API_KEY;
process.env.AIRTABLE_API_KEY = 'pat-test-jen-cteni';
const { stahniPrilohu, zaznamy } = await import('../scripts/lib/airtable.js');

after(() => {
  globalThis.fetch = puvodniFetch;
  if (puvodniKlic === undefined) delete process.env.AIRTABLE_API_KEY;
  else process.env.AIRTABLE_API_KEY = puvodniKlic;
});

const odpoved = (telo) => new Response(JSON.stringify(telo), { status: 200, headers: { 'content-type': 'application/json' } });
const id = (n) => `rec${String(n).padStart(14, '0')}`;

test('záznamy: stránkování přes offset, token v hlavičce, pole podle ID', async () => {
  const dotazy = [];
  globalThis.fetch = async (url, volby) => {
    const u = new URL(url);
    dotazy.push(u);
    assert.equal(volby.headers.Authorization, 'Bearer pat-test-jen-cteni');
    return odpoved(u.searchParams.get('offset')
      ? { records: [{ id: id(2), fields: {} }] }
      : { records: [{ id: id(1), fields: {} }], offset: 'dalsi' });
  };
  const vsechny = [];
  for await (const rec of zaznamy('appTest', 'tblPoptavky')) vsechny.push(rec.id);
  assert.deepEqual(vsechny, [id(1), id(2)]);
  assert.equal(dotazy[0].searchParams.get('returnFieldsByFieldId'), 'true');
  assert.equal(dotazy[1].searchParams.get('offset'), 'dalsi');
});

test('příloha: propadlý odkaz se obnoví ze záznamu, token jde jen na API Airtable', async () => {
  const volani = [];
  globalThis.fetch = async (url, volby) => {
    volani.push([String(url), volby?.headers?.Authorization ?? null]);
    if (String(url) === 'https://soubory.invalid/stary') return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
    if (String(url) === 'https://soubory.invalid/novy') return new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf' } });
    return odpoved({ id: id(1), fields: { fldSoubory: [{ id: 'attA', url: 'https://soubory.invalid/novy' }] } });
  };
  const buf = await stahniPrilohu(
    { airtableId: 'attA', url: 'https://soubory.invalid/stary', filename: 'mzda.pdf', mime: 'application/pdf' },
    { baseId: 'appTest', tableId: 'tblMzdy', recordId: id(1), fieldId: 'fldSoubory' },
  );
  assert.equal(buf.toString(), '%PDF');
  assert.equal(volani.length, 3);
  assert.deepEqual(volani.filter(([u]) => u.startsWith('https://soubory')).map(([, token]) => token), [null, null]);
});
