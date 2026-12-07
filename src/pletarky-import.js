// Převzetí registrovaných pletařek Dílny Vlněnky z Airtable do CRM → Pletařky
// (plán A6).
//
// Jádro bez sítě: záznamy a ukázky práce dodá `zdroj`. V ostrém běhu ho
// postaví zdrojAirtable() nad klientem scripts/lib/airtable.js (skript
// scripts/import-pletarky-airtable.js), v testu tentýž klient s podvrženým
// fetch a fixture (test/pletarky-import.test.js).
//
// Pravidla převodu:
//  • Víc záznamů na jeden e-mail se sloučí do jednoho profilu. Základem je
//    nejnovější záznam, prázdná pole doplní starší, ukázky se vezmou ze
//    všech a ID všech záznamů jdou do airtable_ids.
//  • Stav: rozhoduje nejnovější záznam se stavem Spolupracuje nebo
//    Nespolupracuje. Když takový není, platí spolupracuje (registrovaná
//    pletařka spolupracuje hned, Nová i Kontaktovaná také).
//  • Potvrzený e-mail (email_overen_at = čas importu), když je některý ze
//    sloučených záznamů Spolupracuje nebo Kontaktovaná: obsluha s pletařkou
//    na té adrese už je v kontaktu. U Nové zůstane prázdný a doplní ho
//    hlášení e-shopu po nastavení hesla z pozvánky.
//  • Účet: k registrovanému účtu e-shopu se jen připojí profil (heslo ani
//    jméno se nemění, telefon se doplní jen do prázdného). Jinak vznikne
//    registrovaný účet bez hesla přes registrujUcetEshopu(); host
//    z objednávky si přitom nechá své údaje a z Airtable se doplní jen
//    prázdné. Pozvánky k heslu import neposílá.
//  • Ukázky práce se stáhnou beze změny, typ se ověří podle prvních bajtů
//    a soubor dostane náhodné jméno (nazevSouboruUkazky v src/pletarky.js).
//
// Záznam se převede celý, nebo vůbec: ukázky se stáhnou předem, účet,
// profil i přílohy vzniknou v jedné transakci a při chybě se uložené
// soubory smažou. Opakovaný běh přeskočí profil, který už k účtu existuje
// nebo vznikl z některého ze záznamů. Převzatá ID záznamů si One SEIL
// pamatuje i v tabulce pletarky_airtable (bez osobních údajů), takže další
// běh nezaloží znovu ani profil, který byl v One SEIL mezitím smazán
// (odvolání souhlasu, obsluha). Pozdější záznam se stejným e-mailem jako
// smazaný profil (duplicita přidaná do Airtable po převzetí) se tam zapíše
// bez profilu jako smazaný, ať z něj profil nevznikne, až starší záznamy
// z Airtable zmizí. Od prvního převzetí se pletařky v Airtable needitují:
// další běh existující profil přeskočí a změnu by nepřevzal.
//
// Výpis nese jen ID záznamů a profilů, stavy a počty, nikdy jméno, e-mail
// ani telefon.
//
// zdroj: {
//   pletarky()                 záznamy tabulky Registrované pletařky (async iterable)
//   stahni(priloha, recordId)  Buffer ukázky (propadlý odkaz si obnoví)
// }

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PLETARKY_DILNY, POLE, mapujPletarku, rozdelJmeno, sporneJmeno } from './airtable-map.js';
import { MEDIA_DIR, deleteAttachment } from './attachments.js';
import {
  DOVEDNOSTI, KAPACITY, LHUTA_MESICU, LIMITY_PLETARKY, SLOUPCE_PROFILU, TYPY_UKAZKY, UzPletarka,
  druhUctu, maPletarky, normalizujPole, registrujUcetEshopu, ucetPodleEmailu, ulozSouborUkazky,
  zalozPletarku, zapisUkazku,
} from './pletarky.js';
import { platnyEmail, pridejMesice, radek, text, typSouboru } from './poptavky.js';
import { jenDatum, prazskeDatum } from './prazsky-cas.js';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** Pole, která import z Airtable čte; ostatní se vůbec nestahují. */
const POLE_IMPORTU = Object.freeze(Object.values(POLE.pletarka));

/**
 * Zdroj nad klientem Airtable (scripts/lib/airtable.js: zaznamy,
 * stahniPrilohu). Ukázku stahuje s odkazem na její záznam, ať si propadlý
 * odkaz obnoví.
 */
export function zdrojAirtable({ zaznamy, stahniPrilohu }) {
  const { baze, pletarky } = PLETARKY_DILNY;
  return {
    pletarky: () => zaznamy(baze, pletarky, { fieldIds: POLE_IMPORTU }),
    stahni: (priloha, recordId) => stahniPrilohu(priloha, {
      baseId: baze, tableId: pletarky, recordId, fieldId: POLE.pletarka.ukazka,
    }),
  };
}

/**
 * Text chyby do výpisu: e-maily a telefonní čísla pryč. Chyba databáze nebo
 * Airtable může nést hodnotu, kterou do výpisu pustit nechceme.
 */
export function bezOsobnichUdaju(zprava) {
  return String(zprava ?? '')
    .replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, '…@…')
    .replace(/\+?\d(?:[ ()/-]?\d){8,}/g, '…');
}

// ── Načtení a sloučení ─────────────────────────────────────────

async function vsechny(iterable) {
  const vysledek = [];
  for await (const x of iterable) vysledek.push(x);
  return vysledek;
}

const odNejstarsiho = (a, b) =>
  String(a.vytvoreno ?? '').localeCompare(String(b.vytvoreno ?? '')) || a.airtableId.localeCompare(b.airtableId);

/**
 * Záznamy podle e-mailu (malými písmeny): jedna skupina = jeden profil.
 * Záznam bez e-mailu je skupina sám pro sebe (převzít ho nejde). Záznamy ve
 * skupině od nejstaršího, skupiny podle nejnovějšího záznamu (registrace).
 */
export function seskupPletarky(zaznamy) {
  const podleEmailu = new Map();
  const skupiny = [];
  for (const z of [...zaznamy].sort(odNejstarsiho)) {
    if (!z.email) { skupiny.push([z]); continue; }
    let skupina = podleEmailu.get(z.email);
    if (!skupina) {
      skupina = [];
      podleEmailu.set(z.email, skupina);
      skupiny.push(skupina);
    }
    skupina.push(z);
  }
  return skupiny.sort((a, b) => odNejstarsiho(a.at(-1), b.at(-1)));
}

/** Záznamy z Airtable převedené mapováním (od nejstaršího) a jejich skupiny podle e-mailu. */
export async function nactiPletarky(zdroj) {
  const zaznamy = (await vsechny(zdroj.pletarky()))
    .map((rec) => mapujPletarku(rec, { dovednosti: DOVEDNOSTI, kapacity: KAPACITY }))
    .sort(odNejstarsiho);
  return { zaznamy, skupiny: seskupPletarky(zaznamy) };
}

// Sloučení: pole se berou z nejnovějšího záznamu, kde nejsou prázdná.
// Dvojice patří k sobě (IČO s firmou z ARES, ID výdejního místa s jeho
// názvem). Popis null = jiná hodnota ve starším záznamu se neohlašuje
// (lhůta se u každé registrace liší).
const SLUCOVANA_POLE = Object.freeze([
  [['jmenoCele'], 'jméno'],
  [['telefon'], 'telefon'],
  [['dovednosti'], 'dovednosti'],
  [['kapacita'], 'kapacita'],
  [['region'], 'region'],
  [['zkusenost'], 'zkušenost'],
  [['oSobe'], 'o sobě'],
  [['ico', 'firmaAres'], 'IČO'],
  [['vydejniMistoId', 'vydejniMisto'], 'výdejní místo'],
  [['poznamka'], 'poznámka'],
  [['smazatPo'], null],
]);

// Texty profilu: limity a tvar jako TEXTOVA_POLE v src/pletarky.js
// (víceřádkové s \n, jednořádkové se sbalenými mezerami).
const TEXTY = Object.freeze({
  region:           { limit: LIMITY_PLETARKY.region },
  zkusenost:        { limit: LIMITY_PLETARKY.zkusenost },
  o_sobe:           { limit: LIMITY_PLETARKY.oSobe, viceradkove: true },
  firma_ares:       { limit: LIMITY_PLETARKY.firmaAres },
  vydejni_misto:    { limit: LIMITY_PLETARKY.vydejniMisto },
  poznamka_obsluhy: { limit: LIMITY_PLETARKY.poznamkaObsluhy, viceradkove: true },
});

const POPIS_SLOUPCE = Object.freeze({
  dovednosti: 'dovednosti', kapacita: 'kapacita', region: 'region', zkusenost: 'zkušenost',
  o_sobe: 'o sobě', ico: 'IČO', firma_ares: 'firma z ARES', vydejni_misto_id: 'ID výdejního místa',
  vydejni_misto: 'výdejní místo', poznamka_obsluhy: 'poznámka',
});

const POPIS_CHYBY = Object.freeze({
  ico: 'neplatné IČO (kontrolní součet)', 'jen-cislice': 'není jen z číslic', dlouhe: 'příliš dlouhé',
  neplatne: 'neplatná hodnota', 'neznamy-kod': 'neznámý kód', opakovani: 'opakuje se', povinne: 'chybí',
});

// Telefon: stejné pravidlo jako formuláře e-shopu a registrace z API
// (src/pletarky.js): číslice, mezery, + ( ) / - a aspoň 9 číslic.
const TELEFON = /^[+0-9 ()/-]+$/;
const platnyTelefon = (t) => t.length <= LIMITY_PLETARKY.telefon && TELEFON.test(t) && (t.match(/\d/g)?.length ?? 0) >= 9;

const prazdne = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

/**
 * Data profilu ze skupiny záznamů (seskupPletarky): sloučení podle pravidel
 * v hlavičce a kontrola stejnými pravidly jako formulář One SEIL. Delší text
 * se zkrátí, neplatná hodnota vynechá; obojí se ohlásí v `upozorneni`
 * a zapíše do `ztraty` (co se z Airtable do One SEIL nepřenese).
 *
 * Vrací { airtableIds, email, jmeno, prijmeni, telefon, stav, overeno,
 * profil (všechny sloupce SLOUPCE_PROFILU), poznamkaObsluhy, smazatPo
 * (YYYY-MM-DD, nebo null = registrace + 2 roky), registrovanaAt, souhlasText,
 * souhlasAt, ukazky, upozorneni, ztraty, chyba }. chyba = proč profil
 * vzniknout nemůže (e-mail), jinak null.
 */
export function dataPletarky(skupina, { dnes = prazskeDatum(new Date()) } = {}) {
  const zaznamy = [...skupina].sort(odNejstarsiho);
  const zaklad = zaznamy.at(-1);
  const odNejnovejsiho = [...zaznamy].reverse();
  const viceZaznamu = zaznamy.length > 1;
  const upozorneni = [];
  const ztraty = new Set();

  if (viceZaznamu) {
    upozorneni.push(`Sloučené záznamy se stejným e-mailem: ${zaznamy.length}, základem je nejnovější ${zaklad.airtableId}.`);
  }
  for (const z of zaznamy) {
    for (const u of z.upozorneni) upozorneni.push(viceZaznamu ? `${z.airtableId}: ${u}` : u);
    for (const pole of z.ztraty) ztraty.add(pole);
  }

  // Nejnovější neprázdná hodnota; jinou hodnotu ve starším záznamu ohlásí.
  const v = {};
  const lisiSe = [];
  for (const [klice, popis] of SLUCOVANA_POLE) {
    const odkud = odNejnovejsiho.find((z) => klice.some((k) => !prazdne(z[k]))) ?? zaklad;
    for (const k of klice) v[k] = odkud[k];
    const jinde = zaznamy.some((z) => z !== odkud && klice.some((k) => !prazdne(z[k]))
      && klice.some((k) => !isDeepStrictEqual(z[k], odkud[k])));
    if (popis && jinde) lisiSe.push(popis);
  }
  if (lisiSe.length) upozorneni.push(`Starší záznamy mají jinou hodnotu (platí nejnovější): ${lisiSe.join(', ')}.`);

  const rozhodujici = odNejnovejsiho.find((z) => z.rozhodujeOStavu);
  const stav = rozhodujici?.stav ?? 'spolupracuje';
  const overeno = zaznamy.some((z) => z.overeno);

  const email = zaklad.email;
  let chyba = null;
  if (!email) chyba = 'nemá e-mail';
  else if (email.length > LIMITY_PLETARKY.email || !platnyEmail(email)) chyba = 'e-mail nemá platný tvar';

  const cele = radek(v.jmenoCele).replace(/\s{2,}/g, ' ');
  let { jmeno, prijmeni } = rozdelJmeno(cele);
  const sporne = sporneJmeno(cele);
  if (sporne) upozorneni.push(`Jméno: ${sporne}.`);
  if (jmeno.length > LIMITY_PLETARKY.jmeno || prijmeni.length > LIMITY_PLETARKY.prijmeni) {
    jmeno = jmeno.slice(0, LIMITY_PLETARKY.jmeno);
    prijmeni = prijmeni.slice(0, LIMITY_PLETARKY.prijmeni);
    upozorneni.push(`Jméno nebo příjmení je delší než ${LIMITY_PLETARKY.jmeno} znaků, zkrátí se.`);
    ztraty.add('jméno');
  }

  let telefon = radek(v.telefon).replace(/\s{2,}/g, ' ');
  if (telefon && !platnyTelefon(telefon)) {
    upozorneni.push('Telefon nemá tvar jako ve formuláři e-shopu, nepřevezme se.');
    ztraty.add('telefon');
    telefon = '';
  }

  // Profil: delší text se zkrátí (mírně jako poptávka z API), zbytek
  // zkontroluje normalizujPole() stejně jako formulář detailu pletařky.
  const vstup = {
    dovednosti: v.dovednosti, kapacita: v.kapacita, region: v.region, zkusenost: v.zkusenost,
    o_sobe: v.oSobe, ico: v.ico, firma_ares: v.firmaAres, vydejni_misto_id: v.vydejniMistoId,
    vydejni_misto: v.vydejniMisto, poznamka_obsluhy: v.poznamka,
  };
  for (const [sloupec, { limit, viceradkove }] of Object.entries(TEXTY)) {
    const t = viceradkove ? text(vstup[sloupec]) : radek(vstup[sloupec]).replace(/\s{2,}/g, ' ');
    if (t.length > limit) {
      upozorneni.push(`Pole ${POPIS_SLOUPCE[sloupec]} je delší než ${limit} znaků, zkrátí se.`);
      ztraty.add(POPIS_SLOUPCE[sloupec]);
    }
    vstup[sloupec] = t.slice(0, limit);
  }
  const { data, chyby } = normalizujPole(vstup, {
    povolene: [...SLOUPCE_PROFILU, 'poznamka_obsluhy'], minDovednosti: 0, prazdnaKapacita: true,
  });
  for (const [sloupec, kod] of Object.entries(chyby)) {
    upozorneni.push(`Pole ${POPIS_SLOUPCE[sloupec] ?? sloupec}: ${POPIS_CHYBY[kod] ?? kod}, nepřevezme se.`);
    ztraty.add(POPIS_SLOUPCE[sloupec] ?? sloupec);
  }
  // Všechny sloupce profilu; co neprošlo, zůstane prázdné jako ve výchozím řádku.
  const profil = Object.fromEntries(SLOUPCE_PROFILU.map((s) => [s, data[s] ?? (s === 'dovednosti' ? [] : '')]));

  const registrovanaAt = zaklad.vytvoreno ?? null;
  let smazatPo = null;
  if (v.smazatPo) {
    smazatPo = jenDatum(v.smazatPo);
    if (!smazatPo) {
      upozorneni.push('Smazat nejpozději není platné datum, lhůta se dopočítá (registrace + 2 roky).');
      ztraty.add('smazat nejpozději');
    }
  }
  const lhuta = smazatPo ?? pridejMesice(prazskeDatum(registrovanaAt ?? new Date()), LHUTA_MESICU);
  if (lhuta && dnes && lhuta < dnes) upozorneni.push(`Lhůta uchování (${lhuta}) už prošla, profil bude v záložce Ke smazání.`);

  // Souhlas z nejnovějšího záznamu, který ho má; čas z textu, jinak vytvoření záznamu.
  const sSouhlasem = odNejnovejsiho.find((z) => z.souhlasText);
  if (!sSouhlasem) upozorneni.push('Bez textu souhlasu, jako čas souhlasu se vezme vytvoření záznamu.');
  else if (!sSouhlasem.souhlasAt) upozorneni.push('V textu souhlasu není čas „udělen …“, vezme se vytvoření záznamu.');
  const souhlasText = text(sSouhlasem?.souhlasText ?? '');
  const souhlasAt = sSouhlasem ? (sSouhlasem.souhlasAt ?? sSouhlasem.vytvoreno) : registrovanaAt;

  const videne = new Set();
  const ukazky = [];
  for (const z of zaznamy) {
    for (const u of z.ukazky) {
      if (videne.has(u.airtableId)) continue;
      videne.add(u.airtableId);
      ukazky.push(u);
      if (!TYPY_UKAZKY.includes(u.mime)) {
        upozorneni.push(`Ukázka ${u.airtableId} má podle Airtable typ ${u.mime || '?'}; převezme se jen JPEG, PNG nebo WebP (podle obsahu).`);
      }
    }
  }

  return {
    airtableIds: zaznamy.map((z) => z.airtableId),
    email, jmeno, prijmeni, telefon, stav, overeno, profil,
    poznamkaObsluhy: data.poznamka_obsluhy ?? '',
    smazatPo, registrovanaAt, souhlasText, souhlasAt: souhlasAt ?? null,
    ukazky, upozorneni, ztraty: [...ztraty], chyba,
  };
}

// ── Účet e-shopu ───────────────────────────────────────────────

const POPIS_UCTU = Object.freeze({
  novy: 'účet: nový, bez hesla',
  kontakt: 'účet: nový ke kontaktu z CRM, bez hesla',
  host: 'účet: host z objednávky → registrovaný, bez hesla',
  registrovany: 'účet: registrovaný, heslo beze změny',
});

/**
 * Účet pro profil v transakci volajícího. Registrovaný účet zůstane, jak je
 * (heslo, jméno), jen prázdný telefon se doplní. Jinak registrujUcetEshopu():
 * nový kontakt i účet, nový účet ke kontaktu z CRM, nebo povýšení hosta. Host
 * dostane své dosavadní údaje (registrujUcetEshopu je jinak přepíše tím, co
 * dostane) a z Airtable se doplní jen prázdné; souhlas s marketingem zůstane.
 * Nový účet ke kontaktu z CRM má údaje z Airtable a prázdné jméno, příjmení
 * a telefon doplní z kontaktu; firmu, adresu ani souhlas s marketingem
 * z kontaktu nebere.
 */
async function ucetProImport(tx, shop, d) {
  const puvodni = await ucetPodleEmailu(tx, shop.id, d.email, { zamknout: true });
  const druh = druhUctu(puvodni);
  const udaje = druh === 'host'
    ? {
      email: d.email, jmeno: puvodni.jmeno || d.jmeno, prijmeni: puvodni.prijmeni || d.prijmeni,
      telefon: puvodni.telefon || d.telefon, firma: puvodni.firma, ulice: puvodni.ulice,
      mesto: puvodni.mesto, psc: puvodni.psc, souhlasMarketing: puvodni.marketing,
    }
    : druh === 'kontakt'
      ? {
        email: d.email, jmeno: d.jmeno || puvodni.jmeno, prijmeni: d.prijmeni || puvodni.prijmeni,
        telefon: d.telefon || puvodni.telefon,
      }
      : { email: d.email, jmeno: d.jmeno, prijmeni: d.prijmeni, telefon: d.telefon };
  const { contactId, novyUcet } = await registrujUcetEshopu(tx, shop, udaje, { existujici: true });

  let telefonDoplnen = false;
  if (druh === 'registrovany' && d.telefon && !puvodni.telefon) {
    const r = await tx`
      UPDATE crm_contact_shops SET phone = ${d.telefon}, modified_at = NOW()
       WHERE contact_id = ${contactId} AND shop_id = ${shop.id} AND COALESCE(phone, '') = ''
      RETURNING contact_id
    `;
    telefonDoplnen = r.length > 0;
  }
  return { contactId, novyUcet, druh, telefonDoplnen, zablokovany: druh === 'registrovany' && !puvodni.aktivni };
}

// ── Převzetí ───────────────────────────────────────────────────

/** Záznam nejde převzít (ukázka); poznámka do výpisu bez osobních údajů. */
class VadnyZaznam extends Error {}

/**
 * Profil vznikl mezitím (jiný běh, registrace z e-shopu), nebo už některý
 * běh tyto záznamy převzal a profil z nich byl v One SEIL smazán (`smazan`).
 */
class UzPrevzato extends Error {
  constructor(id, { smazan = false } = {}) {
    super('už převzato');
    this.id = id;
    this.smazan = smazan;
  }
}

/** E-shop podle id; pletařky má jen e-shop s výrobními kroky poptávek (Dílna). */
async function eshopSPletarkami(sql, shopId) {
  const [shop] = await sql`SELECT id, name, slug FROM shops WHERE id = ${shopId}`;
  if (!shop) throw new Error(`E-shop ${shopId} v One SEIL není.`);
  if (!(await maPletarky(sql, shop.id))) {
    throw new Error(`E-shop ${shop.name} nemá zapnuté výrobní kroky poptávek, pletařky v něm nejsou.`);
  }
  return shop;
}

/**
 * Záznamy zapsané v pletarky_airtable (`ids` výběr omezí): `prevzate` všechna
 * jejich ID, `smazane` ta, jejichž profil byl v One SEIL smazán (odvolání
 * souhlasu, obsluha): bez profilu (smazán celý, nebo pozdější záznam
 * zapsaný rovnou jako smazaný), nebo s odkazem na záznam vyřazené pletařky
 * (profil_smazan_at). Obojí jako Set ID záznamů.
 */
async function prevzataId(sql, shopId, ids = null) {
  const radky = await sql`
    SELECT a.airtable_id, (a.pletarka_id IS NULL OR p.profil_smazan_at IS NOT NULL) AS smazan
      FROM pletarky_airtable a
      LEFT JOIN pletarky p ON p.id = a.pletarka_id
     WHERE a.shop_id = ${shopId}
       ${ids ? sql`AND a.airtable_id = ANY(${ids}::text[])` : sql``}
  `;
  return {
    prevzate: new Set(radky.map((r) => r.airtable_id)),
    smazane: new Set(radky.filter((r) => r.smazan).map((r) => r.airtable_id)),
  };
}

/**
 * Profily, které už v One SEIL jsou: k účtu se stejným e-mailem, nebo
 * z některého ze záznamů (airtable_ids). Vrací funkci data → profil, nebo
 * null. Když import některý ze záznamů už převzal a profil z něj byl
 * v One SEIL smazán (prevzataId), vrátí { smazan: true, neprevzate } a to má
 * přednost: smazaný profil nesmí vzniknout znovu. neprevzate = záznamy
 * skupiny, které v pletarky_airtable ještě nejsou (pozdější záznam se
 * stejným e-mailem); s uložením je importujPletarky zapíše jako smazané.
 */
async function prevzateProfily(sql, shopId, data) {
  const emaily = [...new Set(data.map((d) => d.email).filter(Boolean))];
  const ids = data.flatMap((d) => d.airtableIds);
  const radky = await sql`
    SELECT p.id, p.airtable_ids, p.profil_smazan_at, LOWER(c.email) AS email
      FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id
     WHERE p.shop_id = ${shopId}
       AND (LOWER(c.email) = ANY(${emaily}::text[]) OR p.airtable_ids && ${ids}::text[])
  `;
  const { prevzate, smazane } = await prevzataId(sql, shopId, ids);
  const smazany = (d) => (d.airtableIds.some((id) => smazane.has(id))
    ? { smazan: true, neprevzate: d.airtableIds.filter((id) => !prevzate.has(id)) }
    : null);
  return (d) => smazany(d)
    ?? radky.find((p) => p.airtable_ids.some((id) => d.airtableIds.includes(id)))
    ?? (d.email ? radky.find((p) => p.email === d.email) : null)
    ?? null;
}

/**
 * Záznamy skupiny, jejíž profil byl v One SEIL smazán, které import nikdy
 * nepřevzal (pozdější záznam se stejným e-mailem): zapíší se do
 * pletarky_airtable bez profilu, tedy jako smazané. Další běh je přeskočí,
 * i když starší záznamy z Airtable mezitím zmizí, a --overit je vrátí mezi
 * smazanými. Už zapsané ID se nemění. Vrací ID, která se teď zapsala.
 */
async function zapisJakoSmazane(sql, shopId, airtableIds) {
  const radky = await sql`
    INSERT INTO pletarky_airtable (shop_id, airtable_id, pletarka_id)
    SELECT ${shopId}::int, unnest(${airtableIds}::text[]), NULL::text
    ON CONFLICT DO NOTHING
    RETURNING airtable_id
  `;
  const zapsane = new Set(radky.map((r) => r.airtable_id));
  return airtableIds.filter((id) => zapsane.has(id));
}

/** Řádek výpisu u záznamů, jejichž profil byl v One SEIL smazán. */
const SMAZANO_V_ONE_SEIL = 'profil byl v One SEIL smazán (odvolání nebo obsluha), nepřevezme se';

/** Doplněk toho řádku: záznamy skupiny, které import nepřevzal a zapíše jako smazané. */
const neprevzateJakoSmazane = (ids, ulozit) => (ids.length
  ? `; záznamy ${ids.join(', ')} import nepřevzal, ${ulozit ? 'zapisují se' : 'zapíšou se'} jako smazané`
  : '');

function popisPrevzateho(p, d) {
  const mimo = d.airtableIds.filter((id) => !p.airtable_ids.includes(id));
  let s = p.profil_smazan_at ? ' (záznam po odvolání souhlasu)' : '';
  if (mimo.length === d.airtableIds.length) s += '; profil nevznikl z těchto záznamů, nepřevezmou se';
  else if (mimo.length) s += `; záznamy ${mimo.join(', ')} v něm nejsou a nepřevezmou se`;
  return s;
}

function pocetUkazek(n) {
  if (n === 0) return 'bez ukázek';
  if (n === 1) return '1 ukázka';
  return `${n} ${n < 5 ? 'ukázky' : 'ukázek'}`;
}

const popis = (d) => [
  d.stav, d.overeno ? 'e-mail potvrzen' : 'e-mail nepotvrzen', pocetUkazek(d.ukazky.length),
].join(' | ');

/** Bez názvu souboru (může v něm být jméno) a bez e-mailů a telefonů. */
function chybaStazeni(err, u) {
  const zprava = String(err?.message ?? err);
  return bezOsobnichUdaju(u.filename ? zprava.split(u.filename).join(u.airtableId) : zprava);
}

/**
 * Zápis jedné pletařky: ukázky na disk, pak účet, profil, přílohy a převzatá
 * ID záznamů (pletarky_airtable) v jedné transakci. Vrací { id, ucet },
 * { preskoceno, id, smazan } nebo { chyba }.
 */
async function zapisPletarku(sql, zdroj, shop, d, { ted }) {
  const soubory = [];
  try {
    for (const u of d.ukazky) {
      let buf;
      try {
        buf = await zdroj.stahni(u, u.recordId);
      } catch (err) {
        throw new VadnyZaznam(`ukázku ${u.airtableId} se nepodařilo stáhnout (${chybaStazeni(err, u)})`);
      }
      const mime = typSouboru(buf);
      if (!TYPY_UKAZKY.includes(mime)) throw new VadnyZaznam(`ukázka ${u.airtableId} není obrázek JPEG, PNG ani WebP`);
      const soubor = await ulozSouborUkazky(buf, mime, { archive: true });
      soubory.push({ ...soubor, originalName: u.filename, airtableId: u.airtableId });
    }

    return await sql.begin(async (tx) => {
      const [jiz] = await tx`
        SELECT id FROM pletarky WHERE shop_id = ${shop.id} AND airtable_ids && ${d.airtableIds}::text[] LIMIT 1
      `;
      if (jiz) throw new UzPrevzato(jiz.id);
      // Převzaté dřív: profil mohl být mezitím smazán, nebo z něj zůstal jen
      // záznam vyřazené pletařky (airtable_ids prázdné). Zbytek skupiny pak
      // zapíše jako smazaný importujPletarky.
      const [prevzaty] = await tx`
        SELECT a.pletarka_id, p.profil_smazan_at
          FROM pletarky_airtable a LEFT JOIN pletarky p ON p.id = a.pletarka_id
         WHERE a.shop_id = ${shop.id} AND a.airtable_id = ANY(${d.airtableIds}::text[])
         LIMIT 1
      `;
      if (prevzaty) {
        throw new UzPrevzato(prevzaty.pletarka_id, { smazan: !prevzaty.pletarka_id || Boolean(prevzaty.profil_smazan_at) });
      }
      const ucet = await ucetProImport(tx, shop, d);
      let p;
      try {
        p = await zalozPletarku(tx, {
          contactId: ucet.contactId, shopId: shop.id, zdroj: 'import', profil: d.profil, stav: d.stav,
          emailOverenAt: d.overeno ? ted : null, souhlasText: d.souhlasText, souhlasAt: d.souhlasAt,
          registrovanaAt: d.registrovanaAt, smazatPo: d.smazatPo, poznamkaObsluhy: d.poznamkaObsluhy,
          airtableIds: d.airtableIds, novyUcet: ucet.novyUcet,
        });
      } catch (err) {
        if (err instanceof UzPletarka) throw new UzPrevzato(null);
        throw err;
      }
      for (const s of soubory) await zapisUkazku(tx, p.id, s, { originalName: s.originalName, airtableId: s.airtableId });
      // Stopa převzetí přežije smazání profilu (pletarka_id pak NULL).
      await tx`
        INSERT INTO pletarky_airtable (shop_id, airtable_id, pletarka_id)
        SELECT ${shop.id}::int, unnest(${d.airtableIds}::text[]), ${p.id}::text
        ON CONFLICT DO NOTHING
      `;
      return { id: p.id, ucet };
    });
  } catch (err) {
    for (const s of soubory) await deleteAttachment(s.filename).catch(() => {});
    if (err instanceof VadnyZaznam) return { chyba: err.message };
    if (err instanceof UzPrevzato) return { preskoceno: true, id: err.id, smazan: err.smazan };
    return { chyba: `zápis se nepovedl (${bezOsobnichUdaju(err?.message ?? err)})` };
  }
}

function popisUctu(ucet) {
  let s = POPIS_UCTU[ucet.druh];
  if (ucet.telefonDoplnen) s += ', telefon doplněn';
  if (ucet.zablokovany) s += ', účet je zablokovaný (sleva neplatí)';
  return s;
}

/**
 * Nanečisto (ulozit: false) jen vypíše, co by vzniklo: nic nestáhne ani
 * nezapíše, databázi jen čte. S ulozit: true založí profily, které v One SEIL
 * ještě nejsou, a pozdější záznamy smazaných profilů zapíše jako smazané
 * (zapisJakoSmazane). ted = čas importu (email_overen_at).
 * Vrací { zaznamu, pletarek, novych, preskoceno, chyb }.
 */
export async function importujPletarky(sql, zdroj, { shopId, ulozit = false, vypis = console.log, ted = new Date() } = {}) {
  const shop = await eshopSPletarkami(sql, shopId);
  const { zaznamy, skupiny } = await nactiPletarky(zdroj);
  const dnes = prazskeDatum(ted);
  const data = skupiny.map((s) => dataPletarky(s, { dnes }));
  const drive = await prevzateProfily(sql, shop.id, data);
  const vysledek = { zaznamu: zaznamy.length, pletarek: skupiny.length, novych: 0, preskoceno: 0, chyb: 0 };

  for (const d of data) {
    const ids = d.airtableIds.join(', ');
    if (d.chyba) {
      vypis(`  ! ${ids}: ${d.chyba}, nepřevezme se`);
      vysledek.chyb++;
      continue;
    }
    const p = drive(d);
    if (p?.smazan) {
      // Pozdější záznam smazaného profilu se zapíše jako smazaný, ať z něj
      // profil nevznikne, až starší záznamy z Airtable zmizí.
      const neprevzate = ulozit && p.neprevzate.length
        ? await zapisJakoSmazane(sql, shop.id, p.neprevzate)
        : p.neprevzate;
      vypis(`  = ${ids}: ${SMAZANO_V_ONE_SEIL}${neprevzateJakoSmazane(neprevzate, ulozit)}`);
      vysledek.preskoceno++;
      continue;
    }
    if (p) {
      vypis(`  = ${ids} už je v One SEIL jako ${p.id}${popisPrevzateho(p, d)}`);
      vysledek.preskoceno++;
      continue;
    }

    if (!ulozit) {
      const ucet = await ucetPodleEmailu(sql, shop.id, d.email);
      const zablokovany = druhUctu(ucet) === 'registrovany' && !ucet.aktivni ? ', účet je zablokovaný (sleva neplatí)' : '';
      vypis(`  + ${ids} | ${popis(d)} | ${POPIS_UCTU[druhUctu(ucet)]}${zablokovany}`);
      for (const u of d.upozorneni) vypis(`      ${u}`);
      vysledek.novych++;
      continue;
    }

    const z = await zapisPletarku(sql, zdroj, shop, d, { ted });
    if (z.chyba) {
      vypis(`  ! ${ids}: ${z.chyba}, nepřevezme se`);
      vysledek.chyb++;
    } else if (z.preskoceno && z.smazan) {
      // Souběh: smazání zjistil až zápis, zbytek skupiny se zapíše stejně.
      const zapsane = await zapisJakoSmazane(sql, shop.id, d.airtableIds);
      vypis(`  = ${ids}: ${SMAZANO_V_ONE_SEIL}${neprevzateJakoSmazane(zapsane, true)}`);
      vysledek.preskoceno++;
    } else if (z.preskoceno) {
      vypis(`  = ${ids} mezitím vznikl profil${z.id ? ` ${z.id}` : ' k účtu'}, přeskakuji`);
      vysledek.preskoceno++;
    } else {
      vypis(`  + ${z.id} ← ${ids} | ${popis(d)} | ${popisUctu(z.ucet)}`);
      for (const u of d.upozorneni) vypis(`      ${u}`);
      vysledek.novych++;
    }
  }
  return vysledek;
}

// ── Ověření ────────────────────────────────────────────────────

const cas = (v) => (v ? new Date(v).getTime() : null);
const klicJmena = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('cs');
// Telefon bez formátu a předvolby: posledních 9 číslic.
const telefonniCislo = (s) => String(s ?? '').replace(/\D/g, '').slice(-9);

/** Ukázky profilu proti Airtable: řádek, velikost, otisk a soubor na disku proti čerstvě staženému. */
async function rozdilyUkazek(sql, zdroj, pletarkaId, ukazky) {
  const rozdily = [];
  const ulozene = await sql`
    SELECT path, original_name, size, sha256, airtable_id FROM attachments
     WHERE pletarka_id = ${pletarkaId} AND airtable_id IS NOT NULL
     ORDER BY sort_order, id
  `;
  if (ulozene.length !== ukazky.length) rozdily.push('počet ukázek');
  for (const u of ukazky) {
    const a = ulozene.find((x) => x.airtable_id === u.airtableId);
    if (!a) { rozdily.push(`ukázka ${u.airtableId}`); continue; }
    let shoda = false;
    try {
      const [vAirtable, naDisku] = await Promise.all([
        zdroj.stahni(u, u.recordId),
        readFile(path.join(MEDIA_DIR, path.basename(a.path))),
      ]);
      shoda = sha(vAirtable) === sha(naDisku) && a.sha256 === sha(naDisku) && Number(a.size) === naDisku.length
        && a.original_name === (radek(u.filename).slice(0, LIMITY_PLETARKY.nazevUkazky) || a.path);
    } catch {
      shoda = false;
    }
    if (!shoda) rozdily.push(`ukázka ${u.airtableId}`);
  }
  return { rozdily, velikosti: ulozene.map((a) => Number(a.size)) };
}

/** Rozdíly profilu `p` proti sloučeným záznamům, ze kterých vznikl. */
async function rozdilyProfilu(sql, zdroj, p, vlastni) {
  const skupiny = seskupPletarky(vlastni);
  if (skupiny.length !== 1) return { rozdily: ['e-mail (záznamy profilu mají v Airtable různé e-maily)'], velikosti: [] };
  const d = dataPletarky(skupiny[0]);
  if (d.chyba) return { rozdily: [`e-mail (${d.chyba})`], velikosti: [] };

  const rozdily = [];
  const porovnej = (pole, ocekavano, skutecne) => {
    if (!isDeepStrictEqual(ocekavano, skutecne)) rozdily.push(pole);
  };
  porovnej('e-mail', d.email, p.email);
  porovnej('zdroj', 'import', p.zdroj);
  if (p.profil_smazan_at) rozdily.push('profil smazán');
  porovnej('stav', d.stav, p.stav);
  // Potvrzení se jen přidává (e-shop ho nahlásí i později), chybět nesmí.
  if (d.overeno && !p.email_overen_at) rozdily.push('potvrzení e-mailu');
  for (const sloupec of SLOUPCE_PROFILU) {
    porovnej(sloupec, d.profil[sloupec], sloupec === 'dovednosti' ? [...(p.dovednosti ?? [])] : p[sloupec]);
  }
  porovnej('poznamka_obsluhy', d.poznamkaObsluhy, p.poznamka_obsluhy);
  porovnej('souhlas_text', d.souhlasText, p.souhlas_text);
  porovnej('souhlas_at', cas(d.souhlasAt), cas(p.souhlas_at));
  if (d.registrovanaAt) porovnej('registrovana_at', cas(d.registrovanaAt), cas(p.registrovana_at));
  porovnej('smazat_po', d.smazatPo ?? pridejMesice(prazskeDatum(p.registrovana_at), LHUTA_MESICU), jenDatum(p.smazat_po));
  // Účet: jméno a telefon, jak je ukazuje e-shop. U převzatého registrovaného
  // účtu nebo hosta se nepřepisují, jiná hodnota tedy v One SEIL není.
  porovnej('jméno', klicJmena(`${d.jmeno} ${d.prijmeni}`), klicJmena(`${p.jmeno} ${p.prijmeni}`));
  if (d.telefon) porovnej('telefon', telefonniCislo(d.telefon), telefonniCislo(p.telefon));
  for (const pole of d.ztraty) rozdily.push(`${pole} (z Airtable nepřeneseno)`);

  const ukazky = await rozdilyUkazek(sql, zdroj, p.id, d.ukazky);
  return { rozdily: [...rozdily, ...ukazky.rozdily], velikosti: ukazky.velikosti };
}

/**
 * Porovná převzaté profily s Airtable: e-mail, stav, profil, souhlas, lhůtu,
 * jméno a telefon účtu, a ukázky (velikost a otisk souboru na disku proti
 * čerstvě staženému). Nic nezapisuje.
 *
 * Vrací { celkem, sedi: [ID záznamů], lisi: [{ airtableIds, id, pole }],
 * chybi: [ID záznamů], smazane: [ID záznamů] }. smazane = import záznam
 * převzal a profil z něj byl v One SEIL smazán (odvolání souhlasu nebo
 * obsluha), nebo ho zapsal jako smazaný (pozdější záznam se stejným
 * e-mailem jako smazaný profil); další běh z něj profil nezaloží. chybi =
 * záznam není v airtable_ids žádného profilu a import ho nepřevzal
 * (přeskočený nebo bez e-mailu).
 * V Airtable se smí smazat jen to, co je v `sedi` a `smazane`, vždy až po
 * kontrole majitelem.
 */
export async function overPletarky(sql, zdroj, { shopId, vypis = console.log } = {}) {
  const shop = await eshopSPletarkami(sql, shopId);
  const { zaznamy } = await nactiPletarky(zdroj);
  const profily = await sql`
    SELECT p.id, p.stav, p.email_overen_at, p.dovednosti, p.kapacita, p.region, p.zkusenost, p.o_sobe,
           p.ico, p.firma_ares, p.vydejni_misto_id, p.vydejni_misto, p.poznamka_obsluhy, p.souhlas_text,
           p.souhlas_at, p.registrovana_at, p.smazat_po, p.profil_smazan_at, p.zdroj, p.airtable_ids,
           p.created_at, p.modified_at, LOWER(c.email) AS email,
           COALESCE(cs.first_name, c.first_name, '') AS jmeno, COALESCE(cs.last_name, c.last_name, '') AS prijmeni,
           COALESCE(cs.phone, c.phone, '') AS telefon
      FROM pletarky p
      JOIN crm_contacts c       ON c.id = p.contact_id
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
     WHERE p.shop_id = ${shop.id} AND cardinality(p.airtable_ids) > 0
     ORDER BY p.registrovana_at, p.id
  `;
  const vysledek = { celkem: zaznamy.length, sedi: [], lisi: [], chybi: [], smazane: [] };

  const vProfilech = new Set(profily.flatMap((p) => p.airtable_ids));
  const { smazane } = await prevzataId(sql, shop.id);
  for (const z of zaznamy) {
    if (vProfilech.has(z.airtableId)) continue;
    if (smazane.has(z.airtableId)) {
      vypis(`  − ${z.airtableId}: ${SMAZANO_V_ONE_SEIL}`);
      vysledek.smazane.push(z.airtableId);
      continue;
    }
    vypis(`  ✗ ${z.airtableId}: v One SEIL není`);
    vysledek.chybi.push(z.airtableId);
  }

  for (const p of profily) {
    const vlastni = zaznamy.filter((z) => p.airtable_ids.includes(z.airtableId));
    const ids = vlastni.map((z) => z.airtableId);
    const zmizele = p.airtable_ids.filter((id) => !ids.includes(id));
    if (!vlastni.length) {
      vypis(`  · ${p.id}: záznamy ${zmizele.join(', ')} v Airtable už nejsou`);
      continue;
    }
    const { rozdily, velikosti } = await rozdilyProfilu(sql, zdroj, p, vlastni);
    const pozn = zmizele.length ? `; záznamy ${zmizele.join(', ')} v Airtable už nejsou` : '';
    if (rozdily.length) {
      const upraveno = new Date(p.modified_at) - new Date(p.created_at) > 1000 ? '; profil se po převzetí v One SEIL měnil' : '';
      vypis(`  ✗ ${ids.join(', ')} = ${p.id}: liší se ${rozdily.join(', ')}${upraveno}${pozn}`);
      vysledek.lisi.push({ airtableIds: ids, id: p.id, pole: rozdily });
    } else {
      const v = velikosti.map((b) => `${b.toLocaleString('cs-CZ')} B`).join(', ');
      vypis(`  ✓ ${ids.join(', ')} = ${p.id}: ${pocetUkazek(velikosti.length)}${v ? ` (${v})` : ''}${pozn}`);
      vysledek.sedi.push(...ids);
    }
  }
  return vysledek;
}
