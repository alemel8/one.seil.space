// Štítky víc zásilek v jednom PDF (hromadná akce v seznamu objednávek) –
// bez sítě, odpovědi Zásilkovny jsou podvržené přes fetchImpl:
//
//   node --test test/stitky-zasilkovny.test.js
//
// Hlídá, že jedna vadná zásilka neshodí celý soubor: Zásilkovna ji vrátí
// v chybě PacketIdsFault, zbytek se stáhne napodruhé a vadná se nahlásí.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPacketsLabelsPdf, odmitnuteZasilky } from '../src/packeta.js';

const PDF = Buffer.from('%PDF-1.4 test');

const odpoved = (pdf = PDF) => `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>
<ns1:packetsLabelsPdfResponse><packetsLabelsPdfResult>${pdf.toString('base64')}</packetsLabelsPdfResult></ns1:packetsLabelsPdfResponse>
</SOAP-ENV:Body></SOAP-ENV:Envelope>`;

const chyba = (ids) => `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body><SOAP-ENV:Fault>
<faultcode>SOAP-ENV:Server</faultcode><faultstring>Invalid packet ids</faultstring>
<detail><ns1:PacketIdsFault><ids>${ids.map(id => `<packetId>${id}</packetId>`).join('')}</ids></ns1:PacketIdsFault></detail>
</SOAP-ENV:Fault></SOAP-ENV:Body></SOAP-ENV:Envelope>`;

/** Čísla zásilek z obálky požadavku. */
const zasilkyVTele = (telo) => [...telo.matchAll(/<id>(\d+)<\/id>/g)].map(m => m[1]);

describe('štítky víc zásilek', () => {
  const puvodniHeslo = process.env.PACKETA_API_PASSWORD;
  before(() => { process.env.PACKETA_API_PASSWORD = 'test-heslo'; });
  after(() => {
    if (puvodniHeslo === undefined) delete process.env.PACKETA_API_PASSWORD;
    else process.env.PACKETA_API_PASSWORD = puvodniHeslo;
  });

  test('jedno volání, zásilky bez „Z“ a bez duplicit, formát jako u jednoho štítku', async () => {
    const volani = [];
    const fetchImpl = async (_url, opts) => { volani.push(opts.body); return { text: async () => odpoved() }; };
    const { pdf, vynechane } = await fetchPacketsLabelsPdf(['Z1234567890', 'Z 123 456 7890', 'Z2222222222'], { fetchImpl });

    assert.equal(volani.length, 1);
    assert.match(volani[0], /<tns:packetsLabelsPdf>/);
    assert.deepEqual(zasilkyVTele(volani[0]), ['1234567890', '2222222222']);
    assert.match(volani[0], /<format>A6 on A6<\/format>/);
    assert.deepEqual(pdf, PDF);
    assert.deepEqual(vynechane, []);
  });

  test('odmítnutou zásilku vynechá a zbytek stáhne napodruhé', async () => {
    const volani = [];
    const fetchImpl = async (_url, opts) => {
      volani.push(zasilkyVTele(opts.body));
      return { text: async () => (volani.length === 1 ? chyba(['2222222222']) : odpoved()) };
    };
    const { pdf, vynechane } = await fetchPacketsLabelsPdf(['Z1111111111', 'Z2222222222', 'Z3333333333'], { fetchImpl });

    assert.deepEqual(volani, [['1111111111', '2222222222', '3333333333'], ['1111111111', '3333333333']]);
    assert.deepEqual(vynechane, ['2222222222']);
    assert.deepEqual(pdf, PDF);
  });

  test('když vadí všechny nebo jiná chyba, vyhodí ji', async () => {
    const vsechny = async () => ({ text: async () => chyba(['1111111111']) });
    await assert.rejects(fetchPacketsLabelsPdf(['Z1111111111'], { fetchImpl: vsechny }), /Invalid packet ids/);

    const jina = async () => ({ text: async () => '<Fault><faultstring>Incorrect API password</faultstring></Fault>' });
    await assert.rejects(fetchPacketsLabelsPdf(['Z1111111111', 'Z2222222222'], { fetchImpl: jina }), /Incorrect API password/);
  });

  test('bez zásilek se Zásilkovny neptá', async () => {
    let volano = false;
    await assert.rejects(fetchPacketsLabelsPdf([], { fetchImpl: async () => { volano = true; } }), /Není žádná zásilka/);
    assert.equal(volano, false);
  });

  test('odmítnuté zásilky se čtou jen z PacketIdsFault', () => {
    assert.deepEqual(odmitnuteZasilky(chyba(['111', '222'])), ['111', '222']);
    assert.deepEqual(odmitnuteZasilky('<faultstring>Packet ID is not valid</faultstring>'), []);
    assert.deepEqual(odmitnuteZasilky(undefined), []);
  });
});
