// Štítky víc zásilek (hromadná akce v seznamu objednávek), každý zvlášť a na
// šířku – bez sítě, odpovědi Zásilkovny jsou podvržené přes fetchImpl:
//
//   node --test test/stitky-zasilkovny.test.js
//
// Hlídá, že jedna vadná zásilka neshodí ostatní a že se otočí jen stránka,
// ne stavba PDF (pozice objektů v xref musí dál sedět).

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPacketLabelsNaSirku, otocStitekNaSirku, podaciStitek } from '../src/packeta.js';
import { stitekPdf } from './pomocnici/stitek-pdf.js';

const odpoved = (pdf) => `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>
<ns1:packetLabelPdfResponse><packetLabelPdfResult>${pdf.toString('base64')}</packetLabelPdfResult></ns1:packetLabelPdfResponse>
</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
const chyba = (text) => `<Fault><faultstring>${text}</faultstring></Fault>`;
const zasilkaVTele = (telo) => telo.match(/<packetId>(\d+)<\/packetId>/)[1];

describe('otočení štítku na šířku', () => {
  test('A6 na výšku otočí, délka i ostatní bajty zůstanou', () => {
    const puvodni = stitekPdf();
    const { pdf, naSirku } = otocStitekNaSirku(puvodni);
    assert.equal(naSirku, true);
    assert.equal(pdf.length, puvodni.length);
    assert.match(pdf.toString('latin1'), /\/Rotate 90\/Group/);
    assert.equal(pdf.toString('latin1').replace('/Rotate 90/', '/Rotate 0 /'), puvodni.toString('latin1'));
    assert.match(puvodni.toString('latin1'), /\/Rotate 0 \//, 'vstup se nemění');
  });

  test('štítek, který už na šířku je, nechá být', () => {
    for (const pdf of [stitekPdf({ natoceni: 90 }), stitekPdf({ sirka: 419.527559, vyska: 297.637795 })]) {
      const v = otocStitekNaSirku(pdf);
      assert.equal(v.naSirku, true);
      assert.deepEqual(v.pdf, pdf);
    }
  });

  test('neznámou stavbu PDF vrátí beze změny a řekne to', () => {
    const pdf = Buffer.from('%PDF-1.4 test');
    assert.deepEqual(otocStitekNaSirku(pdf), { pdf, naSirku: false });
  });
});

describe('podací štítek jedné zásilky', () => {
  const varovani = [];
  const log = { warn: (...x) => varovani.push(x) };

  test('A6 na šířku; z čísla zásilky se nic jiného do logu nedostane', async () => {
    const stazene = [];
    const pdf = await podaciStitek('Z1234567890', { stahni: async (cislo) => { stazene.push(cislo); return new Uint8Array(stitekPdf()); }, log });
    assert.ok(Buffer.isBuffer(pdf));
    assert.match(pdf.toString('latin1'), /\/Rotate 90\//);
    assert.deepEqual([stazene, varovani], [['Z1234567890'], []]);
  });

  test('neznámou stavbu vydá, jak přišla, a varuje jen s číslem; chybu Zásilkovny nechá projít', async () => {
    const pdf = await podaciStitek('Z1234567890', { stahni: async () => Buffer.from('%PDF-1.4 Jana Zákaznice'), log });
    assert.equal(pdf.toString(), '%PDF-1.4 Jana Zákaznice');
    assert.deepEqual(varovani, [[{ zasilka: 'Z1234567890' }, 'Štítek Zásilkovny nešlo otočit na šířku, PDF má jinou stavbu']]);
    await assert.rejects(podaciStitek('Z1234567890', { stahni: async () => { throw new Error('Invalid packet id'); }, log }), /Invalid packet id/);
  });
});

describe('štítky víc zásilek', () => {
  const puvodniHeslo = process.env.PACKETA_API_PASSWORD;
  before(() => { process.env.PACKETA_API_PASSWORD = 'test-heslo'; });
  after(() => {
    if (puvodniHeslo === undefined) delete process.env.PACKETA_API_PASSWORD;
    else process.env.PACKETA_API_PASSWORD = puvodniHeslo;
  });

  test('každá zásilka zvlášť, bez duplicit, v pořadí výběru, A6 a nejvýš čtyři najednou', async () => {
    const volani = [];
    let bezi = 0; let nejvic = 0;
    const fetchImpl = async (_url, { body }) => {
      volani.push(body);
      nejvic = Math.max(nejvic, ++bezi);
      // První odpovídá nejpomaleji: pořadí nesmí záviset na rychlosti odpovědí.
      await new Promise(r => setTimeout(r, volani.length === 1 ? 30 : 5));
      bezi--;
      return { text: async () => odpoved(stitekPdf({ text: zasilkaVTele(body) })) };
    };
    const cisla = ['1111111111', '2222222222', '3333333333', '4444444444', '5555555555', '6666666666'];
    const { stitky, chyby } = await fetchPacketLabelsNaSirku([...cisla.map(c => `Z${c}`), 'Z 111 111 1111'], { fetchImpl });

    assert.equal(volani.length, 6);
    assert.equal(nejvic, 4);
    for (const telo of volani) assert.match(telo, /<format>A6 on A6<\/format>/);
    assert.deepEqual(stitky.map(s => s.id), cisla);
    for (const s of stitky) {
      assert.equal(s.naSirku, true);
      assert.ok(s.pdf.toString('latin1').includes(`(${s.id})`), 'PDF patří ke své zásilce');
    }
    assert.deepEqual(chyby, []);
  });

  test('vadná zásilka skončí v chybách, ostatní se stáhnou', async () => {
    const fetchImpl = async (_url, { body }) => ({
      text: async () => (zasilkaVTele(body) === '2222222222' ? chyba('Invalid packet id') : odpoved(stitekPdf())),
    });
    const { stitky, chyby } = await fetchPacketLabelsNaSirku(['Z1111111111', 'Z2222222222', 'Z3333333333'], { fetchImpl });
    assert.deepEqual(stitky.map(s => s.id), ['1111111111', '3333333333']);
    assert.deepEqual(chyby.map(c => c.id), ['2222222222']);
    assert.match(chyby[0].err.message, /Invalid packet id/);
  });

  test('když se nestáhne nic, vyhodí chybu', async () => {
    const fetchImpl = async () => ({ text: async () => chyba('Incorrect API password') });
    await assert.rejects(fetchPacketLabelsNaSirku(['Z1111111111', 'Z2222222222'], { fetchImpl }), /Incorrect API password/);
  });

  test('bez zásilek se Zásilkovny neptá', async () => {
    let volano = false;
    await assert.rejects(fetchPacketLabelsNaSirku([], { fetchImpl: async () => { volano = true; } }), /Není žádná zásilka/);
    assert.equal(volano, false);
  });
});
