// Hotový kus: příze u pletařky, fotky, Mám upleteno a balík k zákazníkovi –
// jádro bez Fastify.
//
// ## Od příze k hotovému kusu
//
// Den příchodu příze (zapsatPrizi), fotky (pridatFotkuKusu, smazatFotkuKusu)
// a Mám upleteno (oznamitUpleteno) zapisuje pletařka v účtu e-shopu, nebo za ni
// obsluha na kartě poptávky, když píše e-mailem. Kdy to jde, řekne lzeHlasitPraci()
// v src/pletarky-postup.js. Obsluha pak kus vrátí k doplnění (vratitKDoplneni), nebo
// ho pošle zákazníkovi. Fotky jsou přílohy poptávky s osloveni_id: vidí je jen ta
// pletařka, která je nahrála, a obsluha.
//
// ## Balík k zákazníkovi
//
// Kus jede v balíku objednávky, když je zakázka na míru a zákazník ho chce domů
// (balikNeseKus v src/pletarky-postup.js, zakazkaPletarkySql v src/expedice.js).
// Po zaplacení, z expedice ani vyřízením se takový balík nepodá, kus ještě není
// upletený. Podá ho až poslatZakaznikovi(): tlačítko na kartě poptávky, ikona
// balíku na detailu objednávky a uložení poptávky se změnou stavu. Pletařka pak
// dostane číslo zásilky e-mailem (zpráva `kod` v src/pletarky-postup.js).
//
// U doručení Pletařce jde v balíku objednávky příze a u nabídky, která není na
// míru, zboží. Zásilku zákazníkovi tam založí člověk a zapíše její číslo.
//
// Opravy na kartě poptávky: zmenitVydejniMisto(), dokud balík nevznikl, protože
// mezi schválením a hotovým kusem uběhnou týdny a místo může zaniknout,
// a zapsatCisloZasilky(), když balík nevznikl, nebo je zrušený či vrácený.
//
// Kdy pletařka kus předala a kdy ho zákazník převzal, zapíše sledování zásilek
// (zapsatStavZasilky), nebo obsluha (zapsatPredani, zapsatPrevzeti).
//
// ## Zámky
//
// Poptávka (zamkniPoptavku) → balík objednávky (ZAMEK_BALIKU). Podání ho drží po
// celé volání webu, až 30 s, proto se na něj pod poptávkou nečeká: obsazený
// znamená, že se balík právě podává, a oprava neprojde. Podání samo (podejBalik)
// běží až po commitu a jeho chyba stav poptávky nevrací. Číslo zásilky zapisuje
// web i bez zámku, proto ho oprava přepíše, jen když je pořád takové, jaké ho četla.
//
// Oslovení, přílohy a objednávka se mění až pod poptávkou, takže počet fotek platí
// i při souběhu a Mám upleteno se nemine s Poslat zákazníkovi. Převod fotky trvá
// i sekundy a běží před transakcí: kontroly se dělají před ním i pod zámkem. Soubory
// se mažou až po commitu a jen ty, na které nic neukazuje. Když transakce skončí
// chybou, nejde poznat, jestli se zapsala, proto se nejdřív počká na zámek poptávky,
// který držela (uklidSoubor).
//
// Do logu a historie jen id, dny, čísla a kódy, nikdy jméno, e-mail, výdejní místo
// ani text, který obsluha pletařce napsala.

import { createHash, randomBytes } from 'node:crypto';
import { deleteAttachment, markMissingFiles, saveAttachment, volneSoubory } from './attachments.js';
import { ceskeDatum, prazskeDatum } from './prazsky-cas.js';
import { KATEGORIE_FOTEK_KUSU, popisStavu, posunStavu, radek, typSouboru, zapisUdalost } from './poptavky.js';
import { formatujCisloZasilky, normalizujCisloZasilky, zakazkaPletarkySql } from './expedice.js';
import { PREKAZKY_BALIKU, ZAMEK_BALIKU, podejBalik, textPrekazky, vysledekPodani } from './balik-po-zaplaceni.js';
import { jePrevzataDopravcem } from './packeta.js';
import { jeVerejneId } from './verejne-id.js';
import { TYPY_UKAZKY } from './pletarky.js';
import { UZAVRENE } from './pletarky-podminky.js';
import { textChyby, zamkniPoptavku } from './pletarky-rozeslani.js';
import { denZeVstupu } from './pletarky-dohoda.js';
import { poleTextu, zkontrolujTexty } from './pletarky-otazky.js';
import {
  AKCE_CISLO, FOTKY_KUSU, PRED_POSLANIM, VETA_BALIK_NEJISTY, balikNeseKus, cisloKusu, fotkyKusu, jeNaCeste, konecZakazky, lzeHlasitPraci,
  nactiZakazky, odeselDriv, podavaSeBalik, prekazkaKusu, prevzalDopravce, stitekPovinny, zpracujZakazky,
} from './pletarky-postup.js';
import { rozesliRozhodnuti, viditelneOsloveni, zakazkaDetailProApi } from './pletarky-zakazky.js';
import { prevedFotku } from './pletarky-fotky.js';
import { fotkaZTela, souborFotky } from './pletarky-reference.js';
import { doplnSmlouvu } from './pletarky-archiv.js';
import { oznamitNaCeste } from './pletarky-na-ceste.js';

const STORNO = 'Stornována';
const POSLAT = 'poslat_zakaznikovi';
const ODESLANA = 'odeslana_zakaznikovi';

const MAX_NAZEV_MISTA = 300;
/** Nejdelší text, co má pletařka ke kusu doplnit (znaky). */
export const MAX_DOPLNIT = 1000;

// ── Společné ───────────────────────────────────────────────────

/** Zamkne poptávku a přečte její zakázku: vybranou pletařku, nebo aspoň schválenou nabídku na míru. Jinak null. */
async function zamkniZakazku(tx, poptavkaId) {
  const p = await zamkniPoptavku(tx, poptavkaId);
  const [z] = p ? await nactiZakazky(tx, { poptavkaIds: [p.id], iNezaplacene: true }) : [];
  return z ?? null;
}

/** Totéž, ale jen když je vybraná pořád ta pletařka, kterou ukazovala stránka nebo účet. Jinak null. */
async function zamkniVybranou(tx, poptavkaId, osloveniId) {
  const z = await zamkniZakazku(tx, poptavkaId);
  return z?.osloveni_id && z.osloveni_id === Number(osloveniId) ? z : null;
}

/**
 * Zamkne poptávku a oslovení a přečte zakázku téhle pletařky, i když už skončila. Cizí
 * oslovení je null. Smazání profilu (src/pletarky.js) bere i zakázky, které skončily,
 * a poptávku nezamyká: bez zámku oslovení by se zapsalo do řádku, který zrovna zmizel.
 */
async function zamkniOsloveni(tx, poptavkaId, osloveniId) {
  const p = await zamkniPoptavku(tx, poptavkaId);
  if (!p) return null;
  await tx`SELECT 1 FROM poptavky_pletarky WHERE id = ${osloveniId} AND poptavka_id = ${p.id} FOR UPDATE`;
  const [z] = await nactiZakazky(tx, { osloveniIds: [osloveniId] });
  return z?.poptavka_id === p.id ? z : null;
}

/** Přepne zamčenou poptávku na `stav` a zapíše to do historie. */
async function prepniPoptavku(tx, z, stav, uzivatelId) {
  await tx`UPDATE poptavky SET stav = ${stav}, modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${z.poptavka_id}`;
  await zapisUdalost(tx, z.poptavka_id, 'stav', `Stav: ${popisStavu(z.stav_poptavky)} → ${popisStavu(stav)}`,
    { z: z.stav_poptavky, na: stav }, uzivatelId);
}

/**
 * Číslo, které pletařka už dostala, jí odejde znovu. Dřívější zpráva zůstane pod jiným
 * klíčem (číslo|id): kdyby nová neodešla, po výměně nebo s jiným číslem jí pořád musíme
 * říct, že tohle neplatí. Volat pod zámkem poptávky, zprávu potom pošle zpracujZakazky().
 */
export const zapomenCislo = (tx, z, cislo = cisloKusu(z)) => tx`
  UPDATE pletarky_zpravy SET klic = klic || '|' || id WHERE osloveni_id = ${z.osloveni_id} AND druh = 'kod' AND klic = ${cislo}
`;

/** Zakázka objednávky, která ji má z nabídky (řádek nactiZakazky(), i nezaplacená a bez vybrané pletařky), nebo null. */
export async function zakazkaObjednavky(sql, orderId) {
  const [z] = await nactiZakazky(sql, { orderId, iNezaplacene: true });
  return z ?? null;
}

/** Po commitu: co teď má odejít pletařce nebo obsluze, hned odejde. Zbytek dožene plánovač. Nevyhodí, změna už platí. */
async function pokracuj(sql, z, { zpracuj, log, ...volby }) {
  const dotaz = z.order_id ? { orderId: z.order_id } : z.osloveni_id ? { osloveniIds: [z.osloveni_id] } : null;
  try {
    if (dotaz) await zpracuj(sql, { ...dotaz, log, ...volby });
  } catch (err) {
    log?.error?.({ poptavka: z.poptavka_id, chyba: textChyby(err) }, 'Zakázku pletařky po změně nejde zpracovat');
  }
}

/** Dovětek události: kdo to zapsal. Bez uživatele pletařka sama v účtu. */
const kdoZapsal = (uzivatelId) => (uzivatelId === null ? '' : ', zapsala obsluha');

// ── Příze u pletařky ───────────────────────────────────────────

/**
 * Od kdy má pletařka zakázku (YYYY-MM-DD). Návrat zrušené zakázky den výběru přepíše, potom platí starší závazné potvrzení.
 * U zrušené je v rozhodnuto_at den zrušení: dřív, než zakázku nabídla, kus předat nemohla.
 */
const odVyberu = (z) => [z.stav === 'zrusena' ? z.odpoved_at : z.rozhodnuto_at, z.potvrzeno_at]
  .filter(Boolean).map((d) => prazskeDatum(d)).sort()[0] ?? '';

/** Od kdy mohla příze dorazit. Když smlouva slibuje den, odešla až po závazném potvrzení, jinak mohla už dřív. */
const prizeOd = (z) => (z.potvrzeni?.prizeDo ? prazskeDatum(z.potvrzeno_at) : odVyberu(z));

/** Zapisovaný den: { den } od `od` do dneška, null zápis ruší. Jinak { chyba: 'neplatne' }. */
function denDoDneska(dne, od, now) {
  if (dne === null) return { den: null };
  const den = denZeVstupu(dne);
  return den && den >= od && den <= prazskeDatum(now) ? { den } : { chyba: 'neplatne' };
}

/** Ukazovala stránka ten den, který je zapsaný teď? Bez `videno` se to nekontroluje. */
const sediDen = (videno, den) => videno === undefined || String(videno) === (den ?? '');

/**
 * Den, kdy příze dorazila k pletařce, z účtu nebo od obsluhy. O kolik je to
 * později, než jsme slíbili, o tolik se posune termín (platnaDohoda()). Poptávku,
 * která je ještě Objednaná, přepne na Příze odeslaná. Zrušený zápis ji nevrací:
 * příze na cestě může být dál.
 *
 * Parametry: osloveniId (vybraná), dne (YYYY-MM-DD, nejdřív den závazného
 * potvrzení, nejpozději dnešek; null zápis zruší), videno (den, který ukazovala
 * stránka obsluhy, '' = žádný), uzivatelId (null = pletařka), now, log, zpracuj
 * a volby zpracujZakazky().
 *
 * Vrací { ok: true, bezeZmeny, pozadi } nebo { chyba }: 'neplatne' (den nesedí),
 * 'zmenila-se' (zakázku už nemá, kus je upletený, nebo den mezitím zapsal někdo
 * jiný). `pozadi` = co teď má odejít: obsluha na to čeká, pletařka v účtu ne.
 */
export async function zapsatPrizi(sql, poptavkaId, {
  osloveniId, dne, videno, uzivatelId = null, now = new Date(), log = null, zpracuj = zpracujZakazky, ...volby
} = {}) {
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniVybranou(tx, poptavkaId, osloveniId);
    if (!z || !lzeHlasitPraci(z)) return { chyba: 'zmenila-se' };
    const { den, chyba } = denDoDneska(dne, prizeOd(z), now);
    if (chyba) return { chyba };
    const stav = den ? posunStavu(z.stav_poptavky, 'prize_odeslana') : z.stav_poptavky;
    if (den === z.prize_prijata_dne && stav === z.stav_poptavky) return { z, bezeZmeny: true };
    if (!sediDen(videno, z.prize_prijata_dne)) return { chyba: 'zmenila-se' };
    await tx`UPDATE poptavky_pletarky SET prize_prijata_dne = ${den} WHERE id = ${z.osloveni_id}`;
    await zapisUdalost(tx, z.poptavka_id, 'pletarky',
      `${den ? `Příze dorazila k pletařce ${ceskeDatum(den)}` : 'Den, kdy příze dorazila k pletařce, zrušený'}${kdoZapsal(uzivatelId)}`,
      { akce: 'prize-dorazila', pletarka_ids: [z.pletarka_id], dne: den, zapsala_obsluha: uzivatelId !== null }, uzivatelId);
    if (stav !== z.stav_poptavky) await prepniPoptavku(tx, z, stav, uzivatelId);
    return { z, den, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  const { z, den, bezeZmeny } = krok;
  if (bezeZmeny) return { ok: true, bezeZmeny, pozadi: Promise.resolve() };
  log?.info?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, dne: den, userId: uzivatelId }, 'Den příchodu příze k pletařce zapsán');
  const pozadi = pokracuj(sql, z, { zpracuj, now, log, ...volby });
  if (uzivatelId !== null) await pozadi;
  return { ok: true, bezeZmeny, pozadi };
}

// ── Fotky hotového kusu ────────────────────────────────────────

/** Náhodné jméno: fotka se nesmí dát uhodnout, i když ji vydává jen routa s kontrolou práva. */
const nazevSouboru = () => `poptavka-${randomBytes(8).toString('hex')}`;

/**
 * Smí k zakázce přibýt fotka toho druhu s tímhle otiskem? { uzJe: true } = mezi
 * fotkami téhož druhu už je, { poradi } = smí a kam patří, jinak { chyba }.
 * Jedna fotka smí být u kusu i u štítku.
 */
async function mistoProFotku(sql, z, druh, sha) {
  const { kategorie, nejvic } = FOTKY_KUSU[druh];
  const [f] = await sql`
    SELECT COUNT(*) FILTER (WHERE category = ${kategorie})::int AS pocet,
           COALESCE(BOOL_OR(category = ${kategorie} AND sha256 = ${sha}), FALSE) AS uz_je, COALESCE(MAX(sort_order) + 1, 0) AS poradi
      FROM attachments WHERE osloveni_id = ${z.osloveni_id}
  `;
  if (f.uz_je) return { uzJe: true };
  if (!lzeHlasitPraci(z)) return { chyba: 'zmenila-se' };
  return f.pocet >= nejvic ? { chyba: 'fotky-plno' } : { poradi: f.poradi };
}

/**
 * Soubor fotky po chybě transakce, která ji zapisovala nebo mazala. Spojení
 * mohlo spadnout až při potvrzení, takže nevíme, jestli se zapsala. Zámek
 * poptávky počká, až s ní databáze skončí, a soubor se smaže, jen když na něj nic
 * neukazuje. Když nejde ani to, zůstane: radši soubor navíc než fotka bez souboru.
 */
async function uklidSoubor(sql, poptavkaId, soubor, log) {
  try {
    const volne = await sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await zamkniPoptavku(tx, poptavkaId);
      return volneSoubory(tx, [soubor]);
    });
    for (const s of volne) await deleteAttachment(s);
  } catch (err) {
    log?.error?.({ poptavka: poptavkaId, soubor, chyba: textChyby(err) }, 'Soubor fotky kusu zůstal po chybě na disku');
  }
}

/**
 * Nová fotka hotového kusu nebo přišitého štítku, z účtu nebo od obsluhy. Na disk
 * jde nový JPEG bez metadat (prevedFotku()). Otisk je z přijatých dat: podle něj
 * se pozná druhé nahrání téže fotky, a to projde, i když už je plno nebo je kus
 * mezitím upletený. Jméno souboru z telefonu se neukládá, může nést osobní údaj.
 *
 * Parametry: osloveniId (vybraná), druh (klíč FOTKY_KUSU), buf, uzivatelId
 * (null = pletařka), log. `sharp` jde předat (test bez knihovny).
 *
 * Vrací { ok: true, nova } nebo { chyba }: 'neplatne' (druh), 'obrazek-nejde',
 * 'obrazky-nedostupne', 'fotky-plno', 'zmenila-se' (zakázku už nemá, nebo je kus
 * upletený).
 */
export async function pridatFotkuKusu(sql, poptavkaId, { osloveniId, druh, buf, uzivatelId = null, sharp, log = null } = {}) {
  if (!Object.hasOwn(FOTKY_KUSU, druh)) return { chyba: 'neplatne' };
  if (!TYPY_UKAZKY.includes(typSouboru(buf))) return { chyba: 'obrazek-nejde' };
  const sha = createHash('sha256').update(buf).digest('hex');
  const [ted] = await nactiZakazky(sql, { poptavkaIds: [poptavkaId] });
  if (!ted?.osloveni_id || ted.osloveni_id !== Number(osloveniId)) return { chyba: 'zmenila-se' };
  const predem = await mistoProFotku(sql, ted, druh, sha);
  if (predem.chyba) return predem;
  if (predem.uzJe) return { ok: true, nova: false };

  const prevod = await prevedFotku(buf, { sharp });
  if (prevod.chyba) return prevod;
  const soubor = await saveAttachment(prevod.buf, 'image/jpeg', nazevSouboru(), { archive: true, log });
  let v;
  try {
    v = await sql.begin(async (tx) => {
      const z = await zamkniVybranou(tx, poptavkaId, osloveniId);
      const misto = z ? await mistoProFotku(tx, z, druh, sha) : { chyba: 'zmenila-se' };
      if (misto.chyba) return misto;
      if (misto.uzJe) return { ok: true, nova: false };
      await tx`
        INSERT INTO attachments (path, original_name, mime, size, sha256, category, sort_order, poptavka_id, osloveni_id, uploaded_by)
        VALUES (${soubor.filename}, 'fotka.jpg', ${soubor.mime}, ${soubor.size}, ${sha}, ${FOTKY_KUSU[druh].kategorie}, ${misto.poradi},
                ${z.poptavka_id}, ${z.osloveni_id}, ${uzivatelId})
      `;
      return { ok: true, nova: true };
    });
  } catch (err) {
    await uklidSoubor(sql, ted.poptavka_id, soubor.filename, log);
    throw err;
  }
  if (!v.nova) await deleteAttachment(soubor.filename);
  else log?.info?.({ poptavka: ted.poptavka_id, osloveni: ted.osloveni_id, druh, userId: uzivatelId }, 'Fotka hotového kusu uložena');
  return v;
}

/**
 * Smazání fotky kusu nebo štítku, z účtu nebo obsluhou. Jde jen do Mám
 * upleteno a po vrácení k doplnění. `fotka` je veřejné ID přílohy, hledá se jen
 * u téhle zakázky.
 *
 * Vrací { ok: true } nebo { chyba: 'nenalezeno' | 'zmenila-se' }.
 */
export async function smazatFotkuKusu(sql, poptavkaId, { osloveniId, fotka, uzivatelId = null, log = null } = {}) {
  if (!jeVerejneId(fotka)) return { chyba: 'nenalezeno' };
  let soubor = null;
  let v;
  try {
    v = await sql.begin(async (tx) => {
      const z = await zamkniVybranou(tx, poptavkaId, osloveniId);
      if (!z) return { chyba: 'zmenila-se' };
      const [f] = await tx`SELECT id, path FROM attachments WHERE osloveni_id = ${z.osloveni_id} AND public_id = ${fotka}`;
      if (!f) return { chyba: 'nenalezeno' };
      if (!lzeHlasitPraci(z)) return { chyba: 'zmenila-se' };
      soubor = f.path;
      await tx`DELETE FROM attachments WHERE id = ${f.id}`;
      return { ok: true, z, volne: await volneSoubory(tx, [f.path]) };
    });
  } catch (err) {
    if (soubor) await uklidSoubor(sql, poptavkaId, soubor, log);
    throw err;
  }
  if (v.chyba) return v;
  for (const s of v.volne) await deleteAttachment(s);
  log?.info?.({ poptavka: v.z.poptavka_id, osloveni: v.z.osloveni_id, userId: uzivatelId }, 'Fotka hotového kusu smazána');
  return { ok: true };
}

// ── Mám upleteno, k doplnění ───────────────────────────────────

/**
 * Mám upleteno, z účtu nebo od obsluhy. Potřebuje aspoň jednu fotku kusu
 * a jednu přišitého štítku. Štítek jen od pletařky a jen když jsme jí ho slíbili
 * (stitekPovinny()): k zakázkám rozjetým dřív nešel. Obsluze přijde připomínka,
 * ať fotky zkontroluje. Druhé klepnutí nic nezmění.
 *
 * Parametry: osloveniId (vybraná), uzivatelId (null = pletařka), now, log,
 * zpracuj a volby zpracujZakazky().
 *
 * Vrací { ok: true, bezeZmeny, pozadi } nebo { chyba }: 'fotky-chybi',
 * 'zmenila-se' (zakázku už nemá, nebo kus smí k zákazníkovi i bez oznámení).
 */
export async function oznamitUpleteno(sql, poptavkaId, {
  osloveniId, uzivatelId = null, now = new Date(), log = null, zpracuj = zpracujZakazky, ...volby
} = {}) {
  const obsluha = uzivatelId !== null;
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniVybranou(tx, poptavkaId, osloveniId);
    if (z?.upleteno_at) return { z, bezeZmeny: true };
    if (!z || !lzeHlasitPraci(z)) return { chyba: 'zmenila-se' };
    const fotky = (await fotkyKusu(tx, [z.osloveni_id])).get(z.osloveni_id) ?? [];
    const kusu = fotky.filter((f) => f.druh === 'kus').length;
    const stitku = fotky.length - kusu;
    if (!kusu || (!stitku && !obsluha && stitekPovinny(z))) return { chyba: 'fotky-chybi' };
    await tx`UPDATE poptavky_pletarky SET upleteno_at = NOW(), doplnit_text = '' WHERE id = ${z.osloveni_id}`;
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', `Pletařka má upleteno (fotek kusu ${kusu}, štítku ${stitku})${kdoZapsal(uzivatelId)}`,
      { akce: 'upleteno', pletarka_ids: [z.pletarka_id], fotek_kusu: kusu, fotek_stitku: stitku, zapsala_obsluha: obsluha }, uzivatelId);
    return { z, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  const { z, bezeZmeny } = krok;
  if (bezeZmeny) return { ok: true, bezeZmeny, pozadi: Promise.resolve() };
  log?.info?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, userId: uzivatelId }, 'Pletařka má upleteno');
  const pozadi = pokracuj(sql, z, { zpracuj, now, log, ...volby });
  if (obsluha) await pozadi;
  return { ok: true, bezeZmeny, pozadi };
}

/**
 * Jde kus vrátit k doplnění? Po Mám upleteno (i podruhé, než pletařka odpoví)
 * a u Poslat zákazníkovi, dokud balík s kusem nemá číslo.
 */
export const lzeVratitKDoplneni = (z) => z.stav === 'vybrana' && !jeNaCeste(z) && (z.stav_poptavky === POSLAT
  ? !cisloKusu(z) : PRED_POSLANIM.includes(z.stav_poptavky) && Boolean(z.upleteno_at || z.doplnit_text));

/** Co o kusu ukazovala stránka, ze které ho obsluha vrací k doplnění: skryté pole formuláře (`videno`). */
export const videnyKus = (z) => `${videnaZakazka(z)}|${z.stav_poptavky}`;

/**
 * Obsluha na fotkách něco postrádá: vrátí kus pletařce k doplnění a napíše jí to.
 * Fotky zůstanou, může přidat další a znovu klepnout na Mám upleteno. Poptávku,
 * která už je Poslat zákazníkovi, vrátí na Příze odeslaná, jinak by nové
 * fotky nešly nahrát.
 *
 * Parametry: osloveniId (vybraná), text (1 až MAX_DOPLNIT znaků, kontroluje se jako
 * odpověď na dotaz), potvrzeno (nálezy v textu obsluha viděla), videno
 * (videnyKus() ze stránky, bez něj se nekontroluje), uzivatelId, now, log a volby
 * rozesliRozhodnuti() (posli, znacka).
 *
 * Vrací { ok: true, bezeZmeny, emaily: { odeslano, chyby } }, nebo { chyba }:
 * 'neplatna-data' (chyby: { text: 'povinne' | 'dlouhe' | 'neplatne' }), 'kontakt'
 * (pole) a 'zkontrolujte' (nalezy, navrh) ze zkontrolujTexty(), 'probiha' (balík se
 * právě podává), 'zmenila-se'. Týž text podruhé (dvojklik) nic nepošle.
 */
export async function vratitKDoplneni(sql, poptavkaId, {
  osloveniId, text, potvrzeno = false, videno, uzivatelId = null, now = new Date(), log = null, ...volby
} = {}) {
  const { hodnota, chyba } = poleTextu(text, MAX_DOPLNIT);
  if (chyba) return { chyba: 'neplatna-data', chyby: { text: chyba } };
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniVybranou(tx, poptavkaId, osloveniId);
    if (z && !z.upleteno_at && z.doplnit_text === hodnota && PRED_POSLANIM.includes(z.stav_poptavky)) return { z, bezeZmeny: true };
    if (!z || !lzeVratitKDoplneni(z) || (videno !== undefined && String(videno) !== videnyKus(z))) return { chyba: 'zmenila-se' };
    if (z.stav_poptavky === POSLAT && z.order_id && (podavaSeBalik(z, now) || !await zamkniBalik(tx, z.order_id))) return { chyba: 'probiha' };
    const [zakaznik] = await tx`SELECT jmeno, email, telefon, firma, ico FROM poptavky WHERE id = ${z.poptavka_id}`;
    const nalez = zkontrolujTexty({ text: hodnota }, [zakaznik], potvrzeno);
    if (nalez) return nalez;
    await tx`UPDATE poptavky_pletarky SET upleteno_at = NULL, doplnit_text = ${hodnota}, doplnit_at = NOW() WHERE id = ${z.osloveni_id}`;
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', 'Kus vrácený pletařce k doplnění',
      { akce: 'doplnit', pletarka_ids: [z.pletarka_id] }, uzivatelId);
    if (z.stav_poptavky === POSLAT) await prepniPoptavku(tx, z, 'prize_odeslana', uzivatelId);
    return { z, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  const { z, bezeZmeny } = krok;
  if (bezeZmeny) return { ok: true, bezeZmeny, emaily: { odeslano: 0, chyby: [] } };
  log?.info?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, userId: uzivatelId }, 'Kus vrácený pletařce k doplnění');
  const emaily = await rozesliRozhodnuti(sql, z.poptavka_id, [
    { osloveniId: z.osloveni_id, pletarkaId: z.pletarka_id, druh: 'doplnit', ocekavany: 'vybrana', doplnit: hodnota },
  ], { ...volby, log, uzivatelId });
  return { ok: true, bezeZmeny, emaily };
}

// ── Poslat zákazníkovi ─────────────────────────────────────────

/** Co o zakázce ukazovala stránka, na které obsluha klepne na Poslat zákazníkovi: skryté pole formuláře (`videno`). */
export const videnaZakazka = (z) => `${z.osloveni_id ?? ''}|${z.upleteno_at?.toISOString() ?? ''}${z.doplnit_text ? '|doplnit' : ''}`;

/**
 * Ptala se stránka na tu samou zakázku? Oznámení, že je upleteno, smělo mezitím
 * přijít, ne zmizet. Vrátit kus k doplnění mezitím nikdo nesměl.
 */
function sediVidene(z, videno) {
  const [osloveni, upleteno, doplnit] = String(videno).split('|');
  const [ted, hotovo, vraceny] = videnaZakazka(z).split('|');
  return osloveni === ted && (!upleteno || upleteno === hotovo) && (!vraceny || Boolean(doplnit));
}

/** Kdy zakázka na Poslat zákazníkovi nepřejde nikdy, ani výběrem stavu v úpravě poptávky: kód z PREKAZKY_BALIKU, nebo ''. */
export const prekazkaPoslani = (z) => (z.order_status === STORNO ? 'storno' : odeselDriv(z) ? 'odesel-driv' : '');

/**
 * Co brání tomu, aby poptávka přešla na Poslat zákazníkovi: kód z PREKAZKY_BALIKU, nebo ''.
 * `jenUpletene`: dokud pletařka neoznámí, že má upleteno, musí se poptávka přepnout sama.
 */
function prekazkaPosunu(z, { videno, jenUpletene = false } = {}) {
  if (UZAVRENE.includes(z.stav_poptavky)) return 'poptavka-uzavrena';
  if (videno !== undefined && !sediVidene(z, videno)) return 'zmenila-se';
  const prekazka = prekazkaPoslani(z);
  if (prekazka || z.stav_poptavky === POSLAT) return prekazka;
  return PRED_POSLANIM.includes(z.stav_poptavky) && (z.upleteno_at || !jenUpletene) ? '' : 'ceka-na-kus';
}

/** Jde poptávku přepnout na Poslat zákazníkovi? Pro tlačítko na kartě; týmž pravidlem rozhoduje poslatZakaznikovi(). */
export const lzePoslat = (z) => z.stav_poptavky !== POSLAT && !prekazkaPosunu(z);

const uzMa = (cislo) => vysledekPodani('uz-ma', { cislo: normalizujCisloZasilky(cislo), tracking: cislo });

/** podejBalik() pro člověka. Nevyhodí: stav poptávky už platí a balík jde podat znovu. */
async function podejRucne(sql, z, { podej, uzivatelId, nejistyPokus, log }) {
  try {
    return await podej(sql, log, z.order_id, {
      zdroj: 'rucne', cekat: true, uzivatelId, potvrzenyNejisty: nejistyPokus,
      // Než se dostane na řadu, mohl někdo kus vrátit k doplnění nebo pletařku vyměnit.
      jenKdyz: async (tx) => (await tx`SELECT 1 FROM poptavky WHERE id = ${z.poptavka_id} AND stav = ${POSLAT}`).length > 0,
    });
  } catch (err) {
    log?.error?.({ poptavka: z.poptavka_id, order: z.order_id, chyba: textChyby(err) }, 'Balík zákazníkovi se nepodařilo podat');
    return vysledekPodani('chyba', { kod: 'chyba-webu' });
  }
}

/**
 * Hotový kus smí k zákazníkovi. Poptávku ve stavu Objednaná nebo Příze odeslaná
 * přepne na Poslat zákazníkovi, po commitu podá balík objednávky a pletařce
 * pošle číslo zásilky. U poptávky, která už přepnutá je, balík jen zkusí podat
 * znovu. Číslo, které objednávka má a dopravce ho ještě nepřevzal, platí i pro
 * hotový kus a nic nového se nezakládá.
 *
 * `id` je poptávka. Volby:
 *   nejistyPokus – pořadí nejistého pokusu, před kterým stránka varovala
 *                  (podejBalik `potvrzenyNejisty`). Bez něj se po nejistém
 *                  výsledku balík nepodá;
 *   videno       – videnaZakazka() ze stránky. Když mezitím vybraná je jiná nebo
 *                  kus vrátili k doplnění, neudělá se nic ('zmenila-se');
 *   jenUpletene  – přepnout jen poptávku, u které pletařka oznámila, že má
 *                  upleteno (ikona na detailu objednávky);
 *   uzivatelId, log, now, podej, zpracuj a volby zpracujZakazky().
 *
 * Vrací totéž co podejBalik() a `posunuto` (přepnula se poptávka?). Když se
 * nepřepnula, je `prekazka`: 'zmenila-se' (i když pletařka vybraná už není),
 * 'poptavka-uzavrena', 'storno', 'odesel-driv' nebo 'ceka-na-kus'. Přepnula se,
 * ale zásilku musí založit člověk: 'bez-objednavky', 'jde-pletarce',
 * 'neni-zakazka', 'zasilka-zrusena' (zapsatCisloZasilky).
 */
export async function poslatZakaznikovi(sql, id, {
  uzivatelId = null, nejistyPokus = null, videno, jenUpletene = false, log = null, now = new Date(),
  podej = podejBalik, zpracuj = zpracujZakazky, ...volby
} = {}) {
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniZakazku(tx, id);
    if (!z) return { prekazka: 'zmenila-se' };
    const prekazka = prekazkaPosunu(z, { videno, jenUpletene });
    if (prekazka) return { z, prekazka };
    if (z.stav_poptavky === POSLAT) return { z, posunuto: false };
    await prepniPoptavku(tx, z, POSLAT, uzivatelId);
    await zapomenCislo(tx, z);
    return { z: { ...z, stav_poptavky: POSLAT }, posunuto: true };
  });
  const { z, posunuto = false } = krok;
  if (krok.prekazka) {
    const cislo = krok.prekazka === 'ceka-na-kus' ? cisloKusu(z) : '';
    return { ...(cislo ? uzMa(cislo) : vysledekPodani('prekazka', { prekazka: krok.prekazka })), posunuto };
  }

  const rucne = prekazkaKusu(z);
  const cislo = rucne && cisloKusu(z);
  const v = !rucne ? await podejRucne(sql, z, { podej, uzivatelId, nejistyPokus, log })
    : cislo ? uzMa(cislo) : vysledekPodani('prekazka', { prekazka: rucne });
  log?.info?.({
    poptavka: z.poptavka_id, order: z.order_id, posunuto, vysledek: v.vysledek, kod: v.kod || v.prekazka, userId: uzivatelId,
  }, 'Kus poslat zákazníkovi');
  await pokracuj(sql, z, { zpracuj, now, log, ...volby });
  return { ...v, posunuto };
}

/** Začátek otázky, než se balík zakázky podá. Zbytek (předchozí chyba a co s ní) dodá stavBalikuProDetail(). */
export const OTAZKA_PODANI = 'Založí se zásilka na jméno zákazníka. Je kus upletený?';

/** Totéž u ikony na detailu objednávky, dokud poptávka přepnutá není: přepne ji a pletařce hned odejde číslo. */
export const OTAZKA_PREPNUTI = 'Založí se zásilka na jméno zákazníka, poptávka se přepne na Poslat zákazníkovi a pletařka hned dostane číslo zásilky. Je kus upletený a zkontrolovaný?';

/**
 * Balík zakázky na míru na detailu objednávky: `balik` ze stavBalikuProDetail()
 * upravený podle poptávky. Beze změny bez zakázky, když v balíku kus nejede, po
 * stornu a s číslem, které není ze Zásilkovny: s ním se balík nepodá ani po
 * přepnutí. Ikona jde, až když je poptávka Poslat zákazníkovi, nebo pletařka
 * oznámila, že má upleteno, a má vlastní otázku. `cekaNaKus` je věta do řádku
 * Balík, že se podá, až se poptávka přepne; '' = přepnutá je, nebo už to říká `titulek`.
 */
export function balikZakazky(z, balik) {
  if (!z || !balikNeseKus(z) || balik.stav === 'stitek' || ['storno', 'neplatne-cislo'].includes(balik.prekazka)) return balik;
  const cekaNaKus = z.stav_poptavky !== POSLAT && !UZAVRENE.includes(z.stav_poptavky) ? PREKAZKY_BALIKU['ceka-na-kus'] : '';
  // Po nejistém výsledku radí detail podat balík ikonou, ta je tu ale vypnutá.
  const upozorneni = balik.upozorneni && VETA_BALIK_NEJISTY;
  if (balik.stav !== 'podat') return { ...balik, upozorneni, cekaNaKus };
  const prekazka = prekazkaPosunu(z, { jenUpletene: true });
  if (prekazka) {
    return {
      ...balik, stav: 'nelze', prekazka, titulek: textPrekazky(prekazka, z), upozorneni,
      otazka: '', nadpis: '', ano: '', adresa: '', nejistyPokus: '',
    };
  }
  return { ...balik, cekaNaKus, otazka: `${cekaNaKus ? OTAZKA_PREPNUTI : OTAZKA_PODANI}${balik.predchozi && ` ${balik.predchozi}`}` };
}

// ── Číslo zásilky ručně ────────────────────────────────────────

/**
 * Jde zapsat číslo zásilky ručně? 'nove', když ho zákazníkův balík nemá, 'oprava'
 * u čísla, které zapsala obsluha a dopravce o něm ještě neví (překlep), jinak ''.
 * V balíku objednávky kdykoli od schválení nabídky, jinak až s Poslat zákazníkovi:
 * pletařka číslo hned uvidí.
 */
export function lzeZapsatCislo(z) {
  if (UZAVRENE.includes(z.stav_poptavky) || z.order_status === STORNO) return '';
  const cislo = cisloKusu(z);
  const poslano = [POSLAT, ODESLANA].includes(z.stav_poptavky);
  if (!balikNeseKus(z)) {
    if (z.stav !== 'vybrana' || !poslano || z.doruceno_at) return '';
    return cislo ? 'oprava' : 'nove';
  }
  if (!poslano && !PRED_POSLANIM.includes(z.stav_poptavky)) return '';
  if (!cislo) return 'nove';
  return z.cislo_rucne && !prevzalDopravce(z) ? 'oprava' : '';
}

/** Vezme zámek balíku objednávky, jen když je volný (hlavička). Drží se do konce transakce. */
async function zamkniBalik(tx, orderId) {
  const [{ zamek }] = await tx`SELECT pg_try_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${orderId})) AS zamek`;
  return zamek;
}

/** Má to číslo jiná zásilka: jiná objednávka, štítek s přízí, nebo kus jiné zakázky? U kusu mimo balík objednávky i balík objednávky sám. */
async function maJinaZasilka(tx, z, cislo) {
  // Číslo objednávky je uložené, jak přišlo: s mezerami i bez písmene na začátku (normalizujCisloZasilky).
  const tvary = [cislo, ...(/^Z\d/.test(cislo) ? [cislo.slice(1)] : [])];
  const [{ ma }] = await tx`
    SELECT EXISTS (SELECT 1 FROM shop_orders o
                    WHERE o.tracking_number <> '' AND o.id IS DISTINCT FROM ${balikNeseKus(z) ? z.order_id : null}
                      AND upper(regexp_replace(o.tracking_number, '\\s+', '', 'g')) = ANY(${tvary}))
        OR EXISTS (SELECT 1 FROM pletarky_stitky t WHERE t.barcode = ANY(${tvary}) OR t.packet_id = ANY(${tvary}))
        OR EXISTS (SELECT 1 FROM poptavky_pletarky x WHERE x.zasilka_cislo = ${cislo} AND x.id IS DISTINCT FROM ${z.osloveni_id}) AS ma
  `;
  return ma;
}

/**
 * Obsluha zapíše číslo zásilky zákazníkovi, kterou založila sama. U zakázky na
 * míru je to číslo objednávky, i místo zrušené nebo vrácené zásilky: co o té
 * staré hlásil dopravce, se smaže a podání balíku je vyřízené. Jinak číslo patří
 * k oslovení (zasilka_cislo). Potom totéž co po podání: pletařka dostane e-mail,
 * jakmile je poptávka Poslat zákazníkovi.
 *
 * Parametry: cislo, uzivatelId, now, log, zpracuj a volby zpracujZakazky().
 *
 * Vrací { ok: true, bezeZmeny } nebo { chyba }: 'neplatne' (není to číslo
 * zásilky), 'neplati' (číslo zásilky, která už neplatí), 'obsazene' (má ho jiná
 * zásilka), 'probiha' (balík se právě podává), 'zmenila-se' (číslo mezitím je,
 * nebo ho zapsat nejde).
 */
export async function zapsatCisloZasilky(sql, poptavkaId, {
  cislo, uzivatelId = null, now = new Date(), log = null, zpracuj = zpracujZakazky, ...volby
} = {}) {
  const nove = normalizujCisloZasilky(cislo);
  // Přísněji než u čísel z webu a z Airtable: překlep nebo telefon by hned odešel pletařce.
  if (!/^Z\d{10}$/.test(nove)) return { chyba: 'neplatne' };
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniZakazku(tx, poptavkaId);
    if (z && normalizujCisloZasilky(cisloKusu(z)) === nove) return { z, bezeZmeny: true };
    if (!z || !lzeZapsatCislo(z)) return { chyba: 'zmenila-se' };
    const vBaliku = balikNeseKus(z);
    if (vBaliku && normalizujCisloZasilky(z.tracking_number) === nove) return { chyba: 'neplati' };
    if (await maJinaZasilka(tx, z, nove)) return { chyba: 'obsazene' };
    if (vBaliku) {
      if (podavaSeBalik(z, now) || !await zamkniBalik(tx, z.order_id)) return { chyba: 'probiha' };
      const [zapsano] = await tx`
        UPDATE shop_orders
           SET tracking_number = ${nove}, label_url = '', packet_status = '', packet_status_text = '', packet_status_at = NULL,
               packet_checked_at = NULL, doruceno_at = NULL, modified_at = NOW(), modified_by = ${uzivatelId}
         WHERE id = ${z.order_id} AND tracking_number = ${z.tracking_number}
        RETURNING id
      `;
      if (!zapsano) return { chyba: 'zmenila-se' };
      await tx`
        INSERT INTO podani_baliku (order_id, podano_at, zdroj, uzivatel_id) VALUES (${z.order_id}, NOW(), 'rucne', ${uzivatelId})
        ON CONFLICT (order_id) DO UPDATE
           SET kod = '', chyba = '', podano_at = EXCLUDED.podano_at, zdroj = EXCLUDED.zdroj, uzivatel_id = EXCLUDED.uzivatel_id
      `;
    } else {
      await tx`UPDATE poptavky_pletarky SET zasilka_cislo = ${nove} WHERE id = ${z.osloveni_id}`;
    }
    // Pletařka ho mohla dostat už dřív, před opravou na jiné: musí jí přijít jako poslední.
    await zapomenCislo(tx, z, nove);
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', `Číslo zásilky zákazníkovi zapsané ručně: ${formatujCisloZasilky(nove)}`,
      { akce: AKCE_CISLO, zasilka: nove, order_id: vBaliku ? z.order_id : null }, uzivatelId);
    return { z, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  const { z, bezeZmeny } = krok;
  log?.info?.({ poptavka: z.poptavka_id, order: z.order_id, zasilka: nove, bezeZmeny, userId: uzivatelId }, 'Číslo zásilky zákazníkovi zapsané ručně');
  if (!bezeZmeny) await pokracuj(sql, z, { zpracuj, now, log, ...volby });
  return { ok: true, bezeZmeny };
}

// ── Výdejní místo ──────────────────────────────────────────────

/** Jde změnit výdejní místo zákazníka? Jen dokud balík s kusem nevznikl a nepodává se. */
export const lzeZmenitMisto = (z, now = new Date()) => balikNeseKus(z) && z.order_status !== STORNO
  && [...PRED_POSLANIM, POSLAT].includes(z.stav_poptavky) && !(z.tracking_number ?? '').trim() && !podavaSeBalik(z, now);

/**
 * Obsluha změní výdejní místo, na které balík s hotovým kusem pojede. Zapíše se
 * k objednávce, web e-shopu ho bere odtud. Zákazníkovi se nic neposílá.
 *
 * Parametry: mistoId (jen číslice), mistoNazev, uzivatelId, now, log.
 *
 * Vrací { ok: true, bezeZmeny } nebo { chyba }: 'neplatne', 'probiha' (balík se
 * právě podává), 'zmenila-se' (balík mezitím vznikl, nebo už místo měnit nejde).
 */
export async function zmenitVydejniMisto(sql, poptavkaId, { mistoId, mistoNazev, uzivatelId = null, now = new Date(), log = null } = {}) {
  const misto = radek(mistoId);
  const nazev = radek(mistoNazev);
  if (!/^\d{1,12}$/.test(misto) || !nazev || nazev.length > MAX_NAZEV_MISTA) return { chyba: 'neplatne' };
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniZakazku(tx, poptavkaId);
    if (!z) return { chyba: 'zmenila-se' };
    if (balikNeseKus(z) && podavaSeBalik(z, now)) return { chyba: 'probiha' };
    if (!lzeZmenitMisto(z, now)) return { chyba: 'zmenila-se' };
    if (!await zamkniBalik(tx, z.order_id)) return { chyba: 'probiha' };
    const [o] = await tx`
      SELECT o.pickup_point_id = ${misto} AND o.pickup_point_name = ${nazev} AS stejne
        FROM shop_orders o WHERE o.id = ${z.order_id} AND btrim(o.tracking_number) = '' AND ${zakazkaPletarkySql(tx)}
         FOR NO KEY UPDATE OF o
    `;
    if (!o) return { chyba: 'zmenila-se' };
    if (o.stejne) return { z, bezeZmeny: true };
    await tx`
      UPDATE shop_orders SET pickup_point_id = ${misto}, pickup_point_name = ${nazev}, modified_at = NOW(), modified_by = ${uzivatelId}
       WHERE id = ${z.order_id}
    `;
    // Chyba, že výdejní místo chybí, už neplatí.
    await tx`UPDATE podani_baliku SET kod = '', chyba = '' WHERE order_id = ${z.order_id} AND kod = 'bez-vydejniho-mista'`;
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', 'Výdejní místo pro balík zákazníkovi změněné',
      { akce: 'vydejni-misto', order_id: z.order_id }, uzivatelId);
    return { z, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  const { z, bezeZmeny } = krok;
  log?.info?.({ poptavka: z.poptavka_id, order: z.order_id, bezeZmeny, userId: uzivatelId }, 'Výdejní místo pro balík zákazníkovi změněné');
  return { ok: true, bezeZmeny };
}

// ── Předání dopravci a převzetí ────────────────────────────────

/** Stavy poptávky, ve kterých kus může být v balíku. V dřívějších tam není, i když balík objednávky dopravce už má. */
const V_BALIKU = Object.freeze([POSLAT, ODESLANA]);

/** Pokračuje zakázka po předání dál? U hotové a u zrušené se jen zapíše den. */
const pokracujePredanim = (z) => z.stav === 'vybrana' && V_BALIKU.includes(z.stav_poptavky);

/**
 * Jde zapsat, kdy pletařka kus předala a kdy ho zákazník převzal? Podle těch dnů se
 * počítá odměna, proto i u hotové zakázky a u zrušené, když kus předala nebo dostala
 * číslo zásilky.
 */
export function lzeZapsatPredani(z) {
  if (z.stav !== 'zrusena') return pokracujePredanim(z) || (z.stav === 'vybrana' && z.stav_poptavky === 'hotova');
  const { kod, predano } = konecZakazky(z);
  return kod || predano;
}

/** Okamžik k zapsanému dni: dnešek teď, dřívější den v poledne, ať je to v Praze pořád on. */
const okamzik = (den, now) => (den === prazskeDatum(now) ? now : new Date(`${den}T12:00:00Z`));

const PREDANI = Object.freeze({ sloupec: 'predano_at', akce: 'predano', zapsano: 'Kus předaný dopravci', zruseno: 'Den předání kusu zrušený' });
const PREVZETI = Object.freeze({ sloupec: 'doruceno_at', akce: 'prevzato', zapsano: 'Zákazník kus převzal', zruseno: 'Den převzetí kusu zákazníkem zrušený' });

/**
 * Zápis dne předání a převzetí obsluhou, jednoho nebo obou najednou: buď všechno, nebo nic.
 * `dny` = [{ co: PREDANI | PREVZETI, dne, videno }].
 */
async function zapsatDnyKusu(sql, poptavkaId, dny, {
  osloveniId, uzivatelId = null, now = new Date(), log = null, zpracuj = zpracujZakazky, ...volby
} = {}) {
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniOsloveni(tx, poptavkaId, osloveniId);
    if (!z || !lzeZapsatPredani(z)) return { chyba: 'zmenila-se' };
    const zapisy = dny.map(({ co, dne, videno }) => ({ co, videno, zapsany: prazskeDatum(z[co.sloupec]), ...denDoDneska(dne, odVyberu(z), now) }));
    const vadny = zapisy.find((d) => d.chyba);
    if (vadny) return { chyba: vadny.chyba };
    const stav = zapisy.some((d) => d.den) && pokracujePredanim(z) ? posunStavu(z.stav_poptavky, ODESLANA) : z.stav_poptavky;
    const meni = zapisy.filter((d) => d.den !== d.zapsany);
    if (!meni.length && stav === z.stav_poptavky) return { z, bezeZmeny: true };
    // Týž den nechá přesný čas od dopravce. Jeden den, který jen posune stav, se do historie zapíše taky.
    const zapsat = meni.length ? meni : zapisy;
    if (zapsat.some((d) => !sediDen(d.videno, d.zapsany))) return { chyba: 'zmenila-se' };
    const potom = { predano_at: prazskeDatum(z.predano_at), doruceno_at: prazskeDatum(z.doruceno_at), ...Object.fromEntries(zapisy.map((d) => [d.co.sloupec, d.den])) };
    if (zapsat.some((d) => d.den) && potom.predano_at && potom.doruceno_at && potom.doruceno_at < potom.predano_at) return { chyba: 'poradi' };
    if (meni.length) {
      await tx`UPDATE poptavky_pletarky SET ${tx(Object.fromEntries(meni.map((d) => [d.co.sloupec, d.den && okamzik(d.den, now)])))} WHERE id = ${z.osloveni_id}`;
      if (z.profil_smazan_at) await doplnSmlouvu(tx, z.osloveni_id);
    }
    for (const { co, den } of zapsat) {
      await zapisUdalost(tx, z.poptavka_id, 'pletarky', `${den ? `${co.zapsano} ${ceskeDatum(den)}` : co.zruseno}${kdoZapsal(uzivatelId)}`,
        { akce: co.akce, pletarka_ids: [z.pletarka_id], dne: den, zapsala_obsluha: uzivatelId !== null }, uzivatelId);
    }
    if (stav !== z.stav_poptavky) await prepniPoptavku(tx, z, stav, uzivatelId);
    return { z, zapsat, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  const { z, zapsat, bezeZmeny } = krok;
  if (bezeZmeny) return { ok: true, bezeZmeny };
  for (const { co, den } of zapsat) {
    log?.info?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, akce: co.akce, dne: den, userId: uzivatelId }, 'Den předání nebo převzetí kusu zapsán');
  }
  if (pokracujePredanim(z)) await pokracuj(sql, z, { zpracuj, now, log, ...volby });
  return { ok: true, bezeZmeny };
}

/**
 * Obsluha zapíše, kdy pletařka kus předala dopravci: u zásilky, kterou nesledujeme
 * (doručení Pletařce), nebo když sledování selže. Poptávka Poslat zákazníkovi
 * přejde na Odeslaná zákazníkovi, zrušený zápis ji nevrací. U hotové a u zrušené
 * zakázky se zapíše jen den: stav poptávky zůstane a nic se neposílá.
 *
 * Parametry: osloveniId (lzeZapsatPredani()), dne (YYYY-MM-DD od výběru po dnešek,
 * null zápis zruší), videno (den, který ukazovala stránka, '' = žádný), uzivatelId,
 * now, log, zpracuj a volby zpracujZakazky().
 *
 * Vrací { ok: true, bezeZmeny } nebo { chyba }: 'neplatne' (den nesedí), 'poradi'
 * (převzetí by bylo před předáním), 'zmenila-se'.
 */
export const zapsatPredani = (sql, poptavkaId, { dne, videno, ...volby } = {}) => zapsatDnyKusu(sql, poptavkaId, [{ co: PREDANI, dne, videno }], volby);

/** Totéž pro den, kdy zákazník kus převzal: od něj běží lhůta na odměnu. */
export const zapsatPrevzeti = (sql, poptavkaId, { dne, videno, ...volby } = {}) => zapsatDnyKusu(sql, poptavkaId, [{ co: PREVZETI, dne, videno }], volby);

/** Oba dny najednou, když je obsluha vyplní na kartě spolu: `predano` a `prevzato` = { dne, videno }. Zapíšou se oba, nebo žádný. */
export const zapsatObaDny = (sql, poptavkaId, { predano, prevzato, ...volby } = {}) => zapsatDnyKusu(sql, poptavkaId,
  [{ co: PREDANI, ...predano }, { co: PREVZETI, ...prevzato }], volby);

/**
 * První hlášení dopravce o balíku `cislo`: doplní den, který ještě není, a zapíše ho
 * do historie. Podruhé nic: co obsluha potom opravila, smazala nebo vrátila, platí.
 * Vrací, jestli bylo první.
 */
async function zapsatOdDopravce(tx, z, { sloupec, akce, text, cislo, kdy }) {
  const detail = { akce, zasilka: cislo, od_dopravce: true };
  const [uz] = await tx`SELECT 1 FROM poptavky_udalosti WHERE poptavka_id = ${z.poptavka_id} AND detail @> ${tx.json(detail)} LIMIT 1`;
  if (uz) return false;
  if (z.osloveni_id && !z[sloupec]) await tx`UPDATE poptavky_pletarky SET ${tx({ [sloupec]: kdy })} WHERE id = ${z.osloveni_id}`;
  const dne = prazskeDatum(kdy);
  await zapisUdalost(tx, z.poptavka_id, 'pletarky', `${text} ${ceskeDatum(dne)}, hlásí Zásilkovna`,
    { ...detail, dne, pletarka_ids: z.osloveni_id ? [z.pletarka_id] : [] }, null);
  return true;
}

/**
 * Stav zásilky od dopravce u objednávky, v jejímž balíku kus jede (sledování
 * zásilek, src/sledovani-zasilek.js). Zapíše ho k objednávce a v téže transakci
 * k zakázce: první převzetí dopravcem jako předání, doručení jako převzetí
 * zákazníkem, a poptávku přepne na Odeslaná zákazníkovi. U každého čísla
 * zásilky jen jednou, zapsané časy nepřepíše. V dřívějším stavu, než je Poslat
 * zákazníkovi, kus v balíku není a k zakázce nepíše nic.
 *
 * `cislo` je číslo, na které se dopravce ptal: když ho mezitím někdo přepsal,
 * stav patří jiné zásilce a nezapíše se. Dokud balík jede, dostane zákazník jednou
 * e-mail, že je kus na cestě (`naCeste`, src/pletarky-na-ceste.js).
 * `stav` z fetchPacketStatus(), `zapis(sql,
 * id, stav, now)` zapíše stav k objednávce. Dál now, log, zpracuj a volby
 * zpracujZakazky(). Vrací, jestli se stav zapsal.
 */
export async function zapsatStavZasilky(sql, orderId, {
  cislo, stav, zapis, now = new Date(), log = null, zpracuj = zpracujZakazky, naCeste = oznamitNaCeste, ...volby
}) {
  const [n] = await sql`SELECT poptavka_id FROM nabidky WHERE shop_order_id = ${orderId} AND stav = 'schvalena' ORDER BY id DESC LIMIT 1`;
  const krok = await sql.begin(async (tx) => {
    const z = n ? await zamkniZakazku(tx, n.poptavka_id) : null;
    const nese = z?.order_id === orderId && balikNeseKus(z);
    const [o] = await tx`SELECT tracking_number FROM shop_orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
    if (normalizujCisloZasilky(o?.tracking_number) !== cislo) return { zapsano: false };
    const jede = nese && V_BALIKU.includes(z.stav_poptavky) && jePrevzataDopravcem(stav);
    if (jede) {
      const hlaseni = { cislo, kdy: stav.dateTime ?? now };
      const poprve = await zapsatOdDopravce(tx, z, { ...hlaseni, sloupec: 'predano_at', akce: 'predano', text: 'Kus předaný dopravci' });
      if (stav.codeText === 'delivered') await zapsatOdDopravce(tx, z, { ...hlaseni, sloupec: 'doruceno_at', akce: 'prevzato', text: 'Zákazník kus převzal' });
      const dal = posunStavu(z.stav_poptavky, ODESLANA);
      if (poprve && dal !== z.stav_poptavky) await prepniPoptavku(tx, z, dal, null);
    }
    // Cestu zpátky hlásí dopravce i běžným stavem s příznakem. K objednávce se ukládá jen kód.
    const vraciSe = stav.isReturning && jePrevzataDopravcem({ codeText: stav.codeText });
    await zapis(tx, orderId, vraciSe ? { ...stav, codeText: 'posted back' } : stav, now);
    return { zapsano: true, z: nese ? z : null, naCeste: jede && stav.codeText !== 'delivered' };
  });
  // Na pozadí: na poštu nečekají další dotazy na dopravce ani dobírky v dalším tiku.
  if (krok.z) void pokracuj(sql, krok.z, { zpracuj, now, log, ...volby });
  if (krok.naCeste) void naCeste(sql, { poptavkaId: krok.z.poptavka_id, orderId, cislo }, { log });
  return krok.zapsano;
}

// ── Karta poptávky ─────────────────────────────────────────────

/**
 * Hotový kus na kartě poptávky: fotky zakázky (řádky z fotkyKusu()) a co k ní
 * obsluha teď může zapsat. Co nejde, je null. Rozhodují táž pravidla jako u zápisů výš.
 *   kdy      – kdy pletařka oznámila, že má upleteno (Date);
 *   fotky    – [{ id (pro /doklady/priloha/:id), verejneId (pro smazání), druh, popis,
 *              missing }], `missing` = soubor chybí na disku;
 *   prize    – { den, od, do, slibeno }: den příchodu příze zapsaný teď (nebo null),
 *              odkdy dokdy jde zapsat, a který jsme pletařce slíbili (nebo null);
 *   upleteno – { kus, stitek }: kolik fotek se ještě vejde. Dokud jde zapsat upleteno,
 *              jde i smazat fotku;
 *   doplnit  – { videno, text }: skryté pole formuláře a co má doplnit teď ('' = nic);
 *   predano, prevzato – { den, od, do }: den předání dopravci a převzetí zákazníkem.
 */
export function kusNaKarte(z, fotky = [], { now = new Date() } = {}) {
  const dnes = prazskeDatum(now);
  const hlasit = lzeHlasitPraci(z);
  const vejdeSe = (druh) => FOTKY_KUSU[druh].nejvic - fotky.filter((f) => f.druh === druh).length;
  const denKusu = (kdy) => (lzeZapsatPredani(z) ? { den: prazskeDatum(kdy), od: odVyberu(z), do: dnes } : null);
  return {
    kdy: z.upleteno_at,
    fotky: markMissingFiles(fotky).map((f) => ({
      id: f.id, verejneId: f.public_id, druh: f.druh, popis: KATEGORIE_FOTEK_KUSU[FOTKY_KUSU[f.druh].kategorie], missing: f.missing,
    })),
    prize: hlasit ? { den: z.prize_prijata_dne, od: prizeOd(z), do: dnes, slibeno: z.potvrzeni?.prizeDo ?? null } : null,
    upleteno: hlasit ? { kus: vejdeSe('kus'), stitek: vejdeSe('stitek') } : null,
    doplnit: lzeVratitKDoplneni(z) ? { videno: videnyKus(z), text: z.doplnit_text } : null,
    predano: denKusu(z.predano_at),
    prevzato: denKusu(z.doruceno_at),
  };
}

// ── Účet pletařky v e-shopu ────────────────────────────────────

const objekt = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * Zápis z účtu: zakázku musí pletařka vidět (viditelneOsloveni()), potom
 * `zapis(poptavkaId, osloveniId)` a čerstvý detail. Vrací jeho výsledek
 * a `zakazka`, nebo { chyba } s kódem API. Co už udělat nejde, je zakazka-uzavrena.
 */
async function zUctu(sql, p, shopId, rid, { now }, zapis) {
  const r = await viditelneOsloveni(sql, p, shopId, rid);
  if (!r) return { chyba: 'zakazka-nenalezena' };
  const v = await zapis(r.poptavka_id, r.id);
  if (v.chyba) return v.chyba === 'zmenila-se' ? { chyba: 'zakazka-uzavrena' } : v;
  const zakazka = await zakazkaDetailProApi(sql, p, shopId, r.id, { now });
  return zakazka ? { ...v, zakazka } : { chyba: 'zakazka-nenalezena' };
}

/**
 * Příze dorazila (POST …/:rid/prize), tělo { dne: 'YYYY-MM-DD' | null }.
 * Vrací { ok: true, zakazka: detail } | { chyba: 'zakazka-nenalezena' | 'neplatna-data' (chyby) | 'zakazka-uzavrena' }.
 */
export const prizeZApi = (sql, p, shopId, rid, telo, { now = new Date(), log = null, ...volby } = {}) =>
  zUctu(sql, p, shopId, rid, { now }, async (poptavkaId, osloveniId) => {
    const v = await zapsatPrizi(sql, poptavkaId, { osloveniId, dne: objekt(telo).dne, now, log, ...volby });
    return v.chyba === 'neplatne' ? { chyba: 'neplatna-data', chyby: { dne: 'neplatne' } } : v;
  });

/**
 * Nová fotka (POST …/:rid/fotky), tělo { druh: 'kus' | 'stitek', obsahBase64 }.
 * Vrací { ok: true, nova, zakazka: detail } | { chyba: 'zakazka-nenalezena' | 'neplatna-data' (chyby) | 'prilis-velke'
 * | 'obrazek-nejde' | 'obrazky-nedostupne' | 'zakazka-uzavrena' | 'fotky-plno' }.
 */
export const fotkaZApi = (sql, p, shopId, rid, telo, { now = new Date(), log = null, sharp } = {}) =>
  zUctu(sql, p, shopId, rid, { now }, async (poptavkaId, osloveniId) => {
    const { druh } = objekt(telo);
    const vstup = fotkaZTela(telo);
    if (!Object.hasOwn(FOTKY_KUSU, druh)) return { chyba: 'neplatna-data', chyby: { druh: 'neplatne', ...vstup.chyby } };
    return vstup.chyba ? vstup : pridatFotkuKusu(sql, poptavkaId, { osloveniId, druh, buf: vstup.buf, sharp, log });
  });

/**
 * Smazání fotky (POST …/:rid/fotky/:fid/smazat).
 * Vrací { ok: true, zakazka: detail } | { chyba: 'zakazka-nenalezena' | 'nenalezeno' | 'zakazka-uzavrena' }.
 */
export const smazatFotkuZApi = (sql, p, shopId, rid, fid, { now = new Date(), log = null } = {}) =>
  zUctu(sql, p, shopId, rid, { now }, (poptavkaId, osloveniId) => smazatFotkuKusu(sql, poptavkaId, { osloveniId, fotka: fid, log }));

/**
 * Mám upleteno (POST …/:rid/upleteno).
 * Vrací { ok: true, zakazka: detail } | { chyba: 'zakazka-nenalezena' | 'zakazka-uzavrena' | 'fotky-chybi' }.
 */
export const upletenoZApi = (sql, p, shopId, rid, { now = new Date(), log = null, ...volby } = {}) =>
  zUctu(sql, p, shopId, rid, { now }, (poptavkaId, osloveniId) => oznamitUpleteno(sql, poptavkaId, { osloveniId, now, log, ...volby }));

/**
 * Soubor fotky (GET …/:rid/fotky/:fid) ze souborFotky(). Jen té, která zakázku má: po výměně
 * ani po zrušení už ho nedostane. Vrací { soubor } | { chyba: 'zakazka-nenalezena' | 'nenalezeno' }.
 */
export async function fotkaKusuProApi(sql, p, shopId, rid, fid, { nahled = false, sharp } = {}) {
  const r = await viditelneOsloveni(sql, p, shopId, rid);
  if (!r) return { chyba: 'zakazka-nenalezena' };
  if (r.stav !== 'vybrana' || !jeVerejneId(fid)) return { chyba: 'nenalezeno' };
  const [f] = await sql`SELECT path FROM attachments WHERE osloveni_id = ${r.id} AND public_id = ${fid}`;
  const soubor = f ? await souborFotky(f.path, { nahled, sharp }) : null;
  return soubor ? { soubor } : { chyba: 'nenalezeno' };
}
