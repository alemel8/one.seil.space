// Co čtou obrazovky Účetnictví → Odměny pletařkám (src/routes/odmeny-pletarek.js)
// a věty, které z toho skládají. Nic nezapisuje.
//
// Zakázky ke schválení a všechny zápisy jsou v src/pletarky-odmeny.js, kdy je
// zaplaceno, ví jen vyplacenoSql() v src/pletarky-vyplata.js. Tady je, co z toho
// vidí obsluha: odměny k výplatě, vyplacené po letech, jedna odměna na detailu
// a platby v bance, o kterých odměna neví.
//
// Nejhorší, co obrazovka může způsobit, je druhá platba. Kdy se odměna zaplatit
// nesmí, dokud se něco nevyjasní, proto říká na jednom místě procNeplatit().
// Číslo účtu čte jen nactiOdmenu(), ostatní dotazy ho ven nedávají.

import { ceskeDatum, prazskeDatum } from './prazsky-cas.js';
import { ctiUcet, konecUctu, uprav } from './cislo-uctu.js';
import { dokladOdesel, keSchvaleni } from './pletarky-odmeny.js';
import { ciselneId } from './pletarky-podminky.js';
import { ZABOR_PLATI } from './pletarky-postup.js';
import { vyplacenoSql } from './pletarky-vyplata.js';
import { jmenoPletarky } from './pletarky-zakazky.js';

/** Text, ve kterém se den ani částka nerozdělí na dva řádky: „1. 4. 2027“ a „1 500 Kč“ mají pevné mezery. */
export const pevne = (text) => text.replace(/(\d\.) (?=\d)|(\d) (?=Kč)/g, '$1$2\u00a0');

/** Den pro obsluhu: „1. 4. 2027“. */
export const datum = (den) => pevne(ceskeDatum(den));

/** Částka pro obsluhu: „1 500 Kč“, s haléři „968,50 Kč“. */
export function kc(castka) {
  const n = Number(castka);
  return pevne(`${n.toLocaleString('cs-CZ', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })} Kč`);
}

/** „1 odměna“, „2 odměny“, „5 odměn“. */
const pocet = (n, jeden, par, mnoho) => `${n} ${n === 1 ? jeden : n > 1 && n < 5 ? par : mnoho}`;

// ── Doklad a e-mail ────────────────────────────────────────────

/** Doklady, které vystavuje systém a posílá je pletařce. */
const NASE_DOKLADY = Object.freeze(['doklad', 'vyuctovani']);

const sloupceOdeslani = (sql) => sql`
  odm.odeslano_at, odm.chyba, odm.pokusu,
  (odm.odeslano_at IS NULL AND odm.chyba = '' AND odm.pokus_at > NOW() - ${ZABOR_PLATI}::interval) IS TRUE AS posila_se`;

/**
 * Dostala pletařka doklad e-mailem? 'odesel' | 'posila' (právě teď) | 'mozna'
 * (pošta neodpověděla, nebo pokus skončil bez výsledku) | 'neodesel'. Null =
 * neposílá se: doklad není náš, nebo odměna už neplatí.
 */
function stavOdeslani(odm) {
  if (odm.stav !== 'schvalena' || !NASE_DOKLADY.includes(odm.druh)) return null;
  if (odm.odeslano_at) return 'odesel';
  if (odm.posila_se) return 'posila';
  return dokladOdesel(odm) ? 'mozna' : 'neodesel';
}

// ── Platby v bance ─────────────────────────────────────────────

/** Pohyb (alias t) se symbolem a částkou odměny (`odmena` = její alias), oběma směry: peníze se mohly i vrátit. */
const pohybOdmenySql = (sql, odmena = 'odm') => sql`
  t.currency = 'CZK' AND t.amount = ${sql(odmena)}.k_vyplate AND ${sql(odmena)}.vs <> ''
  AND LTRIM(RIGHT(REGEXP_REPLACE(t.variable_symbol, '[^0-9]', '', 'g'), 10), '0') = ${sql(odmena)}.vs`;

/** Účet, který stránka Banka ukáže bez ?ucet= (první aktivní, aktivniUcty()). */
const vychoziUcetSql = (sql) => sql`(SELECT MIN(id) FROM accounting_bank_accounts WHERE active)`;

/** Platby pro větu a odkaz: { castka, den, vs, ucet }, `ucet` = id účtu, když není výchozí na stránce Banka. */
const sloupcePlatby = (sql) => sql`
  t.amount AS castka, t.transaction_date::text AS den, odm.vs, NULLIF(t.bank_account_id, ${vychoziUcetSql(sql)}) AS ucet`;

/**
 * Platby v bance, které k odměně podle symbolu a částky patří a ona je za svou
 * nemá: druhá platba, vrácené peníze, nebo platba, která se s ní nespárovala.
 * U zrušené a u zaplacené jinak každá, i spárovaná. Bez symbolu (faktura bez
 * číslic v čísle, Už vyplaceno) není podle čeho hledat.
 */
export function platbyNavic(sql, id) {
  return sql`
    SELECT ${sloupcePlatby(sql)}
      FROM pletarky_odmeny odm
      JOIN accounting_bank_transactions t ON ${pohybOdmenySql(sql)}
      LEFT JOIN receipts r ON r.id = odm.receipt_id
      LEFT JOIN accounting_invoices f ON f.id = odm.invoice_id
     WHERE odm.id = ${ciselneId(id)}
       AND (odm.stav = 'storno' OR t.id IS DISTINCT FROM COALESCE(r.bank_tx_id, f.bank_transaction_id)
         OR (odm.vyplaceno_dne IS NOT NULL AND odm.druh <> 'drive'))
     ORDER BY t.transaction_date, t.id
  `;
}

/**
 * Platby za zrušené odměny téhle zakázky. Nová odměna má jiný symbol, sama by
 * o nich nevěděla a peníze by odešly podruhé.
 */
export function platbyZaZrusene(sql, osloveniId) {
  return sql`
    SELECT ${sloupcePlatby(sql)}
      FROM pletarky_odmeny odm
      JOIN accounting_bank_transactions t ON ${pohybOdmenySql(sql)}
     WHERE odm.osloveni_id = ${ciselneId(osloveniId)} AND odm.stav = 'storno'
     ORDER BY t.transaction_date, t.id
  `;
}

const vyjmenuj = (platby) => platby.map((p) => `${kc(p.castka)} z ${datum(p.den)}`).join(', ');

const NEZ_POSLETE = 'Než pošlete novou, ověřte, jestli peníze už neodešly.';

/** Upozornění na platby z platbyNavic(), `stav` odměny = 'zaplacena' | 'nezaplacena' | 'zrusena'. Bez plateb null. */
export function vetaPlateb(platby, stav) {
  if (!platby.length) return null;
  const jedna = platby.length === 1;
  if (stav === 'zrusena') return `Odměna je zrušená, ale v bance ${jedna ? 'je za ni platba' : 'jsou za ni platby'} ${vyjmenuj(platby)}. ${NEZ_POSLETE}`;
  if (stav === 'nezaplacena') {
    return `V bance ${jedna ? 'je platba' : 'jsou platby'} se stejným variabilním symbolem a částkou: ${vyjmenuj(platby)}. K téhle odměně ale ${jedna ? 'přiřazená není' : 'přiřazené nejsou'}.`;
  }
  return `V bance ${jedna ? 'je k téhle odměně ještě jiná platba' : 'jsou k téhle odměně ještě jiné platby'}: ${vyjmenuj(platby)}. Nešly peníze dvakrát, nebo se nevrátily?`;
}

/** Upozornění na platby z platbyZaZrusene() u nové odměny a při jejím schválení. Bez plateb null. */
export function vetaPlatebZaZrusene(platby) {
  if (!platby.length) return null;
  return `V bance ${platby.length === 1 ? 'je platba' : 'jsou platby'} za zrušenou odměnu téhle zakázky: ${vyjmenuj(platby)}. ${NEZ_POSLETE}`;
}

/** Kde platby v Bance najít: hledání podle symbolu na účtu, ze kterého odešly. */
export const odkazDoBanky = ([{ vs, ucet }]) => `/ucetnictvi/banka?q=${vs}${ucet ? `&ucet=${ucet}` : ''}`;

/**
 * Platba odešla jinam než na účet z dokladu? Věta, nebo null: účty sedí, nebo je
 * není s čím porovnat (banka protiúčet nedala). Když se liší jen předčíslí, mají
 * oba stejný konec, proto se tam ukážou celá čísla.
 */
export function vetaJinehoUctu(protiucet, naDoklade) {
  const [odeslano, doklad] = [ctiUcet(protiucet), ctiUcet(naDoklade)];
  if (!odeslano || !doklad || uprav(odeslano) === uprav(doklad)) return null;
  const [kam, melo] = [konecUctu(odeslano), konecUctu(doklad)];
  if (kam === melo) return `Platba odešla na účet ${uprav(odeslano)}, na dokladu je ${uprav(doklad)}. Ověřte to.`;
  return `Platba odešla na účet končící ${kam}, na dokladu je ${melo}. Ověřte to.`;
}

// ── Kdy se zaplatit nesmí ──────────────────────────────────────

/** Číslo účtu v údajích (alias v) je teď jiné než ve snímku odměny (alias odm). */
const jinyUcetSql = (sql) => sql`(v.ucet <> '' AND v.ucet <> odm.prijemce->>'ucet') IS TRUE`;

export const VETY_NEPLATIT = Object.freeze({
  ucet: 'Pletařka mezitím změnila číslo účtu. Ověřte ho s ní, zrušte doklad a schvalte odměnu znovu.',
  zaplacena: 'Faktura je vedená jako zaplacená, platba v bance ale chybí. Než zaplatíte, ověřte, jestli peníze už neodešly.',
  platba: 'V bance už je za tuhle zakázku platba. Než zaplatíte, podívejte se na ni.',
  nesouhlas: 'Pletařka píše, že v dokladu něco nesedí. Než zaplatíte, domluvte se s ní.',
});

/**
 * Proč nezaplacenou odměnu teď neplatit, kódy z VETY_NEPLATIT, prázdné = zaplatit
 * jde. Bere { jiny_ucet, vedena_zaplacena, platba_v_bance, nesouhlas_at }.
 */
export const procNeplatit = (odm) => [
  odm.jiny_ucet && 'ucet', odm.vedena_zaplacena && 'zaplacena', odm.platba_v_bance && 'platba', odm.nesouhlas_at && 'nesouhlas',
].filter(Boolean);

// ── Přehled ────────────────────────────────────────────────────

/**
 * Schválené odměny, na které ještě nic neodešlo, první ta s nejbližším dnem.
 * K tomu, co je v odměně, `odeslani` (stavOdeslani()) a `neplatit` (procNeplatit()).
 */
export async function odmenyKVyplate(sql) {
  const radky = await sql`
    SELECT odm.id, odm.public_id, odm.poptavka_cislo, odm.nazev, odm.stav, odm.druh, odm.cislo, odm.k_vyplate, odm.nesouhlas_at,
           odm.splatnost::text AS splatnost, odm.prijemce->>'jmeno' AS jmeno, ${sloupceOdeslani(sql)},
           ${jinyUcetSql(sql)} AS jiny_ucet, (f.status = 'Zaplacena') IS TRUE AS vedena_zaplacena,
           EXISTS (SELECT 1 FROM pletarky_odmeny tez JOIN accounting_bank_transactions t ON ${pohybOdmenySql(sql, 'tez')}
                    WHERE tez.id = odm.id OR (tez.osloveni_id = odm.osloveni_id AND tez.stav = 'storno')) AS platba_v_bance
      FROM pletarky_odmeny odm
      LEFT JOIN pletarky_vyplatni_udaje v ON v.pletarka_id = odm.pletarka_id
      LEFT JOIN accounting_invoices f ON f.id = odm.invoice_id
     WHERE odm.stav = 'schvalena' AND ${vyplacenoSql(sql)} IS NULL
     ORDER BY odm.splatnost, odm.id
  `;
  return radky.map((odm) => ({ ...odm, odeslani: stavOdeslani(odm), neplatit: procNeplatit(odm) }));
}

const soucet = (radky) => radky.reduce((halere, r) => halere + Math.round(Number(r.k_vyplate) * 100), 0) / 100;

/**
 * Vyplacené odměny jednoho roku, podle dne platby:
 *   roky     – roky, ve kterých nějaká odměna odešla, od posledního;
 *   rok      – který se ukazuje: `rok`, když v něm nějaká je, jinak poslední;
 *   celkem   – kolik za ten rok odešlo (Kč);
 *   pletarky – [{ jmeno, celkem, odmeny }], poslední zaplacená první. Jedna
 *              pletařka = jeden účet na webu, i když si mezitím změnila jméno.
 */
export async function vyplaceneOdmeny(sql, { rok = null } = {}) {
  const vyplacene = sql`(
    SELECT odm.id, odm.public_id, odm.contact_id, odm.shop_id, odm.poptavka_cislo, odm.nazev, odm.druh, odm.cislo, odm.k_vyplate,
           odm.prijemce->>'jmeno' AS jmeno, ${vyplacenoSql(sql)} AS den
      FROM pletarky_odmeny odm WHERE odm.stav = 'schvalena'
  )`;
  const roky = (await sql`SELECT DISTINCT EXTRACT(YEAR FROM den)::int AS rok FROM ${vyplacene} o WHERE den IS NOT NULL ORDER BY 1 DESC`).map((r) => r.rok);
  const vybrany = roky.includes(rok) ? rok : roky[0] ?? null;
  const radky = vybrany === null ? [] : await sql`
    SELECT o.id, o.public_id, o.contact_id, o.shop_id, o.jmeno, o.poptavka_cislo, o.nazev, o.druh, o.cislo, o.k_vyplate, o.den::text AS den
      FROM ${vyplacene} o WHERE EXTRACT(YEAR FROM o.den) = ${vybrany} ORDER BY o.den DESC, o.id DESC
  `;
  const pletarky = new Map();
  for (const r of radky) {
    const klic = `${r.shop_id}:${r.contact_id}`;
    if (!pletarky.has(klic)) pletarky.set(klic, { jmeno: r.jmeno, odmeny: [] });
    pletarky.get(klic).odmeny.push(r);
  }
  return {
    roky, rok: vybrany, celkem: soucet(radky),
    pletarky: [...pletarky.values()].map((p) => ({ ...p, celkem: soucet(p.odmeny) })),
  };
}

/**
 * Zaplacené odměny, ke kterým pletařka napsala, že v dokladu něco nesedí, a nikdo
 * to nevyřídil. Zaplacením její zpráva nezmizí, na odpověď čeká dál.
 */
export function zaplaceneSNesouhlasem(sql) {
  return sql`
    SELECT odm.id, odm.public_id, odm.cislo, odm.prijemce->>'jmeno' AS jmeno
      FROM pletarky_odmeny odm
     WHERE odm.stav = 'schvalena' AND odm.nesouhlas_at IS NOT NULL AND ${vyplacenoSql(sql)} IS NOT NULL
     ORDER BY odm.nesouhlas_at, odm.id
  `;
}

const NEJVYS_UKONCENYCH = 100;

/**
 * Zakázky bez odměny a zrušené odměny, od poslední. Bez nich by se k omylu, který
 * jde vrátit, nešlo dostat. „Bez odměny“, které se už vrátilo, chybí: nic po něm nezbylo.
 */
export function ukonceneOdmeny(sql) {
  return sql`
    SELECT odm.id, odm.public_id, odm.poptavka_cislo, odm.nazev, odm.stav, odm.druh, odm.cislo, odm.k_vyplate, odm.prijemce->>'jmeno' AS jmeno,
           COALESCE(odm.zruseno_at, odm.schvaleno_at) AS kdy
      FROM pletarky_odmeny odm WHERE odm.stav = 'neni' OR (odm.stav = 'storno' AND odm.druh IS NOT NULL)
     ORDER BY kdy DESC, odm.id DESC LIMIT ${NEJVYS_UKONCENYCH}
  `;
}

/**
 * Co se zakázkou bez odměny (řádek keSchvaleni() nebo podkladySchvaleni()):
 *   'narok'    – pletařka na odměnu nárok nemá;
 *   'predani'  – chybí den předání, bez něj není od čeho počítat;
 *   'ceka'     – ještě ji schválit nejde, od kdy ano je v schvalitOd;
 *   'udaje'    – chybí, kam odměnu poslat;
 *   'platce'   – podle ARES je plátce DPH (jen na stránce schválení);
 *   'faktura'  – fakturu pošle sama a obsluha ji přiřadí;
 *   'schvalit' – všechno je, může se schválit.
 */
export function coSOdmenou(r, dnes) {
  if (!r.narok) return 'narok';
  if (!r.schvalitOd) return 'predani';
  if (r.schvalitOd > dnes) return 'ceka';
  if (r.chybi.some((pole) => pole !== 'faktura')) return 'udaje';
  if (r.ares?.platce) return 'platce';
  return r.doklad === 'faktura' ? 'faktura' : 'schvalit';
}

/** Pořadí v Ke schválení: nahoře, co jde schválit hned, dole, co ještě nejde. */
const PORADI = ['schvalit', 'faktura', 'udaje', 'predani', 'ceka'];

/**
 * Zakázky z keSchvaleni() pro přehled, navíc `jmeno` pletařky a `co` (coSOdmenou()).
 * Nahoře, co jde schválit hned, potom co na něco čeká, dole, co ještě nejde.
 */
export async function zakazkyKeSchvaleni(sql, dnes) {
  const radky = await keSchvaleni(sql);
  const pletarky = [...new Set(radky.map((r) => r.z.pletarka_id))];
  const jmena = new Map(await Promise.all(pletarky.map(async (id) => [id, await jmenoPletarky(sql, id)])));
  const den = (r) => (r.co === 'ceka' ? r.schvalitOd : r.splatnost) ?? '9999';
  return radky.map((r) => ({ ...r, jmeno: jmena.get(r.z.pletarka_id), co: coSOdmenou(r, dnes) }))
    .sort((a, b) => PORADI.indexOf(a.co) - PORADI.indexOf(b.co) || den(a).localeCompare(den(b)) || a.z.osloveni_id - b.z.osloveni_id);
}

/**
 * Věta nad přehled: co je teď potřeba, s lhůtou, která už uplynula, dvě.
 * `kSchvaleni` = zakazkyKeSchvaleni(), `kVyplate` = odmenyKVyplate(). K zaplacení
 * se počítá jen odměna, u které zaplacení nic nebrání, ostatní jsou mezi těmi,
 * u kterých je napřed potřeba něco doplnit nebo vyřešit. Lhůta se hlídá u všech,
 * i u těch, které ještě nikdo neschválil.
 */
export function vetaPrehledu({ kSchvaleni, kVyplate, dnes }) {
  const kolik = (...co) => kSchvaleni.filter((r) => co.includes(r.co)).length;
  const schvalit = kolik('schvalit');
  const zaplatit = kVyplate.filter((odm) => !odm.neplatit.length);
  const poLhute = [...kSchvaleni, ...kVyplate].filter((r) => r.splatnost && r.splatnost < dnes);
  const faktury = kolik('faktura');
  const resit = kolik('udaje', 'predani') + kVyplate.length - zaplatit.length;

  const casti = schvalit ? [`${pocet(schvalit, 'odměna', 'odměny', 'odměn')} ke schválení`] : [];
  if (zaplatit.length) {
    const doKdy = zaplatit[0].splatnost < dnes ? '' : `${zaplatit.length > 1 ? ', nejbližší' : ''} do ${datum(zaplatit[0].splatnost)}`;
    casti.push(`${schvalit ? zaplatit.length : pocet(zaplatit.length, 'odměna', 'odměny', 'odměn')} k zaplacení${doKdy}`);
  }
  if (resit) {
    const u = casti.length ? `u ${pocet(resit, 'další', 'dalších', 'dalších')}` : `U ${pocet(resit, 'odměny', 'odměn', 'odměn')}`;
    casti.push(`${u} je potřeba něco doplnit nebo vyřešit`);
  }

  if (!casti.length) {
    const [ceka] = kSchvaleni.filter((r) => r.co === 'ceka');
    const dal = faktury ? ` Čekáme na ${pocet(faktury, 'fakturu', 'faktury', 'faktur')} od pletařek.`
      : ceka ? ` Nejbližší odměna půjde schválit ${datum(ceka.schvalitOd)}.` : '';
    const napsat = poLhute.length ? ` U ${poLhute.length} už lhůta k zaplacení uplynula, napište si o ${poLhute.length === 1 ? 'ni' : 'ně'}.` : '';
    return `Teď není co schvalovat ani platit.${dal}${napsat}`;
  }
  const udelat = poLhute.every((r) => zaplatit.includes(r)) ? 'zaplaťte' : 'vyřiďte';
  const hned = !poLhute.length ? ''
    : schvalit + zaplatit.length + resit + faktury === 1 ? ` Lhůta byla do ${datum(poLhute[0].splatnost)}, ${udelat} ji hned.`
      : ` U ${poLhute.length} už lhůta uplynula, ${udelat} ${poLhute.length === 1 ? 'ji' : 'je'} hned.`;
  return `${casti.join(', ')}.${hned}`;
}

// ── Detail ─────────────────────────────────────────────────────

/**
 * Jedna odměna na detail, nebo null: sloupce tabulky (dny YYYY-MM-DD) a k nim
 *   zaplaceno    – den platby, nebo null; vBance = je z pohybu v bance;
 *   protiucet    – kam ten pohyb podle banky odešel;
 *   nesouhlas    – nesouhlas_at jako text, pozná se podle něj, že napsala znovu;
 *   jiny_ucet, vedena_zaplacena – viz procNeplatit();
 *   odeslani     – stavOdeslani(); schvalil_jmeno, zrusil_jmeno – kdo z obsluhy;
 *   soubor       – jméno souboru s dokladem; doPohody = den exportu do POHODY;
 *   bezRegistrace – nový doklad k zakázce už vystavit nejde (jako u zrusitOdmenu());
 *   nova         – public_id odměny, která u zakázky platí místo téhle.
 * Snímek příjemce nese celé číslo účtu, adresu a datum narození: na stránku jde
 * jen to, co je na ní potřeba.
 */
export async function nactiOdmenu(sql, id) {
  const [odm] = await sql`
    SELECT odm.id, odm.public_id, odm.pletarka_id, odm.osloveni_id, odm.poptavka_id, odm.poptavka_cislo, odm.nazev, odm.stav, odm.druh, odm.cislo,
           odm.vs, odm.castka, odm.k_vyplate, odm.duvod, odm.splatnost::text AS splatnost, odm.prijemce, odm.receipt_id, odm.invoice_id,
           odm.vyplaceno_dne::text AS vyplaceno_dne, odm.vyplaceno_duvod, odm.nesouhlas_text, odm.nesouhlas_at,
           to_char(odm.nesouhlas_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS nesouhlas,
           odm.schvaleno_at, odm.zruseno_at, odm.duvod_zruseni, ${sloupceOdeslani(sql)}, ${vyplacenoSql(sql)}::text AS zaplaceno,
           ${jinyUcetSql(sql)} AS jiny_ucet, (f.status = 'Zaplacena' AND f.bank_transaction_id IS NULL AND odm.vyplaceno_dne IS NULL) IS TRUE AS vedena_zaplacena,
           t.id IS NOT NULL AS v_bance, t.counterparty_account AS protiucet,
           COALESCE(r.attachment_path, f.attachment_path) AS soubor, COALESCE(r.pohoda_exported_at, f.pohoda_exported_at) AS do_pohody,
           (o.id IS NULL OR p.profil_smazan_at IS NOT NULL) AS bez_registrace, nova.public_id AS nova,
           NULLIF(TRIM(CONCAT_WS(' ', us.first_name, us.last_name)), '') AS schvalil_jmeno,
           NULLIF(TRIM(CONCAT_WS(' ', uz.first_name, uz.last_name)), '') AS zrusil_jmeno
      FROM pletarky_odmeny odm
      LEFT JOIN pletarky p ON p.id = odm.pletarka_id
      LEFT JOIN poptavky_pletarky o ON o.id = odm.osloveni_id
      LEFT JOIN pletarky_vyplatni_udaje v ON v.pletarka_id = odm.pletarka_id
      LEFT JOIN receipts r ON r.id = odm.receipt_id
      LEFT JOIN accounting_invoices f ON f.id = odm.invoice_id
      LEFT JOIN accounting_bank_transactions t ON t.id = COALESCE(r.bank_tx_id, f.bank_transaction_id)
      LEFT JOIN pletarky_odmeny nova ON nova.osloveni_id = odm.osloveni_id AND nova.stav <> 'storno' AND nova.id <> odm.id
      LEFT JOIN users us ON us.id = odm.schvalil
      LEFT JOIN users uz ON uz.id = odm.zrusil
     WHERE odm.id = ${ciselneId(id)}
  `;
  if (!odm) return null;
  const { v_bance: vBance, do_pohody: doPohody, bez_registrace: bezRegistrace, ...sloupce } = odm;
  return { ...sloupce, vBance, doPohody: prazskeDatum(doPohody), bezRegistrace, odeslani: stavOdeslani(odm) };
}

/** Zpráva pro příjemce: „Odměna OD27-0001“. Bez hvězdičky, ta v QR platbě odděluje pole, a nejvýš 60 znaků. */
export const zpravaPlatby = (odm) => `Odměna ${odm.cislo || odm.poptavka_cislo}`.replace(/\*/g, '').slice(0, 60);
