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
//   vyměření DPH ze zahraničí   → Interní doklady       (intDoc, volitelně)
//
// Účtenku hrazenou kartou chce účetní mimo pokladnu: patří mezi ostatní závazky
// a spáruje se s výpisem. Předkontace, členění DPH, variabilní symbol a částky
// podle sazeb určuje src/pohoda-uctovani.js.

import { jenDatum } from './prazsky-cas.js';
import {
  celkem, cleneni, isCashReceipt, isVatDeductible, jeVydany, kSamovymereni, menaKod, parSymbol, poznamkaDokladu,
  predkontace, rozpad, stredisko, textDokladu, varSymbol,
} from './pohoda-uctovani.js';
import { vymereni } from './samovymereni.js';
import { cizihoStatu, dicDoHlaseni } from './staty.js';

// Řídicí znaky z PDF nebo z poznámky nesmí XML obsahovat ani zakódované.
const esc = (v) => String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// POHODA validuje délky řetězců podle XSD – delší hodnota shodí celý import
const zkrat = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function castka(n) {
  const v = Number(n || 0).toFixed(2);
  return v === '-0.00' ? '0.00' : v; // POHODA zápornou nulu neakceptuje
}

/**
 * Uzel [název, obsah, atributy] jako text. Obsah je hodnota nebo pole uzlů, prázdné
 * uzly se vynechají: prázdný element by POHODA vzala jako zadanou hodnotu.
 */
function vypis([nazev, obsah, atributy = {}], odsazeni = '  ') {
  const znacka = nazev + Object.entries(atributy).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  if (!Array.isArray(obsah)) return obsah === '' || obsah == null ? '' : `${odsazeni}<${znacka}>${esc(obsah)}</${nazev}>\n`;
  const vnitrek = obsah.filter(Boolean).map((u) => vypis(u, `${odsazeni}  `)).join('');
  return vnitrek && `${odsazeni}<${znacka}>\n${vnitrek}${odsazeni}</${nazev}>\n`;
}

/** Odkaz do číselníku POHODY zkratkou: předkontace, členění, středisko, země, měna. */
const ids = (nazev, zkratka) => [nazev, [['typ:ids', zkrat(zkratka, 19)]]];

const balicek = (id, doklad) => ['dat:dataPackItem', [doklad], { id, version: '2.0' }];

/** Adresa odběratele „ulice, PSČ město“ na části; jiný tvar zůstane celý v ulici. */
function rozdelAdresu(adresa) {
  const s = zkrat(adresa, 255);
  const m = s.match(/^(.*?),?\s*(\d{3} ?\d{2})[ ,]+(\D.*)$/);
  return m ? { ulice: m[1], psc: m[2], mesto: m[3] } : { ulice: s };
}

/**
 * Partner dokladu. DIČ potřebuje kontrolní hlášení (A.4, B.2, u samovyměření A.2).
 * Zkratka země je z číselníku POHODY (ISO kód), tuzemsko je výchozí a neposílá se.
 */
function partner(d) {
  if (d._type === 'receipt') return { nazev: d.vendor, ico: d.vendor_ico, dic: dicDoHlaseni(d.vendor_dic) };
  if (jeVydany(d)) return { nazev: d.client_name, ico: d.client_ico, dic: String(d.client_dic || '').replace(/\s/g, ''), ...rozdelAdresu(d.client_address) };
  return { nazev: d.supplier, ico: d.supplier_ico, dic: dicDoHlaseni(d.supplier_dic),
    ulice: d.supplier_address, mesto: d.supplier_city, psc: d.supplier_zip, stat: cizihoStatu(d) };
}

const partnerUzel = (ns, d) => {
  const p = partner(d);
  return [`${ns}:partnerIdentity`, [['typ:address', [
    ['typ:company', zkrat(p.nazev, 255)],
    ['typ:ico', zkrat(p.ico, 15)],
    ['typ:dic', zkrat(p.dic, 18)],
    ['typ:street', zkrat(p.ulice, 64)],
    ['typ:city', zkrat(p.mesto, 45)],
    ['typ:zip', zkrat(p.psc, 15)],
    ids('typ:country', p.stat),
  ]]]];
};

/** Datumy dokladu: vystavení, den účetního případu, den pro přiznání a den do kontrolního hlášení. */
function datumy(d) {
  const vystaveni = jenDatum(d._type === 'receipt' ? d.receipt_date : d.issue_date) ?? '';
  // DUZP vydané faktury k objednávce je den přijetí úplaty, ne den vystavení
  // (`taxable_date`, migrace 039). Do přiznání musí jít tentýž den, který
  // tiskne PDF – karta zaplacená 30. 9. s fakturou vystavenou 7. 10. patří
  // do zářijového DPH. Starší a ruční doklady ho nemají a zůstávají u data
  // vystavení.
  const duzp = jenDatum(d.taxable_date) ?? vystaveni;
  // Přijatý doklad uplatněný až v pozdějším měsíci (došel po uzávěrce) nese
  // v dateTax den uplatnění (`_uplatnit`, src/uzaverka.js) a skutečné DUZP
  // v dateKHDPH: do kontrolního hlášení patří datum z dokladu.
  const doPriznani = jenDatum(d._uplatnit) ?? duzp;
  const kDani = Number(d.vat_amount || 0) !== 0 || kSamovymereni(d);
  const odpocet = jeVydany(d) || isVatDeductible(d);
  // Účetní případ je v den plnění, na přelomu roku podle něj doklad patří do výnosů
  // a nákladů. Platba předem má DUZP dřív, než zboží odešlo, tam platí vystavení.
  const platbaPredem = d.type === 'issued' && d._objednavka && !d._objednavka.dobirka;
  return {
    vystaveni, duzp, doPriznani, pripad: platbaPredem ? vystaveni : duzp,
    dateTax: odpocet && (d._type !== 'receipt' || kDani) ? doPriznani : '',
    // Bez něj by v hlášení u dobropisu byl den z dateApplicationVAT, ne den opravy.
    dateKHDPH: kDani && (d.type === 'dobropis' || (!jeVydany(d) && odpocet)) ? duzp : '',
  };
}

/**
 * Součty dokladu v korunách. Doklad jde BEZ POLOŽEK: u dokladu s položkami POHODA
 * částky ze souhrnu nečte, počítá množství × jednotková cena a DPH po řádcích sama.
 * Prosinec 2026 by tak místo 62 182 Kč měl přes 391 tisíc. Bez položek převezme
 * součty podle sazeb na haléř, ty jsou stejné jako na vystaveném dokladu.
 */
const souctyUzel = (ns, d) => {
  const s = rozpad(d);
  return [`${ns}:homeCurrency`, [
    (s.none || !(s.low || s.high)) && ['typ:priceNone', castka(s.none)],
    ...['low', 'high'].flatMap((sazba) => {
      const nazev = `typ:price${sazba === 'low' ? 'Low' : 'High'}`;
      return s[sazba] || s[`${sazba}VAT`] ? [[nazev, castka(s[sazba])], [`${nazev}VAT`, castka(s[`${sazba}VAT`])]] : [];
    }),
  ]];
};

/**
 * Doklad v cizí měně: částky nese položka ve foreignCurrency, jedna za každou sazbu.
 * Koruny by POHODA u něj ignorovala a vznikl by s nulou (Anthropic, listopad 2026),
 * dopočítá je sama. Kurz v souhrnu je ČNB vyhlášený pracovní den před DUZP, stejný
 * bere ze svého lístku (5. 11. 2026 → 24,31 ze 4. 11.). Posílá se, aby u opozdilé
 * faktury nemohla vzít kurz k dateTax, tedy ke dni uplatnění.
 */
const polozkyVMene = (d) => {
  const s = rozpad(d);
  return [['high', s.high, s.highVAT], ['low', s.low, s.lowVAT], ['none', s.none, 0]].filter(([, zaklad, dph]) => zaklad || dph)
    .map(([sazba, zaklad, dph]) => ['inv:invoiceItem', [
      ['inv:text', zkrat(textDokladu(d), 90)],
      ['inv:quantity', '1.00'],
      ['inv:payVAT', 'false'],
      ['inv:rateVAT', sazba],
      ['inv:foreignCurrency', [['typ:unitPrice', castka(zaklad)], ['typ:price', castka(zaklad)], ['typ:priceVAT', castka(dph)]]],
    ]]);
};

// Faktura (vydaná i přijatá) a ostatní závazek → invoice
//
// U přijatého dokladu evidenční číslo nepředáváme – přiděluje ho POHODA
// z vlastní číselné řady. Dodavatelovo číslo jde do originalDocument („Doklad“),
// odkud ho bere kontrolní hlášení. Kdybychom ho poslali jako numberRequested,
// import padá na duplicitě s cizí řadou.
//
// Dobropis (src/dobropisy.js) jde jako vydaný opravný daňový doklad
// (issuedCorrectiveTax, jen CZ verze POHODY) s vlastním číslem z řady RR04,
// zápornými částkami a párovým symbolem opravované faktury (`opravuje_number`).
// Element correctiveDocument nepoužíváme: POHODA by podle něj hledala fakturu
// u sebe a ostatní údaje dokladu zahodila. Datum uskutečnění opravy jde do
// dateTax, do dateApplicationVAT pozdější z něj a vystavení (§ 42 odst. 6 ZDPH).
function faktura(d, poradi, nastaveni) {
  const uctenka = d._type === 'receipt';
  const vydany = jeVydany(d);
  const druh = uctenka ? 'commitment' : d.type === 'dobropis' ? 'issuedCorrectiveTax' : vydany ? 'issuedInvoice'
    : celkem(d) < 0 ? 'receivedCorrectiveTax' : 'receivedInvoice';
  const den = datumy(d);
  const mena = menaKod(d.currency);
  const cizi = mena !== 'CZK';
  return balicek(uctenka ? `zavazek-${d.id || poradi}` : zkrat(d.id || poradi, 32), ['inv:invoice', [
    ['inv:invoiceHeader', [
      ['inv:invoiceType', druh],
      vydany && ['inv:number', [['typ:numberRequested', zkrat(d.number, 32)]]],
      ['inv:symVar', varSymbol(d)],
      !vydany && ['inv:originalDocument', zkrat(d.supplier_number || d.number, 32)],
      ['inv:symPar', parSymbol(d)],
      ['inv:date', den.vystaveni],
      ['inv:dateTax', den.dateTax],
      ['inv:dateAccounting', den.pripad],
      ['inv:dateKHDPH', den.dateKHDPH],
      ['inv:dateDue', jenDatum(d.due_date) ?? den.vystaveni],
      d.type === 'dobropis' && ['inv:dateApplicationVAT', den.duzp > den.vystaveni ? den.duzp : den.vystaveni],
      ids('inv:accounting', predkontace(d, nastaveni)),
      ids('inv:classificationVAT', cleneni(d)),
      ['inv:text', zkrat(textDokladu(d), 240)],
      partnerUzel('inv', d),
      ['inv:numberOrder', zkrat(d._objednavka?.cislo, 32)],
      ['inv:dateOrder', d._objednavka?.den],
      ['inv:paymentType', [['typ:paymentType', uctenka && d.payment_method === 'Karta' ? 'creditcard' : 'draft']]],
      ids('inv:centre', stredisko(d)),
      ['inv:intNote', poznamkaDokladu(d)],
    ]],
    cizi && ['inv:invoiceDetail', polozkyVMene(d)],
    ['inv:invoiceSummary', [
      ['inv:roundingDocument', 'none'],
      cizi ? ['inv:foreignCurrency', [ids('typ:currency', mena), d._kurz && ['typ:rate', d._kurz], d._kurz && ['typ:amount', 1]]] : souctyUzel('inv', d),
    ]],
  ], { version: '2.0' }]);
}

// Účtenka placená hotově → agenda Pokladna, výdajový pokladní doklad
//
// Evidenční číslo se nepředává – POHODA ho přidělí z číselné řady zvolené
// pokladny, jinak import padá na neshodě s řadou. Číslo účtenky jde do
// originalDocument = „číslo paragonu“.
function pokladniDoklad(r, poradi, nastaveni) {
  const den = datumy(r);
  return balicek(`uctenka-${r.id || poradi}`, ['vou:voucher', [
    ['vou:voucherHeader', [
      ['vou:voucherType', 'expense'],
      ids('vou:cashAccount', nastaveni.cashAccount || 'Pokladna'),
      ['vou:originalDocument', zkrat(r.number, 32)],
      ['vou:date', den.vystaveni],
      ['vou:dateTax', den.dateTax],
      ['vou:dateKHDPH', den.dateKHDPH],
      ids('vou:accounting', predkontace(r, nastaveni)),
      ids('vou:classificationVAT', cleneni(r)),
      ['vou:text', zkrat(textDokladu(r), 240)],
      partnerUzel('vou', r),
      ids('vou:centre', stredisko(r)),
      ['vou:intNote', poznamkaDokladu(r)],
    ]],
    ['vou:voucherSummary', [souctyUzel('vou', r)]],
  ], { version: '2.0' }]);
}

/**
 * Vyměření DPH k faktuře ze zahraničí: povinnost přiznat a odpočet, dva interní
 * doklady jako z průvodce v POHODĚ. Základ je v korunách, do kontrolního hlášení
 * (A.2) jde číslo a DUZP faktury.
 */
function vymereniDph(d) {
  const v = vymereni(d);
  if (!v) return [];
  const den = datumy(d);
  return [['prizn', 'aInt', 'Přiznání'], ['odpoc', 'bInt', 'Odpočet']].map(([klic, ucet, popis], i) => (
    balicek(`${klic}-${zkrat(d.id, 32)}`, ['int:intDoc', [
      ['int:intDocHeader', [
        ['int:symVar', varSymbol(d)],
        ['int:date', den.doPriznani],
        ['int:dateTax', den.doPriznani],
        ['int:dateAccounting', den.doPriznani],
        ['int:dateKHDPH', den.duzp],
        ids('int:accounting', ucet),
        ids('int:classificationVAT', v.cleneni[i]),
        ['int:numberKHDPH', zkrat(d.supplier_number || d.number, 32)],
        ['int:text', zkrat(`${popis} DPH z faktury ${d.supplier_number || d.number} (${[d.supplier, d.internal_number].filter(Boolean).join(', ')})`, 240)],
        partnerUzel('int', d),
      ]],
      ['int:intDocSummary', [
        ['int:roundingDocument', 'none'],
        ['int:homeCurrency', [['typ:priceHigh', castka(v.zaklad)], ['typ:priceHighVAT', castka(v.dan)]]],
      ]],
    ], { version: '2.0' }])));
}

/**
 * Balíček pro POHODU. `nastaveni` je nastaveniPohody() z src/pohoda-uctovani.js
 * a `note`; ico určuje účetní jednotku, bez něj POHODA balíček odmítne.
 *
 * Id balíčku je pro všechny exporty stejné: POHODA pozná už nahraný doklad podle
 * dvojice id balíčku a id dokladu (volba „Kontrola duplicity dávek“ v průvodci
 * importem). S jiným id by uzávěrka založila znovu, co přišlo ručním exportem.
 */
export function buildPohodaXml(doklady, nastaveni = {}) {
  const obsah = doklady.flatMap((d, i) => (d._type === 'receipt' && isCashReceipt(d)
    ? [pokladniDoklad(d, i + 1, nastaveni)]
    : [faktura(d, i + 1, nastaveni), ...(nastaveni.vymereni && d.type === 'received' ? vymereniDph(d) : [])]));
  return `<?xml version="1.0" encoding="UTF-8"?>
<dat:dataPack
  xmlns:dat="http://www.stormware.cz/schema/version_2/data.xsd"
  xmlns:inv="http://www.stormware.cz/schema/version_2/invoice.xsd"
  xmlns:vou="http://www.stormware.cz/schema/version_2/voucher.xsd"
  xmlns:int="http://www.stormware.cz/schema/version_2/intDoc.xsd"
  xmlns:typ="http://www.stormware.cz/schema/version_2/type.xsd"
  id="one-seil-space"${nastaveni.ico ? `
  ico="${esc(String(nastaveni.ico).replace(/\s/g, ''))}"` : ''}
  application="one.seil.space" version="2.0"
  note="${esc(zkrat(nastaveni.note || 'Export z one.seil.space', 200))}">
${obsah.map((u) => vypis(u)).join('')}</dat:dataPack>`;
}
