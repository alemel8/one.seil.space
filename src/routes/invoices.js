import { getDb, generateId } from '../db.js';
import { renderInvoicePdf } from '../pdf.js';
import { sendInvoiceEmail, sendReminderEmail, sendSouhrnnaUpominka, predmetFaktury, sendDobropisEmail } from '../email.js';
import { brandForShopId } from '../brand.js';
import { buildPohodaXml } from '../pohoda.js';
import { historiePredkontaci, najdiVzor } from '../pohoda-vzor.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dalsiCisloRady, nahledRady, paymentVs, radaPodleCisla, renderSeriesNumber } from '../series-format.js';
import { saveAttachment, deleteAttachment, isSupportedMime, markMissingAttachments } from '../attachments.js';
import { denUhradyZFormulare, uhradaFakturyObjednavky, zobrazeniUhrady } from '../danovy-doklad.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../prazsky-cas.js';
import { rezimUprav } from '../upravy.js';
import { extractInvoiceData, importujSoubor, MAX_POKUSU } from '../gdrive-import.js';
import { nahratBrzy, stavNahrani } from '../gdrive-nahravani.js';
import { shodaBezIco } from '../prijata-faktura.js';
import { parametr, strankovani, VELIKOSTI } from '../strankovani.js';
import { jeVerejneId } from '../verejne-id.js';
import { bezpecnyNavrat } from '../navrat.js';
import { zalozka } from '../zalozky.js';
import { filtrDokladu, podminkyFiltru } from '../filtr-dokladu.js';
import { nactiPodklady, rozdelAdresy, vyberFakturacniEmail } from '../fakturacni-email.js';
import { firmaPodleDic } from '../parovani-faktur.js';
import { retezKObjednavce } from '../navazane-doklady.js';
import { adresaObjednavky } from '../detail-objednavky.js';
import { PODKLAD_STAVY } from '../hr.js';
import { bezVzorce, radekCsv } from '../csv.js';
import { eshopyVRozsahu, jeOmezeny, rozsahEshopu, vidiEshop, vRozsahu } from '../rozsah-eshopu.js';
import { cilPrijateFaktury, popisPravidel } from '../cil-prijate-faktury.js';
import { doplnDodavateleTise, zmenaDodavatele } from '../dodavatel-faktury.js';
import { dokladFaktury, dokladyPoplatku, zapocetDobropisu, zrusInterniDoklad } from '../interni-doklady.js';
import { KODY_DOKLADU_ODMENY, VETY_DOKLADU_ODMENY, meniZamcene, odmenaDodavatele, vazbaFaktury, vazbaFakturySql } from '../doklad-odmeny.js';
import { upravitFakturu } from '../pletarky-odmeny.js';
import { balikPoPripojeniPohybu } from '../balik-po-zaplaceni.js';
import { potvrzeniPoPripojeniPohybu } from '../potvrzeni-platby.js';
import {
  ChybaDobropisu, CHYBY_DOBROPISU, DUVODY_OPRAVY, dobropisyFaktury, polozkyKOprave, popisDuvodu, vyberZFormulare,
  vystavDobropis, zbyvaZFaktury, zpusobVraceni,
} from '../dobropisy.js';
import {
  PREKAZKY_FAKTURY_K_NAKUPU, smiNakup, penize, nakupyKFakture, nakupyKPrirazeni, polozkyNakupu, srovnaniNakupuAFaktur,
  priradFakturuKNakupum, odeberFakturuZNakupu,
} from '../nakupni-doklady.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const PDFS_DIR   = path.join(projectRoot, 'data/pdfs');

const STATUSES_ISSUED   = ['Nezaplacena', 'Zaplacena', 'Po splatnosti', 'Storno'];
// Dobropis po splatnosti nebývá (peníze vrací firma): stav a jeho popisek.
const STAVY_DOBROPISU   = [['Nezaplacena', 'K vrácení'], ['Zaplacena', 'Vráceno'], ['Storno', 'Storno']];
const STATUSES_RECEIVED = ['Nezaplacena', 'Zaplacena', 'Po splatnosti', 'Storno'];

// Záložky Vydané | Zálohové nad seznamem vydaných dokladů: [klíč, popisek, adresa].
// Zálohové jsou řádky s type = 'proforma' a v menu mají vlastní položku
// (src/access.js), proto i vlastní adresu. Dřívější ?typ=zalohove přesměruje.
// Dobropisy (type = 'dobropis', migrace 100) mají v menu odkaz s vlastní adresou.
const DRUHY_VYDANYCH = [
  ['vydane', 'Vydané', '/ucetnictvi/vydane-faktury'],
  ['zalohove', 'Zálohové', '/ucetnictvi/zalohove-faktury'],
  ['dobropisy', 'Dobropisy', '/ucetnictvi/dobropisy'],
];
/** Typ řádku accounting_invoices podle klíče z DRUHY_VYDANYCH. */
const TYP_DRUHU = { vydane: 'issued', zalohove: 'proforma', dobropisy: 'dobropis' };
// Záložky upomínek (?status=): klíč je hodnota sloupce status, Vše je bez podmínky.
// Záložky importu z Disku: co ještě ve faktuřách není a co už je.
const ZALOZKY_GDRIVE = [['nenahrane', 'Nenahrané'], ['nahrane', 'Nahrané']];
const ZALOZKY_UPOMINEK = [['ceka', 'Čeká na odeslání'], ['odeslana', 'Odeslané'], ['zrusena', 'Zrušené'], ['vse', 'Vše']];

/** Adresa seznamu podle klíče z DRUHY_VYDANYCH. */
function adresaDruhu(klic) {
  return DRUHY_VYDANYCH.find(([k]) => k === klic)[2];
}

/**
 * Adresa seznamu, na kterém vydaný doklad je: zálohová faktura na Zálohových
 * fakturách, ostatní na Vydaných. Detail obou bydlí pod /ucetnictvi/vydane-faktury/:id
 * (odkazy v e-mailech, bance, CRM a projektech), v menu má ale svítit jeho seznam.
 */
export function seznamVydanehoDokladu(invoice) {
  return adresaDruhu(invoice?.type === 'proforma' ? 'zalohove' : invoice?.type === 'dobropis' ? 'dobropisy' : 'vydane');
}

// Nárok na odpočet DPH: checkbox chodí z prohlížeče jen zaškrtnutý.
// U reprezentace ho zákon nepřipouští (§ 72 odst. 4 ZDPH), proto ho
// formulář nabízí vypnout a export pak celou částku hodí do nákladů.
function vatDeductibleFrom(body) {
  return ['on', '1', 'true'].includes(String(body.vat_deductible ?? ''));
}

// Zkratka předkontace nebo členění DPH z POHODY (migrace 050). Export ji
// stejně zkrátí na 20 znaků (src/pohoda.js), tak ať detail ukazuje, co odejde.
// Routy ji ukládají jen, když ji formulář posílá: starší formulář bez pole
// ji nesmí smazat.
export function zkratkaPohody(v) {
  return String(v ?? '').trim().slice(0, 20);
}

// Faktura u odměny pletařky (src/doklad-odmeny.js): kód do adresy → věta.
const FAKTURA_ODMENY = {
  [KODY_DOKLADU_ODMENY.nas]:       VETY_DOKLADU_ODMENY.nas,
  [KODY_DOKLADU_ODMENY.prirazeny]: VETY_DOKLADU_ODMENY.prirazeny,
};

// Hlášky detailu přijaté faktury podle ?error=. Text nikdy nejde z adresy.
const CHYBY_PRIJATE = {
  __proto__: null,
  duplicita: 'Faktura s tímto číslem už v systému je, a to od stejného dodavatele. Zkontrolujte číslo a IČO nebo název dodavatele.',
  datum: 'Vyplňte platné datum přijetí a splatnosti.',
  eshop: 'Vyberte e-shop, ke kterému faktura patří (jen z vašich e-shopů).',
  ...FAKTURA_ODMENY,
  // Vydané objednávky zboží k faktuře (migrace 083).
  ...PREKAZKY_FAKTURY_K_NAKUPU,
};

/** Vydané objednávky zboží k přijaté faktuře přiřadí jen ten, kdo je vidí. */
const VO = 'vydana_objednavka';
const BEZ_PRAVA_NAKUPU = 'Objednávky přiřadí jen ten, kdo má přístup k Vydaným objednávkám zboží.';

const FORM_ERRORS = {
  __proto__: null,
  klient:    'Vyplňte klienta.',
  polozky:   'Faktura musí mít alespoň jednu položku s popisem.',
  castka:    'Celková částka musí být větší než nula.',
  duplicita: 'Faktura s tímto číslem už existuje.',
  rada:      'Zvolená číselná řada není aktivní. Vyberte jinou.',
  'rada-obsazena': 'Příští číslo z řady už má jiná faktura. Upravte příští pořadí v Nastavení firmy, záložka Číselné řady.',
};

// ── Načtení nastavení firmy (issuer) ─────────────────────────

async function getIssuer(sql) {
  const [company] = await sql`SELECT * FROM company_settings LIMIT 1`;
  return company || {};
}

// ── Výpočet DPH souhrnu ───────────────────────────────────────

export function calcVatSummary(items) {
  const byRate = {};
  for (const item of items) {
    const rate = Number(item.vat_rate);
    if (!byRate[rate]) byRate[rate] = { rate, base: 0, vat: 0, total: 0 };
    byRate[rate].base  += Number(item.amount);
    byRate[rate].vat   += Number(item.vat_amount);
    byRate[rate].total += Number(item.total);
  }
  return Object.values(byRate).sort((a, b) => b.rate - a.rate);
}

// ── Položky z formuláře ──────────────────────────────────────
//
// Formulář posílá řádky jako paralelní pole (item_name, item_qty, …).
// Jeden řádek přijde jako string, víc řádků jako pole – proto toArray.

function toArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

export function parseItemRows(body) {
  const names  = toArray(body.item_name);
  const qtys   = toArray(body.item_qty);
  const units  = toArray(body.item_unit);
  const prices = toArray(body.item_price);
  const rates  = toArray(body.item_vat);

  const items = [];
  for (let i = 0; i < names.length; i++) {
    const name = String(names[i] ?? '').trim();
    if (!name) continue;

    const quantity     = parseFloat(qtys[i])   || 0;
    const pricePerUnit = parseFloat(prices[i]) || 0;
    const vatRate      = parseFloat(rates[i])  || 0;

    const amount    = round2(quantity * pricePerUnit);
    const vatAmount = round2(amount * vatRate / 100);

    items.push({
      name, quantity, unit: String(units[i] ?? 'ks').trim() || 'ks',
      pricePerUnit, vatRate, amount, vatAmount, total: round2(amount + vatAmount),
    });
  }
  return items;
}

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function sumItems(items) {
  const amount    = round2(items.reduce((s, it) => s + it.amount, 0));
  const vatAmount = round2(items.reduce((s, it) => s + it.vatAmount, 0));
  return { amount, vatAmount, total: round2(amount + vatAmount) };
}

// ── Napojení faktury na CRM ──────────────────────────────────

// Firma podle IČO, pak podle DIČ (zahraniční firma bez IČO, src/parovani-faktur.js),
// nakonec podle přesného názvu.
async function findCrmCompanyId(sql, ico, name, dic = '') {
  if (ico) {
    const [byIco] = await sql`SELECT id FROM crm_companies WHERE ico = ${ico} LIMIT 1`;
    if (byIco) return byIco.id;
  }
  const byDic = await firmaPodleDic(sql, { dic, ico, nazev: name });
  if (byDic) return byDic;
  if (name) {
    const [byName] = await sql`SELECT id FROM crm_companies WHERE LOWER(name) = ${name.toLowerCase()} LIMIT 1`;
    if (byName) return byName.id;
  }
  return null;
}

/**
 * Projekt, ke kterému ručně vystavená faktura patří: jen když ho firma má
 * právě jeden. Víc projektů se rozhodne na detailu projektu (Fakturace →
 * Přiřadit), hádat by tu znamenalo tiše přiřadit fakturu špatně.
 */
async function jedinyProjektFirmy(sql, companyId) {
  if (!companyId) return null;
  const projekty = await sql`SELECT id FROM projects WHERE company_id = ${companyId} LIMIT 2`;
  return projekty.length === 1 ? projekty[0].id : null;
}

async function findCrmContactId(sql, email) {
  if (!email) return null;
  const [row] = await sql`SELECT id FROM crm_contacts WHERE LOWER(email) = ${email.toLowerCase()} LIMIT 1`;
  return row?.id ?? null;
}

/**
 * E-mail klienta pro ruční odeslání a upomínky: přednostně z faktury, jinak
 * stejné pořadí jako u šablon (vyberFakturacniEmail – fakturační e-mail
 * projektu, firmy, kontakt, obecný e-mail firmy), nakonec firma podle IČO.
 * Kontakt uvedený přímo na faktuře má přednost před kontaktem projektu.
 */
async function resolveClientEmail(sql, invoice) {
  if (invoice.client_email) return invoice.client_email;

  const { projekt, firma, kontakt: kontaktProjektu } = await nactiPodklady(sql, {
    projektId: invoice.project_id ?? null, firmaId: invoice.crm_company_id ?? null,
  });
  let kontakt = kontaktProjektu;
  if (invoice.crm_contact_id) {
    const [c] = await sql`SELECT email FROM crm_contacts WHERE id = ${invoice.crm_contact_id}`;
    if (c?.email) kontakt = c;
  }
  const { email } = vyberFakturacniEmail({ projekt, firma, kontakt });
  if (email) return email;

  if (invoice.client_ico) {
    const [c] = await sql`
      SELECT COALESCE(NULLIF(billing_email, ''), email) AS email FROM crm_companies
       WHERE ico = ${invoice.client_ico} AND (billing_email <> '' OR email <> '') LIMIT 1`;
    if (c?.email) return c.email;
  }
  return '';
}

// ── Odeslané e-maily ─────────────────────────────────────────

export async function logInvoiceEmail(sql, { invoiceId, kind, level = null, email, subject, status, error = '', userId = null }) {
  await sql`
    INSERT INTO invoice_emails (invoice_id, kind, reminder_level, email, subject, status, error, sent_by)
    VALUES (${invoiceId}, ${kind}, ${level}, ${email}, ${subject}, ${status}, ${error}, ${userId ?? null})
  `;
}

/** Uloží odeslané PDF, ať je dohledatelné, co přesně klient dostal. */
async function storeInvoicePdf(invoice, pdfBuffer, log) {
  try {
    if (!existsSync(PDFS_DIR)) await mkdir(PDFS_DIR, { recursive: true });
    const name = `faktura-${invoice.id}.pdf`;
    await writeFile(path.join(PDFS_DIR, name), pdfBuffer);
    return name;
  } catch (err) {
    // Archivace je vedlejší – když selže, e-mail už stejně odešel
    log?.warn({ err }, 'PDF faktury se nepodařilo uložit');
    return null;
  }
}

// ── Odeslání faktury e-mailem ────────────────────────────────

/**
 * PDF a parametry e-mailu s fakturou – bez odeslání a bez zápisu. Sdílí ho
 * odeslatFakturu() a náhled (scripts/nahled-faktury-emailem.js), ať náhled
 * ukazuje přesně to, co klient dostane. `items` jsou řádky ve tvaru
 * accounting_invoice_items; bez nich se načtou k faktuře.
 */
export async function pripravEmailFaktury(sql, invoice, email, items = null) {
  const polozky = items ?? await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${invoice.id} ORDER BY id`;
  const issuer = await getIssuer(sql);
  const vatSummary = calcVatSummary(polozky);
  const brand = await brandForShopId(invoice.shop_id);
  const subject = predmetFaktury({ invoice, brand });
  const [ord] = invoice.order_id
    ? await sql`SELECT order_number, payment_method FROM shop_orders WHERE id = ${invoice.order_id} LIMIT 1`
    : [];
  // E-mail ukazuje platební údaje jen tam, kde je ukazuje i PDF v příloze.
  // U dobírky a zaplacené faktury by číslo účtu s QR kódem svádělo k platbě,
  // kterou nikdo nečeká.
  const { instrukce } = zobrazeniUhrady({ invoice, paymentMethod: ord?.payment_method });

  const pdfBuffer = await renderInvoicePdf({ invoice, items: polozky, issuer, vatSummary, brand,
    vs: paymentVs(invoice, ord?.order_number), paymentMethod: ord?.payment_method });
  return {
    invoice, issuer, brand, email, pdfBuffer, subject,
    paymentMethod: ord?.payment_method,
    paymentDetails: instrukce ? {
      bankAccount:    issuer.bank_account || '',
      iban:           issuer.iban || '',
      variableSymbol: paymentVs(invoice, ord?.order_number),
    } : undefined,
  };
}

/**
 * Pošle vydanou nebo zálohovou fakturu s PDF v příloze a zapíše pokus do
 * invoice_emails. Sdílí ji tlačítko na detailu faktury a generátor
 * opakovaných faktur (src/recurring.js), ať klient dostane z obou cest
 * stejný e-mail i s platebními údaji. Chybu nevyhazuje, vrací { ok, error }.
 */
export async function odeslatFakturu(sql, invoice, email, { userId = null, log } = {}) {
  let subject = predmetFaktury({ invoice });
  try {
    const zprava = await pripravEmailFaktury(sql, invoice, email);
    subject = zprava.subject;
    const { pdfBuffer } = zprava;
    await sendInvoiceEmail(zprava);

    const pdfPath = await storeInvoicePdf(invoice, pdfBuffer, log);
    await sql`
      UPDATE accounting_invoices
      SET client_email = ${email},
          pdf_path = COALESCE(${pdfPath}, pdf_path),
          modified_at = NOW()
      WHERE id = ${invoice.id}
    `;
    await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'faktura', email, subject,
                                 status: 'odeslano', userId });
    return { ok: true };
  } catch (err) {
    log?.error({ err }, 'Chyba odeslání faktury emailem');
    await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'faktura', email, subject,
                                 status: 'chyba', error: err.message, userId });
    return { ok: false, error: err.message };
  }
}

// ── Dobropisy (opravné daňové doklady, src/dobropisy.js) ─────

/**
 * Adresa pro dobropis: jako u faktury (resolveClientEmail), u dokladu
 * e-shopu jinak e-mail z objednávky. Faktura z e-shopu adresu neukládá,
 * zákazníkovi ji posílá vyřízení na e-mail objednávky.
 */
async function emailDobropisu(sql, doklad) {
  const email = await resolveClientEmail(sql, doklad);
  if (email || !doklad.order_id) return email;
  const [o] = await sql`SELECT email FROM shop_orders WHERE id = ${doklad.order_id}`;
  return String(o?.email ?? '').trim();
}

/** Opravovaná faktura, objednávka a způsob vrácení peněz k dobropisu. */
async function podkladyDobropisu(sql, dobropis) {
  const [faktura] = await sql`
    SELECT id, number, status, type, total_amount, currency, issue_date, taxable_date, order_id, doklad_k_platbe
      FROM accounting_invoices WHERE id = ${dobropis.opravuje_invoice_id}`;
  const [order] = dobropis.order_id
    ? await sql`SELECT id, order_number, payment_method, status FROM shop_orders WHERE id = ${dobropis.order_id} LIMIT 1`
    : [];
  const zapocet = await zapocetDobropisu(sql, dobropis.id);
  const vraceni = zpusobVraceni(order?.payment_method, { vraceno: dobropis.status === 'Zaplacena', zapocet: Boolean(zapocet) });
  return { faktura: faktura || null, order: order || null, vraceni, zapocet };
}

/**
 * PDF dobropisu a podklady k němu. Sdílí ho tlačítko PDF na detailu
 * i e-mail, ať zákazník dostane přesně to, co vidí obsluha.
 */
export async function pdfDobropisu(sql, dobropis, items = null) {
  const polozky = items ?? await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${dobropis.id} ORDER BY id`;
  const { faktura, order, vraceni } = await podkladyDobropisu(sql, dobropis);
  const issuer = await getIssuer(sql);
  const brand = await brandForShopId(dobropis.shop_id);
  const pdfBuffer = await renderInvoicePdf({
    invoice: { ...dobropis, order_number: order?.order_number }, items: polozky, issuer,
    vatSummary: calcVatSummary(polozky), brand,
    dobropis: {
      fakturaCislo: faktura?.number ?? '',
      fakturaDuzp: faktura ? (faktura.taxable_date || faktura.issue_date) : null,
      duvod: popisDuvodu(dobropis.duvod_opravy),
      vraceni: dobropis.status === 'Storno' ? '' : vraceni.pdf,
    },
  });
  return { pdfBuffer, faktura, order, vraceni, issuer, brand };
}

/** PDF daňového dokladu k přijaté platbě (src/doklad-k-platbe.js), příloha e-mailu s dobropisem. */
async function pdfDokladuKPlatbe(sql, id) {
  const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${id}`;
  const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${id} ORDER BY id`;
  const [order] = await sql`SELECT payment_method FROM shop_orders WHERE id = ${invoice.order_id}`;
  return renderInvoicePdf({
    invoice, items, issuer: await getIssuer(sql), vatSummary: calcVatSummary(items),
    brand: await brandForShopId(invoice.shop_id), paid: true, paymentMethod: order?.payment_method,
  });
}

/**
 * Pošle dobropis zákazníkovi s PDF v příloze a zapíše pokus do
 * invoice_emails (kind 'faktura': e-mail s dokladem). Chybu nevyhazuje,
 * vrací { ok, error } jako odeslatFakturu().
 */
export async function odeslatDobropis(sql, dobropis, email, { userId = null, log } = {}) {
  let subject = `Opravný daňový doklad ${dobropis.number}`;
  try {
    const { pdfBuffer, faktura, vraceni, issuer, brand } = await pdfDobropisu(sql, dobropis);
    // Doklad k přijaté platbě zákazník ještě nedostal, jde s dobropisem v jednom e-mailu.
    const pdfDokladu = faktura?.doklad_k_platbe ? await pdfDokladuKPlatbe(sql, faktura.id) : null;
    ({ subject } = await sendDobropisEmail({
      pdfDokladu, dobropis, faktura, issuer, brand, email, pdfBuffer, vraceni, duvod: popisDuvodu(dobropis.duvod_opravy),
    }));
    const pdfPath = await storeInvoicePdf(dobropis, pdfBuffer, log);
    await sql`
      UPDATE accounting_invoices
         SET client_email = ${email}, pdf_path = COALESCE(${pdfPath}, pdf_path), modified_at = NOW()
       WHERE id = ${dobropis.id}`;
    await logInvoiceEmail(sql, { invoiceId: dobropis.id, kind: 'faktura', email, subject, status: 'odeslano', userId });
    if (pdfDokladu) await logInvoiceEmail(sql, { invoiceId: faktura.id, kind: 'faktura', email, subject, status: 'odeslano', userId });
    return { ok: true };
  } catch (err) {
    log?.error({ err }, 'Chyba odeslání dobropisu e-mailem');
    await logInvoiceEmail(sql, { invoiceId: dobropis.id, kind: 'faktura', email, subject,
                                 status: 'chyba', error: err.message, userId });
    return { ok: false, error: err.message };
  }
}

/**
 * Dobropis k vydané faktuře a hned e-mailem zákazníkovi (když je adresa).
 * Sdílí ho formulář dobropisu i storno objednávky (src/routes/toneracek.js).
 * Chyba vystavení letí jako ChybaDobropisu, chyba e-mailu jen ve výsledku.
 */
export async function vystavAOdesliDobropis(sql, { invoiceId, vyber = null, duvod, poznamka = '', datumOpravy = null,
  email = null, uzivatelId = null, log } = {}) {
  const dobropis = await vystavDobropis(sql, { invoiceId, vyber, duvod, poznamka, datumOpravy, uzivatelId });
  const adresa = email === null ? await emailDobropisu(sql, dobropis) : String(email).trim();
  const odeslani = adresa ? await odeslatDobropis(sql, dobropis, adresa, { userId: uzivatelId, log }) : null;
  return { dobropis, odeslani };
}

/** Zbývá z faktury opravit? Pro tlačítko na detailu faktury a storno objednávky. */
export async function dobropisovatelnaFaktura(sql, invoice) {
  if (!invoice || invoice.type !== 'issued' || invoice.status === 'Storno' || !(Number(invoice.total_amount) > 0)) return null;
  const dobropisy = await dobropisyFaktury(sql, invoice.id);
  const zbyva = zbyvaZFaktury(invoice, dobropisy);
  return { dobropisy, zbyva };
}

// ── Odeslání upomínky ────────────────────────────────────────
//
// Sdílené oběma cestami: tlačítkem na detailu faktury i seznamem upomínek.
// Upomínku vždy spouští člověk – worker ji jen připraví do stavu 'ceka'.

export function daysOverdue(dueDate, today = new Date()) {
  if (!dueDate) return 0;
  const diff = today - new Date(dueDate);
  return Math.max(0, Math.floor(diff / 86400000));
}

export async function deliverReminder(sql, { invoice, email, level, reminderId = null, daysOverdue: days, userId, log }) {
  const issuer = await getIssuer(sql);
  const overdue = days ?? daysOverdue(invoice.due_date);
  let subject = `Upomínka k faktuře ${invoice.number}`;
  // Zálohovku k objednávce zákazník platí pod číslem objednávky, takže i
  // upomínka musí uvádět tentýž symbol jako původní e-mail a PDF.
  const [ord] = await sql`SELECT order_number, payment_method FROM shop_orders WHERE id = ${invoice.order_id} LIMIT 1`;

  // Dobírku zákazník platí dopravci při převzetí a peníze posílá Zásilkovna.
  // „Po splatnosti“ u ní znamená nespárovanou dobírku, ne dluh zákazníka –
  // upomínka s číslem účtu by chtěla zaplatit podruhé, u nevyzvednuté zásilky
  // za zboží, které nedostal. Fronta je nezakládá (prepareReminders()) a detail
  // faktury tlačítko nenabízí; tohle je pojistka pro obě cesty k odeslání.
  // Do historie odeslání se zapíše, ať je vidět, proč nic neodešlo.
  if (ord?.payment_method === 'Dobírka') {
    const error = 'Faktura k dobírce se neupomíná – zákazník platí dopravci při převzetí, peníze posílá Zásilkovna.';
    await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'upominka', level, email, subject,
                                 status: 'chyba', error, userId });
    return { ok: false, error };
  }

  try {
    const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${invoice.id} ORDER BY id`;
    // Přiložená faktura je tentýž doklad, jaký zákazník dostal – s formou
    // platby z objednávky, ne s výchozím převodem.
    const pdfBuffer = await renderInvoicePdf({ invoice, items, issuer, vatSummary: calcVatSummary(items),
      brand: await brandForShopId(invoice.shop_id), vs: paymentVs(invoice, ord?.order_number),
      paymentMethod: ord?.payment_method });

    ({ subject } = await sendReminderEmail({
      invoice, issuer, brand: await brandForShopId(invoice.shop_id),
      email, pdfBuffer, level, daysOverdue: overdue,
      paymentDetails: {
        bankAccount:    issuer.bank_account || '',
        iban:           issuer.iban || '',
        variableSymbol: paymentVs(invoice, ord?.order_number),
      },
    }));

    // Upomínka odeslaná z detailu faktury nemusí mít připravený záznam
    await sql`
      INSERT INTO invoice_reminders (invoice_id, level, days_overdue, status, sent_at, sent_to)
      VALUES (${invoice.id}, ${level}, ${overdue}, 'odeslana', NOW(), ${email})
      ON CONFLICT (invoice_id, level)
      DO UPDATE SET status = 'odeslana', sent_at = NOW(), sent_to = ${email}
    `;
    await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'upominka', level, email, subject,
                                 status: 'odeslano', userId });
    return { ok: true };
  } catch (err) {
    log?.error({ err }, 'Chyba odeslání upomínky');
    await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'upominka', level, email, subject,
                                 status: 'chyba', error: err.message, userId });
    return { ok: false, error: err.message };
  }
}

// ── Souhrnná a hromadná upomínka ─────────────────────────────
//
// Hromadné odeslání ze seznamu vydaných faktur: faktury po splatnosti se
// seskupí podle příjemce (adresa a e-shop) a každý dostane jeden e-mail.
// Jedna faktura jde stejnou cestou jako z detailu (deliverReminder), víc
// faktur souhrnnou upomínkou se všemi PDF v příloze.

/** Stupně upomínek z nastavení firmy, jinak výchozí 3, 14 a 30 dní (jako fronta). */
const VYCHOZI_STUPNE = [{ level: 1, days: 3 }, { level: 2, days: 14 }, { level: 3, days: 30 }];

export async function stupneUpominek(sql) {
  const [company] = await sql`SELECT reminder_levels FROM company_settings LIMIT 1`;
  return Array.isArray(company?.reminder_levels) && company.reminder_levels.length ? company.reminder_levels : VYCHOZI_STUPNE;
}

/** Nejvyšší dosažený stupeň podle dní po splatnosti, nejméně 1 (jako prepareReminders). */
export function stupenPodleDni(dni, stupne = VYCHOZI_STUPNE) {
  const dosazeny = stupne.filter(l => dni >= Number(l.days)).map(l => Number(l.level));
  return Math.min(3, Math.max(1, ...dosazeny));
}

/** Klíč příjemce: e-shop a adresy bez ohledu na pořadí a velikost písmen. */
export const klicPrijemce = (shopId, email) =>
  `${shopId ?? ''}|${rozdelAdresy(email).map(a => a.toLowerCase()).sort().join(',')}`;

/**
 * Pošle jednu upomínku za víc faktur téhož příjemce a ke každé faktuře zapíše
 * upomínku (invoice_reminders) i pokus (invoice_emails). Faktury mají mít
 * stejný e-shop (shop_id). Chybu nevyhazuje, vrací { ok, error }.
 */
export async function deliverSouhrnnaUpominka(sql, { invoices, email, level, userId = null, log, now = new Date() }) {
  const issuer = await getIssuer(sql);
  const brand = await brandForShopId(invoices[0].shop_id);
  const dnes = prazskeDatum(now);
  let subject = `Upomínka k fakturám ${invoices.map(i => i.number).join(', ')}`;
  try {
    const faktury = [];
    for (const invoice of [...invoices].sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))) {
      const [ord] = await sql`SELECT order_number, payment_method FROM shop_orders WHERE id = ${invoice.order_id} LIMIT 1`;
      const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${invoice.id} ORDER BY id`;
      const vs = paymentVs(invoice, ord?.order_number);
      const pdfBuffer = await renderInvoicePdf({ invoice, items, issuer, vatSummary: calcVatSummary(items),
        brand, vs, paymentMethod: ord?.payment_method });
      faktury.push({ invoice, variableSymbol: vs, daysOverdue: daysOverdue(invoice.due_date, new Date(`${dnes}T12:00:00Z`)), pdfBuffer });
    }
    ({ subject } = await sendSouhrnnaUpominka({
      faktury, issuer, brand, email, level,
      paymentDetails: { bankAccount: issuer.bank_account || '', iban: issuer.iban || '' },
    }));
    for (const f of faktury) {
      await sql`
        INSERT INTO invoice_reminders (invoice_id, level, days_overdue, status, sent_at, sent_to)
        VALUES (${f.invoice.id}, ${level}, ${f.daysOverdue}, 'odeslana', NOW(), ${email})
        ON CONFLICT (invoice_id, level)
        DO UPDATE SET status = 'odeslana', sent_at = NOW(), sent_to = ${email}
      `;
      await logInvoiceEmail(sql, { invoiceId: f.invoice.id, kind: 'upominka', level, email, subject, status: 'odeslano', userId });
    }
    return { ok: true };
  } catch (err) {
    log?.error({ err }, 'Chyba odeslání souhrnné upomínky');
    for (const invoice of invoices) {
      await logInvoiceEmail(sql, { invoiceId: invoice.id, kind: 'upominka', level, email, subject, status: 'chyba', error: err.message, userId });
    }
    return { ok: false, error: err.message };
  }
}

/**
 * Hromadné odeslání upomínek k vybraným fakturám. `uroven` je 'auto'
 * (stupeň podle dní po splatnosti, u souhrnné nejvyšší z jejích faktur)
 * nebo 1, 2, 3. Přeskočí faktury, které nejsou po splatnosti, dobírky
 * (zákazník platí dopravci) a faktury bez e-mailu. Vrací počty pro hlášku.
 */
export async function odesliUpominkyHromadne(sql, { invoices, uroven = 'auto', userId = null, log }) {
  const pocty = { emailu: 0, faktur: 0, preskoceno: 0, bezEmailu: 0, chyb: 0 };
  const stupne = await stupneUpominek(sql);
  const skupiny = new Map();
  for (const invoice of invoices) {
    const [ord] = invoice.order_id
      ? await sql`SELECT payment_method FROM shop_orders WHERE id = ${invoice.order_id} LIMIT 1` : [];
    if (invoice.status !== 'Po splatnosti' || ord?.payment_method === 'Dobírka') { pocty.preskoceno++; continue; }
    const email = await resolveClientEmail(sql, invoice);
    if (!email) { pocty.bezEmailu++; continue; }
    const klic = klicPrijemce(invoice.shop_id, email);
    if (!skupiny.has(klic)) skupiny.set(klic, { email, invoices: [] });
    skupiny.get(klic).invoices.push(invoice);
  }
  const pevny = ['1', '2', '3'].includes(String(uroven)) ? Number(uroven) : null;
  for (const { email, invoices: skupina } of skupiny.values()) {
    const level = pevny ?? Math.max(...skupina.map(i => stupenPodleDni(daysOverdue(i.due_date), stupne)));
    const vysledek = skupina.length === 1
      ? await deliverReminder(sql, { invoice: skupina[0], email, level, userId, log })
      : await deliverSouhrnnaUpominka(sql, { invoices: skupina, email, level, userId, log });
    if (vysledek.ok) { pocty.emailu++; pocty.faktur += skupina.length; } else pocty.chyb++;
  }
  return pocty;
}

// ── Generování čísla z číselné řady ──────────────────────────

// Výchozí číselná řada podle eshopu, ze kterého objednávka přišla
async function pickDefaultSeries(sql, shopId, entityType) {
  const [series] = await sql`
    SELECT id FROM invoice_number_series
    WHERE shop_id = ${shopId} AND entity_type = ${entityType} AND active = TRUE
    ORDER BY id LIMIT 1
  `;
  return series?.id || null;
}

export async function insertOrderInvoiceItems(sql, orderItems, invoiceId, vatRate, totalAmount) {
  let itemsTotal = 0;
  let itemsBase  = 0;
  let itemsVat   = 0;

  for (const item of orderItems) {
    const itemBase   = +(Number(item.price) / (1 + vatRate / 100) * item.quantity).toFixed(2);
    const itemVat    = +(Number(item.price) * item.quantity - itemBase).toFixed(2);
    const itemTotal  = +(Number(item.price) * item.quantity).toFixed(2);
    itemsTotal = round2(itemsTotal + itemTotal);
    itemsBase  = round2(itemsBase + itemBase);
    itemsVat   = round2(itemsVat + itemVat);
    await sql`
      INSERT INTO accounting_invoice_items
        (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
      VALUES (
        ${invoiceId}, ${item.name}, ${item.quantity}, 'ks',
        ${Number(item.price)}, ${vatRate},
        ${itemBase}, ${itemVat}, ${itemTotal}
      )
    `;
  }

  // Hlavička dokladu se počítá z `order.total_price`, tedy včetně dopravy,
  // dobírky a slevy pro přihlášené – jenže položky přicházejí ze
  // `shop_order_items`, kam pokladna nic z toho nedává. Doklad si pak
  // protiřečil na téže stránce: rekapitulace DPH se počítá z položek, blok
  // "Základ daně celkem" z hlavičky, a zákazník měl formální důvod poslat jen
  // součet položek.
  //
  // Dorovnávací řádek to drží v souladu z definice, ať se pokladna změní
  // jakkoli. Až bude dopravu a dobírku posílat jako regulérní položky, vyjde
  // rozdíl nula a řádek se prostě nevloží.
  if (totalAmount != null) {
    const diff = round2(Number(totalAmount) - itemsTotal);
    if (Math.abs(diff) >= 0.01) {
      // Základ a DPH dorovnávacího řádku se počítají jako **zbytek do
      // hlavičky**, ne samostatně z `diff`. Kdyby se počítaly zvlášť, sečetly
      // by se položky na haléř jinak než hlavička a doklad by si pořád
      // protiřečil – jen o setinu místo o osmdesát pět korun. Takhle vyjde
      // rekapitulace DPH přesně na blok "Základ daně celkem".
      const headerBase = +(Number(totalAmount) / (1 + vatRate / 100)).toFixed(2);
      const headerVat  = +(Number(totalAmount) - headerBase).toFixed(2);
      const diffBase = round2(headerBase - itemsBase);
      const diffVat  = round2(headerVat - itemsVat);
      await sql`
        INSERT INTO accounting_invoice_items
          (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
        VALUES (
          ${invoiceId}, ${diff > 0 ? 'Doprava a poplatky' : 'Sleva'}, 1, 'ks',
          ${diff}, ${vatRate},
          ${diffBase}, ${diffVat}, ${round2(diffBase + diffVat)}
        )
      `;
    }
  }
}

// ── Vystavit zálohovou fakturu z objednávky (platba převodem) ────
//
// Volá se automaticky při vzniku objednávky s platbou převodem
// (src/routes/toneracek.js), nebo jako ruční záchranná akce z UI.

export async function generateProformaForOrder(sql, order, { now = new Date() } = {}) {
  const orderItems = await sql`SELECT * FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`;
  // Pražský den jako u vydané faktury – objednávka po půlnoci by jinak
  // dostala zálohovku se včerejším datem a o den kratší splatností.
  const issueDate = prazskeDatum(now);

  const seriesId = await pickDefaultSeries(sql, order.shop_id, 'zalohova_faktura');
  let number = '';
  if (seriesId) number = await dalsiCisloRady(sql, seriesId, now);
  if (!number) number = `ZF-${issueDate.slice(0, 4)}-${order.order_number}`;

  const vatRate = 21;
  const totalWithVat = Number(order.total_price);
  const base   = +(totalWithVat / (1 + vatRate / 100)).toFixed(2);
  const vatAmt = +(totalWithVat - base).toFixed(2);

  const invoiceId = generateId();
  await sql`
    INSERT INTO accounting_invoices
      (id, type, series_id, number, status,
       shop_id, order_id, crm_contact_id, crm_company_id,
       client_name, client_ico, client_dic, client_address,
       amount, vat_amount, total_amount, currency,
       issue_date, due_date, source)
    VALUES (
      ${invoiceId}, 'proforma',
      ${seriesId},
      ${number}, 'Nezaplacena',
      ${order.shop_id}, ${order.id},
      ${order.crm_contact_id || null}, ${order.crm_company_id || null},
      ${`${order.first_name} ${order.last_name}`.trim() || order.company || ''},
      ${order.ic || ''}, ${order.dic || ''},
      ${[order.address, order.zip + ' ' + order.city].filter(Boolean).join(', ')},
      ${base}, ${vatAmt}, ${totalWithVat},
      ${order.currency || 'CZK'},
      ${issueDate},
      ${pridejDny(issueDate, 7)},
      'eshop'
    )
  `;

  await insertOrderInvoiceItems(sql, orderItems, invoiceId, vatRate, totalWithVat);

  const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${invoiceId}`;
  return invoice;
}

// ── Vystavit běžnou (vydanou) fakturu z objednávky ────────────────
//
// Volá se automaticky při vyřízení objednávky (src/vyrizeni-objednavky.js –
// ruční přepnutí na "Vyřízena" i převzetí zásilky Zásilkovnou) a z ruční
// záchranné akce níž. Stav, den úhrady
// a DUZP určuje uhradaFakturyObjednavky() v src/danovy-doklad.js: karta
// a převod jsou zaplacené ke dni přijetí úplaty (u převodu je podmínkou
// zaplacená zálohová faktura `fromProforma`, ze které se faktura vystaví
// s nulovým doplatkem), dobírka zůstává nezaplacená – platí se až při
// převzetí zásilky.

export async function generateInvoiceForOrder(sql, order, { fromProforma, now = new Date() } = {}) {
  const orderItems = await sql`SELECT * FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`;
  // Pražský den, ne UTC – po půlnoci by jinak faktura nesla včerejší datum
  // a DUZP dobírky by se rozešel s datem vystavení. Z téhož okamžiku bere rok
  // i číslo z řady.
  const issueDate = prazskeDatum(now);

  const seriesId = await pickDefaultSeries(sql, order.shop_id, 'faktura');
  let number = '';
  if (seriesId) number = await dalsiCisloRady(sql, seriesId, now);
  // Bez číselné řady. Nové objednávky mají invoice_number prázdné (číslo se
  // do něj zapisuje až níž); starší v něm nesou číslo, které e-shop zákazníkovi
  // už ukázal, a to se tu radši dodrží.
  if (!number) number = order.invoice_number || `FV-${issueDate.slice(0, 4)}-${order.order_number}`;

  const vatRate = 21;
  const totalWithVat = Number(order.total_price);
  const base   = +(totalWithVat / (1 + vatRate / 100)).toFixed(2);
  const vatAmt = +(totalWithVat - base).toFixed(2);

  const invoiceId = generateId();
  const { status, paidDate, taxableDate } = uhradaFakturyObjednavky(order, { fromProforma, now });

  await sql`
    INSERT INTO accounting_invoices
      (id, type, series_id, number, status, paid_date, taxable_date,
       shop_id, order_id, crm_contact_id, crm_company_id, proforma_invoice_id,
       client_name, client_ico, client_dic, client_address,
       amount, vat_amount, total_amount, currency,
       issue_date, due_date, source)
    VALUES (
      ${invoiceId}, 'issued',
      ${seriesId},
      ${number}, ${status}, ${paidDate}, ${taxableDate},
      ${order.shop_id}, ${order.id},
      ${order.crm_contact_id || null}, ${order.crm_company_id || null}, ${fromProforma?.id || null},
      ${`${order.first_name} ${order.last_name}`.trim() || order.company || ''},
      ${order.ic || ''}, ${order.dic || ''},
      ${[order.address, order.zip + ' ' + order.city].filter(Boolean).join(', ')},
      ${base}, ${vatAmt}, ${totalWithVat},
      ${order.currency || 'CZK'},
      ${issueDate},
      ${pridejDny(issueDate, 14)},
      'eshop'
    )
  `;

  await insertOrderInvoiceItems(sql, orderItems, invoiceId, vatRate, totalWithVat);

  // Objednávka nese číslo skutečného dokladu – e-shop ho ukazuje zákazníkovi
  // a obsluha podle něj hledá. Dřív tu od založení objednávky leželo vymyšlené
  // „FV-<rok>-<objednávka>“, ke kterému žádná faktura neexistovala.
  await sql`UPDATE shop_orders SET invoice_number = ${number}, modified_at = NOW() WHERE id = ${order.id}`;

  const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${invoiceId}`;
  return invoice;
}

/** Proč doklad smazat nejde. Ukazuje se na detailu, adresa nese jen kód. */
const PROC_NELZE_SMAZAT = {
  __proto__: null,
  banka:      'Doklad je spárovaný s platbou v bance. Nejdřív platbu odpárujte.',
  podklad:    'Doklad je navázaný na vydanou objednávku.',
  zalohova:   'Ze zálohové faktury už vznikla vydaná faktura.',
  dobropis:   'K faktuře je vystavený dobropis. Nejdřív smažte dobropis.',
  zapocet:    'Doklad je vyrovnaný interním dokladem. Nejdřív interní doklad zrušte.',
  ...FAKTURA_ODMENY,
};

/**
 * Kód překážky smazání, nebo null. POHODA ani objednávka e-shopu mezi překážkami
 * nejsou (rozhodnutí 5. 12. 2026): doklady vznikají v One SEIL, do POHODY jde jen XML
 * a smazání v POHODĚ si hlídá majitel; objednávka zůstane a fakturu k ní jde vystavit
 * znovu. Potvrzení na detailu na obojí upozorní. Spárovanou platbu nebo podklad by
 * cizí klíč potichu odvázal a zůstaly by vést k dokladu, který není. Faktura
 * u odměny pletařky je první: vyúčtování nejde smazat nikdy, ani po odpárování.
 */
async function prekazkaSmazani(sql, invoice) {
  const [vazby] = await sql`
    SELECT
      EXISTS (SELECT 1 FROM accounting_bank_transactions WHERE matched_invoice_id = ${invoice.id}) AS banka,
      EXISTS (SELECT 1 FROM hr_work_reports WHERE invoice_id = ${invoice.id}) AS podklad,
      EXISTS (SELECT 1 FROM accounting_invoices WHERE proforma_invoice_id = ${invoice.id}) AS zalohova,
      EXISTS (SELECT 1 FROM accounting_invoices WHERE opravuje_invoice_id = ${invoice.id}) AS dobropis,
      EXISTS (SELECT 1 FROM interni_doklady_radky WHERE invoice_id = ${invoice.id} AND platny) AS zapocet,
      ${vazbaFakturySql(sql, invoice.id)} AS odmena
  `;
  if (vazby.odmena) return KODY_DOKLADU_ODMENY[vazby.odmena];
  if (vazby.banka || invoice.bank_transaction_id) return 'banka';
  if (vazby.podklad) return 'podklad';
  if (vazby.zalohova) return 'zalohova';
  if (vazby.dobropis) return 'dobropis';
  if (vazby.zapocet) return 'zapocet';
  return null;
}

/**
 * Smaže vydaný doklad, když tomu nic nebrání (prekazkaSmazani). Vrací null, když
 * doklad není, { invoice, prekazka }, když smazat nejde, jinak { invoice }. Zámek
 * řádku drží kontrolu a mazání pohromadě: souběžné párování nebo export do POHODY
 * počká a nic už nenajde. Soubory se mažou až po zápisu do databáze.
 */
async function smazVydanyDoklad(sql, id, request) {
  const vysledek = await sql.begin(async tx => {
    const [invoice] = await tx`
      SELECT * FROM accounting_invoices WHERE id = ${id} AND type IN ('issued', 'proforma', 'dobropis') FOR UPDATE
    `;
    if (!invoice) return null;
    const prekazka = await prekazkaSmazani(tx, invoice);
    if (prekazka) return { invoice, prekazka };

    // Poslední číslo řady se vrátí, ať po faktuře založené omylem nezůstane díra.
    // Číslo, které už dostal klient e-mailem nebo POHODA, se nepoužije pro jiný
    // doklad: další XML by v POHODĚ narazilo na doklad se stejným číslem.
    const [odeslano] = await tx`SELECT 1 FROM invoice_emails WHERE invoice_id = ${invoice.id} AND status = 'odeslano' LIMIT 1`;
    const vPohode = invoice.pohoda_v_evidenci || invoice.pohoda_exported_at;
    const [rada] = invoice.series_id && !odeslano && !vPohode
      ? await tx`SELECT * FROM invoice_number_series WHERE id = ${invoice.series_id} FOR UPDATE`
      : [];
    if (rada && renderSeriesNumber(rada) === invoice.number) {
      await tx`UPDATE invoice_number_series SET current_number = current_number - 1 WHERE id = ${rada.id}`;
    }

    await tx`DELETE FROM accounting_invoices WHERE id = ${invoice.id}`;
    // Objednávka nesmí dál nést číslo smazané faktury: hledání podle něj by vedlo
    // nikam a faktura vystavená bez řady by ho převzala (generateInvoiceForOrder).
    if (invoice.order_id && invoice.type === 'issued') {
      await tx`
        UPDATE shop_orders SET invoice_number = '', modified_at = NOW()
        WHERE id = ${invoice.order_id} AND invoice_number = ${invoice.number}
      `;
    }
    return { invoice };
  });

  if (!vysledek || vysledek.prekazka) return vysledek;
  const { invoice } = vysledek;
  if (invoice.pdf_path) await unlink(path.join(PDFS_DIR, path.basename(invoice.pdf_path))).catch(() => {});
  if (invoice.attachment_path) await deleteAttachment(invoice.attachment_path);
  request.log.info({ id: invoice.id, number: invoice.number, type: invoice.type, orderId: invoice.order_id, userId: request.user?.id }, 'Smazán vydaný doklad');
  return vysledek;
}

/**
 * Smaže přijatou fakturu, když tomu nic nebrání; vrací totéž co smazVydanyDoklad.
 * Drží ji jen spárovaná platba, ne POHODA: tam fakturu smaže majitel ručně, jinak
 * ji import z exportu POHODY (scripts/import-faktury-xlsx.js) založí znovu. Soubor
 * z Google Disku zůstane zapsaný jako načtený: automatika ho znovu nenačte, ruční
 * výběr na stránce Disku ano.
 */
async function smazPrijatouFakturu(sql, id, request) {
  const vysledek = await sql.begin(async tx => {
    const [invoice] = await tx`
      SELECT * FROM accounting_invoices WHERE id = ${id} AND type = 'received' FOR UPDATE
    `;
    if (!invoice) return null;
    const prekazka = await prekazkaSmazani(tx, invoice);
    if (prekazka) return { invoice, prekazka };

    await tx`DELETE FROM accounting_invoices WHERE id = ${invoice.id}`;
    // Poslední interní číslo (PF26-0042) se vrátí, ať po faktuře založené omylem
    // nezůstane díra. Podmínka na posledni pozná, že mezitím nevzniklo další.
    const interni = /^PF(\d{2})-(\d+)$/.exec(invoice.internal_number || '');
    if (interni) {
      await tx`
        UPDATE interni_rady SET posledni = posledni - 1
        WHERE druh = 'PF' AND rok = ${Number(interni[1])} AND posledni = ${Number(interni[2])}
      `;
    }
    // Soubor přílohy smazat jen, když na něj nic jiného neukazuje.
    const [sdileny] = invoice.attachment_path
      ? await tx`SELECT 1 FROM attachment_files WHERE path = ${invoice.attachment_path} LIMIT 1`
      : [];
    return { invoice, smazatSoubor: Boolean(invoice.attachment_path && !sdileny) };
  });

  if (!vysledek || vysledek.prekazka) return vysledek;
  const { invoice, smazatSoubor } = vysledek;
  if (smazatSoubor) await deleteAttachment(invoice.attachment_path);
  request.log.info({ id: invoice.id, number: invoice.number, internal: invoice.internal_number, supplier: invoice.supplier, userId: request.user?.id }, 'Smazána přijatá faktura');
  return vysledek;
}

// Hromadné mazání ze seznamu: podpráva jednatele (src/access.js, migrace 063).
const PRAVO_MAZANI_VYDANYCH = 'ucetnictvi.vydane-faktury-mazani';
const PRAVO_MAZANI_PRIJATYCH = 'ucetnictvi.prijate-faktury-mazani';

/** Vybraná ID z formuláře seznamu: bez opakování a nejvýš jedna největší stránka. */
function vybranaId(body) {
  return [...new Set([].concat(body?.ids ?? []).map(String).filter(Boolean))].slice(0, VELIKOSTI.at(-1));
}

/** Kladné celé číslo z adresy, jinak 0. */
function pocetZAdresy(hodnota) {
  const n = Number(parametr(hodnota));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * Pro šablonu seznamu: počty po smazání (jedno z detailu i hromadné), jestli
 * smí uživatel mazat hromadně a kam se po hromadném smazání vrátit.
 */
function vysledekMazani(request) {
  const pravo = request.url.startsWith('/ucetnictvi/prijate-faktury') ? PRAVO_MAZANI_PRIJATYCH : PRAVO_MAZANI_VYDANYCH;
  return {
    smazano: pocetZAdresy(request.query.smazano),
    nesmazano: pocetZAdresy(request.query.nesmazano),
    uOdmeny: pocetZAdresy(request.query.uOdmeny),
    mazatHromadne: Boolean(request.user?.can(pravo)),
    navrat: request.url,
    // Hromadné upomínky (POST …/upominky-vybrane): počty pro hlášku.
    upominky: request.query.upominky === '1' ? Object.fromEntries(
      ['emailu', 'faktur', 'preskoceno', 'bezEmailu', 'chyb'].map(k => [k, pocetZAdresy(request.query[k])])) : null,
  };
}

/** Adresa seznamu s počty po hromadném smazání (uOdmeny = kolik z nesmazaných drží odměna pletařky); filtr a stránka zůstanou. */
function sVysledkem(navrat, { smazano, nesmazano, uOdmeny = 0 }) {
  const url = new URL(navrat, 'http://seznam.invalid');
  for (const [nazev, pocet] of Object.entries({ smazano, nesmazano, uOdmeny })) {
    url.searchParams.delete(nazev);
    if (pocet) url.searchParams.set(nazev, String(pocet));
  }
  return url.pathname + url.search;
}

/**
 * Předvyplněný formulář nové faktury podle staré. Převezme odběratele, položky
 * a předkontaci, dostane dnešní datum a stejně dlouhou splatnost. Číslo, úhrada,
 * vazba na objednávku ani stav v POHODĚ se nepřebírají, jde o nový doklad.
 *
 * Faktura z exportu POHODY položky nemá, má jen text a součty. Z nich vznikne
 * jediný řádek, jinak by její duplikace nešla uložit. Text je pak v položce
 * a do poznámky se znovu neopisuje.
 */
export function predlohaDuplikatu(zdroj, polozky, dnes = prazskeDatum(new Date())) {
  const vystaveno = jenDatum(zdroj.issue_date);
  const splatno = jenDatum(zdroj.due_date);
  const dnu = vystaveno && splatno ? Math.round((Date.parse(splatno) - Date.parse(vystaveno)) / 86400000) : -1;
  const zaklad = Number(zdroj.amount) || 0;
  return {
    id: zdroj.id,
    number: zdroj.number,
    series_id: zdroj.series_id,
    client_name: zdroj.client_name,
    client_ico: zdroj.client_ico,
    client_dic: zdroj.client_dic,
    client_address: zdroj.client_address,
    client_email: zdroj.client_email,
    currency: zdroj.currency,
    account_debit: zdroj.account_debit,
    account_credit: zdroj.account_credit,
    issue_date: dnes,
    due_date: pridejDny(dnes, dnu >= 0 ? dnu : 14),
    notes: polozky.length ? zdroj.notes : '',
    polozky: polozky.length ? polozky : [{
      name: String(zdroj.notes || '').replace(/\s+/g, ' ').trim().slice(0, 255) || 'Plnění dle faktury',
      quantity: 1,
      unit: 'ks',
      price_per_unit: zaklad,
      vat_rate: zaklad ? Math.round(Number(zdroj.vat_amount) / zaklad * 100) : 21,
    }],
  };
}

export default async function invoicesRoutes(fastify) {
  const sql = getDb();

  /**
   * E-shop přijaté faktury z formuláře (migrace 078): undefined = formulář ho
   * neposílá (beze změny), null = SEIL bez e-shopu, číslo = e-shop, false =
   * nepovolený (neexistuje, mimo rozsah, nebo omezený bez e-shopu).
   */
  async function eshopPrijateZFormulare(hodnota, user) {
    if (hodnota === undefined) return undefined;
    const v = parametr(hodnota);
    if (!v) return jeOmezeny(user) ? false : null;
    if (!/^\d{1,9}$/.test(v)) return false;
    const [shop] = await sql`SELECT id FROM shops WHERE id = ${Number(v)}`;
    return shop && vidiEshop(user, shop.id) ? shop.id : false;
  }

  // ══════════════════════════════════════════════════════════
  // VYDANÉ FAKTURY
  // ══════════════════════════════════════════════════════════

  // Seznam vydaných, nebo zálohových faktur (typ je klíč z DRUHY_VYDANYCH).
  // Každý jede po své adrese: stránkování, filtr, hledání i Zrušit filtr.
  async function seznamVydanych(request, reply, typ) {
    const cesta = adresaDruhu(typ);
    const filtr        = filtrDokladu(request.query);
    const statusFilter = parametr(request.query.status);
    const zalohove = typ === 'zalohove';
    // Formulář Nová faktura a duplikace jen na Vydaných: zálohovka vzniká
    // z objednávky, dobropis z detailu faktury (src/dobropisy.js).
    const vydane = typ === 'vydane';

    // Filtr platí pro obě záložky: odznak řekne, kolik shod je na té druhé,
    // a přechod na ni ho drží (hledání v liště vede i na zálohové faktury).
    // Omezený na e-shopy jen doklady svých e-shopů (src/rozsah-eshopu.js).
    const vidi = vRozsahu(sql, request.user, sql`shop_id`);
    const conditions = [sql`type IN ('issued', 'proforma', 'dobropis')`, vidi, ...podminkyFiltru(sql, filtr, {
      datum: 'issue_date', dodavatel: 'client_name', hledat: ['number', 'client_name', 'client_ico', 'notes'],
    })];
    if (statusFilter) conditions.push(sql`status = ${statusFilter}`);
    const where = sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`;

    const [pocty] = await sql`
      SELECT COUNT(*) FILTER (WHERE type = 'issued')::int AS vydane,
             COUNT(*) FILTER (WHERE type = 'proforma')::int AS zalohove,
             COUNT(*) FILTER (WHERE type = 'dobropis')::int AS dobropisy
      FROM accounting_invoices ${where}
    `;
    const strany = strankovani({
      cesta, query: request.query, celkem: pocty[typ], zachovat: [...filtr.zachovat, 'status'],
    });
    const invoices = await sql`
      SELECT *, (SELECT o.number FROM accounting_invoices o WHERE o.id = accounting_invoices.opravuje_invoice_id) AS opravuje_number
      FROM accounting_invoices ${where} AND type = ${TYP_DRUHU[typ]}
      ORDER BY issue_date DESC, created_at DESC, id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    // Modal Nová faktura zakládá jen vydanou fakturu, na záložce Zálohové není.
    // Řady SEIL první: podle pořadí se volí výchozí řada i shoda čísla duplikátu.
    // Omezený na e-shopy jen řady svých e-shopů: faktura bez e-shopu by mu zmizela.
    const series = !vydane ? [] : (await sql`
      SELECT * FROM invoice_number_series
      WHERE active = TRUE AND entity_type = 'faktura' AND ${vidi}
      ORDER BY shop_id NULLS FIRST, name, id
    `).map(s => ({ ...s, ...nahledRady(s) }));

    // Odkaz Duplikovat z detailu faktury: formulář se předvyplní, nic se nezaloží
    // a žádné číslo se nespotřebuje, dokud člověk neuloží.
    let predloha = null;
    if (vydane && parametr(request.query.duplikovat)) {
      const [zdroj] = await sql`
        SELECT * FROM accounting_invoices WHERE id = ${parametr(request.query.duplikovat)} AND type = 'issued' AND ${vidi}
      `;
      if (zdroj) {
        const polozky = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${zdroj.id} ORDER BY id`;
        predloha = predlohaDuplikatu(zdroj, polozky);
      }
    }
    const radaDuplikatu = predloha && (series.find(s => s.id === predloha.series_id) || radaPodleCisla(predloha.number, series));
    const vychoziRada = (radaDuplikatu || series.find(s => !s.shop_id) || (jeOmezeny(request.user) ? series[0] : null))?.id ?? null;

    // Záložka vede na adresu svého seznamu s týmž filtrem a stavem, od první stránky.
    const adresaZalozky = (klic) => {
      const p = new URLSearchParams();
      for (const k of filtr.zachovat) if (parametr(request.query[k])) p.set(k, parametr(request.query[k]));
      if (statusFilter) p.set('status', statusFilter);
      const s = p.toString();
      return `${adresaDruhu(klic)}${s ? `?${s}` : ''}`;
    };

    return reply.view('pages/invoices/issued.ejs', {
      pageTitle: zalohove ? 'Zálohové faktury' : typ === 'dobropisy' ? 'Dobropisy' : 'Vydané faktury', currentPath: cesta,
      user: request.user, invoices, total: pocty[typ], strany, typ, adresaZalozky,
      zalozky: DRUHY_VYDANYCH.map(([klic, popisek]) => ({ klic, popisek, pocet: pocty[klic].toLocaleString('cs-CZ') })),
      filtr, statusFilter, STATUSES_ISSUED, series, vychoziRada, predloha, dnes: prazskeDatum(new Date()),
      ...vysledekMazani(request),
      klienti: (await sql`
        SELECT client_name FROM accounting_invoices WHERE type IN ('issued', 'proforma') AND client_name <> '' AND ${vidi}
        GROUP BY client_name ORDER BY MAX(issue_date) DESC LIMIT 500
      `).map(r => r.client_name),
      bezRadyLze: !jeOmezeny(request.user),
      formError: !vydane ? '' : FORM_ERRORS[request.query.formError] || '',
    }, { layout: 'layouts/base.ejs' });
  }

  // Obě adresy doslovně: test/access.test.js hledá v routách cestu každé
  // stránky katalogu i odkazu menu.
  fastify.get('/ucetnictvi/vydane-faktury', async (request, reply) => {
    // Zálohové faktury bývaly záložkou ?typ=zalohove. Adresy uložené v prohlížeči
    // a staré odkazy vedou na jejich vlastní adresu i se stránkou, filtrem a hledáním.
    // 302, ne 301: trvalé přesměrování si prohlížeč uloží a po návratu na starší
    // verzi by vedlo na adresu, kterou ta nezná. Opakovaný nebo neznámý typ
    // zůstává jako dřív na Vydaných (zalozka()).
    if (zalozka(DRUHY_VYDANYCH, request.query.typ) === 'zalohove') {
      const stara = new URL(request.url, 'http://seznam.invalid');
      stara.searchParams.delete('typ');
      return reply.redirect(`/ucetnictvi/zalohove-faktury${stara.search}`, 302);
    }
    return seznamVydanych(request, reply, 'vydane');
  });

  fastify.get('/ucetnictvi/zalohove-faktury', (request, reply) => seznamVydanych(request, reply, 'zalohove'));
  fastify.get('/ucetnictvi/dobropisy', (request, reply) => seznamVydanych(request, reply, 'dobropisy'));

  fastify.get('/ucetnictvi/vydane-faktury/:id', async (request, reply) => {
    const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${request.params.id} AND type IN ('issued', 'proforma', 'dobropis')`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');
    if (invoice.type === 'dobropis') return detailDobropisu(request, reply, invoice);
    const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${invoice.id} ORDER BY id`;
    const vatSummary = calcVatSummary(items);
    const [order] = invoice.order_id
      ? await sql`SELECT id, order_number, status, payment_method, shipping_method, tracking_number, doruceno_at FROM shop_orders WHERE id = ${invoice.order_id}`
      : [null];
    const emailSent  = request.query.emailSent  === '1';
    const emailError = request.query.emailError === '1';
    const emailLog   = await sql`
      SELECT * FROM invoice_emails WHERE invoice_id = ${invoice.id} ORDER BY sent_at DESC, id DESC LIMIT 10
    `;
    const [{ n: emailCelkem }] = await sql`SELECT COUNT(*)::int AS n FROM invoice_emails WHERE invoice_id = ${invoice.id}`;
    const reminders  = await sql`
      SELECT * FROM invoice_reminders WHERE invoice_id = ${invoice.id} ORDER BY level
    `;
    // Spárovaný pohyb z banky (karta jako u přijaté faktury), likvidace bankou
    // jen s právem na Banku: okno i párování jsou na jejích adresách.
    const [bankTx] = invoice.bank_transaction_id
      ? await sql`SELECT * FROM accounting_bank_transactions WHERE id = ${invoice.bank_transaction_id}`
      : [null];
    // Faktura v interním dokladu (výplata Zásilkovny, Stripe): karta dokladu
    // místo karty pohybu, zrušit jde jen celý doklad (src/interni-doklady.js).
    const interniDoklad = invoice.bank_transaction_id ? await dokladFaktury(sql, invoice.id) : null;
    // Nezaplacená zálohovka objednávky z nabídky: stav Zaplacena hned vystaví
    // a odešle konečnou fakturu (src/nabidky-po-zaplaceni.js), formulář to řekne.
    const [poZaplaceni] = invoice.type === 'proforma' && invoice.order_id && invoice.status !== 'Zaplacena'
      ? await sql`SELECT 1 FROM nabidky WHERE shop_order_id = ${invoice.order_id} AND zaplaceno_at IS NULL LIMIT 1`
      : [];
    // Zaplacená zálohovka objednávky bez pohybu: přiřazený pohyb automat po
    // zaplacení i potvrzení přijaté platby berou jako platbu zapsanou teď,
    // okno Zlikvidovat bankou pak nesmí slibovat, že se přiřadí jen pohyb
    // (src/balik-po-zaplaceni.js, src/potvrzeni-platby.js).
    const pripojeniKZalohovce = invoice.type === 'proforma' && invoice.order_id && invoice.status === 'Zaplacena' && !bankTx
      && request.user.can('ucetnictvi.banka');
    const balikPoPripojeni = pripojeniKZalohovce ? (await balikPoPripojeniPohybu(sql, [invoice.id])).has(invoice.id) : false;
    const potvrzeniPoPripojeni = pripojeniKZalohovce ? (await potvrzeniPoPripojeniPohybu(sql, [invoice.id])).has(invoice.id) : false;
    // Doklad objednávky z poptávky nebo nabídky: karta Navázané doklady místo
    // odkazu „Z objednávky“ (src/navazane-doklady.js). Běžná objednávka z webu
    // si odkaz nechá.
    const retez = await retezKObjednavce(sql, request.user, { orderId: invoice.order_id, invoiceId: invoice.id }, request.log);
    // Vydané objednávky práce k faktuře (hr_work_reports.invoice_id): jen správce,
    // částky jsou výdělky lidí (src/routes/vydane-objednavky.js).
    const objednavkyPrace = request.user?.is_admin ? await sql`
      SELECT w.id, w.report_date, w.title, w.status, w.total_amount, w.currency,
             (SELECT string_agg(p.project_code, ', ' ORDER BY p.project_code) FROM hr_work_report_projects p WHERE p.report_id = w.id) AS kody,
             trim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS clovek
        FROM hr_work_reports w LEFT JOIN users u ON u.id = w.user_id
       WHERE w.invoice_id = ${invoice.id}
       ORDER BY w.report_date, w.id` : [];
    // Dobropisy k faktuře (src/dobropisy.js): karta a tlačítko Vystavit
    // dobropis, dokud z faktury něco zbývá. Storno odeslané nebo exportované
    // faktury okno změny stavu jen varuje a nabídne dobropis.
    const oprava = await dobropisovatelnaFaktura(sql, invoice);
    const dobropisy = oprava ? oprava.dobropisy : invoice.type === 'issued' ? await dobropisyFaktury(sql, invoice.id) : [];
    const [odeslana] = invoice.type === 'issued'
      ? await sql`SELECT 1 FROM invoice_emails WHERE invoice_id = ${invoice.id} AND status = 'odeslano' LIMIT 1` : [];
    return reply.view('pages/invoices/issued-detail.ejs', {
      pageTitle: `${invoice.type === 'proforma' ? 'Zálohová faktura' : 'Faktura'} ${invoice.number}`, currentPath: seznamVydanehoDokladu(invoice),
      user: request.user, invoice, items, vatSummary, STATUSES_ISSUED, order,
      emailSent, emailError, emailLog, emailCelkem, reminders, bankTx, interniDoklad,
      likvidaceBankou: request.user.can('ucetnictvi.banka'), balikPoPripojeni, potvrzeniPoPripojeni,
      suggestedEmail: await resolveClientEmail(sql, invoice),
      formError: FORM_ERRORS[request.query.formError] || '',
      nelzeSmazat: PROC_NELZE_SMAZAT[await prekazkaSmazani(sql, invoice)] || null,
      chybaSmazani: PROC_NELZE_SMAZAT[request.query.smazatError] || null,
      // Předvyplněný den úhrady ve změně stavu: už zapsaný, jinak pražský dnešek
      vychoziDenUhrady: denUhradyZFormulare(invoice.paid_date),
      fakturaPoZaplaceni: Boolean(poZaplaceni), retez, objednavkyPrace, PODKLAD_STAVY,
      dobropisy, zbyvaKOprave: oprava?.zbyva ?? 0, popisDuvodu, STAVY_DOBROPISU,
      stornoJenVarovat: invoice.type === 'issued' && Boolean(odeslana || invoice.pohoda_v_evidenci || invoice.pohoda_exported_at),
      // Data dokladu stejně jako v PDF – nezávisle na časovém pásmu procesu
      ceskeDatum,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Dobropisy (opravné daňové doklady, src/dobropisy.js) ──
  //
  // Detail dobropisu bydlí na adrese vydaných faktur jako zálohovka: odkazy,
  // veřejné adresy i rozsah e-shopů (src/rozsah-eshopu.js) platí beze změny.

  async function detailDobropisu(request, reply, dobropis) {
    const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${dobropis.id} ORDER BY id`;
    const { faktura, order, vraceni, zapocet } = await podkladyDobropisu(sql, dobropis);
    const emailLog = await sql`
      SELECT * FROM invoice_emails WHERE invoice_id = ${dobropis.id} ORDER BY sent_at DESC, id DESC LIMIT 10`;
    const [{ n: emailCelkem }] = await sql`SELECT COUNT(*)::int AS n FROM invoice_emails WHERE invoice_id = ${dobropis.id}`;
    const [bankTx] = dobropis.bank_transaction_id
      ? await sql`SELECT * FROM accounting_bank_transactions WHERE id = ${dobropis.bank_transaction_id}`
      : [null];
    // Kartu vrací obsluha ručně ve Stripe (rozhodnutí majitele 17. 12. 2026):
    // hledání podle čísla objednávky, které nese platba v metadatech.
    const stripeOdkaz = vraceni.kod === 'karta' && order?.order_number
      ? `https://dashboard.stripe.com/search?query=${encodeURIComponent(order.order_number)}`
      : null;
    const [shop] = dobropis.shop_id ? await sql`SELECT name FROM shops WHERE id = ${dobropis.shop_id}` : [];
    return reply.view('pages/invoices/dobropis-detail.ejs', {
      pageTitle: `Dobropis ${dobropis.number}`, currentPath: seznamVydanehoDokladu(dobropis),
      user: request.user, dobropis, items, vatSummary: calcVatSummary(items), faktura, order, vraceni, zapocet, stripeOdkaz,
      eshop: shop?.name ?? null, duvod: popisDuvodu(dobropis.duvod_opravy), STAVY_DOBROPISU,
      emailLog, emailCelkem, bankTx, likvidaceBankou: request.user.can('ucetnictvi.banka'),
      emailSent: request.query.emailSent === '1', emailError: request.query.emailError === '1',
      vystaven: request.query.vystaven === '1',
      suggestedEmail: await emailDobropisu(sql, dobropis),
      nelzeSmazat: PROC_NELZE_SMAZAT[await prekazkaSmazani(sql, dobropis)] || null,
      chybaSmazani: PROC_NELZE_SMAZAT[request.query.smazatError] || null,
      vychoziDenUhrady: denUhradyZFormulare(dobropis.paid_date),
      ceskeDatum,
    }, { layout: 'layouts/base.ejs' });
  }

  // Formulář dobropisu k vydané faktuře: celá faktura, nebo vybrané položky
  // a kusy. Chyba se vrací kódem (?chyba=), text z CHYBY_DOBROPISU.
  fastify.get('/ucetnictvi/vydane-faktury/:id/dobropis', async (request, reply) => {
    const [faktura] = await sql`SELECT * FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'issued'`;
    if (!faktura) return reply.code(404).send('Faktura nenalezena');
    const oprava = await dobropisovatelnaFaktura(sql, faktura);
    const polozky = await polozkyKOprave(sql, faktura.id);
    const [order] = faktura.order_id
      ? await sql`SELECT id, order_number, payment_method, status FROM shop_orders WHERE id = ${faktura.order_id}` : [];
    const duvod = DUVODY_OPRAVY[parametr(request.query.duvod)] ? parametr(request.query.duvod)
      : order?.status === 'Stornována' ? 'storno' : '';
    return reply.view('pages/invoices/dobropis-novy.ejs', {
      pageTitle: `Dobropis k faktuře ${faktura.number}`, currentPath: seznamVydanehoDokladu(faktura),
      user: request.user, faktura, polozky, order: order || null,
      dobropisy: oprava?.dobropisy ?? await dobropisyFaktury(sql, faktura.id), zbyva: oprava?.zbyva ?? 0,
      vraceni: zpusobVraceni(order?.payment_method), DUVODY_OPRAVY, duvod, popisDuvodu,
      chyba: CHYBY_DOBROPISU[parametr(request.query.chyba)] || '',
      suggestedEmail: await emailDobropisu(sql, faktura),
      dnes: prazskeDatum(new Date()), ceskeDatum,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/vydane-faktury/:id/dobropis', async (request, reply) => {
    const b = request.body || {};
    const [faktura] = await sql`SELECT id FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'issued'`;
    if (!faktura) return reply.code(404).send('Faktura nenalezena');
    const zpet = (kod) => {
      const q = new URLSearchParams({ chyba: kod });
      if (DUVODY_OPRAVY[parametr(b.duvod)]) q.set('duvod', parametr(b.duvod));
      return reply.redirect(`/ucetnictvi/vydane-faktury/${faktura.id}/dobropis?${q}`);
    };
    const vyber = parametr(b.rozsah) === 'polozky' ? vyberZFormulare(b) : null;
    if (vyber && !vyber.length) return zpet('polozky');
    const odeslat = ['on', '1', 'true'].includes(String(b.odeslat ?? ''));
    try {
      const { dobropis, odeslani } = await vystavAOdesliDobropis(sql, {
        invoiceId: faktura.id, vyber, duvod: parametr(b.duvod), poznamka: b.poznamka, datumOpravy: parametr(b.datum_opravy) || null,
        email: odeslat ? String(b.email ?? '').trim() : '', uzivatelId: request.user?.id ?? null, log: request.log,
      });
      request.log.info({ id: dobropis.id, number: dobropis.number, fakturaId: faktura.id, userId: request.user?.id }, 'Vystaven dobropis');
      const q = new URLSearchParams({ vystaven: '1' });
      if (odeslani) q.set(odeslani.ok ? 'emailSent' : 'emailError', '1');
      return reply.redirect(`/ucetnictvi/vydane-faktury/${dobropis.id}?${q}`);
    } catch (err) {
      if (err instanceof ChybaDobropisu) return zpet(err.kod);
      throw err;
    }
  });

  // Vytvořit vydanou fakturu manuálně
  fastify.post('/ucetnictvi/vydane-faktury/vytvorit', async (request, reply) => {
    const b = request.body || {};
    // Po chybě v duplikaci se vrátí předvyplněný formulář, ne prázdný.
    const duplikat = b.duplikat_z ? `duplikovat=${encodeURIComponent(b.duplikat_z)}&` : '';
    const fail = code => reply.redirect(`/ucetnictvi/vydane-faktury?${duplikat}formError=${code}`);

    const clientName = (b.client_name || '').trim();
    if (!clientName) return fail('klient');

    const items = parseItemRows(b);
    if (!items.length) return fail('polozky');

    const { amount, vatAmount, total } = sumItems(items);
    if (total <= 0) return fail('castka');

    // Faktura patří k e-shopu své řady: podle něj se tiskne hlavička dokladu.
    let rada = null;
    if (b.series_id) {
      [rada] = await sql`
        SELECT id, shop_id FROM invoice_number_series
        WHERE id = ${parseInt(b.series_id, 10) || 0} AND entity_type = 'faktura' AND active = TRUE
      `;
      if (!rada) return fail('rada');
    }
    // Omezený na e-shopy jen řadou svého e-shopu: faktura bez e-shopu by mu zmizela.
    if (jeOmezeny(request.user) && !vidiEshop(request.user, rada?.shop_id ?? null)) return fail('rada');

    // Ruční číslo se bere jen bez řady a nesmí kolidovat
    const manualNumber = rada ? '' : (b.number || '').trim();
    if (manualNumber) {
      const [clash] = await sql`
        SELECT id FROM accounting_invoices WHERE type = 'issued' AND number = ${manualNumber} LIMIT 1
      `;
      if (clash) return fail('duplicita');
    }

    const id = generateId();
    const clientIco = (b.client_ico || '').trim();
    const companyId = await findCrmCompanyId(sql, clientIco, clientName, (b.client_dic || '').trim());
    const projectId = await jedinyProjektFirmy(sql, companyId);

    try {
      await sql.begin(async tx => {
        const number = rada
          ? await dalsiCisloRady(tx, rada.id)
          : manualNumber || `FV-${new Date().getFullYear()}-${Date.now()}`;
        await tx`
          INSERT INTO accounting_invoices
            (id, type, series_id, shop_id, number, status, client_name, client_ico, client_dic, client_address,
             client_email, crm_company_id, crm_contact_id, project_id,
             amount, vat_amount, total_amount, currency, issue_date, due_date, notes,
             account_debit, account_credit)
          VALUES (
            ${id}, 'issued',
            ${rada?.id ?? null}, ${rada?.shop_id ?? null},
            ${number}, ${b.status || 'Nezaplacena'},
            ${clientName}, ${clientIco},
            ${(b.client_dic||'').trim()}, ${(b.client_address||'').trim()},
            ${(b.client_email||'').trim().toLowerCase()},
            ${companyId},
            ${await findCrmContactId(sql, (b.client_email||'').trim())},
            ${projectId},
            ${amount}, ${vatAmount}, ${total},
            ${b.currency || 'CZK'},
            ${b.issue_date || new Date().toISOString().split('T')[0]},
            ${b.due_date || null},
            ${(b.notes||'').trim()},
            ${(b.account_debit||'').trim()}, ${(b.account_credit||'').trim()}
          )
        `;
        for (const it of items) {
          await tx`
            INSERT INTO accounting_invoice_items
              (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
            VALUES (
              ${id}, ${it.name}, ${it.quantity}, ${it.unit},
              ${it.pricePerUnit}, ${it.vatRate}, ${it.amount}, ${it.vatAmount}, ${it.total}
            )
          `;
        }
      });
    } catch (err) {
      if (err.code === '23505') return fail(rada ? 'rada-obsazena' : 'duplicita');   // unique_violation
      throw err;
    }

    return reply.redirect(`/ucetnictvi/vydane-faktury/${id}`);
  });

  // Vystavit zálohovou fakturu z objednávky – ruční záchranná akce
  // (normálně se vystavuje automaticky při vzniku objednávky, viz toneracek.js).
  // Tlačítko je v kartě Faktura na záložce Doklady detailu, zpět na ni.
  fastify.post('/ucetnictvi/objednavky/:id/generovat-zalohovou-fakturu', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');

    const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${request.params.id}`;
    if (!order) return reply.code(404).send('Objednávka nenalezena');

    // Pod zámkem objednávky jako zálohovka ze schválené nabídky
    // (vystavZalohovou), ať dvě tlačítka nevystaví dvě zálohovky.
    const { podZamkemObjednavky } = await import('../vyrizeni-objednavky.js');
    await podZamkemObjednavky(sql, order.id, async () => {
      const [existing] = await sql`SELECT id FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1`;
      if (!existing) await generateProformaForOrder(sql, order);
    });
    return reply.redirect(adresaObjednavky(order.id, 'doklady'));
  });

  // Stornovaná objednávka se zaplacenou platbou a bez faktury: daňový doklad
  // k přijaté platbě a dobropis dodatečně (src/doklad-k-platbe.js). Nové storno
  // je nabídne samo v okně změny stavu.
  fastify.post('/ucetnictvi/objednavky/:id/doklad-k-platbe', async (request, reply) => {
    const { ChybaDokladuKPlatbe, vystavDokladySeStornem } = await import('../doklad-k-platbe.js');
    const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${request.params.id}`;
    if (!order) return reply.code(404).send('Objednávka nenalezena');
    if (order.status !== 'Stornována') return reply.redirect(adresaObjednavky(order.id, 'doklady', 'dobropis=neni'));
    const poslat = ['on', '1'].includes(String(request.body?.send_email ?? ''));
    try {
      const { doklad, dobropis, odeslani } = await vystavDokladySeStornem(sql, {
        order, email: poslat ? null : '', uzivatelId: request.user.id, log: request.log,
      });
      request.log.info({ orderId: order.id, doklad: doklad.number, dobropis: dobropis.number }, 'Doklad k přijaté platbě a dobropis ke stornované objednávce');
      const q = new URLSearchParams({ vystaven: '1' });
      if (odeslani) q.set(odeslani.ok ? 'emailSent' : 'emailError', '1');
      return reply.redirect(`/ucetnictvi/vydane-faktury/${dobropis.id}?${q}`);
    } catch (err) {
      if (!(err instanceof ChybaDokladuKPlatbe) && !(err instanceof ChybaDobropisu)) throw err;
      return reply.redirect(adresaObjednavky(order.id, 'doklady', `dobropis=${encodeURIComponent(err.kod)}`));
    }
  });

  // Vystavit běžnou fakturu z objednávky – ruční záchranná akce
  // (normálně se vystavuje automaticky při vyřízení objednávky, viz src/vyrizeni-objednavky.js,
  // u objednávky z nabídky hned po zaplacení zálohovky). Pod zámkem objednávky
  // a s kontrolou až pod ním, ať se nesrazí s automatem ani s vyřízením.
  // Tlačítko je v kartě Faktura na záložce Doklady detailu, chyba se vrací tam.
  fastify.post('/ucetnictvi/objednavky/:id/generovat-fakturu', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const { podZamkemObjednavky } = await import('../vyrizeni-objednavky.js');

    const v = await podZamkemObjednavky(sql, request.params.id, async (tx) => {
      const [order] = await tx`SELECT * FROM shop_orders WHERE id = ${request.params.id}`;
      if (!order) return { nenalezena: true };

      const [existing] = await tx`SELECT id FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued' AND NOT doklad_k_platbe LIMIT 1`;
      if (existing) return { invoiceId: existing.id };

      const isTransfer = order.payment_method === 'Bankovní převod';
      const [proforma] = await tx`SELECT * FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1`;
      if (isTransfer && (!proforma || proforma.status !== 'Zaplacena')) return { orderId: order.id, nezaplacena: true };

      const invoice = await generateInvoiceForOrder(tx, order, { fromProforma: isTransfer ? proforma : null });
      return { invoiceId: invoice.id };
    });
    if (v.nenalezena) return reply.code(404).send('Objednávka nenalezena');
    if (v.nezaplacena) return reply.redirect(adresaObjednavky(v.orderId, 'doklady', 'error=proforma-nezaplacena'));
    return reply.redirect(`/ucetnictvi/vydane-faktury/${v.invoiceId}`);
  });

  // Úprava vydané faktury (hlavička i položky)
  fastify.post('/ucetnictvi/vydane-faktury/:id/upravit', async (request, reply) => {
    const [invoice] = await sql`
      SELECT id, type FROM accounting_invoices WHERE id = ${request.params.id} AND type IN ('issued', 'proforma')
    `;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');

    const b = request.body || {};
    const back = code => reply.redirect(`/ucetnictvi/vydane-faktury/${invoice.id}?formError=${code}`);

    const clientName = (b.client_name || '').trim();
    if (!clientName) return back('klient');

    // Položky se posílají celé; když nepřijdou, hlavička se upraví a rozpis zůstane
    const items = parseItemRows(b);
    const totals = items.length
      ? sumItems(items)
      : { amount: parseFloat(b.amount) || 0, vatAmount: parseFloat(b.vat_amount) || 0,
          total: round2((parseFloat(b.amount) || 0) + (parseFloat(b.vat_amount) || 0)) };

    // DUZP jen u vydané faktury (zálohová daňovým dokladem není) a jen když
    // ho formulář poslal. Opravuje se tu den přijetí úplaty, který Seil
    // u objednávek z doby před migrací 039 nezná, nebo potvrzení platby, které
    // dorazilo až po půlnoci. Prázdné pole = shodné s datem vystavení.
    const menitDuzp = invoice.type === 'issued' && b.taxable_date !== undefined;

    await sql.begin(async tx => {
      await tx`
        UPDATE accounting_invoices SET
          client_name = ${clientName},
          client_ico = ${(b.client_ico||'').trim()},
          client_dic = ${(b.client_dic||'').trim()},
          client_address = ${(b.client_address||'').trim()},
          client_email = ${(b.client_email||'').trim().toLowerCase()},
          issue_date = ${b.issue_date || null},
          due_date = ${b.due_date || null},
          ${menitDuzp ? tx`taxable_date = ${jenDatum(b.taxable_date)},` : tx``}
          notes = ${(b.notes||'').trim()},
          account_debit = ${(b.account_debit||'').trim()},
          account_credit = ${(b.account_credit||'').trim()},
          ${b.pohoda_predkontace !== undefined ? tx`pohoda_predkontace = ${zkratkaPohody(b.pohoda_predkontace)},` : tx``}
          ${b.pohoda_cleneni_dph !== undefined ? tx`pohoda_cleneni_dph = ${zkratkaPohody(b.pohoda_cleneni_dph)},` : tx``}
          amount = ${totals.amount}, vat_amount = ${totals.vatAmount}, total_amount = ${totals.total},
          modified_at = NOW()
        WHERE id = ${invoice.id}
      `;

      if (items.length) {
        await tx`DELETE FROM accounting_invoice_items WHERE invoice_id = ${invoice.id}`;
        for (const it of items) {
          await tx`
            INSERT INTO accounting_invoice_items
              (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
            VALUES (
              ${invoice.id}, ${it.name}, ${it.quantity}, ${it.unit},
              ${it.pricePerUnit}, ${it.vatRate}, ${it.amount}, ${it.vatAmount}, ${it.total}
            )
          `;
        }
      }
    });

    return reply.redirect(`/ucetnictvi/vydane-faktury/${invoice.id}`);
  });

  // Smazání vydaného dokladu z detailu (smazVydanyDoklad).
  fastify.post('/ucetnictvi/vydane-faktury/:id/smazat', async (request, reply) => {
    const vysledek = await smazVydanyDoklad(sql, request.params.id, request);
    if (!vysledek) return reply.code(404).send('Faktura nenalezena');
    const { invoice, prekazka } = vysledek;
    if (prekazka) return reply.redirect(`/ucetnictvi/vydane-faktury/${invoice.id}?smazatError=${prekazka}`);
    return reply.redirect(`${seznamVydanehoDokladu(invoice)}?smazano=1`);
  });

  // Hromadné smazání vybraných dokladů ze seznamu, jen s právem jednatele.
  // Od nejvyššího čísla: čítač řady se vrací jen o poslední číslo, takže
  // smazání posledních několika faktur vrátí všechna jejich čísla.
  fastify.post('/ucetnictvi/vydane-faktury/smazat-vybrane', async (request, reply) => {
    if (!request.user?.can(PRAVO_MAZANI_VYDANYCH)) return reply.code(403).send('Hromadně mazat faktury smí jen jednatel.');
    const ids = vybranaId(request.body);
    const doklady = ids.length
      ? await sql`SELECT id, number FROM accounting_invoices WHERE id = ANY(${ids}) AND type IN ('issued', 'proforma')
                     AND ${vRozsahu(sql, request.user, sql`shop_id`)}`
      : [];
    doklady.sort((a, b) => String(b.number).localeCompare(String(a.number), 'cs', { numeric: true }));
    const pocty = { smazano: 0, nesmazano: 0 };
    for (const d of doklady) {
      const v = await smazVydanyDoklad(sql, d.id, request);
      if (v) pocty[v.prekazka ? 'nesmazano' : 'smazano']++;
    }
    return reply.redirect(sVysledkem(bezpecnyNavrat(request.body?.navrat, '/ucetnictvi/vydane-faktury'), pocty));
  });

  // Změna stavu faktury
  fastify.post('/ucetnictvi/vydane-faktury/:id/stav', async (request, reply) => {
    const { status, paid_date } = request.body || {};
    if (!STATUSES_ISSUED.includes(status)) return reply.code(400).send('Neplatný stav');
    // Dobropis má jen K vrácení, Vráceno a Storno (STAVY_DOBROPISU).
    const [druh] = await sql`SELECT type FROM accounting_invoices WHERE id = ${request.params.id}`;
    if (druh?.type === 'dobropis' && !STAVY_DOBROPISU.some(([k]) => k === status)) return reply.code(400).send('Neplatný stav');
    // Jiný stav než Vráceno ruší zápočet s nezaplacenou fakturou: ta je zase nezaplacená.
    if (druh?.type === 'dobropis' && status !== 'Zaplacena') {
      const zapocet = await zapocetDobropisu(sql, request.params.id);
      if (zapocet) await zrusInterniDoklad(sql, { id: zapocet.id, uzivatelId: request.user.id });
    }
    const updates = [sql`status = ${status}`, sql`modified_at = NOW()`];
    // Den úhrady je den, kdy peníze přišly, ne den kliknutí – viz
    // denUhradyZFormulare(). Bez data z formuláře pražský dnešek, ne
    // CURRENT_DATE databáze.
    if (status === 'Zaplacena') {
      updates.push(sql`paid_date = ${denUhradyZFormulare(paid_date)}`);
    }
    const [zmenena] = await sql`
      UPDATE accounting_invoices SET ${updates.reduce((a, b) => sql`${a}, ${b}`)}
       WHERE id = ${request.params.id} AND type IN ('issued', 'proforma', 'dobropis')
      RETURNING type, order_id`;
    if (!zmenena) return reply.code(404).send('Faktura nenalezena');
    // Zálohovka objednávky z nabídky: zaplacená hned dostane konečnou fakturu
    // s datem plnění = den úhrady (formulář na to upozorní).
    if (status === 'Zaplacena' && zmenena.type === 'proforma' && zmenena.order_id) {
      const { poZaplaceniBezChyby } = await import('../nabidky-po-zaplaceni.js');
      await poZaplaceniBezChyby(sql, request.log, { orderId: zmenena.order_id, uzivatelId: request.user.id });
    }
    return reply.redirect(`/ucetnictvi/vydane-faktury/${request.params.id}`);
  });

  // PDF endpoint
  fastify.get('/ucetnictvi/vydane-faktury/:id/pdf', async (request, reply) => {
    const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${request.params.id} AND type IN ('issued', 'proforma', 'dobropis')`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');
    if (invoice.type === 'dobropis') {
      const { pdfBuffer } = await pdfDobropisu(sql, invoice);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `${request.query.download === '1' ? 'attachment' : 'inline'}; filename="dobropis-${invoice.number}.pdf"`);
      return reply.send(pdfBuffer);
    }

    const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${invoice.id} ORDER BY id`;
    const issuer = await getIssuer(sql);
    const vatSummary = calcVatSummary(items);
    // Způsob platby nese objednávka, ne faktura – bez něj by dobírka v náhledu
    // vypadala jako doklad k převodu.
    const [ord] = await sql`SELECT payment_method FROM shop_orders WHERE id = ${invoice.order_id} LIMIT 1`;

    const pdfBuffer = await renderInvoicePdf({ invoice, items, issuer, vatSummary,
      brand: await brandForShopId(invoice.shop_id), paymentMethod: ord?.payment_method });

    // ?download=1 posílá tlačítko Stáhnout v náhledu dokladu
    const disposition = request.query.download === '1' ? 'attachment' : 'inline';
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Disposition', `${disposition}; filename="faktura-${invoice.number}.pdf"`);
    return reply.send(pdfBuffer);
  });

  // Odeslat fakturu emailem
  fastify.post('/ucetnictvi/vydane-faktury/:id/odeslat-email', async (request, reply) => {
    const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${request.params.id} AND type IN ('issued', 'proforma', 'dobropis')`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');

    const email = (request.body?.email || '').trim();
    if (!email) return reply.redirect(`/ucetnictvi/vydane-faktury/${invoice.id}?error=noemail`);

    const odeslat = invoice.type === 'dobropis' ? odeslatDobropis : odeslatFakturu;
    const { ok } = await odeslat(sql, invoice, email, { userId: request.user?.id, log: fastify.log });
    return reply.redirect(`/ucetnictvi/vydane-faktury/${invoice.id}?${ok ? 'emailSent' : 'emailError'}=1`);
  });

  // Odeslat upomínku k faktuře – vždy ruční akce
  fastify.post('/ucetnictvi/vydane-faktury/:id/upominka', async (request, reply) => {
    const [invoice] = await sql`
      SELECT * FROM accounting_invoices WHERE id = ${request.params.id} AND type IN ('issued', 'proforma')
    `;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');

    const back = q => reply.redirect(`/ucetnictvi/vydane-faktury/${invoice.id}${q}`);
    const email = (request.body?.email || '').trim();
    if (!email) return back('?error=noemail');

    const level = Math.min(3, Math.max(1, parseInt(request.body?.level, 10) || 2));
    const result = await deliverReminder(sql, {
      invoice, email, level, userId: request.user?.id, log: fastify.log,
    });

    return back(result.ok ? '?emailSent=1' : '?emailError=1');
  });

  // Hromadně odeslat upomínky k vybraným fakturám ze seznamu: jeden e-mail
  // na příjemce (odesliUpominkyHromadne). Výsledek jde zpět do seznamu.
  fastify.post('/ucetnictvi/vydane-faktury/upominky-vybrane', async (request, reply) => {
    const ids = vybranaId(request.body);
    const invoices = ids.length
      ? await sql`SELECT * FROM accounting_invoices WHERE id = ANY(${ids}) AND type IN ('issued', 'proforma')
                     AND ${vRozsahu(sql, request.user, sql`shop_id`)}`
      : [];
    const pocty = await odesliUpominkyHromadne(sql, {
      invoices, uroven: parametr(request.body?.level) || 'auto', userId: request.user?.id, log: fastify.log,
    });
    const url = new URL(bezpecnyNavrat(request.body?.navrat, '/ucetnictvi/vydane-faktury'), 'http://seznam.invalid');
    for (const k of ['upominky', 'emailu', 'faktur', 'preskoceno', 'bezEmailu', 'chyb', 'smazano', 'nesmazano']) url.searchParams.delete(k);
    url.searchParams.set('upominky', '1');
    for (const [k, v] of Object.entries(pocty)) if (v) url.searchParams.set(k, String(v));
    return reply.redirect(url.pathname + url.search);
  });

  // ══════════════════════════════════════════════════════════
  // UPOMÍNKY
  // ══════════════════════════════════════════════════════════

  fastify.get('/ucetnictvi/upominky', async (request, reply) => {
    // Bez parametru je to fronta k odeslání; prázdné ?status= je starý odkaz na Vše.
    const zDotazu = parametr(request.query.status);
    const tab = request.query.status !== undefined && !zDotazu ? 'vse' : zalozka(ZALOZKY_UPOMINEK, zDotazu);

    // Omezený na e-shopy jen upomínky faktur svých e-shopů (src/rozsah-eshopu.js).
    const vidi = vRozsahu(sql, request.user, sql`i.shop_id`);
    const skupiny = await sql`
      SELECT r.status, COUNT(*)::int AS n
      FROM invoice_reminders r
      JOIN accounting_invoices i ON i.id = r.invoice_id
      WHERE ${vidi}
      GROUP BY r.status
    `;
    const pocty = Object.fromEntries(skupiny.map(c => [c.status, c.n]));
    pocty.vse = skupiny.reduce((soucet, c) => soucet + c.n, 0);

    const strany = strankovani({
      cesta: '/ucetnictvi/upominky', query: request.query, celkem: pocty[tab] ?? 0,
      pevne: tab === ZALOZKY_UPOMINEK[0][0] ? {} : { status: tab },
    });
    const reminders = await sql`
      SELECT r.*, i.number, i.client_name, i.client_email, i.client_ico,
             i.total_amount, i.currency, i.due_date, i.status AS invoice_status,
             i.crm_company_id, i.crm_contact_id
      FROM invoice_reminders r
      JOIN accounting_invoices i ON i.id = r.invoice_id
      WHERE ${vidi} ${tab === 'vse' ? sql`` : sql`AND r.status = ${tab}`}
      ORDER BY r.level DESC, r.days_overdue DESC, r.id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;

    // E-mail se dohledává až tady, ať se v seznamu dá rovnou odeslat. Až tři
    // dotazy na řádek, proto až po LIMIT.
    const rows = [];
    for (const r of reminders) {
      rows.push({ ...r, email: await resolveClientEmail(sql, r) });
    }

    return reply.view('pages/invoices/reminders.ejs', {
      pageTitle: 'Upomínky', currentPath: '/ucetnictvi/upominky',
      user: request.user, reminders: rows, tab, strany,
      zalozky: ZALOZKY_UPOMINEK.map(([klic, popisek]) => ({ klic, popisek, pocet: (pocty[klic] ?? 0).toLocaleString('cs-CZ') })),
      adresaZalozky: (klic) => (klic === ZALOZKY_UPOMINEK[0][0] ? '/ucetnictvi/upominky' : `/ucetnictvi/upominky?status=${klic}`),
      sent: request.query.sent === '1', error: request.query.error === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  // Po akci v řádku zpět na tutéž záložku a stránku, výsledek jde navíc v adrese.
  const navratNaUpominky = (request, vysledek) => {
    const zpet = bezpecnyNavrat(request.body?.redirect_to, '/ucetnictvi/upominky');
    return vysledek ? `${zpet}${zpet.includes('?') ? '&' : '?'}${vysledek}` : zpet;
  };

  // Odeslat připravenou upomínku ze seznamu
  fastify.post('/ucetnictvi/upominky/:id/odeslat', async (request, reply) => {
    const [reminder] = await sql`SELECT * FROM invoice_reminders WHERE id = ${parseInt(request.params.id, 10)}`;
    if (!reminder) return reply.code(404).send('Upomínka nenalezena');

    const [invoice] = await sql`SELECT * FROM accounting_invoices WHERE id = ${reminder.invoice_id}`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');

    const email = (request.body?.email || '').trim() || await resolveClientEmail(sql, invoice);
    if (!email) return reply.redirect(navratNaUpominky(request, 'error=1'));

    const result = await deliverReminder(sql, {
      invoice, email, level: reminder.level, reminderId: reminder.id,
      daysOverdue: reminder.days_overdue, userId: request.user?.id, log: fastify.log,
    });

    return reply.redirect(navratNaUpominky(request, result.ok ? 'sent=1' : 'error=1'));
  });

  // Zrušit upomínku (např. klient zaplatil mimo systém)
  fastify.post('/ucetnictvi/upominky/:id/zrusit', async (request, reply) => {
    await sql`UPDATE invoice_reminders SET status = 'zrusena' WHERE id = ${parseInt(request.params.id, 10)}`;
    return reply.redirect(navratNaUpominky(request));
  });

  // ══════════════════════════════════════════════════════════
  // PŘIJATÉ FAKTURY
  // ══════════════════════════════════════════════════════════

  // ── AI: vytěžení dat z PDF přijaté faktury ───────────────────
  fastify.post('/ucetnictvi/prijate-faktury/analyze-pdf', async (request, reply) => {
    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Žádný soubor nebyl nahrán.' });

    const buf = await data.toBuffer();
    if (buf.length === 0) return reply.code(400).send({ error: 'Nahraný soubor je prázdný.' });
    if (buf.length > 20 * 1024 * 1024) return reply.code(400).send({ error: 'Soubor je příliš velký (max 20 MB).' });

    try {
      return reply.send(await extractInvoiceData(buf, data.mimetype || 'application/pdf', fastify.log));
    } catch (err) {
      fastify.log.error({ err }, 'Chyba Anthropic API');
      const msg = err?.message || 'Neznámá chyba';
      if (msg.includes('ANTHROPIC_API_KEY')) return reply.code(503).send({ error: msg });
      return reply.code(502).send({ error: 'Chyba Claude API: ' + msg });
    }
  });

  // ── Detail přijaté faktury ───────────────────────────────────
  fastify.get('/ucetnictvi/prijate-faktury/:id', async (request, reply) => {
    const [invoice] = await sql`
      SELECT *, ${vazbaFakturySql(sql, sql`accounting_invoices.id`)} AS vazba_odmeny
        FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'received'`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');
    markMissingAttachments([invoice]);
    // Firma dodavatele v CRM (src/dodavatel-faktury.js), odkaz jen s právem na Firmy.
    const [firmaDodavatele] = invoice.crm_company_id && request.user.can('crm.firmy')
      ? await sql`SELECT id, name FROM crm_companies WHERE id = ${invoice.crm_company_id}`
      : [null];
    const [bankTx] = invoice.bank_transaction_id
      ? await sql`SELECT * FROM accounting_bank_transactions WHERE id = ${invoice.bank_transaction_id}`
      : [null];
    // Faktura uhrazená srážkou z výplaty (zápočet v interním dokladu).
    const interniDoklad = invoice.bank_transaction_id ? await dokladFaktury(sql, invoice.id) : null;
    // Měsíční faktura Stripe za poplatky uhrazená srážkami z víc výplat (src/stripe-vyplaty.js).
    const dokladyPoplatkuFaktury = invoice.bank_transaction_id ? [] : await dokladyPoplatku(sql, invoice.id);
    const vzorPohody = invoice.pohoda_predkontace ? null : najdiVzor(invoice, await historiePredkontaci(sql, 'received'));
    // Náklad projektu: výběr projektu do ziskovosti (src/ziskovost.js).
    // Omezený na e-shopy projekty SEILu nevidí (src/rozsah-eshopu.js).
    const projekty = jeOmezeny(request.user) ? [] : await sql`
      SELECT p.id, p.name, c.name AS company_name FROM projects p JOIN crm_companies c ON c.id = p.company_id
       WHERE p.status <> 'Archivováno' OR p.id = ${invoice.project_id}
       ORDER BY c.name, p.name, p.id`;
    // E-shop faktury (migrace 078): výběr jen z e-shopů v rozsahu, zobrazení i cizího.
    const vsechnyEshopy = await sql`SELECT id, name, active FROM shops ORDER BY active DESC, id`;
    // Sklad (migrace 072): příjemky k faktuře a Naskladnit, jen s právem obchod.sklad.
    const prijemky = request.user.can('obchod.sklad') ? await sql`
      SELECT d.id, d.cislo, d.created_at, COALESCE(SUM(h.mnozstvi * h.nakupni_cena), 0)::numeric(14,2) AS castka
        FROM sklad_doklady d LEFT JOIN sklad_pohyby h ON h.doklad_id = d.id
       WHERE d.faktura_id = ${invoice.id} AND d.druh = 'prijem'
       GROUP BY d.id ORDER BY d.created_at, d.id` : null;
    // Vydané objednávky zboží k faktuře (migrace 083): přiřazené, jejich
    // řádky (položky faktury), srovnání se základem a výběr dalších.
    const smiObjednavky = smiNakup(request.user, VO);
    const nakupy = await nakupyKFakture(sql, request.user, invoice.id);
    const [kandidatiNakupu, polozkyFaktury] = await Promise.all([
      smiObjednavky ? nakupyKPrirazeni(sql, request.user, invoice.id) : [],
      polozkyNakupu(sql, nakupy.filter(n => n.vidi).map(n => n.id)),
    ]);
    const srovnaniNakupu = srovnaniNakupuAFaktur({
      objednavky: nakupy,
      faktury: [{ vidi: true, zaklad: invoice.amount, celkem: invoice.total_amount, mena: invoice.currency, sdilena: false }],
    });
    return reply.view('pages/invoices/received-detail.ejs', {
      pageTitle: `Přijatá ${invoice.internal_number || invoice.number}`, currentPath: '/ucetnictvi/prijate-faktury',
      user: request.user, invoice, bankTx, interniDoklad, dokladyPoplatku: dokladyPoplatkuFaktury, STATUSES_RECEIVED, vzorPohody, projekty, prijemky, firmaDodavatele,
      likvidaceBankou: request.user.can('ucetnictvi.banka'),
      smiObjednavky, nakupy, kandidatiNakupu, polozkyFaktury, srovnaniNakupu, penize,
      vsechnyEshopy, eshopy: eshopyVRozsahu(request.user, vsechnyEshopy), bezEshopuLze: !jeOmezeny(request.user),
      saved: request.query.saved === '1',
      error: CHYBY_PRIJATE[request.query.error] || null,
      nelzeSmazat: PROC_NELZE_SMAZAT[await prekazkaSmazani(sql, invoice)] || null,
      chybaSmazani: PROC_NELZE_SMAZAT[request.query.smazatError] || null,
      vetaOdmeny: VETY_DOKLADU_ODMENY[invoice.vazba_odmeny] ?? null,
      odmenaDodavatele: request.user.can('ucetnictvi.odmeny-pletarek') ? await odmenaDodavatele(sql, invoice) : null,
      // Zlikvidovat bankou platbou, která na odměnu nesedí (src/routes/accounting.js).
      nesediOdmena: jeVerejneId(parametr(request.query.nesedi)) ? parametr(request.query.nesedi) : null,
      rezimUprav: rezimUprav(request.query),
      // Druhý směr synchronizace s Diskem (src/gdrive-nahravani.js).
      naDisk: stavNahrani(invoice, (await sql`SELECT gdrive_nahravat_od FROM company_settings LIMIT 1`)[0]),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Vydané objednávky zboží k faktuře (migrace 083) ──────────
  // Strážce hlídá právo Přijaté faktury a rozsah faktury (:id). Objednávky
  // routa ověří sama: právo zboží a jejich e-shop v rozsahu.
  const objednavkyVRozsahu = async (user, ids) => {
    const vzorek = [...new Set(ids.map(String).filter(x => /^[A-Za-z0-9_.:-]{1,100}$/.test(x)))];
    if (!vzorek.length || vzorek.length !== new Set(ids.map(String)).size) return null;
    const radky = await sql`SELECT id, shop_id FROM nakupni_doklady WHERE id = ANY(${vzorek}::text[]) AND druh = ${VO}`;
    return radky.length === vzorek.length && radky.every(d => vidiEshop(user, d.shop_id)) ? radky.map(d => d.id) : null;
  };
  const navratNaObjednavky = (id, dotaz) => `/ucetnictvi/prijate-faktury/${encodeURIComponent(id)}?${dotaz}#vydane-objednavky`;

  fastify.post('/ucetnictvi/prijate-faktury/:id/objednavky', async (request, reply) => {
    if (!smiNakup(request.user, VO)) return reply.code(403).send(BEZ_PRAVA_NAKUPU);
    const [invoice] = await sql`SELECT id FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'received'`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');
    const vybrane = [].concat(request.body?.doklad ?? []).slice(0, 200);
    if (!vybrane.length) return reply.redirect(navratNaObjednavky(invoice.id, 'error=vyberObjednavky'));
    const ids = await objednavkyVRozsahu(request.user, vybrane);
    if (!ids) return reply.redirect(navratNaObjednavky(invoice.id, 'error=objednavkaNenalezena'));
    const v = await priradFakturuKNakupum(sql, { invoiceId: invoice.id, dokladIds: ids, uzivatelId: request.user.id });
    if (v.chyba) return reply.redirect(navratNaObjednavky(invoice.id, `error=${v.chyba}`));
    request.log.info({ faktura: invoice.id, objednavek: v.prirazeno, userId: request.user.id }, 'vydané objednávky přiřazeny k přijaté faktuře');
    return reply.redirect(navratNaObjednavky(invoice.id, 'saved=1'));
  });

  fastify.post('/ucetnictvi/prijate-faktury/:id/objednavky/:did/odebrat', async (request, reply) => {
    if (!smiNakup(request.user, VO)) return reply.code(403).send(BEZ_PRAVA_NAKUPU);
    const [invoice] = await sql`SELECT id FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'received'`;
    if (!invoice) return reply.code(404).send('Faktura nenalezena');
    const ids = await objednavkyVRozsahu(request.user, [request.params.did]);
    if (!ids) return reply.code(404).send('Vydaná objednávka nenalezena');
    const v = await odeberFakturuZNakupu(sql, { invoiceId: invoice.id, dokladId: ids[0], uzivatelId: request.user.id });
    if (v?.odebrano) request.log.info({ faktura: invoice.id, nakup: ids[0], userId: request.user.id }, 'vydaná objednávka odebrána z přijaté faktury');
    return reply.redirect(navratNaObjednavky(invoice.id, 'saved=1'));
  });

  // Faktura u odměny pletařky (src/doklad-odmeny.js): u vyúčtování se uloží jen
  // předkontace, členění DPH a poznámka, u přiřazené nejde změnit částka ani měna.
  fastify.post('/ucetnictvi/prijate-faktury/:id/upravit', async (request, reply) => {
    const b = request.body || {};
    // Vyúčtováním faktura je od založení, na zámek se čekat nemusí.
    if (await vazbaFaktury(sql, request.params.id) === 'nas') {
      const zmeny = {};
      for (const pole of ['pohoda_predkontace', 'pohoda_cleneni_dph']) if (b[pole] !== undefined) zmeny[pole] = zkratkaPohody(b[pole]);
      for (const pole of ['account_debit', 'account_credit', 'notes']) if (b[pole] !== undefined) zmeny[pole] = String(b[pole] ?? '').trim();
      await sql`UPDATE accounting_invoices SET ${sql({ ...zmeny, modified_at: new Date() })} WHERE id = ${request.params.id} AND type = 'received'`;
      return reply.redirect(`/ucetnictvi/prijate-faktury/${request.params.id}?saved=1`);
    }
    const zpetSChybou = (kod) => reply.redirect(`/ucetnictvi/prijate-faktury/${request.params.id}?error=${kod}&upravit=1`);
    // Prázdné nebo s překlepem v roce by postgres.js odmítl chybou 500 a tichá
    // náhrada dneškem by zkreslila účetní datum. jenDatum odmítne i 30. 2.
    const issueDate = jenDatum(b.issue_date);
    if (!issueDate || (b.due_date && !jenDatum(b.due_date)) || (b.taxable_date && !jenDatum(b.taxable_date))) return zpetSChybou('datum');
    const cislo = (b.number || '').trim();
    const dodavatel = (b.supplier || '').trim();
    const ico = (b.supplier_ico || '').trim();
    // Jen při změně klíče: dvojice vzniklá dřív by jinak zablokovala každé uložení obou řádků.
    const [pred] = await sql`SELECT number, supplier, supplier_ico, supplier_dic, crm_company_id FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'received'`;
    const stejnyKlic = pred && pred.number === cislo && pred.supplier.trim() === dodavatel && (pred.supplier_ico || '').trim() === ico;
    if (!stejnyKlic && await shodaBezIco(sql, { number: cislo, supplier: dodavatel, ico, krome: request.params.id })) return zpetSChybou('duplicita');
    // Projekt (náklad projektu) jen když ho formulář posílá – starší formulář ho nesmí smazat.
    // Omezený na e-shopy projekty nevidí, takže je ani nemění.
    const projekt = b.project_id === undefined || jeOmezeny(request.user) ? undefined
      : b.project_id ? (await sql`SELECT id FROM projects WHERE id = ${b.project_id}`)[0]?.id ?? null : null;
    // E-shop faktury (migrace 078) jen když ho formulář posílá. Omezený jen do
    // svého rozsahu a ne bez e-shopu: faktura by mu zmizela.
    const eshop = await eshopPrijateZFormulare(b.shop_id, request.user);
    if (eshop === false) return zpetSChybou('eshop');
    // Jiné IČO nebo DIČ je jiný dodavatel: firma v CRM se určí znovu (níž).
    const jinyDodavatel = Boolean(pred) && zmenaDodavatele(pred, { ico, dic: b.supplier_dic });
    try {
      // Opravené číslo dostane i odměna, ke které je přiřazená.
      const chyba = await upravitFakturu(sql, request.params.id, async (tx) => {
        // Jestli je u odměny, se zjistí až pod zámkem: ta si fakturu zamyká, než si ji přiřadí.
        const [ted] = await tx`
          SELECT amount, vat_amount, total_amount, currency, status FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'received' FOR UPDATE
        `;
        const vazba = ted ? await vazbaFaktury(tx, request.params.id) : null;
        // Zamčená pole formulář přiřazené faktury neposílá, platí uložené hodnoty.
        if (vazba) for (const pole of ['amount', 'vat_amount', 'total_amount', 'currency']) b[pole] ??= ted[pole];
        const amount      = parseFloat(b.amount     || 0);
        const vatAmount   = parseFloat(b.vat_amount || 0);
        const totalAmount = b.total_amount ? parseFloat(b.total_amount) : (amount + vatAmount);
        const currency    = String(b.currency || 'CZK');
        if (vazba && meniZamcene(ted, { amount, vat_amount: vatAmount, total_amount: totalAmount, currency })) return KODY_DOKLADU_ODMENY[vazba];
        await tx`
          UPDATE accounting_invoices SET
            ${jinyDodavatel ? tx`crm_company_id = NULL,` : tx``}
            number           = ${cislo},
            supplier         = ${dodavatel},
            supplier_ico     = ${ico || null},
            supplier_dic     = ${(b.supplier_dic||'').trim()},
            supplier_address = ${(b.supplier_address||'').trim()},
            supplier_city    = ${(b.supplier_city||'').trim()},
            supplier_zip     = ${(b.supplier_zip||'').trim()},
            supplier_country = ${(b.supplier_country||'Česká republika').trim()},
            amount           = ${amount},
            vat_amount       = ${vatAmount},
            total_amount     = ${totalAmount},
            currency         = ${currency},
            issue_date       = ${issueDate},
            ${b.taxable_date !== undefined ? tx`taxable_date = ${jenDatum(b.taxable_date)},` : tx``}
            due_date         = ${b.due_date || null},
            notes            = ${(b.notes||'').trim()},
            account_debit    = ${(b.account_debit||'').trim()},
            account_credit   = ${(b.account_credit||'').trim()},
            ${b.pohoda_predkontace !== undefined ? tx`pohoda_predkontace = ${zkratkaPohody(b.pohoda_predkontace)},` : tx``}
            ${b.pohoda_cleneni_dph !== undefined ? tx`pohoda_cleneni_dph = ${zkratkaPohody(b.pohoda_cleneni_dph)},` : tx``}
            vat_deductible   = ${vatDeductibleFrom(b)},
            ${projekt !== undefined ? tx`project_id = ${projekt},` : tx``}
            ${eshop !== undefined ? tx`shop_id = ${eshop},` : tx``}
            modified_at      = NOW()
          WHERE id = ${request.params.id} AND type = 'received'
        `;
        return null;
      });
      if (chyba) return zpetSChybou(chyba);
    } catch (err) {
      if (err.code === '23505') return zpetSChybou('duplicita'); // unique_violation: číslo a dodavatel, migrace 045
      throw err;
    }
    // Firma dodavatele v CRM a prázdné údaje z ARES (src/dodavatel-faktury.js).
    if (pred && (jinyDodavatel || !pred.crm_company_id)) {
      await doplnDodavateleTise(sql, request.params.id, { log: request.log, uzivatelId: request.user?.id ?? null });
    }
    return reply.redirect(`/ucetnictvi/prijate-faktury/${request.params.id}?saved=1`);
  });

  // Smazání přijaté faktury z detailu (smazPrijatouFakturu).
  fastify.post('/ucetnictvi/prijate-faktury/:id/smazat', async (request, reply) => {
    const vysledek = await smazPrijatouFakturu(sql, request.params.id, request);
    if (!vysledek) return reply.code(404).send('Faktura nenalezena');
    const { invoice, prekazka } = vysledek;
    if (prekazka) return reply.redirect(`/ucetnictvi/prijate-faktury/${invoice.id}?smazatError=${prekazka}`);
    return reply.redirect('/ucetnictvi/prijate-faktury?smazano=1');
  });

  // Hromadné smazání vybraných faktur ze seznamu, jen s právem jednatele.
  // Od nejvyššího interního čísla, ať se vrátí všechna čísla posledních faktur.
  fastify.post('/ucetnictvi/prijate-faktury/smazat-vybrane', async (request, reply) => {
    if (!request.user?.can(PRAVO_MAZANI_PRIJATYCH)) return reply.code(403).send('Hromadně mazat faktury smí jen jednatel.');
    const ids = vybranaId(request.body);
    const faktury = ids.length
      ? await sql`SELECT id, internal_number FROM accounting_invoices WHERE id = ANY(${ids}) AND type = 'received'
                     AND ${vRozsahu(sql, request.user, sql`shop_id`)}`
      : [];
    faktury.sort((a, b) => String(b.internal_number ?? '').localeCompare(String(a.internal_number ?? ''), 'cs', { numeric: true }));
    const pocty = { smazano: 0, nesmazano: 0, uOdmeny: 0 };
    for (const f of faktury) {
      const v = await smazPrijatouFakturu(sql, f.id, request);
      if (v) pocty[v.prekazka ? 'nesmazano' : 'smazano']++;
      if (v?.prekazka in FAKTURA_ODMENY) pocty.uOdmeny++;
    }
    return reply.redirect(sVysledkem(bezpecnyNavrat(request.body?.navrat, '/ucetnictvi/prijate-faktury'), pocty));
  });

  fastify.get('/ucetnictvi/prijate-faktury', async (request, reply) => {
    const filtr        = filtrDokladu(request.query);
    const statusFilter = parametr(request.query.status);

    // Omezený na e-shopy jen faktury svých e-shopů (src/rozsah-eshopu.js).
    const vidi = vRozsahu(sql, request.user, sql`shop_id`);
    const conditions = [sql`type = 'received'`, vidi, ...podminkyFiltru(sql, filtr, {
      datum: 'issue_date', dodavatel: 'supplier',
      hledat: ['internal_number', 'number', 'supplier_number', 'supplier', 'supplier_ico', 'notes'],
    })];
    if (statusFilter) conditions.push(sql`status = ${statusFilter}`);
    const where = sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`;

    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM accounting_invoices ${where}`;
    const strany = strankovani({ cesta: '/ucetnictvi/prijate-faktury', query: request.query, celkem: count, zachovat: [...filtr.zachovat, 'status'] });
    const invoices = await sql`
      SELECT *, ${vazbaFakturySql(sql, sql`accounting_invoices.id`)} AS vazba_odmeny FROM accounting_invoices ${where}
      ORDER BY issue_date DESC, created_at DESC, id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    markMissingAttachments(invoices);
    const aktivniEshopy = await sql`SELECT id, name, slug, active FROM shops WHERE active ORDER BY id`;

    return reply.view('pages/invoices/received.ejs', {
      pageTitle: 'Přijaté faktury', currentPath: '/ucetnictvi/prijate-faktury',
      user: request.user, invoices, total: count, strany,
      filtr, statusFilter, STATUSES_RECEIVED,
      ...vysledekMazani(request),
      dodavatele: (await sql`
        SELECT supplier FROM accounting_invoices WHERE type = 'received' AND supplier <> '' AND ${vidi}
        GROUP BY supplier ORDER BY supplier LIMIT 500
      `).map(r => r.supplier),
      // Nová faktura: e-shop jen z rozsahu, omezený bez volby SEIL (migrace 078).
      // Výchozí je cíl podle dodavatele (src/cil-prijate-faktury.js).
      eshopy: eshopyVRozsahu(request.user, aktivniEshopy),
      bezEshopuLze: !jeOmezeny(request.user),
      pravidlaCile: jeOmezeny(request.user) ? [] : popisPravidel(aktivniEshopy),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/prijate-faktury/vytvorit', async (request, reply) => {
    // Parsuj multipart (přichází z fetch FormData – i bez souboru)
    const fields = {};
    let attachmentPath = null;

    let attachmentMime = null;
    let attachmentSize = null;

    const parts = request.parts();
    for await (const part of parts) {
      if (part.file) {
        const mime = part.mimetype || '';
        const buf  = await part.toBuffer();   // stream je nutné vždy dočíst
        if (buf.length > 0 && isSupportedMime(mime)) {
          try {
            const saved = await saveAttachment(buf, mime, 'inv_recv', { log: fastify.log });
            attachmentPath = saved.filename;
            attachmentMime = saved.mime;
            attachmentSize = saved.size;
          } catch (err) {
            return reply.code(400).send({ error: err.message });
          }
        }
      } else {
        fields[part.fieldname] = part.value ?? '';
      }
    }

    const b = fields;
    const amount      = parseFloat(b.amount      || 0);
    const vatAmount   = parseFloat(b.vat_amount  || 0);
    const totalAmount = b.total_amount ? parseFloat(b.total_amount) : (amount + vatAmount);
    const newId = generateId();
    const cislo = (b.number || '').trim();
    const dodavatel = (b.supplier || '').trim();
    const ico = (b.supplier_ico || '').trim();
    // Uložená příloha by bez faktury zůstala na disku napořád
    const duplicita = async () => {
      if (attachmentPath) await deleteAttachment(attachmentPath);
      return reply.code(409).send({ error: CHYBY_PRIJATE.duplicita });
    };
    if (await shodaBezIco(sql, { number: cislo, supplier: dodavatel, ico })) return duplicita();

    // E-shop faktury (migrace 078). Volba „Podle dodavatele“ (i bez pole) dá
    // cíl podle pravidel dodavatelů (src/cil-prijate-faktury.js), jinak SEIL.
    // Omezený na e-shopy ho musí mít v rozsahu; když pravidlo ukáže mimo jeho
    // rozsah, s jediným e-shopem se doplní ten, ať faktura po uložení nezmizí.
    const podleDodavatele = b.shop_id === undefined || parametr(b.shop_id) === 'auto';
    let eshop = podleDodavatele
      ? await cilPrijateFaktury(sql, { ico, dic: b.supplier_dic, dodavatel, text: b.notes })
      : await eshopPrijateZFormulare(b.shop_id, request.user);
    if (podleDodavatele && jeOmezeny(request.user) && !(eshop && vidiEshop(request.user, eshop))) {
      const rozsah = rozsahEshopu(request.user);
      eshop = rozsah.length === 1 ? rozsah[0] : false;
    }
    if (eshop === false) {
      if (attachmentPath) await deleteAttachment(attachmentPath);
      return reply.code(400).send({ error: CHYBY_PRIJATE.eshop });
    }

    try {
      await sql`
        INSERT INTO accounting_invoices
          (id, type, shop_id, number, supplier, supplier_ico, supplier_dic,
           supplier_address, supplier_city, supplier_zip, supplier_country,
           amount, vat_amount, total_amount, currency,
           status, issue_date, taxable_date, due_date, notes, account_debit, account_credit,
           vat_deductible, attachment_path, attachment_mime, attachment_size)
        VALUES (
          ${newId}, 'received', ${eshop},
          ${cislo}, ${dodavatel},
          ${ico || null},
          ${(b.supplier_dic||'').trim()},
          ${(b.supplier_address||'').trim()},
          ${(b.supplier_city||'').trim()},
          ${(b.supplier_zip||'').trim()},
          ${(b.supplier_country||'Česká republika').trim()},
          ${amount}, ${vatAmount}, ${totalAmount},
          ${b.currency || 'CZK'}, ${b.status || 'Nezaplacena'},
          ${b.issue_date || new Date().toISOString().split('T')[0]}, ${jenDatum(b.taxable_date)},
          ${b.due_date || null}, ${(b.notes||'').trim()},
          ${(b.account_debit  || '').trim()},
          ${(b.account_credit || '').trim()},
          ${vatDeductibleFrom(b)},
          ${attachmentPath}, ${attachmentMime}, ${attachmentSize}
        )
      `;
    } catch (err) {
      if (err.code === '23505') return duplicita(); // unique_violation: číslo a dodavatel, migrace 045
      if (attachmentPath) await deleteAttachment(attachmentPath);
      throw err;
    }
    // Údaje dodavatele z ARES a firma v CRM (src/dodavatel-faktury.js), selhání nevadí.
    await doplnDodavateleTise(sql, newId, { log: request.log, uzivatelId: request.user?.id ?? null });
    if (attachmentPath) nahratBrzy(fastify.log);
    // Odpovídáme JSON (front-end přesměruje)
    return reply.code(201).send({ id: newId });
  });

  // ══════════════════════════════════════════════════════════
  // IMPORT PŘIJATÝCH FAKTUR Z GOOGLE DISKU
  // Struktura: <sdílená složka> / <rok> / <měsíc> / Přijaté faktury
  // ══════════════════════════════════════════════════════════

  const gdriveContext = async (query = {}) => {
    const company = await getIssuer(sql);
    const now   = new Date();
    const year  = parseInt(query.year || now.getFullYear(), 10);
    // month = '' znamená celý rok
    const month = query.month === '' ? null
      : (query.month ? parseInt(query.month, 10) : now.getMonth() + 1);
    return { company, year, month };
  };

  fastify.get('/ucetnictvi/prijate-faktury/gdrive', async (request, reply) => {
    const { isConfigured, serviceAccountEmail, findReceivedInvoices, citelnaChyba, jeChybaPristupu } = await import('../gdrive.js');
    const { company, year, month } = await gdriveContext(request.query);

    let files = [];
    let error = null;

    if (!isConfigured()) {
      error = 'Není nastavena proměnná GOOGLE_SERVICE_ACCOUNT_JSON – doplňte ji v Coolify env vars.';
    } else if (!company.gdrive_root_folder_id) {
      error = 'Není vyplněné ID složky na Google Disku – doplňte jej v Nastavení firmy na záložce Google Disk.';
    } else {
      try {
        files = await findReceivedInvoices({
          rootFolderId: company.gdrive_root_folder_id, year, month,
        });
        const ids = files.map(f => f.id);
        const imported = ids.length > 0
          ? await sql`
              SELECT id, gdrive_file_id, internal_number, number, supplier, total_amount, currency, source
              FROM accounting_invoices WHERE gdrive_file_id = ANY(${ids})
            `
          : [];
        const known = ids.length > 0
          ? await sql`SELECT file_id, stav, chyba, pokusy FROM gdrive_soubory WHERE file_id = ANY(${ids})`
          : [];
        const byFile = new Map(imported.map(r => [r.gdrive_file_id, r]));
        const stavy  = new Map(known.map(r => [r.file_id, r]));
        files = files.map(f => ({
          ...f,
          invoiceId: byFile.get(f.id)?.id || null,
          faktura: byFile.get(f.id) || null,
          stav: stavy.get(f.id)?.stav || null,
          chyba: stavy.get(f.id)?.chyba || '',
          pokusy: stavy.get(f.id)?.pokusy || 0,
        }));
      } catch (err) {
        fastify.log.error({ err }, 'Google Drive listing selhal');
        error = err.message;
      }
    }

    const chybaKontroly = citelnaChyba(company.gdrive_posledni_chyba);
    const tab = zalozka(ZALOZKY_GDRIVE, parametr(request.query.tab));
    const nenahrane = files.filter(f => !f.invoiceId);
    const nahrane = files.filter(f => f.invoiceId);
    const dotazSlozky = (klic) => `/ucetnictvi/prijate-faktury/gdrive?year=${year}&month=${month ?? ''}${klic === 'nahrane' ? '&tab=nahrane' : ''}`;
    // U nenahraných stránkování není: Vybrat vše musí vybrat celou složku.
    const strany = strankovani({
      cesta: '/ucetnictvi/prijate-faktury/gdrive', query: request.query, celkem: nahrane.length,
      pevne: { year, month: month ?? '', tab: 'nahrane' },
    });
    const rok = Number(prazskeDatum(new Date()).slice(0, 4));
    return reply.view('pages/invoices/gdrive.ejs', {
      pageTitle: 'Import z Google Disku', currentPath: '/ucetnictvi/prijate-faktury',
      user: request.user, error, year, month, tab, strany, MAX_POKUSU,
      files: tab === 'nahrane' ? nahrane.slice(strany.offset, strany.offset + strany.naStranku) : nenahrane,
      slozkaPrazdna: files.length === 0,
      automatikaHlida: year === rok || year === rok - 1,
      zalozky: [
        { klic: 'nenahrane', popisek: 'Nenahrané', pocet: nenahrane.length.toLocaleString('cs-CZ') },
        { klic: 'nahrane', popisek: 'Nahrané', pocet: nahrane.length.toLocaleString('cs-CZ') },
      ],
      adresaZalozky: dotazSlozky,
      serviceAccount: serviceAccountEmail(),
      radaNasdilet: jeChybaPristupu(error) || jeChybaPristupu(chybaKontroly),
      rootFolderId: company.gdrive_root_folder_id || '',
      job: gdriveJob,
      kontrola: company.gdrive_posledni_kontrola || null,
      chybaKontroly,
    }, { layout: 'layouts/base.ejs' });
  });

  // Import běží na pozadí – vytěžení jedné faktury trvá ~10 s, celá dávka by
  // přesáhla timeout proxy. Stav drží jedna proměnná, souběžný běh nedovolíme.
  let gdriveJob = null;

  fastify.post('/ucetnictvi/prijate-faktury/gdrive/import', async (request, reply) => {
    // Tlačítko Založit jako novou u nespárovaného dokladu platí jen pro ten jeden soubor.
    // Založit vybrané vezme z výběru jen nespárované: starý doklad, který se ještě
    // nepároval, by jinak mohl založit fakturu, kterou systém z POHODY už má.
    const zalozit = parametr(request.body?.zalozit_novou);
    const vybrane = [].concat(request.body?.file_ids || []).filter(Boolean);
    const zalozitVybrane = request.body?.zalozit_vybrane === '1';
    const fileIds = zalozit ? [zalozit] : zalozitVybrane
      ? (await sql`SELECT file_id FROM gdrive_soubory WHERE file_id = ANY(${vybrane}) AND stav = 'nesparovano'`).map(r => r.file_id)
      : vybrane;
    const { year, month } = await gdriveContext(request.body || {});
    const back = `/ucetnictvi/prijate-faktury/gdrive?year=${year}&month=${month ?? ''}`;

    if (fileIds.length === 0 || gdriveJob?.running) return reply.redirect(back);

    gdriveJob = { running: true, total: fileIds.length, done: 0, imported: 0, merged: 0, nesparovano: 0, skipped: 0, failed: 0, errors: [] };

    // Záměrně bez await – odpovíme hned a klient si stav dotáhne přes /status
    (async () => {
      for (const fileId of fileIds) {
        try {
          const { vysledek } = await importujSoubor(sql, fastify.log, fileId, { zalozitNovou: Boolean(zalozit) || zalozitVybrane });
          gdriveJob[{ imported: 'imported', merged: 'merged', nesparovano: 'nesparovano' }[vysledek] ?? 'skipped']++;
        } catch (err) {
          fastify.log.error({ err, fileId }, 'Import faktury z Google Disku selhal');
          gdriveJob.failed++;
          if (gdriveJob.errors.length < 10) gdriveJob.errors.push(err.message || 'Neznámá chyba');
        }
        gdriveJob.done++;
      }
      gdriveJob.running = false;
    })();

    return reply.redirect(back);
  });

  fastify.get('/ucetnictvi/prijate-faktury/gdrive/status', async (request, reply) => {
    return reply.send(gdriveJob || { running: false, total: 0, done: 0, imported: 0, merged: 0, nesparovano: 0, skipped: 0, failed: 0, errors: [] });
  });

  // ── Upload přílohy k existující přijaté faktuře ───────────────
  fastify.post('/ucetnictvi/prijate-faktury/:id/priloha', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Žádný soubor nebyl nahrán.' });
    const mime = data.mimetype || '';
    if (!isSupportedMime(mime)) return reply.code(400).send({ error: 'Podporujeme jen PDF nebo obrázek.' });
    // Vyúčtování má i pletařka, jeho PDF se nemění.
    if (await vazbaFaktury(sql, request.params.id) === 'nas') return reply.code(409).send({ error: VETY_DOKLADU_ODMENY.nas });

    const buf = await data.toBuffer();
    let saved;
    try {
      saved = await saveAttachment(buf, mime, 'inv_recv', { log: fastify.log });
    } catch (err) {
      fastify.log.warn({ err }, 'Uložení přílohy faktury selhalo');
      return reply.code(400).send({ error: err.message });
    }

    const [prev] = await sql`SELECT attachment_path FROM accounting_invoices WHERE id = ${request.params.id}`;
    await sql`
      UPDATE accounting_invoices SET
        attachment_path = ${saved.filename},
        attachment_mime = ${saved.mime},
        attachment_size = ${saved.size},
        modified_at     = NOW()
      WHERE id = ${request.params.id}
    `;
    if (prev?.attachment_path) await deleteAttachment(prev.attachment_path);
    nahratBrzy(fastify.log);
    return reply.send({ id: request.params.id, attachment_path: saved.filename });
  });

  // ── Export CSV ────────────────────────────────────────────────
  // Text (číslo, jméno, IČO, měna, stav, interní číslo) jde přes bezVzorce:
  // jméno klienta přichází z pokladny e-shopu, dodavatel a číslo z dokladu
  // z Google Disku a „=…“ by tabulka vzala jako vzorec. Částky a data ne,
  // záporná částka má zůstat číslem.
  fastify.get('/ucetnictvi/vydane-faktury/export.csv', async (request, reply) => {
    const invoices = await sql`SELECT * FROM accounting_invoices WHERE type='issued' AND ${vRozsahu(sql, request.user, sql`shop_id`)} ORDER BY issue_date DESC`;
    // DUZP až na konci – kdo si export načítá podle pořadí sloupců, o nic nepřijde.
    // Bez taxable_date je to datum vystavení, stejně jako v PDF a v POHODĚ.
    const header = 'Číslo;Klient;IČO;Vystavení;Splatnost;Zaplaceno;Základ;DPH;Celkem;Měna;Stav;DUZP';
    const rows = invoices.map(i => radekCsv([
      ...[i.number, i.client_name, i.client_ico].map(bezVzorce),
      i.issue_date?.toISOString?.()?.slice(0,10) || '',
      i.due_date?.toISOString?.()?.slice(0,10)   || '',
      i.paid_date?.toISOString?.()?.slice(0,10)  || '',
      String(i.amount||0).replace('.',','),
      String(i.vat_amount||0).replace('.',','),
      String(i.total_amount||0).replace('.',','),
      ...[i.currency, i.status].map(bezVzorce),
      jenDatum(i.taxable_date) ?? jenDatum(i.issue_date) ?? '',
    ])).join('\n');
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="vydane-faktury.csv"');
    return reply.send('﻿' + header + '\n' + rows);
  });

  fastify.get('/ucetnictvi/prijate-faktury/export.csv', async (request, reply) => {
    const invoices = await sql`SELECT * FROM accounting_invoices WHERE type='received' AND ${vRozsahu(sql, request.user, sql`shop_id`)} ORDER BY issue_date DESC`;
    const header = 'Číslo;Dodavatel;IČO;Přijato;Splatnost;Zaplaceno;Základ;DPH;Celkem;Měna;Stav;Interní číslo';
    const rows = invoices.map(i => radekCsv([
      ...[i.number, i.supplier, i.supplier_ico].map(bezVzorce),
      i.issue_date?.toISOString?.()?.slice(0,10) || '',
      i.due_date?.toISOString?.()?.slice(0,10)   || '',
      i.paid_date?.toISOString?.()?.slice(0,10)  || '',
      String(i.amount||0).replace('.',','),
      String(i.vat_amount||0).replace('.',','),
      String(i.total_amount||0).replace('.',','),
      ...[i.currency, i.status, i.internal_number].map(bezVzorce),
    ])).join('\n');
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="prijate-faktury.csv"');
    return reply.send('﻿' + header + '\n' + rows);
  });

  // U vyúčtování k odměně pletařky je stav úhrada: mění ho jen Odměny a banka.
  // Přiřazená faktura nejde stornovat, dokud u odměny je.
  fastify.post('/ucetnictvi/prijate-faktury/:id/stav', async (request, reply) => {
    const { status, redirect_to } = request.body || {};
    if (!STATUSES_RECEIVED.includes(status)) return reply.code(400).send('Neplatný stav');
    const chyba = await sql.begin(async (tx) => {
      const [ted] = await tx`SELECT id FROM accounting_invoices WHERE id = ${request.params.id} AND type = 'received' FOR UPDATE`;
      const vazba = ted ? await vazbaFaktury(tx, ted.id) : null;
      if (vazba === 'nas' || (vazba && status === 'Storno')) return KODY_DOKLADU_ODMENY[vazba];
      const updates = [tx`status = ${status}`, tx`modified_at = NOW()`];
      if (status === 'Zaplacena') updates.push(tx`paid_date = CURRENT_DATE`);
      // Jen přijatá: podle id by šlo přepnout i vydanou nebo zálohovku.
      await tx`UPDATE accounting_invoices SET ${updates.reduce((a, b) => tx`${a}, ${b}`)} WHERE id = ${request.params.id} AND type = 'received'`;
      return null;
    });
    if (chyba) return reply.redirect(`/ucetnictvi/prijate-faktury/${request.params.id}?error=${chyba}`);
    return reply.redirect(bezpecnyNavrat(redirect_to, `/ucetnictvi/prijate-faktury/${request.params.id}`));
  });

  // ── POHODA XML export ─────────────────────────────────────────
  //
  // Vydané i přijaté faktury jedou stejnou cestou – liší se jen typem dokladu,
  // předkontací a jménem souboru. Storno doklady do účetnictví nepatří,
  // proto se do balíčku nedostanou ani při exportu „všeho“.
  async function exportPohodaInvoices(request, reply, { type, filename, note }) {
    const ids = [].concat(request.body?.ids || []).map(String).filter(Boolean);
    // Omezený na e-shopy exportuje jen doklady svých e-shopů (src/rozsah-eshopu.js).
    const vidi = vRozsahu(sql, request.user, sql`shop_id`);
    // Dobropisy (opravné daňové doklady, migrace 100) jdou s vydanými, s číslem
    // opravované faktury pro párový symbol (src/pohoda.js).
    const typy = type === 'issued' ? ['issued', 'dobropis'] : [type];
    const sloupce = sql`*, (SELECT o.number FROM accounting_invoices o WHERE o.id = accounting_invoices.opravuje_invoice_id) AS opravuje_number,
      (SELECT o.doklad_k_platbe FROM accounting_invoices o WHERE o.id = accounting_invoices.opravuje_invoice_id) AS opravuje_platbu`;
    const invoices = ids.length > 0
      ? await sql`SELECT ${sloupce} FROM accounting_invoices WHERE type = ANY(${typy}) AND id = ANY(${ids}) AND status <> 'Storno' AND ${vidi} ORDER BY issue_date DESC`
      : await sql`SELECT ${sloupce} FROM accounting_invoices WHERE type = ANY(${typy}) AND status <> 'Storno' AND ${vidi} ORDER BY issue_date DESC`;

    const plain = txt => reply.code(400).type('text/plain; charset=utf-8').send(txt);

    if (invoices.length === 0) {
      return plain('Není co exportovat – vybrané faktury jsou ve stavu Storno nebo žádné neexistují.');
    }

    const issuer = await getIssuer(sql);
    if (!issuer.ico) {
      return plain('Chybí IČO firmy – POHODA bez něj nepozná účetní jednotku. Doplňte jej v Nastavení firmy na záložce Základní údaje.');
    }

    // Položky jedním dotazem – přijaté faktury je většinou nemají a i tak
    // se do balíčku vejdou jako jeden souhrnný řádek.
    const invoiceIds = invoices.map(i => i.id);
    const items = await sql`
      SELECT * FROM accounting_invoice_items WHERE invoice_id = ANY(${invoiceIds}) ORDER BY id
    `;
    const byInvoice = new Map();
    for (const it of items) {
      if (!byInvoice.has(it.invoice_id)) byInvoice.set(it.invoice_id, []);
      byInvoice.get(it.invoice_id).push(it);
    }

    // Doklad bez zkratek z POHODY je převezme z posledního dokladu téhož partnera.
    const historie = invoices.some(inv => !inv.pohoda_predkontace) ? await historiePredkontaci(sql, type) : [];
    const vzor = inv => (inv.pohoda_predkontace ? null : najdiVzor(inv, historie));

    const xml = buildPohodaXml(
      invoices.map(inv => ({ ...inv, _items: byInvoice.get(inv.id) || [], _vzor: vzor(inv) })),
      {
        ico:                 issuer.ico,
        predkontaceReceived: issuer.pohoda_predkontace_prijate || '',
        predkontaceNoVat:    issuer.pohoda_predkontace_repre   || '',
        predkontaceIssued:   issuer.pohoda_predkontace_vydane  || '',
        predkontaceAdvance:  issuer.pohoda_predkontace_zalohy  || '',
        note,
      },
    );

    // Datum exportu drží seznam, aby bylo poznat, co už účetní jednou dostala
    await sql`UPDATE accounting_invoices SET pohoda_exported_at = NOW() WHERE id = ANY(${invoiceIds})`;

    reply.header('Content-Type', 'application/xml; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    return reply.send(xml);
  }

  fastify.post('/ucetnictvi/vydane-faktury/pohoda-xml', (request, reply) =>
    exportPohodaInvoices(request, reply, {
      type: 'issued',
      filename: 'pohoda-vydane-faktury.xml',
      note: 'Vydané faktury z one.seil.space',
    }));

  fastify.post('/ucetnictvi/prijate-faktury/pohoda-xml', (request, reply) =>
    exportPohodaInvoices(request, reply, {
      type: 'received',
      filename: 'pohoda-prijate-faktury.xml',
      note: 'Přijaté faktury z one.seil.space',
    }));

  // Šablony opakovaných faktur se přestěhovaly do projektu (záložka Fakturace,
  // src/routes/projects.js). Stará adresa z menu a záložek prohlížeče vede na
  // přehled šablon, kde jsou i ty, které ještě nemají projekt.
  fastify.get('/ucetnictvi/sablony-faktur', async (request, reply) => reply.redirect('/projekty/sablony', 301));
}
