// Vydané nabídky (Účetnictví → Nabídky → Vydané nabídky) – jádro bez Fastify.
//
// Nabídka Q26-0001 vzniká vždy z přijaté poptávky (tlačítko „Vytvořit
// nabídku“) a e-shop má vždy z ní. Z poptávky převezme snímek zákazníka,
// kontakt v CRM, jazyk a řádky košíku; další nabídka k téže poptávce řádky
// a text poslední nabídky. Rozhodnutí majitele 6. a 7. 12. 2026.
//
// Stav mění jen akce (tabulka AKCE níž): úprava tužkou, odeslání e-mailem
// (src/nabidky-odeslani.js), schválení zákazníkem (src/nabidky-objednavka.js),
// odmítnutí a zrušení. „Po platnosti“ se odvozuje z plati_do.
//
// U e-shopu s výrobními kroky může být nabídka zakázkou na míru (src/na-miru.js):
// kus plete vybraná pletařka. Co z toho pro nabídku plyne, říká
// zakazkaNabidky(), cenu práce a termín dodání počítá src/prace-v-nabidce.js.
//
// Kdo nabídku vidí: právo Vydané nabídky a rozsah její poptávky
// (rozsahPoptavek v src/poptavky.js). Podprávo Všechny systémy platí pro
// obojí.
//
// Zámky: každý zápis nabídky jde přes zamkniNabidky(): poptávka FOR UPDATE,
// pak všechny její nabídky ORDER BY id FOR UPDATE. Zápisy poptávky zamykají
// poptávku první taky, takže pořadí je všude stejné a souběh neskončí
// deadlockem.

import { generateId } from './db.js';
import { isAllowed } from './access.js';
import { prazskeDatum, jenDatum } from './prazsky-cas.js';
import { parametr } from './strankovani.js';
import {
  LIMITY, nastaveniPoptavek, radek, rozsahPoptavek, soucetRadku, vidiPoptavkyBezOmezeni, zapisUdalost,
} from './poptavky.js';
import { SKU_PRACE, jeNaMiru, jePrace } from './na-miru.js';
import { osloveniPoptavky } from './pletarky-rozeslani.js';
import { platnaDohoda } from './pletarky-dohoda.js';
import { cenyPrace, praceVNabidce, terminDodani, varovaniUPletarky } from './prace-v-nabidce.js';

export const PRAVO_NABIDKY = 'ucetnictvi.vydane-nabidky';
export const CESTA_NABIDEK = '/ucetnictvi/vydane-nabidky';

// ── Stavy a akce ───────────────────────────────────────────────

export const STAVY_NABIDEK = [
  ['rozpracovana', 'Rozpracovaná'],
  ['odeslana',     'Odeslaná'],
  ['schvalena',    'Schválená'],
  ['odmitnuta',    'Odmítnutá'],
  ['zrusena',      'Zrušená'],
];

const POPISY = new Map([...STAVY_NABIDEK, ['po_platnosti', 'Po platnosti']]);
export const OTEVRENE_STAVY = ['rozpracovana', 'odeslana'];
export const KONECNE_STAVY = new Set(['schvalena', 'odmitnuta', 'zrusena']);

export function popisStavuNabidky(stav) {
  return POPISY.get(stav) ?? stav;
}

/** Odeslaná nabídka, jejíž platnost skončila před pražským dneškem. */
export function jePoPlatnosti(n, dnes = prazskeDatum(new Date())) {
  const den = jenDatum(n?.plati_do);
  return n?.stav === 'odeslana' && Boolean(den) && den < dnes;
}

/** Stav na odznak: u odeslané nabídky po platnosti „po_platnosti“. */
export function zobrazenyStav(n, dnes) {
  return jePoPlatnosti(n, dnes) ? 'po_platnosti' : n.stav;
}

/**
 * Co jde s nabídkou v daném stavu udělat (tabulka v plánu etapy 2a):
 *
 * | Akce       | Rozpracovaná | Odeslaná | Schválená, Odmítnutá, Zrušená |
 * |------------|--------------|----------|-------------------------------|
 * | upravit    | ano          | ano      | ne                            |
 * | odeslat    | ano          | ano      | ne                            |
 * | schvalit   | ano          | ano      | ne                            |
 * | odmitnout  | ne           | ano      | ne                            |
 * | zrusit     | ano          | ano      | ne                            |
 */
export const AKCE = Object.freeze({
  upravit:   new Set(['rozpracovana', 'odeslana']),
  odeslat:   new Set(['rozpracovana', 'odeslana']),
  schvalit:  new Set(['rozpracovana', 'odeslana']),
  odmitnout: new Set(['odeslana']),
  zrusit:    new Set(['rozpracovana', 'odeslana']),
});

export function smiAkci(stav, akce) {
  return Boolean(AKCE[akce]?.has(stav));
}

/** Zábor odesílání trvá nejvýš minutu (pak se bere jako opuštěný). */
export const ZABOR_MS = 60_000;

/** Odesílá se nabídka právě teď? Zábor mladší než minuta. */
export function odesilaSe(n, now = new Date()) {
  if (!n?.odesila_od) return false;
  return now.getTime() - new Date(n.odesila_od).getTime() < ZABOR_MS;
}

// ── Kdo nabídky vidí ───────────────────────────────────────────

/** Smí uživatel do Vydaných nabídek? (Strážce matice to hlídá podle cesty, tohle je pro tlačítka jinde.) */
export function smiNabidky(user) {
  return isAllowed(user, PRAVO_NABIDKY);
}

/**
 * Podmínka viditelnosti nad aliasy n (nabídka) a p (její poptávka): rozsah
 * poptávky. Kdo vidí všechny systémy, dostane TRUE.
 */
export function rozsahNabidek(sql, user) {
  return rozsahPoptavek(sql, user);
}

/** Smí uživatel nabídku vidět? Neexistující nabídka = false. */
export async function nabidkaViditelna(sql, user, id) {
  // Omezený na e-shopy jde přes rozsahNabidek i se Všemi systémy (src/rozsah-eshopu.js).
  if (vidiPoptavkyBezOmezeni(user)) {
    const [n] = await sql`SELECT 1 FROM nabidky WHERE id = ${String(id)}`;
    return Boolean(n);
  }
  const [n] = await sql`
    SELECT 1 FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id
     WHERE n.id = ${String(id)} AND ${rozsahNabidek(sql, user)}`;
  return Boolean(n);
}

/**
 * Vydaná nabídka podle čísla (Q26-0001) pro vazbu z vydané objednávky
 * zboží i práce (migrace 080). Najde jen nabídku, kterou uživatel vidí
 * (právo a rozsah poptávek), velikost písmen nerozhoduje. Vrací id, nebo null.
 */
export async function nabidkaPodleCisla(sql, user, cislo) {
  if (!cislo || !smiNabidky(user)) return null;
  const [q] = await sql`SELECT id FROM nabidky WHERE upper(cislo) = ${String(cislo).toUpperCase()}`;
  if (!q || !(await nabidkaViditelna(sql, user, q.id))) return null;
  return q.id;
}

// ── Zámky ──────────────────────────────────────────────────────

/**
 * Zamkne poptávku a všechny její nabídky (v tomhle pořadí) a vrátí je
 * načtené až pod zámkem: { poptavka, nabidky, nabidka }. U nabídky nejdřív
 * zjistí její poptávku (poptavka_id se nemění). Null, když poptávka nebo
 * hledaná nabídka mezitím zmizela.
 */
export async function zamkniNabidky(tx, { poptavkaId = null, nabidkaId = null }) {
  let pid = poptavkaId;
  if (!pid) {
    const [n] = await tx`SELECT poptavka_id FROM nabidky WHERE id = ${String(nabidkaId)}`;
    if (!n) return null;
    pid = n.poptavka_id;
  }
  const [poptavka] = await tx`SELECT * FROM poptavky WHERE id = ${pid} FOR UPDATE`;
  if (!poptavka) return null;
  const nabidky = await tx`SELECT * FROM nabidky WHERE poptavka_id = ${pid} ORDER BY id FOR UPDATE`;
  const nabidka = nabidkaId ? (nabidky.find(n => n.id === String(nabidkaId)) ?? null) : null;
  if (nabidkaId && !nabidka) return null;
  return { poptavka, nabidky, nabidka };
}

// ── Řádky ──────────────────────────────────────────────────────

/** Celé číslo z formuláře („1 234“ i „-50“), jinak null. */
export function celeCislo(hodnota) {
  const s = parametr(hodnota).replace(/\s/g, '');
  return /^-?\d{1,9}$/.test(s) ? Number(s) : null;
}

/** SKU řádků, které nejsou zboží: DOPRAVA (doprava jako řádek) a PRACE (práce pletařky). */
export const SKU_VELKYMI = Object.freeze(['DOPRAVA', 'PRACE']);

/**
 * Řádky nabídky z formuláře. Pole mají jedinečná jména podle pořadí
 * (polozka_0_nazev, polozka_0_pocet, …), vykresluje je server. Řádek bez
 * názvu se neukládá – tím se i maže. Vrací { polozky } nebo { chyba }:
 * polozky (počet nebo cena mimo meze), dlouhe, polozek (víc než 200),
 * soucet (záporný součet).
 */
export function radkyNabidky(b) {
  const indexy = [...new Set(Object.keys(b)
    .map(k => /^polozka_(\d{1,4})_nazev$/.exec(k)?.[1])
    .filter(Boolean).map(Number))].sort((x, y) => x - y);
  const polozky = [];
  for (const i of indexy) {
    const nazev = radek(b[`polozka_${i}_nazev`]);
    if (!nazev) continue;
    const skuText = radek(b[`polozka_${i}_sku`]);
    // Dopočtené řádky (doprava, práce pletařky) jen velkými písmeny: podle nich
    // je pozná sklad, marketing i web e-shopu (PSEUDO_SKU v src/expedice.js).
    const sku = SKU_VELKYMI.includes(skuText.toUpperCase()) ? skuText.toUpperCase() : skuText;
    const poznamka = radek(b[`polozka_${i}_poznamka`]);
    const pocetText = parametr(b[`polozka_${i}_pocet`]);
    const cenaText = parametr(b[`polozka_${i}_cena`]);
    const pocet = pocetText === '' ? 1 : celeCislo(pocetText);
    const cena = cenaText === '' ? 0 : celeCislo(cenaText);
    if (pocet === null || pocet < 1 || pocet > LIMITY.pocet || cena === null || Math.abs(cena) > LIMITY.cena) {
      return { chyba: 'polozky' };
    }
    if (nazev.length > LIMITY.polozkaNazev || sku.length > LIMITY.sku || poznamka.length > LIMITY.polozkaPoznamka) {
      return { chyba: 'dlouhe' };
    }
    polozky.push({ sku, nazev, pocet, cenaZaKus: cena, poznamka });
  }
  if (polozky.length > LIMITY.polozek) return { chyba: 'polozek' };
  if (soucetRadku(polozky) < 0) return { chyba: 'soucet' };
  return { polozky };
}

/** Řádky nabídky: celé přepsání (DELETE + INSERT) v transakci volajícího. */
export async function zapisRadkyNabidky(tx, nabidkaId, polozky) {
  await tx`DELETE FROM nabidky_polozky WHERE nabidka_id = ${nabidkaId}`;
  for (const [i, p] of polozky.entries()) {
    await tx`
      INSERT INTO nabidky_polozky (nabidka_id, poradi, sku, nazev, pocet, cena_za_kus, poznamka)
      VALUES (${nabidkaId}, ${i}, ${p.sku || ''}, ${p.nazev}, ${p.pocet}, ${p.cenaZaKus ?? p.cena_za_kus ?? 0}, ${p.poznamka || ''})
    `;
  }
}

export async function zapisUdalostNabidky(sql, nabidkaId, druh, textUdalosti, detail = {}, uzivatelId = null) {
  await sql`
    INSERT INTO nabidky_udalosti (nabidka_id, druh, text, detail, created_by)
    VALUES (${nabidkaId}, ${druh}, ${textUdalosti}, ${sql.json(detail)}, ${uzivatelId})
  `;
}

/** Řádky ve tvaru snímku (porovnání s posledním odesláním). */
export function snimekRadku(polozky) {
  return (polozky || []).map(p => ({
    sku: p.sku || '', nazev: p.nazev, pocet: Number(p.pocet),
    cena: Number(p.cena_za_kus ?? p.cenaZaKus ?? 0), poznamka: p.poznamka || '',
  }));
}

/**
 * Změnil se od posledního odeslání termín dodání (nabidky.dodani_do)? Snímek
 * ho má jen u zakázky na míru, jinému zákazníkovi v e-mailu žádný nepřišel.
 * Nabídka odeslaná dřív, než termín v nabídkách byl, se proto bere jako beze změny.
 */
export function zmenaDodani(dodaniDo, snimek) {
  return Boolean(snimek) && Object.hasOwn(snimek, 'dodani_do') && jenDatum(snimek.dodani_do) !== jenDatum(dodaniDo);
}

/**
 * Změnily se od posledního odeslání řádky, součet nebo termín dodání? `snimek`
 * je detail poslední události 'odeslana' ({ radky, soucet, dodani_do }). Bez
 * odeslání false.
 */
export function zmenaOdOdeslani(polozky, snimek, dodaniDo = null) {
  if (!snimek) return false;
  const ted = snimekRadku(polozky).map(({ sku, nazev, pocet, cena }) => ({ sku, nazev, pocet, cena }));
  const tehdy = (snimek.radky || []).map(({ sku = '', nazev, pocet, cena }) => ({ sku, nazev, pocet: Number(pocet), cena: Number(cena) }));
  return Number(snimek.soucet) !== soucetRadku(polozky) || JSON.stringify(ted) !== JSON.stringify(tehdy)
    || zmenaDodani(dodaniDo, snimek);
}

// ── Zakázka na míru ────────────────────────────────────────────

/**
 * Co u nabídky plyne z práce pletařky: { nastaveni, vybrana, naMiru }.
 *   nastaveni – nastaveniPoptavek() e-shopu poptávky;
 *   vybrana   – řádek vybrané pletařky (osloveniPoptavky()), nebo null. Bez
 *               výrobních kroků vždy null, takový e-shop pletařky nemá;
 *   naMiru    – je to zakázka na míru? U schválené nabídky to, co se zapsalo při
 *               schválení, jinak podle pravidla jeNaMiru().
 * Rozhoduje-li se podle toho zápis, volat pod zámkem poptávky: výběr pletařky
 * ji zamyká taky.
 */
export async function zakazkaNabidky(db, { nabidka: n, shopId, polozky }) {
  const nastaveni = await nastaveniPoptavek(db, shopId);
  const vybrana = nastaveni.vyrobni_kroky
    ? (await osloveniPoptavky(db, n.poptavka_id)).find((o) => o.stav === 'vybrana') ?? null
    : null;
  return { nastaveni, vybrana, naMiru: n.stav === 'schvalena' ? n.na_miru : jeNaMiru({ nastaveni, radky: polozky, vybrana }) };
}

/** Je SEIL plátce DPH? Bez nastavení firmy ano, jako v src/ziskovost.js. */
export async function seilPlatce(db) {
  const [firma] = await db`SELECT vat_payer FROM company_settings LIMIT 1`;
  return firma?.vat_payer !== false;
}

/**
 * Věty pro obsluhu k práci pletařky v nabídce (praceVNabidce()), null
 * u uzavřené nabídky a bez vybrané pletařky. `zakazka` je zakazkaNabidky().
 */
export async function vetyKPraci(db, { nabidka: n, polozky, zakazka, smiCastky }) {
  if (!zakazka.vybrana || !smiAkci(n.stav, 'upravit')) return null;
  return praceVNabidce({
    vybrana: zakazka.vybrana, radky: polozky, platnost: n.plati_do, dodaniDo: n.dodani_do, dnes: prazskeDatum(new Date()),
    prirazka: zakazka.nastaveni.prirazka_prace, seilPlatce: await seilPlatce(db), smiCastky,
  });
}

// ── Založení z poptávky ────────────────────────────────────────

/** Proč z poptávky nejde založit nabídku; texty pro detail poptávky. */
export const PREKAZKY_ZALOZENI = Object.freeze({
  zrusena: 'Poptávka je zrušená. Pokud zákazník přece jen chce nabídku, změňte nejdřív stav tužkou.',
  objednavka: 'Z poptávky už vznikla objednávka.',
  schvalena: 'Zákazník už k poptávce schválil nabídku. Další by vedla k druhé faktuře.',
});

/** Proč k poptávce nejde vytvořit nabídku, nebo null. `nabidky` jsou nabídky poptávky (stav). */
export function prekazkaZalozeni(p, nabidky = []) {
  if (p.shop_order_id) return 'objednavka';
  // Schválená nabídka bez e-shopu objednávku nemá; druhá by znamenala druhou ruční fakturu.
  if (nabidky.some(n => n.stav === 'schvalena')) return 'schvalena';
  if (p.stav === 'zrusena') return 'zrusena';
  return null;
}

/** Poptávka má nabídku odeslanou postaru (sloupce poptávky, ještě bez tabulky nabidky). */
export function maNabidkuPostaru(p, nabidky) {
  return Boolean(p.nabidka_odeslana_at) && !(nabidky?.length);
}

/**
 * Založí nabídku k poptávce. Vrací { ok, id, cislo }, { nenalezena: true },
 * nebo { chyba: kód z PREKAZKY_ZALOZENI }.
 *
 * Předvyplní snímek zákazníka, kontakt v CRM, jazyk a název. Řádky: u první
 * nabídky řádky poptávky (košík z webu, případně nabídka odeslaná postaru)
 * a text i budoucí platnost nabídky postaru; u další řádky a text poslední
 * nabídky téže poptávky.
 *
 * S vybranou pletařkou první nabídka dostane řádek práce s doporučenou cenou,
 * když ho poptávka nemá. Termín dodání se u každé nabídky počítá znovu
 * z termínu pletařky, z předchozí nabídky se nepřebírá.
 */
export async function zalozNabidku(sql, poptavkaId, { uzivatelId = null, log = null } = {}) {
  const vysledek = await sql.begin(async tx => {
    const zamceno = await zamkniNabidky(tx, { poptavkaId });
    if (!zamceno) return { nenalezena: true };
    const { poptavka: p, nabidky } = zamceno;
    const prekazka = prekazkaZalozeni(p, nabidky);
    if (prekazka) return { chyba: prekazka };

    const dnes = prazskeDatum(new Date());
    const posledni = [...nabidky].sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || (a.id < b.id ? 1 : -1))[0];
    let radky;
    let textNabidky = '';
    let platiDo = null;
    if (posledni) {
      radky = await tx`SELECT sku, nazev, pocet, cena_za_kus, poznamka FROM nabidky_polozky
                        WHERE nabidka_id = ${posledni.id} ORDER BY poradi, id`;
      textNabidky = posledni.text;
    } else {
      radky = await tx`SELECT sku, nazev, pocet, cena_za_kus, poznamka FROM poptavky_polozky
                        WHERE poptavka_id = ${p.id} ORDER BY poradi, id`;
      textNabidky = p.nabidka_text || '';
      const platnost = jenDatum(p.nabidka_plati_do);
      if (platnost && platnost >= dnes) platiDo = platnost;
    }
    const { nastaveni, vybrana } = await zakazkaNabidky(tx, { nabidka: { poptavka_id: p.id }, shopId: p.shop_id, polozky: radky });
    const dohoda = vybrana && platnaDohoda(vybrana);
    if (!posledni && dohoda?.cena && !radky.some(jePrace)) {
      const { doporucena } = cenyPrace(dohoda.cena, { prirazka: nastaveni.prirazka_prace, seilPlatce: await seilPlatce(tx) });
      radky = [...radky, { sku: SKU_PRACE, nazev: 'Práce pletařky', pocet: 1, cena_za_kus: doporucena }];
    }

    const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('Q', ${dnes}::date) AS cislo`;
    const id = generateId();
    await tx`
      INSERT INTO nabidky ${tx({
        id, cislo, poptavka_id: p.id, stav: 'rozpracovana',
        nazev: p.nazev || '', jmeno: p.jmeno || '', email: p.email || '', telefon: p.telefon || '',
        firma: p.firma || '', ico: p.ico || '', jazyk: p.jazyk || 'cs',
        crm_contact_id: p.crm_contact_id, crm_company_id: p.crm_company_id,
        text: textNabidky, plati_do: platiDo, dodani_do: terminDodani(dohoda?.termin, dnes),
        created_by: uzivatelId, modified_by: uzivatelId,
      })}
    `;
    await zapisRadkyNabidky(tx, id, radky);
    const odkud = posledni ? `podle nabídky ${posledni.cislo}` : maNabidkuPostaru(p, nabidky) ? 'z nabídky odeslané postaru' : 'z poptávky';
    await zapisUdalostNabidky(tx, id, 'zalozena', `Nabídka založena k poptávce ${p.cislo} (řádky ${odkud})`,
      { poptavkaId: p.id, podle: posledni?.id ?? null, radku: radky.length }, uzivatelId);
    await zapisUdalost(tx, p.id, 'nabidka', `Vytvořena nabídka ${cislo}`, { nabidkaId: id, cislo }, uzivatelId);
    return { ok: true, id, cislo, poptavka: p };
  });
  if (vysledek.ok) {
    log?.info({ nabidka: vysledek.id, cislo: vysledek.cislo, poptavka: poptavkaId, userId: uzivatelId }, 'nabídka založena');
  }
  return vysledek;
}

// ── Seznam ─────────────────────────────────────────────────────

export const ZALOZKY_NABIDEK = [
  ['otevrene',     'Otevřené'],
  ['po-platnosti', 'Po platnosti'],
  ['schvalene',    'Schválené'],
  ['odmitnute',    'Odmítnuté a zrušené'],
  ['vse',          'Vše'],
];

/**
 * Podmínka seznamu bez záložky nad aliasy n a p (poptávka). Hledá podle
 * čísla nabídky i poptávky, jména, e-mailu, telefonu (i jen číslic), firmy
 * a názvu. `uzivatel` je povinný: seznam ukáže jen nabídky v jeho rozsahu.
 */
export function podminkaNabidek(sql, { uzivatel, q = '', shopId = null } = {}) {
  if (uzivatel === undefined) throw new Error('podminkaNabidek: chybí uživatel, seznam by ukázal všechny nabídky');
  const kde = [rozsahNabidek(sql, uzivatel)];
  if (q) {
    const vzor = `%${q}%`;
    const cislice = q.replace(/\D/g, '');
    const vzorTelefonu = cislice.length >= 3 ? `%${cislice}%` : null;
    kde.push(sql`(n.cislo ILIKE ${vzor} OR p.cislo ILIKE ${vzor} OR n.jmeno ILIKE ${vzor}
                  OR n.email ILIKE ${vzor} OR n.telefon ILIKE ${vzor} OR n.firma ILIKE ${vzor}
                  OR n.nazev ILIKE ${vzor}
                  OR (${vzorTelefonu}::text IS NOT NULL
                      AND regexp_replace(n.telefon, '\\D', '', 'g') LIKE ${vzorTelefonu}))`);
  }
  if (shopId) kde.push(sql`p.shop_id = ${shopId}`);
  return kde;
}

function podminkaZalozky(sql, zalozka, dnes) {
  switch (zalozka) {
    case 'otevrene':     return sql`(n.stav = 'rozpracovana' OR (n.stav = 'odeslana' AND (n.plati_do IS NULL OR n.plati_do >= ${dnes}::date)))`;
    case 'po-platnosti': return sql`(n.stav = 'odeslana' AND n.plati_do < ${dnes}::date)`;
    case 'schvalene':    return sql`n.stav = 'schvalena'`;
    case 'odmitnute':    return sql`n.stav IN ('odmitnuta', 'zrusena')`;
    default:             return null;
  }
}

function kde(sql, casti) {
  const platne = casti.filter(Boolean);
  return platne.length ? platne.reduce((a, b) => sql`${a} AND ${b}`, sql`WHERE TRUE`) : sql``;
}

/** Počty záložek nad společným filtrem: { otevrene, 'po-platnosti', schvalene, odmitnute, vse }. */
export async function poctyZalozekNabidek(sql, filtry, dnes) {
  const [r] = await sql`
    SELECT COUNT(*) FILTER (WHERE ${podminkaZalozky(sql, 'otevrene', dnes)})::int     AS otevrene,
           COUNT(*) FILTER (WHERE ${podminkaZalozky(sql, 'po-platnosti', dnes)})::int AS po_platnosti,
           COUNT(*) FILTER (WHERE n.stav = 'schvalena')::int                          AS schvalene,
           COUNT(*) FILTER (WHERE n.stav IN ('odmitnuta', 'zrusena'))::int            AS odmitnute,
           COUNT(*)::int                                                             AS vse
      FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id
      ${kde(sql, podminkaNabidek(sql, filtry))}
  `;
  return { otevrene: r.otevrene, 'po-platnosti': r.po_platnosti, schvalene: r.schvalene, odmitnute: r.odmitnute, vse: r.vse };
}

/**
 * Stránka seznamu se součtem řádků. ORDER BY končí id, jinak by stránkování
 * mohlo řádek přeskočit.
 */
export async function nabidkyPrehled(sql, filtry, { zalozka, dnes, limit, offset }) {
  return sql`
    SELECT n.id, n.cislo, n.stav, n.nazev, n.jmeno, n.email, n.firma, n.plati_do, n.odeslana_at,
           n.created_at, n.shop_order_id, p.id AS poptavka_id, p.cislo AS poptavka_cislo, p.shop_id,
           (SELECT COALESCE(SUM(r.pocet * r.cena_za_kus), 0)::bigint FROM nabidky_polozky r WHERE r.nabidka_id = n.id) AS soucet
      FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id
      ${kde(sql, [...podminkaNabidek(sql, filtry), podminkaZalozky(sql, zalozka, dnes)])}
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT ${limit} OFFSET ${offset}
  `;
}

/** Počty po e-shopech poptávky na dlaždice: { celkem: {celkem, otevrene}, [shopId]: {…} }. */
export async function souhrnyEshopuNabidek(sql, uzivatel, dnes) {
  const radky = await sql`
    SELECT p.shop_id, COUNT(*)::int AS celkem,
           COUNT(*) FILTER (WHERE ${podminkaZalozky(sql, 'otevrene', dnes)})::int AS otevrene
      FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id
     WHERE ${rozsahNabidek(sql, uzivatel)}
     GROUP BY p.shop_id
  `;
  const souhrny = { celkem: { celkem: 0, otevrene: 0 } };
  for (const r of radky) {
    souhrny.celkem.celkem += r.celkem;
    souhrny.celkem.otevrene += r.otevrene;
    if (r.shop_id !== null) souhrny[r.shop_id] = { celkem: r.celkem, otevrene: r.otevrene };
  }
  return souhrny;
}

// ── Detail ─────────────────────────────────────────────────────

/**
 * Nabídka se vším, co detail ukazuje: poptávka (číslo, stav, e-shop, kdo
 * vyřizuje), objednávka, řádky, historie a snímek posledního odeslání.
 * Null, když neexistuje.
 */
export async function nabidkaDetail(sql, id) {
  const [nabidka] = await sql`
    SELECT n.*,
           p.cislo AS poptavka_cislo, p.stav AS poptavka_stav, p.shop_id, p.nazev AS poptavka_nazev,
           p.vyrizuje, p.smazat_po AS poptavka_smazat_po, p.shop_order_id AS poptavka_objednavka_id,
           s.name AS eshop_nazev, s.slug AS eshop_slug, s.url AS eshop_url, s.active AS eshop_aktivni,
           COALESCE(sp.uchovani_mesicu, 12) AS uchovani_mesicu,
           COALESCE(sp.vyrobni_kroky, FALSE) AS vyrobni_kroky, COALESCE(sp.zakazky_z_nabidky, FALSE) AS zakazky_z_nabidky,
           c.first_name AS kontakt_jmeno, c.last_name AS kontakt_prijmeni, c.email AS kontakt_email,
           f.name AS crm_firma,
           o.order_number AS objednavka_cislo, o.status AS objednavka_stav, o.payment_method AS objednavka_platba,
           v.first_name AS vyrizuje_jmeno, v.last_name AS vyrizuje_prijmeni
      FROM nabidky n
      JOIN poptavky p             ON p.id = n.poptavka_id
      LEFT JOIN shops s           ON s.id = p.shop_id
      LEFT JOIN shop_poptavky sp  ON sp.shop_id = p.shop_id
      LEFT JOIN crm_contacts c    ON c.id = n.crm_contact_id
      LEFT JOIN crm_companies f   ON f.id = n.crm_company_id
      LEFT JOIN shop_orders o     ON o.id = n.shop_order_id
      LEFT JOIN users v           ON v.id = p.vyrizuje
     WHERE n.id = ${String(id)}
  `;
  if (!nabidka) return null;
  const [polozky, udalosti] = await Promise.all([
    sql`SELECT id, poradi, sku, nazev, pocet, cena_za_kus, poznamka
          FROM nabidky_polozky WHERE nabidka_id = ${nabidka.id} ORDER BY poradi, id`,
    sql`SELECT u.id, u.druh, u.text, u.detail, u.created_at,
               k.first_name AS kdo_jmeno, k.last_name AS kdo_prijmeni
          FROM nabidky_udalosti u LEFT JOIN users k ON k.id = u.created_by
         WHERE u.nabidka_id = ${nabidka.id} ORDER BY u.created_at DESC, u.id DESC`,
  ]);
  const posledniOdeslani = udalosti.find(u => u.druh === 'odeslana')?.detail ?? null;
  return { nabidka, polozky, udalosti, posledniOdeslani, soucet: soucetRadku(polozky) };
}

/**
 * Nabídky poptávky pro její detail (číslo, stav, součet, platnost), nejnovější
 * první. `slibeno` = dokdy jsme zákazníkovi slíbili dodat (YYYY-MM-DD): co měl
 * v posledním e-mailu, u schválené zakázky na míru co v ní je. Jinak null.
 */
export async function nabidkyPoptavky(sql, poptavkaId) {
  return sql`
    SELECT n.id, n.cislo, n.stav, n.plati_do, n.odeslana_at, n.odesila_od, n.created_at, n.shop_order_id, n.zaplaceno_at,
           CASE WHEN n.stav = 'schvalena' THEN CASE WHEN n.na_miru THEN n.dodani_do::text END
                ELSE (SELECT u.detail->>'dodani_do' FROM nabidky_udalosti u
                       WHERE u.nabidka_id = n.id AND u.druh = 'odeslana' ORDER BY u.created_at DESC, u.id DESC LIMIT 1) END AS slibeno,
           (SELECT COALESCE(SUM(r.pocet * r.cena_za_kus), 0)::bigint FROM nabidky_polozky r WHERE r.nabidka_id = n.id) AS soucet
      FROM nabidky n WHERE n.poptavka_id = ${poptavkaId}
     ORDER BY n.created_at DESC, n.id DESC
  `;
}

/** Stavy poptávky, ve kterých už kus jde zákazníkovi. */
const KUS_NA_CESTE = new Set(['poslat_zakaznikovi', 'odeslana_zakaznikovi']);

/**
 * Věty o nabídce zákazníkovi k pletařkám na kartě poptávky:
 * { [id oslovení]: [věta] } (varovaniUPletarky()), u uzavřené poptávky {}.
 *
 * Cena se porovnává se schválenou nabídkou. Termín s tím, co jsme zákazníkovi
 * slíbili: ve schválené nabídce, jinak v poslední odeslané. Kusu, který už
 * jde zákazníkovi, se slib netýká.
 *
 * nabidky  – nabidkyPoptavky(), osloveni – osloveniPoptavky()
 */
export async function vetyKPletarkam(sql, { poptavka: p, nabidky, osloveni }) {
  const schvalena = nabidky.find((n) => n.stav === 'schvalena');
  const platna = schvalena ?? nabidky.find((n) => n.stav === 'odeslana');
  if (!platna || p.stav === 'hotova' || p.stav === 'zrusena') return {};
  const volby = {
    radky: schvalena ? await sql`SELECT sku, pocet, cena_za_kus FROM nabidky_polozky WHERE nabidka_id = ${schvalena.id}` : [],
    slibeno: KUS_NA_CESTE.has(p.stav) ? null : platna.slibeno,
    seilPlatce: await seilPlatce(sql),
  };
  return Object.fromEntries(osloveni.map((o) => [o.id, varovaniUPletarky(o, volby)]).filter(([, vety]) => vety.length));
}
