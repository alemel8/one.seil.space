// Nákupní doklady – jádro bez Fastify. Tři agendy nákupní strany
// (rozhodnutí majitele 6. 12. 2026, migrace 068; objednávky zboží
// 13. 12. 2026, migrace 080):
//
//   Účetnictví → Poptávky → Vydané poptávky (VP26-0001, dodavatelům)
//   Účetnictví → Nabídky → Přijaté nabídky (PN26-0001, od dodavatelů)
//   Účetnictví → Objednávky → Vydané objednávky → Zboží (VO26-0001, dodavatelům)
//
// Evidence s navázáním: z vydané poptávky vznikne tlačítkem „Vytvořit
// přijatou nabídku“ přijatá nabídka (dodavatel, systém, měna a řádky bez
// cen), poptávka se tím sama přepne na Zodpovězená. Z přijaté nabídky
// vznikne tlačítkem „Vytvořit vydanou objednávku“ objednávka s řádky
// i cenami, nabídka Nová se tím přepne na Schválená. Každý doklad jde
// založit i bez předchůdce. Řetěz VP → PN → VO drží predchozi_id, nejvýš
// jeden následník (UNIQUE). Vydaná objednávka navíc odkazuje na vydanou
// nabídku zákazníkovi (nabidka_id), ze které zboží vychází. Odeslání
// e-mailem z One SEIL a porovnání nabídek jsou mimo rozsah: objednávku
// posílá majitel sám a stav přepíná ručně.
//
// Vydané objednávky práce lidem jsou jiná data (hr_work_reports,
// src/routes/vydane-objednavky.js); se zbožím je spojuje jen stránka
// s dvěma záložkami.
//
// Data jsou v jedné tabulce s druhem, oddělená od poptávek a nabídek
// zákazníků. Každý dotaz podle id filtruje druh: id cizího druhu je
// nenalezené (404), ne doklad z jiné agendy. Kdo co vidí: právo agendy
// (DRUHY_NAKUPU[druh].pravo) a rozsah e-shopů podle systému dokladu
// (src/rozsah-eshopu.js).
//
// Vydaná objednávka může pokrývat přijaté objednávky e-shopu
// (nakupni_doklady_objednavky, migrace 082): vzniká z expedice do skladu
// u e-shopu, jehož sklad je dodavatel zboží (src/expedice.js). Přijaté
// faktury dodavatele se k ní přiřazují ručně (nakupni_doklady_faktury,
// migrace 083, M:N): faktura tím dostane položky a řetěz pokračuje
// fakturou a příjemkou.
//
// Zámky: vytvoření následníka (nabídky z poptávky, objednávky z nabídky)
// i smazání dokladu s předchůdcem zamykají předchůdce první, pak doklad.
// Souběh tak neskončí deadlockem a dvojí klik na „Vytvořit přijatou
// nabídku“ nebo „Vytvořit vydanou objednávku“ vrátí tentýž doklad.

import { generateId } from './db.js';
import { isAllowed } from './access.js';
import { prazskeDatum, jenDatum, ceskeDatum } from './prazsky-cas.js';
import { parametr } from './strankovani.js';
import { radek } from './poptavky.js';
import { markMissingFiles } from './attachments.js';
import { vRozsahu, vidiEshop } from './rozsah-eshopu.js';
import { tonStavu } from './stavy.js';
import { CESTA_NABIDEK, popisStavuNabidky, smiNabidky, nabidkaViditelna } from './nabidky.js';

const tvary = (jedna, dve, pet) => Object.freeze({ jedna, dve, pet });

export const DRUHY_NAKUPU = Object.freeze({
  vydana_poptavka: Object.freeze({
    druh: 'vydana_poptavka',
    cesta: '/ucetnictvi/vydane-poptavky',
    pravo: 'ucetnictvi.vydane-poptavky',
    predpona: 'VP',
    nazev: 'Vydaná poptávka',
    seznam: 'Vydané poptávky',
    jednotne: 'poptávka',
    koho: 'poptávku',
    pocet: tvary('poptávka', 'poptávky', 'poptávek'),
    stavy: Object.freeze([
      ['rozpracovana', 'Rozpracovaná'], ['odeslana', 'Odeslaná'], ['zodpovezena', 'Zodpovězená'], ['zrusena', 'Zrušená'],
    ]),
    // Zodpovězená vzniká jen přijatou nabídkou, ručně ji nastavit nejde.
    rucne: Object.freeze(['rozpracovana', 'odeslana', 'zrusena']),
    vychozi: 'rozpracovana',
    zalozky: Object.freeze([
      ['otevrene', 'Otevřené'], ['zodpovezene', 'Zodpovězené'], ['zrusene', 'Zrušené'], ['vse', 'Vše'],
    ]),
    termin: 'odpoved_do',
    terminPopisek: 'Odpověď do',
    sCenami: false,
    predchozi: null,
    naslednik: 'prijata_nabidka',
  }),
  prijata_nabidka: Object.freeze({
    druh: 'prijata_nabidka',
    cesta: '/ucetnictvi/prijate-nabidky',
    pravo: 'ucetnictvi.prijate-nabidky',
    predpona: 'PN',
    nazev: 'Přijatá nabídka',
    seznam: 'Přijaté nabídky',
    jednotne: 'nabídka',
    koho: 'nabídku',
    pocet: tvary('nabídka', 'nabídky', 'nabídek'),
    stavy: Object.freeze([['nova', 'Nová'], ['schvalena', 'Schválená'], ['odmitnuta', 'Odmítnutá']]),
    rucne: Object.freeze(['nova', 'schvalena', 'odmitnuta']),
    vychozi: 'nova',
    zalozky: Object.freeze([['nove', 'Nové'], ['schvalene', 'Schválené'], ['odmitnute', 'Odmítnuté'], ['vse', 'Vše']]),
    termin: 'plati_do',
    terminPopisek: 'Platí do',
    sCenami: true,
    cisloDodavatelePopisek: 'Číslo nabídky dodavatele',
    predchozi: 'vydana_poptavka',
    naslednik: 'vydana_objednavka',
  }),
  // Zboží dodavateli (migrace 080). Adresa pod Vydanými objednávkami, kde
  // je záložka Zboží vedle objednávek práce; vlastní právo s rozsahem e-shopů.
  vydana_objednavka: Object.freeze({
    druh: 'vydana_objednavka',
    cesta: '/ucetnictvi/vydane-objednavky/zbozi',
    pravo: 'ucetnictvi.vydane-objednavky-zbozi',
    predpona: 'VO',
    nazev: 'Vydaná objednávka',
    seznam: 'Vydané objednávky',
    jednotne: 'objednávka',
    koho: 'objednávku',
    pocet: tvary('objednávka', 'objednávky', 'objednávek'),
    stavy: Object.freeze([
      ['rozpracovana', 'Rozpracovaná'], ['objednana', 'Objednaná'], ['dodana', 'Dodaná'], ['zrusena', 'Zrušená'],
    ]),
    rucne: Object.freeze(['rozpracovana', 'objednana', 'dodana', 'zrusena']),
    vychozi: 'rozpracovana',
    zalozky: Object.freeze([
      ['otevrene', 'Otevřené'], ['dodane', 'Dodané'], ['zrusene', 'Zrušené'], ['vse', 'Vše'],
    ]),
    termin: 'dodat_do',
    terminPopisek: 'Dodat do',
    sCenami: true,
    cisloDodavatelePopisek: 'Číslo u dodavatele',
    predchozi: 'prijata_nabidka',
    naslednik: null,
  }),
});

/**
 * Otevřená vydaná objednávka zboží: záložka Otevřené a stav skladu přijaté
 * objednávky „Objednáno do skladu“ (objednanoDoSkladuSql v src/expedice.js).
 */
export const STAVY_OTEVRENE_VO = Object.freeze(['rozpracovana', 'objednana']);

/** Měny, které jde vybrat (v databázi jen tvar tří písmen). */
export const MENY = Object.freeze(['CZK', 'EUR', 'USD']);

export const LIMITY_NAKUPU = Object.freeze({
  nazev: 300, cisloDodavatele: 100, text: 10_000, poznamka: 10_000, nabidka: 40,
  polozek: 200, polozkaNazev: 300, kod: 100, jednotka: 20, polozkaPoznamka: 500,
});

export function konfiguraceNakupu(druh) {
  const cfg = Object.hasOwn(DRUHY_NAKUPU, druh) ? DRUHY_NAKUPU[druh] : null;
  if (!cfg) throw new Error(`Neznámý druh nákupního dokladu: ${druh}`);
  return cfg;
}

export function smiNakup(user, druh) {
  return Boolean(user) && isAllowed(user, konfiguraceNakupu(druh).pravo);
}

export function popisStavuNakupu(druh, stav) {
  return konfiguraceNakupu(druh).stavy.find(([k]) => k === stav)?.[1] ?? stav;
}

/** Nabídka ve stavu Nová s uplynulou platností. Jen upozornění, stav se nemění. */
export function jePoPlatnostiNakupu(d, dnes = prazskeDatum(new Date())) {
  const plati = jenDatum(d?.plati_do);
  return d?.druh === 'prijata_nabidka' && d.stav === 'nova' && Boolean(plati) && plati < dnes;
}

// ── Čísla ──────────────────────────────────────────────────────

/**
 * Desetinné číslo z formuláře: mezery pryč, desetinná čárka i tečka.
 * Vrací normalizovaný řetězec („1234.5“) pro NUMERIC, '' u prázdného
 * pole, jinak null. `cele` je nejvýš číslic před desetinnou čárkou.
 */
export function desetinneCislo(hodnota, { mist, cele }) {
  const s = parametr(hodnota).replace(/[\s  ]/g, '').replace(',', '.');
  if (s === '') return '';
  const vzor = new RegExp(`^-?\\d{1,${cele}}(\\.\\d{1,${mist}})?$`);
  return vzor.test(s) ? s : null;
}

/** Cena řádku z formuláře (cena) i z databáze (cena_za_jednotku). */
const cenaRadku = r => (r.cena !== undefined ? r.cena : r.cena_za_jednotku);

/** Součet řádků s cenou zaokrouhlený na haléře, null když žádný řádek cenu nemá. */
export function soucetNakupu(polozky) {
  const sCenou = polozky.filter(r => { const c = cenaRadku(r); return c !== null && c !== undefined && c !== ''; });
  if (!sCenou.length) return null;
  const haleru = sCenou.reduce((s, r) => s + Math.round(Number(r.pocet) * Number(cenaRadku(r)) * 100), 0);
  return haleru / 100;
}

/** Částka v měně dokladu („1 234,50 Kč“, „99,00 €“). */
export function penize(castka, mena = 'CZK') {
  if (castka === null || castka === undefined || castka === '') return '–';
  try {
    return Number(castka).toLocaleString('cs-CZ', { style: 'currency', currency: mena || 'CZK' });
  } catch {
    return `${Number(castka).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${mena}`;
  }
}

/** Množství s nejvýš třemi desetinnými místy („1,5“, „12“). */
export function mnozstvi(pocet) {
  return Number(pocet).toLocaleString('cs-CZ', { maximumFractionDigits: 3 });
}

// ── Řádky ──────────────────────────────────────────────────────

/**
 * Řádky z formuláře (polozka_0_nazev, polozka_0_kod, …, vykresluje je
 * server). Řádek bez názvu se neukládá, tím se i maže. Počet je kladné
 * desetinné číslo (prázdný = 1), cena desetinná se dvěma místy, prázdná
 * = bez ceny. Vydaná poptávka cenu nebere (`sCenami` false). Vrací
 * { polozky } nebo { chyba }: polozky (počet nebo cena mimo meze),
 * dlouhe, polozek (víc než 200).
 */
export function radkyNakupu(b, { sCenami }) {
  const indexy = [...new Set(Object.keys(b || {})
    .map(k => /^polozka_(\d{1,4})_nazev$/.exec(k)?.[1])
    .filter(Boolean).map(Number))].sort((x, y) => x - y);
  const polozky = [];
  for (const i of indexy) {
    const nazev = radek(b[`polozka_${i}_nazev`]);
    if (!nazev) continue;
    const kod = radek(b[`polozka_${i}_kod`]);
    const jednotka = radek(b[`polozka_${i}_jednotka`]);
    const poznamka = radek(b[`polozka_${i}_poznamka`]);
    const pocetText = desetinneCislo(b[`polozka_${i}_pocet`], { mist: 3, cele: 9 });
    const pocet = pocetText === '' ? '1' : pocetText;
    if (pocet === null || !(Number(pocet) > 0)) return { chyba: 'polozky' };
    let cena = null;
    if (sCenami) {
      const cenaText = desetinneCislo(b[`polozka_${i}_cena`], { mist: 2, cele: 12 });
      if (cenaText === null) return { chyba: 'polozky' };
      cena = cenaText === '' ? null : cenaText;
    }
    if (nazev.length > LIMITY_NAKUPU.polozkaNazev || kod.length > LIMITY_NAKUPU.kod
      || jednotka.length > LIMITY_NAKUPU.jednotka || poznamka.length > LIMITY_NAKUPU.polozkaPoznamka) {
      return { chyba: 'dlouhe' };
    }
    polozky.push({ nazev, kod, pocet, jednotka, cena, poznamka });
  }
  if (polozky.length > LIMITY_NAKUPU.polozek) return { chyba: 'polozek' };
  return { polozky };
}

/** Řádky dokladu: celé přepsání (DELETE + INSERT) v transakci volajícího. */
export async function zapisRadkyNakupu(tx, dokladId, polozky) {
  await tx`DELETE FROM nakupni_doklady_polozky WHERE doklad_id = ${dokladId}`;
  for (const [i, r] of polozky.entries()) {
    await tx`
      INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka)
      VALUES (${dokladId}, ${i}, ${r.nazev}, ${r.kod || ''}, ${r.pocet}, ${r.jednotka || ''},
              ${cenaRadku(r) ?? null}, ${r.poznamka || ''})
    `;
  }
}

export async function zapisUdalostNakupu(sql, dokladId, druh, text, detail = {}, uzivatelId = null) {
  await sql`
    INSERT INTO nakupni_doklady_udalosti (doklad_id, druh, text, detail, created_by)
    VALUES (${dokladId}, ${druh}, ${text}, ${sql.json(detail)}, ${uzivatelId})
  `;
}

// ── Hlavička z formuláře ───────────────────────────────────────

/** Víceřádkový text formuláře: \r\n → \n, bez trim() (Uložit beze změny ho nesmí přepsat). */
function viceradkovy(hodnota) {
  return String(Array.isArray(hodnota) ? hodnota[0] : (hodnota ?? '')).replace(/\r\n?/g, '\n');
}

/** Id z výběru: '' = nic, jinak řetězec bez mezer (do 64 znaků), cokoli jiného null. */
function idZVyberu(hodnota) {
  const v = parametr(hodnota);
  if (!v) return '';
  return /^[\w-]{1,64}$/.test(v) ? v : null;
}

/**
 * Hlavička dokladu z formuláře úprav. Vrací { data } nebo { chyba }:
 * dlouhe, datum, mena, vyber. Stav, firmu, kontakt, systém a vydanou
 * nabídku (jen objednávka, číslo Q26-…) ověří routa pod zámkem
 * a v databázi; tady jen tvar. `puvodniMena` projde, i když není v MENY
 * (starší záznam), ať Uložit beze změny nespadne.
 */
export function hlavickaNakupu(b, druh, { puvodniMena = null } = {}) {
  const cfg = konfiguraceNakupu(druh);
  const nazev = radek(b.nazev);
  const cisloDodavatele = cfg.sCenami ? radek(b.cislo_dodavatele) : '';
  const text = viceradkovy(b.text);
  const poznamka = viceradkovy(b.poznamka);
  const sNabidkou = druh === 'vydana_objednavka';
  const nabidka = sNabidkou ? radek(b.nabidka).toUpperCase() : '';
  if (nazev.length > LIMITY_NAKUPU.nazev || cisloDodavatele.length > LIMITY_NAKUPU.cisloDodavatele
    || text.length > LIMITY_NAKUPU.text || poznamka.length > LIMITY_NAKUPU.poznamka
    || nabidka.length > LIMITY_NAKUPU.nabidka) {
    return { chyba: 'dlouhe' };
  }
  const datum = jenDatum(parametr(b.datum));
  if (!datum) return { chyba: 'datum' };
  const terminText = parametr(b[cfg.termin]);
  const termin = terminText ? jenDatum(terminText) : null;
  if (terminText && !termin) return { chyba: 'datum' };
  const mena = parametr(b.mena).toUpperCase() || 'CZK';
  if (!MENY.includes(mena) && mena !== puvodniMena) return { chyba: 'mena' };
  const firma = idZVyberu(b.firma);
  const kontakt = idZVyberu(b.kontakt);
  const system = parametr(b.system);
  if (firma === null || kontakt === null || (system && !/^\d{1,9}$/.test(system))) return { chyba: 'vyber' };
  return {
    data: {
      nazev, datum, [cfg.termin]: termin, mena, text, poznamka,
      ...(cfg.sCenami ? { cislo_dodavatele: cisloDodavatele, ceny_s_dph: ['1', 'on', 'true'].includes(parametr(b.ceny_s_dph)) } : {}),
      ...(sNabidkou ? { nabidka } : {}),
      firma: firma || null, kontakt: kontakt || null, system: system ? Number(system) : null,
      stav: parametr(b.stav),
    },
  };
}

// ── Seznam ─────────────────────────────────────────────────────

/**
 * Podmínka seznamu bez záložky nad aliasy d (doklad) a f (firma). Hledá
 * podle čísla dokladu i navázaného dokladu, předmětu, čísla dodavatele,
 * názvu a IČO firmy. `system` '' = všechny, 'seil' = bez systému, jinak
 * id e-shopu. Tytéž sloupce prohledává skupina v src/hledani.js.
 */
export function podminkaNakupu(sql, druh, { q = '', system = '', uzivatel = null } = {}) {
  konfiguraceNakupu(druh);
  // Rozsah e-shopů uživatele (src/rozsah-eshopu.js); bez uživatele nebo omezení TRUE.
  const kde = [sql`d.druh = ${druh}`, vRozsahu(sql, uzivatel, sql`d.shop_id`)];
  if (q) kde.push(hledaniNakupu(sql, `%${q}%`));
  if (system === 'seil') kde.push(sql`d.shop_id IS NULL`);
  else if (/^\d{1,9}$/.test(system)) kde.push(sql`d.shop_id = ${Number(system)}`);
  return kde;
}

/**
 * Hledání v nákupních dokladech nad aliasy d a f; sdílí ho seznam i
 * src/hledani.js. Navázaný doklad: předchůdce, následník a u objednávky
 * vydaná nabídka zákazníkovi, čísla pokrytých přijatých objednávek e-shopu
 * a čísla přiřazených přijatých faktur (interní, dodavatele i z POHODY).
 */
export function hledaniNakupu(sql, vzor) {
  return sql`(d.cislo ILIKE ${vzor} OR d.nazev ILIKE ${vzor} OR d.cislo_dodavatele ILIKE ${vzor}
              OR f.name ILIKE ${vzor} OR f.ico ILIKE ${vzor}
              OR EXISTS (SELECT 1 FROM nakupni_doklady x
                          WHERE (x.id = d.predchozi_id OR x.predchozi_id = d.id) AND x.cislo ILIKE ${vzor})
              OR EXISTS (SELECT 1 FROM nabidky q WHERE q.id = d.nabidka_id AND q.cislo ILIKE ${vzor})
              OR EXISTS (SELECT 1 FROM nakupni_doklady_objednavky v JOIN shop_orders o ON o.id = v.order_id
                          WHERE v.doklad_id = d.id AND o.order_number ILIKE ${vzor})
              OR EXISTS (SELECT 1 FROM nakupni_doklady_faktury v JOIN accounting_invoices i ON i.id = v.invoice_id
                          WHERE v.doklad_id = d.id
                            AND (i.internal_number ILIKE ${vzor} OR i.number ILIKE ${vzor} OR i.supplier_number ILIKE ${vzor})))`;
}

function podminkaZalozky(sql, druh, zalozka) {
  switch (zalozka) {
    case 'otevrene':    return druh === 'vydana_objednavka'
      ? sql`d.stav = ANY(${STAVY_OTEVRENE_VO}::text[])`
      : sql`d.stav IN ('rozpracovana', 'odeslana')`;
    case 'dodane':      return sql`d.stav = 'dodana'`;
    case 'zodpovezene': return sql`d.stav = 'zodpovezena'`;
    case 'zrusene':     return sql`d.stav = 'zrusena'`;
    case 'nove':        return sql`d.stav = 'nova'`;
    case 'schvalene':   return sql`d.stav = 'schvalena'`;
    case 'odmitnute':   return sql`d.stav = 'odmitnuta'`;
    default:            return null;
  }
}

function kde(sql, casti) {
  const platne = casti.filter(Boolean);
  return platne.reduce((a, b) => sql`${a} AND ${b}`, sql`WHERE TRUE`);
}

/** Počty záložek agendy nad společným filtrem: { [klíč záložky]: počet }. */
export async function poctyZalozekNakupu(sql, druh, filtry) {
  const cfg = konfiguraceNakupu(druh);
  const sloupce = cfg.zalozky.map(([klic], i) => {
    const podminka = podminkaZalozky(sql, druh, klic);
    return podminka ? sql`COUNT(*) FILTER (WHERE ${podminka})::int AS ${sql(`z${i}`)}` : sql`COUNT(*)::int AS ${sql(`z${i}`)}`;
  }).reduce((a, b) => sql`${a}, ${b}`);
  const [r] = await sql`
    SELECT ${sloupce}
      FROM nakupni_doklady d LEFT JOIN crm_companies f ON f.id = d.crm_company_id
      ${kde(sql, podminkaNakupu(sql, druh, filtry))}
  `;
  return Object.fromEntries(cfg.zalozky.map(([klic], i) => [klic, r[`z${i}`]]));
}

/**
 * Stránka seznamu: firma, předchůdce a následník (každý nejvýš jeden,
 * UNIQUE predchozi_id) a součet řádků s cenou. ORDER BY končí id, jinak
 * by stránkování mohlo řádek přeskočit.
 */
export async function nakupPrehled(sql, druh, filtry, { zalozka, limit, offset }) {
  return sql`
    SELECT d.id, d.druh, d.cislo, d.stav, d.nazev, d.datum, d.odpoved_do, d.plati_do, d.dodat_do, d.mena, d.ceny_s_dph,
           d.shop_id, d.cislo_dodavatele, d.created_at,
           f.name AS firma, f.ico AS firma_ico,
           p.id AS predchozi_id, p.cislo AS predchozi_cislo, p.stav AS predchozi_stav,
           n.id AS naslednik_id, n.cislo AS naslednik_cislo, n.stav AS naslednik_stav,
           (SELECT ROUND(SUM(r.pocet * r.cena_za_jednotku), 2) FROM nakupni_doklady_polozky r WHERE r.doklad_id = d.id) AS soucet,
           (SELECT count(*)::int FROM nakupni_doklady_faktury x WHERE x.doklad_id = d.id) AS faktur
      FROM nakupni_doklady d
      LEFT JOIN crm_companies f ON f.id = d.crm_company_id
      LEFT JOIN nakupni_doklady p ON p.id = d.predchozi_id
      LEFT JOIN nakupni_doklady n ON n.predchozi_id = d.id
      ${kde(sql, [...podminkaNakupu(sql, druh, filtry), podminkaZalozky(sql, druh, zalozka)])}
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT ${limit} OFFSET ${offset}
  `;
}

// ── Detail ─────────────────────────────────────────────────────

/**
 * Doklad agendy se vším, co detail ukazuje: firma a kontakt z CRM, systém,
 * předchůdce a následník (id, číslo, stav), u objednávky vydaná nabídka
 * zákazníkovi (číslo), řádky, historie a přílohy. Null, když neexistuje
 * nebo je jiného druhu. Řetěz s právy skládá retezNakupu().
 */
export async function nakupDetail(sql, druh, id) {
  konfiguraceNakupu(druh);
  const [doklad] = await sql`
    SELECT d.*,
           f.name AS firma, f.ico AS firma_ico, f.email AS firma_email, f.phone AS firma_telefon,
           k.first_name AS kontakt_jmeno, k.last_name AS kontakt_prijmeni, k.email AS kontakt_email, k.phone AS kontakt_telefon,
           s.name AS eshop_nazev,
           p.cislo AS predchozi_cislo, p.stav AS predchozi_stav, p.druh AS predchozi_druh,
           n.id AS naslednik_id, n.cislo AS naslednik_cislo, n.stav AS naslednik_stav, n.druh AS naslednik_druh,
           q.cislo AS nabidka_cislo,
           b.kind AS expedice_kind, b.recipient AS expedice_prijemce, b.email_sent_at AS expedice_odeslano
      FROM nakupni_doklady d
      LEFT JOIN crm_companies f ON f.id = d.crm_company_id
      LEFT JOIN crm_contacts k  ON k.id = d.crm_contact_id
      LEFT JOIN shops s         ON s.id = d.shop_id
      LEFT JOIN nakupni_doklady p ON p.id = d.predchozi_id
      LEFT JOIN nakupni_doklady n ON n.predchozi_id = d.id
      LEFT JOIN nabidky q       ON q.id = d.nabidka_id
      LEFT JOIN warehouse_dispatches b ON b.id = d.warehouse_dispatch_id
     WHERE d.id = ${String(id)} AND d.druh = ${druh}
  `;
  if (!doklad) return null;
  const [polozky, udalosti, prilohy] = await Promise.all([
    sql`SELECT id, poradi, nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka
          FROM nakupni_doklady_polozky WHERE doklad_id = ${doklad.id} ORDER BY poradi, id`,
    sql`SELECT u.id, u.druh, u.text, u.detail, u.created_at, k.first_name AS kdo_jmeno, k.last_name AS kdo_prijmeni
          FROM nakupni_doklady_udalosti u LEFT JOIN users k ON k.id = u.created_by
         WHERE u.doklad_id = ${doklad.id} ORDER BY u.created_at DESC, u.id DESC`,
    sql`SELECT id, path, original_name, mime, size, created_at
          FROM attachments WHERE nakupni_doklad_id = ${doklad.id} ORDER BY sort_order, id`,
  ]);
  return { doklad, polozky, udalosti, prilohy: markMissingFiles(prilohy), soucet: soucetNakupu(polozky) };
}

// ── Řetěz ──────────────────────────────────────────────────────

/**
 * Karta Navázané doklady pro views/includes/navazane-doklady.ejs: celý
 * řetěz VP → PN → VO, ať je doklad kterýkoli z nich, před ním vydaná
 * nabídka zákazníkovi, na kterou odkazuje objednávka, a za objednávkou
 * přiřazené přijaté faktury s příjemkami (migrace 083). Doklad agendy, kterou
 * uživatel nevidí, má číslo bez odkazu a bez součtu. Vydanou nabídku bez
 * práva nebo mimo rozsah poptávek ukáže jen druhem a stavem (omezeny), jako
 * řetěz prodeje (src/navazane-doklady.js). `dalsi` (tlačítko dalšího
 * kroku) doplní routa. Vrací { doklady }.
 */
export async function retezNakupu(sql, user, dokladId) {
  const radky = await sql`
    WITH RECURSIVE nahoru AS (
      SELECT id, predchozi_id, 0 AS poradi FROM nakupni_doklady WHERE id = ${String(dokladId)}
      UNION ALL
      SELECT x.id, x.predchozi_id, h.poradi - 1 FROM nakupni_doklady x JOIN nahoru h ON x.id = h.predchozi_id WHERE h.poradi > -5
    ), dolu AS (
      SELECT id, 0 AS poradi FROM nakupni_doklady WHERE id = ${String(dokladId)}
      UNION ALL
      SELECT x.id, h.poradi + 1 FROM nakupni_doklady x JOIN dolu h ON x.predchozi_id = h.id WHERE h.poradi < 5
    ), vse AS (
      SELECT id, poradi FROM nahoru UNION SELECT id, poradi FROM dolu
    )
    SELECT d.id, d.druh, d.cislo, d.stav, d.datum, d.mena, d.nabidka_id, v.poradi,
           (SELECT ROUND(SUM(r.pocet * r.cena_za_jednotku), 2) FROM nakupni_doklady_polozky r WHERE r.doklad_id = d.id) AS soucet
      FROM vse v JOIN nakupni_doklady d ON d.id = v.id
     ORDER BY v.poradi
  `;
  const doklady = radky.map((r) => {
    const cfg = konfiguraceNakupu(r.druh);
    const smi = smiNakup(user, r.druh);
    return {
      krok: r.druh, druh: cfg.nazev, cislo: r.cislo, aktualni: r.id === String(dokladId),
      url: smi ? `${cfg.cesta}/${encodeURIComponent(r.id)}` : null,
      stavText: popisStavuNakupu(r.druh, r.stav), ton: tonStavu(r.stav, 'nakup'),
      datum: ceskeDatum(r.datum),
      castka: smi && cfg.sCenami && r.soucet !== null ? penize(r.soucet, r.mena) : '',
    };
  });
  doklady.push(...await fakturyARetezu(sql, user, radky.filter(r => r.druh === 'vydana_objednavka').map(r => r.id)));
  const nabidkaId = radky.find(r => r.nabidka_id)?.nabidka_id ?? null;
  if (nabidkaId) {
    const [q] = await sql`SELECT id, cislo, stav, created_at FROM nabidky WHERE id = ${nabidkaId}`;
    if (q) {
      const vidi = smiNabidky(user) && await nabidkaViditelna(sql, user, q.id);
      doklady.unshift({
        krok: 'nabidka', druh: 'Vydaná nabídka', cislo: q.cislo, aktualni: false, omezeny: !vidi,
        url: vidi ? `${CESTA_NABIDEK}/${encodeURIComponent(q.id)}` : null,
        stavText: popisStavuNabidky(q.stav), ton: tonStavu(q.stav, 'nabidka'),
        datum: ceskeDatum(prazskeDatum(q.created_at)), castka: '',
      });
    }
  }
  return { doklady };
}

/** Právo na Obchod → Sklad: odkaz na příjemku v řetězu. */
const PRAVO_SKLADU = 'obchod.sklad';
/** Nejvíc faktur za objednávkou v řetězu; zbytek ukáže karta Přijaté faktury. */
const MAX_FAKTUR_V_RETEZU = 10;

/**
 * Kroky řetězu za vydanou objednávkou (migrace 083): přiřazené přijaté
 * faktury a za každou její příjemky. Faktura bez práva nebo mimo rozsah má
 * číslo bez odkazu a částky, příjemka bez práva na sklad číslo bez odkazu.
 */
async function fakturyARetezu(sql, user, dokladIds) {
  if (!dokladIds.length) return [];
  const faktury = await sql`
    SELECT DISTINCT ON (i.issue_date, i.id) i.id, i.number, i.internal_number, i.supplier_number, i.issue_date,
           i.amount, i.currency, i.status, i.shop_id
      FROM nakupni_doklady_faktury v JOIN accounting_invoices i ON i.id = v.invoice_id
     WHERE v.doklad_id = ANY(${dokladIds.map(String)}::text[])
     ORDER BY i.issue_date, i.id
     LIMIT ${MAX_FAKTUR_V_RETEZU}`;
  if (!faktury.length) return [];
  const prijemky = await sql`
    SELECT id, cislo, faktura_id, created_at FROM sklad_doklady
     WHERE druh = 'prijem' AND faktura_id = ANY(${faktury.map(i => i.id)}::text[])
     ORDER BY created_at, id`;
  const skladVidi = isAllowed(user, PRAVO_SKLADU);
  const kroky = [];
  for (const i of faktury) {
    const vidi = vidiPrijatouFakturu(user, i);
    kroky.push({
      krok: 'faktura', druh: 'Přijatá faktura', cislo: cisloPrijateFaktury(i), aktualni: false,
      url: vidi ? `${CESTA_PRIJATYCH_FAKTUR}/${encodeURIComponent(i.id)}` : null,
      stavText: i.status, ton: tonStavu(i.status), datum: ceskeDatum(i.issue_date),
      castka: vidi && i.amount !== null ? `${penize(i.amount, i.currency || 'CZK')} bez DPH` : '',
    });
    for (const p of prijemky.filter(x => x.faktura_id === i.id)) {
      kroky.push({
        krok: 'prijemka', druh: 'Příjemka', cislo: p.cislo, aktualni: false,
        url: skladVidi ? `/obchod/sklad/doklady/${encodeURIComponent(p.id)}` : null,
        stavText: 'Naskladněno', ton: 'ok', datum: ceskeDatum(prazskeDatum(p.created_at)), castka: '',
      });
    }
  }
  return kroky;
}

/** Existuje doklad toho druhu? (preHandler rout s :id) */
export async function nakupExistuje(sql, druh, id) {
  const [r] = await sql`SELECT 1 FROM nakupni_doklady WHERE id = ${String(id)} AND druh = ${druh}`;
  return Boolean(r);
}

// ── Založení ───────────────────────────────────────────────────

/**
 * Nový doklad z modálu seznamu: číslo z roční řady druhu, výchozí stav,
 * dnešní datum. Firmu a systém ověří routa (existují). Vrací { id, cislo }.
 */
export async function zalozNakup(sql, druh, { nazev = '', firmaId = null, shopId = null, termin = null, mena = 'CZK' } = {}, { uzivatelId = null } = {}) {
  const cfg = konfiguraceNakupu(druh);
  return sql.begin(async tx => {
    const dnes = prazskeDatum(new Date());
    const [{ cislo }] = await tx`SELECT dalsi_interni_cislo(${cfg.predpona}, ${dnes}::date) AS cislo`;
    const id = generateId();
    await tx`
      INSERT INTO nakupni_doklady ${tx({
        id, druh, cislo, stav: cfg.vychozi, nazev, datum: dnes, shop_id: shopId, crm_company_id: firmaId,
        [cfg.termin]: termin, mena, created_by: uzivatelId, modified_by: uzivatelId,
      })}
    `;
    await zapisUdalostNakupu(tx, id, 'zalozen', `${cfg.nazev} založena`, {}, uzivatelId);
    return { id, cislo };
  });
}

export const PREKAZKY_NABIDKY_Z_POPTAVKY = Object.freeze({
  zrusena: 'Poptávka je zrušená. Pokud dodavatel přece jen odpověděl, změňte nejdřív stav tužkou.',
});

/**
 * „Vytvořit přijatou nabídku“ na vydané poptávce, jedna transakce pod
 * zámkem poptávky. Když nabídka už je, vrátí ji (dvojí klik, souběh).
 * Jinak zkopíruje dodavatele, kontakt, systém, měnu, předmět a řádky bez
 * cen, poptávku přepne na Zodpovězená a zapíše událost na obou. Vrací
 * { ok, id, cislo, existovala }, { nenalezena } nebo { chyba }.
 */
export async function vytvorPrijatouNabidku(sql, poptavkaId, { uzivatelId = null } = {}) {
  return sql.begin(async tx => {
    const [p] = await tx`SELECT * FROM nakupni_doklady WHERE id = ${String(poptavkaId)} AND druh = 'vydana_poptavka' FOR UPDATE`;
    if (!p) return { nenalezena: true };
    const [uz] = await tx`SELECT id, cislo FROM nakupni_doklady WHERE predchozi_id = ${p.id}`;
    if (uz) return { ok: true, id: uz.id, cislo: uz.cislo, existovala: true };
    if (p.stav === 'zrusena') return { chyba: 'zrusena' };

    const dnes = prazskeDatum(new Date());
    const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('PN', ${dnes}::date) AS cislo`;
    const id = generateId();
    await tx`
      INSERT INTO nakupni_doklady ${tx({
        id, druh: 'prijata_nabidka', cislo, predchozi_id: p.id, stav: 'nova', nazev: p.nazev, datum: dnes,
        shop_id: p.shop_id, crm_company_id: p.crm_company_id, crm_contact_id: p.crm_contact_id,
        mena: p.mena, ceny_s_dph: p.ceny_s_dph, created_by: uzivatelId, modified_by: uzivatelId,
      })}
    `;
    const radky = await tx`
      SELECT nazev, kod, pocet, jednotka, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${p.id} ORDER BY poradi, id`;
    await zapisRadkyNakupu(tx, id, radky.map(r => ({ ...r, cena: null })));
    await zapisUdalostNakupu(tx, id, 'navazani', `Přijatá nabídka založena k vydané poptávce ${p.cislo} (řádky bez cen)`,
      { poptavkaId: p.id, radku: radky.length }, uzivatelId);
    if (p.stav !== 'zodpovezena') {
      await tx`UPDATE nakupni_doklady SET stav = 'zodpovezena', modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${p.id}`;
    }
    await zapisUdalostNakupu(tx, p.id, 'navazani',
      `Přijatá nabídka ${cislo}${p.stav !== 'zodpovezena' ? `. ${popisStavuNakupu('vydana_poptavka', p.stav)} → Zodpovězená` : ''}`,
      { nabidkaId: id, cislo, z: p.stav }, uzivatelId);
    return { ok: true, id, cislo, existovala: false };
  });
}

export const PREKAZKY_OBJEDNAVKY_Z_NABIDKY = Object.freeze({
  odmitnuta: 'Nabídka je odmítnutá. Pokud ji přece jen přijímáte, změňte nejdřív stav tužkou.',
});

/**
 * „Vytvořit vydanou objednávku“ na přijaté nabídce, jedna transakce pod
 * zámkem nabídky. Když objednávka už je, vrátí ji (dvojí klik, souběh).
 * Jinak zkopíruje dodavatele, kontakt, systém, měnu, ceny s DPH, předmět
 * a řádky i s cenami; nabídku Nová přepne na Schválená a zapíše událost na
 * obou. Vrací { ok, id, cislo, existovala }, { nenalezena } nebo { chyba }.
 */
export async function vytvorVydanouObjednavku(sql, nabidkaId, { uzivatelId = null } = {}) {
  return sql.begin(async tx => {
    const [n] = await tx`SELECT * FROM nakupni_doklady WHERE id = ${String(nabidkaId)} AND druh = 'prijata_nabidka' FOR UPDATE`;
    if (!n) return { nenalezena: true };
    const [uz] = await tx`SELECT id, cislo FROM nakupni_doklady WHERE predchozi_id = ${n.id}`;
    if (uz) return { ok: true, id: uz.id, cislo: uz.cislo, existovala: true };
    if (n.stav === 'odmitnuta') return { chyba: 'odmitnuta' };

    const dnes = prazskeDatum(new Date());
    const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('VO', ${dnes}::date) AS cislo`;
    const id = generateId();
    await tx`
      INSERT INTO nakupni_doklady ${tx({
        id, druh: 'vydana_objednavka', cislo, predchozi_id: n.id, stav: 'rozpracovana', nazev: n.nazev, datum: dnes,
        shop_id: n.shop_id, crm_company_id: n.crm_company_id, crm_contact_id: n.crm_contact_id,
        mena: n.mena, ceny_s_dph: n.ceny_s_dph, created_by: uzivatelId, modified_by: uzivatelId,
      })}
    `;
    const radky = await tx`
      SELECT nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${n.id} ORDER BY poradi, id`;
    await zapisRadkyNakupu(tx, id, radky);
    await zapisUdalostNakupu(tx, id, 'navazani', `Vydaná objednávka založena z přijaté nabídky ${n.cislo}`,
      { nabidkaId: n.id, radku: radky.length }, uzivatelId);
    if (n.stav === 'nova') {
      await tx`UPDATE nakupni_doklady SET stav = 'schvalena', modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${n.id}`;
    }
    await zapisUdalostNakupu(tx, n.id, 'navazani',
      `Vydaná objednávka ${cislo}${n.stav === 'nova' ? '. Nová → Schválená' : ''}`,
      { objednavkaId: id, cislo, z: n.stav }, uzivatelId);
    return { ok: true, id, cislo, existovala: false };
  });
}

// ── Objednávka dodavateli k přijatým objednávkám e-shopu ───────

/** Detail přijaté objednávky e-shopu (src/routes/toneracek.js) a jeho právo. */
const PRAVO_PRIJATYCH_OBJEDNAVEK = 'ucetnictvi.objednavky';

/**
 * Založí vydanou objednávku zboží v transakci volajícího: hlavička, řádky,
 * vazby na přijaté objednávky e-shopu (nakupni_doklady_objednavky, migrace
 * 082) a událost. Volá ji expedice do skladu (zalozObjednavkuZExpedice
 * v src/expedice.js) a bude ji volat hromadná akce v Přijatých
 * objednávkách. Číslo VO z roční řady podle `datum`. Vrací { id, cislo }.
 */
export async function zalozObjednavkuDodavateli(tx, {
  nazev, datum, stav = 'rozpracovana', text = '', shopId = null, firmaId = null, cenySDph = false,
  polozky = [], objednavky = [], warehouseDispatchId = null, udalost = '', uzivatelId = null,
}) {
  const cfg = konfiguraceNakupu('vydana_objednavka');
  if (!cfg.stavy.some(([k]) => k === stav)) throw new Error(`Neznámý stav vydané objednávky: ${stav}`);
  const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('VO', ${datum}::date) AS cislo`;
  const id = generateId();
  await tx`
    INSERT INTO nakupni_doklady ${tx({
      id, druh: 'vydana_objednavka', cislo, stav, nazev: String(nazev).slice(0, LIMITY_NAKUPU.nazev), datum,
      text: String(text).slice(0, LIMITY_NAKUPU.text), shop_id: shopId, crm_company_id: firmaId, ceny_s_dph: cenySDph,
      warehouse_dispatch_id: warehouseDispatchId, created_by: uzivatelId, modified_by: uzivatelId,
    })}
  `;
  await zapisRadkyNakupu(tx, id, polozky);
  for (const orderId of objednavky) {
    await tx`INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id) VALUES (${id}, ${orderId}) ON CONFLICT DO NOTHING`;
  }
  await zapisUdalostNakupu(tx, id, 'zalozen', udalost || `${cfg.nazev} založena`,
    { objednavek: objednavky.length, radku: polozky.length, warehouseDispatchId }, uzivatelId);
  return { id, cislo };
}

/**
 * Přijaté objednávky, které vydaná objednávka pokrývá (karta na jejím
 * detailu). Odkaz jen s právem na Přijaté objednávky a v rozsahu e-shopů,
 * jinak jen číslo.
 */
export async function objednavkyKNakupu(sql, user, dokladId) {
  const radky = await sql`
    SELECT o.id, o.order_number, o.status, o.created_at, o.shop_id, s.name AS eshop
      FROM nakupni_doklady_objednavky v
      JOIN shop_orders o ON o.id = v.order_id
      LEFT JOIN shops s  ON s.id = o.shop_id
     WHERE v.doklad_id = ${String(dokladId)}
     ORDER BY o.created_at, o.id`;
  const pravo = isAllowed(user, PRAVO_PRIJATYCH_OBJEDNAVEK);
  return radky.map(o => ({
    cislo: o.order_number, stav: o.status, eshop: o.eshop, datum: ceskeDatum(prazskeDatum(o.created_at)),
    url: pravo && vidiEshop(user, o.shop_id) ? `/ucetnictvi/objednavky/${encodeURIComponent(o.id)}` : null,
  }));
}

/**
 * Vydané objednávky zboží k přijaté objednávce e-shopu (detail objednávky,
 * řádky Sklad a U dodavatele). Odkaz jen s právem na objednávky zboží.
 *
 * Pro stav skladu (popisSkladuDetail v src/stav-skladu.js) navíc: `stav`
 * vydané objednávky, `otevrena` (STAVY_OTEVRENE_VO), `dorazilo` = k ní už
 * je příjemka (Dorazilo nebo příjem s touto objednávkou), `fakturaId`
 * a `fakturaCislo` = přiřazená přijatá faktura, přednostně nejstarší, ke
 * které dodávku zatím nikdo nepotvrdil, jinak první přiřazená, bez faktury
 * null; `cekaNaDorazilo` = k té faktuře příjemka této objednávky ještě není.
 * Číslo faktury vidí i člověk bez práva na přijaté faktury (jako karta na
 * detailu vydané objednávky), odkaz na Dorazilo hlídá šablona.
 */
export async function nakupyKObjednavce(sql, user, orderId) {
  const radky = await sql`
    SELECT d.id, d.cislo, d.stav, f.name AS firma,
           EXISTS (SELECT 1 FROM sklad_doklady sd WHERE sd.druh = 'prijem' AND sd.nakupni_doklad_id = d.id) AS dorazilo,
           fa.id AS faktura_id, fa.number AS faktura_number, fa.internal_number AS faktura_internal_number,
           fa.supplier_number AS faktura_supplier_number, fa.ceka AS faktura_ceka
      FROM nakupni_doklady_objednavky v
      JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka'
      LEFT JOIN crm_companies f ON f.id = d.crm_company_id
      LEFT JOIN LATERAL (
        SELECT i.id, i.number, i.internal_number, i.supplier_number,
               NOT EXISTS (SELECT 1 FROM sklad_doklady sd
                            WHERE sd.druh = 'prijem' AND sd.nakupni_doklad_id = d.id AND sd.faktura_id = i.id) AS ceka
          FROM nakupni_doklady_faktury x
          JOIN accounting_invoices i ON i.id = x.invoice_id
         WHERE x.doklad_id = d.id
         ORDER BY ceka DESC, x.created_at, i.id
         LIMIT 1
      ) fa ON TRUE
     WHERE v.order_id = ${String(orderId)}
     ORDER BY d.created_at, d.id`;
  const cfg = konfiguraceNakupu('vydana_objednavka');
  const vidi = smiNakup(user, 'vydana_objednavka');
  return radky.map(d => ({
    cislo: d.cislo, firma: d.firma, stavText: popisStavuNakupu('vydana_objednavka', d.stav), ton: tonStavu(d.stav, 'nakup'),
    url: vidi ? `${cfg.cesta}/${encodeURIComponent(d.id)}` : null,
    stav: d.stav, otevrena: STAVY_OTEVRENE_VO.includes(d.stav), dorazilo: d.dorazilo,
    fakturaId: d.faktura_id ?? null,
    fakturaCislo: d.faktura_id
      ? cisloPrijateFaktury({ internal_number: d.faktura_internal_number, number: d.faktura_number, supplier_number: d.faktura_supplier_number })
      : null,
    cekaNaDorazilo: Boolean(d.faktura_id) && d.faktura_ceka === true,
  }));
}

// ── Přijaté faktury k vydaným objednávkám (migrace 083) ────────
//
// Vazba M:N v nakupni_doklady_faktury: jedna faktura TOP bývá za víc dní
// expedice, objednávka může být fakturovaná po částech. Přiřazuje se
// z obou detailů. Kdo nemá právo na druhou stranu, vidí jen číslo, bez
// odkazu a částky (jako v řetězu dokladů).

export const PRAVO_PRIJATYCH_FAKTUR = 'ucetnictvi.prijate-faktury';
export const CESTA_PRIJATYCH_FAKTUR = '/ucetnictvi/prijate-faktury';
/** Nejvíc nabízených faktur nebo objednávek ve výběru k přiřazení. */
export const MAX_KANDIDATU = 200;
/** Rozdíl pod korunu je zaokrouhlení, ne nesoulad (jako karta Sklad na faktuře). */
const TOLERANCE_ROZDILU = 1;

/** Smí člověk vidět přijatou fakturu (právo a rozsah e-shopů podle `shop_id`)? */
export function vidiPrijatouFakturu(user, faktura) {
  return Boolean(user) && isAllowed(user, PRAVO_PRIJATYCH_FAKTUR) && vidiEshop(user, faktura?.shop_id ?? null);
}

/** Číslo přijaté faktury, jak ho ukazuje její detail. */
export function cisloPrijateFaktury(i) {
  return i.internal_number || i.number || i.supplier_number || '–';
}

/**
 * Stejný dodavatel faktury `i` (accounting_invoices) a firmy `f`
 * (crm_companies): stejné IČO přes ico_klic, a když IČO na některé straně
 * chybí, stejný název. Aliasy `i` a `f` musí dotaz mít.
 */
function stejnyDodavatel(sql) {
  return sql`(
       (ico_klic(i.supplier_ico) IS NOT NULL AND ico_klic(i.supplier_ico) = ico_klic(f.ico))
    OR ((ico_klic(i.supplier_ico) IS NULL OR ico_klic(f.ico) IS NULL)
        AND btrim(COALESCE(i.supplier, '')) <> '' AND lower(btrim(i.supplier)) = lower(btrim(f.name)))
  )`;
}

const soucetRadkuSql = (sql) => sql`(SELECT ROUND(SUM(r.pocet * r.cena_za_jednotku), 2) FROM nakupni_doklady_polozky r WHERE r.doklad_id = d.id)`;
const radkuBezCenySql = (sql) => sql`(SELECT count(*)::int FROM nakupni_doklady_polozky r WHERE r.doklad_id = d.id AND r.cena_za_jednotku IS NULL)`;

/**
 * Přijaté faktury přiřazené k vydané objednávce (karta Přijaté faktury na
 * jejím detailu). `sdilena` = faktura je i u jiné objednávky.
 */
export async function fakturyKNakupu(sql, user, dokladId) {
  const id = String(dokladId);
  const radky = await sql`
    SELECT i.id, i.number, i.internal_number, i.supplier_number, i.issue_date, i.amount, i.total_amount,
           i.currency, i.status, i.shop_id,
           EXISTS (SELECT 1 FROM nakupni_doklady_faktury x WHERE x.invoice_id = i.id AND x.doklad_id <> ${id}) AS sdilena
      FROM nakupni_doklady_faktury v
      JOIN accounting_invoices i ON i.id = v.invoice_id
     WHERE v.doklad_id = ${id}
     ORDER BY i.issue_date NULLS LAST, i.id`;
  return radky.map(i => {
    const vidi = vidiPrijatouFakturu(user, i);
    return {
      id: i.id, cislo: cisloPrijateFaktury(i), vidi,
      cisloDodavatele: vidi ? (i.supplier_number || '') : '',
      datum: ceskeDatum(i.issue_date), stav: i.status, ton: tonStavu(i.status),
      zaklad: vidi ? Number(i.amount ?? 0) : null, celkem: vidi ? Number(i.total_amount ?? 0) : null,
      mena: i.currency || 'CZK', sdilena: i.sdilena,
      url: vidi ? `${CESTA_PRIJATYCH_FAKTUR}/${encodeURIComponent(i.id)}` : null,
    };
  });
}

/**
 * Vydané objednávky zboží přiřazené k přijaté faktuře (karta Vydané
 * objednávky na jejím detailu). `sdilena` = objednávka je i na jiné faktuře.
 */
export async function nakupyKFakture(sql, user, invoiceId) {
  const id = String(invoiceId);
  const radky = await sql`
    SELECT d.id, d.cislo, d.stav, d.datum, d.nazev, d.mena, d.ceny_s_dph, d.shop_id,
           s.name AS eshop, f.name AS firma,
           ${soucetRadkuSql(sql)} AS soucet, ${radkuBezCenySql(sql)} AS bez_ceny,
           EXISTS (SELECT 1 FROM nakupni_doklady_faktury x WHERE x.doklad_id = d.id AND x.invoice_id <> ${id}) AS sdilena
      FROM nakupni_doklady_faktury v
      JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka'
      LEFT JOIN shops s ON s.id = d.shop_id
      LEFT JOIN crm_companies f ON f.id = d.crm_company_id
     WHERE v.invoice_id = ${id}
     ORDER BY d.datum, d.cislo`;
  const cfg = konfiguraceNakupu('vydana_objednavka');
  const smi = smiNakup(user, 'vydana_objednavka');
  return radky.map(d => {
    const vidi = smi && vidiEshop(user, d.shop_id);
    return {
      id: d.id, cislo: d.cislo, vidi, nazev: vidi ? d.nazev : '', eshop: vidi ? (d.eshop || 'SEIL') : '', firma: vidi ? d.firma : '',
      datum: ceskeDatum(d.datum), stavText: popisStavuNakupu('vydana_objednavka', d.stav), ton: tonStavu(d.stav, 'nakup'),
      soucet: vidi && d.soucet !== null ? Number(d.soucet) : null, mena: d.mena, cenySDph: d.ceny_s_dph,
      bezCeny: vidi ? d.bez_ceny : 0, sdilena: d.sdilena,
      // Zboží e-shopu: naskladní se kontrolou dodávky Dorazilo (src/dodavka-nakupu.js).
      eshopova: Boolean(d.shop_id) && d.stav !== 'zrusena',
      url: vidi ? `${cfg.cesta}/${encodeURIComponent(d.id)}` : null,
    };
  });
}

/**
 * Řádky přiřazených objednávek sečtené po kódu, názvu, jednotce a ceně:
 * položky faktury, které hlavička z POHODY nebo Disku nemá. Jen objednávky
 * z `dokladIds` (ty, které člověk vidí).
 */
export async function polozkyNakupu(sql, dokladIds) {
  const ids = [...new Set((dokladIds ?? []).map(String))];
  if (!ids.length) return [];
  const radky = await sql`
    SELECT r.kod, r.nazev, r.jednotka, r.cena_za_jednotku, SUM(r.pocet) AS pocet,
           array_agg(DISTINCT d.cislo ORDER BY d.cislo) AS objednavky
      FROM nakupni_doklady_polozky r
      JOIN nakupni_doklady d ON d.id = r.doklad_id
     WHERE r.doklad_id = ANY(${ids}::text[])
     GROUP BY r.kod, r.nazev, r.jednotka, r.cena_za_jednotku
     ORDER BY lower(COALESCE(NULLIF(r.kod, ''), r.nazev)), r.nazev, r.cena_za_jednotku NULLS LAST`;
  return radky.map(r => ({
    kod: r.kod || '', nazev: r.nazev, jednotka: r.jednotka || '', pocet: Number(r.pocet),
    cena: r.cena_za_jednotku === null ? null : Number(r.cena_za_jednotku),
    celkem: r.cena_za_jednotku === null ? null : Math.round(Number(r.pocet) * Number(r.cena_za_jednotku) * 100) / 100,
    objednavky: r.objednavky,
  }));
}

/**
 * Srovnání součtu objednávek se součtem faktur (obě karty). Objednávky
 * bez DPH se srovnávají se základem faktur, s DPH s celkovou částkou.
 * Vrací { stav: 'sedi' | 'rozdil' | 'nelze', objednavky, faktury, rozdil,
 * sDph, mena, bezCeny, orientacni, duvod }. `orientacni`: některá faktura
 * nebo objednávka je navázaná i jinam, takže se součty krýt nemusí.
 */
export function srovnaniNakupuAFaktur({ objednavky = [], faktury = [] }) {
  const nelze = duvod => ({ stav: 'nelze', duvod });
  if (!objednavky.length || !faktury.length) return nelze('');
  if (objednavky.some(o => !o.vidi) || faktury.some(f => !f.vidi)) {
    return nelze('Část navázaných dokladů nevidíte, součty se nesrovnávají.');
  }
  const meny = new Set([...objednavky.map(o => o.mena || 'CZK'), ...faktury.map(f => f.mena || 'CZK')]);
  if (meny.size > 1) return nelze('Doklady jsou v různých měnách, součty se nesrovnávají.');
  const sDph = new Set(objednavky.map(o => Boolean(o.cenySDph)));
  if (sDph.size > 1) return nelze('Některé objednávky mají ceny s DPH a jiné bez, součty se nesrovnávají.');
  const jeSDph = [...sDph][0];
  const halere = n => Math.round(Number(n ?? 0) * 100);
  const sumaObjednavek = objednavky.reduce((a, o) => a + halere(o.soucet), 0) / 100;
  const sumaFaktur = faktury.reduce((a, f) => a + halere(jeSDph ? f.celkem : f.zaklad), 0) / 100;
  const rozdil = Math.round((sumaFaktur - sumaObjednavek) * 100) / 100;
  return {
    stav: Math.abs(rozdil) < TOLERANCE_ROZDILU ? 'sedi' : 'rozdil',
    objednavky: sumaObjednavek, faktury: sumaFaktur, rozdil, sDph: jeSDph, mena: [...meny][0],
    bezCeny: objednavky.reduce((a, o) => a + (o.bezCeny || 0), 0),
    orientacni: objednavky.some(o => o.sdilena) || faktury.some(f => f.sdilena),
    duvod: '',
  };
}

/**
 * Přijaté faktury, které jde k objednávce přiřadit: v rozsahu, ještě
 * nepřiřazené a od dodavatele objednávky (bez dodavatele všechny).
 * Nejnovější první, nejvýš MAX_KANDIDATU. Bez práva na faktury prázdné.
 */
export async function fakturyKPrirazeni(sql, user, doklad) {
  if (!isAllowed(user, PRAVO_PRIJATYCH_FAKTUR)) return [];
  const radky = await sql`
    SELECT i.id, i.number, i.internal_number, i.supplier_number, i.supplier, i.issue_date, i.amount, i.currency
      FROM accounting_invoices i
     WHERE i.type = 'received' AND ${vRozsahu(sql, user, sql`i.shop_id`)}
       AND NOT EXISTS (SELECT 1 FROM nakupni_doklady_faktury x WHERE x.invoice_id = i.id AND x.doklad_id = ${String(doklad.id)})
       ${doklad.crm_company_id
         ? sql`AND EXISTS (SELECT 1 FROM crm_companies f WHERE f.id = ${doklad.crm_company_id} AND ${stejnyDodavatel(sql)})`
         : sql``}
     ORDER BY i.issue_date DESC NULLS LAST, i.id DESC
     LIMIT ${MAX_KANDIDATU}`;
  return radky.map(i => ({
    id: i.id, cislo: cisloPrijateFaktury(i), cisloDodavatele: i.supplier_number || '', dodavatel: i.supplier || '',
    datum: ceskeDatum(i.issue_date), zaklad: Number(i.amount ?? 0), mena: i.currency || 'CZK',
  }));
}

/**
 * Vydané objednávky zboží, které jde k faktuře přiřadit: od jejího
 * dodavatele, v rozsahu, ne zrušené a ještě ne u této faktury. Napřed ty
 * bez faktury (`vyfakturovana` false), pak nejnovější. Bez práva prázdné.
 */
export async function nakupyKPrirazeni(sql, user, invoiceId) {
  if (!smiNakup(user, 'vydana_objednavka')) return [];
  const id = String(invoiceId);
  const radky = await sql`
    SELECT d.id, d.cislo, d.stav, d.datum, d.nazev, d.mena, d.ceny_s_dph, s.name AS eshop,
           ${soucetRadkuSql(sql)} AS soucet,
           EXISTS (SELECT 1 FROM nakupni_doklady_faktury x WHERE x.doklad_id = d.id) AS vyfakturovana
      FROM nakupni_doklady d
      JOIN accounting_invoices i ON i.id = ${id} AND i.type = 'received'
      JOIN crm_companies f ON f.id = d.crm_company_id
      LEFT JOIN shops s ON s.id = d.shop_id
     WHERE d.druh = 'vydana_objednavka' AND d.stav <> 'zrusena'
       AND ${vRozsahu(sql, user, sql`d.shop_id`)}
       AND ${stejnyDodavatel(sql)}
       AND NOT EXISTS (SELECT 1 FROM nakupni_doklady_faktury x WHERE x.doklad_id = d.id AND x.invoice_id = ${id})
     ORDER BY vyfakturovana, d.datum DESC, d.cislo DESC
     LIMIT ${MAX_KANDIDATU}`;
  return radky.map(d => ({
    id: d.id, cislo: d.cislo, nazev: d.nazev, eshop: d.eshop || 'SEIL', datum: ceskeDatum(d.datum),
    stavText: popisStavuNakupu('vydana_objednavka', d.stav),
    soucet: d.soucet === null ? null : Number(d.soucet), mena: d.mena, cenySDph: d.ceny_s_dph, vyfakturovana: d.vyfakturovana,
  }));
}

/** Proč přiřazení neprošlo. Sdílí je obě routy (detail objednávky i faktury). */
export const PREKAZKY_FAKTURY_K_NAKUPU = Object.freeze({
  fakturaNenalezena: 'Přijatou fakturu nenacházíme, nebo k ní nemáte přístup.',
  objednavkaNenalezena: 'Vydanou objednávku nenacházíme, nebo k ní nemáte přístup.',
  objednavkaZrusena: 'Ke zrušené objednávce fakturu přiřadit nejde.',
  vyberFaktury: 'Vyberte přijatou fakturu.',
  vyberObjednavky: 'Vyberte aspoň jednu vydanou objednávku.',
});

/**
 * Přiřadí přijatou fakturu k vydaným objednávkám v jedné transakci.
 * Práva a rozsah ověří routa. Zámky: faktura (FOR SHARE), pak objednávky
 * podle id (FOR UPDATE), jako smazání objednávky, které vazbu kontroluje
 * pod zámkem objednávky. Existující vazba se přeskočí, nová zapíše
 * objednávce událost. Vrací { chyba } nebo { prirazeno, faktura }.
 */
export async function priradFakturuKNakupum(sql, { invoiceId, dokladIds, uzivatelId = null }) {
  const ids = [...new Set((dokladIds ?? []).map(String).filter(Boolean))].sort();
  if (!ids.length) return { chyba: 'vyberObjednavky' };
  return sql.begin(async tx => {
    const [i] = await tx`
      SELECT id, number, internal_number, supplier_number FROM accounting_invoices
       WHERE id = ${String(invoiceId)} AND type = 'received' FOR SHARE`;
    if (!i) return { chyba: 'fakturaNenalezena' };
    const doklady = await tx`
      SELECT id, cislo, stav FROM nakupni_doklady
       WHERE id = ANY(${ids}::text[]) AND druh = 'vydana_objednavka'
       ORDER BY id FOR UPDATE`;
    if (doklady.length !== ids.length) return { chyba: 'objednavkaNenalezena' };
    if (doklady.some(d => d.stav === 'zrusena')) return { chyba: 'objednavkaZrusena' };
    const cislo = cisloPrijateFaktury(i);
    let prirazeno = 0;
    for (const d of doklady) {
      const novy = await tx`
        INSERT INTO nakupni_doklady_faktury (doklad_id, invoice_id, created_by)
        VALUES (${d.id}, ${i.id}, ${uzivatelId}) ON CONFLICT DO NOTHING RETURNING doklad_id`;
      if (!novy.length) continue;
      prirazeno += 1;
      await zapisUdalostNakupu(tx, d.id, 'navazani', `Přiřazena přijatá faktura ${cislo}`,
        { fakturaId: i.id, fakturaCislo: cislo }, uzivatelId);
    }
    return { prirazeno, faktura: { id: i.id, cislo } };
  });
}

/**
 * Odebere fakturu z objednávky (pod zámkem objednávky) a zapíše událost.
 * Vrací { odebrano: boolean }, nebo null, když objednávka neexistuje.
 */
export async function odeberFakturuZNakupu(sql, { invoiceId, dokladId, uzivatelId = null }) {
  return sql.begin(async tx => {
    const [d] = await tx`SELECT id FROM nakupni_doklady WHERE id = ${String(dokladId)} AND druh = 'vydana_objednavka' FOR UPDATE`;
    if (!d) return null;
    const pryc = await tx`
      DELETE FROM nakupni_doklady_faktury WHERE doklad_id = ${d.id} AND invoice_id = ${String(invoiceId)} RETURNING invoice_id`;
    if (!pryc.length) return { odebrano: false };
    const [i] = await tx`SELECT number, internal_number, supplier_number FROM accounting_invoices WHERE id = ${String(invoiceId)}`;
    const cislo = i ? cisloPrijateFaktury(i) : String(invoiceId);
    await zapisUdalostNakupu(tx, d.id, 'navazani', `Odebrána přijatá faktura ${cislo}`,
      { fakturaId: String(invoiceId), fakturaCislo: cislo }, uzivatelId);
    return { odebrano: true };
  });
}

// ── Smazání ────────────────────────────────────────────────────

export const PROC_NELZE_SMAZAT_NAKUP = Object.freeze({
  nabidka: 'K poptávce je přijatá nabídka. Nejdřív smažte ji (jde jen nabídka ve stavu Nová).',
  stav: 'Smazat jde jen nabídku ve stavu Nová. Schválenou nebo odmítnutou nechte v evidenci.',
  objednavka: 'K nabídce je vydaná objednávka. Nejdřív smažte ji (jde jen rozpracovaná objednávka).',
  stavObjednavky: 'Smazat jde jen rozpracovanou objednávku. Objednanou nebo dodanou nechte v evidenci, neplatnou přepněte na Zrušená.',
  faktura: 'K objednávce je přiřazená přijatá faktura. Nejdřív ji odeberte v kartě Přijaté faktury.',
});

/**
 * Proč doklad smazat nejde, nebo null. `maNaslednika`: doklad má navázaný
 * další doklad řetězu; `maFakturu`: objednávka má přijatou fakturu (migrace 083).
 */
export function prekazkaSmazaniNakupu(d, { maNaslednika = false, maFakturu = false } = {}) {
  if (d.druh === 'vydana_poptavka') return maNaslednika ? 'nabidka' : null;
  if (d.druh === 'vydana_objednavka') {
    if (d.stav !== 'rozpracovana') return 'stavObjednavky';
    return maFakturu ? 'faktura' : null;
  }
  if (maNaslednika) return 'objednavka';
  return d.stav === 'nova' ? null : 'stav';
}

/**
 * Smazání dokladu i s řádky, historií a řádky příloh (kaskáda). Nabídka
 * k poptávce vrátí poptávku ze Zodpovězené na Odeslanou, objednávka
 * k nabídce zapíše nabídce událost (stav nabídky zůstává). Vrací null
 * (nenalezen), { prekazka } nebo { d, soubory, priloh }; soubory z disku
 * smaže volající až po commitu (jen ty, na které nic jiného neukazuje).
 */
export async function smazNakup(sql, druh, id, { uzivatelId = null } = {}) {
  konfiguraceNakupu(druh);
  return sql.begin(async tx => {
    const [pred] = await tx`SELECT predchozi_id FROM nakupni_doklady WHERE id = ${String(id)} AND druh = ${druh}`;
    if (!pred) return null;
    // Předchůdce první, pak doklad (pořadí jako vytvorPrijatouNabidku
    // a vytvorVydanouObjednavku, které zamykají předchůdce).
    const [p] = pred.predchozi_id
      ? await tx`SELECT id, cislo, stav FROM nakupni_doklady WHERE id = ${pred.predchozi_id} FOR UPDATE`
      : [null];
    const [d] = await tx`SELECT * FROM nakupni_doklady WHERE id = ${String(id)} AND druh = ${druh} FOR UPDATE`;
    if (!d) return null;
    // Následník vzniká jen pod zámkem dokladu (výš), takže tahle odpověď platí do commitu.
    const [naslednik] = await tx`SELECT 1 FROM nakupni_doklady WHERE predchozi_id = ${d.id}`;
    // Fakturu přiřazuje priradFakturuKNakupum také pod zámkem objednávky.
    const [faktura] = await tx`SELECT 1 FROM nakupni_doklady_faktury WHERE doklad_id = ${d.id}`;
    const prekazka = prekazkaSmazaniNakupu(d, { maNaslednika: Boolean(naslednik), maFakturu: Boolean(faktura) });
    if (prekazka) return { prekazka };

    const soubory = (await tx`SELECT path FROM attachments WHERE nakupni_doklad_id = ${d.id}`).map(x => x.path);
    await tx`DELETE FROM nakupni_doklady WHERE id = ${d.id}`;
    if (p && druh === 'prijata_nabidka' && p.stav === 'zodpovezena') {
      await tx`UPDATE nakupni_doklady SET stav = 'odeslana', modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${p.id}`;
      await zapisUdalostNakupu(tx, p.id, 'navazani', `Přijatá nabídka ${d.cislo} smazána. Zodpovězená → Odeslaná`,
        { nabidkaCislo: d.cislo, z: 'zodpovezena', na: 'odeslana' }, uzivatelId);
    } else if (p && druh === 'vydana_objednavka') {
      await zapisUdalostNakupu(tx, p.id, 'navazani', `Vydaná objednávka ${d.cislo} smazána`,
        { objednavkaCislo: d.cislo }, uzivatelId);
    }
    const drzene = new Set((await tx`SELECT path FROM attachment_files WHERE path = ANY(${soubory})`).map(x => x.path));
    return { d, soubory: soubory.filter(c => !drzene.has(c)), priloh: soubory.length };
  });
}
