// Odměny pletařkám: kam je poslat, schválení, doklad a zápis platby – jádro
// bez Fastify.
//
// Údaje k výplatě vyplní pletařka v účtu e-shopu, nebo je za ni zapíše obsluha
// na kartě pletařky. Obojí jde přes ulozUdaje(), nikde jinde se nekontrolují ani
// neukládají. Souhlas s vyúčtováním dá i zruší jen ona sama (ulozVyuctovani).
// Jaký doklad dostane a co k němu chybí, řekne src/pletarky-vyplata.js.
//
// ## Jedna odměna na zakázku
//
// Zakázka s nárokem (narokNaOdmenu()) čeká v keSchvaleni(), dokud u ní není
// řádek pletarky_odmeny. Vznikne jedním ze čtyř zápisů:
//
//   • schvalitOdmenu(): doklad vystaví SEIL, Doklad o odměně jako účtenku,
//     vyúčtování jako přijatou fakturu;
//   • priraditFakturu(): fakturu poslala pletařka sama;
//   • uzVyplaceno(): zaplacená už je, jen se zapíše, kterým dokladem;
//   • bezOdmeny(): za zakázku nic nedostane.
//
// zrusitOdmenu() řádek nechá jako storno a zakázka se vrátí mezi čekající.
// Vystavený doklad se nemění, opraví se jen zrušením a novým schválením. Co
// s ním smí účetnictví, je v src/doklad-odmeny.js. Zaplaceno se čte z dokladu
// a pohybu v bance (vyplacenoSql()): s Dokladem o odměně ho po stažení z banky
// spáruje sparujOdmeny(), vyúčtování a vlastní fakturu src/banka.js jako každou
// přijatou. zapsatPlatbu() je pro platbu, kterou s dokladem spárovat nejde.
//
// ## Doklad vzniká celý, nebo vůbec
//
// Číslo, účtenka nebo faktura, odměna a událost jsou jedna transakce, spadlá
// číslo nespotřebuje. PDF a e-mail doplní až po ní dokoncitDoklad(). Jde ho
// zopakovat: zabere si odměnu na deset minut, hotové PDF podruhé netvoří
// a e-mail má klíč opakování z čísla dokladu.
//
// ## Výzvy a připomínky
//
// Co je s odměnou na řadě, řekne krokOdmeny(). Plánovač (tikOdmen()) podle něj
// napíše pletařce, že chybí, kam peníze poslat, a připomene obsluze schválení
// a platbu. Obojí jednou a jen u e-shopu s odkazem do Peněženky. Upozornění
// o odměnách chodí jen lidem s právem na ně a bez částky.
//
// ## Zámky
//
// Poptávka (zamkniPoptavku) → profil FOR SHARE → oslovení FOR UPDATE → údaje
// k výplatě FOR UPDATE → odměna → doklad. Údaje samy: profil → údaje. Sdílený
// zámek profilu stačí: smazání profilu i změna IČO na zápis počkají a naopak.
// Zápis přitom nečeká na rozeslání poptávky, které profil drží, dokud odesílá
// e-maily. Odměna přežije profil i poptávku, zamkne se pak jen to, co zbylo.
// Banka zamyká pohyb → doklad: doklad se proto zamkne dřív, než se ověří, že
// zaplacený není. Odměnu pak už jen čte, a až když doklad drží. Zamknout ji po
// dokladu by se zaklínilo se zápisy výš, které jdou opačně.
//
// První řádek údajů nemá co zamknout. Když ho mezitím založí někdo jiný, vložení
// na něj počká a rozhodne se znovu nad ním (zmenUdaje).
//
// ARES, pošta a PDF jen mimo transakci. Do logu jen id a kódy, do historie
// poptávky navíc číslo dokladu, nikdy jméno, adresa, datum narození, účet, částka
// ani důvod.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { generateId, getDb } from './db.js';
import { sendEmailPletarce } from './email.js';
import { sendPushOpravnenym } from './push.js';
import { MEDIA_DIR, attachmentMissing, deleteAttachment, saveAttachment } from './attachments.js';
import { ceskeDatum, prazskeDatum, prazskyCas, pridejDny } from './prazsky-cas.js';
import { nactiPlatceDph, nactiZivnost } from './ares.js';
import { DODATECNE_DNU, klicVs, vyberDokladKPlatbe } from './banka.js';
import { escapujLike } from './hledani.js';
import { konecUctu, ctiUcet, naIban, uprav } from './cislo-uctu.js';
import { KATEGORIE_ODMEN } from './doklad-odmeny.js';
import { nastaveniPoptavek, zapisUdalost } from './poptavky.js';
import { textPole } from './pletarky.js';
import { ciselneId } from './pletarky-podminky.js';
import { denZeVstupu, platnaDohoda } from './pletarky-dohoda.js';
import { chybiUdaje, druhDokladu, kVyplate, vyplacenoSql } from './pletarky-vyplata.js';
import { ODSTUP_MS, jeCasRozesilat, textChyby, zamkniPoptavku, znackaProPletarky } from './pletarky-rozeslani.js';
import { VETY_ZIVNOSTI } from './pletarky-zivnost.js';
import { jednoradkove } from './pletarky-zadani.js';
import { cenaPrace, jmenoPletarky } from './pletarky-zakazky.js';
import { SABLONY_ZPRAV, emailDokladu, emailZmenyUctu, emailZrusenehoDokladu } from './pletarky-emaily.js';
import {
  MAX_POKUSU, NEJISTE, UDALOST_ODMENY, ZABOR_PLATI, jeNejiste, kdyPrevzal, klicPripominkyOdmeny, krokOdmeny, nactiZakazky, narokNaOdmenu,
  otiskAdresy, poslanePripominky, schvalitOd, splatnostOdmeny, zapisPripominku, zapomenPripominkyOdmeny, zpracujZakazku, zpravaUdaje,
} from './pletarky-postup.js';

// ── Údaje k výplatě ────────────────────────────────────────────

/** Nejdelší hodnoty, stejné jako ve formuláři na webu. */
const LIMITY_UDAJU = Object.freeze({ jmeno: 100, ulice: 200, mesto: 100 });
const ADRESA = Object.freeze(['ulice', 'mesto', 'psc']);
const SLOUPCE_UDAJU = Object.freeze(['jmeno', ...ADRESA, 'narozeni', 'ucet', 'iban']);
/** Starší datum narození je překlep, třeba rok napsaný dvěma číslicemi. */
const NAROZENI_OD = '1900-01-01';

const NEVYPLNENO = Object.freeze({
  jmeno: '', ulice: '', mesto: '', psc: '', narozeni: null, ucet: '', iban: '',
  vyuctovani_at: null, vyuctovani_zneni: '', vyuctovani_zruseno_at: null, ucet_zmenen_at: null, rada: null, zmeneno: null,
});

/**
 * Údaje k výplatě jedné pletařky, vždycky objekt: sloupce tabulky (narozeni
 * YYYY-MM-DD, okamžiky Date) a `zmeneno` = poslední změna jako text. Podle něj
 * jde poznat, že se údaje od zobrazení stránky změnily; Date by z něj ztratil
 * mikrosekundy. Dokud nic uloženého není, jsou hodnoty prázdné a `zmeneno` null.
 * `zamek` = zamknout řádek do konce transakce.
 */
export async function udajeKVyplate(sql, pletarkaId, { zamek = false } = {}) {
  const [radek] = await sql`
    SELECT jmeno, ulice, mesto, psc, narozeni::text AS narozeni, ucet, iban, vyuctovani_at, vyuctovani_zneni,
           vyuctovani_zruseno_at, ucet_zmenen_at, rada,
           to_char(zmeneno_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS zmeneno
      FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${String(pletarkaId)} ${zamek ? sql`FOR UPDATE` : sql``}
  `;
  return radek ? { ...radek } : { ...NEVYPLNENO };
}

/**
 * Změna údajů pod zámkem (hlavička). `rozhodni(p, ted)` dostane profil a dnešní
 * údaje a vrátí odpověď; když nese `sloupce`, zapíšou se. Podruhé se ptá, jen
 * když první řádek mezitím založil souběžný zápis.
 */
async function zmenUdaje(sql, pletarkaId, rozhodni) {
  return sql.begin(async (tx) => {
    const [p] = await tx`
      SELECT id, ico, platce_dph FROM pletarky WHERE id = ${String(pletarkaId)} AND profil_smazan_at IS NULL FOR SHARE
    `;
    if (!p) return { chyba: 'pletarka-nenalezena' };
    const zkus = async () => {
      const ted = await udajeKVyplate(tx, p.id, { zamek: true });
      const { sloupce, ...odpoved } = rozhodni(p, ted);
      if (!sloupce) return odpoved;
      const zapsano = ted.zmeneno === null
        ? await tx`INSERT INTO pletarky_vyplatni_udaje ${tx({ pletarka_id: p.id, ...sloupce })} ON CONFLICT (pletarka_id) DO NOTHING RETURNING 1`
        : await tx`UPDATE pletarky_vyplatni_udaje SET ${tx(sloupce)}, zmeneno_at = clock_timestamp() WHERE pletarka_id = ${p.id} RETURNING 1`;
      return zapsano.length ? odpoved : null;
    };
    return (await zkus()) ?? zkus();
  });
}

/** Údaje po zápisu a co ve vstupu nesedí: { udaje, chyby }. Pole, které ve vstupu není, zůstává uložené. */
function prectiUdaje(vstup, ted, { ico, dnes }) {
  const nove = {};
  const chyby = {};
  for (const [pole, limit] of Object.entries(LIMITY_UDAJU)) {
    if (vstup[pole] === undefined) continue;
    const t = textPole(vstup[pole]);
    if (t === null) chyby[pole] = 'neplatne';
    else if (t.length > limit) chyby[pole] = 'dlouhe';
    else nove[pole] = t;
  }
  if (vstup.psc !== undefined) {
    const psc = textPole(vstup.psc)?.replace(/\s/g, '') ?? null;
    if (psc === '' || /^\d{5}$/.test(psc)) nove.psc = psc;
    else chyby.psc = 'neplatne';
  }
  // Na dokladu pletařky s IČO datum narození není, proto se nedrží.
  if (ico) nove.narozeni = null;
  else if (vstup.narozeni !== undefined) {
    const t = textPole(vstup.narozeni);
    const den = denZeVstupu(t);
    if (t === '') nove.narozeni = null;
    else if (den && den >= NAROZENI_OD && den < dnes) nove.narozeni = den;
    else chyby.narozeni = 'neplatne';
  }
  if (vstup.ucet !== undefined) {
    const t = textPole(vstup.ucet);
    const ucet = ctiUcet(t);
    if (t === '') Object.assign(nove, { ucet: '', iban: '' });
    else if (ucet) Object.assign(nove, { ucet: uprav(ucet), iban: naIban(ucet) });
    else chyby.ucet = 'neplatne';
  }
  return { udaje: { ...ted, ...nove }, chyby };
}

/**
 * Uloží údaje k výplatě, z účtu e-shopu i z karty pletařky. Vstup { jmeno,
 * ulice, mesto, psc, narozeni (YYYY-MM-DD), ucet }: pole, které chybí, zůstane
 * uložené, prázdné se vymaže. Po uložení musí být vyplněné všechno, co chce její
 * druh dokladu (chybiUdaje()), jinak se neuloží nic. Účet se uloží v jednom
 * tvaru i s IBANem, s IČO se datum narození uloží prázdné.
 *
 * Nic neposílá. `ucetZmenen: true` říká volajícímu, že se vyplněné číslo účtu
 * změnilo na jiné a pletařka se o tom má dozvědět, i když ho zapsala obsluha.
 * První vyplnění ani týž účet poslaný znovu změna není.
 *
 * Volby: uzivatelId (kdo z obsluhy, null = pletařka v účtu), now, log a
 * `zmeneno` = hodnota z udajeKVyplate(), kterou ukázala stránka s formulářem.
 * S ní uloží jen ten, kdo přijde první; bez ní (účet na webu) se zapíše vždycky.
 *
 * Vrací { ok: true, bezeZmeny, ucetZmenen }, nebo
 *   { chyba: 'pletarka-nenalezena' } – profil není, nebo je smazaný;
 *   { chyba: 'konflikt', duvod: 'zmeneno' } – údaje mezitím změnil někdo jiný;
 *   { chyba: 'neplatna-data', chyby } – pole: 'povinne' | 'neplatne' | 'dlouhe';
 *   { chyba: 'ucet-neplatny', chyby } – číslo účtu nesedí, v `chyby` i ostatní pole.
 */
export async function ulozUdaje(sql, pletarkaId, vstup, { uzivatelId = null, zmeneno, now = new Date(), log = null } = {}) {
  const vysledek = await zmenUdaje(sql, pletarkaId, (p, ted) => {
    const { udaje, chyby } = prectiUdaje(vstup ?? {}, ted, { ico: p.ico, dnes: prazskeDatum(now) });
    const druh = druhDokladu({ ico: p.ico, platceDph: p.platce_dph, vyuctovaniAt: ted.vyuctovani_at });
    for (const chybi of chybiUdaje(druh, udaje)) {
      for (const pole of chybi === 'adresa' ? ADRESA : [chybi]) if (!udaje[pole]) chyby[pole] ??= 'povinne';
    }
    const zmena = SLOUPCE_UDAJU.some((s) => udaje[s] !== ted[s]);
    if (zmeneno !== undefined && (zmeneno || null) !== ted.zmeneno && (zmena || Object.keys(chyby).length)) {
      return { chyba: 'konflikt', duvod: 'zmeneno' };
    }
    if (chyby.ucet === 'neplatne') return { chyba: 'ucet-neplatny', chyby };
    if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
    if (!zmena) return { ok: true, bezeZmeny: true, ucetZmenen: false };
    const ucetZmenen = ted.ucet !== '' && udaje.ucet !== ted.ucet;
    const sloupce = Object.fromEntries(SLOUPCE_UDAJU.map((s) => [s, udaje[s]]));
    return { ok: true, bezeZmeny: false, ucetZmenen, sloupce: ucetZmenen ? { ...sloupce, ucet_zmenen_at: now } : sloupce };
  });
  if (vysledek.ok && !vysledek.bezeZmeny) {
    log?.info?.({ pletarka: pletarkaId, userId: uzivatelId, ucetZmenen: vysledek.ucetZmenen }, 'Údaje k výplatě uložené');
  }
  return vysledek;
}

/**
 * Souhlas, aby SEIL vystavoval vyúčtování za pletařku, nebo jeho zrušení. Jen
 * s IČO a neplátce DPH a jen z jejího účtu, obsluha ho za ni nezapisuje. Platí
 * pro další doklady, vystavené se nemění.
 *
 * Vstup { souhlas: true | false, zneni (datum znění YYYY-MM-DD, jen
 * k souhlasu; které právě platí, hlídá web) }. Zrušení nechá uložené znění
 * a zapíše, kdy k němu došlo: od toho dne jí běží lhůta na vlastní fakturu
 * (fakturaDo()). Souhlas se stejným zněním a zrušení neplatného souhlasu nemění
 * nic, ani čas.
 *
 * Vrací { ok: true, bezeZmeny }, nebo { chyba: 'pletarka-nenalezena' }
 * | { chyba: 'neplatna-data', chyby } (souhlas a zneni 'neplatne', ico
 * 'neplatne' = nemá IČO, nebo je plátce DPH).
 */
export async function ulozVyuctovani(sql, pletarkaId, { souhlas, zneni } = {}, { now = new Date(), log = null } = {}) {
  const den = denZeVstupu(zneni);
  const vysledek = await zmenUdaje(sql, pletarkaId, (p, ted) => {
    const chyby = {};
    if (typeof souhlas !== 'boolean') chyby.souhlas = 'neplatne';
    if (souhlas === true && !den) chyby.zneni = 'neplatne';
    if (!p.ico || p.platce_dph) chyby.ico = 'neplatne';
    if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
    const plati = ted.vyuctovani_at !== null;
    if (souhlas ? plati && ted.vyuctovani_zneni === den : !plati) return { ok: true, bezeZmeny: true };
    return {
      ok: true, bezeZmeny: false,
      sloupce: souhlas ? { vyuctovani_at: now, vyuctovani_zneni: den } : { vyuctovani_at: null, vyuctovani_zruseno_at: now },
    };
  });
  if (vysledek.ok && !vysledek.bezeZmeny) log?.info?.({ pletarka: pletarkaId, souhlas }, 'Souhlas s vyúčtováním změněný');
  return vysledek;
}

// ── Pod zámkem ─────────────────────────────────────────────────

/** Doklady, které vystavuje systém. Jen k nim patří PDF, e-mail a „Nesedí to“. */
export const NASE_DOKLADY = Object.freeze(['doklad', 'vyuctovani']);

/**
 * Zamkne zakázku (hlavička) a nad tím, co pod zámkem přečte, spustí
 * `prace(tx, z, udaje)`: řádek nactiZakazky() a údaje k výplatě. Zakázka e-shopu
 * bez výrobních kroků je 'nenalezeno'.
 */
async function podZamkemZakazky(sql, osloveniId, prace) {
  const oid = ciselneId(osloveniId);
  const [o] = oid ? await sql`SELECT poptavka_id, pletarka_id FROM poptavky_pletarky WHERE id = ${oid}` : [];
  if (!o) return { chyba: 'nenalezeno' };
  return sql.begin(async (tx) => {
    if (!await zamkniPoptavku(tx, o.poptavka_id)) return { chyba: 'nenalezeno' };
    await tx`SELECT 1 FROM pletarky WHERE id = ${o.pletarka_id} FOR SHARE`;
    await tx`SELECT 1 FROM poptavky_pletarky WHERE id = ${oid} FOR UPDATE`;
    const udaje = await udajeKVyplate(tx, o.pletarka_id, { zamek: true });
    const [z] = await nactiZakazky(tx, { osloveniIds: [oid] });
    return z ? prace(tx, z, udaje) : { chyba: 'nenalezeno' };
  });
}

/**
 * Zamkne odměnu, před ní to, co z její zakázky zbylo, a po ní její doklad, a nad
 * řádkem přečteným až potom spustí `prace(tx, odm)`. K sloupcům odměny přidává
 *   zaplaceno  – den platby (vyplacenoSql()), nebo null;
 *   vBance     – doklad má pohyb v bance;
 *   bezi       – doklad se právě dokončuje (zábor z dokoncitDoklad());
 *   maPoptavku – poptávka ještě existuje, je kam zapsat událost;
 *   bezRegistrace – zakázka pletařky už není, nebo z jejího profilu zbyl jen
 *                záznam: nový doklad k ní vystavit nejde.
 */
async function podZamkemOdmeny(sql, id, prace) {
  const oid = ciselneId(id);
  const [o] = oid ? await sql`SELECT poptavka_id, pletarka_id, osloveni_id FROM pletarky_odmeny WHERE id = ${oid}` : [];
  if (!o) return { chyba: 'nenalezeno' };
  return sql.begin(async (tx) => {
    const poptavka = await zamkniPoptavku(tx, o.poptavka_id);
    const [profil] = await tx`SELECT profil_smazan_at FROM pletarky WHERE id = ${o.pletarka_id} FOR SHARE`;
    const [osloveni] = await tx`SELECT 1 FROM poptavky_pletarky WHERE id = ${o.osloveni_id} FOR UPDATE`;
    const [vazba] = await tx`SELECT receipt_id, invoice_id FROM pletarky_odmeny WHERE id = ${oid} FOR UPDATE`;
    const [uctenka] = await tx`SELECT bank_tx_id AS pohyb FROM receipts WHERE id = ${vazba.receipt_id} FOR UPDATE`;
    const [faktura] = await tx`SELECT bank_transaction_id AS pohyb FROM accounting_invoices WHERE id = ${vazba.invoice_id} FOR UPDATE`;
    const [odm] = await tx`
      SELECT odm.id, odm.shop_id, odm.contact_id, odm.pletarka_id, odm.poptavka_id, odm.stav, odm.druh, odm.cislo,
             odm.receipt_id, odm.invoice_id, odm.vyplaceno_dne::text AS vyplaceno_dne, odm.vyplaceno_duvod,
             odm.nesouhlas_text, odm.nesouhlas_at, odm.odeslano_at, odm.pokusu, odm.chyba,
             to_char(odm.nesouhlas_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS nesouhlas,
             ${vyplacenoSql(tx)}::text AS zaplaceno,
             (odm.odeslano_at IS NULL AND odm.chyba = '' AND odm.pokus_at > NOW() - ${ZABOR_PLATI}::interval) IS TRUE AS bezi
        FROM pletarky_odmeny odm WHERE odm.id = ${oid}
    `;
    return prace(tx, {
      ...odm, maPoptavku: poptavka !== null, bezRegistrace: !osloveni || profil.profil_smazan_at !== null, vBance: (uctenka ?? faktura)?.pohyb != null,
    });
  });
}

/** Událost k odměně do historie poptávky. `r` = řádek zakázky nebo odměny, bez jména, částky, účtu a důvodu. */
const zapisKOdmene = (tx, r, odmenaId, textUdalosti, krok, uzivatelId) => zapisUdalost(tx, r.poptavka_id, 'pletarky', textUdalosti,
  { akce: 'odmena', krok, pletarka_ids: [r.pletarka_id], odmena: Number(odmenaId) }, uzivatelId);

// ── Pravidla ───────────────────────────────────────────────────

/** Splatnost po zrušené zakázce, ze které zákazník kus nepřevzal (dnů od schválení). */
const SPLATNOST_PO_ZRUSENI_DNU = 14;
/** Nejdelší důvod a nejdelší „Nesedí to“ (znaky). */
const MAX_DUVOD = 500;
export const MAX_NESOUHLAS = 1000;

/** Den předání kusu na doklad (YYYY-MM-DD): dopravci, bez něj den, kdy ho převzal zákazník. Null = nepředaný. */
const denPredani = (z) => prazskeDatum(z.predano_at) ?? prazskeDatum(kdyPrevzal(z));

/**
 * Do kdy zaplatit odměnu schválenou dnes. Když lhůta uplynula, dnes. Po zrušení
 * zakázky už převzetí kusu nikdo nesleduje a lhůta od něj by nezačala. Dokud ho
 * zákazník nepřevzal, platí proto, co je dřív: lhůta od předání, nebo
 * SPLATNOST_PO_ZRUSENI_DNU dnů od schválení.
 */
function splatnostSchvalene(z, dnes) {
  const odSchvaleni = pridejDny(dnes, SPLATNOST_PO_ZRUSENI_DNU);
  let lhuta = splatnostOdmeny(z) ?? odSchvaleni;
  if (z.stav === 'zrusena' && !kdyPrevzal(z) && odSchvaleni < lhuta) lhuta = odSchvaleni;
  return lhuta < dnes ? dnes : lhuta;
}

/**
 * Zakázka pro seznam Ke schválení a pro stránku schválení. Bere řádek nactiZakazky(), vrací
 *   narok      – 'cela' | 'cast' | 'dohoda' | null (narokNaOdmenu());
 *   doklad     – jaký doklad by dostala dnes (druhDokladu());
 *   cena       – domluvená cena bez DPH, nebo null;
 *   kVyplate   – kolik přijde na účet, jen u 'cela': u části se částka teprve domluví;
 *   splatnost  – do kdy zaplatit, i když už lhůta uplynula. Null u zrušené bez
 *                předání, tam ji určí až den schválení. Zrušená s předaným kusem
 *                může mít na dokladu dřívější (splatnostSchvalene());
 *   schvalitOd – od kterého dne to jde, null = není zapsané předání, nebo dopravce
 *                balík nemá (schvalitOd() v src/pletarky-postup.js);
 *   chybi      – co ještě brání: 'jmeno', 'adresa', 'narozeni', 'ucet' (údaje),
 *                'faktura' (pošle ji sama), 'predani'.
 */
function keSchvaleniRadek(z) {
  const narok = narokNaOdmenu(z);
  const { cena } = platnaDohoda(z);
  const od = schvalitOd(z);
  return {
    z, narok, doklad: z.doklad, cena,
    kVyplate: narok === 'cela' ? kVyplate(cena, z) : null,
    splatnost: splatnostOdmeny(z),
    schvalitOd: od,
    chybi: [...z.udaje_chybi, ...(z.doklad === 'faktura' ? ['faktura'] : []), ...(od ? [] : ['predani'])],
  };
}

/** Proč na zakázku nová odměna nejde: už ji má, nebo na ni pletařka nemá nárok. Jinak null. */
function prekazkaNove(z) {
  if (z.odmena) return { chyba: 'konflikt', duvod: 'odmena', odmena: { id: z.odmena.id, publicId: z.odmena.public_id } };
  return narokNaOdmenu(z) ? null : { chyba: 'konflikt', duvod: 'narok' };
}

/** Důvod ze stránky: { hodnota } nebo { chyba: 'povinne' | 'neplatne' | 'dlouhe' }. */
function prectiDuvod(duvod, { povinny = true } = {}) {
  const hodnota = textPole(duvod);
  if (hodnota === null) return { chyba: 'neplatne' };
  if (hodnota.length > MAX_DUVOD) return { chyba: 'dlouhe' };
  return povinny && !hodnota ? { chyba: 'povinne' } : { hodnota };
}

/** Částka v haléřích ze vstupu (číslo, nebo text s mezerami a čárkou): { hodnota } nebo { chyba: 'povinne' | 'neplatne' }. */
function prectiHalere(castka) {
  const t = textPole(castka)?.replace(/\s/g, '').replace(',', '.');
  if (t === '') return { chyba: 'povinne' };
  const hodnota = /^\d{1,9}(\.\d{1,2})?$/.test(t ?? '') ? Math.round(Number(t) * 100) : 0;
  return hodnota > 0 ? { hodnota } : { chyba: 'neplatne' };
}

/** Den platby zapsaný ručně: skutečný a ne v budoucnu. { hodnota } nebo { chyba: 'povinne' | 'neplatne' }. */
function prectiDenPlatby(den, dnes) {
  if (textPole(den) === '') return { chyba: 'povinne' };
  const hodnota = denZeVstupu(den);
  return hodnota && hodnota <= dnes ? { hodnota } : { chyba: 'neplatne' };
}

const halere = (castka) => Math.round(Number(castka) * 100);
const zHaleru = (h) => (h / 100).toFixed(2);

/** Přečtená pole { pole: { hodnota } | { chyba } } jako chyby pro formulář { pole: kód }. */
const chybyPoli = (pole) => Object.fromEntries(Object.entries(pole).filter(([, p]) => p.chyba).map(([nazev, p]) => [nazev, p.chyba]));

/**
 * Proč zápis odměny neprošel, věta pro obsluhu. Bere odpověď s `chyba`, u
 * 'neplatna-data' je co říct u jednotlivých polí (`chyby`), tady je jen souhrn.
 */
export function procOdmenaNejde({ chyba, duvod, chybi = [], schvalitOd: od, zakazka = '' }) {
  if (chyba === 'nenalezeno') return 'Zakázka nebo odměna neexistuje.';
  if (chyba === 'bezi') return 'Doklad se právě posílá. Zkuste to za chvíli.';
  if (chyba === 'neplatna-data') return 'Zkontrolujte vyplněná pole.';
  if (duvod === 'chybi') {
    if (chybi.includes('predani')) return 'Zapište na kartě zakázky, kdy pletařka kus předala, nebo kdy ho zákazník převzal.';
    return `Chybí, kam odměnu poslat: ${chybi.map((pole) => NAZVY_UDAJU[pole]).join(', ')}.`;
  }
  if (duvod === 'brzy') return `Půjde schválit ${ceskeDatum(od)}, nebo hned, jak zákazník balík převezme.`;
  if (duvod === 'faktura-obsazena') return `Faktura už patří k zakázce ${zakazka}. Požádejte pletařku o zvláštní fakturu na každý kus.`;
  return PREKAZKY_ODMEN[duvod];
}

const NAZVY_UDAJU = Object.freeze({ jmeno: 'jméno', adresa: 'adresa', narozeni: 'datum narození', ucet: 'číslo účtu' });

/** Věty k důvodům konfliktu, které nic nedoplňují. */
const PREKAZKY_ODMEN = Object.freeze({
  odmena: 'Tahle zakázka už odměnu má.',
  narok: 'Za tuhle zakázku pletařka odměnu nedostane.',
  zmeneno: 'Údaje se mezitím změnily. Zkontrolujte je prosím znovu.',
  faktura: 'Fakturu vystaví pletařka sama. Až přijde, přiřaďte ji.',
  'platce-dph': 'Podle ARES je plátce DPH. Zaškrtněte to na její kartě, fakturu vystaví sama.',
  'bez-ico': 'Pletařka nemá IČO. Fakturu od ní přiřadit nejde, schvalte odměnu a doklad vystaví One SEIL.',
  'neni-prijata': 'Doklad nejde použít. Vyberte přijatou fakturu nebo účtenku.',
  mena: 'Doklad není v korunách.',
  storno: 'Doklad je stornovaný.',
  uhrazena: 'Faktura už je zaplacená. Zapište ji přes Už vyplaceno.',
  'jina-platba': 'Faktura má v Bance přiřazenou platbu, která nesedí s její částkou. Když k ní nepatří, zrušte tam párování. Když už je faktura zaplacená celá, zapište ji přes Už vyplaceno.',
  neuhrazena: 'Faktura je nezaplacená. Jestli už peníze odešly, přiřaďte k ní platbu v Bance, nebo ji označte jako zaplacenou. Jestli ne, použijte Přiřadit fakturu.',
  nesedi: 'Faktura s odměnou nesedí. Jestli patří k téhle zakázce, potvrďte to a napište důvod.',
  'doklad-obsazeny': 'Doklad už patří k jiné odměně.',
  'nad-doklad': 'Na dokladu už tolik nezbývá. Zkontrolujte částku.',
  zaplacena: 'Odměna je zaplacená, doklad už zrušit nejde. Jen když je k ní omylem přiřazená cizí platba, zrušte párování v Bance.',
  'zaplacena-jinak': 'Nejdřív vezměte zpět Zaplaceno jinak.',
  'uz-zaplacena': 'Odměna už je zaplacená.',
  stav: 'Odměna mezitím přestala platit.',
  drive: 'Odměnu zapsanou přes Už vyplaceno jde jen zrušit.',
  nesouhlas: 'Pletařka mezitím napsala znovu. Přečtěte si to.',
});

// ── Ke schválení ───────────────────────────────────────────────

/**
 * Zakázky, za které pletařce patří odměna a ještě ji nemají: řádky
 * keSchvaleniRadek(). I u hotových, zrušených a vyměněných, dokud se u nich
 * nerozhodne. Dotaz jen vynechá, kdo nárok mít nemůže; pravidlo je celé
 * v narokNaOdmenu().
 */
export async function keSchvaleni(sql) {
  const osloveni = await sql`
    SELECT o.id FROM poptavky_pletarky o
     WHERE o.stav IN ('vybrana', 'zrusena')
       AND NOT EXISTS (SELECT 1 FROM pletarky_odmeny odm WHERE odm.osloveni_id = o.id AND odm.stav <> 'storno')
     ORDER BY o.id
  `;
  if (!osloveni.length) return [];
  const zakazky = await nactiZakazky(sql, { osloveniIds: osloveni.map((o) => o.id) });
  return zakazky.filter((z) => !z.odmena).map(keSchvaleniRadek).filter((r) => r.narok);
}

/** Co o ní ví ARES: { zivnost (stav), platce (true = podle ARES je plátce DPH) }. Když neodpoví, nic nebrání. */
async function overVAres(ico, volby) {
  const [{ stav }, platce] = await Promise.all([nactiZivnost(ico, volby), nactiPlatceDph(ico, volby)]);
  return { zivnost: stav, platce: platce === true };
}

/** Kolik dnů zpátky se doklady k zakázce nabízejí samy. Starší se hledají podle čísla. */
const DOKLADY_DNU = 90;
const NEJVYS_DOKLADU = 50;

/**
 * Doklady, které můžou patřit k odměně: přijaté faktury a s `uctenky` i účtenky,
 * v Kč a nestornované, jako tabulka `n`. `sedi_*` = shoda s pletařkou (ico,
 * jmena) a s čekanou částkou, `u_odmeny` = druh odměny, u které už doklad je,
 * `pouzito*` = kolik z něj odměny mají. `t` = jeho pohyb v bance.
 */
const dokladySql = (sql, { ico, jmena, castka, uctenky }) => sql`(
  SELECT 'faktura' AS typ, d.id, COALESCE(NULLIF(d.supplier_number, ''), d.number) AS cislo, d.number, d.internal_number,
         d.supplier AS dodavatel, d.total_amount - d.vat_amount AS bez_dph, d.total_amount AS celkem, d.issue_date AS den,
         d.status = 'Zaplacena' AS uhrazena, d.paid_date, d.bank_transaction_id AS pohyb, d.notes AS poznamka,
         COALESCE(ico_klic(d.supplier_ico) = ico_klic(${ico}), FALSE) AS sedi_ico,
         lower(btrim(d.supplier)) IN (SELECT lower(j) FROM unnest(${jmena}::text[]) j) AS sedi_jmeno,
         COALESCE(d.total_amount = ${castka}::numeric, FALSE) AS sedi_castka, odm.*
    FROM accounting_invoices d
    CROSS JOIN LATERAL (SELECT MIN(x.druh) AS u_odmeny, COALESCE(SUM(x.castka), 0) AS pouzito, COALESCE(SUM(x.k_vyplate), 0) AS pouzito_celkem
                          FROM pletarky_odmeny x WHERE x.invoice_id = d.id AND x.stav = 'schvalena') odm
   WHERE d.type = 'received' AND d.status <> 'Storno' AND d.currency = 'CZK'
  UNION ALL
  SELECT 'uctenka', d.id::text, COALESCE(d.number, ''), d.number, d.internal_number,
         d.vendor, d.total_amount - d.vat_amount, d.total_amount, d.receipt_date,
         FALSE, NULL, d.bank_tx_id, COALESCE(d.notes, ''),
         COALESCE(ico_klic(d.vendor_ico) = ico_klic(${ico}), FALSE),
         lower(btrim(d.vendor)) IN (SELECT lower(j) FROM unnest(${jmena}::text[]) j),
         COALESCE(d.total_amount = ${castka}::numeric, FALSE), odm.*
    FROM receipts d
    CROSS JOIN LATERAL (SELECT MIN(x.druh) AS u_odmeny, COALESCE(SUM(x.castka), 0) AS pouzito, COALESCE(SUM(x.k_vyplate), 0) AS pouzito_celkem
                          FROM pletarky_odmeny x WHERE x.receipt_id = d.id AND x.stav = 'schvalena') odm
   WHERE ${uctenky}::boolean AND d.status <> 'Storno' AND d.currency = 'CZK'
) n LEFT JOIN accounting_bank_transactions t ON t.id = n.pohyb`;

/**
 * Doklady z dokladySql() pro obrazovku, podle podmínky a pořadí nad `n`:
 *   typ ('faktura' | 'uctenka'), id, cesta (detail dokladu), cislo, dodavatel, den;
 *   castka, kVyplate – kolik z něj zbývá bez DPH a celkem, tedy celý doklad,
 *                      pokud už nenese jinou zakázku (Už vyplaceno);
 *   uhrazena         – faktura je Zaplacená;
 *   vyplacenoDne     – den pohybu v bance, bez něj den úhrady faktury, nebo null;
 *   vBance           – ten den je z pohybu v bance;
 *   sedi             – { ico, jmeno, castka }: co odpovídá pletařce a zakázce.
 */
async function nactiDoklady(sql, hledane, { podminka, poradi, limit }) {
  const radky = await sql`
    SELECT n.typ, n.id, n.cislo, n.internal_number, n.dodavatel, n.den::text AS den, n.uhrazena,
           n.bez_dph - n.pouzito AS castka, n.celkem - n.pouzito_celkem AS k_vyplate, n.sedi_ico, n.sedi_jmeno, n.sedi_castka,
           t.transaction_date::text AS v_bance, n.paid_date::text AS paid_date
      FROM ${dokladySql(sql, hledane)}
     WHERE ${podminka} ORDER BY ${poradi}, n.den DESC, n.typ, n.id LIMIT ${limit}
  `;
  return radky.map((r) => ({
    typ: r.typ, id: r.id, cesta: `/ucetnictvi/${r.typ === 'faktura' ? 'prijate-faktury' : 'uctenky'}/${r.id}`,
    cislo: r.cislo || r.internal_number || '', dodavatel: r.dodavatel, den: r.den, castka: Number(r.castka), kVyplate: Number(r.k_vyplate),
    uhrazena: r.uhrazena, vyplacenoDne: r.v_bance ?? r.paid_date, vBance: r.v_bance !== null,
    sedi: { ico: r.sedi_ico, jmeno: r.sedi_jmeno, castka: r.sedi_castka },
  }));
}

/** Podle čeho doklady k zakázce hledat: vstup dokladySql(). U části odměny se částka ještě neví. */
async function hledaneDoklady(sql, r, udaje) {
  const jmena = [udaje.jmeno, await jmenoPletarky(sql, r.z.pletarka_id)].filter(Boolean);
  return { ico: r.z.ico, jmena, castka: r.kVyplate, uctenky: true };
}

/** Zakázka pletařky pro obrazovku schválení: řádek keSchvaleniRadek() a její údaje k výplatě, nebo null. */
async function nactiKeSchvaleni(sql, osloveniId) {
  const oid = ciselneId(osloveniId);
  const [z] = oid ? await nactiZakazky(sql, { osloveniIds: [oid] }) : [];
  return z ? { r: keSchvaleniRadek(z), udaje: await udajeKVyplate(sql, z.pletarka_id) } : null;
}

/**
 * Všechno, co obsluha vidí, než odměnu schválí. Vrací řádek keSchvaleni()
 * (i když už odměna je, pak z.odmena, nebo nárok není, pak narok null) a k němu
 *   udaje       – udajeKVyplate(): náhled na doklad a `zmeneno`, které stránka
 *                 pošle zpátky do schvalitOdmenu();
 *   letos       – kolik už letos dostala, podle dne platby (Kč);
 *   doklady     – možná tatáž odměna: přijaté faktury se stejným IČO od předání
 *                 a doklady s číslem poptávky v poznámce, tvar nactiDoklady();
 *   ucetPosledne – konec účtu z poslední schválené odměny, když je teď jiný, jinak null;
 *   ucetZmenen  – kdy se číslo účtu změnilo (YYYY-MM-DD), když na něj ještě nic nešlo, jinak null;
 *   ares        – jen u vyúčtování: { platce, veta }, veta = proč živnost
 *                 v pořádku není, nebo null.
 * Žádné z upozornění schválení nebrání, jen plátce DPH podle ARES. Null =
 * zakázka není. `ares` ve volbách jde do src/ares.js (fetchImpl).
 */
export async function podkladySchvaleni(sql, osloveniId, { now = new Date(), ares = {} } = {}) {
  const nacteno = await nactiKeSchvaleni(sql, osloveniId);
  if (!nacteno) return null;
  const { r, udaje } = nacteno;
  const { z } = r;
  const rok = Number(prazskeDatum(now).slice(0, 4));
  const [{ letos }] = await sql`
    SELECT COALESCE(SUM(odm.k_vyplate), 0) AS letos FROM pletarky_odmeny odm
     WHERE odm.contact_id = ${z.contact_id} AND odm.shop_id = ${z.shop_id} AND odm.stav = 'schvalena'
       AND EXTRACT(YEAR FROM ${vyplacenoSql(sql)}) = ${rok}
  `;
  const [posledni] = await sql`
    SELECT prijemce->>'ucet' AS ucet FROM pletarky_odmeny
     WHERE contact_id = ${z.contact_id} AND stav = 'schvalena' AND prijemce->>'ucet' <> ''
     ORDER BY schvaleno_at DESC, id DESC LIMIT 1
  `;
  const doklady = await nactiDoklady(sql, await hledaneDoklady(sql, r, udaje), {
    podminka: sql`n.u_odmeny IS NULL AND (n.poznamka ~* ${`${z.cislo}(\\D|$)`}
      OR (n.typ = 'faktura' AND n.sedi_ico AND n.den >= ${denPredani(z) ?? prazskeDatum(z.rozhodnuto_at)}))`,
    poradi: sql`n.sedi_castka DESC`, limit: 5,
  });
  const overeno = r.doklad === 'vyuctovani' ? await overVAres(z.ico, { now, ...ares }) : null;
  return {
    ...r, udaje, letos: Number(letos), doklady,
    ucetPosledne: posledni && udaje.ucet && posledni.ucet !== udaje.ucet ? konecUctu(ctiUcet(posledni.ucet)) : null,
    ucetZmenen: !posledni && udaje.ucet ? prazskeDatum(udaje.ucet_zmenen_at) : null,
    ares: overeno && { platce: overeno.platce, veta: overeno.zivnost === 'plati' ? null : VETY_ZIVNOSTI[overeno.zivnost] },
  };
}

/**
 * Doklady, ze kterých obsluha vybírá u Přiřadit fakturu a Už vyplaceno: v Kč
 * a bez odměny za posledních 90 dnů, nahoře ty, které sedí na IČO, jméno
 * a částku. S `hledat` (číslo od dodavatele, číslo ze seznamu faktur, interní
 * číslo, nebo jen jeho část) bez ohledu na stáří a u Už vyplaceno i ty, které už
 * nesou jinou zakázku, dokud z nich něco zbývá. `uctenky` = nabídnout i účtenky
 * (Už vyplaceno). Tvar nactiDoklady().
 */
export async function nabidkaDokladu(sql, osloveniId, { uctenky = false, hledat = '', now = new Date() } = {}) {
  const nacteno = await nactiKeSchvaleni(sql, osloveniId);
  if (!nacteno) return [];
  const cislo = textPole(hledat);
  const podobne = `%${escapujLike(cislo ?? '')}%`;
  return nactiDoklady(sql, { ...await hledaneDoklady(sql, nacteno.r, nacteno.udaje), uctenky }, {
    podminka: cislo
      ? sql`(n.cislo ILIKE ${podobne} OR n.number ILIKE ${podobne} OR n.internal_number ILIKE ${podobne})
            AND (n.u_odmeny IS NULL OR (${uctenky}::boolean AND n.u_odmeny = 'drive' AND n.celkem > n.pouzito_celkem))`
      : sql`n.u_odmeny IS NULL AND n.den >= ${pridejDny(prazskeDatum(now), -DOKLADY_DNU)}`,
    poradi: sql`(n.sedi_ico::int + n.sedi_jmeno::int + n.sedi_castka::int) DESC`, limit: NEJVYS_DOKLADU,
  });
}

// ── Nová odměna ────────────────────────────────────────────────

/** „Čepice“ z formuláře doprostřed věty: „čepice“. Zkratka a jedno písmeno zůstanou. */
const doVety = (text) => (/^\p{Lu}\p{Ll}/u.test(text) ? text[0].toLowerCase() + text.slice(1) : text);

/** Předmět na dokladu. U části podle dne, kdy se zakázka zrušila nebo pletařka vyměnila. */
function predmetOdmeny(z, narok) {
  const co = doVety(jednoradkove(z.zadani.coUplest));
  const podleZakazky = `kus podle zakázky ${z.cislo}`;
  if (narok !== 'cela') return `Část zakázky zrušené ${ceskeDatum(prazskeDatum(z.rozhodnuto_at))}: ${co || podleZakazky}`;
  return `Upletení kusu z příze objednatele: ${co ? `${co}, 1 kus` : podleZakazky}`;
}

/**
 * Na čem jsme byli domluvení, do snímku: cena a termín, které platily naposled,
 * a znění podmínek ze závazného potvrzení, bez něj null. Totéž drží archiv
 * smluv (src/pletarky-archiv.js), odměna ale přežije i jeho lhůtu.
 */
function dohodaDoSnimku(z) {
  const { cena, termin } = platnaDohoda(z);
  return { cena, termin, verze: z.potvrzeni?.verze ?? null };
}

/** Snímek příjemce v den schválení. Pozdější změna údajů ho nemění, platí se podle něj. */
const snimekPrijemce = (z, udaje, { druh, jmeno, zivnost = null }) => ({
  jmeno, ulice: udaje.ulice, mesto: udaje.mesto, psc: udaje.psc,
  narozeni: druh === 'doklad' ? udaje.narozeni : null,
  ico: z.ico, platceDph: z.platce_dph, ucet: udaje.ucet, iban: udaje.iban, zivnost,
  ujednano: druh === 'vyuctovani' ? { kdy: udaje.vyuctovani_at, zneni: udaje.vyuctovani_zneni } : null,
  dohoda: dohodaDoSnimku(z),
});

/** Čím se zakázka řídí, do snímku pro náš doklad: den závazného potvrzení, bez něj den, kdy ji pletařka dostala, nebo null. */
async function smlouvaNaDoklad(tx, osloveniId) {
  const [o] = await tx`
    SELECT o.stav, o.potvrzeno_at, o.rozhodnuto_at,
           (SELECT MAX(u.created_at) FROM poptavky_udalosti u
             WHERE u.poptavka_id = o.poptavka_id AND u.detail->>'akce' = 'vyber' AND u.detail->'pletarka_ids'->>0 = o.pletarka_id) AS vybrana_at
      FROM poptavky_pletarky o WHERE o.id = ${osloveniId}
  `;
  if (o.potvrzeno_at) return { potvrzena: prazskeDatum(o.potvrzeno_at) };
  // U zrušené je rozhodnuto_at den zrušení, kdy zakázku dostala, ví jen historie.
  const dohodnuto = o.stav === 'vybrana' ? o.rozhodnuto_at : o.vybrana_at;
  return dohodnuto ? { dohodnuto: prazskeDatum(dohodnuto) } : null;
}

/** Jméno do snímku: z údajů k výplatě, bez nich z účtu na webu. Po smazání profilu už jinde není. */
const jmenoPrijemce = async (tx, z, udaje) => udaje.jmeno || jmenoPletarky(tx, z.pletarka_id);

/** Vloží řádek odměny a událost do historie poptávky. Vrací odpověď zápisu { ok, id, publicId, cislo }. */
async function zalozOdmenu(tx, z, sloupce, { udalost, krok, uzivatelId, now }) {
  const [o] = await tx`
    INSERT INTO pletarky_odmeny ${tx({
      shop_id: z.shop_id, contact_id: z.contact_id, pletarka_id: z.pletarka_id, osloveni_id: z.osloveni_id, poptavka_id: z.poptavka_id,
      poptavka_cislo: z.cislo, nazev: z.zadani.coUplest ?? '', predano: denPredani(z), schvalil: uzivatelId, schvaleno_at: now,
      ...sloupce, prijemce: tx.json(sloupce.prijemce),
    })} RETURNING id, public_id
  `;
  await zapisKOdmene(tx, z, o.id, udalost, krok, uzivatelId);
  return { ok: true, id: Number(o.id), publicId: o.public_id, cislo: sloupce.cislo ?? null };
}

const zapisDoLogu = (log, vysledek, udaj, zprava) => {
  if (vysledek.ok) log?.info?.({ odmena: vysledek.id, ...udaj }, zprava);
};

/** Další číslo Dokladu o odměně. Které už nese jiná účtenka (ručně psané doklady), to se přeskočí. */
async function cisloDokladu(tx, den) {
  for (;;) {
    const [{ cislo }] = await tx`SELECT dalsi_interni_cislo('OD', ${den}::date) AS cislo`;
    const [obsazene] = await tx`SELECT 1 FROM receipts WHERE upper(btrim(number)) = ${cislo} LIMIT 1`;
    if (!obsazene) return cislo;
  }
}

/**
 * Variabilní symbol Dokladu o odměně: 97 a číslice jeho čísla. Samotné číslice
 * (rok a pořadí) mívá i faktura někoho jiného a banka by platbu připsala jí.
 */
const symbolDokladu = (cislo) => `97${klicVs(cislo)}`;

/**
 * Další číslo vyúčtování z vlastní řady pletařky: rok, její číslo v řadě
 * a pořadí v roce. Číslo v řadě dostane s prvním vyúčtováním. Počítadlo je
 * společné s interními čísly dokladů, bere se z něj jen pořadí.
 */
async function cisloVyuctovani(tx, z, rada, den) {
  const cisloPletarky = rada ?? (await tx`
    UPDATE pletarky_vyplatni_udaje SET rada = nextval('pletarky_rada_seq') WHERE pletarka_id = ${z.pletarka_id} RETURNING rada
  `)[0].rada;
  for (;;) {
    const [{ interni }] = await tx`SELECT dalsi_interni_cislo(${`VU${cisloPletarky}`}, ${den}::date) AS interni`;
    const poradi = Number(interni.slice(interni.lastIndexOf('-') + 1));
    const cislo = [den.slice(0, 4), cisloPletarky, poradi].map((cast) => String(cast).padStart(3, '0')).join('-');
    const [obsazene] = await tx`
      SELECT 1 FROM accounting_invoices
       WHERE type = 'received' AND ico_klic(supplier_ico) = ico_klic(${z.ico}) AND ${cislo} IN (number, supplier_number) LIMIT 1
    `;
    if (!obsazene) return cislo;
  }
}

/** Náklad odměny jako účtenka (Doklad o odměně). S odpočtem, jinak by předkontaci přebila ta pro reprezentaci. */
async function zalozUctenku(tx, z, { cislo, den, castka, jmeno, nastaveni }) {
  const [r] = await tx`
    INSERT INTO receipts ${tx({
      number: cislo, vendor: jmeno, amount: castka, vat_amount: 0, total_amount: castka, currency: 'CZK', receipt_date: den,
      category: KATEGORIE_ODMEN, notes: `Odměna za zakázku ${z.cislo}`, status: 'Nezaúčtována', payment_method: 'Převodem', vat_deductible: true,
      account_debit: nastaveni.odmeny_predkontace, pohoda_cleneni_dph: nastaveni.odmeny_cleneni_dph,
    })} RETURNING id
  `;
  return { receipt_id: r.id };
}

/** Náklad odměny jako přijatá faktura (vyúčtování). Firma v CRM se z pletařky nezakládá. */
async function zalozFakturu(tx, z, { cislo, den, castka, splatnost, prijemce, nastaveni }) {
  const id = generateId();
  await tx`
    INSERT INTO accounting_invoices ${tx({
      id, type: 'received', number: cislo, supplier_number: cislo, supplier: prijemce.jmeno, supplier_ico: prijemce.ico,
      supplier_address: prijemce.ulice, supplier_city: prijemce.mesto, supplier_zip: prijemce.psc,
      amount: castka, vat_amount: 0, total_amount: castka, currency: 'CZK', issue_date: den, due_date: splatnost, status: 'Nezaplacena',
      shop_id: z.shop_id, notes: `Odměna za zakázku ${z.cislo}`,
      pohoda_predkontace: nastaveni.odmeny_predkontace, pohoda_cleneni_dph: nastaveni.odmeny_cleneni_dph,
    })}
  `;
  return { invoice_id: id };
}

/**
 * Schválí odměnu a vystaví k ní doklad: Doklad o odměně, nebo vyúčtování. PDF
 * a e-mail doplní volající hned potom přes dokoncitDoklad().
 *
 * castka = celé Kč bez DPH. Jiná než domluvená cena, část odměny a zakázka bez
 * domluvené ceny chtějí důvod. `druh`, `zmeneno` a `ico` jsou to, co obsluze
 * ukázala stránka (podkladySchvaleni()): když se mezitím změnily, nezapíše se
 * nic a stránka se ukáže znovu. `ico` ('' = pletařka ho nemá) se bez parametru
 * neporovnává. U vyúčtování se napřed zeptá ARES, `ares` jsou volby pro něj
 * (fetchImpl).
 *
 * Vrací { ok: true, id, publicId, cislo }, nebo { chyba: 'nenalezeno' }
 * | { chyba: 'neplatna-data', chyby: { castka: 'povinne' | 'neplatne' | 'mimo-rozsah',
 *     duvod: 'povinne' | 'neplatne' | 'dlouhe' } }
 * | { chyba: 'konflikt', duvod }:
 *     'odmena' (i s odmena { id, publicId }, sem dojde i druhé klepnutí),
 *     'narok', 'zmeneno', 'faktura' (pošle ji sama), 'chybi' (i s chybi),
 *     'brzy' (i se schvalitOd), 'platce-dph'.
 * Větu k tomu dá procOdmenaNejde().
 */
export async function schvalitOdmenu(sql, {
  osloveniId, castka, duvod, druh, zmeneno, ico, uzivatelId = null, now = new Date(), ares = {}, log = null,
} = {}) {
  const dnes = prazskeDatum(now);
  const oid = ciselneId(osloveniId);
  const [predem] = oid ? await nactiZakazky(sql, { osloveniIds: [oid] }) : [];
  if (!predem) return { chyba: 'nenalezeno' };
  const overeno = predem.doklad === 'vyuctovani' ? await overVAres(predem.ico, { now, ...ares }) : null;

  const vysledek = await podZamkemZakazky(sql, oid, async (tx, z, udaje) => {
    const prekazka = prekazkaNove(z);
    if (prekazka) return prekazka;
    const r = keSchvaleniRadek(z);
    if (z.doklad !== druh || z.doklad !== predem.doklad || z.ico !== predem.ico || (ico ?? z.ico) !== z.ico || (zmeneno || null) !== udaje.zmeneno) {
      return { chyba: 'konflikt', duvod: 'zmeneno' };
    }
    if (druh === 'faktura') return { chyba: 'konflikt', duvod: 'faktura' };
    if (r.chybi.length) return { chyba: 'konflikt', duvod: 'chybi', chybi: r.chybi };
    if (r.schvalitOd > dnes) return { chyba: 'konflikt', duvod: 'brzy', schvalitOd: r.schvalitOd };
    if (overeno?.platce) return { chyba: 'konflikt', duvod: 'platce-dph' };
    const cena = cenaPrace(castka);
    const jina = r.narok !== 'cela' || cena.hodnota !== r.cena;
    const proc = prectiDuvod(duvod, { povinny: jina && !cena.chyba });
    if (cena.chyba || proc.chyba) return { chyba: 'neplatna-data', chyby: chybyPoli({ castka: cena, duvod: proc }) };

    const nastaveni = await nastaveniPoptavek(tx, z.shop_id);
    const splatnost = splatnostSchvalene(z, dnes);
    const prijemce = {
      ...snimekPrijemce(z, udaje, { druh, jmeno: udaje.jmeno, zivnost: overeno?.zivnost }), smlouva: await smlouvaNaDoklad(tx, z.osloveni_id),
    };
    const cislo = druh === 'doklad' ? await cisloDokladu(tx, dnes) : await cisloVyuctovani(tx, z, udaje.rada, dnes);
    const vs = druh === 'doklad' ? symbolDokladu(cislo) : klicVs(cislo);
    const doklad = { cislo, den: dnes, castka: cena.hodnota, jmeno: prijemce.jmeno, splatnost, prijemce, nastaveni };
    return zalozOdmenu(tx, z, {
      stav: 'schvalena', druh, cislo, vs, castka: cena.hodnota, k_vyplate: kVyplate(cena.hodnota, z), duvod: proc.hodnota,
      predmet: predmetOdmeny(z, r.narok), vystaveno: dnes, splatnost, prijemce,
      ...await (druh === 'doklad' ? zalozUctenku : zalozFakturu)(tx, z, doklad),
    }, { udalost: `Odměna schválená, doklad ${cislo}`, krok: 'schvalena', uzivatelId, now });
  });
  zapisDoLogu(log, vysledek, { osloveni: oid, druh, userId: uzivatelId }, 'Odměna pletařky schválená');
  return vysledek;
}

/** Zamkne přijatou fakturu nebo účtenku pro odměnu. Vrací řádek se společnými sloupci, nebo { chyba } (doklad není, není v Kč, je stornovaný). */
async function zamkniDoklad(tx, { receiptId = null, invoiceId = null }) {
  const [d] = invoiceId
    ? await tx`
      SELECT id, COALESCE(NULLIF(supplier_number, ''), number) AS cislo, supplier_ico AS ico, shop_id, status, currency, issue_date::text AS den,
             amount, vat_amount, total_amount, bank_transaction_id AS pohyb
        FROM accounting_invoices WHERE id = ${String(invoiceId)} AND type = 'received' FOR UPDATE`
    : await tx`
      SELECT id, number AS cislo, vendor_ico AS ico, status, currency, receipt_date::text AS den,
             amount, vat_amount, total_amount, bank_tx_id AS pohyb
        FROM receipts WHERE id = ${ciselneId(receiptId)} FOR UPDATE`;
  const konflikt = (duvod) => ({ chyba: 'konflikt', duvod });
  if (!d) return konflikt('neni-prijata');
  if (d.currency !== 'CZK') return konflikt('mena');
  return d.status === 'Storno' ? konflikt('storno') : d;
}

/**
 * Schválí odměnu přiřazením faktury, kterou pletařka poslala sama. Jen s IČO,
 * i když souhlasí s vyúčtováním a poslala ji přesto. Platí částka na faktuře;
 * symbol je z jejího čísla, bez číslic prázdný. Faktuře bez e-shopu se doplní
 * e-shop poptávky, nic jiného. E-mail neodchází.
 *
 * Když nesedí IČO nebo částka (u části odměny a zakázky bez domluvené ceny není
 * s čím ji porovnat), chce `potvrzeno: true`, důvod a co obsluha potvrzuje:
 * `celkem` = částka faktury, jak ji ukázala stránka, a `rozdily` = kódy rozdílů
 * z ní (pole, nebo jeden text). Jiná částka nebo další rozdíl jsou 'zmeneno'.
 * Faktura, která sedí, z toho nepotřebuje nic. `zmeneno` jako u schvalitOdmenu(),
 * bez něj se neporovnává.
 *
 * Vrací { ok: true, id, publicId, cislo }, nebo { chyba: 'nenalezeno' }
 * | { chyba: 'neplatna-data', chyby: { duvod } } | { chyba: 'konflikt', duvod }:
 *     'odmena' (i s odmena), 'narok', 'bez-ico', 'zmeneno', 'chybi' (i s chybi),
 *     'brzy' (i se schvalitOd), 'neni-prijata', 'mena', 'storno',
 *     'faktura-obsazena' (i se zakazka = číslo té druhé),
 *     'uhrazena' (Zaplacená bez pohybu v bance patří do Už vyplaceno),
 *     'jina-platba' (pohyb v bance je na jinou částku, měnu nebo opačným směrem),
 *     'nesedi' (i s rozdily: 'ico', 'castka').
 */
export async function priraditFakturu(sql, {
  osloveniId, invoiceId, potvrzeno = false, duvod, celkem: ukazanaCastka, rozdily: ukazaneRozdily, zmeneno,
  uzivatelId = null, now = new Date(), log = null,
} = {}) {
  const dnes = prazskeDatum(now);
  const vysledek = await podZamkemZakazky(sql, osloveniId, async (tx, z, udaje) => {
    const prekazka = prekazkaNove(z);
    if (prekazka) return prekazka;
    if (!z.ico) return { chyba: 'konflikt', duvod: 'bez-ico' };
    if (zmeneno !== undefined && (zmeneno || null) !== udaje.zmeneno) return { chyba: 'konflikt', duvod: 'zmeneno' };
    const r = keSchvaleniRadek(z);
    const chybi = [...chybiUdaje('faktura', udaje), ...(r.schvalitOd ? [] : ['predani'])];
    if (chybi.length) return { chyba: 'konflikt', duvod: 'chybi', chybi };
    if (r.schvalitOd > dnes) return { chyba: 'konflikt', duvod: 'brzy', schvalitOd: r.schvalitOd };

    if (!invoiceId) return { chyba: 'konflikt', duvod: 'neni-prijata' };
    const f = await zamkniDoklad(tx, { invoiceId });
    if (f.chyba) return f;
    const [jinde] = await tx`SELECT poptavka_cislo FROM pletarky_odmeny WHERE invoice_id = ${f.id} AND stav <> 'storno' ORDER BY id LIMIT 1`;
    if (jinde) return { chyba: 'konflikt', duvod: 'faktura-obsazena', zakazka: jinde.poptavka_cislo };
    if (f.status === 'Zaplacena' && f.pohyb === null) return { chyba: 'konflikt', duvod: 'uhrazena' };
    // Totéž, co u odměny hlídá ruční párování (nesediSOdmenou()). Interní doklad platí celou fakturu, i když je pohyb za víc.
    const [jina] = await tx`
      SELECT 1 FROM accounting_bank_transactions t
       WHERE t.id = ${f.pohyb} AND t.matched_interni_doklad_id IS NULL
         AND NOT (t.type = 'debit' AND t.currency = 'CZK' AND t.amount = ${f.total_amount})
    `;
    if (jina) return { chyba: 'konflikt', duvod: 'jina-platba' };
    const [{ sedi_ico: sediIco }] = await tx`SELECT COALESCE(ico_klic(${f.ico}) = ico_klic(${z.ico}), FALSE) AS sedi_ico`;
    const celkem = halere(f.total_amount);
    const bezDph = celkem - halere(f.vat_amount);
    // Dobropis nebo faktura bez částek.
    if (celkem <= 0 || bezDph < 0) return { chyba: 'konflikt', duvod: 'neni-prijata' };
    const rozdily = [...(sediIco ? [] : ['ico']), ...(r.kVyplate !== null && halere(r.kVyplate) === celkem ? [] : ['castka'])];
    if (rozdily.length && potvrzeno !== true) return { chyba: 'konflikt', duvod: 'nesedi', rozdily };
    const ukazane = [].concat(ukazaneRozdily ?? []);
    if (rozdily.length && (prectiHalere(ukazanaCastka).hodnota !== celkem || rozdily.some((kod) => !ukazane.includes(kod)))) {
      return { chyba: 'konflikt', duvod: 'zmeneno' };
    }
    const proc = prectiDuvod(duvod, { povinny: rozdily.length > 0 });
    if (proc.chyba) return { chyba: 'neplatna-data', chyby: { duvod: proc.chyba } };

    if (f.shop_id === null) await tx`UPDATE accounting_invoices SET shop_id = ${z.shop_id}, modified_at = NOW() WHERE id = ${f.id}`;
    return zalozOdmenu(tx, z, {
      stav: 'schvalena', druh: 'faktura', cislo: f.cislo, vs: klicVs(f.cislo), invoice_id: f.id,
      castka: zHaleru(bezDph), k_vyplate: f.total_amount, duvod: proc.hodnota,
      predmet: predmetOdmeny(z, r.narok), vystaveno: f.den, splatnost: splatnostSchvalene(z, dnes),
      prijemce: snimekPrijemce(z, udaje, { druh: 'faktura', jmeno: await jmenoPrijemce(tx, z, udaje) }),
    }, { udalost: `Odměna schválená, přiřazená faktura ${f.cislo}`, krok: 'prirazena', uzivatelId, now });
  });
  zapisDoLogu(log, vysledek, { osloveni: Number(osloveniId), druh: 'faktura', userId: uzivatelId }, 'Odměna pletařky schválená');
  return vysledek;
}

/**
 * Pustí úpravu přijaté faktury (`uprav(tx)`, faktura už je zamčená) a vrátí, co
 * vrátila ona. Když se s ní změnilo číslo a faktura je přiřazená k nezaplacené
 * odměně, dostane nové číslo i odměna a s ním symbol: podle nich se platí. Číslo,
 * které fakturám přepsal import z POHODY, odměna nemá a nezmění se.
 *
 * Odměna se zamyká před fakturou jako všude. Tu, která k faktuře přibyla až během
 * čekání na její zámek, najde další pokus.
 */
export async function upravitFakturu(sql, invoiceId, uprav) {
  for (;;) {
    const pokus = await sql.begin(async (tx) => {
      const prirazena = (zamek) => tx`
        SELECT id, cislo FROM pletarky_odmeny WHERE invoice_id = ${invoiceId} AND druh = 'faktura' AND stav = 'schvalena' ${zamek}`;
      const cisloFaktury = async () => (await tx`
        SELECT COALESCE(NULLIF(supplier_number, ''), number) AS cislo FROM accounting_invoices WHERE id = ${invoiceId} FOR UPDATE`)[0]?.cislo;

      const [zamcena] = await prirazena(tx`FOR UPDATE`);
      const pred = await cisloFaktury();
      const [odm] = await prirazena(tx``);
      if (odm?.id !== zamcena?.id) return null;
      const vysledek = await uprav(tx);
      const po = await cisloFaktury();
      if (odm && odm.cislo === pred && po !== pred) {
        await tx`UPDATE pletarky_odmeny odm SET cislo = ${po}, vs = ${klicVs(po)} WHERE odm.id = ${odm.id} AND ${vyplacenoSql(tx)} IS NULL`;
      }
      return { vysledek };
    });
    if (pokus) return pokus.vysledek;
  }
}

/**
 * Zapíše odměnu, která už zaplacená je, hlavně z doby před Peněženkou. Jen
 * odkáže na účtenku (receiptId), nebo přijatou fakturu (invoiceId): žádný nový
 * náklad, doklad ani e-mail. Nevadí, co jinak brání schválení, nárok mít musí.
 * Faktura musí být zaplacená, její stav se tady nemění: nezaplacená by dál
 * svítila mezi závazky a někdo by ji mohl zaplatit podruhé.
 *
 * Jeden doklad smí nést víc zakázek. Částky jsou díl téhle: bez DPH a kolik
 * přišlo na účet, v Kč i s haléři, dohromady nejvýš celý doklad. Den platby je
 * den jeho pohybu v bance, bez něj zapsaný (vyplacenoDne), a uloží se vždycky:
 * zrušené párování z ní neudělá znovu dluh.
 *
 * Vrací { ok: true, id, publicId, cislo }, nebo { chyba: 'nenalezeno' }
 * | { chyba: 'neplatna-data', chyby: { castka, kVyplate, vyplacenoDne: 'povinne' | 'neplatne' } }
 * | { chyba: 'konflikt', duvod }: 'odmena' (i s odmena), 'narok', 'neni-prijata',
 *     'mena', 'storno', 'doklad-obsazeny' (je u odměny jiného druhu),
 *     'neuhrazena' (faktura není Zaplacená ani nemá pohyb v bance), 'nad-doklad'.
 */
export async function uzVyplaceno(sql, {
  osloveniId, receiptId = null, invoiceId = null, castka, kVyplate: naUcet, vyplacenoDne, uzivatelId = null, now = new Date(), log = null,
} = {}) {
  const vysledek = await podZamkemZakazky(sql, osloveniId, async (tx, z, udaje) => {
    const prekazka = prekazkaNove(z);
    if (prekazka) return prekazka;
    if (Boolean(receiptId) === Boolean(invoiceId)) return { chyba: 'konflikt', duvod: 'neni-prijata' };
    const d = await zamkniDoklad(tx, { receiptId, invoiceId });
    if (d.chyba) return d;
    const sloupec = invoiceId ? 'invoice_id' : 'receipt_id';
    const odmeny = await tx`SELECT druh, k_vyplate FROM pletarky_odmeny WHERE ${tx(sloupec)} = ${d.id} AND stav <> 'storno'`;
    if (odmeny.some((o) => o.druh !== 'drive')) return { chyba: 'konflikt', duvod: 'doklad-obsazeny' };
    if (invoiceId && d.status !== 'Zaplacena' && d.pohyb === null) return { chyba: 'konflikt', duvod: 'neuhrazena' };

    const [pohyb] = await tx`SELECT transaction_date::text AS den FROM accounting_bank_transactions WHERE id = ${d.pohyb}`;
    const pole = {
      castka: prectiHalere(castka), kVyplate: prectiHalere(naUcet),
      vyplacenoDne: pohyb ? { hodnota: pohyb.den } : prectiDenPlatby(vyplacenoDne, prazskeDatum(now)),
    };
    if (pole.castka.hodnota > pole.kVyplate.hodnota) pole.castka = { chyba: 'neplatne' };
    const chyby = chybyPoli(pole);
    if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
    const zbyva = odmeny.reduce((zbytek, o) => zbytek - halere(o.k_vyplate), halere(d.total_amount));
    if (pole.kVyplate.hodnota > zbyva) return { chyba: 'konflikt', duvod: 'nad-doklad' };

    return zalozOdmenu(tx, z, {
      stav: 'schvalena', druh: 'drive', cislo: d.cislo || null, [sloupec]: d.id,
      castka: zHaleru(pole.castka.hodnota), k_vyplate: zHaleru(pole.kVyplate.hodnota),
      vystaveno: d.den, vyplaceno_dne: pole.vyplacenoDne.hodnota, prijemce: { jmeno: await jmenoPrijemce(tx, z, udaje) },
    }, { udalost: `Odměna zapsaná jako vyplacená${d.cislo ? `, doklad ${d.cislo}` : ''}`, krok: 'drive', uzivatelId, now });
  });
  zapisDoLogu(log, vysledek, { osloveni: Number(osloveniId), druh: 'drive', userId: uzivatelId }, 'Odměna pletařky zapsaná jako vyplacená');
  return vysledek;
}

/**
 * Pletařka za zakázku nic nedostane: zrušená, vyměněná, a když se na tom
 * domluvili, i předaná. Důvod je povinný a vidí ho jen obsluha.
 *
 * Vrací { ok: true, id, publicId, cislo: null }, nebo { chyba: 'nenalezeno' }
 * | { chyba: 'neplatna-data', chyby: { duvod } } | { chyba: 'konflikt',
 * duvod: 'odmena' (i s odmena) | 'narok' }.
 */
export async function bezOdmeny(sql, { osloveniId, duvod, uzivatelId = null, now = new Date(), log = null } = {}) {
  const proc = prectiDuvod(duvod);
  const vysledek = await podZamkemZakazky(sql, osloveniId, async (tx, z, udaje) => {
    const prekazka = prekazkaNove(z);
    if (prekazka) return prekazka;
    if (proc.chyba) return { chyba: 'neplatna-data', chyby: { duvod: proc.chyba } };
    return zalozOdmenu(tx, z, {
      stav: 'neni', castka: 0, k_vyplate: 0, duvod: proc.hodnota, prijemce: { jmeno: await jmenoPrijemce(tx, z, udaje) },
    }, { udalost: 'Zakázka je bez odměny', krok: 'neni', uzivatelId, now });
  });
  zapisDoLogu(log, vysledek, { osloveni: Number(osloveniId), userId: uzivatelId }, 'Zakázka pletařky je bez odměny');
  return vysledek;
}

// ── Zaplaceno jinak ────────────────────────────────────────────

/**
 * Zapíše platbu, kterou s dokladem spárovat nejde: má jinou částku, zaplatila
 * dvě odměny najednou, nebo odešla z jiného účtu. Jen u schválené nezaplacené
 * odměny. Faktura (vyúčtování i vlastní) je tím zaplacená, jinak by dál svítila
 * mezi nezaplacenými.
 *
 * Vrací { ok: true, id, bezeZmeny } (tatáž platba podruhé nic nemění), nebo
 * { chyba: 'nenalezeno' } | { chyba: 'neplatna-data', chyby: { dne: 'povinne' | 'neplatne', duvod } }
 * | { chyba: 'konflikt', duvod: 'stav' (zrušená, bez odměny) | 'uz-zaplacena' }.
 */
export async function zapsatPlatbu(sql, { id, dne, duvod, uzivatelId = null, now = new Date(), log = null } = {}) {
  const pole = { dne: prectiDenPlatby(dne, prazskeDatum(now)), duvod: prectiDuvod(duvod) };
  const vysledek = await podZamkemOdmeny(sql, id, async (tx, odm) => {
    if (odm.stav !== 'schvalena') return { chyba: 'konflikt', duvod: 'stav' };
    if (odm.vyplaceno_dne !== null && odm.druh !== 'drive' && odm.vyplaceno_dne === pole.dne.hodnota && odm.vyplaceno_duvod === pole.duvod.hodnota) {
      return { ok: true, id: Number(odm.id), bezeZmeny: true };
    }
    if (odm.zaplaceno) return { chyba: 'konflikt', duvod: 'uz-zaplacena' };
    const chyby = chybyPoli(pole);
    if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
    await tx`UPDATE pletarky_odmeny SET vyplaceno_dne = ${pole.dne.hodnota}, vyplaceno_duvod = ${pole.duvod.hodnota} WHERE id = ${odm.id}`;
    if (odm.invoice_id) {
      await tx`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${pole.dne.hodnota}, modified_at = NOW() WHERE id = ${odm.invoice_id}`;
    }
    if (odm.maPoptavku) await zapisKOdmene(tx, odm, odm.id, `Odměna zaplacená jinak, doklad ${odm.cislo}`, 'zaplacena-jinak', uzivatelId);
    return { ok: true, id: Number(odm.id), bezeZmeny: false };
  });
  if (!vysledek.bezeZmeny) zapisDoLogu(log, vysledek, { userId: uzivatelId }, 'Odměna pletařky zaplacená jinak');
  return vysledek;
}

/**
 * Vezme zpátky den zapsaný přes zapsatPlatbu(), odměna je zase k výplatě. Faktura
 * je znovu nezaplacená. Když k ní mezitím patří pohyb v bance, platí ji dál ten
 * a den úhrady je jeho. Odměnu z Už vyplaceno takhle vrátit nejde, tu jde zrušit.
 *
 * Vrací { ok: true, id, bezeZmeny } (den zapsaný není), nebo { chyba: 'nenalezeno' }
 * | { chyba: 'konflikt', duvod: 'stav' | 'drive' }.
 */
export async function vzitPlatbuZpet(sql, { id, uzivatelId = null, log = null } = {}) {
  const vysledek = await podZamkemOdmeny(sql, id, async (tx, odm) => {
    if (odm.stav !== 'schvalena') return { chyba: 'konflikt', duvod: 'stav' };
    if (odm.druh === 'drive') return { chyba: 'konflikt', duvod: 'drive' };
    if (odm.vyplaceno_dne === null) return { ok: true, id: Number(odm.id), bezeZmeny: true };
    await tx`UPDATE pletarky_odmeny SET vyplaceno_dne = NULL, vyplaceno_duvod = '' WHERE id = ${odm.id}`;
    if (odm.invoice_id && !odm.vBance) {
      await tx`UPDATE accounting_invoices SET status = 'Nezaplacena', paid_date = NULL, modified_at = NOW() WHERE id = ${odm.invoice_id}`;
    } else if (odm.invoice_id) {
      // Dál ji platí jen pohyb: den úhrady je jeho a zrušený interní doklad ji zase vrátí na Nezaplacenou.
      await tx`UPDATE accounting_invoices SET paid_date = ${odm.zaplaceno}, modified_at = NOW() WHERE id = ${odm.invoice_id}`;
      await tx`UPDATE interni_doklady_radky SET zaplatil = TRUE WHERE invoice_id = ${odm.invoice_id} AND platny`;
    }
    if (odm.maPoptavku) await zapisKOdmene(tx, odm, odm.id, `Zaplaceno jinak vzaté zpět, doklad ${odm.cislo}`, 'platba-zpet', uzivatelId);
    return { ok: true, id: Number(odm.id), bezeZmeny: false };
  });
  if (!vysledek.bezeZmeny) zapisDoLogu(log, vysledek, { userId: uzivatelId }, 'Zaplaceno jinak u odměny vzaté zpět');
  return vysledek;
}

// ── Platba z banky ─────────────────────────────────────────────

/** Schválená odměna, na kterou ještě nic neodešlo (alias odm). */
const kVyplaceniSql = (sql) => sql`odm.stav = 'schvalena' AND ${vyplacenoSql(sql)} IS NULL`;

/** Pohyb, který ničemu nepatří a nikdo mu párování ani interní doklad nezrušil (alias t). Totéž hlídá sparujNezlikvidovane(). */
const volnyPohybSql = (sql) => sql`
  t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL AND t.matched_by IS NULL
  AND NOT EXISTS (SELECT 1 FROM interni_doklady d WHERE d.bank_transaction_id = t.id)`;

/** Spáruje jeden pohyb s Dokladem o odměně. Vrací id odměny, nebo null (pohyb už volný není, nebo mu žádná neodpovídá). */
async function sparujPohyb(tx, id) {
  // Zamčený doklad počká na další stažení: na tomhle kroku stojí i potvrzení plateb a balíky obou e-shopů.
  await tx`SET LOCAL lock_timeout = '2s'`;
  const [t] = await tx`
    SELECT t.id, t.amount, t.variable_symbol FROM accounting_bank_transactions t WHERE t.id = ${id} AND ${volnyPohybSql(tx)} FOR UPDATE
  `;
  if (!t) return null;
  // Kandidát musí být jediný i mezi vlastními fakturami: symbol jim volí pletařka.
  const odmena = vyberDokladKPlatbe(await tx`
    SELECT odm.id, odm.druh, odm.receipt_id FROM pletarky_odmeny odm
     WHERE odm.vs = ${klicVs(t.variable_symbol)} AND odm.k_vyplate = ${t.amount} AND ${kVyplaceniSql(tx)}
  `);
  if (odmena?.druh !== 'doklad') return null;
  const [uctenka] = await tx`SELECT id FROM receipts WHERE id = ${odmena.receipt_id} AND bank_tx_id IS NULL AND status <> 'Storno' FOR UPDATE`;
  // Zatímco se na doklad čekalo, mohla se odměna zrušit nebo zaplatit jinak.
  const [plati] = uctenka ? await tx`SELECT 1 FROM pletarky_odmeny odm WHERE odm.id = ${odmena.id} AND ${kVyplaceniSql(tx)}` : [];
  if (!plati) return null;
  await tx`UPDATE accounting_bank_transactions SET matched_receipt_id = ${uctenka.id}, matched_at = NOW() WHERE id = ${t.id}`;
  await tx`UPDATE receipts SET bank_tx_id = ${t.id}, status = 'Zaúčtována', updated_at = NOW() WHERE id = ${uctenka.id}`;
  return Number(odmena.id);
}

/**
 * Spáruje odeslané platby s Doklady o odměně. Volá se po každém stažení z Fio
 * (stahniZFio() v src/fio-banka.js), i pro platbu, která přišla dřív, než se
 * odměna schválila.
 *
 * Bere tytéž pohyby jako sparujNezlikvidovane() v src/banka.js: přišly z banky
 * samy, ničemu nepatří, nikdo jim párování nezrušil, mají variabilní symbol
 * a jsou nejvýš DODATECNE_DNU dnů staré. Z nich jen odchozí v Kč. Platba patří
 * k odměně, když sedí symbol a částka na haléř a žádná jiná nezaplacená odměna
 * jí neodpovídá. Ostatní zůstanou nespárované a rozhodne obsluha.
 *
 * Každý pohyb má vlastní transakci a chyba u jednoho nezastaví další. Vrací,
 * kolik plateb spároval.
 */
export async function sparujOdmeny(sql, { now = new Date(), log = null } = {}) {
  const pohyby = await sql`
    SELECT t.id FROM accounting_bank_transactions t
     WHERE t.type = 'debit' AND t.currency = 'CZK' AND ${volnyPohybSql(sql)}
       AND t.external_id IS NOT NULL AND t.import_id IS NULL
       AND t.transaction_date >= ${pridejDny(prazskeDatum(now), -DODATECNE_DNU)} AND t.variable_symbol ~ '[1-9]'
       AND EXISTS (SELECT 1 FROM pletarky_odmeny odm WHERE odm.druh = 'doklad' AND odm.k_vyplate = t.amount AND ${kVyplaceniSql(sql)})
     ORDER BY t.id
  `;
  let sparovano = 0;
  for (const { id } of pohyby) {
    try {
      const odmena = await sql.begin((tx) => sparujPohyb(tx, id));
      if (!odmena) continue;
      sparovano++;
      log?.info?.({ odmena, pohyb: id }, 'Odměna pletařky spárovaná s platbou');
    } catch (err) {
      log?.error?.({ pohyb: id, chyba: err?.code || err?.name }, 'Platbu se nepodařilo spárovat s odměnou pletařky');
    }
  }
  return sparovano;
}

/**
 * Patří doklad k odměně, na kterou tahle platba nesedí? Vrací její public_id,
 * nebo null = připojit jde (i když doklad k žádné odměně nepatří). Sedí jen
 * odchozí platba v Kč přesně na částku k výplatě, a jen dokud na schválenou
 * odměnu nic neodešlo a doklad není stornovaný.
 *
 * Doklad z Už vyplaceno se nehlídá: zaplacená už odměna je a platba za něj může
 * být za víc zakázek.
 *
 * Pro ruční párování v Bance, v transakci, která pohyb `t` ({ type, currency,
 * amount }) napřed zamkla. Doklad zamkne sama.
 */
export async function nesediSOdmenou(tx, { receiptId = null, invoiceId = null }, t) {
  const [doklad] = invoiceId === null
    ? await tx`SELECT status FROM receipts WHERE id = ${receiptId} FOR UPDATE`
    : await tx`SELECT status FROM accounting_invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const [odm] = await tx`
    SELECT odm.public_id, (odm.k_vyplate = ${t.amount} AND ${kVyplaceniSql(tx)}) AS sedi
      FROM pletarky_odmeny odm
     WHERE ${invoiceId === null ? tx`odm.receipt_id = ${receiptId}` : tx`odm.invoice_id = ${invoiceId}`} AND odm.druh <> 'drive'
  `;
  if (!odm) return null;
  return odm.sedi && t.type === 'debit' && t.currency === 'CZK' && doklad.status !== 'Storno' ? null : odm.public_id;
}

/**
 * Zrušené párování u faktury odměny, vyúčtování i přiřazené: pohyb `txId` se od
 * ní odpojí a faktura je zase nezaplacená, odměna se tím vrátí k výplatě.
 * Vyúčtování zrušené odměny je zase Storno. Zaplacená jinak (zapsatPlatbu())
 * zaplacená zůstane a fakturu, kterou platí jiný pohyb, nemění vůbec.
 *
 * Vrací false, když faktura k odměně nepatří nebo je z Už vyplaceno: pro tu platí
 * totéž co pro ostatní faktury. V transakci, která pohyb napřed zamkla.
 */
export async function odpojPlatbuOdFaktury(tx, invoiceId, txId) {
  await tx`SELECT 1 FROM accounting_invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const [odm] = await tx`
    SELECT stav, vyplaceno_dne FROM pletarky_odmeny WHERE invoice_id = ${invoiceId} AND druh <> 'drive'
  `;
  if (!odm) return false;
  // Platba, která přišla přesně při rušení odměny, stornované vyúčtování zaplatila (src/banka.js): vrátí se na Storno.
  const stav = odm.stav === 'storno' ? 'Storno' : 'Nezaplacena';
  await tx`
    UPDATE accounting_invoices
       SET bank_transaction_id = NULL, modified_at = NOW() ${odm.vyplaceno_dne === null ? tx`, status = ${stav}, paid_date = NULL` : tx``}
     WHERE id = ${invoiceId} AND COALESCE(bank_transaction_id, ${txId}) = ${txId}
  `;
  return true;
}

// ── Zrušení ────────────────────────────────────────────────────

/** Dostala už doklad e-mailem? I když pošta neodpověděla nebo pokus skončil bez výsledku: mohl odejít. Bere odeslano_at, chyba a pokusu. */
export const dokladOdesel = (odm) => odm.odeslano_at !== null || odm.chyba.startsWith(NEJISTE) || (odm.pokusu > 0 && odm.chyba === '');

/**
 * Zruší odměnu, zakázka se vrátí mezi čekající na schválení.
 *
 *   • náš doklad: jen nezaplacený. Účtenka nebo vyúčtování dostane Storno
 *     a zůstane u zrušené odměny. Když pletařce doklad odešel, dostane e-mail;
 *   • vlastní faktura: jen nezaplacená. Od odměny se odpojí, jinak se nemění;
 *   • Už vyplaceno a bez odměny: vždycky, doklad se jen odpojí.
 *
 * Důvod je povinný. Vrací { ok: true, id, bezeZmeny, email } (email: odešel?
 * null = neposílá se; druhé klepnutí je bezeZmeny), k tomu bezRegistrace: true,
 * když pletařka registraci zrušila nebo zakázka už není a nový doklad k ní
 * vystavit nejde. Nebo { chyba: 'nenalezeno' }
 * | { chyba: 'bezi' } (doklad se jí zrovna posílá, zpráva o zrušení by ho předběhla)
 * | { chyba: 'neplatna-data', chyby: { duvod } }
 * | { chyba: 'konflikt', duvod: 'zaplacena' (pohyb v bance) | 'zaplacena-jinak' }.
 */
export async function zrusitOdmenu(sql, {
  id, duvod, uzivatelId = null, now = new Date(), posli = sendEmailPletarce, znacka = znackaProPletarky, log = null,
} = {}) {
  const proc = prectiDuvod(duvod);
  const krok = await podZamkemOdmeny(sql, id, async (tx, odm) => {
    if (odm.stav === 'storno') return { ok: true, odm, bezeZmeny: true };
    const nas = NASE_DOKLADY.includes(odm.druh);
    if (nas || odm.druh === 'faktura') {
      if (odm.vBance) return { chyba: 'konflikt', duvod: 'zaplacena' };
      if (odm.zaplaceno) return { chyba: 'konflikt', duvod: 'zaplacena-jinak' };
      if (odm.bezi) return { chyba: 'bezi' };
    }
    if (proc.chyba) return { chyba: 'neplatna-data', chyby: { duvod: proc.chyba } };
    await tx`
      UPDATE pletarky_odmeny
         SET stav = 'storno', zrusil = ${uzivatelId}, zruseno_at = ${now}, duvod_zruseni = ${proc.hodnota}
             ${nas ? tx`` : tx`, receipt_id = NULL, invoice_id = NULL`}
       WHERE id = ${odm.id}
    `;
    if (nas && odm.receipt_id) await tx`UPDATE receipts SET status = 'Storno', updated_at = NOW() WHERE id = ${odm.receipt_id}`;
    if (nas && odm.invoice_id) await tx`UPDATE accounting_invoices SET status = 'Storno', modified_at = NOW() WHERE id = ${odm.invoice_id}`;
    if (odm.maPoptavku) {
      const doklad = odm.cislo ? `, doklad ${odm.cislo}` : '';
      await zapisKOdmene(tx, odm, odm.id, odm.stav === 'neni' ? 'Zakázka zase čeká na odměnu' : `Odměna zrušená${doklad}`, 'storno', uzivatelId);
    }
    return { ok: true, odm, bezeZmeny: false, napsat: nas && dokladOdesel(odm) };
  });
  if (krok.chyba) return krok;
  const { odm, bezeZmeny, napsat } = krok;
  if (!bezeZmeny) log?.info?.({ odmena: Number(odm.id), druh: odm.druh, userId: uzivatelId }, 'Odměna pletařky zrušená');
  const chyba = napsat && await posliEmail(sql, odm, ({ brand }) => emailZrusenehoDokladu({ brand, cislo: odm.cislo }), { posli, znacka });
  if (chyba) log?.warn?.({ odmena: Number(odm.id), chyba }, 'E-mail o zrušeném dokladu pletařce neodešel');
  return { ok: true, id: Number(odm.id), bezeZmeny, email: napsat ? !chyba : null, ...(odm.bezRegistrace ? { bezRegistrace: true } : {}) };
}

// ── Mazání a návrat zakázky ────────────────────────────────────

/**
 * Čeká u pletařky (pletarkaId) nebo u poptávky (poptavkaId) odměna na vyřízení?
 * Má na ni nárok (narokNaOdmenu()) a nikdo o ní nerozhodl, nebo je schválená
 * a nezaplacená. Do té doby profil ani poptávka smazat nejde. Platí i u e-shopu,
 * který výrobní kroky vypnul: dluh tím nezmizí.
 */
export async function maNevyrizenouOdmenu(sql, { pletarkaId = null, poptavkaId = null }) {
  const [sloupec, id] = pletarkaId === null ? ['poptavka_id', String(poptavkaId)] : ['pletarka_id', String(pletarkaId)];
  const [nezaplacena] = await sql`SELECT 1 FROM pletarky_odmeny odm WHERE odm.${sql(sloupec)} = ${id} AND ${kVyplaceniSql(sql)} LIMIT 1`;
  if (nezaplacena) return true;
  const osloveni = await sql`SELECT id FROM poptavky_pletarky WHERE ${sql(sloupec)} = ${id} AND stav IN ('vybrana', 'zrusena')`;
  if (!osloveni.length) return false;
  const zakazky = await nactiZakazky(sql, { osloveniIds: osloveni.map((o) => o.id), iVypnute: true });
  return zakazky.some((z) => !z.odmena && narokNaOdmenu(z) !== null);
}

/** Je mezi platnými doklady pletařky, i zaplacenými, takový, ke kterému ještě nevzniklo PDF? Vlastní faktury se to netýká. */
export async function chybiPdfDokladu(sql, pletarkaId) {
  const [r] = await sql`
    SELECT 1 FROM pletarky_odmeny odm
      LEFT JOIN receipts u ON u.id = odm.receipt_id
      LEFT JOIN accounting_invoices f ON f.id = odm.invoice_id
     WHERE odm.pletarka_id = ${String(pletarkaId)} AND odm.stav = 'schvalena' AND odm.druh = ANY(${NASE_DOKLADY})
       AND COALESCE(u.attachment_path, f.attachment_path, '') = ''
     LIMIT 1
  `;
  return Boolean(r);
}

/**
 * Zakázka se vrátila téže pletařce a dokončí ji: „bez odměny“ u ní přestane
 * platit a připomínky k odměně začnou znovu. Volat v transakci, která drží
 * poptávku a oslovení. Schválená odměna návratu brání (vratitZakazku()).
 */
export async function zakazkaPokracuje(tx, z, { uzivatelId = null, now = new Date() } = {}) {
  await zapomenPripominkyOdmeny(tx, z.osloveni_id);
  const [neni] = await tx`
    UPDATE pletarky_odmeny SET stav = 'storno', zrusil = ${uzivatelId}, zruseno_at = ${now}, duvod_zruseni = 'Zakázka vrácená téže pletařce'
     WHERE osloveni_id = ${z.osloveni_id} AND stav = 'neni' RETURNING id
  `;
  if (neni) await zapisKOdmene(tx, z, neni.id, 'Zakázka je zase s odměnou', 'storno', uzivatelId);
}

// ── PDF a e-mail ───────────────────────────────────────────────

/**
 * Pošle pletařce e-mail na dnešní adresu jejího účtu. `r` = { shop_id, contact_id },
 * slozit({ brand, email, penezenka }) dá předmět, HTML a co jde s nimi; penezenka
 * = adresa Peněženky v účtu, nebo ''. Vrací text chyby, nebo '' (odešel). Nevyhodí.
 */
async function posliEmail(sql, r, slozit, { posli, znacka }) {
  try {
    const { brand, duvod } = await znacka(r.shop_id);
    if (duvod) return 'e-shop nemá vyplněnou identitu e-mailů';
    const [kontakt] = await sql`SELECT email FROM crm_contacts WHERE id = ${r.contact_id}`;
    if (!kontakt?.email) return 'pletařka nemá e-mail';
    const nastaveni = await nastaveniPoptavek(sql, r.shop_id);
    const penezenka = nastaveni.vyrobni_kroky ? nastaveni.penezenka_odkaz : '';
    await posli({ brand, to: kontakt.email, ...slozit({ brand, email: kontakt.email, penezenka }) });
    return '';
  } catch (err) {
    return jeNejiste(err) ? NEJISTE : textChyby(err);
  }
}

/** Podklady pro renderOdmenaPdf(): všechno z řádku odměny, jen objednatel a jméno schvalujícího jsou dnešní. */
async function podkladyPdf(sql, odm) {
  const [issuer = {}] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const [kdo] = await sql`SELECT first_name, last_name, email FROM users WHERE id = ${odm.schvalil}`;
  const jmeno = [kdo?.first_name, kdo?.last_name].filter(Boolean).join(' ') || kdo?.email || 'One SEIL';
  const { hodina, minuta } = prazskyCas(odm.schvaleno_at);
  return {
    issuer, odmena: odm, smlouva: odm.prijemce.smlouva, ucetKonec: konecUctu(ctiUcet(odm.prijemce.ucet)),
    schvalil: `${jmeno}, ${ceskeDatum(prazskeDatum(odm.schvaleno_at))} v ${hodina}:${String(minuta).padStart(2, '0')}`,
  };
}

/** Pod jakým jménem PDF dokladu přijde e-mailem a stáhne se z Peněženky. */
export const nazevPdf = ({ druh, cislo }) => `${druh === 'doklad' ? 'Doklad-o-odmene' : 'Vyuctovani'}-${cislo}.pdf`;

/** Jméno souboru s PDF dokladu, nebo undefined / null (ještě není). */
const souborPdf = async (sql, odm) => (odm.receipt_id !== null
  ? await sql`SELECT attachment_path FROM receipts WHERE id = ${odm.receipt_id}`
  : await sql`SELECT attachment_path FROM accounting_invoices WHERE id = ${odm.invoice_id}`)[0]?.attachment_path;

/** Uložené PDF dokladu, nebo null (ještě není, nebo soubor na disku chybí). */
async function uloznePdf(sql, odm) {
  const soubor = await souborPdf(sql, odm);
  return soubor && !attachmentMissing(soubor) ? readFile(path.join(MEDIA_DIR, soubor)) : null;
}

/**
 * Uloží PDF jako přílohu dokladu, jen dokud odměna platí a zábor je náš
 * (`obnova`: i u zrušené). Jinak soubor smaže a vrátí false.
 */
async function ulozPdf(sql, odm, pdf, { obnova = false, log }) {
  const soubor = await saveAttachment(pdf, 'application/pdf', `odmena-${odm.cislo}`, { log });
  const priloha = { attachment_path: soubor.filename, attachment_mime: soubor.mime, attachment_size: soubor.size };
  let zapsano = false;
  try {
    zapsano = await sql.begin(async (tx) => {
      const [plati] = await tx`
        SELECT 1 FROM pletarky_odmeny
         WHERE id = ${odm.id} AND (stav = 'schvalena' OR ${obnova}::boolean) AND pokus_at = ${odm.zabor}::text::timestamptz FOR UPDATE
      `;
      if (!plati) return false;
      if (odm.receipt_id !== null) await tx`UPDATE receipts SET ${tx({ ...priloha, updated_at: new Date() })} WHERE id = ${odm.receipt_id}`;
      else await tx`UPDATE accounting_invoices SET ${tx({ ...priloha, modified_at: new Date() })} WHERE id = ${odm.invoice_id}`;
      return true;
    });
  } finally {
    if (!zapsano) await deleteAttachment(soubor.filename);
  }
  return zapsano;
}

/** Odměna pro PDF a e-mail (alias odm), se záborem z téhož příkazu. */
const sloupceDokladu = (sql) => sql`
  odm.id, odm.shop_id, odm.contact_id, odm.pletarka_id, odm.poptavka_id, odm.osloveni_id, odm.poptavka_cislo, odm.druh, odm.cislo, odm.vs, odm.castka,
  odm.k_vyplate, odm.predmet, odm.prijemce, odm.schvalil, odm.schvaleno_at, odm.predano::text AS predano, odm.vystaveno::text AS vystaveno,
  odm.splatnost::text AS splatnost, odm.receipt_id, odm.invoice_id, odm.pokus_at::text AS zabor`;

/**
 * Vytvoří znovu PDF, které zmizelo z disku, u dokladu, který už odešel nebo je
 * zrušený. E-mail neposílá. Objednatele a jméno schvalujícího bere dnešní, proto
 * to zapíše do historie. Vrací výsledek dokoncitDoklad(), nebo null: není co obnovit.
 */
async function obnovPdf(sql, id, { pdf, uzivatelId, log }) {
  const [odm] = await sql`
    UPDATE pletarky_odmeny odm SET pokus_at = clock_timestamp()
     WHERE odm.id = ${id} AND odm.druh = ANY(${NASE_DOKLADY}) AND (odm.odeslano_at IS NOT NULL OR odm.stav = 'storno')
    RETURNING ${sloupceDokladu(sql)}
  `;
  if (!odm || !attachmentMissing(await souborPdf(sql, odm))) return null;
  try {
    const vytvor = pdf ?? (await import('./pdf.js')).renderOdmenaPdf;
    const ulozeno = await ulozPdf(sql, odm, Buffer.from(await vytvor(await podkladyPdf(sql, odm))), { obnova: true, log });
    if (!ulozeno) return { chyba: 'bezi' }; // mezitím ho začal tvořit někdo jiný
  } catch (err) {
    log?.error?.({ odmena: id, chyba: err?.code || err?.name }, 'PDF dokladu o odměně se nepodařilo vytvořit');
    return { chyba: 'neodeslano', text: 'PDF se nepodařilo vytvořit' };
  }
  const [poptavka] = await sql`SELECT 1 FROM poptavky WHERE id = ${odm.poptavka_id}`;
  if (poptavka) await zapisKOdmene(sql, odm, id, `PDF dokladu ${odm.cislo} vytvořené znovu`, 'pdf-znovu', uzivatelId);
  log?.info?.({ odmena: id, userId: uzivatelId }, 'PDF dokladu o odměně vytvořené znovu');
  return { ok: true, bezeZmeny: false };
}

/** Proč dokončení nezačalo: hotový doklad je v pořádku, jinak chyba. Pokus bez výsledku (spadlý proces) mohl e-mail odeslat. */
async function procNejdeDokoncit(sql, id) {
  const [o] = await sql`
    SELECT odeslano_at, chyba, (chyba = '' AND pokus_at > NOW() - ${ZABOR_PLATI}::interval) IS TRUE AS bezi
      FROM pletarky_odmeny WHERE id = ${id} AND stav = 'schvalena' AND druh = ANY(${NASE_DOKLADY})
  `;
  if (!o) return { chyba: 'nenalezeno' };
  if (o.odeslano_at) return { ok: true, bezeZmeny: true };
  return o.bezi ? { chyba: 'bezi' } : { chyba: 'neodeslano', text: o.chyba || NEJISTE };
}

/**
 * Dokončí doklad, který vystavil systém: vytvoří PDF, uloží ho jako přílohu
 * účtenky nebo faktury a pošle ho pletařce e-mailem. Volá ho obrazovka hned po
 * schválení a znovu plánovač, když se něco nepovede.
 *
 * Každý krok jde zopakovat a nic se nezdvojí. Odměnu si zabere na deset minut
 * (pokus_at), hotové PDF použije znovu a e-mail má klíč opakování z čísla
 * dokladu, otisku adresy a dne zaplacení. Když se odměna zaplatí po nejistém
 * pokusu, může tak přijít dvakrát, pokaždé s pravdivým zněním. Zkusí to nejvýš třikrát, potom jen `znovu: true`
 * („Zkusit znovu“), které počítá od začátku.
 *
 * U dokladu, který už odešel nebo je zrušený, `znovu: true` vytvoří PDF, které
 * zmizelo z disku, a e-mail neposílá (obnovPdf()). `uzivatelId` = kdo na to
 * klepl, do historie.
 *
 * Vrací { ok: true, bezeZmeny }, nebo { chyba: 'nenalezeno' } (není, je zrušená,
 * nebo doklad není náš) | { chyba: 'bezi' } | { chyba: 'neodeslano', text }.
 * Text chyby zůstane i u odměny (sloupec chyba), po pokusu bez výsledku je tam
 * prázdný. Jakmile e-mail odejít mohl, začíná textem NEJISTE, i když další pokus
 * skončil jinak; pozná to dokladOdesel(). Nevyhodí kvůli PDF ani poště.
 */
export async function dokoncitDoklad(sql, id, {
  znovu = false, uzivatelId = null, pdf = null, posli = sendEmailPletarce, znacka = znackaProPletarky, log = null,
} = {}) {
  const oid = ciselneId(id);
  if (!oid) return { chyba: 'nenalezeno' };
  // Minulý pokus mohl e-mail odeslat (nejisty): ani když tenhle skončí jistou chybou, nesmí se na to zapomenout.
  const [odm] = await sql`
    UPDATE pletarky_odmeny odm SET pokus_at = clock_timestamp(), pokusu = ${znovu ? sql`1` : sql`odm.pokusu + 1`}, chyba = ''
      FROM (SELECT id, chyba, pokusu FROM pletarky_odmeny WHERE id = ${oid} FOR UPDATE) pred
     WHERE odm.id = pred.id AND odm.stav = 'schvalena' AND odm.druh = ANY(${NASE_DOKLADY}) AND odm.odeslano_at IS NULL
       AND (${znovu}::boolean OR odm.pokusu < ${MAX_POKUSU})
       AND (odm.pokus_at IS NULL OR odm.chyba <> '' OR odm.pokus_at <= NOW() - ${ZABOR_PLATI}::interval)
    RETURNING ${sloupceDokladu(sql)}, odm.pokusu, ${vyplacenoSql(sql)}::text AS zaplaceno,
              (starts_with(pred.chyba, ${NEJISTE}) OR (pred.chyba = '' AND pred.pokusu > 0)) AS nejisty
  `;
  if (!odm) return (znovu && await obnovPdf(sql, oid, { pdf, uzivatelId, log })) || procNejdeDokoncit(sql, oid);

  let chyba = '';
  let soubor = null;
  try {
    soubor = await uloznePdf(sql, odm);
    if (!soubor) {
      const vytvor = pdf ?? (await import('./pdf.js')).renderOdmenaPdf;
      soubor = Buffer.from(await vytvor(await podkladyPdf(sql, odm)));
      if (!await ulozPdf(sql, odm, soubor, { log })) return procNejdeDokoncit(sql, oid);
    }
  } catch (err) {
    chyba = 'PDF se nepodařilo vytvořit';
    log?.error?.({ odmena: oid, chyba: err?.code || err?.name }, 'PDF dokladu o odměně se nepodařilo vytvořit');
  }
  chyba ||= await posliEmail(sql, odm, ({ brand, email, penezenka }) => ({
    ...emailDokladu({
      brand, druh: odm.druh, cislo: odm.cislo, zakazka: odm.poptavka_cislo, kVyplate: Number(odm.k_vyplate), splatnost: odm.splatnost,
      ucetKonec: konecUctu(ctiUcet(odm.prijemce.ucet)), penezenka,
      zaplaceno: odm.zaplaceno,
    }),
    attachments: [{ filename: nazevPdf(odm), content: soubor.toString('base64') }],
    // Znění o zaplacené odměně má vlastní klíč: jiný obsah pod stejným klíčem by pošta odmítla.
    idempotencyKey: `odmena-${odm.cislo}-${otiskAdresy(email)}${odm.zaplaceno ? `-zaplaceno-${odm.zaplaceno}` : ''}`,
  }), { posli, znacka });

  if (chyba && odm.nejisty && chyba !== NEJISTE) chyba = `${NEJISTE}. Poslední pokus: ${chyba}`;

  await sql`
    UPDATE pletarky_odmeny SET chyba = ${chyba}, odeslano_at = CASE WHEN ${chyba === ''}::boolean THEN clock_timestamp() END
     WHERE id = ${oid} AND pokus_at = ${odm.zabor}::text::timestamptz AND odeslano_at IS NULL
  `;
  const zaznam = { odmena: oid, pokus: odm.pokusu };
  if (chyba) log?.warn?.({ ...zaznam, chyba }, 'Doklad o odměně pletařce neodešel');
  else log?.info?.(zaznam, 'Doklad o odměně pletařce odeslaný');
  return chyba ? { chyba: 'neodeslano', text: chyba } : { ok: true, bezeZmeny: false };
}

/**
 * Napíše pletařce, že se jí změnilo číslo účtu. Volá, kdo změnu uložil (API
 * i karta pletařky), jen když ulozUdaje() vrátí ucetZmenen. Vrací, jestli e-mail
 * odešel. Neopakuje se a nevyhodí.
 */
export async function posliZmenuUctu(sql, pletarkaId, { posli = sendEmailPletarce, znacka = znackaProPletarky, log = null } = {}) {
  const [p] = await sql`
    SELECT p.shop_id, p.contact_id, v.ucet,
           EXISTS (SELECT 1 FROM pletarky_odmeny odm
                    WHERE odm.contact_id = p.contact_id AND odm.shop_id = p.shop_id AND odm.stav = 'schvalena' AND ${vyplacenoSql(sql)} IS NULL) AS ma_doklad
      FROM pletarky p JOIN pletarky_vyplatni_udaje v ON v.pletarka_id = p.id WHERE p.id = ${String(pletarkaId)}
  `;
  const ucet = ctiUcet(p?.ucet);
  if (!ucet) return false;
  const chyba = await posliEmail(sql, p, ({ brand }) => emailZmenyUctu({ brand, ucetKonec: konecUctu(ucet), maDoklad: p.ma_doklad }), { posli, znacka });
  if (chyba) log?.warn?.({ pletarka: pletarkaId, chyba }, 'E-mail o změně účtu pletařce neodešel');
  return !chyba;
}

// ── Nesedí to ──────────────────────────────────────────────────

/**
 * Pletařka v účtu napsala, že v dokladu něco nesedí. Jen náš doklad, který
 * ještě není zaplacený. Nový text přepíše starý a je zase nevyřízený; tentýž
 * podruhé, dokud ho nikdo nevyřídil, nemění nic.
 *
 * Vrací { ok: true, bezeZmeny, id }, nebo { chyba: 'neplatna-data',
 * chyby: { text: 'povinne' | 'neplatne' | 'dlouhe' } } | { chyba: 'odmena-nenalezena' }
 * (i cizí, zrušená a s vlastní fakturou) | { chyba: 'odmena-vyplacena' }.
 */
export async function ulozNesouhlas(sql, { shopId, contactId, publicId, text, now = new Date(), log = null } = {}) {
  const napsano = textPole(text, { viceradkove: true });
  const [o] = await sql`
    SELECT id FROM pletarky_odmeny
     WHERE public_id = ${String(publicId ?? '')} AND contact_id = ${String(contactId ?? '')} AND shop_id = ${Number(shopId) || 0}
  `;
  const vysledek = await podZamkemOdmeny(sql, o?.id, async (tx, odm) => {
    if (odm.stav !== 'schvalena' || !NASE_DOKLADY.includes(odm.druh)) return { chyba: 'odmena-nenalezena' };
    if (odm.zaplaceno) return { chyba: 'odmena-vyplacena' };
    if (!napsano) return { chyba: 'neplatna-data', chyby: { text: napsano === null ? 'neplatne' : 'povinne' } };
    if (napsano.length > MAX_NESOUHLAS) return { chyba: 'neplatna-data', chyby: { text: 'dlouhe' } };
    if (odm.nesouhlas_at !== null && odm.nesouhlas_text === napsano) return { ok: true, id: Number(odm.id), bezeZmeny: true };
    await tx`UPDATE pletarky_odmeny SET nesouhlas_text = ${napsano}, nesouhlas_at = ${now} WHERE id = ${odm.id}`;
    if (odm.maPoptavku) await zapisKOdmene(tx, odm, odm.id, `Pletařka píše, že v dokladu ${odm.cislo} něco nesedí`, 'nesouhlas', null);
    return { ok: true, id: Number(odm.id), bezeZmeny: false };
  });
  if (vysledek.chyba === 'nenalezeno') return { chyba: 'odmena-nenalezena' };
  if (!vysledek.bezeZmeny) zapisDoLogu(log, vysledek, {}, 'Pletařka píše, že doklad nesedí');
  return vysledek;
}

/**
 * Obsluha se s pletařkou domluvila a doklad platí („Vyřízeno, doklad platí“).
 * Text zůstane. `videno` = nesouhlas z detailu odměny (nesouhlas_at jako text):
 * když pletařka mezitím napsala znovu, nevyřídí se nic. Bez něj se neporovnává.
 *
 * Vrací { ok: true, bezeZmeny, id }, nebo { chyba: 'nenalezeno' }
 * | { chyba: 'konflikt', duvod: 'nesouhlas' }.
 */
export async function vyriditNesouhlas(sql, { id, videno, uzivatelId = null, log = null } = {}) {
  const vysledek = await podZamkemOdmeny(sql, id, async (tx, odm) => {
    if (odm.nesouhlas === null) return { ok: true, id: Number(odm.id), bezeZmeny: true };
    if (videno !== undefined && videno !== odm.nesouhlas) return { chyba: 'konflikt', duvod: 'nesouhlas' };
    await tx`UPDATE pletarky_odmeny SET nesouhlas_at = NULL WHERE id = ${odm.id}`;
    if (odm.maPoptavku) await zapisKOdmene(tx, odm, odm.id, `Vyřízeno s pletařkou, doklad ${odm.cislo} platí`, 'nesouhlas-vyrizen', uzivatelId);
    return { ok: true, id: Number(odm.id), bezeZmeny: false };
  });
  if (!vysledek.bezeZmeny) zapisDoLogu(log, vysledek, { userId: uzivatelId }, 'Nesouhlas pletařky s dokladem vyřízený');
  return vysledek;
}

// ── Upozornění obsluze ─────────────────────────────────────────

/** Právo na Odměny pletařkám (src/access.js). Kdo ho nemá, upozornění o odměně nedostane. */
const PRAVO_ODMENY = 'ucetnictvi.odmeny-pletarek';

/**
 * Upozornění na odměnu: v nadpisu číslo zakázky, odkaz na odměnu, bez ní na její
 * schválení. `veta` je bez jména a částky, svítí i na zamčeném telefonu. Nevyhodí.
 */
async function upozorniNaOdmenu({ cislo, osloveniId, publicId = null }, veta, { push, log }) {
  try {
    const v = await push({ pravo: PRAVO_ODMENY, pref: 'nova_poptavka' }, {
      title: `Odměna pletařce – ${cislo}`, body: veta,
      url: `/ucetnictvi/odmeny-pletarek/${publicId ?? `schvalit/${osloveniId}`}`,
    });
    if (!v?.odeslano) log?.warn?.({ osloveni: Number(osloveniId), selhalo: v?.selhalo, duvod: v?.duvod }, 'Upozornění na odměnu pletařky neodešlo');
  } catch (err) {
    log?.error?.({ osloveni: Number(osloveniId), chyba: textChyby(err) }, 'Upozornění na odměnu pletařky selhalo');
  }
}

/** Upozorní, že pletařka napsala Nesedí to. Volá, kdo to uložil, když ulozNesouhlas() vrátí bezeZmeny: false. Nevyhodí. */
export async function oznamNesouhlas(sql, id, { push = sendPushOpravnenym, log = null } = {}) {
  try {
    const [odm] = await sql`SELECT public_id, osloveni_id, poptavka_cislo FROM pletarky_odmeny WHERE id = ${id}`;
    const veta = 'Pletařka píše, že v dokladu něco nesedí.';
    if (odm) await upozorniNaOdmenu({ cislo: odm.poptavka_cislo, osloveniId: odm.osloveni_id, publicId: odm.public_id }, veta, { push, log });
  } catch (err) {
    log?.error?.({ odmena: Number(id), chyba: textChyby(err) }, 'Upozornění na nesouhlas pletařky selhalo');
  }
}

// ── Plánovač ───────────────────────────────────────────────────

/** Kolik dnů předem připomenout splatnost. */
const PRED_SPLATNOSTI_DNU = 3;
/** Jak dlouho si pošta pamatuje klíč opakování (hodin). Potom by druhý stejný e-mail doručila. */
const KLIC_POSTY_HODIN = 24;
/** Doklad schválený před kratší dobou dokončuje obrazovka (minut). */
const SCHVALENI_MINUT = 2;

const pockej = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * Co už mělo být u odměny připomenuto, od nejdřívějšího: konce klíčů. Schválit
 * ode dne, kdy to jde, zaplatit tři dny před splatností a v den splatnosti,
 * i když ještě něco chybí. U hotové zakázky bez zapsaného předání jen to, že chybí.
 * Znění je vždycky to, co říká karta teď (krokOdmeny()).
 */
function pripominkyOdmeny(z, now) {
  const krok = krokOdmeny(z, { now });
  if (!krok || krok.kod === 'odmena-zaplacena') return [];
  if (krok.kod === 'odmena-predani') return ['predani'];
  const dnes = prazskeDatum(now);
  const splatnost = z.odmena?.splatnost ?? splatnostOdmeny(z);
  return [
    ...(z.odmena ? [] : ['schvalit']),
    ...(splatnost && dnes >= pridejDny(splatnost, -PRED_SPLATNOSTI_DNU) ? [`pred:${splatnost}`] : []),
    ...(splatnost && dnes >= splatnost ? [`den:${splatnost}`] : []),
  ];
}

/** Naše doklady, které se mají dokončit samy: [{ id }]. */
const najdiNedokoncene = (sql, { now, shopId }) => sql`
  SELECT id FROM pletarky_odmeny
   WHERE stav = 'schvalena' AND druh = ANY(${NASE_DOKLADY}) AND odeslano_at IS NULL AND pokusu < ${MAX_POKUSU}
     AND (pokus_at IS NULL OR chyba <> '' OR pokus_at <= NOW() - ${ZABOR_PLATI}::interval)
     AND schvaleno_at <= ${new Date(now.getTime() - SCHVALENI_MINUT * 60_000)}
     AND (pokusu = 0 OR schvaleno_at > ${new Date(now.getTime() - KLIC_POSTY_HODIN * 3_600_000)})
     ${shopId ? sql`AND shop_id = ${shopId}` : sql``}
   ORDER BY id
`;

/** Zakázky e-shopů s Peněženkou, u kterých odměna čeká na schválení nebo na platbu: řádky nactiZakazky(). */
async function najdiCekajici(sql, { shopId }) {
  const [penezenka] = await sql`SELECT 1 FROM shop_poptavky WHERE vyrobni_kroky AND penezenka_odkaz <> '' LIMIT 1`;
  if (!penezenka) return [];
  const kPlatbe = await sql`SELECT odm.osloveni_id AS id FROM pletarky_odmeny odm WHERE ${kVyplaceniSql(sql)} AND odm.osloveni_id IS NOT NULL ORDER BY odm.id`;
  const zakazky = [
    ...(await keSchvaleni(sql)).map((r) => r.z),
    ...(kPlatbe.length ? await nactiZakazky(sql, { osloveniIds: kPlatbe.map((o) => o.id) }) : []),
  ];
  return zakazky.filter((z) => z.penezenka_odkaz && (!shopId || z.shop_id === shopId));
}

let beziOdmeny = false;

/**
 * Jeden tik plánovače nad odměnami, volá ho startRozeslaniScheduler().
 *
 *   • Náš doklad, kterému chybí PDF nebo e-mail, dokončí (dokoncitDoklad()). Znovu
 *     ho zkouší jen KLIC_POSTY_HODIN od schválení: déle si pošta klíč opakování
 *     nepamatuje a po nejistém pokusu by e-mail doručila podruhé. Potom jen ručně.
 *   • Od 8 do 20 h u e-shopu s odkazem do Peněženky napíše pletařce, že chybí,
 *     kam odměnu poslat (zpravaUdaje()), a lidem, kteří odměny vyřizují,
 *     připomene, co je na řadě (pripominkyOdmeny()). Každé jednou; když se toho
 *     sejde víc najednou, odejde jedno upozornění s tím, co platí teď.
 *
 * Chyba jedné odměny jde do logu a další pokračují. Volby pro testy: now, shopId
 * (zúží výběr ve sdílené databázi), posli, znacka, sablony, pdf jako u ostatních,
 * push (sendPushOpravnenym), odstupMs a cekej (pauza mezi e-maily).
 */
export async function tikOdmen(log, {
  sql = getDb(), now = new Date(), shopId = null, posli = sendEmailPletarce, push = sendPushOpravnenym, znacka = znackaProPletarky,
  sablony = SABLONY_ZPRAV, pdf = null, odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  if (beziOdmeny) return;
  beziOdmeny = true;
  /** prace(radek) vrací, jestli šel e-mail. */
  const postupne = async (radky, prace, id) => {
    for (const [i, radek] of radky.entries()) {
      try {
        if (await prace(radek) && i < radky.length - 1) await cekej(odstupMs);
      } catch (err) {
        log?.error?.({ ...id(radek), chyba: textChyby(err) }, 'Odměnu pletařky nejde zpracovat');
      }
    }
  };
  try {
    await postupne(await najdiNedokoncene(sql, { now, shopId }), async ({ id }) => {
      await dokoncitDoklad(sql, id, { pdf, posli, znacka, log });
      return true;
    }, ({ id }) => ({ odmena: Number(id) }));

    if (!jeCasRozesilat(now)) return;
    const cekajici = (await najdiCekajici(sql, { shopId })).map((z) => ({ z, klice: pripominkyOdmeny(z, now).map((co) => klicPripominkyOdmeny(z.osloveni_id, co)) }));
    const poslane = await poslanePripominky(sql, cekajici.flatMap((c) => c.klice), { udalost: UDALOST_ODMENY });
    const kVyrizeni = cekajici.filter(({ z, klice }) => zpravaUdaje(z, { now }) || klice.some((klic) => !poslane.has(klic)));
    await postupne(kVyrizeni, (kandidat) => zpracujZakazku(sql, kandidat.z, {
      rozhodni: async (tx, z) => {
        const veta = krokOdmeny(z, { now })?.textPripominky;
        let nova = false;
        for (const co of pripominkyOdmeny(z, now)) {
          if (await zapisPripominku(tx, klicPripominkyOdmeny(z.osloveni_id, co), veta, { udalost: UDALOST_ODMENY })) nova = true;
        }
        return { zprava: zpravaUdaje(z, { now }), pripominka: nova && veta };
      },
      upozorni: (z, veta) => upozorniNaOdmenu({ cislo: z.cislo, osloveniId: z.osloveni_id, publicId: z.odmena?.public_id }, veta, { push, log }),
      posli, znacka, sablony, log,
    }), ({ z }) => ({ osloveni: z.osloveni_id }));
  } finally {
    beziOdmeny = false;
  }
}
