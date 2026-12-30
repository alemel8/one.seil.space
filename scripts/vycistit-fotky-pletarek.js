/**
 * Uloží fotky pletařek znovu bez polohy a údajů o telefonu.
 *
 * Fotky z registrací a ty, které obsluha nahrála ke kartě pletařky, se dřív
 * ukládaly tak, jak přišly. Fotka z telefonu v sobě mívá místo, kde vznikla,
 * u pletařky tedy nejspíš její byt. Nové fotky se už převádějí
 * (src/pletarky-fotky.js), tenhle skript stejným převodem dorovná ty staré.
 *
 * Bez `--zapsat` jen spočítá, kolika fotek se to týká. Nic jiného než počty
 * a id příloh nevypisuje.
 *
 *   node scripts/vycistit-fotky-pletarek.js
 *   node scripts/vycistit-fotky-pletarek.js --zapsat
 *
 * V produkčním kontejneru bez --env-file (proměnné vkládá Coolify).
 *
 * Fotku, ve které metadata nejsou, nechá být, takže se dá pustit znovu. Každá
 * jde zvlášť: nový soubor se zapíše a přečte zpátky, pak se na něj přepíše
 * záznam, a teprve potom se smaže původní soubor (jiný záznam na něj ukazovat
 * nemůže, cesta je v attachments jedinečná).
 * Co převést nejde, zůstane beze změny a vypíše se.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MEDIA_DIR, deleteAttachment, loadSharp, saveAttachment } from '../src/attachments.js';
import { prevedFotku } from '../src/pletarky-fotky.js';

const soubor = (cesta) => path.join(MEDIA_DIR, path.basename(cesta));
const maMetadata = (m) => Boolean(m.exif || m.xmp || m.iptc);

/** Vrací počty: fotek, sMetadaty, ulozeno, chybi (soubor není na disku) a nejde (id příloh, které převést nejde). */
export async function vycistitFotky(sql, { zapsat = false } = {}) {
  const sharp = await loadSharp();
  if (!sharp) throw new Error('Chybí knihovna sharp, fotky nejde přečíst.');
  const radky = await sql`
    SELECT id, path, original_name FROM attachments WHERE pletarka_id IS NOT NULL AND mime LIKE 'image/%' ORDER BY id`;
  const v = { fotek: radky.length, sMetadaty: 0, ulozeno: 0, chybi: 0, nejde: [] };
  for (const r of radky) {
    let puvodni;
    try {
      puvodni = await readFile(soubor(r.path));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      v.chybi += 1;
      continue;
    }
    let ma;
    try {
      ma = maMetadata(await sharp(puvodni).metadata());
    } catch {
      v.nejde.push(Number(r.id));
      continue;
    }
    if (!ma) continue;
    v.sMetadaty += 1;
    if (!zapsat) continue;

    const { buf } = await prevedFotku(puvodni);
    if (!buf) { v.nejde.push(Number(r.id)); continue; }
    // archive: už převedenou fotku znovu nezmenšovat.
    const novy = await saveAttachment(buf, 'image/jpeg', 'pletarka-fotka', { archive: true });
    const zpatky = await readFile(soubor(novy.filename));
    if (!zpatky.equals(buf) || maMetadata(await sharp(zpatky).metadata())) {
      await deleteAttachment(novy.filename);
      v.nejde.push(Number(r.id));
      continue;
    }
    const zmeneno = await sql`
      UPDATE attachments
         SET path = ${novy.filename}, mime = 'image/jpeg', size = ${buf.length}, sha256 = ${createHash('sha256').update(buf).digest('hex')},
             original_name = ${r.original_name.replace(/\.(png|webp|jpe?g)$/i, '.jpg')}
       WHERE id = ${r.id} AND path = ${r.path} RETURNING id`;
    if (!zmeneno.length) { await deleteAttachment(novy.filename); continue; }   // mezitím ji někdo smazal
    v.ulozeno += 1;
    await deleteAttachment(r.path);
  }
  return v;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { getDb, closeAll } = await import('../src/db.js');
  const zapsat = process.argv.includes('--zapsat');
  try {
    const v = await vycistitFotky(getDb(), { zapsat });
    console.log(`Fotek pletařek: ${v.fotek}, z toho s polohou nebo údaji o telefonu: ${v.sMetadaty}.`);
    if (v.chybi) console.log(`Soubor na disku chybí: ${v.chybi}.`);
    if (v.nejde.length) console.log(`Nejde převést, zůstaly beze změny (id příloh): ${v.nejde.join(', ')}.`);
    console.log(zapsat ? `Uloženo znovu bez nich: ${v.ulozeno}.` : 'Nic se nezměnilo. Uložit je znovu: přidejte --zapsat.');
    if (v.nejde.length) process.exitCode = 1;
  } finally {
    await closeAll();
  }
}
