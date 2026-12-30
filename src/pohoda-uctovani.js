/**
 * Jak SEIL účtuje doklady v POHODĚ: částky podle sazeb DPH, předkontace,
 * členění, středisko, variabilní symbol a text. XML z toho skládá src/pohoda.js.
 *
 * Pravidla jsou odečtená z účetní jednotky (prosinec 2026). Zkratka předkontace
 * platí v POHODĚ jen ve své agendě: „PHM“ znají Ostatní závazky, v Pokladně je to
 * „10Pv“ a v Přijatých fakturách „11p“. Zkratku, kterou nezná, nahradí výchozí
 * a napíše to jen do protokolu importu. Uzávěrka hlásí doklady, kterým zkratka chybí.
 */

import { invoiceVs } from './series-format.js';
import { cizihoStatu, dicNaDoklad, jeCisloOss, kodStatu, maCiziPredponu } from './staty.js';

/** Do této částky včetně DPH jde doklad do kontrolního hlášení souhrnně, nad ni jednotlivě s DIČ. */
export const LIMIT_KH = 10_000;

/** Nastavení firmy (záložka Export do POHODY) pro předkontace a hlavičku XML. */
export const nastaveniPohody = (firma) => ({
  ico: firma.ico,
  cashAccount: firma.pohoda_cash_account || 'Pokladna',
  predkontace: firma.pohoda_predkontace || '',
  predkontaceReceived: firma.pohoda_predkontace_prijate || '',
  predkontaceIssued: firma.pohoda_predkontace_vydane || '',
  predkontaceAdvance: firma.pohoda_predkontace_zalohy || '',
  uctenky: firma.pohoda_predkontace_uctenek || {},
  vymereni: firma.pohoda_vymereni_dph === true,
});

const jeUctenka = (d) => d._type === 'receipt';
export const jeVydany = (d) => d.type === 'issued' || d.type === 'dobropis';
const sDph = (d) => Number(d.vat_amount || 0) !== 0;
const cislice = (v) => String(v ?? '').replace(/\D/g, '');
const halere = (n) => Math.round(Number(n || 0) * 100) / 100;

// Reprezentace a spol. nárok na odpočet DPH nemají (§ 72 ZDPH).
// Sloupec je NOT NULL DEFAULT TRUE, takže odpočet padá jen na výslovné false.
export function isVatDeductible(doc) {
  return doc?.vat_deductible !== false;
}

// ── Účtenky: forma úhrady ────────────────────────────────────

export const PAYMENT_METHODS = ['Hotovost', 'Karta', 'Převodem'];

export function isCashReceipt(r) {
  return !r?.payment_method || r.payment_method === 'Hotovost';
}

// Do jaké agendy POHODY účtenka spadne – používá i seznam účtenek,
// aby uživatel dopředu věděl, co mu z exportu vypadne.
export function receiptAgenda(r) {
  return isCashReceipt(r) ? 'Pokladna' : 'Ostatní závazky';
}

// ── Měna a stát ──────────────────────────────────────────────

// Kód měny, stejně jako mena_kod() v databázi (migrace 049): doklady z Disku
// čte model a místo ISO kódu může vrátit „Kč“ nebo „€“.
export function menaKod(m) {
  const v = String(m ?? '').trim().toUpperCase();
  if (['', 'CZK', 'KČ', 'KC'].includes(v)) return 'CZK';
  if (['€', 'EURO'].includes(v)) return 'EUR';
  if (['$', 'US$'].includes(v)) return 'USD';
  return v;
}

/** Hotovost v cizí měně by v korunové pokladně vznikla jako koruny, do POHODY ji proto nepouštíme. */
export const hotoveVCiziMene = (d) => jeUctenka(d) && isCashReceipt(d) && menaKod(d.currency) !== 'CZK';

/**
 * Dodavatel mimo Česko: podle státu, DIČ nebo čísla OSS, a když nerozhodnou, bez
 * českého IČO podle předpony DIČ v neplatném tvaru, neznámého státu nebo měny.
 */
export function zahranicniDodavatel(d) {
  if (cizihoStatu(d) || jeCisloOss(d.supplier_dic)) return true;
  if (dicNaDoklad(d.supplier_dic) || cislice(d.supplier_ico).length === 8) return false;
  return maCiziPredponu(d.supplier_dic) || Boolean(String(d.supplier_country ?? '').trim() && !kodStatu(d.supplier_country)) || menaKod(d.currency) !== 'CZK';
}

/** Zkratka členění, se kterou doklad do přiznání nejde. */
export const mimoPriznani = (zkratka) => /^(bez|PN)$/i.test(String(zkratka ?? '').trim());

/** Přijatá faktura ze zahraničí bez DPH: daň z ní přiznává odběratel (src/samovymereni.js). */
export const kSamovymereni = (d) => d.type === 'received' && !sDph(d) && zahranicniDodavatel(d);

// ── Částky ───────────────────────────────────────────────────

/** Částka dokladu včetně DPH. Starší doklady celkovou částku nemají, pak základ a DPH. */
export const celkem = (d) => Number(d.total_amount || 0) || halere(Number(d.amount || 0) + Number(d.vat_amount || 0));

const nadLimit = (d) => Math.abs(Number(d._czk ?? celkem(d))) > LIMIT_KH;

/** Sazba podle poměru DPH k základu: POHODA rozlišuje none, low a high. */
function sazbaZPomeru(zaklad, dph) {
  const [z, v] = [Number(zaklad || 0), Number(dph || 0)];
  if (!z || !v) return 'none';
  return v / z <= 0.15 ? 'low' : 'high';
}

const sazbaPolozky = (p) => (!Number(p.vat_rate) ? 'none' : Number(p.vat_rate) <= 15 ? 'low' : 'high');

/**
 * Částky dokladu podle sazeb { none, low, lowVAT, high, highVAT }, dohromady vždy
 * celková částka. Doklad s jednou sazbou je má v hlavičce, s víc sazbami se sčítají
 * položky. Zbytek do celkové částky (zaokrouhlení paragonu, u O2 platby mimo DPH)
 * a celý doklad bez nároku na odpočet je v nulové sazbě.
 */
export function rozpad(d) {
  const s = { none: 0, low: 0, lowVAT: 0, high: 0, highVAT: 0 };
  if (jeVydany(d) || isVatDeductible(d)) {
    const polozky = d._items ?? [];
    const sazby = [...new Set(polozky.map(sazbaPolozky))];
    const casti = sazby.length > 1
      ? polozky.map((p) => [sazbaPolozky(p), p.amount, p.vat_amount])
      : [[sazby.find((x) => x !== 'none') ?? sazbaZPomeru(d.amount, d.vat_amount), d.amount, d.vat_amount]];
    for (const [sazba, zaklad, dph] of casti) {
      if (sazba === 'none') continue;
      s[sazba] += Number(zaklad || 0);
      s[`${sazba}VAT`] += Number(dph || 0);
    }
  }
  s.none = celkem(d) - s.low - s.lowVAT - s.high - s.highVAT;
  return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, halere(v)]));
}

/** Největší rozdíl mezi DPH a sazbou 21 nebo 12 %, u dokladu bez DPH 0. */
export function odchylkaSazby(d) {
  const s = rozpad(d);
  return Math.max(Math.abs(s.highVAT - s.high * 0.21), Math.abs(s.lowVAT - s.low * 0.12));
}

// ── Předkontace, členění, středisko ──────────────────────────

/** Zkratka z dokladu. Do pole MD patří číslo účtu, to POHODA jako předkontaci nezná. */
const vlastniPredkontace = (d) => d.pohoda_predkontace || (/^\s*\d+\s*$/.test(d.account_debit) ? '' : d.account_debit) || '';

/** Účtenka podle kategorie: jinou zkratku má v Ostatních závazcích (karta, převod) a jinou v Pokladně. */
const predkontaceKategorie = (r, nastaveni) => nastaveni.uctenky?.[r.category]?.[isCashReceipt(r) ? 'pokladna' : 'zavazek'] || '';

/**
 * Předkontace dokladu: zkratka z dokladu (migrace 050, u účtenky pole MD), u účtenky
 * podle kategorie, u faktury podle předchozího dokladu partnera (`_vzor`, src/pohoda-vzor.js)
 * a nakonec výchozí z nastavení. Prázdná = účtuje POHODA podle sebe.
 */
export function predkontace(d, nastaveni = {}) {
  if (jeUctenka(d)) {
    return vlastniPredkontace(d) || predkontaceKategorie(d, nastaveni) || (isCashReceipt(d) && isVatDeductible(d) && nastaveni.predkontace) || '';
  }
  const kPlatbe = d.doklad_k_platbe || d.opravuje_platbu ? nastaveni.predkontaceAdvance : '';
  return vlastniPredkontace(d) || kPlatbe || d._vzor?.predkontace
    || (jeVydany(d) ? nastaveni.predkontaceIssued : nastaveni.predkontaceReceived) || '';
}

/** Zaúčtuje se doklad jen výchozí předkontací? E-shopy mají všechny faktury stejné, u nich je správně. */
export const bezPredkontace = (d, nastaveni = {}) => !vlastniPredkontace(d)
  && (jeUctenka(d) ? !predkontaceKategorie(d, nastaveni) : !d._vzor?.predkontace && !(jeVydany(d) && d.shop_id));

/**
 * Členění DPH: zkratka z dokladu, ze vzoru, jinak podle toho, zda doklad do přiznání
 * patří. Faktura ze zahraničí do něj sama nejde, její daň nesou interní doklady
 * (src/samovymereni.js). UDA4 a UDA5 určují oddíl kontrolního hlášení napevno: do
 * 10 000 Kč patří do A.5, správně ho podle částky a DIČ vybere UD. Prázdné zůstane
 * jen u vydaného dokladu bez DPH, tam rozhoduje účetní. Účtenka má vlastní zkratku
 * jen jako Doklad o odměně pletařky (migrace 115).
 */
export function cleneni(d) {
  const odpocet = sDph(d) && isVatDeductible(d);
  if (jeUctenka(d)) return d.pohoda_cleneni_dph || (!odpocet ? 'bez' : isCashReceipt(d) && !nadLimit(d) ? 'PDzjed' : 'PD');
  if (d.type === 'received') {
    return d.pohoda_cleneni_dph || (isVatDeductible(d) ? d._vzor?.cleneni : '') || (odpocet ? 'PD' : 'bez');
  }
  const zkratka = d.pohoda_cleneni_dph || d._vzor?.cleneni || (sDph(d) ? 'UD' : '');
  return /^UDA[45]$/i.test(zkratka) && !nadLimit(d) ? 'UD' : zkratka;
}

/** Střediska, na která účetní doklady rozděluje, podle IČO partnera. */
const STREDISKA = new Map([
  ['27931161', 'LASVIT'], // LASVIT s.r.o.
  ['04414934', 'LASVIT'], // LASVIT (Prague) s.r.o.
  ['01546449', '100'],    // TOP Distribution s.r.o.
]);
export function stredisko(d) {
  const ico = cislice(jeVydany(d) ? d.client_ico : d.supplier_ico ?? d.vendor_ico);
  return ico ? STREDISKA.get(ico.padStart(8, '0')) ?? '' : '';
}

// ── Variabilní symbol, text a poznámka ───────────────────────

/** VS náhradní, z interního čísla: PF26-0181 → 99260181, UC26-0014 → 98260014. V rámci firmy jedinečný. */
const nahradniVs = (d) => {
  const c = cislice(d.internal_number);
  return c ? `${jeUctenka(d) ? 98 : 99}${c.slice(-8)}` : '';
};

/**
 * Variabilní symbol, podle kterého POHODA doklad páruje s výpisem z banky. Přednost
 * má symbol, pod kterým platba opravdu přišla nebo odešla (`_vs_platby`): objednávka
 * e-shopu se platí pod číslem objednávky a domény WEDOS pod číslem zálohy. Prázdný
 * symbol se neposílá nikdy, POHODA by si ho dopočítala z číslic čísla dokladu.
 */
export function varSymbol(d) {
  const platba = cislice(d._vs_platby);
  if (d.type === 'dobropis') return invoiceVs(d.number);
  if (d.type === 'issued') return platba.length >= 4 && platba.length <= 10 ? platba : invoiceVs(d.number);
  // Karta má ve výpisu místo symbolu svoje poslední čtyři číslice.
  if (platba.length >= 5 && platba.length <= 10) return platba;
  if (jeUctenka(d)) return nahradniVs(d);
  // Z čísla „B2“ zbude jedna číslice, z „JLYTYMPZ-2026-12“ rok a měsíc, na který
  // se v bance nabalí srážková daň. Zahraniční dodavatelé se platí kartou.
  const cislo = d.supplier_number || d.number;
  const zCisla = invoiceVs(cislo);
  const jedinecny = zCisla.length >= 5 && !/20\d\d-\d\d$/.test(String(cislo)) && !zahranicniDodavatel(d);
  return jedinecny ? zCisla : nahradniVs(d) || (zCisla.length >= 4 ? zCisla : '');
}

/** Párový symbol pro saldo: číslo faktury, i když VS je číslo objednávky. Dobropis má číslo opravované. */
export const parSymbol = (d) => (d.type === 'dobropis' ? invoiceVs(d.opravuje_number) : d.type === 'issued' ? invoiceVs(d.number) : '');

/** Text dokladu, v POHODĚ ho účetní vidí v seznamu. */
export function textDokladu(d) {
  if (jeUctenka(d)) return [d.vendor, d.notes].filter(Boolean).join(' – ') || 'Účtenka';
  if (d.notes) return d.notes;
  if (d.type === 'dobropis') return `Opravný daňový doklad k faktuře ${d.opravuje_number || ''}`.trim();
  if (d.type === 'received') return `Přijatá faktura ${d.number || ''}`.trim();
  const objednavka = d._objednavka ? `${d._objednavka.eshop}, objednávka ${d._objednavka.cislo}` : '';
  const polozky = (d._items ?? []).map((p) => p.name).filter(Boolean).join(', ');
  return [objednavka, polozky].filter(Boolean).join(': ') || 'Plnění dle faktury';
}

/** Interní poznámka: číslo dokladu v One SEIL a rozpis, protože doklad jde do POHODY bez položek. */
export function poznamkaDokladu(d) {
  const castka = (n) => Number(n || 0).toFixed(2).replace('.', ',');
  const polozky = jeVydany(d) ? d._items ?? [] : [];
  return [
    d.internal_number ? `One SEIL ${d.internal_number}` : '',
    ...polozky.map((p) => `${Number(p.quantity || 1)} ${p.unit || 'ks'} ${p.name}: ${castka(p.total ?? Number(p.amount) + Number(p.vat_amount))} ${menaKod(d.currency)} včetně DPH`),
  ].filter(Boolean).join('\n');
}
