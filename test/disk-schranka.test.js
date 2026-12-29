// Druhý směr synchronizace s Google Diskem (src/gdrive-nahravani.js, src/gdrive-zapis.js)
// a doklady ze schránky invoice@ (src/schranka-dokladu.js) proti lokální databázi.
// Google Disk je nasimulovaný přes fetch, schránka náhradním klientem IMAP a vytěžení
// Claudem předanou funkcí.
//
//   node --test test/disk-schranka.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<jako server> node --test test/disk-schranka.test.js
//
// Hlídá hlavně škody v účetnictví a na Disku: nahraný soubor se nesmí vrátit jako nový
// doklad, opakovaný pokus nesmí udělat kopii, starší faktury se nenahrávají, doklad ze
// schránky, který v systému už je, nezaloží druhou fakturu.

import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, BASE, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { nazevMesice, nazevRoku, nazevSouboru, popisChybyZapisu } from '../src/gdrive-zapis.js';
import { prilohyZpravy } from '../src/schranka-dokladu.js';

const FOLDER = 'application/vnd.google-apps.folder';

test('migrace 064: lock_timeout nejvýš 2 s jako první příkaz', () => {
  const obsah = readFileSync(new URL('../migrations/064_disk_zapis_a_schranka.sql', import.meta.url), 'utf8');
  const [prvni] = obsah.split('\n').map(r => r.replace(/--.*$/, '')).join('\n')
    .split(';').map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const shoda = prvni.match(/^SET LOCAL lock_timeout = '(\d+)\s*(ms|s)?'$/i);
  assert.ok(shoda, `první příkaz nastavuje lock_timeout, ne: ${prvni.slice(0, 80)}`);
  const ms = Number(shoda[1]) * ((shoda[2] || 'ms').toLowerCase() === 's' ? 1000 : 1);
  assert.ok(ms > 0 && ms <= 2000, `lock_timeout ${ms} ms`);
});

describe('názvy na Disku', () => {
  test('měsíc ve tvaru sousedních složek, bez háčků jako na Disku SEIL', () => {
    assert.equal(nazevMesice(['10. Rijen', '11. Listopad'], 12), '12. Prosinec');
    assert.equal(nazevMesice(['1. Leden', '2. Unor'], 6), '6. Cerven');
    assert.equal(nazevMesice(['11. Listopad'], 7), '7. Cervenec');
  });

  test('háčky, malá písmena a nuly zůstanou podle vzoru', () => {
    assert.equal(nazevMesice(['2. Únor'], 3), '3. Březen');
    assert.equal(nazevMesice(['07 - červenec'], 8), '08 - srpen');
    assert.equal(nazevMesice(['Listopad'], 9), 'Září'.normalize('NFD').replace(/[̀-ͯ]/g, ''));
    assert.equal(nazevMesice(['Přijaté faktury', 'Ostatní'], 1), '1. Leden');
  });

  test('rok podle sourozence, jinak jen číslo', () => {
    assert.equal(nazevRoku(['2025', 'Archiv'], 2026), '2026');
    assert.equal(nazevRoku(['Rok 2025'], 2026), 'Rok 2026');
    assert.equal(nazevRoku(['Archiv'], 2027), '2027');
  });

  test('název souboru bez znaků, které Disk nebo stažení rozbijí', () => {
    assert.equal(nazevSouboru({ supplier: 'WEDOS Internet, a.s.', number: '2026/0042' }, 'application/pdf'), 'WEDOS Internet, a.s. 2026 0042.pdf');
    assert.equal(nazevSouboru({ supplier: '', number: '' }, 'image/jpeg'), 'Faktura.jpg');
  });

  test('plný Disk a chybějící zápis mají srozumitelnou hlášku', () => {
    assert.match(popisChybyZapisu(403, '{"error":{"errors":[{"reason":"storageQuotaExceeded"}],"message":"x"}'), /plný/);
    assert.match(popisChybyZapisu(403, '{"error":{"message":"Insufficient permissions"}}'), /právo upravovat/);
  });
});

describe('přílohy e-mailu', () => {
  test('PDF i jako octet-stream, obrázek jen jako příloha, logo v textu ne', () => {
    const struktura = {
      type: 'multipart/mixed',
      childNodes: [
        { type: 'multipart/alternative', childNodes: [
          { part: '1.1', type: 'text/plain' },
          { part: '1.2', type: 'text/html' },
        ] },
        { part: '2', type: 'image/png', disposition: 'inline', dispositionParameters: { filename: 'logo.png' } },
        { part: '3', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'Faktura 77.pdf' }, size: 1000 },
        { part: '4', type: 'application/octet-stream', parameters: { name: 'doklad.PDF' } },
        { part: '5', type: 'image/jpeg', disposition: 'attachment', dispositionParameters: { filename: 'sken.jpg' } },
        { part: '6', type: 'application/zip', disposition: 'attachment', dispositionParameters: { filename: 'faktury.zip' } },
      ],
    };
    assert.deepEqual(prilohyZpravy(struktura).map(p => [p.cast, p.nazev, p.mime]), [
      ['3', 'Faktura 77.pdf', 'application/pdf'],
      ['4', 'doklad.PDF', 'application/pdf'],
      ['5', 'sken.jpg', 'image/jpeg'],
    ]);
  });

  test('zpráva, která je celá jedno PDF, a zpráva bez příloh', () => {
    assert.deepEqual(prilohyZpravy({ type: 'application/pdf', parameters: { name: 'f.pdf' } }).map(p => p.cast), ['1']);
    assert.deepEqual(prilohyZpravy({ type: 'text/plain' }), []);
  });
});

// ── Proti databázi ────────────────────────────────────────────

/** Disk v paměti: složky a soubory s rodiči, počty volání pro kontrolu. */
function falesnyDisk() {
  const polozky = new Map();
  let citac = 1;
  const stav = { tokenNeplatny: false, vypadekNahrani: 0, volani: [] };
  const pridej = (p) => { polozky.set(p.id, p); return p; };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  async function fetch(url, opts = {}) {
    const u = new URL(url);
    const method = opts.method || 'GET';
    stav.volani.push(`${method} ${u.pathname}`);
    if (u.host === 'oauth2.googleapis.com') {
      if (stav.tokenNeplatny && String(opts.body).includes('refresh_token')) return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: 'tok', expires_in: 3600 });
    }
    if (u.pathname === '/drive/v3/files/generateIds') return json({ ids: [`gen-${citac++}`] });
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      const q = u.searchParams.get('q');
      const rodic = q.match(/^'([^']+)'/)[1];
      const jenSlozky = q.includes('mimeType =');
      return json({ files: [...polozky.values()]
        .filter(p => p.parents.includes(rodic) && (!jenSlozky || p.mimeType === FOLDER))
        .map(({ id, name, mimeType }) => ({ id, name, mimeType })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const b = JSON.parse(opts.body);
      return json(pridej({ id: `slozka-${citac++}`, name: b.name, mimeType: b.mimeType, parents: b.parents }));
    }
    if (u.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const text = Buffer.from(opts.body).toString('utf8');
      const meta = JSON.parse(text.match(/\r\n\r\n(\{.*?\})\r\n--/s)[1]);
      if (polozky.has(meta.id)) {
        return json({ error: { code: 409, message: 'A file already exists with the provided ID.', errors: [{ reason: 'duplicate' }] } }, 409);
      }
      pridej({ ...meta, verze: 1 });
      // Výpadek po uložení: soubor na Disku je, odpověď nepřijde.
      if (stav.vypadekNahrani > 0) { stav.vypadekNahrani--; throw new TypeError('fetch failed'); }
      return json({ id: meta.id, name: meta.name });
    }
    const verze = u.pathname.match(/^\/upload\/drive\/v3\/files\/(.+)$/);
    if (verze && method === 'PATCH') {
      const p = polozky.get(verze[1]);
      p.verze++;
      return json({ id: p.id });
    }
    const soubor = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (soubor) {
      const p = polozky.get(soubor[1]);
      if (u.searchParams.get('alt') === 'media') return new Response(Buffer.from('%PDF-1.4 test'), { status: 200 });
      return p ? json({ id: p.id, name: p.name, mimeType: p.mimeType || 'application/pdf', trashed: false }) : json({ error: { code: 404 } }, 404);
    }
    return json({ error: { code: 404, message: `neznámé volání ${method} ${u.pathname}` } }, 404);
  }

  return { polozky, stav, fetch, pridej };
}

describe('nahrávání na Disk a schránka', { skip: PRESKOCIT }, () => {
  const ROOT = 'koren-test';
  const PDF = Buffer.from('%PDF-1.4 doklad');
  const puvodniFetch = globalThis.fetch;
  const puvodniEnv = { ...process.env };
  let sql;
  let disk;
  let firmaId;
  let m;

  const faktura = async (id) => (await sql`SELECT * FROM accounting_invoices WHERE id = ${id}`)[0];
  const zalozFakturu = async ({ cislo, datum = '2026-11-20', duzp = null, priloha = true, vytvoreno = new Date(), gdriveFileId = null } = {}) => {
    const saved = priloha ? await m.saveAttachment(PDF, 'application/pdf', 'inv_recv') : null;
    const id = m.generateId();
    await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier, supplier_ico, amount, vat_amount, total_amount,
        currency, status, issue_date, taxable_date, attachment_path, attachment_mime, attachment_size, gdrive_file_id, created_at)
      VALUES (${id}, 'received', ${cislo}, 'WEDOS Internet, a.s.', '28115708', 100, 21, 121, 'CZK', 'Nezaplacena',
        ${datum}, ${duzp}, ${saved?.filename ?? null}, ${saved?.mime ?? null}, ${saved?.size ?? null}, ${gdriveFileId}, ${vytvoreno})
    `;
    return id;
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'klient-test';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'tajemstvi-test';
    process.env.MARKETING_SECRETS_KEY = randomBytes(32).toString('hex');
    process.env.INVOICE_IMAP_PASSWORD = 'heslo-test';
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'test@test.iam.gserviceaccount.com', private_key: privateKey });
    m = {
      ...(await import('../src/gdrive-nahravani.js')),
      ...(await import('../src/attachments.js')),
      ...(await import('../src/db.js')),
      ...(await import('../src/marketing/tajemstvi.js')),
      zapis: await import('../src/gdrive-zapis.js'),
      schranka: await import('../src/schranka-dokladu.js'),
      gdrive: await import('../src/gdrive-import.js'),
    };
  });

  const uklid = async () => {
    await sql`DELETE FROM email_doklady`;
    await sql`DELETE FROM gdrive_soubory WHERE file_id LIKE 'gen-%' OR file_id LIKE 'dt-%'`;
    const smazane = await sql`
      DELETE FROM accounting_invoices WHERE type = 'received' AND (number LIKE 'DT-%' OR source = 'email')
      RETURNING attachment_path
    `;
    for (const { attachment_path } of smazane) if (attachment_path) await m.deleteAttachment(attachment_path);
  };

  beforeEach(async () => {
    await uklid();
    disk = falesnyDisk();
    disk.pridej({ id: 'rok-2026', name: '2026', mimeType: FOLDER, parents: [ROOT] });
    disk.pridej({ id: 'mes-11', name: '11. Listopad', mimeType: FOLDER, parents: ['rok-2026'] });
    disk.pridej({ id: 'prij-11', name: 'Přijaté faktury', mimeType: FOLDER, parents: ['mes-11'] });
    globalThis.fetch = disk.fetch;
    m.zapis.zahodToken();
    const hodnoty = {
      gdrive_root_folder_id: ROOT, gdrive_vychozi_slozka: ROOT, gdrive_posledni_chyba: '',
      gdrive_oauth_token_enc: m.zasifruj('obnovovaci-test'), gdrive_oauth_email: 'majitel@example.invalid',
      gdrive_nahravat_od: new Date(Date.now() - 60 * 60_000), gdrive_zapis_chyba: '',
      schranka_uidvalidity: null, schranka_posledni_uid: null, schranka_posledni_chyba: '',
    };
    const [firma] = await sql`SELECT id FROM company_settings LIMIT 1`;
    if (firma) {
      firmaId = firma.id;
      await sql`UPDATE company_settings SET ${sql(hodnoty)} WHERE id = ${firmaId}`;
    } else {
      [{ id: firmaId }] = await sql`INSERT INTO company_settings ${sql({ name: 'SEIL test', invoice_note: '', ...hodnoty })} RETURNING id`;
    }
  });

  afterEach(() => { globalThis.fetch = puvodniFetch; });

  after(async () => {
    await uklid();
    await sql`UPDATE company_settings SET gdrive_oauth_token_enc = '', gdrive_oauth_email = '', gdrive_nahravat_od = NULL WHERE id = ${firmaId}`;
    for (const k of ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'MARKETING_SECRETS_KEY', 'INVOICE_IMAP_PASSWORD', 'GOOGLE_SERVICE_ACCOUNT_JSON']) {
      if (puvodniEnv[k] === undefined) delete process.env[k]; else process.env[k] = puvodniEnv[k];
    }
    await sql.end();
  });

  test('nová faktura jde do složky měsíce DUZP, starší faktura a faktura z Disku ne', async () => {
    const nova = await zalozFakturu({ cislo: 'DT-1', datum: '2026-12-02', duzp: '2026-11-30' });
    const starsi = await zalozFakturu({ cislo: 'DT-2', vytvoreno: new Date(Date.now() - 2 * 60 * 60_000) });
    const zDisku = await zalozFakturu({ cislo: 'DT-3', gdriveFileId: 'dt-z-disku' });

    const vysledek = await m.tikNahravani(null, { sql, notify: async () => ({}) });
    assert.deepEqual(vysledek, { nahrano: 1, chyby: 0 });

    const f = await faktura(nova);
    const soubor = disk.polozky.get(f.gdrive_file_id);
    assert.deepEqual(soubor.parents, ['prij-11'], 'DUZP 30. 11. → listopad, ne prosinec podle vystavení');
    assert.equal(soubor.name, 'WEDOS Internet, a.s. DT-1.pdf');
    assert.equal(f.gdrive_nahrany_soubor, f.attachment_path);
    assert.equal(f.gdrive_nove_id, null);
    const [radek] = await sql`SELECT stav, invoice_id FROM gdrive_soubory WHERE file_id = ${f.gdrive_file_id}`;
    assert.deepEqual({ ...radek }, { stav: 'naimportovano', invoice_id: nova });

    assert.equal((await faktura(starsi)).gdrive_file_id, null);
    assert.equal((await faktura(zDisku)).gdrive_nahrany_soubor, null);
    assert.equal(disk.stav.volani.filter(v => v.startsWith('POST /upload')).length, 1);
  });

  test('chybějící měsíc i Přijaté faktury se založí ve tvaru sousedních složek', async () => {
    const id = await zalozFakturu({ cislo: 'DT-4', datum: '2026-12-03' });
    await m.tikNahravani(null, { sql, notify: async () => ({}) });
    const f = await faktura(id);
    const prijate = disk.polozky.get(disk.polozky.get(f.gdrive_file_id).parents[0]);
    const mesic = disk.polozky.get(prijate.parents[0]);
    assert.equal(prijate.name, 'Přijaté faktury');
    assert.equal(mesic.name, '12. Prosinec');
    assert.deepEqual(mesic.parents, ['rok-2026']);
  });

  test('kontrola Disku nahraný soubor nevezme jako nový doklad', async () => {
    const id = await zalozFakturu({ cislo: 'DT-5' });
    await m.tikNahravani(null, { sql, notify: async () => ({}) });
    let vytezeno = 0;
    const vysledek = await m.gdrive.tikGdrive(null, { sql, extract: async () => { vytezeno++; return {}; }, notify: async () => ({}) });
    assert.equal(vysledek.naimportovano, 0);
    assert.equal(vytezeno, 0);
    const f = await faktura(id);
    const [radek] = await sql`SELECT stav FROM gdrive_soubory WHERE file_id = ${f.gdrive_file_id}`;
    assert.equal(radek.stav, 'naimportovano');
    assert.equal((await sql`SELECT count(*)::int AS n FROM accounting_invoices WHERE number LIKE 'DT-%'`)[0].n, 1);
  });

  test('výpadek po uložení: další pokus nahraje se stejným ID a kopii neudělá', async () => {
    const id = await zalozFakturu({ cislo: 'DT-6' });
    disk.stav.vypadekNahrani = 1;
    assert.deepEqual(await m.tikNahravani(null, { sql, notify: async () => ({}) }), { nahrano: 0, chyby: 1 });
    let f = await faktura(id);
    assert.equal(f.gdrive_file_id, null);
    assert.equal(f.gdrive_nahravani_pokusy, 1);
    assert.ok(f.gdrive_nove_id);

    await sql`UPDATE accounting_invoices SET gdrive_nahravani_pokus = NOW() - interval '1 hour' WHERE id = ${id}`;
    assert.deepEqual(await m.tikNahravani(null, { sql, notify: async () => ({}) }), { nahrano: 1, chyby: 0 });
    f = await faktura(id);
    assert.ok(disk.polozky.has(f.gdrive_file_id));
    const souboru = [...disk.polozky.values()].filter(p => p.parents.includes('prij-11')).length;
    assert.equal(souboru, 1, 'na Disku je jediný soubor');
  });

  test('vyměněná příloha jde jako nová verze téhož souboru', async () => {
    const id = await zalozFakturu({ cislo: 'DT-7' });
    await m.tikNahravani(null, { sql, notify: async () => ({}) });
    const puvodni = await faktura(id);
    const nova = await m.saveAttachment(Buffer.from('%PDF-1.4 jina'), 'application/pdf', 'inv_recv');
    await sql`UPDATE accounting_invoices SET attachment_path = ${nova.filename} WHERE id = ${id}`;
    await m.deleteAttachment(puvodni.attachment_path);

    assert.deepEqual(await m.tikNahravani(null, { sql, notify: async () => ({}) }), { nahrano: 1, chyby: 0 });
    const f = await faktura(id);
    assert.equal(f.gdrive_file_id, puvodni.gdrive_file_id);
    assert.equal(f.gdrive_nahrany_soubor, nova.filename);
    assert.equal(disk.polozky.get(f.gdrive_file_id).verze, 2);
  });

  test('neplatné přihlášení zastaví frontu, pokusy faktur se nepočítají', async () => {
    const id = await zalozFakturu({ cislo: 'DT-8' });
    disk.stav.tokenNeplatny = true;
    const oznameni = [];
    await m.tikNahravani(null, { sql, notify: async (z) => { oznameni.push(z); return {}; } });
    const [firma] = await sql`SELECT gdrive_zapis_chyba FROM company_settings WHERE id = ${firmaId}`;
    assert.match(firma.gdrive_zapis_chyba, /připojte Google účet znovu/);
    assert.equal((await faktura(id)).gdrive_nahravani_pokusy, 0);
    assert.equal(oznameni.length, 1);
  });

  test('chybějící soubor přílohy se vzdá hned a detail ukáže chybu', async () => {
    const id = await zalozFakturu({ cislo: 'DT-9' });
    await m.deleteAttachment((await faktura(id)).attachment_path);
    await m.tikNahravani(null, { sql, notify: async () => ({}) });
    const f = await faktura(id);
    assert.equal(f.gdrive_nahravani_pokusy, m.MAX_POKUSU);
    assert.equal(f.gdrive_nahravani_chyba, 'Soubor přílohy na serveru chybí. Nahrajte ho na detailu faktury znovu.');
    assert.equal(m.stavNahrani(f, { gdrive_nahravat_od: new Date(0) }), 'chyba');
  });

  test('chybějící soubor vyúčtování pletařky: znovu ho vytvoří One SEIL, nahrát ho nejde', async () => {
    const id = await zalozFakturu({ cislo: 'DT-10' });
    const [{ id: odmena }] = await sql`
      INSERT INTO pletarky_odmeny (shop_id, contact_id, pletarka_id, osloveni_id, poptavka_id, stav, druh, castka, k_vyplate, invoice_id, vyplaceno_dne)
      VALUES (0, 'dt', 'dt', ${-Math.floor(Math.random() * 1e9) - 1}, 'dt', 'schvalena', 'vyuctovani', 121, 121, ${id}, '2026-11-21') RETURNING id
    `;
    try {
      await m.deleteAttachment((await faktura(id)).attachment_path);
      await m.tikNahravani(null, { sql, notify: async () => ({}) });
      assert.equal((await faktura(id)).gdrive_nahravani_chyba, 'Soubor přílohy na serveru chybí. PDF jde vytvořit znovu v Účetnictví → Odměny pletařkám.');
    } finally {
      await sql`DELETE FROM pletarky_odmeny WHERE id = ${odmena}`;
    }
  });

  // ── Schránka ────────────────────────────────────────────────

  const VYTEZENO = {
    druh: 'faktura', popis: 'Faktura za reklamu', number: 'DT-100', supplier: 'Meta Platforms Ireland Limited',
    supplier_ico: null, supplier_dic: 'IE9692928F', amount: 1000, vat_amount: 0, total_amount: 1000,
    currency: 'czk', issue_date: '2026-11-30', taxable_date: '2026-11-30', due_date: null, notes: 'Reklama listopad',
  };

  const radekSchranky = async (cast = '2', nazev = 'faktura.pdf') => (await sql`
    INSERT INTO email_doklady (uidvalidity, uid, cast_zpravy, predmet, nazev, mime, stav)
    VALUES (1, ${Math.floor(Math.random() * 1e6)}, ${cast}, 'Faktura', ${nazev}, 'application/pdf', 'cekajici') RETURNING *
  `)[0];

  test('faktura z e-mailu se založí se zdrojem E-mail a DUZP, stejný soubor podruhé nic nezaloží', async () => {
    const r1 = await radekSchranky();
    const volani = [];
    const dodavatel = async (_sql, id) => { volani.push(id); };
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r1, PDF, { extract: async () => VYTEZENO, dodavatel }), 'naimportovano');
    const [f] = await sql`SELECT * FROM accounting_invoices WHERE number = 'DT-100'`;
    assert.deepEqual(volani, [f.id], 'nová faktura doplní dodavatele (ARES, firma v CRM)');
    assert.equal(f.source, 'email');
    assert.equal(f.currency, 'CZK');
    assert.equal(new Date(f.taxable_date).toISOString().slice(0, 10), '2026-11-30');
    assert.ok(f.attachment_path);

    const r2 = await radekSchranky();
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r2, PDF, { extract: async () => assert.fail('nemá se vytěžovat'), dodavatel }), 'duplicitni');
    assert.equal(volani.length, 1, 'stejný soubor podruhé dodavatele nedoplňuje');
    const [radek] = await sql`SELECT invoice_id FROM email_doklady WHERE id = ${r2.id}`;
    assert.equal(radek.invoice_id, f.id);
  });

  test('faktura ze schránky dostane cíl podle dodavatele (src/cil-prijate-faktury.js)', async () => {
    const [toneracek] = await sql`SELECT id FROM shops WHERE slug = 'toneracek'`;
    const zbozi = { ...VYTEZENO, number: 'DT-110', supplier: 'TOP Distribution s.r.o.', supplier_ico: null,
      supplier_dic: 'CZ01546449', notes: 'toner alternativní pro BROTHER' };
    const r1 = await radekSchranky('3', 'top.pdf');
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r1, Buffer.from('%PDF-1.4 top-zbozi'), { extract: async () => zbozi }), 'naimportovano');
    const leasing = { ...zbozi, number: 'DT-111', total_amount: 21175, notes: 'Operativní leasing osobního vozidla Audi Q7' };
    const r2 = await radekSchranky('4', 'leasing.pdf');
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r2, Buffer.from('%PDF-1.4 top-leasing'), { extract: async () => leasing }), 'naimportovano');
    const cile = Object.fromEntries((await sql`SELECT number, shop_id FROM accounting_invoices WHERE number IN ('DT-110', 'DT-111')`).map(f => [f.number, f.shop_id]));
    assert.deepEqual(cile, { 'DT-110': toneracek.id, 'DT-111': null });
  });

  test('doklad, který v One SEIL už je, odkáže na fakturu a doplní jí přílohu', async () => {
    const id = await zalozFakturu({ cislo: 'DT-200', priloha: false });
    const r = await radekSchranky();
    const vytezeno = { ...VYTEZENO, number: 'DT 200', supplier: 'WEDOS Internet a.s.', supplier_ico: '28115708', total_amount: 999 };
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r, PDF, { extract: async () => vytezeno }), 'v_systemu');
    assert.ok((await faktura(id)).attachment_path);
    assert.equal((await sql`SELECT count(*)::int AS n FROM accounting_invoices WHERE number LIKE 'DT%200'`)[0].n, 1);
  });

  test('zálohová faktura a jiné PDF se nezaloží', async () => {
    const r1 = await radekSchranky();
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r1, PDF, { extract: async () => ({ ...VYTEZENO, druh: 'zalohova_faktura' }) }), 'neni_doklad');
    const r2 = await radekSchranky();
    assert.equal(await m.schranka.zpracujPrilohu(sql, null, r2, Buffer.from('%PDF jine'), { extract: async () => ({ druh: 'jine', popis: 'Obchodní podmínky' }) }), 'neni_doklad');
    const [radek] = await sql`SELECT duvod FROM email_doklady WHERE id = ${r2.id}`;
    assert.match(radek.duvod, /Obchodní podmínky/);
    assert.equal((await sql`SELECT count(*)::int AS n FROM accounting_invoices WHERE source = 'email'`)[0].n, 0);
  });

  /** Náhradní klient IMAP: schránka se zprávami { uid, prilohy, struktura }. */
  function falesnaSchranka(zpravy, { uidValidity = 7n } = {}) {
    const stav = { zapis: false, stazeno: [] };
    return {
      stav,
      zpravy,
      vytvor: () => ({
        mailbox: null,
        async connect() {},
        async getMailboxLock(cesta, volby) {
          stav.zapis = !volby?.readOnly;
          this.mailbox = { uidValidity, uidNext: Math.max(0, ...zpravy.map(z => z.uid)) + 1 };
          return { release() {} };
        },
        async *fetch(rozsah, dotaz, volby) {
          assert.equal(volby?.uid, true);
          const od = Number(rozsah.split(':')[0]);
          const vybrane = zpravy.filter(z => z.uid >= od);
          for (const z of vybrane.length ? vybrane : zpravy.slice(-1)) {
            yield { uid: z.uid, envelope: { subject: z.predmet, from: [{ name: 'Meta', address: 'noreply@meta.test' }], messageId: `<${z.uid}@test>` },
              bodyStructure: z.struktura, internalDate: new Date('2026-12-01T08:00:00Z') };
          }
        },
        async download(uid, cast) {
          stav.stazeno.push(`${uid}/${cast}`);
          const z = zpravy.find(x => String(x.uid) === uid);
          return z ? { meta: {}, content: Readable.from([z.obsah ?? PDF]) } : {};
        },
        async logout() {},
        close() {},
      }),
    };
  }

  test('schránka: první kontrola jen zapíše stav, pak se načtou nové e-maily jen pro čtení', async () => {
    const pdfZprava = (uid, obsah) => ({ uid, predmet: 'Faktura', obsah, struktura: { type: 'multipart/mixed', childNodes: [
      { part: '1', type: 'text/plain' },
      { part: '2', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: `f${uid}.pdf` } },
    ] } });
    const schranka = falesnaSchranka([pdfZprava(10)]);
    const extract = async () => ({ ...VYTEZENO, number: 'DT-300' });

    const prvni = await m.schranka.tikSchranky(null, { sql, imap: schranka.vytvor, extract, notify: async () => ({}) });
    assert.equal(prvni.vychozi, true);
    assert.equal((await sql`SELECT count(*)::int AS n FROM email_doklady`)[0].n, 0, 'starý e-mail se nenačte');

    schranka.zpravy.push(pdfZprava(11, Buffer.from('%PDF-1.4 jedenact')));
    schranka.zpravy.push({ uid: 12, predmet: 'Vaše faktura je připravena', struktura: { type: 'text/html' } });
    const oznameni = [];
    const druha = await m.schranka.tikSchranky(null, { sql, imap: schranka.vytvor, extract, notify: async (z) => { oznameni.push(z); return {}; } });
    assert.equal(druha.naimportovano, 1);
    assert.equal(schranka.stav.zapis, false, 'složka otevřená jen pro čtení');
    assert.deepEqual(schranka.stav.stazeno, ['11/2']);
    const radky = await sql`SELECT uid, stav FROM email_doklady ORDER BY uid`;
    assert.deepEqual(radky.map(r => [Number(r.uid), r.stav]), [[11, 'naimportovano'], [12, 'bez_prilohy']]);
    const [firma] = await sql`SELECT schranka_posledni_uid FROM company_settings WHERE id = ${firmaId}`;
    assert.equal(Number(firma.schranka_posledni_uid), 12);
    assert.equal(oznameni.length, 1);

    // Třetí kontrola bez nových e-mailů nic nestáhne.
    const treti = await m.schranka.tikSchranky(null, { sql, imap: schranka.vytvor, extract, notify: async () => ({}) });
    assert.equal(treti.novych, 0);
    assert.deepEqual(schranka.stav.stazeno, ['11/2']);
  });

  test('chyba vytěžení se zapíše a zkusí znovu, Zkusit znovu vrátí přílohu do fronty', async () => {
    const r = await radekSchranky();
    const schranka = falesnaSchranka([{ uid: Number(r.uid), struktura: { type: 'text/plain' } }], { uidValidity: 1n });
    await sql`UPDATE company_settings SET schranka_uidvalidity = 1, schranka_posledni_uid = ${Number(r.uid)} WHERE id = ${firmaId}`;
    const vysledek = await m.schranka.tikSchranky(null, { sql, imap: schranka.vytvor, extract: async () => { throw new Error('API nedostupné'); }, notify: async () => ({}) });
    assert.equal(vysledek.chyby, 1);
    let [radek] = await sql`SELECT stav, pokusy, duvod FROM email_doklady WHERE id = ${r.id}`;
    assert.deepEqual({ ...radek }, { stav: 'chyba', pokusy: 1, duvod: 'API nedostupné' });

    assert.equal(await m.schranka.zkusitZnovu(sql, r.id), true);
    [radek] = await sql`SELECT stav, pokusy FROM email_doklady WHERE id = ${r.id}`;
    assert.deepEqual({ ...radek }, { stav: 'cekajici', pokusy: 0 });
  });

  test('stránky: schránka, Nastavení firmy a detail faktury se vykreslí', async (t) => {
    globalThis.fetch = puvodniFetch;
    const zdravi = await fetch(`${BASE}/health`).catch(() => null);
    if (!zdravi?.ok) return t.skip(`server neběží na ${BASE}`);
    const [uzivatel] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin)
      VALUES (${`ds-${randomBytes(4).toString('hex')}@example.invalid`}, 'x', TRUE, TRUE) RETURNING id
    `;
    const { sid, cookie } = await prihlas(sql, uzivatel.id);
    try {
      const r = await radekSchranky();
      await sql`UPDATE email_doklady SET stav = 'neni_doklad', duvod = 'Nevypadá jako faktura <b>x</b>' WHERE id = ${r.id}`;
      const { get } = pozadavky(cookie);
      const schranka = await (await get('/ucetnictvi/prijate-faktury/schranka')).text();
      assert.match(schranka, /Doklady ze schránky/);
      assert.match(schranka, /Není faktura/);
      assert.match(schranka, /&lt;b&gt;x&lt;\/b&gt;/, 'důvod je escapovaný');

      const nastaveni = await (await get('/nastaveni/firma?tab=disk')).text();
      assert.match(nastaveni, /Nahrávání faktur z One SEIL na Disk/);
      assert.match(nastaveni, /Schránka pro přijaté faktury/);

      const id = await zalozFakturu({ cislo: 'DT-400' });
      await sql`UPDATE accounting_invoices SET gdrive_nahravani_pokusy = ${m.MAX_POKUSU}, gdrive_nahravani_chyba = 'Disk je plný' WHERE id = ${id}`;
      // Detail má v adrese veřejné ID, GET se starým id jen přesměruje (src/verejne-adresy.js).
      const detail = await get(await verejna(sql, `/ucetnictvi/prijate-faktury/${id}`));
      const html = await detail.text();
      assert.equal(detail.status, 200);
      // Server má vlastní nastavení prostředí: stav nahrání ukáže jen s gdrive_nahravat_od v databázi.
      assert.match(html, /Na Google Disk se nenahrála: Disk je plný/);
      assert.match(html, /disk-znovu/);
    } finally {
      await sql`DELETE FROM session WHERE sid = ${sid}`;
      await sql`DELETE FROM users WHERE id = ${uzivatel.id}`;
    }
  });
});
