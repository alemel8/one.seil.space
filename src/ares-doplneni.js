/**
 * Hromadné doplnění prázdných údajů firem z ARES (Firmy → Doplnit z ARES).
 *
 * Projde firmy s IČO, kterým něco chybí, a doplní jen prázdná pole: název,
 * DIČ, adresu, stát, právní formu, datum vzniku, spisovou značku a stav.
 * Vyplněné se nemění, ani když se od ARES liší – na to je u jednotlivé
 * firmy „Aktualizovat z ARES“ s kontrolou. Datum ověření (`ares_synced_at`)
 * se nezapisuje: vyplněné údaje se s ARES neporovnávaly.
 *
 * Adresa (ulice, město, PSČ) se doplňuje jako celek. Když firma už má
 * město, PSČ nebo ulici a nesedí se sídlem v ARES (CRM má pobočku nebo
 * doručovací adresu), nedoplní se z adresy nic – smíchaná adresa by
 * skončila na faktuře. Taková firma je ve výsledku pod „adresa nesedí“.
 *
 * Běh je jeden na proces. Stav se průběžně ukládá do tabulky
 * `ares_doplneni` (migrace 060), takže výsledek přežije restart serveru
 * (každé nasazení). Restart běh přeruší; po něm se ohlásí jako přerušený
 * a nové spuštění pokračuje tím, co zůstalo prázdné. Do ARES chodí
 * dotazy po jednom s pauzou, ať se nenarazí na limit.
 */

import { nactiFirmu, normalizujIco } from './ares.js';

/** Pole, která doplnění plní (sloupce crm_companies). */
export const POLE_DOPLNENI = ['name', 'dic', 'address', 'city', 'zip', 'country', 'legal_form',
  'founded_date', 'registration_info', 'company_status'];
const ADRESA = ['address', 'city', 'zip'];

export const POPISKY_POLI = {
  name: 'název', dic: 'DIČ', address: 'ulice', city: 'město', zip: 'PSČ', country: 'stát',
  legal_form: 'právní forma', founded_date: 'datum vzniku', registration_info: 'spisová značka',
  company_status: 'stav',
};

const MAX_SEZNAM = 200;          // firem v každém seznamu problémů
const MAX_VYPADKU_ZA_SEBOU = 5;  // pak se běh přeruší, ARES nejspíš neodpovídá
const ULOZIT_PO = 25;            // firmách se průběh uloží do databáze
const PRERUSENO_RESTARTEM = 'Doplňování přerušil restart serveru (třeba nové nasazení). Spusťte ho znovu, pokračuje tím, co zůstalo prázdné.';

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());
const prazdne = (v) => (v instanceof Date ? false : text(v) === '');
const normalizuj = (s) => text(s).toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/\s+/g, ' ');

/** Město bez čísla obvodu: „Praha 7“ i „Praha“ jsou Praha, „Brno-střed“ patří k Brnu. */
function stejneMesto(a, b) {
  const zaklad = (s) => normalizuj(s).replace(/\s+\d+$/, '');
  const x = zaklad(a), y = zaklad(b);
  return x === y || x.startsWith(`${y}-`) || y.startsWith(`${x}-`);
}

/** Název ulice bez čísla: „Jankovcova 1522/53“ → „jankovcova“. */
const ulice = (s) => normalizuj(s).replace(/\s*(c\. ?ev\. ?)?\d.*$/, '').replace(/[,.]$/, '').trim();

/** Sedí to, co firma z adresy už má, se sídlem v ARES? */
function adresaSedi(firma, z) {
  if (!prazdne(firma.zip) && text(firma.zip).replace(/\D/g, '') !== text(z.zip).replace(/\D/g, '')) return false;
  if (!prazdne(firma.city) && !stejneMesto(firma.city, z.city)) return false;
  if (!prazdne(firma.address) && ulice(firma.address) !== ulice(z.address)) return false;
  return true;
}

/**
 * Co doplnit firmě z údajů ARES: `{ zmeny, adresaNesedi }`. `zmeny` jsou jen
 * pole, která má firma prázdná a ARES vyplněná.
 */
export function doplnitPrazdne(firma, udaje) {
  const zmeny = {};
  const chybiAdresa = ADRESA.some(k => prazdne(firma[k]) && !prazdne(udaje[k]));
  const adresaNesedi = chybiAdresa && !adresaSedi(firma, udaje);
  for (const k of POLE_DOPLNENI) {
    if (!prazdne(firma[k]) || prazdne(udaje[k])) continue;
    if (adresaNesedi && ADRESA.includes(k)) continue;
    zmeny[k] = text(udaje[k]);
  }
  return { zmeny, adresaNesedi };
}

let stav = null;     // běžící nebo poslední doplnění
let nacteno = false; // poslední výsledek z databáze už je ve `stav`

const kopie = (s) => (s ? JSON.parse(JSON.stringify(s)) : null);

/**
 * Stav běžícího nebo posledního doplnění, kopie pro šablonu a JSON. Po
 * restartu ho jednou načte z databáze. Běh, který tam pořád „běží“, tenhle
 * proces nespustil, takže ho přerušil restart: ohlásí se jako přerušený.
 */
export async function stavDoplneni(sql) {
  if (stav || nacteno) return kopie(stav);
  const [radek] = await sql`SELECT id, stav FROM ares_doplneni ORDER BY id DESC LIMIT 1`;
  nacteno = true;
  if (radek?.stav.bezi) {
    radek.stav.bezi = false;
    radek.stav.preruseno = PRERUSENO_RESTARTEM;
    await sql`UPDATE ares_doplneni SET stav = ${sql.json(radek.stav)} WHERE id = ${radek.id}`;
  }
  if (!stav && radek) stav = radek.stav; // mezitím mohl začít nový běh
  return kopie(stav);
}

/** Jen pro testy: jako po restartu procesu. */
export function zapomenStav() {
  stav = null;
  nacteno = false;
}

/** Uloží průběh; chyba zápisu běh nezastaví, jen se zaloguje. */
async function ulozit(sql, id, beh, log) {
  if (!id) return;
  try {
    await sql`UPDATE ares_doplneni SET stav = ${sql.json(beh)}, konec = ${beh.konec} WHERE id = ${id}`;
  } catch (err) {
    log?.warn({ err }, 'uložení průběhu doplnění z ARES');
  }
}

/** Podmínka: firma má IČO a chybí jí aspoň jedno pole doplnění. */
const chybiNeco = (sql) => sql`
  ico <> '' AND (name = '' OR dic = '' OR address = '' OR city = '' OR zip = '' OR country = ''
                 OR legal_form = '' OR founded_date IS NULL OR registration_info = '' OR company_status = '')`;

/** Kolik firem by doplnění prošlo (tlačítko v seznamu firem). */
export async function pocetKandidatu(sql) {
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM crm_companies WHERE ${chybiNeco(sql)}`;
  return n;
}

function kandidati(sql) {
  return sql`
    SELECT id, name, ico, ${sql(POLE_DOPLNENI.filter(k => k !== 'name'))}
      FROM crm_companies WHERE ${chybiNeco(sql)}
     ORDER BY name, id`;
}

/**
 * Zápis jen do polí, která jsou pořád prázdná: když firmu mezitím někdo
 * vyplnil ručně, jeho hodnota zůstane.
 */
async function zapsat(sql, id, zmeny, userId) {
  const prirazeni = Object.entries(zmeny).map(([k, v]) => (k === 'founded_date'
    ? sql`founded_date = COALESCE(founded_date, ${v}::date)`
    : sql`${sql(k)} = CASE WHEN ${sql(k)} = '' THEN ${v} ELSE ${sql(k)} END`));
  await sql`
    UPDATE crm_companies
       SET ${prirazeni.reduce((a, b) => sql`${a}, ${b}`)},
           modified_by = ${userId}, modified_at = NOW()
     WHERE id = ${id}`;
}

function poznamenej(seznam, firma, duvod) {
  if (seznam.length < MAX_SEZNAM) seznam.push({ id: firma.id, name: firma.name, ico: firma.ico, ...(duvod ? { duvod } : {}) });
}

/**
 * Spustí doplnění na pozadí. Vrací `{ spusteno, hotovo }`: spusteno false,
 * když už jedno běží; hotovo je promise konce běhu (pro testy).
 */
export async function spustitDoplneni(sql, { userId = null, nacti = nactiFirmu, pauzaMs = 200, log = null } = {}) {
  if (stav?.bezi) return { spusteno: false, hotovo: Promise.resolve() };
  // Stav hned, před prvním await: dva rychlé kliky nespustí dva běhy.
  const beh = {
    bezi: true, zacatek: new Date().toISOString(), konec: null, preruseno: null,
    celkem: 0, zpracovano: 0, doplneno: 0, bezeZmeny: 0,
    pole: Object.fromEntries(POLE_DOPLNENI.map(k => [k, 0])),
    neplatne: [], nezname: [], nesedi: [], chyby: [],
  };
  stav = beh;
  nacteno = true;
  let id = null;

  // Příprava proběhne před návratem, aby stránka po přesměrování znala počet.
  const priprava = (async () => {
    const firmy = await kandidati(sql);
    beh.celkem = firmy.length;
    [{ id }] = await sql`
      INSERT INTO ares_doplneni (zacatek, spustil, stav)
      VALUES (${beh.zacatek}, ${userId}, ${sql.json(beh)}) RETURNING id`;
    return firmy;
  })();

  const hotovo = priprava.then(async (firmy) => {
    let vypadkuZaSebou = 0;
    for (const firma of firmy) {
      const ico = normalizujIco(firma.ico);
      if (!ico) {
        poznamenej(beh.neplatne, firma);
      } else {
        // Chyby ARES se zapíší k firmě a běh pokračuje; chyba zápisu do
        // databáze běh ukončí (spadne do .catch níž), ta by se opakovala.
        let udaje = null;
        try {
          ({ udaje } = await nacti(ico));
          vypadkuZaSebou = 0;
        } catch (err) {
          if (err?.kod === 'nenalezeno') {
            vypadkuZaSebou = 0;
            poznamenej(beh.nezname, firma);
          } else {
            vypadkuZaSebou += 1;
            poznamenej(beh.chyby, firma, err?.message || 'chyba');
            log?.warn({ err, ico }, 'ARES při hromadném doplnění');
            if (vypadkuZaSebou >= MAX_VYPADKU_ZA_SEBOU) {
              beh.preruseno = `ARES ${MAX_VYPADKU_ZA_SEBOU}× za sebou neodpověděl, doplňování se zastavilo. Zkuste ho spustit později, pokračuje tím, co zůstalo prázdné.`;
              break;
            }
          }
        }
        if (udaje) {
          const { zmeny, adresaNesedi } = doplnitPrazdne(firma, udaje);
          if (adresaNesedi) poznamenej(beh.nesedi, firma, `CRM: ${[firma.address, firma.zip, firma.city].map(text).filter(Boolean).join(', ')} · ARES: ${[udaje.address, udaje.zip, udaje.city].filter(Boolean).join(', ')}`);
          if (Object.keys(zmeny).length) {
            await zapsat(sql, firma.id, zmeny, userId);
            beh.doplneno += 1;
            for (const k of Object.keys(zmeny)) beh.pole[k] += 1;
          } else {
            beh.bezeZmeny += 1;
          }
        }
        if (pauzaMs) await new Promise(res => setTimeout(res, pauzaMs));
      }
      beh.zpracovano += 1;
      if (beh.zpracovano % ULOZIT_PO === 0) await ulozit(sql, id, beh, log);
    }
  }).catch((err) => {
    beh.preruseno = `Doplňování spadlo: ${err?.message || err}`;
    log?.error({ err }, 'hromadné doplnění z ARES');
  }).finally(async () => {
    beh.bezi = false;
    beh.konec = new Date().toISOString();
    await ulozit(sql, id, beh, log);
    log?.info({ celkem: beh.celkem, doplneno: beh.doplneno, nezname: beh.nezname.length, preruseno: beh.preruseno }, 'hromadné doplnění z ARES skončilo');
  });

  await priprava.catch(() => {}); // chybu ohlásí stav běhu (catch výš)
  return { spusteno: true, hotovo };
}
