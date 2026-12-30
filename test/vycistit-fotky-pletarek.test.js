// Dodatečné odstranění polohy z fotek pletařek (scripts/vycistit-fotky-pletarek.js).
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/vycistit-fotky-pletarek.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import sharp from 'sharp';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { vycistitFotky } from '../scripts/vycistit-fotky-pletarek.js';

describe('poloha ve starších fotkách pletařek', { skip: PRESKOCIT }, () => {
  const r = randomBytes(4).toString('hex');
  const soubor = (n) => path.join(MEDIA_DIR, n);
  const soubory = [];
  let sql;
  let puvodni;
  const id = {};

  const obrazek = () => sharp({ create: { width: 40, height: 20, channels: 3, background: '#884422' } });
  const sPolohou = (o) => o.withExif({ IFD0: { Make: 'Telefon' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '50/1 5/1 0/1' } }).withMetadata({ orientation: 6 });

  async function priloha(klic, buf, { mime = 'image/jpeg', nazev = `poloha-${r}-${klic}`, vlastnik = {}, ulozit = true } = {}) {
    if (ulozit) await writeFile(soubor(nazev), buf);
    soubory.push(nazev);
    const [x] = await sql`INSERT INTO attachments ${sql({ path: nazev, original_name: `${klic}.${mime.slice(6)}`, mime, size: buf.length, ...vlastnik })} RETURNING id`;
    id[klic] = Number(x.id);
  }
  const radek = async (klic) => (await sql`SELECT path, original_name, mime, size, sha256 FROM attachments WHERE id = ${id[klic]}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await mkdir(MEDIA_DIR, { recursive: true });
    // Cizí fotky v téže databázi by zkreslily počty.
    assert.equal((await sql`SELECT count(*)::int AS n FROM attachments WHERE pletarka_id IS NOT NULL`)[0].n, 0, 'databáze má být čerstvá');
    const [shop] = await sql`SELECT id FROM shops ORDER BY slug LIMIT 1`;
    const [k] = await sql`INSERT INTO crm_contacts ${sql({ id: `poloha-k-${r}`, first_name: 'Test', last_name: 'Poloha' })} RETURNING id`;
    await sql`INSERT INTO crm_contact_shops ${sql({ contact_id: k.id, shop_id: shop.id })}`;
    const [p] = await sql`INSERT INTO pletarky ${sql({ id: `poloha-p-${r}`, contact_id: k.id, shop_id: shop.id, smazat_po: '2030-01-01', zdroj: 'obsluha' })} RETURNING id`;
    const vlastnik = { pletarka_id: p.id };
    puvodni = await sPolohou(obrazek()).jpeg().toBuffer();
    assert.equal((await sharp(puvodni).metadata()).orientation, 6);
    assert.ok((await sharp(puvodni).metadata()).exif.includes('Telefon'), 'zkušební fotka údaje má');
    await priloha('jpg', puvodni, { vlastnik });
    await priloha('png', await sPolohou(obrazek()).png().toBuffer(), { mime: 'image/png', vlastnik });
    await priloha('cista', await obrazek().jpeg().toBuffer(), { vlastnik });
    await priloha('chybi', puvodni, { vlastnik, ulozit: false });
    await priloha('vadna', Buffer.from('tohle není obrázek'), { vlastnik });
  });

  after(async () => {
    if (!sql) return;
    soubory.push(...(await sql`SELECT path FROM attachments WHERE pletarka_id = ${`poloha-p-${r}`}`).map((x) => x.path));
    await sql`DELETE FROM attachments WHERE path LIKE ${`poloha-${r}-%`}`;
    await sql`DELETE FROM pletarky WHERE id = ${`poloha-p-${r}`}`;
    await sql`DELETE FROM crm_contact_shops WHERE contact_id = ${`poloha-k-${r}`}`;
    await sql`DELETE FROM crm_contacts WHERE id = ${`poloha-k-${r}`}`;
    for (const s of soubory) await deleteAttachment(s);
    await sql.end();
  });

  test('bez --zapsat jen spočítá a nic nezmění', async () => {
    const pred = await sql`SELECT id, path, sha256 FROM attachments ORDER BY id`;
    const v = await vycistitFotky(sql);
    assert.deepEqual(v, { fotek: 5, sMetadaty: 2, ulozeno: 0, chybi: 1, nejde: [id.vadna] });
    assert.deepEqual([...await sql`SELECT id, path, sha256 FROM attachments ORDER BY id`], [...pred]);
    assert.ok(readFileSync(soubor(`poloha-${r}-jpg`)).equals(puvodni));
  });

  test('s --zapsat zmizí poloha, otočení zůstane, původní soubor se smaže a podruhé není co dělat', async () => {
    const cista = await radek('cista');
    const v = await vycistitFotky(sql, { zapsat: true });
    assert.deepEqual(v, { fotek: 5, sMetadaty: 2, ulozeno: 2, chybi: 1, nejde: [id.vadna] });
    for (const klic of ['jpg', 'png']) {
      const x = await radek(klic);
      const buf = readFileSync(soubor(x.path));
      const m = await sharp(buf).metadata();
      assert.deepEqual([x.mime, x.size, x.sha256], ['image/jpeg', buf.length, createHash('sha256').update(buf).digest('hex')], klic);
      assert.ok(!m.exif && !m.xmp && !m.iptc, klic);
      assert.ok(!existsSync(soubor(`poloha-${r}-${klic}`)), `${klic}: původní soubor je pryč`);
    }
    const m = await sharp(readFileSync(soubor((await radek('jpg')).path))).metadata();
    assert.deepEqual([m.width, m.height], [20, 40], 'fotka na výšku zůstala na výšku');
    assert.equal((await radek('png')).original_name, 'png.jpg');
    assert.deepEqual(await radek('cista'), cista, 'fotka bez údajů se nemění');
    assert.ok(existsSync(soubor(`poloha-${r}-vadna`)), 'co převést nejde, zůstane');

    assert.deepEqual(await vycistitFotky(sql, { zapsat: true }), { fotek: 5, sMetadaty: 0, ulozeno: 0, chybi: 1, nejde: [id.vadna] });
  });
});
