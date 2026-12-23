/**
 * Slevové kódy e-shopů (migrace 074): jádro pro stránku Obchod → Slevové
 * kódy (src/routes/obchod-slevy.js) a pro API webu
 * (GET /api/eshop/slevove-kody/:kod v src/routes/eshop-api.js).
 *
 * Kód je společný pro všechny zákazníky e-shopu: procento slevy ze zboží
 * a platnost od–do včetně, v pražských dnech. One SEIL slevu nepočítá:
 * web si kód ověří, slevu spočítá sám (se slevou účtu se nesčítá, platí
 * vyšší) a pošle ji v objednávce řádkem SLEVA-REG. Kód, který uplatnil,
 * pošle v poli `slevovyKod` a objednávka se zapíše do
 * slevove_kody_objednavky (zapisPouziti); podle toho stránka počítá použití.
 *
 * Kód je unikátní v e-shopu navždy (i po ukončení a vypršení), takže
 * v historii objednávek znamená vždy jednu akci.
 *
 * Minimální cena zboží (migrace 102, `min_zbozi_kc`): kód platí jen na
 * objednávky, kde zboží před slevou, bez dopravy a poplatku za dobírku
 * stojí aspoň tolik. 0 = bez omezení. Hlídá ji web (pricing.ts), One SEIL
 * ji jen vrací v API jako `minZbozi`.
 */

import crypto from 'node:crypto';
import { parametr } from './strankovani.js';
import { jenDatum, prazskyCas, pridejDny } from './prazsky-cas.js';

/** 4 až 30 znaků: velká písmena bez diakritiky, číslice, uvnitř pomlčky. Shodné s CHECKem v migraci 074. */
export const VZOR_KODU = /^[A-Z0-9][A-Z0-9-]{2,28}[A-Z0-9]$/;

/** Nejvyšší sleva kódu v procentech (CHECK v migraci 074). Překlep „50“ místo „5“ zastaví aspoň u stovky. */
export const MAX_PROCENT = 50;

/** Nejdelší platnost kódu od dneška. Kód na neurčito by se zapomněl a koloval roky. */
export const MAX_PLATNOST_DNI = 731;

/** Nejvyšší minimální cena zboží v Kč (CHECK v migraci 102). */
export const MAX_MIN_ZBOZI = 1_000_000;

/** Znaky generovaného kódu: bez 0/O a 1/I/L, které se při opisování pletou. */
const ABECEDA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DELKA_GENEROVANEHO = 8;

/** Objednávky, které se do použití kódu nepočítají (zrušené a nezaplacené karty). */
export const NEPOCITANE_STAVY = Object.freeze(['Stornována', 'Čeká na platbu', 'Platba se nezdařila']);

/**
 * Kód tak, jak ho zákazník napsal, v podobě z databáze: bez mezer,
 * velkými písmeny a bez diakritiky („vlněnka 5“ → „VLNENKA5“). Prázdný
 * řetězec, když tvar kódu nesedí.
 */
export function normalizujKod(text) {
  const kod = parametr(typeof text === 'string' ? text : '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, '')
    .toUpperCase();
  return VZOR_KODU.test(kod) ? kod : '';
}

/** Náhodný kód (8 znaků z ABECEDA, asi 10^12 možností). */
export function vygenerujKod() {
  let kod = '';
  for (let i = 0; i < DELKA_GENEROVANEHO; i++) kod += ABECEDA[crypto.randomInt(ABECEDA.length)];
  return kod;
}

/** Dnešní pražské datum „YYYY-MM-DD“. */
export function dnesPraha(okamzik = new Date()) {
  return prazskyCas(okamzik).datum;
}

/**
 * Nový kód z formuláře; `{ chyba }` při chybě. Prázdný kód = vygeneruje
 * se (`kod: ''`), prázdné „platí od“ = dnes, prázdná minimální cena
 * zboží = bez omezení (0).
 */
export function formularKodu(b = {}, { dnes = dnesPraha() } = {}) {
  const procentText = parametr(b.procent).replace(/\s|%/g, '');
  const procent = /^\d{1,3}$/.test(procentText) ? Number(procentText) : NaN;
  if (!(procent >= 1 && procent <= MAX_PROCENT)) return { chyba: 'procent' };

  const odText = parametr(b.platnost_od);
  const platnostOd = odText === '' ? dnes : jenDatum(odText);
  const platnostDo = jenDatum(parametr(b.platnost_do));
  if (!platnostOd || !platnostDo) return { chyba: 'platnost' };
  if (platnostDo < dnes || platnostDo < platnostOd || platnostDo > pridejDny(dnes, MAX_PLATNOST_DNI)) return { chyba: 'platnost' };

  const kodText = parametr(b.kod);
  const kod = kodText === '' ? '' : normalizujKod(kodText);
  if (kodText !== '' && !kod) return { chyba: 'kod' };

  const minText = parametr(b.min_zbozi).replace(/\s|kč/gi, '');
  const minZbozi = minText === '' ? 0 : (/^\d{1,7}$/.test(minText) ? Number(minText) : NaN);
  if (!(minZbozi >= 0 && minZbozi <= MAX_MIN_ZBOZI)) return { chyba: 'min-zbozi' };

  const poznamka = parametr(b.poznamka).replace(/\s+/g, ' ');
  if (poznamka.length > 200) return { chyba: 'poznamka' };

  return { procent, platnostOd, platnostDo, minZbozi, kod, poznamka };
}

/** Stav kódu k dnešku: plati, budouci, vyprsel, ukoncen. */
export function stavKodu(k, dnes = dnesPraha()) {
  if (k.ukonceno_at) return 'ukoncen';
  const od = jenDatum(k.platnost_od_text ?? k.platnost_od);
  const doKdy = jenDatum(k.platnost_do_text ?? k.platnost_do);
  if (od && od > dnes) return 'budouci';
  if (doKdy && doKdy < dnes) return 'vyprsel';
  return 'plati';
}

/**
 * Kód, který dnes v e-shopu platí, nebo null: neukončený a dnešní pražský
 * den je mezi „od“ a „do“ včetně.
 */
export async function platnyKod(sql, shopId, kod, { dnes = dnesPraha() } = {}) {
  const k = normalizujKod(kod);
  if (!k) return null;
  const [row] = await sql`
    SELECT id, kod, procent, min_zbozi_kc,
           to_char(platnost_od, 'YYYY-MM-DD') AS platnost_od_text,
           to_char(platnost_do, 'YYYY-MM-DD') AS platnost_do_text
      FROM slevove_kody
     WHERE shop_id = ${shopId} AND kod = ${k} AND ukonceno_at IS NULL
       AND platnost_od <= ${dnes}::date AND platnost_do >= ${dnes}::date
     LIMIT 1`;
  return row ?? null;
}

/**
 * Kód pro web: jen to, co pokladna potřebuje. `minZbozi` = od jaké ceny
 * zboží v Kč (před slevou, bez dopravy) kód platí, 0 = bez omezení.
 */
export function kodProApi(k) {
  return { slevovyKod: k.kod, procent: Number(k.procent), platnostDo: k.platnost_do_text, minZbozi: Number(k.min_zbozi_kc ?? 0) };
}

/**
 * Kódy e-shopu pro stránku, nejnovější první, s použitím: počet
 * objednávek (bez stornovaných a nezaplacených karet), sleva v Kč
 * (řádky SLEVA-REG těch objednávek) a tržba (jejich celkové částky).
 */
export async function kodyEshopu(sql, shopId) {
  return sql`
    SELECT k.id, k.kod, k.procent, k.min_zbozi_kc, k.poznamka, k.ukonceno_at, k.created_at,
           to_char(k.platnost_od, 'YYYY-MM-DD') AS platnost_od_text,
           to_char(k.platnost_do, 'YYYY-MM-DD') AS platnost_do_text,
           NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS vytvoril,
           NULLIF(btrim(concat_ws(' ', x.first_name, x.last_name)), '') AS ukoncil_jmeno,
           COALESCE(p.objednavek, 0)::int AS objednavek,
           COALESCE(p.trzba_kc, 0)::bigint AS trzba_kc,
           COALESCE(p.sleva_kc, 0)::bigint AS sleva_kc
      FROM slevove_kody k
      LEFT JOIN users u ON u.id = k.created_by
      LEFT JOIN users x ON x.id = k.ukoncil
      LEFT JOIN LATERAL (
        SELECT count(*) AS objednavek,
               sum(o.total_price) AS trzba_kc,
               sum((SELECT -COALESCE(sum(i.price * i.quantity), 0) FROM shop_order_items i
                     WHERE i.order_id = o.id AND upper(btrim(i.sku)) = 'SLEVA-REG')) AS sleva_kc
          FROM slevove_kody_objednavky ko
          JOIN shop_orders o ON o.id = ko.order_id AND o.shop_id = k.shop_id
         WHERE ko.slevovy_kod_id = k.id
           AND o.status <> ALL(${[...NEPOCITANE_STAVY]}::text[])
      ) p ON TRUE
     WHERE k.shop_id = ${shopId}
     ORDER BY k.created_at DESC, k.id DESC`;
}

/**
 * Založí kód. Prázdný `kod` se vygeneruje (při shodě se losuje znovu),
 * vlastní kód, který už e-shop má, vrátí `{ chyba: 'kod-obsazen' }`.
 */
export async function zalozKod(sql, shopId, f, uid) {
  const generovat = !f.kod;
  for (let pokus = 0; pokus < (generovat ? 5 : 1); pokus++) {
    const kod = generovat ? vygenerujKod() : f.kod;
    const [row] = await sql`
      INSERT INTO slevove_kody (shop_id, kod, procent, platnost_od, platnost_do, min_zbozi_kc, poznamka, created_by)
      VALUES (${shopId}, ${kod}, ${f.procent}, ${f.platnostOd}::date, ${f.platnostDo}::date, ${f.minZbozi ?? 0}, ${f.poznamka}, ${uid})
      ON CONFLICT (shop_id, kod) DO NOTHING
      RETURNING id, kod`;
    if (row) return row;
  }
  return { chyba: generovat ? 'kod-generovani' : 'kod-obsazen' };
}

/** Ukončí platný kód e-shopu; false, když není nebo už ukončený je. */
export async function ukonciKod(sql, shopId, id, uid) {
  const r = await sql`
    UPDATE slevove_kody SET ukonceno_at = now(), ukoncil = ${uid}
     WHERE id = ${id} AND shop_id = ${shopId} AND ukonceno_at IS NULL`;
  return r.count > 0;
}

/**
 * Zapíše, že objednávka e-shopu přišla s kódem (pole `slevovyKod`
 * z POST /api/eshop/orders). Kód, který e-shop nemá, se nezapíše; platnost
 * se tu znovu nekontroluje, web ji ověřil před odesláním (objednávka těsně
 * po půlnoci posledního dne se pořád počítá). Vrací true, když zapsal.
 */
export async function zapisPouziti(sql, shopId, orderId, slevovyKod) {
  const kod = normalizujKod(slevovyKod);
  if (!kod || !orderId) return false;
  const r = await sql`
    INSERT INTO slevove_kody_objednavky (order_id, slevovy_kod_id)
    SELECT ${orderId}, id FROM slevove_kody WHERE shop_id = ${shopId} AND kod = ${kod}
    ON CONFLICT (order_id) DO NOTHING`;
  return r.count > 0;
}
