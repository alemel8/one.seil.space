// Fotky hotového kusu pro testy, které zkoušejí něco jiného než jejich nahrání (to
// hlídá test/pletarky-kus.test.js): řádek přílohy a soubor na disku rovnou, bez
// převodu.
//
//   const fotky = fotkyKTestu(sql);
//   const f = await fotky.pridej(o, 'stitek');     // o = id oslovení
//   assert.ok(fotky.naDisku(f));
//   after(() => fotky.uklid());                    // soubory; řádky smaže poptávka

import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { MEDIA_DIR, deleteAttachment, saveAttachment } from '../../src/attachments.js';
import { FOTKY_KUSU } from '../../src/pletarky-postup.js';

export function fotkyKTestu(sql) {
  const ulozene = [];

  /** Fotka kusu nebo štítku k zakázce oslovení: { id, public_id, path }. */
  async function pridej(osloveniId, druh = 'kus') {
    const buf = Buffer.from(crypto.randomUUID());
    const soubor = await saveAttachment(buf, 'image/jpeg', `poptavka-${crypto.randomBytes(8).toString('hex')}`, { archive: true });
    ulozene.push(soubor.filename);
    const [f] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, sha256, category, sort_order, poptavka_id, osloveni_id)
      SELECT ${soubor.filename}, 'fotka.jpg', ${soubor.mime}, ${soubor.size}, ${crypto.createHash('sha256').update(buf).digest('hex')},
             ${FOTKY_KUSU[druh].kategorie}, ${ulozene.length}, o.poptavka_id, o.id
        FROM poptavky_pletarky o WHERE o.id = ${osloveniId}
      RETURNING id, public_id, path
    `;
    return f;
  }

  return {
    pridej,
    naDisku: (f) => existsSync(path.join(MEDIA_DIR, f.path)),
    /** Má na fotku pořád ukazovat řádek? */
    vDatabazi: async (f) => (await sql`SELECT 1 FROM attachments WHERE id = ${f.id}`).length > 0,
    uklid: async () => { for (const soubor of ulozene) await deleteAttachment(soubor); },
  };
}
