// Servírování příloh dokladů. Adresář data/media je od migrace na neveřejnou
// cestu dosažitelný jen přihlášeným, přesto tu zůstávají dvě různé cesty:
//
//   /ucetnictvi/uctenky/:id/soubor,
//   /ucetnictvi/prijate-faktury/:id/soubor – doklad účtenky a faktury podle
//                                záznamu, právo na Účtenky / Přijaté faktury
//                                (Doklad o odměně pletařky navíc Odměny pletařkám)
//   /doklady/priloha/:id       – přílohy záznamů (attachments), rozhoduje vlastník
//   /media/:nazev              – jen profilové fotky (users.photo), kdokoli přihlášený
//
// V adrese je veřejné ID záznamu (src/verejne-adresy.js), ne jméno souboru
// ani pořadové číslo. Stará adresa /doklady/soubor/:filename jen přesměruje
// na doklad záznamu; soubor, který k účtence ani faktuře nepatří, nevydá.
//
// Rozdíl mezi doklady a přílohami je záměrný. U účtenky je jedno, který
// z účetních si ji otevře. U výplatní pásky ne – rozhoduje se podle záznamu
// v databázi.

import { vidiUkol } from '../ukoly.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { MEDIA_DIR, mimeForFile, rozhodniStazeniPrilohy } from '../attachments.js';
import { getDb } from '../db.js';
import { isAllowed, matchAccessItem } from '../access.js';
import { vazbaUctenkySql } from '../doklad-odmeny.js';
import { poptavkaViditelna, vidiPoptavkyBezOmezeni } from '../poptavky.js';

// Co prohlížeč umí bezpečně ukázat. Zbytek se nabídne ke stažení – XML ani
// ZIP nemá smysl otevírat inline a u HTML/SVG by to byl zbytečný risk.
const NAHLED_MIME = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif',
]);

/**
 * Content-Disposition podle RFC 6266. Do hlavičky nesmí projít nic mimo
 * ASCII – „Výplatní_páska_Trojek_Lukáš.pdf" jinak shodí odpověď na
 * ERR_INVALID_CHAR. Proto ASCII náhrada pro staré klienty a filename*
 * s původním názvem pro ty ostatní.
 */
function disposition(typ, name) {
  const cely = String(name).replace(/[\r\n"\\]/g, '');
  const ascii = cely.replace(/[^\x20-\x7E]/g, '_') || 'soubor';
  return `${typ}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cely)}`;
}

/**
 * Pošle soubor z disku (`full`), nebo z paměti (`buf`: přeuložená předloha
 * pro API pletařek, src/routes/eshop-api.js) se stejnými hlavičkami: typ,
 * délka, jméno (inline jen typy z NAHLED_MIME), nosniff a soukromá cache.
 */
export function posliSoubor(reply, { full, buf = null, name, mime, download, cache = 'private, max-age=3600' }) {
  const inline = !download && NAHLED_MIME.has(mime);
  reply.header('Content-Type', mime);
  reply.header('Content-Length', buf ? buf.length : statSync(full).size);
  reply.header('Content-Disposition', disposition(inline ? 'inline' : 'attachment', name));
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cache-Control', cache);
  return reply.send(buf ?? createReadStream(full));
}

// Adresa detailu záznamu, pod kterou je jeho doklad (…/:id/soubor).
const DOKLADY = Object.freeze({
  uctenka: '/ucetnictvi/uctenky',
  faktura: '/ucetnictvi/prijate-faktury',
});

/**
 * Pošle doklad záznamu. Adresa po nahrání nového dokladu zůstává stejná
 * (jméno souboru v ní není), proto místo hodinové cache ETag podle souboru
 * a no-cache: prohlížeč se zeptá a nezměněný doklad dostane jako 304.
 *
 * Doklad o odměně pletařky, i zrušený, nese její datum narození a adresu:
 * bez práva na Odměny pletařkám jako by nebyl.
 */
async function posliDoklad(sql, druh, request, reply) {
  const [r] = druh === 'faktura'
    ? await sql`SELECT attachment_path FROM accounting_invoices WHERE id = ${String(request.params.id)} AND type = 'received'`
    : await sql`
        SELECT attachment_path, ${vazbaUctenkySql(sql, sql`receipts.id`)} AS vazba_odmeny
          FROM receipts WHERE id = ${/^\d{1,10}$/.test(request.params.id) ? Number(request.params.id) : 0}`;
  if (!r?.attachment_path) return reply.code(404).send('Soubor nenalezen.');
  if (r.vazba_odmeny === 'nas' && !isAllowed(request.user, 'ucetnictvi.odmeny-pletarek')) return reply.code(404).send('Soubor nenalezen.');

  const name = path.basename(String(r.attachment_path));
  const full = path.join(MEDIA_DIR, name);
  if (!existsSync(full)) return reply.code(404).send('Soubor nenalezen.');

  return posliSeZnackou(request, reply, full, name);
}

/**
 * Soubor pod adresou, která se při výměně souboru nemění (doklad záznamu,
 * profilová fotka): ETag podle jména, velikosti a času souboru a no-cache,
 * nezměněný soubor dostane prohlížeč jako 304.
 */
function posliSeZnackou(request, reply, full, name) {
  const st = statSync(full);
  const etag = `"${createHash('sha1').update(`${name}:${st.size}:${st.mtimeMs}`).digest('base64url').slice(0, 22)}"`;
  reply.header('ETag', etag);
  if (request.headers['if-none-match'] === etag) {
    return reply.code(304).header('Cache-Control', 'private, no-cache').send();
  }
  return posliSoubor(reply, {
    full, name, mime: mimeForFile(name), download: request.query.download === '1', cache: 'private, no-cache',
  });
}

export default async function documentsRoutes(fastify) {
  const sql = getDb();

  // Profilové fotky (topbar, menu, Tým, Přístupy). Dřív tu byl statický
  // adresář data/media celý, takže kdo znal jméno souboru, stáhl i cizí
  // výplatní pásku nebo doklad; teď jen soubor, který je fotkou uživatele.
  fastify.get('/media/:nazev', async (request, reply) => {
    if (!request.user) return reply.code(401).send('Unauthorized');
    const name = String(request.params.nazev ?? '');
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return reply.code(404).send('Soubor nenalezen.');
    const [u] = await sql`SELECT 1 AS ok FROM users WHERE photo = ${name} LIMIT 1`;
    const full = path.join(MEDIA_DIR, name);
    if (!u || !existsSync(full)) return reply.code(404).send('Soubor nenalezen.');
    return posliSeZnackou(request, reply, full, name);
  });

  fastify.get('/ucetnictvi/uctenky/:id/soubor', (request, reply) => posliDoklad(sql, 'uctenka', request, reply));
  fastify.get('/ucetnictvi/prijate-faktury/:id/soubor', (request, reply) => posliDoklad(sql, 'faktura', request, reply));

  // Stará adresa podle jména souboru (záložky, otevřené stránky): přesměruje
  // na doklad záznamu, jen když na něj má člověk právo – jinak by z adresy
  // vyčetl veřejné ID záznamu, který nevidí. Omezenému na e-shopy hlídá
  // strážce rozsahu (souborDokladu v src/rozsah-eshopu.js) ještě před tím.
  fastify.get('/doklady/soubor/:filename', async (request, reply) => {
    if (!request.user) return reply.code(401).send('Unauthorized');

    const name = path.basename(request.params.filename || '');
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return reply.code(400).send('Neplatný název souboru.');

    const [r] = await sql`
      SELECT * FROM (
        SELECT 1 AS poradi, 'uctenka' AS druh, id::text AS id FROM receipts WHERE attachment_path = ${name}
        UNION ALL
        SELECT 2, 'faktura', id FROM accounting_invoices WHERE type = 'received' AND attachment_path = ${name}
      ) x ORDER BY poradi LIMIT 1`;
    const cil = r && `${DOKLADY[r.druh]}/${r.id}/soubor`;
    if (!cil || !isAllowed(request.user, matchAccessItem(cil))) return reply.code(404).send('Soubor nenalezen.');

    // Staré id v adrese přepíše na veřejné ID onSend (src/verejne-adresy.js).
    const i = request.url.indexOf('?');
    return reply.redirect(cil + (i === -1 ? '' : request.url.slice(i)), 302);
  });

  // Přílohy záznamů – mzdy, platby, osobní dokumenty, rozpisy prací, úkoly,
  // poptávky, ukázky práce pletařek a nákupní doklady. Kdo smí co, rozhoduje tabulka pravidel
  // podle sloupce vlastníka (rozhodniStazeniPrilohy v src/attachments.js); tady
  // zůstává jen rozsah poptávky, který potřebuje databázi.
  fastify.get('/doklady/priloha/:id', async (request, reply) => {
    if (!request.user) return reply.code(401).send('Unauthorized');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) return reply.code(400).send('Neplatné ID přílohy.');

    // Všechny sloupce vlastníka z tabulky pravidel: bez svého sloupce by
    // příloha neměla známého vlastníka a nevydala by se nikomu. owner_id je
    // uživatel osobního záznamu (rozpis práce, mzda, platba, dokument),
    // nakupni_druh druh nákupního dokladu (právo podle něj).
    const [row] = await sql`
      SELECT a.path, a.mime, a.original_name,
             a.work_report_id, a.payroll_run_id, a.payroll_item_id, a.document_id, a.task_id, a.poptavka_id,
             a.pletarka_id, a.nakupni_doklad_id,
             COALESCE(wr.user_id, pr.user_id, pi.user_id, d.user_id) AS owner_id,
             nd.druh AS nakupni_druh
        FROM attachments a
        LEFT JOIN hr_work_reports  wr ON wr.id = a.work_report_id
        LEFT JOIN hr_payroll_runs  pr ON pr.id = a.payroll_run_id
        LEFT JOIN hr_payroll_items pi ON pi.id = a.payroll_item_id
        LEFT JOIN hr_documents     d  ON d.id  = a.document_id
        LEFT JOIN nakupni_doklady  nd ON nd.id = a.nakupni_doklad_id
       WHERE a.id = ${id}
    `;
    if (!row) return reply.code(404).send('Příloha nenalezena.');

    const odepri = (kod, duvod, uroven = 'info') => {
      request.log[uroven]({ prilohaId: id, userId: request.user.id }, duvod);
      return reply.code(kod).send(kod === 404 ? 'Příloha nenalezena.' : 'K této příloze nemáte přístup.');
    };
    const rozhodnuti = rozhodniStazeniPrilohy(request.user, row);
    if (rozhodnuti.stav === 'rozsah-poptavky') {
      // Jen poptávka, kterou smí vidět (svůj systém, nebo ji vyřizuje).
      // Příloha cizí poptávky je nenalezená jako detail poptávky: id příloh
      // jdou po sobě a dají se zkoušet, 403 by prozradilo, že tu cizí je.
      const vidi = vidiPoptavkyBezOmezeni(request.user)
        || await poptavkaViditelna(sql, request.user, rozhodnuti.poptavkaId);
      if (!vidi) return odepri(404, 'příloha poptávky mimo rozsah uživatele');
    } else if (rozhodnuti.stav === 'rozsah-ukolu') {
      // Příloha cizího úkolu je nenalezená jako detail úkolu (src/ukoly.js).
      if (!(await vidiUkol(sql, request.user, rozhodnuti.ukolId))) return odepri(404, 'příloha úkolu mimo rozsah uživatele');
    } else if (rozhodnuti.stav !== 'povolit') {
      return odepri(rozhodnuti.kod ?? 404, rozhodnuti.duvod, rozhodnuti.uroven);
    }

    const name = path.basename(String(row.path));
    const full = path.join(MEDIA_DIR, name);
    if (!existsSync(full)) return reply.code(404).send('Soubor nenalezen.');

    return posliSoubor(reply, {
      full,
      // Ke stažení pod původním názvem – „Výplatnice_mezd 06.pdf" řekne víc
      // než „paska_1755640000000.pdf".
      name: row.original_name || name,
      mime: row.mime || mimeForFile(name),
      download: request.query.download === '1',
    });
  });
}
