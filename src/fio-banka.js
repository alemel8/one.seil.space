/**
 * Pohyby na účtu u Fio banky stažené přes Fio API a spárované s doklady.
 *
 * ## Token
 *
 * Fio vydává token vždy k jednomu účtu. V prostředí serveru (Coolify) je
 * FIO_API_TOKEN pro korunový účet a FIO_API_TOKEN_EUR, FIO_API_TOKEN_USD
 * (obecně FIO_API_TOKEN_<cokoli>) pro další; v jedné proměnné jich může být
 * i víc oddělených čárkou. Na který účet pohyby patří, říká až odpověď Fio,
 * název proměnné je jen popisek pro stránku. Token se zakládá v internetovém
 * bankovnictví: Nastavení → API, s právem jen ke sledování účtu. Platí
 * nejvýš 180 dní, s automatickým prodlužováním se platnost obnoví při
 * každém přihlášení do bankovnictví. Do databáze ani do logu se token
 * nezapisuje, stav stahování se k němu váže přes otisk (fio_stahovani).
 *
 * ## Odkud a kdy
 *
 * Každých 10 minut `periods/{token}/{od}/{do}/transactions.json`. Pohyby
 * „od posledního stažení“ (`last`) by byly kratší dotaz, jenže zarážku drží
 * banka a posune ji každé stažení tím tokenem, i cizí. Období od dne, do
 * kterého je účet stažený, s týdenním překryvem, nic takového nepotřebuje:
 * co už v systému je, se pozná podle ID pohybu (UNIQUE external_id).
 *
 * První stažení novým tokenem začíná dneškem. Starší pohyby by jinak prošly
 * automatickým párováním proti dokladům, které se mezitím vyřídily jinak,
 * a zaplacená zálohovka posílá objednávku do skladu. Starší pohyby doplní
 * tlačítko „Doplnit starší pohyby“ (doplnHistorii níž, bez párování) nebo
 * ruční import CSV (scripts/import-vypisy-csv.js). Nový token k účtu, který
 * se už stahoval (po vypršení starého), naváže tam, kde starý skončil.
 *
 * Fio dovolí jeden dotaz na token za 30 sekund (jinak 409) a bez zvláštní
 * autorizace jen pohyby mladší 90 dní (jinak 422). Neplatný nebo neaktivní
 * token hlásí jako 500.
 *
 * ## Co s nimi
 *
 * Uložení a párování dělá src/banka.js stejně jako pro webhook, platby
 * s Doklady o odměně pletařkám páruje sparujOdmeny() v src/pletarky-odmeny.js.
 * Chyba stažení se zapíše do fio_stahovani a stránka Banka ji ukáže, dokud se
 * další stažení nepovede.
 */

import crypto from 'node:crypto';
import { getDb } from './db.js';
import { jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { sparujNezlikvidovane, ulozPohyby } from './banka.js';

export const FIO_API = 'https://fioapi.fio.cz/v1/rest';
// FIO_API_URL jen pro zkoušku proti napodobenině API na vlastním stroji.
const adresaApi = () => (process.env.FIO_API_URL || FIO_API).replace(/\/+$/, '');
export const INTERVAL_MS = 10 * 60_000;
/** Fio: jeden dotaz na token za 30 s. */
export const ODSTUP_MS = 30_000;
/**
 * Jak dlouho čekat na odpověď. Na neplatný token Fio odpovídá chybou 500 až
 * po zhruba 30 s (ověřeno 5. 12. 2026), s čekáním 30 s se hlásilo „neodpovědělo“
 * místo „token neplatí“.
 */
export const CEKANI_MS = 60_000;
const PREKRYV_DNU = 7;
/** Starší pohyby chce Fio jen po silné autorizaci v bankovnictví (422). */
const NEJVIC_DNU_ZPET = 89;

export class FioChyba extends Error {
  /**
   * `prechodna`: zkusí se příště a na stránce se jako chyba neukazuje (409).
   * `status`: HTTP stav odpovědi Fio, pokud nějaká přišla.
   */
  constructor(zprava, { prechodna = false, status = null } = {}) {
    super(zprava);
    this.name = 'FioChyba';
    this.prechodna = prechodna;
    this.status = status;
  }
}

/**
 * Tokeny z prostředí s názvem proměnné, odkud jsou: nejdřív FIO_API_TOKEN,
 * pak FIO_API_TOKEN_<cokoli> podle abecedy. Stejný token podruhé se vynechá.
 */
export function zdrojeTokenu(env = process.env) {
  const promenne = Object.keys(env)
    .filter(k => k === 'FIO_API_TOKEN' || /^FIO_API_TOKEN_[A-Z0-9_]+$/.test(k))
    .sort((a, b) => (a === 'FIO_API_TOKEN' ? -1 : b === 'FIO_API_TOKEN' ? 1 : a.localeCompare(b)));
  const videne = new Set();
  const zdroje = [];
  for (const promenna of promenne) {
    for (const token of String(env[promenna] ?? '').split(/[\s,;]+/).filter(Boolean)) {
      if (videne.has(token)) continue;
      videne.add(token);
      zdroje.push({ promenna, token });
    }
  }
  return zdroje;
}

export function tokenyFio(env = process.env) {
  return zdrojeTokenu(env).map(z => z.token);
}

/** Otisk tokenu pro fio_stahovani; z něj se token zpátky nezíská. */
export function otiskTokenu(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}

/** Text chyby bez tokenu: adresa dotazu ho nese v cestě. */
export function bezTokenu(text, tokeny) {
  let s = String(text ?? '');
  for (const t of [].concat(tokeny)) if (t) s = s.split(t).join('…');
  return s;
}

/**
 * Den, od kterého stahovat: od posledního staženého dne s překryvem,
 * nejdál 89 dní zpátky. Nový token (nic staženo) začíná dneškem.
 */
export function odKdyStahovat(stazenoDo, dnes) {
  if (!stazenoDo) return dnes;
  const od = pridejDny(stazenoDo, -PREKRYV_DNU);
  const nejdrive = pridejDny(dnes, -NEJVIC_DNU_ZPET);
  return od < nejdrive ? nejdrive : od;
}

/** Datum pohybu: „2026-12-05+0100“, v příkladech dokumentace i milisekundy. */
export function datumPohybu(v) {
  if (typeof v === 'number') return prazskeDatum(new Date(v));
  return jenDatum(String(v ?? '').trim());
}

/** Hodnota sloupce z JSON Fio ({ value, name, id }, nebo null) jako text. */
const text = (tx, n) => {
  const v = tx?.[`column${n}`]?.value;
  return v == null ? '' : String(v).trim();
};

/**
 * Odpověď Fio (JSON) → { ucet, pohyby } ve tvaru pro ulozPohyby().
 *
 * Sloupce podle dokumentace Fio API: 22 ID pohybu, 0 datum, 1 objem,
 * 14 měna, 2 protiúčet, 3 kód banky, 10 název protiúčtu, 4 KS, 5 VS, 6 SS,
 * 7 uživatelská identifikace, 16 zpráva pro příjemce, 8 typ, 9 provedl,
 * 18 upřesnění, 25 komentář.
 */
export function prectiVypis(json) {
  const vypis = json?.accountStatement;
  if (!vypis?.info) throw new FioChyba('Fio vrátilo odpověď v neznámém tvaru (chybí accountStatement.info).');
  const info = vypis.info;

  const pohyby = (vypis.transactionList?.transaction ?? []).map(tx => {
    const ucet = text(tx, 2), kod = text(tx, 3);
    // Zpráva pro příjemce je u převodů, u plateb kartou je popis
    // v uživatelské identifikaci („Nákup: …“).
    const zprava = text(tx, 16) || text(tx, 7) || text(tx, 25);
    const komentar = text(tx, 25);
    const provedl = text(tx, 9);
    const objem = tx?.column1?.value;
    return {
      externalId: text(tx, 22) || null,
      datum: datumPohybu(tx?.column0?.value),
      castka: objem == null || objem === '' ? NaN : Number(objem),
      mena: text(tx, 14) || info.currency || 'CZK',
      protiucet: ucet && kod ? `${ucet}/${kod}` : ucet,
      nazevProtiuctu: text(tx, 10),
      vs: text(tx, 5),
      ks: text(tx, 4),
      ss: text(tx, 6),
      zprava,
      poznamka: [text(tx, 8), provedl && `provedl ${provedl}`, text(tx, 18), komentar !== zprava && komentar]
        .filter(Boolean).join(' | '),
    };
  // Pohyb bez ID by se při každém stažení uložil znovu; Fio ho uvádí jako povinný.
  }).filter(p => p.externalId);

  return {
    ucet: {
      cislo: String(info.accountId ?? '').trim(),
      kodBanky: String(info.bankId ?? '').trim(),
      mena: info.currency || 'CZK',
      iban: info.iban || '',
      bic: info.bic || '',
    },
    pohyby,
  };
}

export async function stahniPohyby(token, od, doDne, fetchImpl = fetch) {
  const url = `${adresaApi()}/periods/${encodeURIComponent(token)}/${od}/${doDne}/transactions.json`;
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(CEKANI_MS), headers: { accept: 'application/json' } });
  } catch (err) {
    const pricina = err?.name === 'TimeoutError' ? `neodpovědělo do ${CEKANI_MS / 1000} s` : (err?.cause?.message || err?.message || 'neznámá chyba');
    throw new FioChyba(`Fio API není dostupné: ${bezTokenu(pricina, token)}.`);
  }
  if (res.status === 409) {
    throw new FioChyba('Fio odmítlo dotaz, předchozí byl před méně než 30 sekundami.', { prechodna: true });
  }
  if (res.status === 500) {
    throw new FioChyba('Fio token neplatí: neexistuje, není potvrzený (SMS, push), vypršela mu platnost, nebo je potvrzený před méně než 5 minutami. '
      + 'Zkontrolujte ho v internetovém bankovnictví (Nastavení → API) a případně vložte nový do nastavení serveru (Coolify).');
  }
  if (res.status === 422) {
    throw new FioChyba('Fio odmítlo pohyby starší 90 dní. Ty je potřeba doplnit importem výpisu (CSV).', { status: 422 });
  }
  if (!res.ok) throw new FioChyba(`Fio API odpovědělo chybou ${res.status}.`);

  let json;
  try {
    json = await res.json();
  } catch {
    throw new FioChyba('Fio API vrátilo odpověď, která není JSON.');
  }
  return prectiVypis(json);
}

/** Číslo účtu na porovnání: bez mezer a úvodních nul, bez kódu banky. */
const cisloBezBanky = (v) => String(v ?? '').replace(/\s/g, '').split('/')[0].replace(/^0+(?=\d)/, '');
const kodBanky = (v) => String(v ?? '').replace(/\s/g, '').split('/')[1] ?? '';

/**
 * Účet v systému, na který pohyby patří: podle čísla (s kódem banky, pokud
 * ho účet v systému má), jinak podle IBAN; když není, založí se. Webhook
 * a stránka Banka zakládají „Hlavní účet“ s číslem 2800828200/2010, ten
 * se tak najde a druhý se netvoří.
 */
export async function ucetProVypis(sql, ucet) {
  const cislo = cisloBezBanky(ucet.cislo);
  if (!cislo) throw new FioChyba('Fio v odpovědi neuvedlo číslo účtu.');
  const ucty = await sql`SELECT id, account_number, iban FROM accounting_bank_accounts ORDER BY active DESC, id`;
  const shoda = ucty.find(u => {
    if (cisloBezBanky(u.account_number) !== cislo) return false;
    const kod = kodBanky(u.account_number);
    return !kod || !ucet.kodBanky || kod === ucet.kodBanky;
  }) ?? (ucet.iban && ucty.find(u => u.iban && u.iban.replace(/\s/g, '') === ucet.iban.replace(/\s/g, '')));
  if (shoda) return shoda.id;

  const [novy] = await sql`
    INSERT INTO accounting_bank_accounts (name, bank_name, account_number, iban, swift, currency)
    VALUES (${`Fio ${ucet.mena} ${cislo}`}, 'Fio banka, a.s.',
            ${ucet.kodBanky ? `${cislo}/${ucet.kodBanky}` : cislo}, ${ucet.iban}, ${ucet.bic}, ${ucet.mena})
    RETURNING id
  `;
  return novy.id;
}

async function stahniToken(sql, token, { now, fetchImpl, log }) {
  const otisk = otiskTokenu(token);
  const dnes = prazskeDatum(now);
  const [stav] = await sql`
    SELECT stazeno_do::text AS stazeno_do, posledni_pokus_at FROM fio_stahovani WHERE token_otisk = ${otisk}
  `;
  if (stav?.posledni_pokus_at && now - new Date(stav.posledni_pokus_at) < ODSTUP_MS) {
    return { otisk, preskoceno: true };
  }

  const od = odKdyStahovat(stav?.stazeno_do, dnes);
  if (stav?.stazeno_do && od > pridejDny(stav.stazeno_do, -PREKRYV_DNU)) {
    log?.warn?.({ od, stazenoDo: stav.stazeno_do }, 'Fio: pohyby starší 90 dní se nestáhnou, doplnit importem CSV');
  }
  await sql`
    INSERT INTO fio_stahovani (token_otisk, posledni_pokus_at) VALUES (${otisk}, ${now})
    ON CONFLICT (token_otisk) DO UPDATE SET posledni_pokus_at = EXCLUDED.posledni_pokus_at
  `;

  try {
    const { ucet, pohyby } = await stahniPohyby(token, od, dnes, fetchImpl);
    const bankAccountId = await ucetProVypis(sql, ucet);
    const souhrn = await ulozPohyby(sql, { bankAccountId, pohyby });

    // Nový token k účtu, který už se stahoval: převezme den, kde skončil
    // předchozí, a příští běh doplní, co mezi tím přibylo.
    let stazenoDo = dnes;
    if (!stav?.stazeno_do) {
      const [predchozi] = await sql`
        SELECT MAX(stazeno_do)::text AS d FROM fio_stahovani
        WHERE bank_account_id = ${bankAccountId} AND token_otisk <> ${otisk}
      `;
      if (predchozi?.d && predchozi.d < dnes) stazenoDo = predchozi.d;
    }

    await sql`
      UPDATE fio_stahovani
      SET bank_account_id = ${bankAccountId}, stazeno_do = ${stazenoDo},
          posledni_uspech_at = ${now}, chyba = NULL, chyba_od = NULL,
          novych_celkem = novych_celkem + ${souhrn.imported},
          sparovano_celkem = sparovano_celkem + ${souhrn.matched}
      WHERE token_otisk = ${otisk}
    `;
    if (souhrn.imported) log?.info?.({ ...souhrn, od, do: dnes }, 'Fio: nové pohyby na účtu');
    return { otisk, ...souhrn };
  } catch (err) {
    const zprava = bezTokenu(err instanceof FioChyba ? err.message : `Neočekávaná chyba: ${err?.message || err}`, token);
    if (err instanceof FioChyba && err.prechodna) {
      log?.info?.({ chyba: zprava }, 'Fio: stažení odloženo');
      return { otisk, chyba: zprava, prechodna: true };
    }
    await sql`
      UPDATE fio_stahovani SET chyba = ${zprava}, chyba_od = COALESCE(chyba_od, ${now})
      WHERE token_otisk = ${otisk}
    `;
    log?.warn?.({ chyba: zprava }, 'Fio: stažení pohybů selhalo');
    return { otisk, chyba: zprava };
  }
}

let bezi = false;

/** Od kdy doplňovat starší pohyby, když člověk nezadá jiný den: začátek roku 2026. */
export const HISTORIE_OD = '2026-01-01';

const pockej = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Doplní pohyby ze všech tokenů od dne `od` do dneška (tlačítko „Doplnit
 * starší pohyby“ na stránce Banka). Pravidelné stahování bere jen týden
 * zpátky a první stažení začalo dnem, kdy přibyl token, takže co přišlo
 * mezi posledním importem CSV a tím dnem, v One SEIL chybí.
 *
 * Pohyby starší 90 dní Fio vydá jen tehdy, když je v internetovém
 * bankovnictví u tokenu dočasně povolený přístup k historii (na 10 minut),
 * jinak odpoví 422 a výsledek to řekne (`odemknout`).
 *
 * Pohyby se uloží jako import (accounting_bank_imports, formát fio_api)
 * a nepárují se: staré platby by jinak potkaly doklady, které se mezitím
 * vyřídily jinak, a zaplacená zálohovka pošle objednávku do skladu. Spáruje
 * je až člověk v návrhu zpětné likvidace (src/zpetna-likvidace.js), dodatečné
 * párování (sparujNezlikvidovane) import nebudí. Co už v systému je (CSV
 * i Fio mají totéž ID pohybu), se přeskočí. Stav pravidelného stahování
 * (stazeno_do, chyba) se nemění, jen čas posledního dotazu: Fio dovolí jeden
 * dotaz tokenem za 30 s, a když se před chvílí stahovalo, počká se.
 *
 * Vrací { bezi: true }, nebo { vysledky: [{ otisk, ucet, imported, skipped }
 * | { otisk, chyba, odemknout? }] }.
 */
export async function doplnHistorii(sql = getDb(), {
  od = HISTORIE_OD, tokeny = tokenyFio(), now = () => new Date(), fetchImpl = fetch, log, userId = null, cekej = pockej,
} = {}) {
  if (bezi) return { bezi: true, vysledky: [] };
  bezi = true;
  try {
    const vysledky = [];
    for (const token of tokeny) {
      const otisk = otiskTokenu(token);
      try {
        const [stav] = await sql`SELECT posledni_pokus_at FROM fio_stahovani WHERE token_otisk = ${otisk}`;
        const zbyva = stav?.posledni_pokus_at ? ODSTUP_MS - (now() - new Date(stav.posledni_pokus_at)) : 0;
        if (zbyva > 0) await cekej(zbyva + 1000);
        const dnes = prazskeDatum(now());
        const zacatek = od < dnes ? od : dnes;
        await sql`
          INSERT INTO fio_stahovani (token_otisk, posledni_pokus_at) VALUES (${otisk}, ${now()})
          ON CONFLICT (token_otisk) DO UPDATE SET posledni_pokus_at = EXCLUDED.posledni_pokus_at
        `;
        const { ucet, pohyby } = await stahniPohyby(token, zacatek, dnes, fetchImpl);
        const bankAccountId = await ucetProVypis(sql, ucet);
        const [{ id: importId }] = await sql`
          INSERT INTO accounting_bank_imports (bank_account_id, filename, format, date_from, date_to, imported_by)
          VALUES (${bankAccountId}, ${`Fio API ${zacatek} až ${dnes}`}, 'fio_api', ${zacatek}, ${dnes}, ${userId})
          RETURNING id
        `;
        const souhrn = await ulozPohyby(sql, { bankAccountId, pohyby, parovat: false, importId });
        // Import bez nového pohybu se nezakládá, stejně jako u CSV.
        if (souhrn.imported) {
          await sql`UPDATE accounting_bank_imports SET rows_imported = ${souhrn.imported}, rows_skipped = ${souhrn.skipped}, rows_matched = 0 WHERE id = ${importId}`;
        } else {
          await sql`DELETE FROM accounting_bank_imports WHERE id = ${importId}`;
        }
        const [{ name }] = await sql`SELECT name FROM accounting_bank_accounts WHERE id = ${bankAccountId}`;
        log?.info?.({ od: zacatek, do: dnes, ucet: name, ...souhrn }, 'Fio: doplněné starší pohyby');
        vysledky.push({ otisk, ucet: name, bankAccountId, imported: souhrn.imported, skipped: souhrn.skipped });
      } catch (err) {
        const zprava = bezTokenu(err instanceof FioChyba ? err.message : `Neočekávaná chyba: ${err?.message || err}`, token);
        log?.warn?.({ chyba: zprava }, 'Fio: doplnění starších pohybů selhalo');
        vysledky.push({ otisk, chyba: zprava, ...(err?.status === 422 ? { odemknout: true } : {}) });
      }
    }
    return { vysledky };
  } finally {
    bezi = false;
  }
}

/**
 * Stáhne nové pohyby ze všech tokenů. Vrací { vysledky: [{ otisk, imported,
 * skipped, matched } | { otisk, chyba } | { otisk, preskoceno }] }, nebo
 * { bezi: true }, když stahování už běží. Vedle `vysledky` i to, co proběhlo po
 * stažení: dodatecne (starší pohyby spárované s fakturou), odmeny (platby
 * spárované s odměnou pletařky), interni (interní doklady) a faktury.
 */
export async function stahniZFio(sql = getDb(), { tokeny = tokenyFio(), now = new Date(), fetchImpl = fetch, log, poZaplaceni = {} } = {}) {
  if (bezi) return { bezi: true, vysledky: [] };
  bezi = true;
  try {
    const vysledky = [];
    for (const token of tokeny) vysledky.push(await stahniToken(sql, token, { now, fetchImpl, log }));
    // Faktura mohla přijít až po platbě: nespárované pohyby zkusit znovu.
    let dodatecne = 0;
    try {
      dodatecne = await sparujNezlikvidovane(sql, { now });
      if (dodatecne) log?.info?.({ sparovano: dodatecne }, 'Fio: dodatečně spárované pohyby');
    } catch (err) {
      log?.error?.({ chyba: bezTokenu(err?.message, tokeny) }, 'Fio: dodatečné párování selhalo');
    }
    // Výplaty dobírek od Zásilkovny: interní doklad, když přesně sedí na
    // nejstarší doručené dobírky (src/interni-doklady.js).
    let interni = { zalozeno: [], ceka: null };
    try {
      const { zpracujVyplatyZasilkovny } = await import('./interni-doklady.js');
      interni = await zpracujVyplatyZasilkovny(sql, { log });
    } catch (err) {
      log?.error?.({ err }, 'Fio: interní doklady k výplatám Zásilkovny selhaly');
    }
    // Výplaty Stripe: rozpis z API Stripe (src/stripe-vyplaty.js), bez klíčů nic.
    // Do `interni.zalozeno` přidá svá čísla, hlášení v Bance je společné.
    try {
      const { zpracujVyplatyStripe } = await import('./stripe-vyplaty.js');
      const stripe = await zpracujVyplatyStripe(sql, { log });
      interni = { ...interni, zalozeno: [...interni.zalozeno, ...stripe.zalozeno], stripe };
    } catch (err) {
      log?.error?.({ err }, 'Fio: interní doklady k výplatám Stripe selhaly');
    }
    // Odměny pletařkám: Doklad o odměně je účtenka, src/banka.js ji nehledá.
    let odmeny = 0;
    try {
      const { sparujOdmeny } = await import('./pletarky-odmeny.js');
      odmeny = await sparujOdmeny(sql, { now, log });
    } catch (err) {
      log?.error?.({ chyba: err?.code || err?.name }, 'Fio: párování odměn pletařkám selhalo');
    }
    // Zaplacené zálohovky objednávek z nabídek: konečná faktura. Pro všechny
    // objednávky, ať se zálohovka zaplatila jakkoli (i skriptem CSV výpisů).
    // Chyba nezastaví stahování, jde jen do logu a historie nabídky.
    const { poZaplaceniBezChyby } = await import('./nabidky-po-zaplaceni.js');
    const faktury = await poZaplaceniBezChyby(sql, log, { now, ...poZaplaceni });
    return { vysledky, dodatecne, faktury, interni, odmeny };
  } finally {
    bezi = false;
  }
}

/**
 * Stav pro stránku Banka: zapnuto a u každého tokenu proměnná, účet (po
 * prvním úspěšném stažení), poslední stažení nebo chyba.
 */
export async function stavFio(sql, env = process.env) {
  const zdroje = zdrojeTokenu(env).map(z => ({ promenna: z.promenna, token_otisk: otiskTokenu(z.token) }));
  if (!zdroje.length) return { zapnuto: false, tokeny: [] };
  const radky = await sql`
    SELECT f.token_otisk, f.bank_account_id, f.posledni_uspech_at, f.chyba, f.chyba_od,
           f.novych_celkem, f.sparovano_celkem, a.name AS ucet
    FROM fio_stahovani f
    LEFT JOIN accounting_bank_accounts a ON a.id = f.bank_account_id
    WHERE f.token_otisk = ANY(${zdroje.map(z => z.token_otisk)})
  `;
  return {
    zapnuto: true,
    tokeny: zdroje.map(z => ({ ...radky.find(r => r.token_otisk === z.token_otisk), ...z })),
  };
}

export function startFioScheduler(log) {
  if (!tokenyFio().length) {
    log?.info?.('Fio: FIO_API_TOKEN ani FIO_API_TOKEN_* nejsou nastavené, pohyby z banky se nestahují');
    return;
  }
  const tik = () => stahniZFio(getDb(), { log })
    .catch(err => log?.error?.({ chyba: bezTokenu(err?.message, tokenyFio()) }, 'Fio: chyba plánovače'));
  setTimeout(tik, 45_000);
  setInterval(tik, INTERVAL_MS);
}
