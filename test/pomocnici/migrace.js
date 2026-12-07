// Pomocníci pro testy migrací, které pouštějí obsah starší migrace nad
// dnešní databází v transakci (vTransakci s rollbackem na konci).

import { ATTACHMENT_OWNERS } from '../../src/attachments.js';

/**
 * Smaže řádky příloh vlastníků, které starší migrace nezná. Migrace 058
 * a 065 přepisují CHECK attachments_jeden_vlastnik na svůj výčet sloupců
 * a řádky pozdějších vlastníků (pletařka z 065, nákupní doklad z 068) by
 * jejich CHECK odmítl. `znami` jsou sloupce vlastníků v CHECKu té
 * migrace; volá se v transakci testu, rollback řádky vrátí. Sloupec, který
 * v databázi ještě není, se přeskočí.
 */
export async function bezPrilohMimo(tx, znami) {
  const cizi = Object.values(ATTACHMENT_OWNERS).filter((s) => !znami.includes(s));
  if (!cizi.length) return;
  const sloupce = await tx`
    SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'attachments' AND column_name = ANY(${cizi})`;
  for (const { column_name: sloupec } of sloupce) {
    await tx`DELETE FROM attachments WHERE ${tx(sloupec)} IS NOT NULL`;
  }
}
