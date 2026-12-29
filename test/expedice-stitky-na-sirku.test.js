// Štítky v e-mailu pro sklad jsou A6 na šířku. Proti lokální databázi
// a falešnému Resendu na 127.0.0.1 (zachytí přílohy), štítek je podstrčený:
// ven nejde nic.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/expedice-stitky-na-sirku.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { stitekPdf } from './pomocnici/stitek-pdf.js';

describe('štítky v e-mailu pro sklad', { skip: PRESKOCIT }, () => {
  const r = Math.random().toString(36).slice(2, 9);
  const zpravy = [];
  let sql; let shop; let resend; let expedice; let closeAll;

  before(async () => {
    const url = lokalniDatabaze();
    resend = http.createServer(async (req, res) => {
      let telo = '';
      for await (const kus of req) telo += kus;
      zpravy.push(JSON.parse(telo));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: `test-${zpravy.length}` }));
    });
    await new Promise(ok => resend.listen(0, '127.0.0.1', ok));
    // Resend SDK čte adresu při načtení modulu, proto import až tady.
    process.env.RESEND_BASE_URL = `http://127.0.0.1:${resend.address().port}`;
    process.env.RESEND_API_KEY = 're_test_falesny';
    delete process.env.PACKETA_API_PASSWORD;
    expedice = await import('../src/expedice.js');
    ({ closeAll } = await import('../src/db.js'));

    sql = postgres(url, { max: 2, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, warehouse_email, warehouse_dispatch_days)
      VALUES (${`esi-${r}`}, ${`Šířka ${r}`}, 'http://127.0.0.1:9', TRUE, 'Šířka', 'noreply@balik-test.cz', 'sklad@balik-test.cz', '{}')
      RETURNING *`;
  });

  after(async () => {
    if (shop) {
      await sql`DELETE FROM shop_order_items WHERE order_id IN (SELECT id FROM shop_orders WHERE shop_id = ${shop.id})`;
      await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM warehouse_dispatches WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    }
    await sql?.end();
    await closeAll?.();
    await new Promise(ok => resend.close(ok));
  });

  /** Odešle skladu jednu objednávku se zadaným štítkem, vrátí výsledek běhu, přílohy a varování. */
  async function odesli(klic, tracking, pdf) {
    const id = `esi${r}${klic}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, pickup_point_id, pickup_point_name,
                               tracking_number, total_price, first_name, last_name)
      VALUES (${id}, ${shop.id}, ${id}, 'Zaplaceno', 'Platba kartou', 'jana@balik-test.cz', '12345', 'Brno', ${tracking}, 100, 'Jana', 'Testová')`;
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, 'T1', 'Toner', 1, 100)`;
    const varovani = [];
    const log = { info() {}, warn: (o, z) => varovani.push(z), error: (o, z) => varovani.push(z) };
    const beh = await expedice.zalozBeh(sql, { shop, kind: 'rucni', runDate: expedice.prazskyCas().datum, orderId: id });
    const pred = zpravy.length;
    const v = await expedice.spustExpedici(sql, log, { shop, dispatch: beh, stahniStitek: async () => pdf });
    assert.equal(zpravy.length, pred + 1, 'jeden e-mail');
    return { v, prilohy: zpravy.at(-1).attachments, varovani };
  }

  test('příloha je otočená na šířku a jméno souboru zůstává', async () => {
    const { v, prilohy, varovani } = await odesli('a', 'Z1234567890', stitekPdf({ text: '1234567890' }));
    assert.deepEqual([v.status, v.orderCount], ['odeslano', 1]);
    assert.deepEqual(prilohy.map(p => p.filename), ['stitek-Z1234567890.pdf']);
    const pdf = Buffer.from(prilohy[0].content, 'base64').toString('latin1');
    assert.match(pdf, /\/Rotate 90\//);
    assert.ok(pdf.includes('(1234567890)'));
    assert.ok(!varovani.some(z => /otočit/.test(z)));
  });

  test('štítek, který otočit nejde, odejde beze změny a balík nezdrží', async () => {
    const jiny = Buffer.from('%PDF-1.4 jina stavba');
    const { v, prilohy, varovani } = await odesli('b', 'Z2234567890', jiny);
    assert.deepEqual([v.status, v.orderCount], ['odeslano', 1]);
    assert.deepEqual(Buffer.from(prilohy[0].content, 'base64'), jiny);
    assert.ok(varovani.some(z => /nešlo otočit na šířku/.test(z)));
  });
});
