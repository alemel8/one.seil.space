/**
 * Předkontace a členění DPH podle předchozích dokladů téhož partnera.
 *
 * Účetní v POHODĚ zaúčtuje každého dodavatele po svém: Anthropic, GitHub nebo
 * Resend jako 11Fp s členěním „bez“, WEDOS jako 13Fp a PD. Faktura, která
 * do One SEIL přišla z Disku, tyhle zkratky nezná. Export do POHODY je proto
 * vezme z posledního dokladu téhož partnera, který je má (doplnil je import
 * exportu z POHODY, migrace 050). Bez vzoru rozhodne Nastavení firmy a členění
 * se určí podle DPH na dokladu (src/pohoda-uctovani.js).
 *
 * Partnera pozná podle IČO. Zahraniční dodavatel IČO nemá a jeho název se
 * v POHODĚ liší podle toho, kdo doklad zadal („Anthropic, PBC“ i „Anthropic,
 * PBC @anthropic548 Market Street…“), takže stačí, když jeden název začíná
 * druhým. Faktury ze Stripe mají číslo „PŘEDPONA-pořadí“ s předponou za
 * dodavatele a odběratele (IM69EW9T-0034, 9BF0758D-12647992), ta spojí
 * i doklady, u kterých se název změnil (Anthropic, PBC → Anthropic Ireland).
 *
 * Jeden partner může mít předkontací víc: TOP Distribution prodává tonery pro
 * e-shop (7Fp) a firmě pronajímá auto (operativni), GrapeNet má v řadě 21 jinou
 * předkontaci než v řadě 23. Proto má přednost doklad pro týž e-shop, u vydaných
 * z téže řady, a teprve když žádný není, poslední doklad partnera. U Alzy rozhoduje
 * účel nákupu, který z dokladu poznat nejde: vzor je pak odhad (`ruzne`) a uzávěrka
 * ho dá ke kontrole.
 *
 * Vyúčtování odměny pletařky vzorem není: zkratky má z nastavení e-shopu, ne od
 * účetní, a jménem nebo IČO by je předalo faktuře za něco jiného.
 */

import { vazbaFakturySql } from './doklad-odmeny.js';
import { kSamovymereni, mimoPriznani } from './pohoda-uctovani.js';

const str = (v) => String(v ?? '').trim();

/** IČO jako klíč, stejně jako ico_klic v databázi (migrace 045). */
const icoKlic = (v) => str(v).replace(/[^0-9A-Za-z]/g, '').toUpperCase().replace(/^CZ/, '').replace(/^0+/, '');

/** Název bez diakritiky, mezer a interpunkce: „Anthropic, PBC“ → „anthropicpbc“. */
const klicNazvu = (v) => str(v).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Kratší název než tohle („alza“) jako předpona jiného nestačí, musí se shodovat celý.
const MIN_PREDPONA_NAZVU = 8;

// Kolik posledních dokladů partnera musí mít stejnou předkontaci, aby vzor nebyl jen odhad.
const POSLEDNICH = 5;

/** Předpona čísla faktury ze Stripe: osm znaků, pomlčka, pořadí. */
function predponaStripe(cislo) {
  const m = str(cislo).toUpperCase().match(/^([0-9A-Z]{8})-\d+$/);
  return m ? m[1] : null;
}

function partner(doc) {
  const vydana = doc.type !== 'received';
  return {
    ico: icoKlic(vydana ? doc.client_ico : doc.supplier_ico),
    nazev: klicNazvu(vydana ? doc.client_name : doc.supplier),
    predpony: vydana ? [] : [predponaStripe(doc.number), predponaStripe(doc.supplier_number)].filter(Boolean),
  };
}

/** Jsou dva doklady od téhož partnera? Obě IČO rozhodují sama. */
export function stejnyPartner(a, b) {
  const pa = partner(a);
  const pb = partner(b);
  if (pa.ico && pb.ico) return pa.ico === pb.ico;
  if (pa.nazev && pa.nazev === pb.nazev) return true;
  const [kratsi, delsi] = pa.nazev.length <= pb.nazev.length ? [pa.nazev, pb.nazev] : [pb.nazev, pa.nazev];
  if (kratsi.length >= MIN_PREDPONA_NAZVU && delsi.startsWith(kratsi)) return true;
  return pa.predpony.some(p => pb.predpony.includes(p));
}

const sDph = (doc) => Number(doc.vat_amount || 0) !== 0;

/** Týž e-shop, u vydaných táž řada (první dvě číslice: 21, 25, 20…, dobropis podle opravované faktury). */
const rada = (doc) => str(doc.opravuje_number || doc.number).slice(0, 2);
const stejnyUcel = (a, b) => (a.type === 'received' ? (a.shop_id ?? null) === (b.shop_id ?? null) : rada(a) === rada(b));

/**
 * Vzor pro doklad bez vlastní předkontace: zkratky z nejnovějšího dokladu
 * téhož partnera. historie = doklady se zkratkou, od nejnovějšího.
 *
 * Členění se převezme, jen když oba doklady stejně mají, nebo nemají DPH.
 * „bez“ od dodavatele, který dřív DPH neúčtoval, by jinak vyřadil z přiznání
 * doklad, na kterém DPH je. Faktura ze zahraničí bez DPH do přiznání nepatří
 * (src/samovymereni.js), ze vzoru proto vezme jen „bez“ nebo PN: Meta má
 * v POHODĚ PD, Upwork PKslRegEU.
 *
 *   → { predkontace, cleneni, cislo, ruzne } nebo null
 */
export function najdiVzor(doc, historie) {
  const mozne = historie.filter((h) => h.id !== doc.id && h.type === doc.type && str(h.pohoda_predkontace) && stejnyPartner(doc, h));
  const stejne = mozne.filter((x) => stejnyUcel(doc, x));
  // Zákazník e-shopu může být jmenovec někoho z jiné řady, tomu patří výchozí předkontace e-shopů.
  const vybrane = stejne.length || (doc.type === 'issued' && doc.shop_id) ? stejne : mozne;
  const h = vybrane[0];
  if (!h) return null;
  const cleneniPlati = sDph(h) === sDph(doc) && (!kSamovymereni(doc) || mimoPriznani(h.pohoda_cleneni_dph));
  return {
    predkontace: str(h.pohoda_predkontace),
    cleneni: cleneniPlati ? str(h.pohoda_cleneni_dph) : '',
    cislo: h.internal_number || h.number,
    ruzne: vybrane.slice(0, POSLEDNICH).some((x) => str(x.pohoda_predkontace) !== str(h.pohoda_predkontace)),
  };
}

/** Doklady daného typu, které zkratky z POHODY mají, od nejnovějšího. Bez vyúčtování odměn. */
export function historiePredkontaci(sql, type) {
  return sql`
    SELECT id, type, number, internal_number, supplier_number, supplier, supplier_ico, shop_id,
           client_name, client_ico, vat_amount, pohoda_predkontace, pohoda_cleneni_dph
    FROM accounting_invoices
    WHERE type = ${type} AND pohoda_predkontace <> '' AND ${vazbaFakturySql(sql, sql`accounting_invoices.id`)} IS DISTINCT FROM 'nas'
    ORDER BY issue_date DESC NULLS LAST, created_at DESC
  `;
}
