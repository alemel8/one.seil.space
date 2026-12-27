// Obchod → Sklad (právo obchod.sklad): stav skladových karet, rezervace
// objednávek s „Odesláno“, problémy s návodem, pohyby a doklady; příjem
// zboží (i k přijaté faktuře, předvyplněný z vydaných objednávek k ní,
// migrace 083), kontrola dodávky Dorazilo k faktuře s vydanými objednávkami
// e-shopů (src/dodavka-nakupu.js, migrace 093), inventura, oprava stavu a vratka; karty
// a vazby SKU bez katalogu (Evidence: Dílna, Toneráček, migrace 072). Zápis jde přes jádro skladu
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
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import * as S from '../sklad.js';
import * as R from '../inventura-rozpracovana.js';
import { POMOCNE_SKU } from '../katalog.js';
import { odesliUpozorneni } from '../obchod-upozorneni.js';
import { konfiguraceNakupu, polozkyNakupu, popisStavuNakupu, smiNakup } from '../nakupni-doklady.js';
import { naCesteKaret } from '../rozpad-nakupu.js';
import { CHYBY_DODAVKY, ChybaDodavky, podkladyDodavky, potvrdDodavku } from '../dodavka-nakupu.js';

const CESTA = '/obchod/sklad';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';

const ZALOZKY = Object.freeze([['stav', 'Stav'], ['rezervace', 'Rezervace'], ['problemy', 'Problémy'], ['pohyby', 'Pohyby'], ['doklady', 'Doklady']]);

/** Problémy skladu (katalog má objednavka-mimo-pokladnu a soucet-nesouhlasi). */
export const DRUHY_PROBLEMU_SKLADU = Object.freeze([
  'nekryta-rezervace', 'zaplaceno-bez-zbozi', 'storno-po-vydeji', 'vracena-z-vyrizene',
  'neznamy-sku', 'zaporny-stav', 'invarianty', 'dorovnani-selhalo', 'faktura-smazana', 'dodavka-chybi',
]);

export const POPISY_DOKLADU = Object.freeze({ prijem: 'Příjemka', vydej: 'Výdejka', inventura: 'Inventura', vratka: 'Vratka', oprava: 'Oprava' });
export const POPISY_POHYBU = Object.freeze({ prijem: 'Příjem', vydej: 'Výdej', vratka: 'Vratka', inventura: 'Inventura', oprava: 'Oprava' });
export const POPISY_REZERVACE = Object.freeze({ aktivni: 'Drží kus', chybi: 'Chybí kus', vydana: 'Odesláno', uvolnena: 'Uvolněno' });

const RADKU_PRIJMU = 8;
/** Karet na stránku přehledu a inventury. */
const KARET_NA_STRANKU = 100;
/** Filtr inventury podle toho, co je napočítané. */
const STAVY_INVENTURY = Object.freeze({ zbyva: 'Zbývá napočítat', napocitane: 'Napočítané', rozdil: 'S rozdílem', zmenene: 'Ke kontrole' });
/** Nejvíc řádků seznamu „kód;počet“ pro inventuru. */
const MAX_SEZNAM = 500;
const POMOCNE = Object.freeze([...POMOCNE_SKU]);
const MAX_RADKU = 50;
/** Po kolika sekundách bez běhu je dorovnání „stojí“. */
const DOROVNANI_STOJI_S = 300;
const VZOR_DOKLADU = /^(PR|VY|IV|VR|OP)\d{2}-\d{4,}$/;
const VZOR_OBJEDNAVKY = /^[A-Za-z0-9_.:-]{1,100}$/;
const VZOR_FAKTURY = /^[A-Za-z0-9_.:-]{1,100}$/;
/** Nejvýš řádků v náhledu „Karty z prodaného zboží“. */
const MAX_Z_PRODEJE = 500;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = Object.freeze({
  __proto__: null,
  pocet: 'Počet musí být celé číslo, u příjmu a vratky kladné.',
  cena: 'Cena za kus musí být číslo od 0 do 999 999 Kč bez DPH, nejvýš na 4 desetinná místa.',
  vedlejsi: 'Vedlejší náklady musí být číslo od 0 Kč.',
  'vedlejsi-bez-cen': 'Vedlejší náklady jde rozpočítat jen na řádky s cenou. Vyplňte cenu aspoň u jednoho řádku.',
  prazdny: 'Vyplňte aspoň jeden řádek.',
  prazdna: 'Vyplňte aspoň jeden řádek.',
  karta: 'Vyberte skladovou kartu: napište její kód, kód dodavatele nebo část názvu a vyberte z nabídky.',
  'karta-vice': 'Tenhle kód dodavatele má víc karet. Napište kód karty.',
  seznam: 'Seznam pro inventuru: na každý řádek kód karty (nebo kód dodavatele), středník a počet kusů, nejvýš 500 řádků.',
  duvod: 'Napište důvod opravy.',
  'inventura-zmena': 'Od napočítání se u některých karet změnil stav (prodej, příjem nebo výdej), nic se nezaúčtovalo. Zkontrolujte je, potvrďte „Počet platí“ nebo opravte počet a zaúčtujte znovu.',
  'inventura-moc': 'V jedné inventuře smí být nejvýš 2000 karet.',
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
  faktura: 'Přijatá faktura nenalezena.',
  kod: 'Kód karty: písmena bez diakritiky, číslice, tečka, pomlčka nebo podtržítko, nejvýš 40 znaků.',
  'kod-obsazeny': 'Karta s tímto kódem už existuje. Zvolte jiný kód, nebo připojte SKU k existující kartě.',
  'kod-dodavatele': 'Kód dodavatele má nejvýš 60 znaků.',
  sku: 'Vyplňte SKU z e-shopu (nejvýš 100 znaků, ne doprava, dobírka ani sleva).',
  eshop: 'Vyberte e-shop.',
  vazba: 'Vazba nenalezena.',
  vyber: 'Vyberte aspoň jedno zboží.',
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
  'karta-nova': 'Karta založena.',
  vazba: 'Vazba SKU uložena.',
  'vazba-odebrana': 'Vazba SKU odebrána.',
  'z-prodeje': 'Karty z prodaného zboží založeny a SKU připojena.',
  dodavka: 'Dodávka potvrzena: zboží je naskladněné a kusy vydané přijatým objednávkám.',
});

/** Nejvíc vydaných objednávek a řádků v jednom formuláři Dorazilo. */
const MAX_VO_DODAVKY = 50;
const MAX_RADKU_DODAVKY = 500;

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

/** Hláška chyby skladu; u karty s textem z formuláře. */
export function textChyby(err, zaloha = CHYBY.prazdny) {
  const t = err?.detail?.text;
  if (err?.kod === 'karta' && t) return `Karta „${t}“ neexistuje. Napište kód karty, kód dodavatele nebo část názvu a vyberte z nabídky.`;
  if (err?.kod === 'karta-vice' && t) return `Kód dodavatele „${t}“ má víc karet. Napište kód karty.`;
  return CHYBY[err?.kod] ?? zaloha;
}

/** Filtry seznamu karet z adresy: hledání, e-shop, jen se zásobou nebo rezervací. */
function filtrKaret(query) {
  return { q: parametr(query.q).slice(0, 200), eshop: celeCislo(query.eshop), zasoba: parametr(query.zasoba) === '1' };
}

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
    const pocet = parametr(query.pocet);
    return text
      ? `${text}${VZOR_DOKLADU.test(doklad) ? ` Doklad ${doklad}.` : ''}${/^\d{1,4}$/.test(pocet) ? ` Počet: ${pocet}.` : ''}`
      : null;
  };

  /** WHERE nad `sklad_polozky p` podle filtru (hledání, e-shop, jen se zásobou nebo rezervací). */
  const podminkaKaret = ({ q, eshop, zasoba }) => sql`
    ${S.podminkaHledani(sql, q)}
    ${eshop ? sql`AND EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.sklad_polozka_id = p.id AND v.shop_id = ${eshop})` : sql``}
    ${zasoba ? sql`AND (COALESCE((SELECT SUM(mnozstvi) FROM sklad_pohyby h WHERE h.sklad_polozka_id = p.id), 0) <> 0
                    OR EXISTS (SELECT 1 FROM sklad_rezervace r WHERE r.sklad_polozka_id = p.id AND r.stav IN ('aktivni','chybi')))` : sql``}`;

  /** Kód karty pro předvyplnění pole (z ?karta=ID). */
  const kodKartyPodleId = async (id) => {
    if (!id) return '';
    const [k] = await sql`SELECT kod FROM sklad_polozky WHERE id = ${id}`;
    return k?.kod ?? '';
  };
  const eshopy = () => sql`SELECT id, name FROM shops ORDER BY active DESC, name, id`;

  /** Přijatá faktura pro příjemku: hlavička, PDF a příjemky, které k ní už jsou. */
  const fakturaProPrijem = async (id) => {
    if (!VZOR_FAKTURY.test(id)) return null;
    const [f] = await sql`
      SELECT id, number, supplier_number, supplier, supplier_ico, issue_date, amount, vat_amount, total_amount, currency,
             (attachment_path IS NOT NULL OR pdf_path IS NOT NULL) AS ma_pdf
        FROM accounting_invoices WHERE id = ${id} AND type = 'received'`;
    if (!f) return null;
    f.prijemky = await sql`
      SELECT d.id, d.cislo, d.created_at,
             COALESCE(SUM(h.mnozstvi * h.nakupni_cena), 0)::numeric(14,2) AS castka,
             COALESCE(SUM(h.mnozstvi), 0)::int AS kusu,
             count(*) FILTER (WHERE h.nakupni_cena IS NULL)::int AS bez_ceny
        FROM sklad_doklady d LEFT JOIN sklad_pohyby h ON h.doklad_id = d.id
       WHERE d.faktura_id = ${id} AND d.druh = 'prijem'
       GROUP BY d.id ORDER BY d.created_at, d.id`;
    f.naskladneno = f.prijemky.reduce((a, d) => a + Number(d.castka), 0);
    return f;
  };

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
    const filtr = filtrKaret(request.query);
    const podminka = podminkaKaret(filtr);
    // Počet dřív než stránka: číslo stránky se omezí podle něj (src/strankovani.js).
    const [{ celkem }] = tab === 'stav' ? await sql`SELECT count(*)::int AS celkem FROM sklad_polozky p WHERE ${podminka}` : [{ celkem: 0 }];
    const strany = strankovani({ cesta: CESTA, query: request.query, celkem, naStranku: KARET_NA_STRANKU, zachovat: ['q', 'eshop', 'zasoba'] });
    const [karty, [pocty], [beh]] = await Promise.all([
      tab !== 'stav' ? [] : sql`
        WITH stranka AS (
          SELECT p.* FROM sklad_polozky p WHERE ${podminka}
           ORDER BY p.aktivni DESC, p.nazev, p.id
           LIMIT ${strany.naStranku} OFFSET ${strany.offset})
        SELECT p.id, p.kod, p.nazev, p.aktivni, p.kod_dodavatele,
               COALESCE((SELECT SUM(mnozstvi) FROM sklad_pohyby WHERE sklad_polozka_id = p.id), 0)::int AS na_sklade,
               COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav = 'aktivni'), 0)::int AS aktivni_rez,
               COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav = 'chybi'), 0)::int AS chybi,
               (SELECT nakupni_cena FROM sklad_pohyby
                 WHERE sklad_polozka_id = p.id AND druh = 'prijem' AND nakupni_cena IS NOT NULL
                 ORDER BY created_at DESC, id DESC LIMIT 1) AS posledni_cena,
               (SELECT string_agg(s.name || ' · ' || v.sku || CASE WHEN v.pocet > 1 THEN ' ×' || v.pocet ELSE '' END, ', ' ORDER BY s.name)
                  FROM sklad_vazby v JOIN shops s ON s.id = v.shop_id WHERE v.sklad_polozka_id = p.id) AS vazby
          FROM stranka p
         ORDER BY p.aktivni DESC, p.nazev, p.id`,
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
        SELECT pr.id, pr.druh, pr.text, pr.predmet, pr.order_id, pr.shop_id, pr.sklad_polozka_id, pr.vznikl_at, o.order_number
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
      filtr, strany, eshopy: tab === 'stav' ? await eshopy() : [],
      dorovnani: stavDorovnani({ beh, sledovanychEshopu: pocty.sledovanych, ted: beh?.ted ?? new Date() }),
      ulozeno: hlaskaUlozeno(request.query),
      error: CHYBY[parametr(request.query.error)] || null,
    });
  });

  // ── Návrhy karet k psaní do pole (příjem, oprava) ─────────────
  fastify.get('/obchod/sklad/karty/hledat', async (request, reply) => {
    const karty = await S.hledejKarty(sql, parametr(request.query.q).slice(0, 200));
    return reply.header('Cache-Control', 'no-store').send({
      karty: karty.map((k) => ({ kod: k.kod, nazev: k.nazev, kodDodavatele: k.kod_dodavatele })),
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
        SELECT v.shop_id, v.sku, v.pocet, s.name AS eshop
          FROM sklad_vazby v JOIN shops s ON s.id = v.shop_id
         WHERE v.sklad_polozka_id = ${k.id} ORDER BY s.name, v.sku`,
    ]);
    // Kusy na cestě z vydaných objednávek zboží (rozpad, migrace 093); odkaz jen s právem na objednávky zboží.
    const vidiNakupy = smiNakup(request.user, 'vydana_objednavka');
    const cestaNakupu = konfiguraceNakupu('vydana_objednavka').cesta;
    const naCeste = ((await naCesteKaret(sql, [k.id])).get(k.id) ?? [])
      .filter((x) => x.objednano > x.prijato || x.proObjednavky > 0)
      .map((x) => ({
        ...x, stavText: popisStavuNakupu('vydana_objednavka', x.stav),
        url: vidiNakupy ? `${cestaNakupu}/${encodeURIComponent(x.dokladId)}` : null,
      }));
    return vykresli(reply, request, 'sklad-karta', {
      pageTitle: k.nazev, k, stav: stav.get(k.id), pohyby, rezervace, vazby, eshopy: await eshopy(), naCeste,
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
    const kodDodavatele = parametr(b.kod_dodavatele);
    const url = `${CESTA}/karty/${k.id}`;
    if (!nazev || nazev.length > 200) return reply.redirect(`${url}?error=nazev`);
    if (poznamka.length > 2000) return reply.redirect(`${url}?error=poznamka`);
    if (kodDodavatele.length > 60) return reply.redirect(`${url}?error=kod-dodavatele`);
    await sql`
      UPDATE sklad_polozky SET nazev = ${nazev}, poznamka = ${poznamka}, kod_dodavatele = ${kodDodavatele},
             aktivni = ${parametr(b.aktivni) === '1'}, modified_at = NOW()
       WHERE id = ${k.id}`;
    return reply.redirect(`${url}?saved=karta`);
  });

  // Vazba SKU e-shopu na kartu (× kusů karty v jednom kusu SKU).
  fastify.post('/obchod/sklad/karty/:id/vazby', async (request, reply) => {
    const k = request.kartaSkladu;
    const b = request.body ?? {};
    const url = `${CESTA}/karty/${k.id}`;
    const shopId = celeCislo(b.eshop);
    if (!shopId) return reply.redirect(`${url}?error=eshop#vazby`);
    const pocet = pocetZFormulare(b.pocet) ?? 1;
    try {
      const v = await S.transakceSkladu(sql, (tx) => S.pridejVazbu(tx, { shopId, sku: b.sku, kartaId: k.id, pocet, uzivatelId: request.user.id }));
      request.log.info({ karta: k.id, eshop: shopId, sku: v.sku, pocet, userId: request.user.id }, 'sklad: vazba SKU');
      return reply.redirect(`${url}?saved=vazba#vazby`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return reply.redirect(`${url}?error=${encodeURIComponent(err.kod)}#vazby`);
      throw err;
    }
  });

  fastify.post('/obchod/sklad/karty/:id/vazby/odebrat', async (request, reply) => {
    const k = request.kartaSkladu;
    const b = request.body ?? {};
    const url = `${CESTA}/karty/${k.id}`;
    const shopId = celeCislo(b.eshop);
    const ok = shopId ? await S.transakceSkladu(sql, (tx) => S.odeberVazbu(tx, { shopId, sku: b.sku, kartaId: k.id })) : false;
    if (!ok) return reply.redirect(`${url}?error=vazba#vazby`);
    request.log.info({ karta: k.id, eshop: shopId, sku: parametr(b.sku), userId: request.user.id }, 'sklad: vazba SKU odebrána');
    return reply.redirect(`${url}?saved=vazba-odebrana#vazby`);
  });

  // ── Nová karta (bez katalogu) ────────────────────────────────
  const formularKarty = async (reply, request, { hodnoty = {}, error = null } = {}) => vykresli(reply, request, 'sklad-formular', {
    pageTitle: 'Nová skladová karta', druh: 'karta', eshopy: await eshopy(), hodnoty, error,
  });

  fastify.get('/obchod/sklad/karty/nova', async (request, reply) => formularKarty(reply, request, {
    hodnoty: { eshop: String(celeCislo(request.query.eshop) ?? ''), sku: parametr(request.query.sku).slice(0, 100) },
  }));

  fastify.post('/obchod/sklad/karty/nova', async (request, reply) => {
    const b = request.body ?? {};
    const hodnoty = { ...b };
    const nazev = parametr(b.nazev);
    const kodDodavatele = parametr(b.kod_dodavatele);
    const sku = parametr(b.sku);
    const shopId = celeCislo(b.eshop);
    const kod = parametr(b.kod) || kodDodavatele || sku || nazev;
    if (!nazev || nazev.length > 200) return formularKarty(reply, request, { hodnoty, error: CHYBY.nazev });
    if (sku && !shopId) return formularKarty(reply, request, { hodnoty, error: CHYBY.eshop });
    const pocet = pocetZFormulare(b.pocet) ?? 1;
    try {
      const karta = await S.transakceSkladu(sql, async (tx) => {
        const r = await S.zalozKartu(tx, {
          kod, nazev, kodDodavatele, poznamka: String(b.poznamka ?? '').trim(), uzivatelId: request.user.id,
        });
        if (sku) await S.pridejVazbu(tx, { shopId, sku, kartaId: r.id, pocet, uzivatelId: request.user.id });
        return r;
      });
      request.log.info({ karta: karta.id, kod: karta.kod, userId: request.user.id }, 'sklad: nová karta');
      return reply.redirect(`${CESTA}/karty/${karta.id}?saved=karta-nova`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return formularKarty(reply, request, { hodnoty, error: CHYBY[err.kod] ?? CHYBY.nazev });
      throw err;
    }
  });

  // ── Karty z prodaného zboží (start Evidence) ─────────────────
  // SKU z objednávek e-shopu, která ještě nemají vazbu: návrh karty
  // (kód ze SKU, název z poslední objednávky, kód dodavatele z exportu
  // do skladu). Existuje-li karta s navrženým kódem, SKU se k ní připojí.
  const neprirazenaSku = async (shopId) => {
    const radky = await sql`
        SELECT upper(btrim(i.sku)) AS sku,
               (array_agg(i.name ORDER BY o.created_at DESC, i.id DESC))[1] AS nazev,
               COALESCE((array_agg(NULLIF(btrim(i.supplier_code), '') ORDER BY o.created_at DESC, i.id DESC)
                          FILTER (WHERE btrim(i.supplier_code) <> ''))[1], '') AS kod_dodavatele,
               SUM(i.quantity)::int AS prodano, count(DISTINCT i.order_id)::int AS objednavek, max(o.created_at) AS naposledy
          FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id
         WHERE o.shop_id = ${shopId} AND btrim(i.sku) <> ''
           AND upper(btrim(i.sku)) <> ALL(${[...POMOCNE]}::text[])
           AND NOT EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.shop_id = ${shopId} AND v.sku = upper(btrim(i.sku)))
         GROUP BY upper(btrim(i.sku))
         ORDER BY max(o.created_at) DESC, upper(btrim(i.sku))
         LIMIT ${MAX_Z_PRODEJE}`;
    const kody = radky.map((r) => S.kodKarty(r.sku));
    const existujici = new Map((kody.length
      ? await sql`SELECT id, kod, nazev FROM sklad_polozky WHERE kod = ANY(${kody}::text[])` : []).map((k) => [k.kod, k]));
    return radky.map((r, i) => ({
      ...r, kod: kody[i], kodOk: /^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(kody[i]), karta: existujici.get(kody[i]) ?? null,
    }));
  };

  fastify.get('/obchod/sklad/z-prodeje', async (request, reply) => {
    const seznam = await eshopy();
    const shopId = celeCislo(request.query.eshop);
    const eshop = seznam.find((e) => e.id === shopId) ?? null;
    const sku = eshop ? await neprirazenaSku(eshop.id) : [];
    return vykresli(reply, request, 'sklad-formular', {
      pageTitle: 'Karty z prodaného zboží', druh: 'z-prodeje', eshopy: seznam, eshop, sku,
      error: CHYBY[parametr(request.query.error)] || null,
    });
  });

  fastify.post('/obchod/sklad/z-prodeje', async (request, reply) => {
    const b = request.body ?? {};
    const shopId = celeCislo(b.eshop);
    if (!shopId) return reply.redirect(`${CESTA}/z-prodeje?error=eshop`);
    const vybrane = new Set([].concat(b.sku ?? []).map((x) => S.skuVazby(x)).filter(Boolean).slice(0, MAX_Z_PRODEJE));
    if (!vybrane.size) return reply.redirect(`${CESTA}/z-prodeje?eshop=${shopId}&error=vyber`);
    // Název, kód dodavatele i existující kartu bere server z databáze, ne z formuláře.
    const radky = (await neprirazenaSku(shopId)).filter((r) => vybrane.has(r.sku) && r.kodOk);
    if (!radky.length) return reply.redirect(`${CESTA}/z-prodeje?eshop=${shopId}&error=vyber`);
    const pocet = await S.transakceSkladu(sql, async (tx) => {
      let n = 0;
      for (const r of radky) {
        const [stejna] = await tx`SELECT id FROM sklad_polozky WHERE kod = ${r.kod}`;
        const kartaId = stejna?.id ?? (await S.zalozKartu(tx, {
          kod: r.kod, nazev: String(r.nazev || r.sku).trim().slice(0, 200), kodDodavatele: r.kod_dodavatele.slice(0, 60),
          uzivatelId: request.user.id,
        })).id;
        await S.pridejVazbu(tx, { shopId, sku: r.sku, kartaId, uzivatelId: request.user.id });
        n += 1;
      }
      return n;
    });
    request.log.info({ eshop: shopId, pocet, userId: request.user.id }, 'sklad: karty z prodaného zboží');
    return reply.redirect(`${CESTA}?saved=z-prodeje&pocet=${pocet}`);
  });

  // ── Příjem ───────────────────────────────────────────────────
  const formularPrijmu = async (reply, request, { hodnoty = {}, faktura = null, zObjednavek = null, error = null } = {}) => vykresli(reply, request, 'sklad-formular', {
    pageTitle: faktura ? `Příjem k faktuře ${faktura.supplier_number || faktura.number}` : 'Příjem zboží', druh: 'prijem',
    faktura, zObjednavek,
    radku: Math.min(MAX_RADKU, Math.max(RADKU_PRIJMU, Number(hodnoty.radku) || 0)), hodnoty, klic: hodnoty.klic || novyKlic(), error,
  });

  /**
   * Řádky příjemky z vydaných objednávek zboží přiřazených k faktuře
   * (migrace 083): sečtené po kódu dodavatele a ceně, karta podle kódu jako
   * při ručním psaní (S.najdiKartu), cena jen když jsou všechny objednávky
   * bez DPH v korunách. Null, když faktura objednávky nemá. Nic nezapisuje:
   * člověk řádky zkontroluje podle faktury a zaúčtuje sám.
   */
  const radkyZObjednavek = async (faktura) => {
    const objednavky = await sql`
      SELECT d.id, d.cislo, d.mena, d.ceny_s_dph, d.shop_id, d.stav
        FROM nakupni_doklady_faktury v
        JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka'
       WHERE v.invoice_id = ${faktura.id}
       ORDER BY d.datum, d.cislo`;
    if (!objednavky.length) return null;
    // Objednávky e-shopů se naskladňují kontrolou dodávky (Dorazilo), ne touto příjemkou.
    const dodavka = objednavky.some((o) => o.shop_id && o.stav !== 'zrusena');
    const sCenou = objednavky.every((o) => !o.ceny_s_dph && (o.mena || 'CZK') === 'CZK');
    const souhrn = new Map();
    const bezKodu = [];
    for (const p of await polozkyNakupu(sql, objednavky.map((o) => o.id))) {
      if (!p.kod) { bezKodu.push(p.nazev); continue; }
      const cena = sCenou ? p.cena : null;
      const klic = `${p.kod.toUpperCase()}|${cena ?? ''}`;
      const r = souhrn.get(klic) ?? { kod: p.kod, pocet: 0, cena };
      r.pocet += p.pocet;
      souhrn.set(klic, r);
    }
    const radky = [];
    const nenalezene = [];
    for (const r of [...souhrn.values()].slice(0, MAX_RADKU)) {
      let karta = null;
      try {
        karta = await S.najdiKartu(sql, r.kod);
      } catch (err) {
        if (!(err instanceof S.ChybaSkladu)) throw err;
      }
      if (!karta) nenalezene.push(r.kod);
      radky.push({
        karta: karta ? `${karta.kod} · ${karta.nazev}`.slice(0, 100) : r.kod.slice(0, 100),
        pocet: String(Math.round(r.pocet * 1000) / 1000),
        cena: r.cena === null ? '' : String(r.cena).replace('.', ','),
      });
    }
    return {
      cisla: objednavky.map((o) => o.cislo), radky, sCenou, bezKodu, nenalezene, dodavka,
      navic: Math.max(0, souhrn.size - MAX_RADKU),
      // Příjemka k faktuře už je: řádky se znovu nepředvyplní, aby se zboží nenaskladnilo dvakrát.
      preskoceno: faktura.prijemky.length > 0,
    };
  };

  fastify.get('/obchod/sklad/prijem', async (request, reply) => {
    const kod = await kodKartyPodleId(celeCislo(request.query.karta));
    const hodnoty = kod ? { karta_0: kod } : {};
    const idFaktury = parametr(request.query.faktura);
    if (!idFaktury) return formularPrijmu(reply, request, { hodnoty });
    const faktura = await fakturaProPrijem(idFaktury);
    if (!faktura) return formularPrijmu(reply, request, { hodnoty, error: CHYBY.faktura });
    const zObjednavek = await radkyZObjednavek(faktura);
    const predvyplnit = zObjednavek && !zObjednavek.preskoceno ? zObjednavek.radky : [];
    const radkyFormulare = {};
    predvyplnit.forEach((r, i) => {
      radkyFormulare[`karta_${i}`] = r.karta;
      radkyFormulare[`pocet_${i}`] = r.pocet;
      radkyFormulare[`cena_${i}`] = r.cena;
    });
    const poznamka = `Faktura ${faktura.supplier_number || faktura.number}`
      + (predvyplnit.length ? `, objednávky ${zObjednavek.cisla.join(', ')}` : '');
    return formularPrijmu(reply, request, {
      faktura, zObjednavek,
      hodnoty: {
        ...hodnoty, ...radkyFormulare, radku: predvyplnit.length ? predvyplnit.length + 2 : undefined,
        dodavatel: faktura.supplier ?? '', poznamka: poznamka.slice(0, 2000),
      },
    });
  });

  fastify.post('/obchod/sklad/prijem', async (request, reply) => {
    const b = request.body ?? {};
    const hodnoty = { ...b, klic: parametr(b.klic) };
    const idFaktury = parametr(b.faktura);
    const faktura = idFaktury ? await fakturaProPrijem(idFaktury) : null;
    const chyba = (kod) => formularPrijmu(reply, request, { hodnoty, faktura, error: CHYBY[kod] ?? CHYBY.prazdny });
    if (idFaktury && !faktura) return chyba('faktura');
    const radky = [];
    for (let i = 0; i < MAX_RADKU; i++) {
      const karta = parametr(b[`karta_${i}`]);
      const pocet = parametr(b[`pocet_${i}`]);
      const cena = parametr(b[`cena_${i}`]);
      if (!karta && !pocet && !cena) continue;
      let kartaId;
      try {
        kartaId = (await S.najdiKartu(sql, karta))?.id;
      } catch (err) {
        if (err instanceof S.ChybaSkladu) return formularPrijmu(reply, request, { hodnoty, faktura, error: textChyby(err) });
        throw err;
      }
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
        fakturaId: faktura?.id ?? null,
        poznamka: String(b.poznamka ?? '').trim().slice(0, 2000), klic, uzivatelId: request.user.id,
      }));
      poZapisu(request);
      request.log.info({ doklad: d.cislo, radku: radky.length, faktura: faktura?.id ?? null, userId: request.user.id }, 'sklad: příjem');
      // K faktuře rovnou na doklad: tam je srovnání s částkou faktury.
      if (faktura) return reply.redirect(`${CESTA}/doklady/${d.id}?saved=${d.opakovani ? 'opakovani' : 'prijem'}`);
      return reply.redirect(`${CESTA}?saved=${d.opakovani ? 'opakovani' : 'prijem'}&doklad=${encodeURIComponent(d.cislo)}`);
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return chyba(err.kod);
      throw err;
    }
  });

  // ── Dorazilo: kontrola dodávky k přijaté faktuře ────────────
  // Faktura s vydanými objednávkami zboží e-shopů (src/dodavka-nakupu.js):
  // co dorazilo se naskladní, kusy se rovnou vydají přijatým objednávkám
  // a ve skladu zůstane zbytek balení. Pole: vo_<i>, kod_<i>_<j>, n_<i>_<j>,
  // uzavrit_<i> (1 = zbytek nedorazí), vedlejsi.
  const formularDodavky = async (reply, request, { idFaktury, hodnoty = null, error = null, ulozeno = null }) => {
    const podklady = VZOR_FAKTURY.test(idFaktury) ? await podkladyDodavky(sql, idFaktury) : null;
    if (!podklady) return reply.code(404).send('Přijatá faktura nenalezena');
    return vykresli(reply, request, 'sklad-dodavka', {
      pageTitle: `Dorazilo k faktuře ${podklady.faktura.cislo}`, ...podklady, hodnoty, error, ulozeno,
    });
  };

  fastify.get('/obchod/sklad/dodavka', async (request, reply) => formularDodavky(reply, request, {
    idFaktury: parametr(request.query.faktura), ulozeno: hlaskaUlozeno(request.query),
  }));

  fastify.post('/obchod/sklad/dodavka', async (request, reply) => {
    const b = request.body ?? {};
    const idFaktury = parametr(b.faktura);
    const chyba = (text) => formularDodavky(reply, request, { idFaktury, hodnoty: b, error: text });
    const dodano = new Map();
    const uzavrit = new Set();
    let radku = 0;
    for (let i = 0; i < MAX_VO_DODAVKY; i++) {
      const voId = parametr(b[`vo_${i}`]);
      if (!voId) continue;
      const kusy = new Map();
      for (let j = 0; radku < MAX_RADKU_DODAVKY; j++, radku++) {
        const kod = parametr(b[`kod_${i}_${j}`]);
        if (!kod) break;
        const n = pocetZFormulare(b[`n_${i}_${j}`]);
        if (Number.isNaN(n)) return chyba(CHYBY_DODAVKY.pocet);
        kusy.set(kod, (kusy.get(kod) ?? 0) + (n ?? 0));
      }
      dodano.set(voId, kusy);
      if (parametr(b[`uzavrit_${i}`]) === '1') uzavrit.add(voId);
    }
    const vedlejsi = castkaZFormulare(b.vedlejsi) ?? 0;
    if (Number.isNaN(vedlejsi)) return chyba(CHYBY_DODAVKY.vedlejsi);
    try {
      const v = await potvrdDodavku(sql, { fakturaId: idFaktury, dodano, uzavrit, vedlejsi, uzivatelId: request.user.id });
      poZapisu(request);
      const nove = v.vysledky.filter((x) => !x.opakovani);
      request.log.info({
        faktura: v.faktura.id, userId: request.user.id,
        vo: nove.map((x) => ({ cislo: x.cislo, prijemka: x.prijemka?.cislo ?? null, prijato: x.prijato, vydano: x.vydano, dodana: x.dodana })),
      }, 'sklad: dodávka k faktuře');
      return reply.redirect(`${CESTA}/dodavka?faktura=${encodeURIComponent(idFaktury)}&saved=${nove.length ? 'dodavka' : 'opakovani'}`);
    } catch (err) {
      if (err instanceof ChybaDodavky) {
        if (err.kod === 'faktura') return reply.code(404).send('Přijatá faktura nenalezena');
        const kde = err.detail?.vo ? ` (objednávka ${err.detail.vo}${err.detail.kod ? `, kód ${err.detail.kod}` : ''})` : '';
        return chyba(`${CHYBY_DODAVKY[err.kod] ?? CHYBY.prazdny}${kde}`);
      }
      if (err instanceof S.ChybaSkladu) return chyba(textChyby(err));
      throw err;
    }
  });

  // ── Inventura ────────────────────────────────────────────────
  // Napočítané kusy se ukládají hned po kartách do rozpracované inventury
  // (src/inventura-rozpracovana.js), takže filtr ani stránkování nic
  // nezahodí. Zásobu změní až zaúčtování všeho uloženého.
  const formularInventury = async (reply, request, { query = request.query, hodnoty = {}, upozorneni = [], ulozeno = null, error = null } = {}) => {
    const filtr = { ...filtrKaret(query), stav: Object.hasOwn(STAVY_INVENTURY, parametr(query.stav)) ? parametr(query.stav) : '' };
    const ulozene = await R.nactiRozpracovanou(sql);
    const idsKde = (podminka) => [...ulozene].filter(([, x]) => podminka(x)).map(([id]) => id);
    const vse = idsKde(() => true);
    const podleStavu = {
      '': sql``,
      zbyva: sql`AND NOT (p.id = ANY(${vse}::int[]))`,
      napocitane: sql`AND p.id = ANY(${vse}::int[])`,
      rozdil: sql`AND p.id = ANY(${idsKde((x) => x.rozdil !== 0)}::int[])`,
      zmenene: sql`AND p.id = ANY(${idsKde((x) => x.zmeneno)}::int[])`,
    }[filtr.stav];
    const vyber = sql`(p.aktivni OR EXISTS (SELECT 1 FROM sklad_pohyby h WHERE h.sklad_polozka_id = p.id)
                       OR p.id = ANY(${vse}::int[])) AND ${podminkaKaret(filtr)}`;
    const [{ celkem, ve_vyberu: veVyberu, hotovo }] = await sql`
      SELECT count(*) FILTER (WHERE TRUE ${podleStavu})::int AS celkem, count(*)::int AS ve_vyberu,
             count(*) FILTER (WHERE p.id = ANY(${vse}::int[]))::int AS hotovo
        FROM sklad_polozky p WHERE ${vyber}`;
    const strany = strankovani({ cesta: `${CESTA}/inventura`, query, celkem, naStranku: KARET_NA_STRANKU, zachovat: ['q', 'eshop', 'zasoba', 'stav'] });
    const karty = await sql`
      SELECT p.id, p.kod, p.nazev, p.kod_dodavatele FROM sklad_polozky p WHERE ${vyber} ${podleStavu}
       ORDER BY p.nazev, p.id LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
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
    return vykresli(reply, request, 'sklad-inventura', {
      pageTitle: 'Inventura', extraCss: `${OBCHOD_CSS}<script src="/static/js/inventura.js" defer></script>`,
      eshopy: await eshopy(), filtr, STAVY_INVENTURY, strany, upozorneni, hodnoty, ulozeno, error, klic: novyKlic(),
      ulozenych: vse.length, zmenenych: idsKde((x) => x.zmeneno).length, veVyberu, hotovo,
      karty: karty.map((k) => ({
        ...k, ...stav.get(k.id), znacka: znacky.get(k.id), ulozene: ulozene.get(k.id) ?? null,
        otevrene: otevrene.filter((r) => r.sklad_polozka_id === k.id),
      })),
    });
  };

  fastify.get('/obchod/sklad/inventura', async (request, reply) => formularInventury(reply, request, {
    ulozeno: parametr(request.query.saved) === 'zahozeno' ? 'Rozpracovaná inventura zahozena, stav skladu se nezměnil.' : null,
  }));

  // Průběžné uložení jedné karty (public/js/inventura.js). Prázdný počet uložení zruší.
  fastify.post('/obchod/sklad/inventura/karta', async (request, reply) => {
    const b = request.body ?? {};
    const kartaId = celeCislo(String(b.karta ?? ''));
    const napocitano = pocetZFormulare(String(b.napocitano ?? ''));
    if (!kartaId || Number.isNaN(napocitano)) return reply.code(400).send({ chyba: kartaId ? 'Počet musí být celé číslo od 0.' : CHYBY.znacka });
    try {
      return await R.ulozKartu(sql, {
        kartaId, napocitano, znacka: parametr(b.znacka), uzivatelId: request.user.id,
        odeslane: [].concat(b.odeslane ?? []).map(String).filter((x) => /^\d{1,18}$/.test(x)).slice(0, MAX_SEZNAM),
      });
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return reply.code(400).send({ chyba: err.kod === 'karta' ? 'Karta už neexistuje.' : (CHYBY[err.kod] ?? CHYBY.znacka) });
      throw err;
    }
  });

  // Seznam „kód;počet“ (tabulka, export z jiného systému) se uloží do
  // rozpracované inventury: zaúčtuje se až po kontrole.
  fastify.post('/obchod/sklad/inventura/seznam', async (request, reply) => {
    const text = String(request.body?.seznam ?? '').replace(/\0/g, '');
    const hodnoty = { seznam: text.slice(0, 50_000) };
    const radky = text.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
    if (!radky.length || radky.length > MAX_SEZNAM) {
      return formularInventury(reply, request, { query: {}, hodnoty, error: CHYBY.seznam });
    }
    const pocty = new Map();
    const upozorneni = [];
    for (const radek of radky) {
      const m = /^(.+?)\s*(?:;|\t|\s)\s*(\d{1,6})$/.exec(radek);
      if (!m) { upozorneni.push(`„${radek.slice(0, 80)}“: chybí počet kusů.`); continue; }
      let karta;
      try {
        karta = await S.najdiKartu(sql, m[1]);
      } catch (err) {
        if (!(err instanceof S.ChybaSkladu)) throw err;
        upozorneni.push(err.kod === 'karta-vice'
          ? `„${m[1].slice(0, 60)}“: kód dodavatele má víc karet, napište kód karty.`
          : `„${m[1].slice(0, 60)}“: karta nenalezena.`);
        continue;
      }
      if (!karta) continue;
      if (pocty.has(karta.id)) upozorneni.push(`${karta.kod}: v seznamu víckrát, počty se sečetly.`);
      pocty.set(karta.id, { kod: karta.kod, pocet: (pocty.get(karta.id)?.pocet ?? 0) + Number(m[2]) });
    }
    const [drive, znacky] = await Promise.all([R.nactiRozpracovanou(sql), S.znackyKaret(sql, [...pocty.keys()])]);
    let nacteno = 0;
    for (const [id, { kod, pocet }] of pocty) {
      if (pocet > S.MAX_KUSU) { upozorneni.push(`${kod}: počet ${pocet} je příliš vysoký.`); continue; }
      const puvodni = drive.get(id);
      if (puvodni && puvodni.napocitano !== pocet) upozorneni.push(`${kod}: dřív uložený počet ${puvodni.napocitano} se přepsal na ${pocet}.`);
      await R.ulozKartu(sql, { kartaId: id, napocitano: pocet, znacka: znacky.get(id), odeslane: puvodni?.odeslane ?? [], uzivatelId: request.user.id });
      nacteno += 1;
    }
    return formularInventury(reply, request, {
      query: nacteno ? { stav: 'napocitane' } : {}, hodnoty: nacteno ? {} : hodnoty, upozorneni,
      ulozeno: nacteno ? `Ze seznamu uloženo karet: ${nacteno}. Zkontrolujte počty a inventuru zaúčtujte.` : null,
    });
  });

  fastify.post('/obchod/sklad/inventura/zahodit', async (request, reply) => {
    const karet = await R.zahodRozpracovanou(sql);
    request.log.info({ karet, userId: request.user.id }, 'sklad: rozpracovaná inventura zahozena');
    return reply.redirect(`${CESTA}/inventura?saved=zahozeno`);
  });

  // Zaúčtuje všechno uložené, bez ohledu na filtr.
  fastify.post('/obchod/sklad/inventura', async (request, reply) => {
    const b = request.body ?? {};
    const klic = /^[0-9a-f-]{36}$/.test(parametr(b.klic)) ? parametr(b.klic) : null;
    const poznamka = String(b.poznamka ?? '').trim().slice(0, 2000);
    try {
      const d = await S.transakceSkladu(sql, (tx) => R.zauctuj(tx, { klic, uzivatelId: request.user.id, poznamka }));
      poZapisu(request);
      request.log.info({ doklad: d.cislo, karet: d.karet, userId: request.user.id }, 'sklad: inventura');
      return reply.redirect(`${CESTA}?saved=${d.opakovani ? 'opakovani' : 'inventura'}&doklad=${encodeURIComponent(d.cislo)}`);
    } catch (err) {
      if (!(err instanceof S.ChybaSkladu)) throw err;
      return formularInventury(reply, request, {
        query: err.kod === 'inventura-zmena' ? { stav: 'zmenene' } : {}, hodnoty: { poznamka },
        error: err.kod === 'prazdna' ? 'Zatím není uložený žádný napočítaný kus.' : (CHYBY[err.kod] ?? CHYBY.prazdna),
      });
    }
  });

  // ── Oprava ───────────────────────────────────────────────────
  const formularOpravy = async (reply, request, { hodnoty = {}, error = null } = {}) => vykresli(reply, request, 'sklad-formular', {
    pageTitle: 'Oprava stavu', druh: 'oprava', hodnoty, klic: hodnoty.klic || novyKlic(), error,
  });

  fastify.get('/obchod/sklad/oprava', async (request, reply) => {
    const kod = await kodKartyPodleId(celeCislo(request.query.karta));
    return formularOpravy(reply, request, { hodnoty: kod ? { karta: kod } : {} });
  });

  fastify.post('/obchod/sklad/oprava', async (request, reply) => {
    const b = request.body ?? {};
    const hodnoty = { ...b, klic: parametr(b.klic) };
    const chyba = (kod) => formularOpravy(reply, request, { hodnoty, error: CHYBY[kod] ?? CHYBY.pocet });
    let kartaId;
    try {
      kartaId = (await S.najdiKartu(sql, parametr(b.karta)))?.id;
    } catch (err) {
      if (err instanceof S.ChybaSkladu) return formularOpravy(reply, request, { hodnoty, error: textChyby(err) });
      throw err;
    }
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
        SELECT so.order_id, o.order_number, o.status, s.name AS eshop, true AS sledovana
          FROM sklad_objednavky so JOIN shops s ON s.id = so.shop_id
          LEFT JOIN shop_orders o ON o.id = so.order_id
         WHERE so.order_id = ${orderId}
        UNION ALL
        SELECT d.order_id, o.order_number, o.status, s.name AS eshop, false AS sledovana
          FROM sklad_doklady d LEFT JOIN shop_orders o ON o.id = d.order_id LEFT JOIN shops s ON s.id = o.shop_id
         WHERE d.druh = 'vydej' AND d.order_id = ${orderId}
           AND NOT EXISTS (SELECT 1 FROM sklad_objednavky so WHERE so.order_id = d.order_id)
        LIMIT 1`;
      if (objednavka?.sledovana) {
        karty = await sql`
          SELECT p.id, p.kod, p.nazev, SUM(r.mnozstvi - r.vraceno)::int AS lze
            FROM sklad_rezervace r JOIN sklad_polozky p ON p.id = r.sklad_polozka_id
           WHERE r.order_id = ${orderId} AND r.stav = 'vydana'
           GROUP BY p.id ORDER BY p.nazev, p.id`;
      } else if (objednavka) {
        // Evidence: kolik výdejky odepsaly, minus dřívější vratky.
        karty = await sql`
          SELECT p.id, p.kod, p.nazev, (-SUM(h.mnozstvi))::int AS lze
            FROM sklad_pohyby h JOIN sklad_polozky p ON p.id = h.sklad_polozka_id
           WHERE h.order_id = ${orderId} AND h.druh IN ('vydej','vratka')
           GROUP BY p.id HAVING -SUM(h.mnozstvi) > 0 ORDER BY p.nazev, p.id`;
      }
    } else {
      kandidati = await sql`
        SELECT x.order_id, o.order_number, o.status, x.lze, x.kdy
          FROM (
            SELECT r.order_id, SUM(r.mnozstvi - r.vraceno)::int AS lze, max(r.zmeneno_at) AS kdy
              FROM sklad_rezervace r
             WHERE r.stav = 'vydana' AND r.vraceno < r.mnozstvi
             GROUP BY r.order_id
            UNION ALL
            SELECT h.order_id, (-SUM(h.mnozstvi))::int AS lze, max(h.created_at) AS kdy
              FROM sklad_pohyby h
             WHERE h.order_id IS NOT NULL AND h.druh IN ('vydej','vratka') AND h.rezervace_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM sklad_objednavky so WHERE so.order_id = h.order_id)
             GROUP BY h.order_id HAVING -SUM(h.mnozstvi) > 0
          ) x LEFT JOIN shop_orders o ON o.id = x.order_id
         ORDER BY x.kdy DESC LIMIT 50`;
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
    const [pohyby, inventura, [obj], [nabidka], [kdo], [faktura]] = await Promise.all([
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
      d.faktura_id ? sql`SELECT id, type, number, supplier_number, amount, currency FROM accounting_invoices WHERE id = ${d.faktura_id}` : [],
    ]);
    // Příjemka k faktuře: součet všech příjemek k ní proti základu faktury.
    const srovnani = d.druh === 'prijem' && faktura ? await fakturaProPrijem(faktura.id) : null;
    return vykresli(reply, request, 'sklad-doklad', {
      pageTitle: `${POPISY_DOKLADU[d.druh]} ${d.cislo}`, d, pohyby, inventura,
      objednavka: obj ?? null, nabidka: nabidka ?? null, kdo: kdo ?? null,
      faktura: faktura ?? null, srovnani, fakturaSmazana: Boolean(d.faktura_id && !faktura),
      ulozeno: hlaskaUlozeno(request.query),
    });
  });
}
