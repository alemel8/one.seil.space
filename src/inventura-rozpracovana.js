// Rozpracovaná inventura (migrace 103): napočítané kusy uložené průběžně po
// kartách. Zásobu nemění, to až zauctuj(), které celou rozpracovanou
// inventuru předá jádru skladu (S.inventura) a ve stejné transakci smaže.
// Jedna společná pro všechny, poslední uložení karty platí.
//
// Pořadí zámků: řádky rozpracované inventury → karty (jako u ukládání, kde
// cizí klíč zamyká kartu až po řádku).

import * as S from './sklad.js';

/** Značka stavu karty (S.znackyKaret): počet pohybů, jejich součet, otisk rezervací. */
export const VZOR_ZNACKY = /^\d{1,10}\.-?\d{1,10}\.[0-9a-f]{12}$/;

/** Kolik bylo na skladě, když se karta počítala. */
const naSkladePriPocitani = (znacka) => Number(znacka.split('.')[1]);

/**
 * Uložené karty: Map id karty → { napocitano, odeslane, znacka (aktuální),
 * naSklade, puvodne (na skladě při počítání), zmeneno, rozdil, kdo, kdy }.
 * Rozdíl počítá stejně jako zaúčtování: až po odepsání odeslaných balíků.
 */
export async function nactiRozpracovanou(db) {
  const radky = await db`
    SELECT i.sklad_polozka_id AS id, i.napocitano, i.znacka, i.odeslane::text[] AS odeslane, i.updated_at,
           trim(concat_ws(' ', u.first_name, u.last_name)) AS kdo,
           COALESCE((SELECT SUM(r.mnozstvi) FROM sklad_rezervace r
                      WHERE r.id = ANY(i.odeslane) AND r.sklad_polozka_id = i.sklad_polozka_id
                        AND r.stav IN ('aktivni','chybi')), 0)::int AS odeslo
      FROM sklad_inventura_rozpracovana i LEFT JOIN users u ON u.id = i.ulozil
     ORDER BY i.sklad_polozka_id`;
  const ids = radky.map((r) => r.id);
  const [stav, znacky] = await Promise.all([S.stavKaret(db, ids), S.znackyKaret(db, ids)]);
  return new Map(radky.map((r) => {
    const naSklade = stav.get(r.id)?.naSklade ?? 0;
    return [r.id, {
      napocitano: r.napocitano, odeslane: r.odeslane, naSklade, puvodne: naSkladePriPocitani(r.znacka),
      zmeneno: znacky.get(r.id) !== r.znacka, rozdil: r.napocitano - (naSklade - r.odeslo), kdo: r.kdo, kdy: r.updated_at,
    }];
  }));
}

/**
 * Uloží (nebo s `napocitano: null` zruší) počet jedné karty. `znacka` je
 * stav, který člověk při počítání viděl; vrací aktuální stav karty a jestli
 * se od něj liší. Neexistující karta `karta`.
 */
export async function ulozKartu(db, { kartaId, napocitano, znacka, odeslane = [], uzivatelId = null }) {
  if (napocitano !== null && (!Number.isInteger(napocitano) || napocitano < 0 || napocitano > S.MAX_KUSU)) throw new S.ChybaSkladu('pocet');
  if (napocitano !== null && !VZOR_ZNACKY.test(znacka ?? '')) throw new S.ChybaSkladu('znacka');
  const [karta] = await db`SELECT id FROM sklad_polozky WHERE id = ${kartaId}`;
  if (!karta) throw new S.ChybaSkladu('karta');
  if (napocitano === null) {
    await db`DELETE FROM sklad_inventura_rozpracovana WHERE sklad_polozka_id = ${kartaId}`;
  } else {
    await db`
      INSERT INTO sklad_inventura_rozpracovana (sklad_polozka_id, napocitano, znacka, odeslane, ulozil)
      VALUES (${kartaId}, ${napocitano}, ${znacka}, ${odeslane}::bigint[], ${uzivatelId})
      ON CONFLICT (sklad_polozka_id) DO UPDATE
        SET napocitano = EXCLUDED.napocitano, znacka = EXCLUDED.znacka, odeslane = EXCLUDED.odeslane,
            ulozil = EXCLUDED.ulozil, updated_at = now()`;
  }
  const [stav, znacky] = await Promise.all([S.stavKaret(db, [kartaId]), S.znackyKaret(db, [kartaId])]);
  const aktualni = znacky.get(kartaId);
  return { naSklade: stav.get(kartaId)?.naSklade ?? 0, znacka: aktualni, zmeneno: napocitano !== null && aktualni !== znacka };
}

/** Zahodí celou rozpracovanou inventuru; vrátí počet karet. */
export async function zahodRozpracovanou(db) {
  return (await db`DELETE FROM sklad_inventura_rozpracovana RETURNING sklad_polozka_id`).length;
}

/**
 * Zaúčtuje celou rozpracovanou inventuru jedním dokladem IV a smaže ji.
 * Druhé odeslání téhož formuláře (`klic`) vrátí první doklad. Když se stav
 * některé karty od počítání změnil, vyhodí `inventura-zmena` a nic nezapíše.
 */
export async function zauctuj(tx, { uzivatelId = null, poznamka = '', klic = null }) {
  const radky = await tx`
    SELECT sklad_polozka_id AS id, napocitano, znacka, odeslane::text[] AS odeslane
      FROM sklad_inventura_rozpracovana ORDER BY sklad_polozka_id FOR UPDATE`;
  const [drive] = klic ? await tx`SELECT id, cislo, druh FROM sklad_doklady WHERE idempotentni_klic = ${klic}` : [];
  if (drive) return { ...drive, opakovani: true, karet: 0 };
  if (!radky.length) throw new S.ChybaSkladu('prazdna');
  if (radky.length > S.MAX_KARET_INVENTURY) throw new S.ChybaSkladu('inventura-moc');
  const doklad = await S.inventura(tx, {
    radky: radky.map((r) => ({ kartaId: r.id, napocitano: r.napocitano, znacka: r.znacka, odeslane: r.odeslane })),
    uzivatelId, poznamka, klic,
  });
  await tx`DELETE FROM sklad_inventura_rozpracovana WHERE sklad_polozka_id = ANY(${radky.map((r) => r.id)}::int[])`;
  return { ...doklad, karet: radky.length };
}
