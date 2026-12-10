// Obchod → Sklad (právo obchod.sklad): stav skladových karet, rezervace
// objednávek s „Odesláno“, problémy s návodem, pohyby a doklady; příjem
// zboží, inventura, oprava stavu a vratka. Zápis jde přes jádro skladu
// (src/sklad.js): jedna transakce s limity, pořadí zámků objednávka →
// karty → rezervace, na konci overKryti(). Po commitu se bez čekání
// pošlou upozornění (src/obchod-upozorneni.js); v transakci nic mimo `tx`.
//
// Strážce rout (src/server.js) pustí /obchod/sklad* jen s právem
// obchod.sklad (defaultDeny: nákupní ceny), dřív než preHandler níž. Žádná
// routa tu není pod /api. Cesty rout jsou zapsané doslova: strážce i test
// katalogu přístupů je hledají v registracích. Doklad se odesílá se
// skrytým klíčem: druhé odeslání téhož formuláře nic nepřidá.

import crypto from 'node:crypto';
import { getDb } from '../db.js';
import { parametr } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import * as S from '../sklad.js';
import { odesliUpozorneni } from '../obchod-upozorneni.js';

const CESTA = '/obchod/sklad';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';

const ZALOZKY = Object.freeze([['stav', 'Stav'], ['rezervace', 'Rezervace'], ['problemy', 'Problémy'], ['pohyby', 'Pohyby'], ['doklady', 'Doklady']]);

/** Problémy skladu (katalog má objednavka-mimo-pokladnu a soucet-nesouhlasi). */
export const DRUHY_PROBLEMU_SKLADU = Object.freeze([
  'nekryta-rezervace', 'zaplaceno-bez-zbozi', 'storno-po-vydeji', 'vracena-z-vyrizene',
  'neznamy-sku', 'zaporny-stav', 'invarianty', 'dorovnani-selhalo',
]);

export const POPISY_DOKLADU = Object.freeze({ prijem: 'Příjemka', inventura: 'Inventura', vratka: 'Vratka', oprava: 'Oprava' });
export const POPISY_POHYBU = Object.freeze({ prijem: 'Příjem', vydej: 'Výdej', vratka: 'Vratka', inventura: 'Inventura', oprava: 'Oprava' });
export const POPISY_REZERVACE = Object.freeze({ aktivni: 'Drží kus', chybi: 'Chybí kus', vydana: 'Odesláno', uvolnena: 'Uvolněno' });

const RADKU_PRIJMU = 8;
const MAX_RADKU = 50;
/** Po kolika sekundách bez běhu je dorovnání „stojí“. */
const DOROVNANI_STOJI_S = 300;
const VZOR_DOKLADU = /^(PR|IV|VR|OP)\d{2}-\d{4,}$/;
const VZOR_OBJEDNAVKY = /^[A-Za-z0-9_.:-]{1,100}$/;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = Object.freeze({
  __proto__: null,
  pocet: 'Počet musí být celé číslo, u příjmu a vratky kladné.',
  cena: 'Cena za kus musí být číslo od 0 do 999 999 Kč bez DPH, nejvýš na 4 desetinná místa.',
  vedlejsi: 'Vedlejší náklady musí být číslo od 0 Kč.',
  'vedlejsi-bez-cen': 'Vedlejší náklady jde rozpočítat jen na řádky s cenou. Vyplňte cenu aspoň u jednoho řádku.',
  prazdny: 'Vyplňte aspoň jeden řádek.',
  prazdna: 'Vyplňte aspoň jeden řádek.',
  karta: 'Vyberte skladovou kartu.',
  duvod: 'Napište důvod opravy.',
  'inventura-zmena': 'Mezitím se na některé kartě změnil stav (prodej, příjem nebo výdej). Zkontrolujte nový náhled a zaúčtujte znovu.',
  duplicita: 'Každá karta smí být v inventuře jednou.',
  znacka: 'Formulář inventury je neúplný. Načtěte ho znovu.',
  'vratka-vic': 'Nejde vrátit víc kusů, než objednávka odeslala a ještě nevrátila.',
  nesledovana: 'Sklad tuhle objednávku nesleduje.',
  objednavka: 'Objednávka nenalezena.',
  problem: 'Problém už je vyřešený.',
  nazev: 'Vyplňte název karty (nejvýš 200 znaků).',
  poznamka: 'Poznámka je příliš dlouhá.',
  nabidka: 'Přijatá nabídka s tímto číslem neexistuje.',
  kryti: 'Zápis by porušil krytí rezervací, nic se neuložilo. Zkuste to znovu.',
});

const ULOZENO = Object.freeze({
  __proto__: null,
  prijem: 'Příjemka zaúčtována.',
  inventura: 'Inventura zaúčtována.',
  oprava: 'Oprava zaúčtována.',
  vratka: 'Vratka zaúčtována.',
  opakovani: 'Doklad už byl zaúčtovaný (formulář přišel podruhé), nic se nepřidalo.',
  odeslano: 'Vydáno ze skladu.',
  problem: 'Problém označen jako vyřešený.',
  karta: 'Karta uložena.',
});

/** Celé kladné číslo z adresy nebo formuláře, jinak null. */
function celeCislo(hodnota) {
  const s = parametr(hodnota);
  return /^\d{1,9}$/.test(s) && Number(s) > 0 ? Number(s) : null;
}

/** Celé číslo se znaménkem (oprava), prázdné = null, jinak NaN. */
function celeSeZnamenkem(hodnota) {
  const s = parametr(hodnota).replace(/\s/g, '');
  if (s === '') return null;
  return /^[+-]?\d{1,6}$/.test(s) ? Number(s) : NaN;
}

/** Nezáporné celé číslo (napočítáno, počet), prázdné = null, jinak NaN. */
function pocetZFormulare(hodnota) {
  const s = parametr(hodnota).replace(/\s/g, '');
  if (s === '') return null;
  return /^\d{1,6}$/.test(s) ? Number(s) : NaN;
}

/** Kč z formuláře (mezery, čárka, „Kč“), nejvýš 4 desetinná místa; prázdné = null, jinak NaN. */
export function castkaZFormulare(hodnota) {
  const s = parametr(hodnota).replace(/[\s ]/g, '').replace(/kč$/i, '').replace(',', '.');
  if (s === '') return null;
  return /^\d{1,7}(\.\d{1,4})?$/.test(s) ? Number(s) : NaN;
}

const novyKlic = () => crypto.randomUUID();

/** Stav dorovnání pro patičku: ton ok | varovani | chyba | neutral. */
export function stavDorovnani({ beh, sledovanychEshopu, ted }) {
  if (!sledovanychEshopu) return { ton: 'neutral', text: 'Dorovnání neběží – žádný e-shop nemá sklad ani katalog.' };
  const posledni = beh?.posledni_at ? new Date(beh.posledni_at) : null;
  if (!posledni || ted - posledni > DOROVNANI_STOJI_S * 1000) {
    return { ton: 'chyba', text: 'Dorovnání stojí – kontaktujte správce.' };
  }
  const pred = Math.max(0, Math.round((ted - posledni) / 1000));
  const ok = beh.posledni_ok_at ? new Date(beh.posledni_ok_at) : null;
  if (beh.posledni_chyba && (!ok || ok < posledni)) {
    return { ton: 'varovani', text: `Dorovnání naposledy před ${pred} s skončilo chybou: ${beh.posledni_chyba}` };
  }
  return { ton: 'ok', text: `Dorovnání naposledy před ${pred} s.` };
}

export default async function obchodSkladRoutes(fastify) {
  const sql = getDb();

  const poZapisu = (request) => {
    void odesliUpozorneni(sql, request.log).catch((err) => request.log.warn({ err }, 'obchod: upozornění po zápisu skladu neodešla'));
  };

  const vykresli = (reply, request, sablona, data) => reply.view(`pages/obchod/${sablona}.ejs`, {
    currentPath: CESTA, user: request.user, extraCss: OBCHOD_CSS,
    POPISY_DOKLADU, POPISY_POHYBU, POPISY_REZERVACE,
    ulozeno: null, error: null, ...data,
  }, { layout: 'layouts/base.ejs' });

  const hlaskaUlozeno = (query) => {
    const text = ULOZENO[parametr(query.saved)];
    const doklad = parametr(query.doklad);
    return text ? `${text}${VZOR_DOKLADU.test(doklad) ? ` Doklad ${doklad}.` : ''}` : null;
  };

  const kartyProFormular = () => sql`SELECT id, kod, nazev FROM sklad_polozky WHERE aktivni ORDER BY nazev, id`;

  // Karta a doklad z adresy. Strážce matice běží dřív (src/server.js).
  fastify.addHook('preHandler', async (request, reply) => {
    const { id, did } = request.params ?? {};
    if (id !== undefined) {
      const n = celeCislo(id);
      const [k] = n ? await sql`SELECT * FROM sklad_polozky WHERE id = ${n}` : [];
      if (!k) return reply.code(404).send('Skladová karta nenalezena');
      request.kartaSkladu = k;
    }
    if (did !== undefined) {
      const n = celeCislo(did);
      const [d] = n ? await sql`SELECT * FROM sklad_doklady WHERE id = ${n}` : [];
      if (!d) return reply.code(404).send('Doklad nenalezen');
      request.dokladSkladu = d;
    }
  });

  // ── Přehled se záložkami ─────────────────────────────────────
  fastify.get('/obchod/sklad', async (request, reply) => {
    const tab = zalozka(ZALOZKY, parametr(request.query.tab));
    const [karty, [pocty], [beh]] = await Promise.all([
      sql`
        SELECT p.id, p.kod, p.nazev, p.aktivni,
               COALESCE((SELECT SUM(mnozstvi) FROM sklad_pohyby WHERE sklad_polozka_id = p.id), 0)::int AS na_sklade,
               COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav = 'aktivni'), 0)::int AS aktivni_rez,
               COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav = 'chybi'), 0)::int AS chybi,
               (SELECT nakupni_cena FROM sklad_pohyby
                 WHERE sklad_polozka_id = p.id AND druh = 'prijem' AND nakupni_cena IS NOT NULL
                 ORDER BY created_at DESC, id DESC LIMIT 1) AS posledni_cena,
               (SELECT string_agg(s.name || ' · ' || v.sku || CASE WHEN v.pocet > 1 THEN ' ×' || v.pocet ELSE '' END, ', ' ORDER BY s.name)
                  FROM sklad_vazby v JOIN shops s ON s.id = v.shop_id WHERE v.sklad_polozka_id = p.id) AS vazby
          FROM sklad_polozky p
         ORDER BY p.aktivni DESC, p.nazev, p.id
         LIMIT 1000`,
      sql`
        SELECT (SELECT count(DISTINCT order_id)::int FROM sklad_rezervace WHERE stav IN ('aktivni','chybi')) AS rezervace,
               (SELECT count(*)::int FROM obchod_problemy WHERE vyresen_at IS NULL AND druh = ANY(${DRUHY_PROBLEMU_SKLADU})) AS problemy,
               (SELECT count(*)::int FROM (
                  SELECT shop_id FROM shop_katalog WHERE aktivni
                  UNION SELECT shop_id FROM shop_sklad WHERE rezim <> 'vypnuto') x) AS sledovanych`,
      sql`SELECT b.*, now() AS ted FROM obchod_dorovnani_beh b WHERE b.id = 1`,
    ]);

    let rezervace = [];
    let problemy = [];
    let pohyby = [];
    let doklady = [];
    if (tab === 'rezervace') {
      rezervace = await sql`
        SELECT r.id, r.order_id, r.kolo, r.mnozstvi, r.stav, p.nazev AS karta, so.drzet_do, so.objednavka_at,
               o.order_number, o.status, o.payment_method, o.paid_at, s.name AS eshop
          FROM sklad_rezervace r
          JOIN sklad_polozky p ON p.id = r.sklad_polozka_id
          JOIN sklad_objednavky so ON so.order_id = r.order_id
          JOIN shops s ON s.id = so.shop_id
          LEFT JOIN shop_orders o ON o.id = r.order_id
         WHERE r.stav IN ('aktivni','chybi')
         ORDER BY so.objednavka_at, r.order_id, p.nazev
         LIMIT 500`;
    } else if (tab === 'problemy') {
      problemy = await sql`
        SELECT pr.id, pr.druh, pr.text, pr.order_id, pr.sklad_polozka_id, pr.vznikl_at, o.order_number
          FROM obchod_problemy pr LEFT JOIN shop_orders o ON o.id = pr.order_id
         WHERE pr.vyresen_at IS NULL AND pr.druh = ANY(${DRUHY_PROBLEMU_SKLADU})
         ORDER BY pr.vznikl_at DESC, pr.id DESC LIMIT 200`;
    } else if (tab === 'pohyby') {
      pohyby = await sql`
        SELECT h.id, h.druh, h.mnozstvi, h.nakupni_cena, h.order_id, h.poznamka, h.created_at,
               p.id AS karta_id, p.nazev AS karta, d.id AS doklad_id, d.cislo AS doklad, o.order_number,
               u.first_name, u.last_name
          FROM sklad_pohyby h
          JOIN sklad_polozky p ON p.id = h.sklad_polozka_id
          LEFT JOIN sklad_doklady d ON d.id = h.doklad_id
          LEFT JOIN shop_orders o ON o.id = h.order_id
          LEFT JOIN users u ON u.id = h.created_by
         ORDER BY h.created_at DESC, h.id DESC LIMIT 200`;
    } else if (tab === 'doklady') {
      doklady = await sql`
        SELECT d.id, d.cislo, d.druh, d.dodavatel, d.order_id, d.created_at, o.order_number,
               (SELECT count(*)::int FROM sklad_pohyby h WHERE h.doklad_id = d.id) AS radku,
               COALESCE((SELECT SUM(h.mnozstvi) FROM sklad_pohyby h WHERE h.doklad_id = d.id), 0)::int AS kusu
          FROM sklad_doklady d LEFT JOIN shop_orders o ON o.id = d.order_id
         ORDER BY d.created_at DESC, d.id DESC LIMIT 200`;
    }

    const zalozky = ZALOZKY.map(([klic, popisek]) => ({
      klic, popisek, pocet: klic === 'rezervace' ? pocty.rezervace : klic === 'problemy' ? pocty.problemy : null,
    }));
    return vykresli(reply, request, 'sklad', {
      pageTitle: 'Sklad', tab, zalozky, karty, rezervace, problemy, pohyby, doklady,
      dorovnani: stavDorovnani({ beh, sledovanychEshopu: pocty.sledovanych, ted: beh?.ted ?? new Date() }),
      ulozeno: hlaskaUlozeno(request.query),
      error: CHYBY[parametr(request.query.error)] || null,
    });
  });

  // ── Karta ────────────────────────────────────────────────────
  fastify.get('/obchod/sklad/karty/:id', async (request, reply) => {
    const k = request.kartaSkladu;
    const [stav, pohyby, rezervace, vazby] = await Promise.all([
      S.stavKaret(sql, [k.id]),
      sql`
        SELECT h.id, h.druh, h.mnozstvi, h.nakupni_cena, h.order_id, h.poznamka, h.created_at,
               d.id AS doklad_id, d.cislo AS doklad, o.order_number
          FROM sklad_pohyby h
          LEFT JOIN sklad_doklady d ON d.id = h.doklad_id
          LEFT JOIN shop_orders o ON o.id = h.order_id
         WHERE h.sklad_polozka_id = ${k.id}
         ORDER BY h.created_at DESC, h.id DESC LIMIT 200`,
      sql`
        SELECT r.order_id, r.kolo, r.mnozstvi, r.stav, o.order_number, o.status
          FROM sklad_rezervace r LEFT JOIN shop_orders o ON o.id = r.order_id
         WHERE r.sklad_polozka_id = ${k.id} AND r.stav IN ('aktivni','chybi')
         ORDER BY r.created_at, r.id`,
      sql`
        SELECT v.sku, v.pocet, s.name AS eshop
          FROM sklad_vazby v JOIN shops s ON s.id = v.shop_id
         WHERE v.sklad_polozka_id = ${k.id} ORDER BY s.name, v.sku`,
    ]);
    return vykresli(reply, request, 'sklad-karta', {
      pageTitle: k.nazev, k, stav: stav.get(k.id), pohyby, rezervace, vazby,
      posledniCena: await S.posledniNakupniCena(sql, k.id),
      ulozeno: hlaskaUlozeno(request.query),
      error: CHYBY[parametr(request.query.error)] || null,
    });
  });

  fastify.post('/obchod/sklad/karty/:id', async (request, reply) => {
    const k = request.kartaSkladu;
    const b = request.body ?? {};
    const nazev = parametr(b.nazev);
    const poznamka = String(b.poznamka ?? '').replace(/\0/g, '').trim();
    const url = `${CESTA}/karty/${k.id}`;
    if (!nazev || nazev.length > 200) return reply.redirect(`${url}?error=nazev`);
    if (poznamka.length > 2000) return reply.redirect(`${url}?error=poznamka`);
    await sql`
      UPDATE sklad_polozky SET nazev = ${nazev}, poznamka = ${poznamka}, aktivni = ${parametr(b.aktivni) === '1'}, modified_at = NOW()
       WHERE id = ${k.id}`;
    return reply.redirect(`${url}?saved=karta`);
  });

  // ── Příjem ───────────────────────────────────────────────────
  const formularPrijmu = async (reply, request, { hodnoty = {}, error = null } = {}) => vykresli(reply, request, 'sklad-formular', {
    pageTitle: 'Příjem zboží', druh: 'prijem', karty: await kartyProFormular(),
    radku: Math.max(RADKU_PRIJMU, Number(hodnoty.radku) || 0), hodnoty, klic: hodnoty.klic || novyKlic(), error,
  });

  fastify.get('/obchod/sklad/prijem', async (request, reply) => {
    const karta = celeCislo(request.query.karta);
    return formularPrijmu(reply, request, { hodnoty: karta ? { karta_0: String(karta) } : {} });
  });

  fastify.post('/obchod/sklad/prijem', async (request, reply) => {
    const b = request.body ?? {};
    const hodnoty = { ...b, klic: parametr(b.klic) };
    const chyba = (kod) => formularPrijmu(reply, request, { hodnoty, error: CHYBY[kod] ?? CHYBY.prazdny });
    const radky = [];
    for (let i = 0; i < MAX_RADKU; i++) {
      const karta = parametr(b[`karta_${i}`]);
      const pocet = parametr(b[`pocet_${i}`]);
      const cena = parametr(b[`cena_${i}`]);
      if (!karta && !pocet && !cena) continue;
      const kartaId = celeCislo(karta);
      if (!kartaId) return chyba('karta');
      const n = pocetZFormulare(pocet);
      if (!n) return chyba('pocet');
      const c = castkaZFormulare(cena);
      if (Number.isNaN(c) || (c !== null && c >= 1_000_000)) return chyba('cena');
      radky.push({ kartaId, pocet: n, cena: c });
    }
    if (!radky.length) return chyba('prazdny');
    const vedlejsi = castkaZFormulare(b.vedlejsi) ?? 0;
    if (Number.isNaN(vedlejsi)) return chyba('vedlejsi');
    const cisloNabidky = parametr(b.nabidka).slice(0, 50);
    let nakupniDokladId = null;
    if (cisloNabidky) {
      const [n] = await sql`SELECT id FROM nakupni_doklady WHERE cislo = ${cisloNabidky} AND druh = 'prijata_nabidka'`;
      if (!n) return chyba('nabidka');
      nakupniDokladId = n.id;
    }
    const klic = /^[0-9a-f-]{36}$/.test(hodnoty.klic) ? hodnoty.klic : null;
    try {
      const d = await S.transakceSkladu(sql, (tx) => S.prijem(tx, {
        radky, vedlejsiNaklady: vedlejsi, dodavatel: parametr(b.dodavatel).slice(0, 200), nakupniDokladId,
        poznamka: String(b.poznamka ?? '').trim().slice(0, 2000), klic, uzivatelId: request.user.id,
      }));
      poZapisu(request);
      request.log.info({ doklad: d.cislo, radku: radky.length, userId: request.user.id }, 'sklad: příjem');
      return reply.redirect(`${CESTA}?saved=${d.opakovani ? 'opakovani' : 'prijem'}&doklad=${encodeURIComponent(d.cislo)}`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return chyba(err.kod);
      throw err;
    }
  });

  // ── Inventura ────────────────────────────────────────────────
  const formularInventury = async (reply, request, { hodnoty = {}, error = null } = {}) => {
    const karty = await sql`
      SELECT p.id, p.kod, p.nazev FROM sklad_polozky p
       WHERE p.aktivni OR EXISTS (SELECT 1 FROM sklad_pohyby h WHERE h.sklad_polozka_id = p.id)
       ORDER BY p.nazev, p.id LIMIT 500`;
    const ids = karty.map((k) => k.id);
    const [stav, znacky, otevrene] = await Promise.all([
      S.stavKaret(sql, ids),
      S.znackyKaret(sql, ids),
      ids.length ? sql`
        SELECT r.id, r.sklad_polozka_id, r.mnozstvi, r.stav, o.order_number, o.status
          FROM sklad_rezervace r LEFT JOIN shop_orders o ON o.id = r.order_id
         WHERE r.sklad_polozka_id = ANY(${ids}::int[]) AND r.stav IN ('aktivni','chybi')
         ORDER BY r.id` : [],
    ]);
    return vykresli(reply, request, 'sklad-formular', {
      pageTitle: 'Inventura', druh: 'inventura',
      karty: karty.map((k) => ({ ...k, ...stav.get(k.id), znacka: znacky.get(k.id), otevrene: otevrene.filter((r) => r.sklad_polozka_id === k.id) })),
      hodnoty, klic: hodnoty.klic || novyKlic(), error,
    });
  };

  fastify.get('/obchod/sklad/inventura', async (request, reply) => formularInventury(reply, request));

  fastify.post('/obchod/sklad/inventura', async (request, reply) => {
    const b = request.body ?? {};
    const klic = /^[0-9a-f-]{36}$/.test(parametr(b.klic)) ? parametr(b.klic) : null;
    const chyba = (kod, sKlicem = true) => formularInventury(reply, request, {
      hodnoty: { ...b, klic: sKlicem ? klic : null }, error: CHYBY[kod] ?? CHYBY.prazdna,
    });
    const ids = [].concat(b.karty ?? []).map(celeCislo).filter(Boolean).slice(0, 500);
    const radky = [];
    for (const id of ids) {
      const napocitano = pocetZFormulare(b[`napocitano_${id}`]);
      if (napocitano === null) continue;
      if (Number.isNaN(napocitano)) return chyba('pocet');
      radky.push({
        kartaId: id, napocitano, znacka: parametr(b[`znacka_${id}`]),
        odeslane: [].concat(b[`odeslane_${id}`] ?? []).map(String).filter((x) => /^\d{1,18}$/.test(x)),
      });
    }
    if (!radky.length) return chyba('prazdna');
    try {
      const d = await S.transakceSkladu(sql, (tx) => S.inventura(tx, {
        radky, klic, uzivatelId: request.user.id, poznamka: String(b.poznamka ?? '').trim().slice(0, 2000),
      }));
      poZapisu(request);
      request.log.info({ doklad: d.cislo, karet: radky.length, userId: request.user.id }, 'sklad: inventura');
      return reply.redirect(`${CESTA}?saved=${d.opakovani ? 'opakovani' : 'inventura'}&doklad=${encodeURIComponent(d.cislo)}`);
    } catch (err) {
      // Po změně stavu nový náhled se značkami a s novým klíčem (starý formulář už neplatí).
      if (err instanceof S.ChybaSkladu) return chyba(err.kod, err.kod !== 'inventura-zmena');
      throw err;
    }
  });

  // ── Oprava ───────────────────────────────────────────────────
  const formularOpravy = async (reply, request, { hodnoty = {}, error = null } = {}) => vykresli(reply, request, 'sklad-formular', {
    pageTitle: 'Oprava stavu', druh: 'oprava', karty: await kartyProFormular(), hodnoty, klic: hodnoty.klic || novyKlic(), error,
  });

  fastify.get('/obchod/sklad/oprava', async (request, reply) => {
    const karta = celeCislo(request.query.karta);
    return formularOpravy(reply, request, { hodnoty: karta ? { karta: String(karta) } : {} });
  });

  fastify.post('/obchod/sklad/oprava', async (request, reply) => {
    const b = request.body ?? {};
    const hodnoty = { ...b, klic: parametr(b.klic) };
    const chyba = (kod) => formularOpravy(reply, request, { hodnoty, error: CHYBY[kod] ?? CHYBY.pocet });
    const kartaId = celeCislo(b.karta);
    if (!kartaId) return chyba('karta');
    const mnozstvi = celeSeZnamenkem(b.mnozstvi);
    if (!mnozstvi) return chyba('pocet');
    const duvod = [parametr(b.duvod), parametr(b.poznamka)].filter(Boolean).join(': ').slice(0, 500);
    const klic = /^[0-9a-f-]{36}$/.test(hodnoty.klic) ? hodnoty.klic : null;
    try {
      const d = await S.transakceSkladu(sql, (tx) => S.oprava(tx, { kartaId, mnozstvi, poznamka: duvod, klic, uzivatelId: request.user.id }));
      poZapisu(request);
      request.log.info({ doklad: d.cislo, karta: kartaId, mnozstvi, userId: request.user.id }, 'sklad: oprava');
      return reply.redirect(`${CESTA}?saved=${d.opakovani ? 'opakovani' : 'oprava'}&doklad=${encodeURIComponent(d.cislo)}`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return chyba(err.kod);
      throw err;
    }
  });

  // ── Vratka ───────────────────────────────────────────────────
  const formularVratky = async (reply, request, { orderId = '', hodnoty = {}, error = null } = {}) => {
    let objednavka = null;
    let karty = [];
    let kandidati = [];
    if (orderId) {
      [objednavka] = await sql`
        SELECT so.order_id, o.order_number, o.status, s.name AS eshop
          FROM sklad_objednavky so JOIN shops s ON s.id = so.shop_id
          LEFT JOIN shop_orders o ON o.id = so.order_id
         WHERE so.order_id = ${orderId}`;
      if (objednavka) {
        karty = await sql`
          SELECT p.id, p.kod, p.nazev, SUM(r.mnozstvi - r.vraceno)::int AS lze
            FROM sklad_rezervace r JOIN sklad_polozky p ON p.id = r.sklad_polozka_id
           WHERE r.order_id = ${orderId} AND r.stav = 'vydana'
           GROUP BY p.id ORDER BY p.nazev, p.id`;
      }
    } else {
      kandidati = await sql`
        SELECT r.order_id, o.order_number, o.status, SUM(r.mnozstvi - r.vraceno)::int AS lze, max(r.zmeneno_at) AS kdy
          FROM sklad_rezervace r LEFT JOIN shop_orders o ON o.id = r.order_id
         WHERE r.stav = 'vydana' AND r.vraceno < r.mnozstvi
         GROUP BY r.order_id, o.order_number, o.status
         ORDER BY max(r.zmeneno_at) DESC LIMIT 50`;
    }
    return vykresli(reply, request, 'sklad-formular', {
      pageTitle: 'Vratka', druh: 'vratka', objednavka, karty, kandidati, hodnoty, klic: hodnoty.klic || novyKlic(),
      error: error ?? (orderId && !objednavka ? CHYBY.nesledovana : null),
    });
  };

  fastify.get('/obchod/sklad/vratka', async (request, reply) => {
    const orderId = parametr(request.query.order);
    return formularVratky(reply, request, { orderId: VZOR_OBJEDNAVKY.test(orderId) ? orderId : '' });
  });

  fastify.post('/obchod/sklad/vratka', async (request, reply) => {
    const b = request.body ?? {};
    const orderId = parametr(b.order);
    if (!VZOR_OBJEDNAVKY.test(orderId)) return reply.redirect(`${CESTA}/vratka`);
    const hodnoty = { ...b, klic: parametr(b.klic) };
    const chyba = (kod) => formularVratky(reply, request, { orderId, hodnoty, error: CHYBY[kod] ?? CHYBY.pocet });
    const polozky = [];
    for (const [k, v] of Object.entries(b)) {
      const m = /^pocet_(\d{1,9})$/.exec(k);
      if (!m) continue;
      const pocet = pocetZFormulare(v);
      if (pocet === null || pocet === 0) continue;
      if (Number.isNaN(pocet)) return chyba('pocet');
      polozky.push({ kartaId: Number(m[1]), pocet });
    }
    if (!polozky.length) return chyba('prazdna');
    const klic = /^[0-9a-f-]{36}$/.test(hodnoty.klic) ? hodnoty.klic : null;
    try {
      const d = await S.transakceSkladu(sql, (tx) => S.vratka(tx, {
        orderId, polozky, klic, uzivatelId: request.user.id, poznamka: String(b.poznamka ?? '').trim().slice(0, 2000),
      }));
      poZapisu(request);
      request.log.info({ doklad: d.cislo, objednavka: orderId, userId: request.user.id }, 'sklad: vratka');
      return reply.redirect(`${CESTA}?saved=${d.opakovani ? 'opakovani' : 'vratka'}&doklad=${encodeURIComponent(d.cislo)}`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return chyba(err.kod);
      throw err;
    }
  });

  // ── Odesláno: výdej objednávky hned ──────────────────────────
  fastify.post('/obchod/sklad/objednavky/:oid/odeslano', async (request, reply) => {
    const orderId = parametr(request.params.oid);
    if (!VZOR_OBJEDNAVKY.test(orderId)) return reply.code(404).send('Objednávka nenalezena');
    try {
      const v = await S.transakceSkladu(sql, (tx) => S.vydejObjednavky(tx, orderId, { uzivatelId: request.user.id }));
      poZapisu(request);
      request.log.info({ objednavka: orderId, ...v, userId: request.user.id }, 'sklad: odesláno');
      return reply.redirect(`${CESTA}?tab=rezervace&saved=odeslano`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return reply.redirect(`${CESTA}?tab=rezervace&error=${encodeURIComponent(err.kod)}`);
      throw err;
    }
  });

  // ── Ruční vyřešení problému skladu ───────────────────────────
  fastify.post('/obchod/sklad/problemy/:pid/vyresit', async (request, reply) => {
    const pid = parametr(request.params.pid);
    const [p] = /^\d{1,18}$/.test(pid) ? await sql`
      UPDATE obchod_problemy SET vyresen_at = now(), vyresil = ${request.user.id}, jak_vyreseno = 'rucne'
       WHERE id = ${pid} AND vyresen_at IS NULL AND druh = ANY(${DRUHY_PROBLEMU_SKLADU})
      RETURNING id, druh` : [];
    if (!p) return reply.redirect(`${CESTA}?tab=problemy&error=problem`);
    request.log.info({ problem: p.id, druh: p.druh, userId: request.user.id }, 'sklad: problém vyřešen ručně');
    return reply.redirect(`${CESTA}?tab=problemy&saved=problem`);
  });

  // ── Doklad ───────────────────────────────────────────────────
  fastify.get('/obchod/sklad/doklady/:did', async (request, reply) => {
    const d = request.dokladSkladu;
    const [pohyby, inventura, [obj], [nabidka], [kdo]] = await Promise.all([
      sql`
        SELECT h.druh, h.mnozstvi, h.nakupni_cena, h.order_id, p.id AS karta_id, p.kod, p.nazev, o.order_number
          FROM sklad_pohyby h JOIN sklad_polozky p ON p.id = h.sklad_polozka_id
          LEFT JOIN shop_orders o ON o.id = h.order_id
         WHERE h.doklad_id = ${d.id} ORDER BY h.id`,
      sql`
        SELECT r.na_sklade_pred, r.vydano_odeslane, r.napocitano, p.id AS karta_id, p.kod, p.nazev
          FROM sklad_inventury_radky r JOIN sklad_polozky p ON p.id = r.sklad_polozka_id
         WHERE r.doklad_id = ${d.id} ORDER BY p.nazev, p.id`,
      d.order_id ? sql`SELECT order_number FROM shop_orders WHERE id = ${d.order_id}` : [],
      d.nakupni_doklad_id ? sql`SELECT id, cislo FROM nakupni_doklady WHERE id = ${d.nakupni_doklad_id}` : [],
      d.created_by ? sql`SELECT first_name, last_name FROM users WHERE id = ${d.created_by}` : [],
    ]);
    return vykresli(reply, request, 'sklad-doklad', {
      pageTitle: `${POPISY_DOKLADU[d.druh]} ${d.cislo}`, d, pohyby, inventura,
      objednavka: obj ?? null, nabidka: nabidka ?? null, kdo: kdo ?? null,
    });
  });
}
