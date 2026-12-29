// Přijaté faktury z One SEIL na Google Disk: druhý směr k importu z Disku
// (src/gdrive-import.js). Soubor jde do <kořen>/<rok>/<měsíc>/Přijaté faktury podle
// DUZP, bez DUZP podle data vystavení; chybějící složky se založí ve tvaru sousedních.
//
// Co se nahrává: přijatá faktura s přílohou, která na Disku ještě není a vznikla po
// připojení Google účtu (company_settings.gdrive_nahravat_od), tedy ruční zadání,
// doklad ze schránky invoice@ i příloha doplněná později. Starší faktury ne: řada
// z nich na Disku je, jen bez vazby, a vznikly by kopie. Faktura z Disku se nenahrává,
// její soubor tam je. Vyúčtování odměny pletařky počká, až bude zaplacené: dokud není,
// jde zrušit a v archivu pro účetní by zůstal doklad, který neplatí.
//
// Vyměněná příloha u souboru, který nahrál One SEIL, jde na Disk jako nová verze téhož
// souboru. Soubory, které na Disk dal člověk, One SEIL nepřepisuje. Smazaná faktura
// nechá soubor na Disku, Disk je archiv pro účetní.
//
// Zpětná vazba do importu: ID souboru se vyhradí předem (files.generateIds) a řádek
// gdrive_soubory se zapíše jako 'naimportovano' dřív, než soubor na Disku vznikne.
// Kontrola Disku ho tak nikdy nevezme jako nový doklad, a opakovaný pokus po výpadku
// nahraje soubor se stejným ID, takže kopie nevznikne.

import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { getDb } from './db.js';
import { MEDIA_DIR, attachmentMissing, mimeForFile } from './attachments.js';
import { sendPushToAll } from './push.js';
import { maKlienta, cilovaSlozka, vyhradId, nahrajNovy, nahrajVerzi, nazevSouboru, ZapisError } from './gdrive-zapis.js';
import { vazbaFaktury } from './doklad-odmeny.js';
import { vyplacenoSql } from './pletarky-vyplata.js';

/** Po tolika neúspěšných pokusech se faktura nechá být, dál jen tlačítkem na detailu. */
export const MAX_POKUSU = 6;
/** Pauza po neúspěšném pokusu o tutéž fakturu. */
const PAUZA_MS = 15 * 60_000;
/** Faktur za jeden běh; zbytek příště. */
const ZA_BEH = 20;

/** Faktury, které mají jít na Disk (nový soubor nebo nová verze). */
export function fakturyKNahrani(sql, { now = new Date(), limit = ZA_BEH } = {}) {
  return sql`
    SELECT id, number, supplier, attachment_path, attachment_mime,
           gdrive_file_id, gdrive_nove_id, gdrive_nahravani_pokusy,
           to_char(COALESCE(taxable_date, issue_date), 'YYYY-MM') AS mesic
    FROM accounting_invoices
    WHERE type = 'received' AND attachment_path IS NOT NULL
      AND attachment_path IS DISTINCT FROM gdrive_nahrany_soubor
      AND (
        (gdrive_file_id IS NULL
          AND created_at >= (SELECT gdrive_nahravat_od FROM company_settings WHERE gdrive_nahravat_od IS NOT NULL LIMIT 1))
        OR (gdrive_file_id IS NOT NULL AND gdrive_nahrany_soubor IS NOT NULL)
      )
      AND NOT EXISTS (SELECT 1 FROM pletarky_odmeny odm
                       WHERE odm.invoice_id = accounting_invoices.id AND odm.druh = 'vyuctovani' AND ${vyplacenoSql(sql)} IS NULL)
      AND gdrive_nahravani_pokusy < ${MAX_POKUSU}
      AND (gdrive_nahravani_pokusy = 0 OR gdrive_nahravani_pokus IS NULL
           OR gdrive_nahravani_pokus < ${new Date(now.getTime() - PAUZA_MS)})
    ORDER BY created_at
    LIMIT ${limit}
  `;
}

/**
 * Stav nahrání jedné faktury pro detail: null (na Disk nepatří), 'nahrano',
 * 'ceka', 'chyba' (vzdáno po MAX_POKUSU) nebo 'po-zaplaceni' (vyúčtování odměny
 * pletařky, které ještě zaplacené není; `vazba_odmeny` viz src/doklad-odmeny.js).
 */
export function stavNahrani(faktura, firma) {
  if (faktura.type !== 'received' || !faktura.attachment_path) return null;
  if (faktura.gdrive_file_id && (!faktura.gdrive_nahrany_soubor || faktura.gdrive_nahrany_soubor === faktura.attachment_path)) return 'nahrano';
  const patri = faktura.gdrive_file_id
    || (firma?.gdrive_nahravat_od && new Date(faktura.created_at) >= new Date(firma.gdrive_nahravat_od));
  if (!patri) return null;
  if (faktura.vazba_odmeny === 'nas' && faktura.status !== 'Zaplacena') return faktura.status === 'Storno' ? null : 'po-zaplaceni';
  return faktura.gdrive_nahravani_pokusy >= MAX_POKUSU ? 'chyba' : 'ceka';
}

async function nahrajFakturu(sql, f, { root, pamet }) {
  if (attachmentMissing(f.attachment_path)) {
    const nase = await vazbaFaktury(sql, f.id) === 'nas';
    throw new ZapisError(`Soubor přílohy na serveru chybí. ${nase ? 'PDF jde vytvořit znovu v Účetnictví → Odměny pletařkám.' : 'Nahrajte ho na detailu faktury znovu.'}`, { trvala: true });
  }
  const buf = await readFile(path.join(MEDIA_DIR, f.attachment_path));
  const mime = f.attachment_mime || mimeForFile(f.attachment_path);
  const hotovo = (noveId = null) => sql`
    UPDATE accounting_invoices SET
      gdrive_file_id = COALESCE(${noveId}::text, gdrive_file_id),
      gdrive_nove_id = CASE WHEN ${noveId}::text IS NULL THEN gdrive_nove_id END,
      gdrive_nahrany_soubor = ${f.attachment_path}, gdrive_nahravani_pokusy = 0,
      gdrive_nahravani_chyba = '', gdrive_nahravani_pokus = NOW()
    WHERE id = ${f.id}
  `;

  if (f.gdrive_file_id) {
    await nahrajVerzi(sql, { fileId: f.gdrive_file_id, mime, buf });
    await hotovo();
    return 'verze';
  }

  const [rok, mesic] = String(f.mesic).split('-').map(Number);
  if (!rok || !mesic) throw new ZapisError('Faktura nemá datum, nejde určit měsíc na Disku.', { trvala: true });
  const cil = await cilovaSlozka(sql, root, rok, mesic, pamet);

  let id = f.gdrive_nove_id;
  if (!id) {
    id = await vyhradId(sql);
    await sql`UPDATE accounting_invoices SET gdrive_nove_id = ${id} WHERE id = ${f.id}`;
  }
  const nazev = nazevSouboru(f, mime);
  // Řádek dřív než soubor: kontrola Disku pak soubor nevezme jako nový doklad.
  await sql`
    INSERT INTO gdrive_soubory (file_id, nazev, slozka, stav, invoice_id, posledni_pokus)
    VALUES (${id}, ${nazev}, ${cil.cesta}, 'naimportovano', ${f.id}, NOW())
    ON CONFLICT (file_id) DO UPDATE SET
      nazev = EXCLUDED.nazev, slozka = EXCLUDED.slozka, stav = 'naimportovano',
      invoice_id = EXCLUDED.invoice_id, chyba = '', updated_at = NOW()
  `;
  try {
    await nahrajNovy(sql, { id, nazev, mime, parentId: cil.id, buf });
  } catch (err) {
    if (err.noveId) await sql`UPDATE accounting_invoices SET gdrive_nove_id = NULL WHERE id = ${f.id}`;
    throw err;
  }
  await hotovo(id);
  return 'novy';
}

let bezi = false;

/**
 * Jeden běh fronty. Vrací { nahrano, chyby } pro test a log, null když neběžel
 * (bez klienta OAuth, bez připojeného účtu nebo složky, předchozí běh ještě jede).
 */
export async function tikNahravani(log, { sql = getDb(), now = new Date(), notify = sendPushToAll } = {}) {
  if (bezi || !maKlienta()) return null;
  bezi = true;
  try {
    const [firma] = await sql`SELECT id, gdrive_root_folder_id, gdrive_oauth_token_enc, gdrive_zapis_chyba FROM company_settings LIMIT 1`;
    if (!firma?.gdrive_oauth_token_enc || !firma.gdrive_root_folder_id) return null;

    const fronta = await fakturyKNahrani(sql, { now });
    let nahrano = 0;
    let chyby = 0;
    const vzdane = [];
    const pamet = new Map();
    for (const f of fronta) {
      try {
        await nahrajFakturu(sql, f, { root: firma.gdrive_root_folder_id, pamet });
        nahrano++;
      } catch (err) {
        chyby++;
        // Neplatné přihlášení se týká všech faktur: pokusy se nepočítají, čeká se na nové připojení.
        if (err.odpojeno) {
          await sql`UPDATE company_settings SET gdrive_zapis_chyba = ${err.message} WHERE id = ${firma.id}`;
          if (!firma.gdrive_zapis_chyba) {
            await notify({ title: 'Nahrávání faktur na Google Disk stojí', body: err.message, url: '/nastaveni/firma?tab=disk' }, 'gdrive_import');
          }
          log?.warn?.({ err }, 'Google Disk: zápis bez platného přihlášení');
          return { nahrano, chyby };
        }
        log?.error?.({ err, invoiceId: f.id, detail: err.detail }, 'Nahrání faktury na Google Disk selhalo');
        const pokusy = err.trvala ? MAX_POKUSU : f.gdrive_nahravani_pokusy + 1;
        await sql`
          UPDATE accounting_invoices SET gdrive_nahravani_pokusy = ${pokusy},
            gdrive_nahravani_chyba = ${err.message || 'Neznámá chyba'}, gdrive_nahravani_pokus = NOW()
          WHERE id = ${f.id}
        `;
        if (pokusy >= MAX_POKUSU) vzdane.push(`${f.supplier} ${f.number}`.trim());
      }
    }

    if (nahrano && firma.gdrive_zapis_chyba) {
      await sql`UPDATE company_settings SET gdrive_zapis_chyba = '' WHERE id = ${firma.id}`;
    }
    if (vzdane.length) {
      await notify({ title: 'Fakturu se nepodařilo nahrát na Google Disk', body: vzdane.join(', '), url: '/ucetnictvi/prijate-faktury' }, 'gdrive_import');
    }
    return { nahrano, chyby };
  } finally {
    bezi = false;
  }
}

let naplanovano = null;

/** Nahrání brzy po uložení faktury, ne až s dalším pravidelným během. */
export function nahratBrzy(log) {
  if (naplanovano || !maKlienta()) return;
  naplanovano = setTimeout(() => {
    naplanovano = null;
    tikNahravani(log).catch(err => log?.error?.({ err }, 'gdrive upload tick error'));
  }, 3_000);
  naplanovano.unref?.();
}

export function startNahravaniScheduler(log) {
  const tik = () => tikNahravani(log).catch(err => log?.error?.({ err }, 'gdrive upload tick error'));
  setTimeout(tik, 90_000);
  setInterval(tik, 2 * 60_000);
}
