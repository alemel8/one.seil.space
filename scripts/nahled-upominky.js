/**
 * Náhled upomínek: upomínka k jedné faktuře a souhrnná upomínka za tři
 * faktury téhož klienta, na zadanou adresu s předmětem „NÁHLED – …“.
 *
 *   node scripts/nahled-upominky.js <adresa> [--stupen 1|2|3] [--vydavatel <soubor.json>] [--soubory <adresář>] [--neodesilat]
 *
 * Faktury jsou smyšlené (Ukázkový klient s.r.o.), texty, vzhled, PDF
 * v příloze i odesílatel jsou ty ostré: e-mail skládá upominkaFaktury()
 * a souhrnnaUpominka() v src/email.js stejně jako odeslání z One SEIL.
 * Údaje firmy (účet, IBAN, název) se čtou z company_settings v DATABASE_URL
 * v transakci READ ONLY, nebo z JSON souboru (--vydavatel), pak skript
 * databázi nepotřebuje. Skrytá kopie (INVOICE_BCC) se u náhledu vypíná.
 * Bez --stupen má jedna faktura stupeň 2 (výchozí na detailu faktury)
 * a souhrnná stupeň podle dní po splatnosti jako hromadné odeslání.
 *
 * --soubory uloží HTML obou e-mailů a PDF faktur, --neodesilat nic nepošle.
 */

import './lib/load-env.js';   // musí být první – plní process.env z .env
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

process.env.INVOICE_BCC = '';

const args = process.argv.slice(2);
const volba = (jmeno) => { const i = args.indexOf(jmeno); return i >= 0 ? args.splice(i, 2)[1] : null; };
const prepinac = (jmeno) => { const i = args.indexOf(jmeno); if (i >= 0) args.splice(i, 1); return i >= 0; };
const adresar = volba('--soubory');
const souborVydavatele = volba('--vydavatel');
const stupen = volba('--stupen');
const neodesilat = prepinac('--neodesilat');
const [adresa] = args;

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adresa ?? '') || (stupen && !/^[123]$/.test(stupen))) {
  console.error('Použití: node scripts/nahled-upominky.js <adresa> [--stupen 1|2|3] [--vydavatel <soubor.json>] [--soubory <adresář>] [--neodesilat]');
  process.exit(1);
}

const { upominkaFaktury, souhrnnaUpominka, sendReminderEmail, sendSouhrnnaUpominka } = await import('../src/email.js');
const { renderInvoicePdf, closeBrowser } = await import('../src/pdf.js');
const { calcVatSummary, stupenPodleDni } = await import('../src/routes/invoices.js');
const { prazskeDatum, pridejDny } = await import('../src/prazsky-cas.js');
const { paymentVs } = await import('../src/series-format.js');

async function nactiVydavatele() {
  if (souborVydavatele) return JSON.parse(readFileSync(souborVydavatele, 'utf8'));
  const sql = postgres(process.env.DATABASE_URL, {
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false, max: 1,
  });
  try {
    return await sql.begin('READ ONLY', async tx => (await tx`SELECT * FROM company_settings LIMIT 1`)[0] ?? {});
  } finally {
    await sql.end();
  }
}

const dnes = prazskeDatum(new Date());
const den = (posun) => new Date(`${pridejDny(dnes, posun)}T00:00:00`);

/** Smyšlená vydaná faktura po splatnosti s jednou položkou (základ + 21 % DPH). */
function faktura(cislo, nazev, zaklad, vystavenaPred, splatnaPred) {
  const dph = Math.round(zaklad * 21) / 100;
  const invoice = {
    id: `nahled-${cislo}`, type: 'issued', status: 'Po splatnosti', number: cislo,
    client_name: 'Ukázkový klient s.r.o.', client_ico: '12345678', client_dic: 'CZ12345678',
    client_address: 'Ukázková 1, 110 00 Praha 1', currency: 'CZK',
    issue_date: den(-vystavenaPred), taxable_date: den(-vystavenaPred), due_date: den(-splatnaPred),
    amount: zaklad, vat_amount: dph, total_amount: zaklad + dph, notes: '', shop_id: null, order_id: null,
  };
  const items = [{ name: nazev, quantity: 1, unit: 'ks', price_per_unit: zaklad, vat_rate: 21, amount: zaklad, vat_amount: dph, total: zaklad + dph }];
  return { invoice, items, daysOverdue: splatnaPred };
}

try {
  const issuer = await nactiVydavatele();
  const platba = { bankAccount: issuer.bank_account || '', iban: issuer.iban || '' };
  console.log(`Odesílatel: ${issuer.name || '– (chybí název firmy)'}, účet ${platba.bankAccount || '–'}, IBAN ${platba.iban || '–'}`);

  const sPdf = async ({ invoice, items, daysOverdue }) => ({
    invoice, daysOverdue, variableSymbol: paymentVs(invoice),
    pdfBuffer: await renderInvoicePdf({ invoice, items, issuer, vatSummary: calcVatSummary(items), brand: null, vs: paymentVs(invoice) }),
  });

  // 1) Upomínka k jedné faktuře, jak ji pošle detail faktury.
  const jedna = await sPdf(faktura('21269901', 'Správa IT, listopad 2026', 10000, 44, 30));
  const stupenJedne = stupen ? Number(stupen) : 2;
  const prvni = upominkaFaktury({ invoice: jedna.invoice, issuer, brand: null, pdfBuffer: jedna.pdfBuffer,
    level: stupenJedne, daysOverdue: jedna.daysOverdue, paymentDetails: { ...platba, variableSymbol: jedna.variableSymbol } });

  // 2) Souhrnná upomínka za tři faktury téhož klienta (hromadné odeslání).
  const tri = [
    await sPdf(faktura('21269902', 'Správa IT, říjen 2026', 10000, 34, 20)),
    await sPdf(faktura('21269903', 'Licence a hosting, listopad 2026', 5000, 24, 10)),
    await sPdf(faktura('21269904', 'Servisní zásah 3. 12. 2026', 2000, 13, 6)),
  ];
  const stupenSouhrnne = stupen ? Number(stupen) : Math.max(...tri.map(f => stupenPodleDni(f.daysOverdue)));
  const druha = souhrnnaUpominka({ faktury: tri, issuer, brand: null, level: stupenSouhrnne, paymentDetails: platba });

  console.log(`1) ${prvni.subject} (stupeň ${stupenJedne}, ${jedna.daysOverdue} dní po splatnosti)`);
  console.log(`2) ${druha.subject} (stupeň ${stupenSouhrnne}, ${tri.length} faktury, ${tri.map(f => `${f.daysOverdue} dní`).join(', ')})`);

  if (adresar) {
    mkdirSync(adresar, { recursive: true });
    writeFileSync(path.join(adresar, 'upominka-jedna.html'), prvni.html);
    writeFileSync(path.join(adresar, 'upominka-souhrnna.html'), druha.html);
    for (const f of [jedna, ...tri]) writeFileSync(path.join(adresar, `faktura-${f.invoice.number}.pdf`), f.pdfBuffer);
    console.log(`Uloženo do ${adresar}`);
  }

  if (!neodesilat) {
    await sendReminderEmail({ invoice: jedna.invoice, issuer, brand: null, email: adresa, pdfBuffer: jedna.pdfBuffer,
      level: stupenJedne, daysOverdue: jedna.daysOverdue, paymentDetails: { ...platba, variableSymbol: jedna.variableSymbol },
      predmet: `NÁHLED – ${prvni.subject}` });
    await sendSouhrnnaUpominka({ faktury: tri, issuer, brand: null, email: adresa, level: stupenSouhrnne,
      paymentDetails: platba, predmet: `NÁHLED – ${druha.subject}` });
    console.log(`Odesláno na ${adresa}.`);
  }
} finally {
  await closeBrowser();   // Chromium pro PDF by jinak držel proces naživu
}
