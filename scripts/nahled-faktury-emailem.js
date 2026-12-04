/**
 * Náhled e-mailu s fakturou ze šablony – přesně to, co klient dostane, jen
 * na jinou adresu a s předmětem „NÁHLED – …“.
 *
 *   node scripts/nahled-faktury-emailem.js <id šablony> <adresa> [YYYY-MM-DD] [--soubory <adresář>] [--neodesilat]
 *
 * Sestaví fakturu, kterou by šablona vystavila v zadaný den (výchozí dnes),
 * stejnou cestou jako generátor (nahledZeSablony v src/recurring.js) a e-mail
 * stejnou cestou jako ostré odeslání (pripravEmailFaktury v
 * src/routes/invoices.js). Číslo je jen nahlédnuté, z řady se nespotřebuje;
 * databázi čte v transakci READ ONLY, nic nezapisuje. Skrytá kopie
 * (INVOICE_BCC) se u náhledu vypíná, ať se do účtárny nedostane faktura,
 * která neexistuje.
 *
 * --soubory uloží PDF a HTML e-mailu do adresáře, --neodesilat nic nepošle.
 */

import './lib/load-env.js';   // musí být první – plní process.env z .env
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

process.env.INVOICE_BCC = '';

const args = process.argv.slice(2);
const volba = (jmeno) => { const i = args.indexOf(jmeno); return i >= 0 ? args.splice(i, 2)[1] : null; };
const prepinac = (jmeno) => { const i = args.indexOf(jmeno); if (i >= 0) args.splice(i, 1); return i >= 0; };
const adresar = volba('--soubory');
const neodesilat = prepinac('--neodesilat');
const [idSablony, adresa, den] = args;

if (!/^\d+$/.test(idSablony ?? '') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adresa ?? '') || (den && !/^\d{4}-\d{2}-\d{2}$/.test(den))) {
  console.error('Použití: node scripts/nahled-faktury-emailem.js <id šablony> <adresa> [YYYY-MM-DD] [--soubory <adresář>] [--neodesilat]');
  process.exit(1);
}

// Poledne UTC je v Praze týž den – datum vystavení sedí s tím, co zadal člověk.
const now = den ? new Date(`${den}T11:00:00Z`) : new Date();

const { nahledZeSablony } = await import('../src/recurring.js');
const { pripravEmailFaktury } = await import('../src/routes/invoices.js');
const { sendInvoiceEmail, firemniEmailFaktury, invoiceSummaryRows } = await import('../src/email.js');
const { zobrazeniUhrady } = await import('../src/danovy-doklad.js');
const { closeBrowser } = await import('../src/pdf.js');

const sql = postgres(process.env.DATABASE_URL, {
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 2,
});

try {
  const zprava = await sql.begin('READ ONLY', async tx => {
    const [sablona] = await tx`SELECT * FROM recurring_invoices WHERE id = ${Number(idSablony)}`;
    if (!sablona) throw new Error(`Šablona ${idSablony} neexistuje`);
    const { invoice, items } = await nahledZeSablony(tx, sablona, { now });
    return pripravEmailFaktury(tx, invoice, adresa, items);
  });
  const { invoice } = zprava;
  zprava.subject = `NÁHLED – ${zprava.subject}`;

  console.log(`Faktura ${invoice.number}, vystavení ${invoice.issue_date.toISOString().slice(0, 10)}, splatnost ${invoice.due_date.toISOString().slice(0, 10)}`);
  console.log(`  ${invoice.client_name} (IČO ${invoice.client_ico}), celkem ${invoice.total_amount} ${invoice.currency}`);
  console.log(`  klientovi by šla na: ${invoice.client_email || '– (chybí, faktura by se jen vystavila)'}`);
  console.log(`  náhled jde na: ${adresa}, předmět: ${zprava.subject}`);

  if (adresar) {
    mkdirSync(adresar, { recursive: true });
    writeFileSync(path.join(adresar, `faktura-${invoice.number}.pdf`), zprava.pdfBuffer);
    if (!zprava.brand) {
      const summary = invoiceSummaryRows(invoice, zobrazeniUhrady({ invoice, paymentMethod: zprava.paymentMethod }));
      const { html, from, replyTo } = firemniEmailFaktury({ ...zprava, payment: zprava.paymentDetails, summary });
      writeFileSync(path.join(adresar, 'email.html'), html);
      console.log(`  odesílatel: ${from}, odpovědi na: ${replyTo ?? '–'}`);
    }
    console.log(`  uloženo do ${adresar}`);
  }

  if (!neodesilat) {
    await sendInvoiceEmail(zprava);
    console.log('Odesláno.');
  }
} finally {
  await closeBrowser();   // Chromium pro PDF by jinak držel proces naživu
  await sql.end();
}
