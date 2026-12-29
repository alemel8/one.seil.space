// Generátor POHODA XML datového balíčku (formát STORMWARE)
// https://www.stormware.cz/xml/
//
// Doklad → agenda v POHODĚ:
//   vydaná faktura              → Vydané faktury        (issuedInvoice)
//   dobropis (migrace 100)      → Vydané faktury        (issuedCorrectiveTax)
//   přijatá faktura             → Přijaté faktury       (receivedInvoice)
//   přijatý dobropis (záporný)  → Přijaté faktury       (receivedCorrectiveTax)
//   účtenka placená hotově      → Pokladna, výdaj       (voucher/expense)
//   účtenka placená kartou/převodem → Ostatní závazky   (commitment)
//
// Poslední řádek je požadavek účetní: co je hrazené kartou z účtu, nemá
// v pokladně co dělat – patří mezi ostatní závazky a spáruje se s výpisem.

import { invoiceVs } from './series-format.js';
import { jenDatum } from './prazsky-cas.js';
import { cizihoStatu, dicDoHlaseni, dicNaDoklad, jeCisloOss, kodStatu, maCiziPredponu } from './staty.js';

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Řetězec YYYY-MM-DD se bere rovnou a Date z DATE sloupce v UTC, ať se datum
// neposune přes časovou zónu – týž převod, jaký tiskne PDF.
function fmtDate(d) {
  return jenDatum(d) ?? '';
}

function fmtNum(n) {
  const v = Number(n || 0).toFixed(2);
  return v === '-0.00' ? '0.00' : v; // POHODA zápornou nulu neakceptuje
}

// POHODA validuje délky řetězců podle XSD – delší hodnota shodí celý import
function trunc(str, max) {
  const s = String(str || '');
  return s.length > max ? s.slice(0, max) : s;
}

// Sazba DPH podle poměru DPH k základu → POHODA rozlišuje none / low / high
function vatRate(base, vat) {
  const b = Number(base || 0);
  const v = Number(vat  || 0);
  if (!v || !b) return 'none';
  return (v / b) * 100 <= 15 ? 'low' : 'high';
}

function rateOfItem(it) {
  return !Number(it.vat_rate) ? 'none' : (Number(it.vat_rate) <= 15 ? 'low' : 'high');
}

// Reprezentace a spol. nárok na odpočet DPH nemají (§ 72 odst. 4 ZDPH).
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

// Variabilní symbol: jen číslice, nejvýše 10 znaků (limit bank i pro příkaz,
// který POHODA z přijaté faktury vystaví). Podřetězec čísla dokladu zůstává.
//
// Z čísel jako „B2“ nebo „A/7“ by vypadl jednociferný symbol, na který by se
// v bance nabalila cizí platba – pod čtyři číslice radši VS neposíláme vůbec.
function symVar(number) {
  const vs = invoiceVs(number);
  return vs.length >= 4 ? vs : '';
}

// Předkontace dokladu: bez nároku na odpočet má vlastní (typicky 513 Repre),
// jinak platí zkratka z POHODY na dokladu (migrace 050), starší předkontace
// z dokladu, vzor z předchozího dokladu téhož partnera (src/pohoda-vzor.js,
// doc._vzor) a nakonec výchozí z nastavení.
function predkontaceOf(doc, deductible, opts, fallbackKey) {
  if (!deductible && opts.predkontaceNoVat) return opts.predkontaceNoVat;
  return doc.pohoda_predkontace || doc.account_debit || doc._vzor?.predkontace || opts[fallbackKey] || '';
}

// Členění DPH. Zkratka z dokladu nebo ze vzoru jde jako ids („bez“, „PD“,
// „PDosDan“), ať doklad v POHODĚ vypadá jako ty, které účetní zadala ručně.
// Bez zkratky posíláme „nezahrnovat do přiznání“ (v POHODĚ PN) dokladu bez
// nároku na odpočet a faktuře ze zahraničí bez DPH: její daň nesou až interní
// doklady z průvodce Vyměření DPH (src/samovymereni.js). Ostatním doplní POHODA
// sama výchozí „inland“.
function classificationVatXml(ns, doc, deductible, indent) {
  const zkratka = doc.pohoda_cleneni_dph || (deductible ? doc._vzor?.cleneni : '');
  const obsah = zkratka
    ? `<typ:ids>${esc(trunc(zkratka, 20))}</typ:ids>`
    : !deductible || kSamovymereni(doc) ? '<typ:classificationVATType>nonSubsume</typ:classificationVATType>' : '';
  if (!obsah) return '';
  return `\n${indent}<${ns}:classificationVAT>`
       + `\n${indent}  ${obsah}`
       + `\n${indent}</${ns}:classificationVAT>`;
}

// Kód měny, stejně jako mena_kod() v databázi (migrace 049): doklady z Disku
// čte model a místo ISO kódu může vrátit „Kč“ nebo „€“.
export function menaKod(m) {
  const v = String(m ?? '').trim().toUpperCase();
  if (['', 'CZK', 'KČ', 'KC'].includes(v)) return 'CZK';
  if (['€', 'EURO'].includes(v)) return 'EUR';
  if (['$', 'US$'].includes(v)) return 'USD';
  return v;
}

/**
 * Dodavatel mimo Česko: podle státu, DIČ nebo čísla OSS, a když nerozhodnou, bez
 * českého IČO podle předpony DIČ v neplatném tvaru, neznámého státu nebo měny.
 */
export function zahranicniDodavatel(d) {
  if (cizihoStatu(d) || jeCisloOss(d.supplier_dic)) return true;
  if (dicNaDoklad(d.supplier_dic) || String(d.supplier_ico ?? '').replace(/\D/g, '').length === 8) return false;
  return maCiziPredponu(d.supplier_dic) || Boolean(String(d.supplier_country ?? '').trim() && !kodStatu(d.supplier_country)) || menaKod(d.currency) !== 'CZK';
}

/** Zkratka členění, se kterou doklad do přiznání nejde. */
export const mimoPriznani = (zkratka) => /^(bez|PN)$/i.test(String(zkratka ?? '').trim());

/** Přijatá faktura ze zahraničí bez DPH: daň z ní přiznává odběratel (src/samovymereni.js). */
export const kSamovymereni = (d) => d.type === 'received' && Number(d.vat_amount || 0) === 0 && zahranicniDodavatel(d);

/** Adresa odběratele „ulice, PSČ město“ na části; jiný tvar zůstane celý v ulici. */
function rozdelAdresu(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.*?),?\s*(\d{3} ?\d{2})[ ,]+(\D.*)$/);
  return m ? { ulice: m[1], psc: m[2], mesto: m[3] } : { ulice: s };
}

// ── Faktura (vydaná i přijatá) → POHODA XML ──────────────────
//
// Pozn.: u přijaté faktury evidenční číslo nepředáváme – přiděluje ho POHODA
// z vlastní číselné řady. Dodavatelovo číslo jde do originalDocument („Doklad")
// a jeho číslice do variabilního symbolu, ať jde platba spárovat. Kdybychom ho
// poslali jako numberRequested, import padá na duplicitě s cizí řadou.
//
// Doklad v cizí měně: částky na dokladu jsou v té měně, a tak jdou do POHODY
// v cizí měně (foreignCurrency). Částky v homeCurrency by POHODA u dokladu
// v cizí měně ignorovala a doklad by vznikl s nulou (Anthropic, listopad 2026).
// Kurz a koruny doplní POHODA ze svého kurzovního lístku. Ten bere kurz ČNB
// vyhlášený předchozí pracovní den (5. 11. 2026 → 24,31 ze 4. 11.), stejně
// jako účetní u dokladů zadaných ručně; přehledy One SEIL počítají s kurzem
// ze dne dokladu (migrace 049), proto ho sem neposíláme.
// Dobropis (src/dobropisy.js) jde jako vydaný opravný daňový doklad
// (issuedCorrectiveTax, jen CZ verze POHODY) s vlastním číslem z řady RR04,
// zápornými položkami a párovým symbolem = VS opravované faktury
// (`inv.opravuje_number`). Element correctiveDocument nepoužíváme: POHODA by
// podle něj hledala fakturu u sebe a ostatní údaje dokladu zahodila.
// Datum uskutečnění opravy (taxable_date) jde do dateTax, do dateApplicationVAT
// pozdější z něj a vystavení (§ 42 odst. 6 ZDPH).
function invoiceToXml(inv, items = [], idx = 1, opts = {}) {
  const dobropis    = inv.type === 'dobropis';
  const issued      = inv.type === 'issued' || dobropis;
  const total = Number(inv.total_amount || 0)
    || Number(inv.amount || 0) + Number(inv.vat_amount || 0);
  const type        = dobropis ? 'issuedCorrectiveTax' : issued ? 'issuedInvoice'
    : total < 0 ? 'receivedCorrectiveTax' : 'receivedInvoice';
  const partnerName = issued ? (inv.client_name || '') : (inv.supplier || '');
  const partnerIco  = issued ? (inv.client_ico  || '') : (inv.supplier_ico || '');
  // DIČ odběratele i dodavatele potřebuje kontrolní hlášení (A.4, B.2, u samovyměření A.2).
  const partnerDic  = issued ? String(inv.client_dic || '').replace(/\s/g, '') : dicDoHlaseni(inv.supplier_dic);
  const adresa      = issued ? rozdelAdresu(inv.client_address)
    : { ulice: inv.supplier_address, mesto: inv.supplier_city, psc: inv.supplier_zip };
  const issueDate   = fmtDate(inv.issue_date);
  // DUZP vydané faktury k objednávce je den přijetí úplaty, ne den vystavení
  // (`taxable_date`, migrace 039). Do přiznání musí jít tentýž den, který
  // tiskne PDF – karta zaplacená 30. 9. s fakturou vystavenou 7. 10. patří
  // do zářijového DPH. Starší a ruční doklady ho nemají a zůstávají u data
  // vystavení.
  // Přijatá faktura uplatněná až v pozdějším měsíci (došla po uzávěrce) nese
  // v dateTax den uplatnění (`_uplatnit`, src/uzaverka.js) a skutečné DUZP
  // v dateKHDPH: do kontrolního hlášení patří datum z dokladu. U faktury ze
  // zahraničí si obojí převezmou interní doklady z průvodce Vyměření DPH.
  const duzp        = fmtDate(inv.taxable_date) || issueDate;
  const uplatnit    = !issued && inv._uplatnit ? fmtDate(inv._uplatnit) : '';
  const taxDate     = uplatnit || duzp;
  const deductible  = issued || isVatDeductible(inv);
  const vs          = symVar(inv.number);
  const symPar      = dobropis ? symVar(inv.opravuje_number) : '';
  // Zkratka země z číselníku POHODY (ISO kód). Tuzemsko je výchozí a neposílá se.
  const country     = issued ? null : cizihoStatu(inv);
  const predkontace = predkontaceOf(inv, deductible, opts,
    issued && (inv.doklad_k_platbe || inv.opravuje_platbu) && opts.predkontaceAdvance ? 'predkontaceAdvance'
      : issued ? 'predkontaceIssued' : 'predkontaceReceived');
  const mena    = menaKod(inv.currency);
  const cizi    = mena !== 'CZK';
  const castky  = cizi ? 'inv:foreignCurrency' : 'inv:homeCurrency';

  const itemXml = (text, quantity, unitPrice, base, vat, rate) => `
        <inv:invoiceItem>
          <inv:text>${esc(trunc(text, 90))}</inv:text>
          <inv:quantity>${Number(quantity || 1).toFixed(2)}</inv:quantity>
          <inv:unit>ks</inv:unit>
          <inv:payVAT>false</inv:payVAT>
          <inv:rateVAT>${rate}</inv:rateVAT>
          <${castky}>
            <typ:unitPrice>${fmtNum(unitPrice)}</typ:unitPrice>
            <typ:price>${fmtNum(base)}</typ:price>
            <typ:priceVAT>${fmtNum(vat)}</typ:priceVAT>
          </${castky}>
        </inv:invoiceItem>`;

  const fallbackText = inv.notes
    || (dobropis ? `Opravný daňový doklad k faktuře ${inv.opravuje_number || ''}`.trim()
      : issued ? 'Plnění dle faktury' : `Přijatá faktura ${inv.number || ''}`.trim());

  // Bez nároku na odpočet jde na doklad jediná položka v plné výši včetně DPH –
  // rozpad podle sazeb by POHODU navedl na odpočet, který u repre nelze.
  const itemsXml = !deductible
    ? itemXml(fallbackText, 1, total, total, 0, 'none')
    : items.length > 0
      ? items.map(it => itemXml(
          it.name || it.description || 'Položka',
          it.quantity,
          it.unit_price || it.amount,
          it.amount,
          it.vat_amount,
          rateOfItem(it),
        )).join('')
      : itemXml(fallbackText, 1, inv.amount, inv.amount, inv.vat_amount,
          vatRate(inv.amount, inv.vat_amount));

  // Rozpad částek podle sazeb DPH – POHODA jinak dopočte DPH sama a součty nesedí
  const s = { none: 0, low: 0, lowVAT: 0, high: 0, highVAT: 0 };
  if (!deductible) {
    s.none = total;
  } else if (items.length > 0) {
    for (const it of items) {
      const r = rateOfItem(it);
      s[r] += Number(it.amount || 0);
      if (r !== 'none') s[r + 'VAT'] += Number(it.vat_amount || 0);
    }
  } else {
    const r = vatRate(inv.amount, inv.vat_amount);
    if (r === 'none') s.none = total;
    else { s[r] = Number(inv.amount || 0); s[r + 'VAT'] = Number(inv.vat_amount || 0); }
  }
  const round = total - (s.none + s.low + s.lowVAT + s.high + s.highVAT);

  const sumXml = [
    s.none          ? `\n          <typ:priceNone>${fmtNum(s.none)}</typ:priceNone>` : '',
    s.low || s.lowVAT ? `\n          <typ:priceLow>${fmtNum(s.low)}</typ:priceLow>`
                      + `\n          <typ:priceLowVAT>${fmtNum(s.lowVAT)}</typ:priceLowVAT>` : '',
    s.high || s.highVAT ? `\n          <typ:priceHigh>${fmtNum(s.high)}</typ:priceHigh>`
                        + `\n          <typ:priceHighVAT>${fmtNum(s.highVAT)}</typ:priceHighVAT>` : '',
    `\n          <typ:round><typ:priceRound>${fmtNum(round)}</typ:priceRound></typ:round>`,
  ].join('');

  return `  <dat:dataPackItem id="${esc(trunc(String(inv.id || idx), 32))}" version="2.0">
    <inv:invoice version="2.0">
      <inv:invoiceHeader>
        <inv:invoiceType>${type}</inv:invoiceType>${issued ? `
        <inv:number>
          <typ:numberRequested>${esc(trunc(inv.number, 32))}</typ:numberRequested>
        </inv:number>` : ''}${vs ? `
        <inv:symVar>${esc(vs)}</inv:symVar>` : ''}${!issued && inv.number ? `
        <inv:originalDocument>${esc(trunc(inv.number, 32))}</inv:originalDocument>` : ''}${symPar ? `
        <inv:symPar>${esc(symPar)}</inv:symPar>` : ''}${issueDate ? `
        <inv:date>${issueDate}</inv:date>` : ''}${taxDate && deductible ? `
        <inv:dateTax>${taxDate}</inv:dateTax>` : ''}${issueDate ? `
        <inv:dateAccounting>${issueDate}</inv:dateAccounting>` : ''}${uplatnit && deductible ? `
        <inv:dateKHDPH>${duzp}</inv:dateKHDPH>` : ''}${(fmtDate(inv.due_date) || issueDate) ? `
        <inv:dateDue>${fmtDate(inv.due_date) || issueDate}</inv:dateDue>` : ''}${dobropis && taxDate ? `
        <inv:dateApplicationVAT>${taxDate > issueDate ? taxDate : issueDate}</inv:dateApplicationVAT>` : ''}${predkontace ? `
        <inv:accounting>
          <typ:ids>${esc(trunc(predkontace, 20))}</typ:ids>
        </inv:accounting>` : ''}${classificationVatXml('inv', inv, deductible, '        ')}
        <inv:text>${esc(trunc(inv.notes || fallbackText, 240))}</inv:text>
        <inv:partnerIdentity>
          <typ:address>
            <typ:company>${esc(trunc(partnerName, 255))}</typ:company>${partnerIco ? `
            <typ:ico>${esc(trunc(partnerIco, 15))}</typ:ico>` : ''}${partnerDic ? `
            <typ:dic>${esc(trunc(partnerDic, 18))}</typ:dic>` : ''}${adresa.ulice ? `
            <typ:street>${esc(trunc(adresa.ulice, 64))}</typ:street>` : ''}${adresa.mesto ? `
            <typ:city>${esc(trunc(adresa.mesto, 45))}</typ:city>` : ''}${adresa.psc ? `
            <typ:zip>${esc(trunc(adresa.psc, 15))}</typ:zip>` : ''}${country ? `
            <typ:country>
              <typ:ids>${esc(country)}</typ:ids>
            </typ:country>` : ''}
          </typ:address>
        </inv:partnerIdentity>
        <inv:paymentType>
          <typ:paymentType>draft</typ:paymentType>
        </inv:paymentType>
      </inv:invoiceHeader>
      <inv:invoiceDetail>${itemsXml}
      </inv:invoiceDetail>
      <inv:invoiceSummary>
        <inv:roundingDocument>none</inv:roundingDocument>${cizi ? `
        <inv:foreignCurrency>
          <typ:currency>
            <typ:ids>${esc(trunc(mena, 3))}</typ:ids>
          </typ:currency>
        </inv:foreignCurrency>` : `
        <inv:homeCurrency>${sumXml}
        </inv:homeCurrency>`}
      </inv:invoiceSummary>
    </inv:invoice>
  </dat:dataPackItem>`;
}

// Částky účtenky – celková částka může nést zaokrouhlení paragonu
function receiptAmounts(r) {
  const base  = Number(r.amount || 0);
  const vat   = Number(r.vat_amount || 0);
  const total = (r.total_amount === null || r.total_amount === undefined || r.total_amount === '')
    ? base + vat
    : Number(r.total_amount);
  const deductible = isVatDeductible(r);
  return { base, vat, total, deductible, rate: deductible ? vatRate(base, vat) : 'none' };
}

// Text dokladu: dodavatel + poznámka
function receiptText(r) {
  return trunc([r.vendor || null, r.notes || null].filter(Boolean).join(' – ') || 'Účtenka', 240);
}

// Účtenka placená hotově → agenda Pokladna, výdajový pokladní doklad
//
// Pozn.: evidenční číslo dokladu (vou:number) se nepředává – POHODA jej přidělí
// z číselné řady zvolené pokladny, jinak import padá na neshodě s řadou.
// Číslo účtenky jde do originalDocument = „číslo paragonu“.
function receiptToXml(r, idx = 1, opts = {}) {
  const { base, vat, total, deductible, rate } = receiptAmounts(r);
  const date = fmtDate(r.receipt_date);
  const predkontace = predkontaceOf(r, deductible, opts, 'predkontace');

  // Rozpad částky podle sazby DPH; rozdíl proti celkové částce (zaokrouhlení
  // na paragonu) jde do priceRound, jinak by POHODA hlásila neshodu součtu.
  // Bez nároku na odpočet je nákladem celá částka včetně DPH.
  const homeCurrency = rate === 'none'
    ? `
          <typ:priceNone>${fmtNum(total)}</typ:priceNone>`
    : (() => {
        const b = rate === 'low' ? 'Low' : 'High';
        return `
          <typ:price${b}>${fmtNum(base)}</typ:price${b}>
          <typ:price${b}VAT>${fmtNum(vat)}</typ:price${b}VAT>
          <typ:round><typ:priceRound>${fmtNum(total - base - vat)}</typ:priceRound></typ:round>`;
      })();

  return `  <dat:dataPackItem id="uctenka-${r.id || idx}" version="2.0">
    <vou:voucher version="2.0">
      <vou:voucherHeader>
        <vou:voucherType>expense</vou:voucherType>
        <vou:cashAccount>
          <typ:ids>${esc(trunc(opts.cashAccount || 'Pokladna', 20))}</typ:ids>
        </vou:cashAccount>${r.number ? `
        <vou:originalDocument>${esc(trunc(r.number, 32))}</vou:originalDocument>` : ''}${date ? `
        <vou:date>${date}</vou:date>` : ''}${date && deductible && rate !== 'none' ? `
        <vou:dateTax>${date}</vou:dateTax>` : ''}${predkontace ? `
        <vou:accounting>
          <typ:ids>${esc(trunc(predkontace, 20))}</typ:ids>
        </vou:accounting>` : ''}${classificationVatXml('vou', r, deductible, '        ')}
        <vou:text>${esc(receiptText(r))}</vou:text>${r.vendor ? `
        <vou:partnerIdentity>
          <typ:address>
            <typ:company>${esc(trunc(r.vendor, 96))}</typ:company>${r.vendor_ico ? `
            <typ:ico>${esc(trunc(r.vendor_ico, 15))}</typ:ico>` : ''}${r.vendor_dic ? `
            <typ:dic>${esc(trunc(r.vendor_dic, 18))}</typ:dic>` : ''}
          </typ:address>
        </vou:partnerIdentity>` : ''}
      </vou:voucherHeader>
      <vou:voucherSummary>
        <vou:homeCurrency>${homeCurrency}
        </vou:homeCurrency>
      </vou:voucherSummary>
    </vou:voucher>
  </dat:dataPackItem>`;
}

// Účtenka placená kartou nebo převodem → agenda Ostatní závazky
//
// Z pokladny takový doklad účetní stejně vyhazuje: peníze odešly z účtu.
// Jako závazek se v POHODĚ spáruje s řádkem bankovního výpisu, proto Doklad
// o odměně pletařky nese symbol, pod kterým se platí (r.vs_odmeny).
function receiptToCommitmentXml(r, idx = 1, opts = {}) {
  const { base, vat, total, deductible, rate } = receiptAmounts(r);
  const date = fmtDate(r.receipt_date);
  const vs   = symVar(r.vs_odmeny || r.number);
  const text = receiptText(r);
  const predkontace = predkontaceOf(r, deductible, opts, 'predkontaceReceived');
  const payment = r.payment_method === 'Karta' ? 'creditcard' : 'draft';

  const itemBase = rate === 'none' ? total : base;
  const itemVat  = rate === 'none' ? 0     : vat;
  // Cizí měna jako u faktur: částky ve foreignCurrency, kurz doplní POHODA.
  const mena     = menaKod(r.currency);
  const castky   = mena === 'CZK' ? 'inv:homeCurrency' : 'inv:foreignCurrency';

  const sumXml = rate === 'none'
    ? `\n          <typ:priceNone>${fmtNum(total)}</typ:priceNone>`
      + `\n          <typ:round><typ:priceRound>0.00</typ:priceRound></typ:round>`
    : (() => {
        const b = rate === 'low' ? 'Low' : 'High';
        return `\n          <typ:price${b}>${fmtNum(base)}</typ:price${b}>`
             + `\n          <typ:price${b}VAT>${fmtNum(vat)}</typ:price${b}VAT>`
             + `\n          <typ:round><typ:priceRound>${fmtNum(total - base - vat)}</typ:priceRound></typ:round>`;
      })();

  return `  <dat:dataPackItem id="zavazek-${r.id || idx}" version="2.0">
    <inv:invoice version="2.0">
      <inv:invoiceHeader>
        <inv:invoiceType>commitment</inv:invoiceType>${vs ? `
        <inv:symVar>${esc(vs)}</inv:symVar>` : ''}${r.number ? `
        <inv:originalDocument>${esc(trunc(r.number, 32))}</inv:originalDocument>` : ''}${date ? `
        <inv:date>${date}</inv:date>` : ''}${date && deductible && rate !== 'none' ? `
        <inv:dateTax>${date}</inv:dateTax>` : ''}${date ? `
        <inv:dateAccounting>${date}</inv:dateAccounting>
        <inv:dateDue>${date}</inv:dateDue>` : ''}${predkontace ? `
        <inv:accounting>
          <typ:ids>${esc(trunc(predkontace, 20))}</typ:ids>
        </inv:accounting>` : ''}${classificationVatXml('inv', r, deductible, '        ')}
        <inv:text>${esc(text)}</inv:text>${r.vendor ? `
        <inv:partnerIdentity>
          <typ:address>
            <typ:company>${esc(trunc(r.vendor, 255))}</typ:company>${r.vendor_ico ? `
            <typ:ico>${esc(trunc(r.vendor_ico, 15))}</typ:ico>` : ''}${r.vendor_dic ? `
            <typ:dic>${esc(trunc(r.vendor_dic, 18))}</typ:dic>` : ''}
          </typ:address>
        </inv:partnerIdentity>` : ''}
        <inv:paymentType>
          <typ:paymentType>${payment}</typ:paymentType>
        </inv:paymentType>
      </inv:invoiceHeader>
      <inv:invoiceDetail>
        <inv:invoiceItem>
          <inv:text>${esc(trunc(text, 90))}</inv:text>
          <inv:quantity>1.00</inv:quantity>
          <inv:unit>ks</inv:unit>
          <inv:payVAT>false</inv:payVAT>
          <inv:rateVAT>${rate}</inv:rateVAT>
          <${castky}>
            <typ:unitPrice>${fmtNum(itemBase)}</typ:unitPrice>
            <typ:price>${fmtNum(itemBase)}</typ:price>
            <typ:priceVAT>${fmtNum(itemVat)}</typ:priceVAT>
          </${castky}>
        </inv:invoiceItem>
      </inv:invoiceDetail>
      <inv:invoiceSummary>
        <inv:roundingDocument>none</inv:roundingDocument>${mena === 'CZK' ? `
        <inv:homeCurrency>${sumXml}
        </inv:homeCurrency>` : `
        <inv:foreignCurrency>
          <typ:currency>
            <typ:ids>${esc(trunc(mena, 3))}</typ:ids>
          </typ:currency>
        </inv:foreignCurrency>`}
      </inv:invoiceSummary>
    </inv:invoice>
  </dat:dataPackItem>`;
}

// opts.ico                 – IČO účetní jednotky, do které se import provede
//                            (povinné, jinak POHODA balíček odmítne)
// opts.cashAccount         – název pokladny v POHODĚ (účtenky placené hotově)
// opts.predkontace         – předkontace účtenek v pokladně
// opts.predkontaceReceived – předkontace přijatých faktur a ostatních závazků
// opts.predkontaceIssued   – předkontace vydaných faktur
// opts.predkontaceAdvance  – předkontace dokladů k přijaté platbě a jejich dobropisů
// opts.predkontaceNoVat    – předkontace dokladů bez nároku na odpočet (repre)
export function buildPohodaXml(items, opts = {}) {
  const header = `<?xml version="1.0" encoding="UTF-8"?>
<dat:dataPack
  xmlns:dat="http://www.stormware.cz/schema/version_2/data.xsd"
  xmlns:inv="http://www.stormware.cz/schema/version_2/invoice.xsd"
  xmlns:vou="http://www.stormware.cz/schema/version_2/voucher.xsd"
  xmlns:typ="http://www.stormware.cz/schema/version_2/type.xsd"
  id="${esc(trunc(opts.id || 'one-seil-space', 64))}"${opts.ico ? `
  ico="${esc(String(opts.ico).replace(/\s/g, ''))}"` : ''}
  application="one.seil.space" version="2.0"
  note="${esc(trunc(opts.note || 'Export z one.seil.space', 200))}">`;

  const body = items.map((item, i) => {
    if (item._type === 'receipt') {
      return isCashReceipt(item)
        ? receiptToXml(item, i + 1, opts)
        : receiptToCommitmentXml(item, i + 1, opts);
    }
    return invoiceToXml(item, item._items || [], i + 1, opts);
  }).join('\n');

  return header + '\n' + body + '\n</dat:dataPack>';
}
