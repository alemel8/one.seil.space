/**
 * Náhled připomínky platby převodem – přesně to, co zákazník dostane
 * (src/pripominka-platby.js), jen na jinou adresu a s předmětem „NÁHLED – …“.
 *
 *   node scripts/nahled-pripominky-platby.js <číslo objednávky> <adresa> [--soubory <adresář>] [--neodesilat]
 *
 * E-mail i zálohovku v příloze skládá pripravPripominku(), stejně jako ostré
 * odeslání. Databázi čte v transakci READ ONLY, nic nezapisuje (ani do
 * historie zálohovky, takže automat pak připomínku pošle normálně). Skrytá
 * kopie zákaznické pošty (EMAIL_BCC) se u náhledu vypíná.
 *
 * --soubory uloží PDF a HTML e-mailu do adresáře, --neodesilat nic nepošle.
 */

import './lib/load-env.js';   // musí být první – plní process.env z .env
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

process.env.EMAIL_BCC = '';

const args = process.argv.slice(2);
const volba = (jmeno) => { const i = args.indexOf(jmeno); return i >= 0 ? args.splice(i, 2)[1] : null; };
const prepinac = (jmeno) => { const i = args.indexOf(jmeno); if (i >= 0) args.splice(i, 1); return i >= 0; };
const adresar = volba('--soubory');
const neodesilat = prepinac('--neodesilat');
const [cisloObjednavky, adresa] = args;

if (!cisloObjednavky || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adresa ?? '')) {
  console.error('Použití: node scripts/nahled-pripominky-platby.js <číslo objednávky> <adresa> [--soubory <adresář>] [--neodesilat]');
  process.exit(1);
}

const { pripravPripominku, najdiKPripomenuti, denPripominky } = await import('../src/pripominka-platby.js');
const { pripominkaPlatby, sendPaymentReminderEmail } = await import('../src/email.js');
const { brandSender, brandReplyTo } = await import('../src/brand.js');
const { ceskeDatum } = await import('../src/prazsky-cas.js');
const { closeBrowser } = await import('../src/pdf.js');

const sql = postgres(process.env.DATABASE_URL, {
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 2,
});

try {
  const { zprava, automat } = await sql.begin('READ ONLY', async tx => {
    const objednavky = await tx`SELECT id FROM shop_orders WHERE order_number = ${cisloObjednavky}`;
    if (objednavky.length !== 1) throw new Error(`Objednávek s číslem ${cisloObjednavky}: ${objednavky.length}`);
    const [proforma] = await tx`
      SELECT id FROM accounting_invoices WHERE order_id = ${objednavky[0].id} AND type = 'proforma' LIMIT 1`;
    if (!proforma) throw new Error(`Objednávka ${cisloObjednavky} nemá zálohovou fakturu`);
    const kandidati = await najdiKPripomenuti(tx);
    return {
      zprava: await pripravPripominku(tx, proforma.id),
      automat: kandidati.find(k => k.id === proforma.id) ?? null,
    };
  });
  const { order, proforma, brand } = zprava;
  const { subject, html } = pripominkaPlatby(zprava);

  console.log(`Objednávka #${order.order_number} (${brand.name}), stav ${order.status}, ${order.payment_method}`);
  console.log(`  zálohovka ${proforma.number}, ${proforma.status}, ${proforma.total_amount} ${proforma.currency}, vystavena ${ceskeDatum(proforma.issue_date)}, splatnost ${ceskeDatum(proforma.due_date)}`);
  console.log(`  VS ${zprava.paymentDetails.variableSymbol}, účet ${zprava.paymentDetails.bankAccount}`);
  console.log(`  zákazníkovi by šla na: ${zprava.email}, od ${ceskeDatum(denPripominky(proforma.issue_date))} 9:00`);
  console.log(`  automat by ji teď ${automat ? `poslal (banka čerstvá: ${automat.banka_cerstva ? 'ano' : 'ne'}, nespárovaná platba se stejnou částkou: ${automat.mozna_zaplaceno ? 'ano' : 'ne'})` : 'neposlal (nesplňuje podmínky nebo už odešla)'}`);
  console.log(`  odesílatel: ${brandSender(brand)}, odpovědi na: ${brandReplyTo(brand) ?? '–'}`);
  console.log(`  náhled jde na: ${adresa}, předmět: NÁHLED – ${subject}`);

  if (adresar) {
    mkdirSync(adresar, { recursive: true });
    writeFileSync(path.join(adresar, `zalohova-faktura-${proforma.number}.pdf`), zprava.pdfBuffer);
    writeFileSync(path.join(adresar, 'pripominka.html'), html);
    console.log(`  uloženo do ${adresar}`);
  }

  if (!neodesilat) {
    // Náhled nesmí odejít zákazníkovi: adresa se přepisuje tady, ne v zprava.order.
    await sendPaymentReminderEmail({ ...zprava, email: adresa, subject: `NÁHLED – ${subject}` });
    console.log('Odesláno.');
  }
} finally {
  await closeBrowser();   // Chromium pro PDF by jinak držel proces naživu
  await sql.end();
}
