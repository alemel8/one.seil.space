/**
 * Import sortimentu z Airtable do One SEIL (migrace 075). Pouští ho
 * scripts/import-sortiment-airtable.js; tady je logika bez sítě, aby šla
 * testovat.
 *
 * Do přepnutí je Airtable zdroj pravdy a import ho zrcadlí celý: nové
 * záznamy založí, změněné přepíše, v Airtable smazané smaže. Opakovaný
 * běh beze změn v Airtable nic nezapíše ani nezvýší verzi. Po přepnutí
 * (sortiment_eshopu.zdroj = 'one-seil') zápis odmítne. Pole, která ve
 * schématu nemají `airtable` (vede je jen One SEIL, např. partnerská sleva
 * Dílny), import u existujícího záznamu nechá, jak jsou.
 *
 * Pojistky: ID záznamu musí mít tvar rec…; tabulka, ze které Airtable
 * nevrátil nic, a hromadné mazání (víc než MAX_SMAZANYCH_PODIL záznamů
 * tabulky, aspoň MAX_SMAZANYCH_VZDY) projdou jen s `povolitMazani`.
 */

import { VZOR_ID } from './sortiment.js';

export const MAX_SMAZANYCH_VZDY = 20;
export const MAX_SMAZANYCH_PODIL = 0.05;
const DAVKA_ZAPISU = 1000;

export class ChybaImportu extends Error {}

/** Hodnota z Airtable bez znaku \u0000 (jsonb ho nepřijme). */
function cistaHodnota(v) {
  if (typeof v === 'string') return v.includes('\u0000') ? v.replaceAll('\u0000', '') : v;
  if (Array.isArray(v)) return v.map(cistaHodnota);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cistaHodnota(x)]));
  return v;
}

/** Záznam REST API Airtable (`returnFieldsByFieldId`) → řádek sortimentu, jen pole ze schématu. */
export function zaznamZAirtable(tabulka, rec, poradi) {
  if (!VZOR_ID.test(String(rec?.id ?? ''))) throw new ChybaImportu(`Záznam tabulky ${tabulka.klic} má neplatné ID: ${String(rec?.id).slice(0, 40)}`);
  const pole = {};
  for (const p of tabulka.pole) {
    if (!p.airtable) continue;
    const v = rec.fields?.[p.airtable];
    if (v === undefined || v === null) continue;
    pole[p.klic] = cistaHodnota(v);
  }
  return { id: rec.id, tabulka: tabulka.klic, pole, poradi, vytvoreno: rec.createdTime ?? null };
}

const odkazy = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/**
 * Plán importu ze záznamů Airtable po tabulkách ({ <klíč tabulky>: [rec] },
 * v pořadí, jak je Airtable vrátil). Vrací záznamy a kontroly: duplicitní
 * SKU (bez ohledu na velikost písmen) a vazby na záznamy, které v plánu nejsou.
 * Kontroly import nezastaví, jen se vypíšou.
 */
export function planImportu(schema, zaznamyPodleTabulky) {
  const zaznamy = [];
  const pocty = {};
  for (const tabulka of schema.tabulky) {
    const recs = zaznamyPodleTabulky[tabulka.klic];
    if (!Array.isArray(recs)) throw new ChybaImportu(`Chybí záznamy tabulky ${tabulka.klic}.`);
    recs.forEach((rec, i) => zaznamy.push(zaznamZAirtable(tabulka, rec, i + 1)));
    pocty[tabulka.klic] = recs.length;
  }

  const podleId = new Map();
  for (const z of zaznamy) {
    if (podleId.has(z.id)) throw new ChybaImportu(`Záznam ${z.id} je v datech dvakrát.`);
    podleId.set(z.id, z);
  }

  const skus = new Map();
  for (const z of zaznamy) {
    const sku = typeof z.pole.sku === 'string' ? z.pole.sku.trim().toUpperCase() : '';
    if (!sku) continue;
    if (!skus.has(sku)) skus.set(sku, []);
    skus.get(sku).push(`${z.tabulka}:${z.id}`);
  }
  const duplicitniSku = [...skus].filter(([, ids]) => ids.length > 1).map(([sku, ids]) => ({ sku, zaznamy: ids }));

  const chybejiciOdkazy = [];
  for (const tabulka of schema.tabulky) {
    const vazby = tabulka.pole.filter((p) => p.tabulka);
    for (const z of zaznamy.filter((x) => x.tabulka === tabulka.klic)) {
      for (const p of vazby) {
        const chybi = odkazy(z.pole[p.klic]).filter((id) => podleId.get(id)?.tabulka !== p.tabulka);
        if (chybi.length) chybejiciOdkazy.push({ id: z.id, pole: `${tabulka.klic}.${p.klic}`, chybi });
      }
    }
  }
  const jenOneSeil = Object.fromEntries(schema.tabulky
    .map((t) => [t.klic, t.pole.filter((p) => !p.airtable).map((p) => p.klic)])
    .filter(([, klice]) => klice.length));
  return { zaznamy, pocty, jenOneSeil, kontroly: { duplicitniSku, chybejiciOdkazy } };
}

/** JSON se seřazenými klíči objektů: porovnání nezávisí na pořadí klíčů z jsonb. */
export function kanonicky(v) {
  if (Array.isArray(v)) return `[${v.map(kanonicky).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${kanonicky(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

const cas = (v) => (v ? new Date(v).getTime() : null);

/**
 * Porovná plán s databází: nové, změněné (i se seznamem změněných polí),
 * smazané a beze změny. Čte jen sortiment_zaznamy e-shopu.
 */
export async function porovnej(db, shopId, plan) {
  const ulozene = await db`
    SELECT id, tabulka, pole, poradi, vytvoreno FROM sortiment_zaznamy WHERE shop_id = ${shopId}`;
  const vDb = new Map(ulozene.map((r) => [r.id, r]));
  const nove = [];
  const zmenene = [];
  let bezeZmeny = 0;
  for (const zAirtable of plan.zaznamy) {
    const r = vDb.get(zAirtable.id);
    if (!r) { nove.push(zAirtable); continue; }
    // Pole, která vede jen One SEIL, Airtable nezná: zůstanou z databáze.
    const ponechat = (plan.jenOneSeil?.[zAirtable.tabulka] ?? []).filter((k) => r.pole?.[k] !== undefined);
    const z = ponechat.length
      ? { ...zAirtable, pole: { ...zAirtable.pole, ...Object.fromEntries(ponechat.map((k) => [k, r.pole[k]])) } }
      : zAirtable;
    const pole = [...new Set([...Object.keys(z.pole), ...Object.keys(r.pole ?? {})])]
      .filter((k) => kanonicky(z.pole[k]) !== kanonicky(r.pole?.[k]));
    const jine = [];
    if (r.tabulka !== z.tabulka) jine.push('(tabulka)');
    if (r.poradi !== z.poradi) jine.push('(pořadí)');
    if (z.vytvoreno && cas(r.vytvoreno) !== cas(z.vytvoreno)) jine.push('(vytvořeno)');
    if (pole.length || jine.length) zmenene.push({ zaznam: z, pole: [...pole, ...jine] });
    else bezeZmeny++;
  }
  const vPlanu = new Set(plan.zaznamy.map((z) => z.id));
  const smazane = ulozene.filter((r) => !vPlanu.has(r.id)).map((r) => ({ id: r.id, tabulka: r.tabulka }));

  const ulozenoPodleTabulky = {};
  for (const r of ulozene) ulozenoPodleTabulky[r.tabulka] = (ulozenoPodleTabulky[r.tabulka] ?? 0) + 1;
  return { nove, zmenene, smazane, bezeZmeny, ulozenoPodleTabulky };
}

/** Souhrn změněných polí: „tabulka.pole: počet“ od nejčastějšího. */
export function souhrnZmen(zmenene) {
  const pocty = new Map();
  for (const z of zmenene) for (const p of z.pole) {
    const k = `${z.zaznam.tabulka}.${p}`;
    pocty.set(k, (pocty.get(k) ?? 0) + 1);
  }
  return [...pocty].sort((a, b) => b[1] - a[1]);
}

/**
 * Pojistky před zápisem: tabulka, ze které Airtable nevrátil nic, a hromadné
 * mazání. Vrací seznam důvodů (prázdný = smí se zapsat).
 */
export function duvodyZastaveni(plan, rozdil, { povolitMazani = false } = {}) {
  if (povolitMazani) return [];
  const duvody = [];
  for (const [tabulka, ulozeno] of Object.entries(rozdil.ulozenoPodleTabulky)) {
    if (ulozeno > 0 && !plan.pocty[tabulka]) duvody.push(`Airtable nevrátil z tabulky ${tabulka} nic, v One SEIL je ${ulozeno} záznamů.`);
  }
  const smazanoPodleTabulky = {};
  for (const s of rozdil.smazane) smazanoPodleTabulky[s.tabulka] = (smazanoPodleTabulky[s.tabulka] ?? 0) + 1;
  for (const [tabulka, n] of Object.entries(smazanoPodleTabulky)) {
    const ulozeno = rozdil.ulozenoPodleTabulky[tabulka] ?? 0;
    if (n > Math.max(MAX_SMAZANYCH_VZDY, Math.floor(ulozeno * MAX_SMAZANYCH_PODIL))) {
      duvody.push(`Smazalo by se ${n} z ${ulozeno} záznamů tabulky ${tabulka}.`);
    }
  }
  return duvody;
}

/**
 * Zapíše import v transakci `tx`. E-shop dostane řádek sortiment_eshopu se
 * schématem `schemaWebu`, pokud ho ještě nemá; řádek se zamkne a rozdíl se
 * počítá až po zámku. Po přepnutí na One SEIL nebo s jiným schématem
 * vyhodí ChybaImportu. Při změně zvýší verzi a zapíše událost.
 */
export async function zapisImport(tx, shopId, schemaWebu, plan, { povolitMazani = false, kdo = null } = {}) {
  await tx`INSERT INTO sortiment_eshopu (shop_id, schema_webu) VALUES (${shopId}, ${schemaWebu}) ON CONFLICT (shop_id) DO NOTHING`;
  const [s] = await tx`SELECT schema_webu, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (s.schema_webu !== schemaWebu) throw new ChybaImportu(`E-shop vede sortiment podle schématu ${s.schema_webu}, ne ${schemaWebu}.`);
  if (s.zdroj !== 'airtable') throw new ChybaImportu('Zdrojem pravdy sortimentu je už One SEIL: import z Airtable nezapisuje.');

  const rozdil = await porovnej(tx, shopId, plan);
  const duvody = duvodyZastaveni(plan, rozdil, { povolitMazani });
  if (duvody.length) throw new ChybaImportu(`Nic se nezapsalo: ${duvody.join(' ')}`);

  const zapsat = [...rozdil.nove, ...rozdil.zmenene.map((z) => z.zaznam)];
  for (let i = 0; i < zapsat.length; i += DAVKA_ZAPISU) {
    const d = zapsat.slice(i, i + DAVKA_ZAPISU);
    await tx`
      INSERT INTO sortiment_zaznamy (shop_id, id, tabulka, pole, poradi, vytvoreno)
      SELECT ${shopId}, x.id, x.tabulka, x.pole::jsonb, x.poradi, COALESCE(NULLIF(x.vytvoreno, '')::timestamptz, NOW())
        FROM unnest(${d.map((z) => z.id)}::text[], ${d.map((z) => z.tabulka)}::text[],
                    ${d.map((z) => JSON.stringify(z.pole))}::text[], ${d.map((z) => z.poradi)}::int[],
                    ${d.map((z) => z.vytvoreno ?? '')}::text[]) AS x(id, tabulka, pole, poradi, vytvoreno)
      ON CONFLICT (shop_id, id) DO UPDATE
         SET tabulka = EXCLUDED.tabulka, pole = EXCLUDED.pole, poradi = EXCLUDED.poradi,
             vytvoreno = EXCLUDED.vytvoreno, zmeneno = NOW()`;
  }
  if (rozdil.smazane.length) {
    await tx`DELETE FROM sortiment_zaznamy WHERE shop_id = ${shopId} AND id = ANY(${rozdil.smazane.map((s) => s.id)})`;
  }

  const zmena = zapsat.length > 0 || rozdil.smazane.length > 0;
  await tx`
    UPDATE sortiment_eshopu
       SET import_at = NOW(),
           verze = verze + ${zmena ? 1 : 0},
           modified_at = CASE WHEN ${zmena} THEN NOW() ELSE modified_at END
     WHERE shop_id = ${shopId}`;
  const souhrn = { nove: rozdil.nove.length, zmenene: rozdil.zmenene.length, smazane: rozdil.smazane.length, bezeZmeny: rozdil.bezeZmeny };
  await tx`
    INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by)
    VALUES (${shopId}, 'import',
            ${`Import z Airtable: nových ${souhrn.nove}, změněných ${souhrn.zmenene}, smazaných ${souhrn.smazane}`},
            ${tx.json({ ...souhrn, pocty: plan.pocty, pole: souhrnZmen(rozdil.zmenene).slice(0, 30) })}, ${kdo})`;
  return { rozdil, souhrn, zmena };
}
