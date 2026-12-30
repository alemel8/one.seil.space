/**
 * Měsíční uzávěrka pro POHODU: jeden soubor XML se všemi doklady měsíce,
 * z nichž účetní počítá přiznání k DPH a kontrolní hlášení (zadání majitele
 * 29. 12. 2026).
 *
 * Do měsíce patří doklad podle dne, kdy vstupuje do přiznání, ne podle
 * vystavení: vydaná a přijatá faktura podle DUZP (bez něj den vystavení),
 * dobropis podle pozdějšího z dnů opravy a vystavení (§ 42 odst. 6 ZDPH),
 * účtenka podle svého data. Storno se neposílá.
 *
 * Každý doklad odejde jednou. Co už v POHODĚ je (import, dřívější export,
 * platná uzávěrka), se vynechá. Doklad ze starších měsíců, který ještě
 * neodešel, je opozdilý:
 *   - přijatá faktura nebo účtenka s odpočtem, i faktura ze zahraničí
 *     k samovyměření, se uplatní v tomto měsíci (`_uplatnit`), do kontrolního
 *     hlášení jde s původním DUZP,
 *   - ostatní zůstávají ve svém měsíci a uzávěrka upozorní na dodatečné
 *     přiznání.
 *
 * Kontroly nic neopravují. Úroveň `chyba` znamená špatné DPH nebo hlášení
 * a vytvoření souboru chce výslovné potvrzení, `varovani` je k posouzení.
 *
 * Zálohové faktury a interní doklady výplat se do souboru nedávají: DPH neovlivní
 * a bez předkontací účetní by v POHODĚ vznikly nezaúčtované. Stránka je jen
 * vyjmenuje. Výjimkou jsou interní doklady Vyměření DPH (src/samovymereni.js).
 */

import crypto from 'node:crypto';
import { buildPohodaXml } from './pohoda.js';
import { czkSql, denDphSql, doplnProPohodu, sPolozkami } from './pohoda-doklady.js';
import {
  LIMIT_KH, bezPredkontace, cleneni, hotoveVCiziMene, isCashReceipt, isVatDeductible, jeVydany, kSamovymereni, menaKod, mimoPriznani,
  nastaveniPohody, odchylkaSazby, predkontace, zahranicniDodavatel,
} from './pohoda-uctovani.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { chybiUdaje, prehledSamovymereni } from './samovymereni.js';
import { dicDoHlaseni, dicNaDoklad, maCiziPredponu } from './staty.js';
import { jejiFaktura } from './udaje-dodavatele.js';
import { STAVY_ZAPLACENE_KARTY } from './danovy-doklad.js';

/** Kolik měsíců zpátky se hledají opozdilé doklady. */
export const OPOZDENE_MESICU = 3;
const ZAMEK_UZAVERKY = 52_120;

export class ChybaUzaverky extends Error {
  constructor(kod) { super(kod); this.kod = kod; }
}

/** „2026-12“ → { mesic, od, do, pristi }, jinak null. */
export function obdobiMesice(mesic) {
  const m = /^(20\d{2})-(0[1-9]|1[0-2])$/.exec(String(mesic ?? ''));
  if (!m) return null;
  const [r, n] = [Number(m[1]), Number(m[2])];
  const posun = (k) => {
    const d = new Date(Date.UTC(r, n - 1 + k, 1));
    return d.toISOString().slice(0, 10);
  };
  return { mesic: m[0], od: `${m[0]}-01`, do: pridejDny(posun(1), -1), pristi: posun(1), opozdeneOd: posun(-OPOZDENE_MESICU) };
}

/** Předchozí měsíc pražského dne, výchozí volba stránky. */
export function predchoziMesic(now = new Date()) {
  return pridejDny(`${prazskeDatum(now).slice(0, 7)}-01`, -1).slice(0, 7);
}

/** Den, podle kterého doklad patří do přiznání. */
export function denDph(d) {
  if (d._type === 'receipt') return jenDatum(d.receipt_date);
  const vystaveni = jenDatum(d.issue_date);
  const duzp = jenDatum(d.taxable_date) ?? vystaveni;
  return d.type === 'dobropis' && vystaveni > duzp ? vystaveni : duzp;
}

/**
 * Otisk údajů, které jdou do POHODY, u přijaté faktury i to, že patří k samovyměření.
 * Úhrada v něm není, tu POHODA z XML nebere.
 */
export function otiskDokladu(d) {
  const cislo = (n) => Number(n || 0).toFixed(2);
  const data = d._type === 'receipt'
    ? [d.number, d.vendor, d.vendor_ico, d.vendor_dic, cislo(d.amount), cislo(d.vat_amount), cislo(d.total_amount), menaKod(d.currency),
      jenDatum(d.receipt_date), d.payment_method, d.vat_deductible !== false]
    : [d.type, d.number, d.client_name, d.client_ico, d.client_dic, d.supplier, d.supplier_ico, dicDoHlaseni(d.supplier_dic),
      cislo(d.amount), cislo(d.vat_amount), cislo(d.total_amount), menaKod(d.currency),
      jenDatum(d.issue_date), jenDatum(d.taxable_date), d.vat_deductible !== false,
      (d._items || []).map((i) => [i.name, cislo(i.amount), cislo(i.vat_amount), cislo(i.vat_rate)]),
      ...(kSamovymereni(d) ? ['samovyměření'] : [])];
  return crypto.createHash('sha256').update(JSON.stringify(data.map((x) => x ?? ''))).digest('hex').slice(0, 32);
}

/** Druh dokladu pro přehled a záznam uzávěrky. */
export function druhDokladu(d) {
  if (d._type === 'receipt') return isCashReceipt(d) ? 'uctenka-hotove' : 'uctenka-zavazek';
  if (d.type === 'received') return Number(d.total_amount) < 0 ? 'prijaty-dobropis' : 'prijata';
  return d.type === 'dobropis' ? 'dobropis' : d.doklad_k_platbe ? 'platba' : 'vydana';
}

export const DRUHY = Object.freeze({
  vydana: 'Vydané faktury',
  platba: 'Doklady k přijaté platbě',
  dobropis: 'Dobropisy',
  prijata: 'Přijaté faktury',
  'prijaty-dobropis': 'Přijaté dobropisy',
  'uctenka-hotove': 'Účtenky v hotovosti (Pokladna)',
  'uctenka-zavazek': 'Účtenky kartou a převodem (Ostatní závazky)',
});
const PORADI = Object.keys(DRUHY);

const dph = (d) => Number(d.vat_amount || 0) !== 0;

/** Odpočet i samovyměření z přijatého dokladu jde uplatnit i v pozdějším měsíci (§ 73 odst. 3 a § 104 odst. 7 ZDPH). */
const jdeUplatnitPozdeji = (d) => !jeVydany(d) && isVatDeductible(d) && (dph(d) || kSamovymereni(d));

/** Měsíc platné uzávěrky, se kterou doklad odešel do POHODY. */
const souborSql = (sql, vazba) => sql`(
  SELECT MAX(u.mesic)::text FROM uzaverky_doklady x JOIN uzaverky u ON u.id = x.uzaverka_id
   WHERE ${vazba} AND u.zrusena_at IS NULL) AS _soubor`;

/**
 * Doklady měsíce a opozdilé ze starších měsíců, které ještě neodešly. Každý má
 * `_mesic` (první den měsíce), do jehož přiznání patří. K odeslaným se počítají
 * i opozdilé, které šly souborem tohoto měsíce: účetní je zpracuje až po importu.
 */
export async function dokladyMesice(sql, obdobi) {
  const den = denDphSql(sql);
  const faktury = await sPolozkami(sql, await sql`
    SELECT i.*, ${czkSql(sql)}, o.number AS opravuje_number, COALESCE(o.doklad_k_platbe, FALSE) AS opravuje_platbu,
           (i.pohoda_v_evidenci OR i.pohoda_exported_at IS NOT NULL) AS _odeslany, ${souborSql(sql, sql`x.invoice_id = i.id`)},
           (SELECT c.id FROM crm_companies c WHERE c.id = i.crm_company_id AND ${jejiFaktura(sql)}) AS _firma,
           EXISTS (SELECT 1 FROM invoice_emails e WHERE e.invoice_id = i.id AND e.status = 'odeslano') AS _emailem
      FROM accounting_invoices i
      LEFT JOIN accounting_invoices o ON o.id = i.opravuje_invoice_id
     WHERE i.type IN ('issued', 'dobropis', 'received') AND i.status <> 'Storno'
       AND (${den} BETWEEN ${obdobi.opozdeneOd}::date AND ${obdobi.do}::date
         -- i s DUZP, které se po odeslání opravilo na starší měsíc
         OR i.id IN (SELECT x.invoice_id FROM uzaverky_doklady x JOIN uzaverky u ON u.id = x.uzaverka_id
                      WHERE u.mesic = ${obdobi.od}::date AND u.zrusena_at IS NULL))
     ORDER BY ${den}, i.created_at, i.id`);
  const uctenky = await sql`
    SELECT r.*, castka_czk(r.total_amount, r.currency, r.receipt_date - 1)::float8 AS _czk,
           r.pohoda_exported_at IS NOT NULL AS _odeslany, ${souborSql(sql, sql`x.receipt_id = r.id`)} FROM receipts r
     WHERE r.status <> 'Storno' AND r.receipt_date BETWEEN ${obdobi.opozdeneOd}::date AND ${obdobi.do}::date
     ORDER BY r.receipt_date, r.id`;
  const vse = [...faktury, ...uctenky.map((r) => ({ ...r, _type: 'receipt' }))].map((d) => {
    const _den = denDph(d);
    const mesic = `${_den.slice(0, 7)}-01`;
    const soubor = d._odeslany ? d._soubor : obdobi.od;
    const _uplatnit = soubor > mesic && jdeUplatnitPozdeji(d) ? soubor : null;
    return { ...d, _den, _druh: druhDokladu(d), _uplatnit, _mesic: _uplatnit ?? mesic };
  }).sort((a, b) => PORADI.indexOf(a._druh) - PORADI.indexOf(b._druh));
  return {
    nove: vse.filter((d) => !d._odeslany && d._den >= obdobi.od),
    opozdene: vse.filter((d) => !d._odeslany && d._den < obdobi.od),
    odeslane: vse.filter((d) => d._odeslany && [d._mesic, d._soubor].includes(obdobi.od)),
  };
}

const odkazDokladu = (d) => (d._type === 'receipt'
  ? { popis: d.internal_number || d.number || d.vendor || `účtenka ${d.id}`, url: `/ucetnictvi/uctenky/${d.id}` }
  : { popis: d.internal_number || d.number, url: `/ucetnictvi/${d.type === 'received' ? 'prijate' : 'vydane'}-faktury/${d.id}` });

/**
 * Odkaz tam, kde se údaje dodavatele doplní: na firmu, která je do svých dokladů propíše (`_firma`), jinak na doklad.
 * `doklad` je náhrada pro člověka bez práva k Firmám.
 */
function odkazyDodavatelu(vybrane) {
  const podle = new Map();
  for (const d of vybrane) {
    const klic = d._firma ?? d;
    podle.set(klic, [...(podle.get(klic) ?? []), d]);
  }
  return [...podle.values()].map(([prvni, ...dalsi]) => (prvni._firma
    ? { popis: `${prvni.supplier}${dalsi.length ? ` (${dalsi.length + 1}×)` : ''}`, url: `/crm/firmy/${prvni._firma}?upravit=1`, doklad: odkazDokladu(prvni).url }
    : { popis: `${prvni.supplier} ${prvni.number ?? ''}`.trim(), url: odkazDokladu(prvni).url }));
}

const nadLimitem = (d) => Math.abs(Number(d._czk ?? d.total_amount ?? 0)) > LIMIT_KH;
/** Přijatý doklad s odpočtem, který je v kontrolním hlášení jmenovitě, s DIČ dodavatele (B.2). */
const jmenoviteVHlaseni = (d) => dph(d) && isVatDeductible(d) && nadLimitem(d);

/** O kolik je celková částka vyšší než základ s DPH, v hlavičce nebo v položkách, podle toho, kde je rozdíl větší. */
function rozdilSouctu(d) {
  const rozdil = (radky) => Number(d.total_amount || 0) - radky.reduce((s, r) => s + Number(r.amount || 0) + Number(r.vat_amount || 0), 0);
  const [hlavicka, polozky] = [rozdil([d]), d._items?.length ? rozdil(d._items) : 0];
  return Math.abs(polozky) > Math.abs(hlavicka) ? polozky : hlavicka;
}
/** DPH neodpovídá sazbě. Tolerance je na zaokrouhlení: v korunách 1, v cizí měně 0,05 (1 euro by bylo přes 20 Kč). */
const sazbaNesedi = (d) => odchylkaSazby(d) > (menaKod(d.currency) === 'CZK' ? 1 : 0.05);
/** Přijatý doklad, na kterém je kromě zdaněného plnění i částka mimo DPH (platby mobilem na faktuře operátora). DPH k základu sedí. */
const castMimoDph = (d) => !jeVydany(d) && dph(d) && rozdilSouctu(d) * Math.sign(d.amount) > 1 && !sazbaNesedi(d);
/** Účtenka ze zahraničí: v cizí měně bez českého DIČ, nebo s cizím DIČ. */
const ciziUctenka = (d) => {
  const dic = dicNaDoklad(d.vendor_dic);
  return !dic.startsWith('CZ') && (Boolean(dic) || maCiziPredponu(d.vendor_dic) || menaKod(d.currency) !== 'CZK');
};

/**
 * Kontroly jednotlivých dokladů, bez databáze. `nastaveni` je nastaveniPohody()
 * ze src/pohoda-uctovani.js. Vrací [{ uroven, kod, text, odkazy }].
 */
export function kontrolyDokladu(doklady, nastaveni = {}) {
  const nalezy = [];
  const pridej = (uroven, kod, text, vybrane) => {
    if (vybrane.length) nalezy.push({ uroven, kod, text, odkazy: vybrane.map(odkazDokladu) });
  };
  const faktury = doklady.filter((d) => d._type !== 'receipt');
  const vydane = faktury.filter((d) => d.type !== 'received');
  const prijate = faktury.filter((d) => d.type === 'received');
  const uctenky = doklady.filter((d) => d._type === 'receipt');

  pridej('chyba', 'soucet', 'Základ a DPH nedávají celkovou částku dokladu.',
    doklady.filter((d) => Math.abs(rozdilSouctu(d)) > 1 && !castMimoDph(d)));
  pridej('chyba', 'dic-dodavatele', 'Doklad nad 10 000 Kč s odpočtem DPH nemá platné DIČ dodavatele, kontrolní hlášení ho vyžaduje. Doplňte ho na dokladu, nebo dodavateli ve Firmách, odkud se do jeho faktur propíše.',
    [...prijate.filter((d) => !dicNaDoklad(d.supplier_dic)), ...uctenky.filter((d) => !dicNaDoklad(d.vendor_dic))].filter(jmenoviteVHlaseni));
  pridej('chyba', 'cizi-dph', 'Faktura ze zahraničí má DPH s odpočtem. Odečíst jde jen česká DPH od dodavatele s DIČ CZ…, cizí ne. Pošlete mu naše DIČ a chtějte fakturu bez DPH. Když ji nevystaví, na faktuře odpočet vypněte a řekněte účetní, že službu má samovyměřit.',
    prijate.filter((d) => dph(d) && isVatDeductible(d) && zahranicniDodavatel(d) && !dicNaDoklad(d.supplier_dic).startsWith('CZ')));
  pridej('chyba', 'cizi-dph-uctenka', 'Účtenka ze zahraničí má DPH s odpočtem. Odečíst jde jen česká DPH, na účtence odpočet vypněte.',
    uctenky.filter((d) => dph(d) && isVatDeductible(d) && ciziUctenka(d)));
  pridej('chyba', 'cislo-dodavatele', 'Přijatá faktura nad 10 000 Kč nemá číslo od dodavatele, kontrolní hlášení ho vyžaduje.',
    prijate.filter((d) => dph(d) && nadLimitem(d) && !String(d.number ?? '').trim()));
  pridej('chyba', 'hotove-cizi', 'Účtenka v cizí měně placená hotově do korunové pokladny nejde. Přepište ji na koruny (cizí DPH bez odpočtu), nebo ji účetní zadá ručně.',
    uctenky.filter(hotoveVCiziMene));
  pridej('varovani', 'sazba', 'DPH neodpovídá sazbě 21 ani 12 %. Zkontrolujte základ a DPH podle dokladu.',
    doklady.filter(sazbaNesedi));
  pridej('varovani', 'mimo-dph', 'Celková částka je vyšší než základ s DPH, rozdíl jde do POHODY mimo DPH. Tak to má být třeba u plateb mobilem na faktuře operátora, jinak částky opravte.',
    doklady.filter(castMimoDph));
  pridej('varovani', 'predkontace', 'Doklad nemá předkontaci ani vzor v předchozím dokladu partnera. POHODA ho zaúčtuje výchozí předkontací, účtenku placenou kartou nebo převodem nechá nezaúčtovanou. Zkratku z POHODY doplňte na dokladu, u účtenek v Nastavení firmy podle kategorie.',
    doklady.filter((d) => bezPredkontace(d, nastaveni)));
  pridej('varovani', 'predkontace-odhad', 'Předchozí faktury dodavatele mají v POHODĚ různé předkontace. Doklad dostane tu z poslední z nich, podle účelu nákupu ji na dokladu případně změňte.',
    prijate.filter((d) => d._vzor?.ruzne && predkontace(d, nastaveni) === d._vzor.predkontace));
  pridej('varovani', 'odpocet-mimo', 'Faktura má odpočet DPH, ale její členění (vlastní, nebo převzaté z předchozí faktury dodavatele) ji do přiznání nepustí. Opravte členění, nebo odpočet vypněte.',
    prijate.filter((d) => dph(d) && isVatDeductible(d) && mimoPriznani(cleneni(d))));
  pridej('varovani', 'cleneni', 'Vydaný doklad bez DPH nemá členění DPH. Doplňte ho na dokladu podle toho, proč na něm DPH není (dodání do EU, vývoz, osvobozené plnění).',
    vydane.filter((d) => !cleneni(d)));
  pridej('varovani', 'dic-odberatele', 'Odběratel má IČO, ale chybí DIČ, a doklad je nad 10 000 Kč. Pokud je plátce DPH, DIČ doplňte.',
    vydane.filter((d) => d.client_ico && !d.client_dic && nadLimitem(d)));
  pridej('varovani', 'duzp', 'Přijatá faktura s DPH nemá vyplněné DUZP, bere se datum vystavení. Zkontrolujte ho podle dokladu.',
    prijate.filter((d) => dph(d) && !d.taxable_date));
  const samovymerit = prijate.filter(kSamovymereni);
  const bezUdaju = samovymerit.filter(chybiUdaje);
  if (bezUdaju.length) {
    nalezy.push({ uroven: 'varovani', kod: 'zahranici', odkazy: odkazyDodavatelu(bezUdaju),
      text: 'Dodavatel ze zahraničí nemá vyplněný stát, nebo je z EU a nemá platné DIČ. Podle nich účetní pozná řádek přiznání. Doplňte je dodavateli ve Firmách, do jeho dokladů se propíšou, nebo přímo na dokladu. Když DIČ opravdu nemá, nechte ho prázdné.' });
  }
  pridej('varovani', 'bez-ico', 'Přijatá faktura bez DPH nemá IČO ani DIČ dodavatele. Pokud je ze zahraničí, doplňte mu stát a DIČ, jinak se u ní DPH nesamovyměří.',
    prijate.filter((d) => !dph(d) && !zahranicniDodavatel(d) && !dicNaDoklad(d.supplier_dic) && !String(d.supplier_ico ?? '').trim()));
  pridej('varovani', 'dobropis-neodeslan', 'Dobropis zákazníkovi neodešel e-mailem. Snížení daně u plátce platí až za měsíc, kdy ho dostane.',
    vydane.filter((d) => d.type === 'dobropis' && d.client_dic && !d._emailem));
  pridej('varovani', 'vraceni-jindy', 'Dobropis k přijaté platbě má jiný měsíc, než kdy se peníze skutečně vrátily. Rozhoduje den vrácení.',
    vydane.filter((d) => d.opravuje_platbu && d.paid_date && jenDatum(d.paid_date).slice(0, 7) !== d._den.slice(0, 7)));
  pridej('varovani', 'nevraceno', 'Peníze z dobropisu k přijaté platbě se ještě nevrátily (nebo nejsou spárované v bance).',
    vydane.filter((d) => d.opravuje_platbu && d.status !== 'Zaplacena'));
  return nalezy;
}

/** Kontroly, které potřebují objednávky a banku: co v dokladech měsíce chybí. */
export async function kontrolyMesice(sql, obdobi, { now = new Date() } = {}) {
  const nalezy = [];
  const objednavky = (rs) => rs.map((o) => ({ popis: `#${o.order_number}`, url: `/ucetnictvi/objednavky/${o.id}?tab=doklady` }));
  const pridej = (uroven, kod, text, odkazy, pocet = odkazy.length) => {
    if (pocet) nalezy.push({ uroven, kod, text, odkazy });
  };
  if (prazskeDatum(now) <= obdobi.do) {
    nalezy.push({ uroven: 'varovani', kod: 'neskoncil', text: 'Měsíc ještě neskončil, další doklady přibudou.', odkazy: [] });
  }

  // Daň vznikla přijetím peněz (převod, karta) nebo odesláním (dobírka), doklad ale není.
  const bezFaktury = await sql`
    SELECT o.id, o.order_number, o.status FROM shop_orders o
      LEFT JOIN LATERAL (
        SELECT p.paid_date FROM accounting_invoices p
         WHERE p.order_id = o.id AND p.type = 'proforma' AND p.status = 'Zaplacena' ORDER BY p.created_at DESC LIMIT 1) z ON TRUE
      CROSS JOIN LATERAL (SELECT CASE o.payment_method
         WHEN 'Bankovní převod' THEN z.paid_date
         WHEN 'Platba kartou' THEN COALESCE((o.paid_at AT TIME ZONE 'Europe/Prague')::date,
           CASE WHEN o.status = ANY(${STAVY_ZAPLACENE_KARTY}) AND o.id NOT LIKE 'rec%' THEN (o.created_at AT TIME ZONE 'Europe/Prague')::date END)
         WHEN 'Dobírka' THEN CASE WHEN o.status <> 'Stornována' THEN (o.warehouse_sent_at AT TIME ZONE 'Europe/Prague')::date END
       END AS den) d
     WHERE d.den BETWEEN ${obdobi.opozdeneOd}::date AND ${obdobi.do}::date
       AND NOT EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.order_id = o.id AND i.type = 'issued' AND i.status <> 'Storno')
     ORDER BY d.den, o.id`;
  pridej('chyba', 'bez-faktury', 'Zaplacená nebo odeslaná objednávka nemá fakturu, DPH z ní by v přiznání chyběla.',
    objednavky(bezFaktury.filter((o) => o.status !== 'Stornována')));
  pridej('chyba', 'storno-bez-dokladu', 'Stornovaná objednávka byla zaplacená a nemá doklad k přijaté platbě ani dobropis. Vystavíte je tlačítkem na detailu objednávky.',
    objednavky(bezFaktury.filter((o) => o.status === 'Stornována')));

  const bezDobropisu = await sql`
    SELECT o.id, o.order_number FROM shop_orders o JOIN accounting_invoices i ON i.order_id = o.id
     WHERE o.status = 'Stornována' AND i.type = 'issued' AND i.status <> 'Storno' AND i.total_amount > 0
       AND COALESCE(i.taxable_date, i.issue_date) BETWEEN ${obdobi.opozdeneOd}::date AND ${obdobi.do}::date
       AND NOT EXISTS (SELECT 1 FROM accounting_invoices d WHERE d.opravuje_invoice_id = i.id AND d.type = 'dobropis' AND d.status <> 'Storno')
     ORDER BY o.id`;
  pridej('varovani', 'storno-bez-dobropisu', 'Stornovaná objednávka má fakturu bez dobropisu, DPH by se odvedla z neuskutečněného prodeje.', objednavky(bezDobropisu));

  const pohyby = await sql`
    SELECT type, amount, currency, counterparty_name, transaction_date::text AS den, bank_account_id FROM accounting_bank_transactions
     WHERE transaction_date BETWEEN ${obdobi.od}::date AND ${obdobi.do}::date
       AND matched_invoice_id IS NULL AND matched_receipt_id IS NULL AND matched_interni_doklad_id IS NULL
     ORDER BY transaction_date, id`;
  const banka = (type, ucet) => `/ucetnictvi/banka?${ucet ? `ucet=${ucet}&` : ''}type=${type}&likvidace=ne`;
  pridej('varovani', 'prijata-platba', 'Přijatá platba nemá doklad. Může k ní chybět vydaná faktura, a tím DPH na výstupu.',
    pohyby.filter((t) => t.type === 'credit').map((t) => ({
      popis: `${ceskeDatum(t.den)} ${Number(t.amount).toLocaleString('cs-CZ', { minimumFractionDigits: 2 })} ${t.currency} ${t.counterparty_name || ''}`.trim(), url: banka('credit', t.bank_account_id),
    })));
  const odchozich = pohyby.filter((t) => t.type !== 'credit').length;
  pridej('varovani', 'banka', `Odchozí platby bez dokladu: ${odchozich}. Může k nim chybět přijatá faktura nebo účtenka.`,
    [{ popis: 'Otevřít Banku', url: banka('debit') }], odchozich);

  // Doklady odeslané v uzávěrkách, které se potom změnily: v POHODĚ je stará podoba.
  const poslane = await sql`
    SELECT d.invoice_id, d.receipt_id, d.cislo, d.otisk FROM uzaverky_doklady d
      JOIN uzaverky u ON u.id = d.uzaverka_id
     WHERE u.zrusena_at IS NULL AND u.mesic BETWEEN ${obdobi.opozdeneOd}::date AND ${obdobi.od}::date`;
  if (poslane.length) {
    const faktury = await sPolozkami(sql, await sql`
      SELECT i.*, ${czkSql(sql)} FROM accounting_invoices i WHERE i.id = ANY(${poslane.map((p) => p.invoice_id).filter(Boolean)})`);
    const uctenky = await sql`SELECT * FROM receipts WHERE id = ANY(${poslane.map((p) => p.receipt_id).filter(Boolean)})`;
    const ted = new Map([...faktury.map((f) => [`f${f.id}`, f]), ...uctenky.map((r) => [`u${r.id}`, { ...r, _type: 'receipt' }])]);
    const zmenene = poslane.flatMap((p) => {
      const d = ted.get(p.invoice_id ? `f${p.invoice_id}` : `u${p.receipt_id}`);
      if (!d) return [{ popis: `${p.cislo} (smazaný)`, url: null }];
      if (d.status === 'Storno') return [{ ...odkazDokladu(d), popis: `${p.cislo} (storno)` }];
      if (otiskDokladu(d) === p.otisk) return [];
      // Samo doplněné DIČ (src/udaje-dodavatele.js) v POHODĚ chybí jen dokladu, který ho v hlášení
      // potřebuje: s odpočtem nad limitem (B.2) a ze zahraničí každému (A.2 limit nemá).
      const bezDic = { ...d, supplier_dic: '' };
      if (!jmenoviteVHlaseni(d) && ![d, bezDic].some(kSamovymereni) && otiskDokladu(bezDic) === p.otisk) return [];
      return [odkazDokladu(d)];
    });
    pridej('varovani', 'zmenene', 'Doklady se změnily až po odeslání do POHODY. Opravte je i tam.', zmenene);
  }
  return nalezy;
}

/** DPH měsíce orientačně, v korunách kurzem ČNB: { vystup, odpocet, rozdil, bezKurzu }. */
async function souhrnDph(sql, doklady) {
  const ids = doklady.filter((d) => d._type !== 'receipt').map((d) => d.id);
  const [f] = await sql`
    SELECT COALESCE(SUM(k.czk) FILTER (WHERE i.type <> 'received'), 0)::float8 AS vystup,
           COALESCE(SUM(k.czk) FILTER (WHERE i.type = 'received' AND i.vat_deductible IS NOT FALSE), 0)::float8 AS odpocet,
           COUNT(*) FILTER (WHERE k.czk IS NULL)::int AS bez_kurzu
      FROM accounting_invoices i
      CROSS JOIN LATERAL (SELECT castka_czk(i.vat_amount, i.currency, (${denDphSql(sql)}) - 1) AS czk) k
     WHERE i.id = ANY(${ids})`;
  const uctenky = doklady.filter((d) => d._type === 'receipt' && isVatDeductible(d) && menaKod(d.currency) === 'CZK')
    .reduce((s, r) => s + Number(r.vat_amount || 0), 0);
  const odpocet = f.odpocet + uctenky;
  return { vystup: f.vystup, odpocet, rozdil: f.vystup - odpocet, bezKurzu: f.bez_kurzu };
}

/**
 * Samovyměření měsíce s `vSouboru`: daň k faktuře nesou interní doklady ze souboru, účetní je
 * nesmí vyměřit znovu. U odeslané rozhoduje uložené XML, nastavení se mezitím mohlo změnit.
 */
async function samovymereniMesice(sql, doklady, nastaveni) {
  const prehled = prehledSamovymereni(doklady);
  const vXml = await sql`
    SELECT x.invoice_id FROM uzaverky_doklady x JOIN uzaverky u ON u.id = x.uzaverka_id
     WHERE x.invoice_id = ANY(${prehled.doklady.map((r) => r.doklad.id)}) AND u.zrusena_at IS NULL
       AND strpos(u.xml, 'id="prizn-' || x.invoice_id || '"') > 0`;
  const vymerene = new Set(vXml.map((r) => r.invoice_id));
  const vSouboru = (r) => (r.doklad._odeslany ? vymerene.has(r.doklad.id) : nastaveni.vymereni && r.kVymereni);
  return { ...prehled, doklady: prehled.doklady.map((r) => ({ ...r, vSouboru: vSouboru(r) })) };
}

/** Všechno pro stránku uzávěrky i pro vytvoření souboru. */
export async function pripravUzaverku(sql, obdobi, { now = new Date() } = {}) {
  const [firma] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const nastaveni = nastaveniPohody(firma ?? {});
  const d = await dokladyMesice(sql, obdobi);
  const doplnene = await doplnProPohodu(sql, [...d.nove, ...d.opozdene]);
  const [nove, opozdene] = [doplnene.slice(0, d.nove.length), doplnene.slice(d.nove.length)];

  const kontroly = [...kontrolyDokladu(doplnene, nastaveni), ...await kontrolyMesice(sql, obdobi, { now })];
  const uplatnene = opozdene.filter((x) => x._uplatnit);
  const dodatecne = opozdene.filter((x) => !x._uplatnit);
  if (uplatnene.length) {
    kontroly.push({ uroven: 'varovani', kod: 'opozdene-odpocet', odkazy: uplatnene.map(odkazDokladu),
      text: 'Přijaté faktury a účtenky ze starších měsíců, které z One SEIL ještě neodešly. Odpočet, u zahraničních celé samovyměření, se uplatní v tomto měsíci, kontrolní hlášení dostane původní DUZP. Ověřte u účetní, že je v POHODĚ nemá zadané ručně, jinak tam budou dvakrát. Doklad, který tam už je, vyexportujte ze seznamu zvlášť a soubor zahoďte, do uzávěrky se pak nedostane.' });
  }
  if (dodatecne.length) {
    kontroly.push({ uroven: 'varovani', kod: 'opozdene-dodatecne', odkazy: dodatecne.map(odkazDokladu),
      text: 'Doklady ze starších měsíců, které z One SEIL ještě neodešly. Ověřte u účetní, že je v POHODĚ nemá. Zůstanou ve svém měsíci: pokud je přiznání podané, posoudí dodatečné.' });
  }
  const mimo = await sql`
    SELECT (SELECT COUNT(*)::int FROM accounting_invoices WHERE type = 'proforma' AND status <> 'Storno'
              AND issue_date BETWEEN ${obdobi.od}::date AND ${obdobi.do}::date) AS zalohove,
           (SELECT COUNT(*)::int FROM interni_doklady WHERE zrusen_at IS NULL
              AND datum BETWEEN ${obdobi.od}::date AND ${obdobi.do}::date) AS interni`;
  const doPriznani = [...nove, ...d.odeslane, ...opozdene].filter((x) => x._mesic === obdobi.od);
  return {
    obdobi, nastaveni, nove, opozdene, odeslane: d.odeslane, mimo: mimo[0],
    kontroly: kontroly.sort((a, b) => (a.uroven === b.uroven ? 0 : a.uroven === 'chyba' ? -1 : 1)),
    dph: await souhrnDph(sql, doPriznani),
    samovymereni: await samovymereniMesice(sql, doPriznani, nastaveni),
  };
}

/** XML uzávěrky z připravených dokladů. */
export const xmlUzaverky = (doklady, nastaveni, obdobi) => buildPohodaXml(doklady, { ...nastaveni, note: `Uzávěrka ${obdobi.mesic} z one.seil.space` });

/**
 * Vytvoří uzávěrku: soubor uloží a doklady označí jako odeslané, celé v jedné
 * transakci pod zámkem. Chyby kontrol pustí jen s `presto`. Kódy ChybaUzaverky:
 * prazdna, ico, chyby.
 */
export async function vytvorUzaverku(sql, obdobi, { presto = false, uzivatelId = null, now = new Date() } = {}) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK_UZAVERKY})`;
    const p = await pripravUzaverku(tx, obdobi, { now });
    if (!p.nastaveni.ico) throw new ChybaUzaverky('ico');
    if (!presto && p.kontroly.some((k) => k.uroven === 'chyba')) throw new ChybaUzaverky('chyby');
    const doklady = [...p.nove, ...p.opozdene].filter((d) => !hotoveVCiziMene(d));
    if (!doklady.length) throw new ChybaUzaverky('prazdna');

    const [{ poradi }] = await tx`SELECT COALESCE(MAX(poradi), 0) + 1 AS poradi FROM uzaverky WHERE mesic = ${obdobi.od}`;
    const [u] = await tx`
      INSERT INTO uzaverky (mesic, poradi, xml, pocet, kontroly, created_by)
      VALUES (${obdobi.od}, ${poradi}, ${xmlUzaverky(doklady, p.nastaveni, obdobi)}, ${doklady.length},
              ${tx.json(p.kontroly.map(({ uroven, kod, text, odkazy }) => ({ uroven, kod, text, pocet: odkazy.length })))}, ${uzivatelId})
      RETURNING id, public_id, poradi, pocet`;
    await tx`INSERT INTO uzaverky_doklady ${tx(doklady.map((d) => ({
      uzaverka_id: u.id, invoice_id: d._type === 'receipt' ? null : d.id, receipt_id: d._type === 'receipt' ? d.id : null,
      druh: d._druh, cislo: String(d.internal_number || d.number || ''), otisk: otiskDokladu(d),
    })))}`;
    await tx`UPDATE accounting_invoices SET pohoda_exported_at = NOW() WHERE id = ANY(${doklady.filter((d) => d._type !== 'receipt').map((d) => d.id)})`;
    await tx`UPDATE receipts SET pohoda_exported_at = NOW() WHERE id = ANY(${doklady.filter((d) => d._type === 'receipt').map((d) => d.id)})`;
    return u;
  });
}

/**
 * Zruší uzávěrku, kterou účetní do POHODY nenahrála: její doklady se vrátí
 * mezi neodeslané. Doklad, který POHODA mezitím potvrdila importem
 * (pohoda_v_evidenci), odeslaný zůstává.
 */
export async function zrusUzaverku(sql, id, { uzivatelId = null } = {}) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK_UZAVERKY})`;
    const [u] = await tx`
      UPDATE uzaverky SET zrusena_at = NOW(), zrusil = ${uzivatelId} WHERE id = ${id} AND zrusena_at IS NULL RETURNING id, mesic::text AS mesic`;
    if (!u) return null;
    await tx`
      UPDATE accounting_invoices SET pohoda_exported_at = NULL
       WHERE NOT pohoda_v_evidenci AND id IN (SELECT invoice_id FROM uzaverky_doklady WHERE uzaverka_id = ${id})`;
    await tx`UPDATE receipts SET pohoda_exported_at = NULL WHERE id IN (SELECT receipt_id FROM uzaverky_doklady WHERE uzaverka_id = ${id})`;
    return u;
  });
}

/** Uzávěrky měsíce, nejnovější první, bez obsahu souboru. */
export function uzaverkyMesice(sql, obdobi) {
  return sql`
    SELECT u.id, u.public_id, u.poradi, u.pocet, u.created_at, u.zrusena_at, u.kontroly,
           trim(COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')) AS kdo
      FROM uzaverky u LEFT JOIN users p ON p.id = u.created_by
     WHERE u.mesic = ${obdobi.od} ORDER BY u.poradi DESC`;
}
