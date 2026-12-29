// Peněženka v účtu pletařky na webu: co plete, kolik a kdy dostane, co už přišlo
// a kam peníze poslat. Jádro bez Fastify pro /api/eshop/pletarky/:userId/penezenka
// (src/routes/eshop-api.js).
//
// Stojí na účtu, ne na profilu. Odměny se hledají podle kontaktu a e-shopu, proto
// je vidí i ta, která přestala spolupracovat nebo registraci zrušila. Profil je
// potřeba jen k zakázkám, o jejichž odměně ještě nikdo nerozhodl, a k údajům
// k výplatě.
//
// Kdy na odměnu má nárok, kolik to je a co k ní chybí, se tu nepočítá: řekne to
// src/pletarky-postup.js a src/pletarky-vyplata.js, stejně jako obsluze a e-mailům.
// Schválená odměna má částky, dny i účet ze svého dokladu, ne z dnešních údajů.
// Celá Peněženka se čte v jedné transakci REPEATABLE READ READ ONLY: zakázka, kterou
// někdo zrovna schvaluje, jinak vypadne z obou seznamů, nebo je v obou.
//
// Ven jde jen výslovný seznam polí: z čísla účtu konec i s bankou, nikdy celé, IBAN,
// údaje zákazníka, kdo odměnu schválil ani důvod, který k ní napsala obsluha. Zápisy
// jsou v src/pletarky-odmeny.js a na poštu ani upozornění nečekají. Do logu jen id
// a kódy.

import path from 'node:path';
import { MEDIA_DIR, attachmentMissing } from './attachments.js';
import { brandReplyTo } from './brand.js';
import { sendEmailPletarce } from './email.js';
import { sendPushOpravnenym } from './push.js';
import { ctiUcet, konecUctu } from './cislo-uctu.js';
import { prazskeDatum } from './prazsky-cas.js';
import { nastaveniPoptavek } from './poptavky.js';
import { jeVerejneId } from './verejne-id.js';
import { platneUserId } from './pletarky.js';
import { plnyPristupSql, viditelnaSql } from './pletarky-podminky.js';
import { platnaDohoda } from './pletarky-dohoda.js';
import { textChyby, znackaProPletarky } from './pletarky-rozeslani.js';
import { chybiUdaje, druhDokladu, fakturaDo, kVyplate, vyplacenoSql } from './pletarky-vyplata.js';
import { krokProPletarku, nactiZakazky, narokNaOdmenu, splatnostOdmeny } from './pletarky-postup.js';
import {
  NASE_DOKLADY, nazevPdf, oznamNesouhlas, posliZmenuUctu, udajeKVyplate, ulozNesouhlas, ulozUdaje, ulozVyuctovani,
} from './pletarky-odmeny.js';

/** Kroky zakázky, na které se pracuje a odměna za ni teprve přijde. Rezervace mezi ně nepatří. */
const ROZPRACOVANE = Object.freeze(['zavazna', 'plete', 'doplnit', 'kontrola', 'schvaleno', 'poslat']);
/** Odměna, u které ještě nejde říct, do kdy přijde, je v seznamu poslední. */
const BEZ_DNE = '9999-12-31';

// ── Čtení ──────────────────────────────────────────────────────

/**
 * Registrovaný a aktivní účet e-shopu: { contact_id, pletarka_id, ico, platce_dph },
 * bez profilu pletařky poslední tři null. Jinak null, i pro id nepřípustného tvaru.
 */
async function ucetEshopu(sql, shopId, userId) {
  if (!platneUserId(userId)) return null;
  const [ucet] = await sql`
    SELECT cs.contact_id, p.id AS pletarka_id, p.ico, p.platce_dph
      FROM crm_contact_shops cs
      LEFT JOIN pletarky p ON p.contact_id = cs.contact_id AND p.shop_id = cs.shop_id AND p.profil_smazan_at IS NULL
     WHERE cs.contact_id = ${userId} AND cs.shop_id = ${shopId} AND cs.is_registered AND cs.active
  `;
  return ucet ?? null;
}

/** Platné odměny účtu, nezaplacené i dávno zaplacené. `soubor` = PDF u dokladu v účetnictví. */
const odmenyUctu = (sql, shopId, contactId) => sql`
  SELECT odm.public_id, odm.osloveni_id, odm.poptavka_cislo, odm.nazev, odm.druh, odm.cislo, odm.castka, odm.k_vyplate,
         odm.splatnost::text AS splatnost, ${vyplacenoSql(sql)}::text AS vyplaceno, odm.prijemce->>'ucet' AS ucet,
         odm.nesouhlas_at IS NOT NULL AS nesouhlas, COALESCE(u.attachment_path, f.attachment_path) AS soubor
    FROM pletarky_odmeny odm
    LEFT JOIN receipts u ON u.id = odm.receipt_id
    LEFT JOIN accounting_invoices f ON f.id = odm.invoice_id
   WHERE odm.contact_id = ${contactId} AND odm.shop_id = ${shopId} AND odm.stav = 'schvalena'
   ORDER BY odm.id
`;

/** Jde doklad stáhnout? Jen náš: vlastní fakturu má pletařka u sebe a doklad k Už vyplaceno nevystavil systém. */
const maPdf = (odm) => NASE_DOKLADY.includes(odm.druh) && Boolean(odm.soubor) && !attachmentMissing(odm.soubor);

/** Konec čísla účtu i s bankou, nebo null. U odměny i v údajích ve stejném tvaru, web je porovnává. */
function konec(cislo) {
  const ucet = ctiUcet(cislo);
  return ucet && konecUctu(ucet);
}

/** Schválená odměna jako položka: všechno z jejího dokladu. `videne` = zakázky, které jí účet ukáže. */
function polozkaOdmeny(odm, videne) {
  const osloveniId = Number(odm.osloveni_id);
  return {
    id: odm.public_id, rid: videne.has(osloveniId) ? osloveniId : null, zakazka: odm.poptavka_cislo, nazev: odm.nazev,
    castka: Number(odm.castka), kVyplate: Number(odm.k_vyplate), stav: odm.vyplaceno ? 'vyplacena' : 'platba',
    splatnost: odm.splatnost, fakturaDo: null, vyplaceno: odm.vyplaceno, cislo: odm.cislo, ucetKonec: konec(odm.ucet),
    pdf: maPdf(odm), nesouhlas: odm.nesouhlas,
  };
}

/** Na co odměna, o které ještě nikdo nerozhodl, čeká. První shoda vyhrává. */
function stavZakazky(z) {
  const narok = narokNaOdmenu(z);
  if (!narok) return 'rozpracovana';
  if (narok !== 'cela') return 'domluva';
  if (z.udaje_chybi.length) return 'udaje';
  return z.doklad === 'faktura' ? 'faktura' : 'schvaleni';
}

/** Zakázka bez odměny jako položka, řádek nactiZakazky(). O části odměny se teprve domluvíme, žádnou částku proto neslibuje. */
function polozkaZakazky(z, videne, ucetKonec) {
  const stav = stavZakazky(z);
  const cena = stav === 'domluva' ? null : platnaDohoda(z).cena;
  return {
    id: null, rid: videne.has(z.osloveni_id) ? z.osloveni_id : null, zakazka: z.cislo, nazev: z.zadani.coUplest,
    castka: cena, kVyplate: kVyplate(cena, z), stav, splatnost: splatnostOdmeny(z), fakturaDo: fakturaDo(z), vyplaceno: null,
    cislo: null, ucetKonec, pdf: false, nesouhlas: false,
  };
}

/** Údaje k výplatě pro účet: řádek z udajeKVyplate() a profil. */
function udajeProApi({ ico, platce_dph: platceDph }, udaje) {
  const { jmeno, ulice, mesto, psc, narozeni, vyuctovani_at: vyuctovaniAt } = udaje;
  const doklad = druhDokladu({ ico, platceDph, vyuctovaniAt });
  return {
    jmeno, ulice, mesto, psc, narozeni, ucetKonec: konec(udaje.ucet), ico, platceDph, vyuctovani: prazskeDatum(vyuctovaniAt),
    vyuctovaniZneni: vyuctovaniAt ? udaje.vyuctovani_zneni : null, doklad, chybi: chybiUdaje(doklad, udaje),
  };
}

/** Vyplacené odměny po letech podle dne platby, nejnovější první. Sčítá se v haléřích, desetinná čísla by se rozešla. */
function poLetech(odmeny) {
  const roky = new Map();
  for (const odmena of [...odmeny].sort((a, b) => b.vyplaceno.localeCompare(a.vyplaceno))) {
    const rok = Number(odmena.vyplaceno.slice(0, 4));
    roky.set(rok, [...(roky.get(rok) ?? []), odmena]);
  }
  return [...roky].map(([rok, polozky]) => ({
    rok, soucet: polozky.reduce((halere, { kVyplate: naUcet }) => halere + Math.round(naUcet * 100), 0) / 100, polozky,
  }));
}

/**
 * Peněženka účtu (GET …/penezenka), výslovný seznam polí:
 *   { profil, udaje, fakturaKam, rozpracovano, kVyplate, vyplaceno: [{ rok, soucet, polozky }] }.
 * profil = má registraci pletařky; bez ní je udaje null a zbydou jen odměny, které
 * už vznikly. fakturaKam = kam posílat vlastní faktury, z nastavení, jinak adresa
 * pro odpovědi e-shopu. kVyplate jsou odměny, na které má nárok a ještě
 * nepřišly, i před schválením, podle splatnosti. Za co nic nedostane a co se
 * zrušilo, tu není. Tvar položky a její stavy popisuje docs/api.md.
 *
 * `shop` = řádek e-shopu. Null = účet v e-shopu není, nebo není aktivní.
 */
export async function penezenkaProApi(sql, shop, userId) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    const ucet = await ucetEshopu(tx, shop.id, userId);
    if (!ucet) return null;
    const odmeny = await odmenyUctu(tx, shop.id, ucet.contact_id);
    const { faktury_email: fakturyEmail } = await nastaveniPoptavek(tx, shop.id);

    const osloveni = ucet.pletarka_id === null ? [] : await tx`
      SELECT o.id, o.stav, ${viditelnaSql(tx, plnyPristupSql(tx))} AS v_uctu
        FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id JOIN pletarky p ON p.id = o.pletarka_id
       WHERE o.pletarka_id = ${ucet.pletarka_id} AND q.shop_id = ${shop.id}
    `;
    const videne = new Set(osloveni.filter((o) => o.v_uctu).map((o) => Number(o.id)));
    const jeji = osloveni.filter((o) => ['vybrana', 'zrusena'].includes(o.stav)).map((o) => o.id);
    const nerozhodnute = (jeji.length ? await nactiZakazky(tx, { osloveniIds: jeji }) : []).filter((z) => !z.odmena);
    const udaje = ucet.pletarka_id === null ? null : udajeProApi(ucet, await udajeKVyplate(tx, ucet.pletarka_id));

    const schvalene = odmeny.map((odm) => polozkaOdmeny(odm, videne));
    const polozka = (z) => polozkaZakazky(z, videne, udaje.ucetKonec);
    const kVyplaceni = [...schvalene.filter((o) => o.stav === 'platba'), ...nerozhodnute.filter((z) => narokNaOdmenu(z)).map(polozka)];
    return {
      profil: ucet.pletarka_id !== null,
      udaje,
      fakturaKam: fakturyEmail || brandReplyTo(shop) || null,
      rozpracovano: nerozhodnute.filter((z) => ROZPRACOVANE.includes(krokProPletarku(z))).map(polozka),
      kVyplate: kVyplaceni.sort((a, b) => (a.splatnost ?? BEZ_DNE).localeCompare(b.splatnost ?? BEZ_DNE)),
      vyplaceno: poLetech(schvalene.filter((o) => o.stav === 'vyplacena')),
    };
  });
}

/**
 * PDF dokladu (GET …/penezenka/:id/pdf). Jen platná odměna toho účtu s dokladem od
 * nás, který už PDF má: cizí, zrušená i vlastní faktura je 'odmena-nenalezena'.
 * Vrací { soubor: { full, name, mime } } | { chyba: 'ucet-nenalezen' | 'odmena-nenalezena' }.
 */
export async function dokladProApi(sql, shop, userId, id) {
  const ucet = await ucetEshopu(sql, shop.id, userId);
  if (!ucet) return { chyba: 'ucet-nenalezen' };
  const odm = (await odmenyUctu(sql, shop.id, ucet.contact_id)).find((o) => o.public_id === id);
  if (!odm || !maPdf(odm)) return { chyba: 'odmena-nenalezena' };
  return { soubor: { full: path.join(MEDIA_DIR, path.basename(odm.soubor)), name: nazevPdf(odm), mime: 'application/pdf' } };
}

// ── Zápisy ─────────────────────────────────────────────────────
//
// Vracejí { ok: true, penezenka } z penezenkaProApi(), nebo { chyba } s kódem API,
// u 'neplatna-data' a 'ucet-neplatny' i `chyby` { pole: kód }. Volby pro testy:
// posli, znacka a push jako v src/pletarky-odmeny.js.

/** Tělo zápisu jako objekt: pole, text ani null žádné údaje nenesou. */
const objekt = (telo) => (telo && typeof telo === 'object' && !Array.isArray(telo) ? telo : {});

/** Po zápisu Peněženka tak, jak vypadá teď. */
async function poZapisu(sql, shop, userId, vysledek) {
  if (vysledek.chyba) return vysledek;
  const penezenka = await penezenkaProApi(sql, shop, userId);
  return penezenka ? { ok: true, penezenka } : { chyba: 'ucet-nenalezen' };
}

/** Zápis, ke kterému musí účet mít profil: `uloz(pletarkaId)`. */
async function zapisProfilu(sql, shop, userId, uloz) {
  const ucet = await ucetEshopu(sql, shop.id, userId);
  if (!ucet) return { chyba: 'ucet-nenalezen' };
  if (ucet.pletarka_id === null) return { chyba: 'pletarka-nenalezena' };
  return poZapisu(sql, shop, userId, await uloz(ucet.pletarka_id));
}

/**
 * Údaje k výplatě z účtu (POST …/penezenka/udaje), tělo { jmeno, ulice, mesto, psc,
 * narozeni, ucet }: pole, které chybí, zůstane uložené (ulozUdaje()). Když se číslo
 * účtu změnilo na jiné, odejde jí po zápisu e-mail.
 */
export function ulozUdajeZApi(sql, shop, userId, telo, { posli = sendEmailPletarce, znacka = znackaProPletarky, log = null } = {}) {
  return zapisProfilu(sql, shop, userId, async (pletarkaId) => {
    const v = await ulozUdaje(sql, pletarkaId, objekt(telo), { log });
    if (v.ucetZmenen) {
      posliZmenuUctu(sql, pletarkaId, { posli, znacka, log }).catch((err) => {
        log?.error?.({ pletarka: pletarkaId, chyba: textChyby(err) }, 'E-mail o změně účtu pletařce neodešel');
      });
    }
    return v;
  });
}

/** Souhlas s vyúčtováním, nebo jeho zrušení (POST …/penezenka/vyuctovani), tělo { souhlas, zneni } pro ulozVyuctovani(). */
export function ulozVyuctovaniZApi(sql, shop, userId, telo, { log = null } = {}) {
  const { souhlas, zneni } = objekt(telo);
  return zapisProfilu(sql, shop, userId, (pletarkaId) => ulozVyuctovani(sql, pletarkaId, { souhlas, zneni }, { log }));
}

/** „Nesedí to“ k dokladu (POST …/penezenka/:id/nesouhlas), tělo { text }. Obsluha dostane upozornění, stejný text podruhé už ne. */
export async function ulozNesouhlasZApi(sql, shop, userId, id, telo, { push = sendPushOpravnenym, log = null } = {}) {
  const ucet = await ucetEshopu(sql, shop.id, userId);
  if (!ucet) return { chyba: 'ucet-nenalezen' };
  if (!jeVerejneId(id)) return { chyba: 'odmena-nenalezena' };
  const v = await ulozNesouhlas(sql, { shopId: shop.id, contactId: ucet.contact_id, publicId: id, text: objekt(telo).text, log });
  if (v.bezeZmeny === false) oznamNesouhlas(sql, v.id, { push, log });
  return poZapisu(sql, shop, userId, v);
}
