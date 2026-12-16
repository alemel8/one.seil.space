/**
 * Náhled potvrzení přijaté platby převodem – přesně to, co zákazník dostane
 * (src/potvrzeni-platby.js), jen na jinou adresu a s předmětem „NÁHLED – …“.
 *
 *   node scripts/nahled-potvrzeni-platby.js <číslo objednávky> <adresa> [--soubory <adresář>] [--neodesilat]
 *
 * E-mail skládá pripravPotvrzeniPlatby(), stejně jako ostré odeslání.
 * Databázi čte v transakci READ ONLY, nic nezapisuje (ani do deníku
 * potvrzeni_plateb, takže automat pak potvrzení pošle normálně). Skrytá
 * kopie zákaznické pošty (EMAIL_BCC) se u náhledu vypíná a náhled nenese
 * klíč idempotence ostrého e-mailu. Vypíše i to, jestli by automat
 * potvrzení teď poslal.
 *
 * Objednávka nemusí být zaplacená: bez zaplacené zálohovky náhled vezme
 * poslední zálohovku a den úhrady nahradí dneškem.
 *
 * --soubory uloží HTML e-mailu do adresáře, --neodesilat nic nepošle.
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
  console.error('Použití: node scripts/nahled-potvrzeni-platby.js <číslo objednávky> <adresa> [--soubory <adresář>] [--neodesilat]');
  process.exit(1);
}

const { pripravPotvrzeniPlatby, najdiKPotvrzeniPlatby, nactiPotvrzeniPlatby, popisPotvrzeniPlatby } = await import('../src/potvrzeni-platby.js');
const { pokrytiZalohove } = await import('../src/zaplaceni-zalohove.js');
const { potvrzeniPlatby, sendPaymentReceivedEmail } = await import('../src/email.js');
const { brandSender, brandReplyTo } = await import('../src/brand.js');
const { ceskeDatum, prazskeDatum } = await import('../src/prazsky-cas.js');
const { closeAll } = await import('../src/db.js');

const sql = postgres(process.env.DATABASE_URL, {
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 2,
});

try {
  const { zprava, automat, pokryti, zaznam, shop } = await sql.begin('READ ONLY', async tx => {
    const objednavky = await tx`SELECT id, shop_id FROM shop_orders WHERE order_number = ${cisloObjednavky}`;
    if (objednavky.length !== 1) throw new Error(`Objednávek s číslem ${cisloObjednavky}: ${objednavky.length}`);
    const [o] = objednavky;
    // Přednost má zaplacená zálohovka, stejně jako u automatu.
    const [proforma] = await tx`
      SELECT id, total_amount, currency FROM accounting_invoices
       WHERE order_id = ${o.id} AND type = 'proforma'
       ORDER BY (status = 'Zaplacena') DESC, created_at DESC LIMIT 1`;
    if (!proforma) throw new Error(`Objednávka ${cisloObjednavky} nemá zálohovou fakturu`);
    const [kandidat] = await najdiKPotvrzeniPlatby(tx, { orderId: o.id });
    const [s] = await tx`SELECT slug, potvrzeni_platby, potvrzeni_platby_od FROM shops WHERE id = ${o.shop_id}`;
    return {
      zprava: await pripravPotvrzeniPlatby(tx, o.id, proforma.id),
      automat: kandidat ?? null,
      pokryti: await pokrytiZalohove(tx, proforma),
      zaznam: await nactiPotvrzeniPlatby(tx, o.id),
      shop: s,
    };
  });
  const { order, proforma, brand } = zprava;
  // Nezaplacená objednávka: náhled ukáže dnešní den připsání.
  if (!zprava.denPlatby) zprava.denPlatby = prazskeDatum(new Date());
  const { subject, html } = potvrzeniPlatby(zprava);
  const popis = popisPotvrzeniPlatby({ order, potvrzeni: zaznam });

  console.log(`Objednávka #${order.order_number} (${brand.name}), stav ${order.status}, ${order.payment_method}`);
  console.log(`  zálohovka ${proforma.number}, ${proforma.status}, ${proforma.total_amount} ${proforma.currency}, den úhrady ${ceskeDatum(proforma.paid_date) || '–'}`);
  console.log(`  platby pokryly ${pokryti.zaplaceno} z ${pokryti.castka}${pokryti.bezPohybu ? ' (bez spárovaného pohybu, ruční stav)' : ''}: ${pokryti.pokryto ? 'pokryto' : 'nedoplatek'}`);
  console.log(`  přepínač e-shopu ${shop.slug}: ${shop.potvrzeni_platby ? `zapnutý od ${shop.potvrzeni_platby_od?.toISOString?.() ?? '–'}` : 'vypnutý'}`);
  console.log(`  deník: ${popis?.text ?? (zaznam ? `${zaznam.stav}, pokus ${zaznam.pokusu}` : 'bez záznamu')}`);
  console.log(`  zákazníkovi by šlo na: ${zprava.email}, připsáno ${ceskeDatum(zprava.denPlatby)}`);
  console.log(`  automat by ho teď ${automat ? (pokryti.pokryto ? 'poslal' : 'neposlal: nedoplatek, obsluha dostane push') : 'neposlal (nesplňuje podmínky, nebo už odešlo či čeká na další pokus)'}`);
  console.log(`  odesílatel: ${brandSender(brand)}, odpovědi na: ${brandReplyTo(brand) ?? '–'}`);
  console.log(`  náhled jde na: ${adresa}, předmět: NÁHLED – ${subject}`);

  if (adresar) {
    mkdirSync(adresar, { recursive: true });
    writeFileSync(path.join(adresar, 'potvrzeni-platby.html'), html);
    console.log(`  uloženo do ${adresar}`);
  }

  if (!neodesilat) {
    // Náhled nesmí odejít zákazníkovi: adresa se přepisuje tady, ne v zprava.order.
    // Bez klíče idempotence, ten patří jen ostrému e-mailu.
    await sendPaymentReceivedEmail({ ...zprava, email: adresa, subject: `NÁHLED – ${subject}` });
    console.log('Odesláno.');
  }
} finally {
  await sql.end();
  await closeAll();   // značka e-shopu se čte přes sdílený pool (src/brand.js)
}
