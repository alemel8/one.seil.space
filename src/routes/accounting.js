import { getDb, generateId } from '../db.js';
import { PRESETY_PREHLEDU, dataFinancnihoPrehledu } from '../prehled-domu.js';
import { prazskeDatum } from '../prazsky-cas.js';
import { bezVzorce, radekCsv } from '../csv.js';
import { parametr, strankovani } from '../strankovani.js';
import { bezpecnyNavrat } from '../navrat.js';
import { rozsahEshopu, vidiEshop, vRozsahu } from '../rozsah-eshopu.js';
import { posledniZalohova } from '../expedice.js';
import { stavPrehleduSql } from '../stav-prehledu.js';
import { pripojPohybKZaplaceneFakture, ulozPohyby, vyberDokladKPlatbe, zaplatDokladPohybem } from '../banka.js';
import { doplnHistorii, HISTORIE_OD, stahniZFio, stavFio, tokenyFio } from '../fio-banka.js';
import { hodnotaParu, NAVRH_OD, navrhLikvidace, pohybyKDokladu, prectiPary, provedLikvidaci } from '../zpetna-likvidace.js';
import { balikPoPripojeniPohybu } from '../balik-po-zaplaceni.js';
import { potvrzeniPoPripojeniPohybu } from '../potvrzeni-platby.js';
import { nesediSOdmenou, odpojPlatbuOdFaktury } from '../pletarky-odmeny.js';
import { zrusenaOdmenaSql } from '../doklad-odmeny.js';
import { jeVerejneId } from '../verejne-id.js';

// Pozn: vydané a přijaté faktury jsou v src/routes/invoices.js
// Tento soubor spravuje bankovní záznamy, manuální položky, webhook banky
// a ruční spuštění stahování z Fio API (src/fio-banka.js)

const PO_SPLATNOSTI_NA_PREHLEDU = 10;

// Párování a zaplacení dokladu sdílí s webhookem a stahováním z Fio src/banka.js.
export { vyberDokladKPlatbe, zaplatDokladPohybem };

/**
 * Aktivní bankovní účty pro přepínač na stránce Banka, podle id. První je
 * výchozí: na něj vede /ucetnictvi/banka bez ?ucet= a do něj zapisuje webhook.
 * Když žádný není, založí se hlavní účet jako dřív.
 */
export async function aktivniUcty(sql) {
  const ucty = await sql`
    SELECT id, name, account_number, currency FROM accounting_bank_accounts
    WHERE active = TRUE ORDER BY id
  `;
  if (ucty.length) return ucty;
  return sql`
    INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
    VALUES ('Hlavní účet', 'Fio banka', '2800828200/2010', 'CZK')
    RETURNING id, name, account_number, currency
  `;
}

/** Účet z ?ucet= nebo z formuláře; neznámý nebo neaktivní znamená výchozí. */
export const vybranyUcet = (ucty, hodnota) => ucty.find(u => String(u.id) === String(hodnota ?? '')) ?? ucty[0];

/** Adresa seznamu účtu: výchozí účet bez parametru, ať staré odkazy vedou tamtéž. */
export const adresaUctu = (ucty, ucet) => (ucet.id === ucty[0].id ? '/ucetnictvi/banka' : `/ucetnictvi/banka?ucet=${ucet.id}`);

/** Návrat z párování, když platba nesedí s odměnou pletařky (public_id): stránka k ní ukáže views/includes/nesedi-odmena.ejs. */
function sOdmenou(navrat, odmena) {
  const url = new URL(navrat, 'http://seznam.invalid');
  url.searchParams.set('nesedi', odmena);
  return url.pathname + url.search;
}

export default async function accountingRoutes(fastify) {
  const sql = getDb();

  // ── Banka ──────────────────────────────────────────────────

  fastify.get('/ucetnictvi/banka', async (request, reply) => {
    const ucty = await aktivniUcty(sql);
    const ucet = vybranyUcet(ucty, parametr(request.query.ucet));

    const q          = parametr(request.query.q);
    const typeFilter = parametr(request.query.type);
    // Zlikvidovaný pohyb = přiřazený k faktuře, účtence nebo internímu dokladu.
    const likvidace  = ['ano', 'ne'].includes(parametr(request.query.likvidace)) ? parametr(request.query.likvidace) : '';

    const conditions = [sql`t.bank_account_id = ${ucet.id}`];
    if (q) conditions.push(sql`(t.counterparty_name ILIKE ${'%'+q+'%'} OR t.message ILIKE ${'%'+q+'%'} OR t.variable_symbol ILIKE ${'%'+q+'%'})`);
    if (typeFilter) conditions.push(sql`t.type = ${typeFilter}`);
    if (likvidace === 'ano') conditions.push(sql`(t.matched_invoice_id IS NOT NULL OR t.matched_receipt_id IS NOT NULL OR t.matched_interni_doklad_id IS NOT NULL)`);
    if (likvidace === 'ne') conditions.push(sql`t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL`);
    const where = sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`;

    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM accounting_bank_transactions t ${where}`;
    // Pohybů je víc než dokladů a procházejí se po řadě podle data, proto 50 na stránku.
    const strany = strankovani({ cesta: '/ucetnictvi/banka', query: request.query, celkem: count, naStranku: 50, zachovat: ['ucet', 'q', 'type', 'likvidace'] });
    const transactions = await sql`
      SELECT t.*,
             i.number AS matched_invoice_number,
             i.type   AS matched_invoice_type,
             d.cislo  AS interni_doklad_cislo,
             d.public_id AS interni_doklad_public_id,
             odm.cislo     AS odmena_cislo,
             odm.public_id AS odmena_public_id
      FROM accounting_bank_transactions t
      LEFT JOIN accounting_invoices i ON t.matched_invoice_id = i.id
      LEFT JOIN pletarky_odmeny odm ON odm.receipt_id = t.matched_receipt_id AND odm.druh = 'doklad'
      LEFT JOIN interni_doklady d ON d.id = t.matched_interni_doklad_id
      ${where}
      ORDER BY t.transaction_date DESC, t.id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;

    // Výsledek ručního „Stáhnout z Fio“ (POST níž) jde přes adresu, ať po
    // obnovení stránky nestahuje znovu.
    const fioVysledek = ['ok', 'pockat', 'chyba'].includes(request.query.fio) ? {
      stav: request.query.fio,
      nove: Math.max(0, parseInt(request.query.nove, 10) || 0),
      sparovano: Math.max(0, parseInt(request.query.sparovano, 10) || 0),
      dodatecne: Math.max(0, parseInt(request.query.dodatecne, 10) || 0),
      interni: Math.max(0, parseInt(request.query.interni, 10) || 0),
      odmeny: Math.max(0, parseInt(request.query.odmeny, 10) || 0),
    } : null;

    // Výsledek „Doplnit starší pohyby“ (POST níž), stejně přes adresu.
    const historie = ['ok', 'odemknout', 'pockat', 'chyba'].includes(request.query.historie) ? {
      stav: request.query.historie,
      nove: Math.max(0, parseInt(request.query.nove, 10) || 0),
      od: /^\d{4}-\d{2}-\d{2}$/.test(String(request.query.od ?? '')) ? request.query.od : HISTORIE_OD,
      zprava: String(request.query.zprava ?? '').slice(0, 300),
    } : null;

    return reply.view('pages/accounting/bank.ejs', {
      pageTitle: 'Banka', currentPath: '/ucetnictvi/banka',
      user: request.user, transactions, total: count, strany,
      q, typeFilter, likvidace, fio: await stavFio(sql), fioVysledek, historie, HISTORIE_OD,
      ucty, ucet, adresaUctu: adresaUctu(ucty, ucet),
      nesediOdmena: jeVerejneId(parametr(request.query.nesedi)) ? parametr(request.query.nesedi) : null,
    }, { layout: 'layouts/base.ejs' });
  });

  // Ruční stažení z Fio, jinak běží samo každých 10 minut (src/fio-banka.js).
  fastify.post('/ucetnictvi/banka/fio', async (request, reply) => {
    if (!tokenyFio().length) return reply.redirect('/ucetnictvi/banka');
    // dodatecne: starší pohyby, ke kterým faktura přišla až po platbě (sparujNezlikvidovane).
    // interni: výplaty Zásilkovny zlikvidované interním dokladem (src/interni-doklady.js).
    // odmeny: platby spárované s Dokladem o odměně pletařky (sparujOdmeny).
    // Balík po zaplacení na pozadí jako u webhooku banky: s pomalým webem
    // e-shopu by požadavek čekal minuty a Cloudflare ho po 100 s utne.
    const { bezi, vysledky, dodatecne = 0, interni, odmeny = 0 } = await stahniZFio(sql, { log: request.log, poZaplaceni: { baliky: 'na-pozadi' } });
    let stav = 'ok', nove = 0, sparovano = 0;
    if (bezi || vysledky.some(v => v.preskoceno || v.prechodna)) stav = 'pockat';
    if (vysledky.some(v => v.chyba && !v.prechodna)) stav = 'chyba';
    for (const v of vysledky) { nove += v.imported || 0; sparovano += v.matched || 0; }
    const ucet = /^\d+$/.test(String(request.body?.ucet ?? '')) ? `&ucet=${request.body.ucet}` : '';
    const zalozeno = interni?.zalozeno?.length || 0;
    return reply.redirect(`/ucetnictvi/banka?fio=${stav}&nove=${nove}&sparovano=${sparovano}${dodatecne ? `&dodatecne=${dodatecne}` : ''}${zalozeno ? `&interni=${zalozeno}` : ''}${odmeny ? `&odmeny=${odmeny}` : ''}${ucet}`);
  });

  // Doplnění starších pohybů z Fio od zadaného dne (src/fio-banka.js,
  // doplnHistorii): jen uloží, nepáruje. Spáruje je návrh zpětné likvidace níž.
  fastify.post('/ucetnictvi/banka/fio-historie', async (request, reply) => {
    if (!tokenyFio().length) return reply.redirect('/ucetnictvi/banka');
    const zadano = String(request.body?.od ?? '');
    const od = /^\d{4}-\d{2}-\d{2}$/.test(zadano) && zadano >= '2000-01-01' ? zadano : HISTORIE_OD;
    const { bezi, vysledky } = await doplnHistorii(sql, { od, log: request.log, userId: request.user?.id ?? null });
    const nove = vysledky.reduce((a, v) => a + (v.imported || 0), 0);
    const chyby = vysledky.filter(v => v.chyba);
    let stav = 'ok';
    if (bezi) stav = 'pockat';
    else if (chyby.some(v => v.odemknout)) stav = 'odemknout';
    else if (chyby.length) stav = 'chyba';
    const zprava = stav === 'chyba' ? `&zprava=${encodeURIComponent(chyby[0].chyba)}` : '';
    return reply.redirect(`/ucetnictvi/banka?historie=${stav}&nove=${nove}&od=${od}${zprava}`);
  });

  // ── Zpětná likvidace: návrh pohyb ↔ doklad ke schválení ────────
  // Pravidla a co je předem nezaškrtnuté popisuje src/zpetna-likvidace.js.

  fastify.get('/ucetnictvi/banka/zpetna-likvidace', async (request, reply) => {
    const zadano = parametr(request.query.od);
    const od = /^\d{4}-\d{2}-\d{2}$/.test(zadano) ? zadano : NAVRH_OD;
    const { pary, nejasne } = await navrhLikvidace(sql, { od });
    const vysledek = request.query.hotovo === '1' ? {
      zaplaceno: Math.max(0, parseInt(request.query.zaplaceno, 10) || 0),
      pripojeno: Math.max(0, parseInt(request.query.pripojeno, 10) || 0),
      preskoceno: Math.max(0, parseInt(request.query.preskoceno, 10) || 0),
    } : null;
    return reply.view('pages/accounting/bank-zpetna-likvidace.ejs', {
      pageTitle: 'Zpětná likvidace', currentPath: '/ucetnictvi/banka',
      user: request.user, od, pary, nejasne, hodnotaParu, vysledek,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/banka/zpetna-likvidace', async (request, reply) => {
    const pary = prectiPary(request.body?.pary);
    const od = /^\d{4}-\d{2}-\d{2}$/.test(String(request.body?.od ?? '')) ? request.body.od : NAVRH_OD;
    // Balík po zaplacení na pozadí jako u tlačítka Stáhnout z Fio: každé podání
    // čeká na web e-shopu a Cloudflare by požadavek po 100 s utnul. Co běh
    // nestihne, vezme automat při dalším stažení z Fio (provedLikvidaci).
    const v = await provedLikvidaci(sql, {
      pary, userId: request.user?.id ?? null, log: request.log, poZaplaceni: { baliky: 'na-pozadi' },
    });
    return reply.redirect(`/ucetnictvi/banka/zpetna-likvidace?od=${od}&hotovo=1&zaplaceno=${v.zaplaceno}&pripojeno=${v.pripojeno}&preskoceno=${v.preskoceno}`);
  });

  fastify.post('/ucetnictvi/banka/vytvorit', async (request, reply) => {
    const b = request.body || {};
    // Do účtu, který je na stránce otevřený; měna podle účtu, když ji formulář nepošle.
    const ucet = vybranyUcet(await aktivniUcty(sql), b.bank_account_id);
    const bankAccountId = ucet.id;

    const amount = parseFloat(b.amount || 0);
    const type = (b.type === 'debit' || amount < 0) ? 'debit' : 'credit';

    await sql`
      INSERT INTO accounting_bank_transactions
        (bank_account_id, type, amount, currency, message, counterparty_name,
         variable_symbol, transaction_date, notes)
      VALUES (
        ${bankAccountId}, ${type}, ${Math.abs(amount)},
        ${b.currency || ucet.currency || 'CZK'}, ${b.description || ''},
        ${b.counterparty || ''},
        ${b.variable_symbol || ''},
        ${b.date || new Date().toISOString().split('T')[0]},
        ${b.notes || ''}
      )
    `;
    return reply.redirect(bezpecnyNavrat(b.redirect_to, '/ucetnictvi/banka'));
  });

  // Párování transakce s fakturou nebo účtenkou. K dokladu, který patří k odměně
  // pletařky, jde připojit jen platba, která na ni přesně sedí (nesediSOdmenou).
  fastify.post('/ucetnictvi/banka/:id/parovat', async (request, reply) => {
    const { document_type, document_id, invoice_id, redirect_to } = request.body || {};
    const txId = parseInt(request.params.id, 10);
    const navrat = bezpecnyNavrat(redirect_to, '/ucetnictvi/banka');

    // Backward-compat: starý formulář posílá invoice_id
    const docType = document_type || 'invoice';
    const docId   = document_id   || invoice_id;
    if (!docId) return reply.redirect(navrat);
    const uctenka = docType === 'receipt' ? parseInt(docId, 10) : null;
    const vysledek = await sql.begin(async (tx) => {
      // Pohyb, který mezitím zlikvidoval někdo jiný (otevřené okno na detailu
      // faktury, druhá karta), se nepřepisuje.
      const [pohyb] = await tx`
        SELECT type, amount, currency FROM accounting_bank_transactions
         WHERE id = ${txId} AND matched_invoice_id IS NULL AND matched_receipt_id IS NULL AND matched_interni_doklad_id IS NULL
         FOR UPDATE`;
      if (!pohyb) return { sparovano: false };
      const odmena = await nesediSOdmenou(tx, uctenka === null ? { invoiceId: docId } : { receiptId: uctenka }, pohyb);
      if (odmena) return { sparovano: false, odmena };

      if (uctenka !== null) {
        await tx`
          UPDATE accounting_bank_transactions
          SET matched_receipt_id = ${uctenka}, matched_invoice_id = NULL,
              matched_at = NOW(), matched_by = ${request.user.id}
          WHERE id = ${txId}
        `;
        await tx`
          UPDATE receipts
          SET status = 'Zaúčtována', bank_tx_id = ${txId}, updated_at = NOW()
          WHERE id = ${uctenka}
        `;
      } else {
        await tx`
          UPDATE accounting_bank_transactions
          SET matched_invoice_id = ${docId}, matched_receipt_id = NULL,
              matched_at = NOW(), matched_by = ${request.user.id}
          WHERE id = ${txId}
        `;
        // Zaplacená faktura dostane odkaz na pohyb, den úhrady se nemění.
        await pripojPohybKZaplaceneFakture(tx, { docId, txId });
        // Den úhrady = den pohybu na účtu, viz zaplatDokladPohybem()
        await zaplatDokladPohybem(tx, { docId, txId });
      }
      return { sparovano: true };
    });
    if (vysledek.odmena) return reply.redirect(sOdmenou(navrat, vysledek.odmena));

    if (vysledek.sparovano && uctenka === null) {
      // Zálohovka objednávky (i už zaplacená, které se pohyb jen přiřadil):
      // z nabídky hned konečná faktura, převod balík po zaplacení a potvrzení
      // přijaté platby (po commitu párování). Přiřazený pohyb automat i potvrzení
      // berou jako platbu zapsanou teď, okno Zlikvidovat bankou i Spárovat to
      // u takové zálohovky řeknou (balikPoPripojeniPohybu
      // v src/balik-po-zaplaceni.js, potvrzeniPoPripojeniPohybu
      // v src/potvrzeni-platby.js).
      const [zalohova] = await sql`SELECT order_id FROM accounting_invoices WHERE id = ${docId} AND type = 'proforma' AND order_id IS NOT NULL`;
      if (zalohova) {
        const { poZaplaceniBezChyby } = await import('../nabidky-po-zaplaceni.js');
        await poZaplaceniBezChyby(sql, request.log, { orderId: zalohova.order_id, uzivatelId: request.user.id });
      }
    }
    return reply.redirect(navrat);
  });

  // ── Webhook: příjem transakce z Make (Fio) ───────────────────
  //
  // POST /api/webhook/banka
  // Header: x-api-key: <BANK_WEBHOOK_SECRET>
  // Body (JSON, jedno pole nebo pole transakcí):
  // {
  //   "external_id": "12345678",
  //   "transaction_date": "2024-01-15",   // nebo "date"
  //   "amount": 1500.00,                   // kladné = příjem, záporné = výdaj
  //   "currency": "CZK",
  //   "counterparty_account": "1234567890/0800",
  //   "counterparty_name": "Firma s.r.o.",
  //   "variable_symbol": "20240001",
  //   "constant_symbol": "0308",
  //   "specific_symbol": "",
  //   "message": "Platba faktury"
  // }

  fastify.post('/api/webhook/banka', async (request, reply) => {
    const secret = process.env.BANK_WEBHOOK_SECRET;
    if (!secret || request.headers['x-api-key'] !== secret) {
      return reply.status(401).send({ ok: false, error: 'Unauthorized' });
    }

    // Webhook neříká, na který účet: pohyby jdou do výchozího (prvního) účtu.
    const bankAccountId = (await aktivniUcty(sql))[0].id;

    const body = request.body;
    const items = Array.isArray(body) ? body : [body];

    // Uložení a auto-párování podle VS je společné se stahováním z Fio,
    // pravidla párování popisuje hlavička src/banka.js.
    const pohyby = items.map(rec => ({
      externalId:     rec.external_id ?? rec.transactionId ?? rec.id ?? null,
      datum:          rec.transaction_date || rec.date || prazskeDatum(new Date()),
      castka:         parseFloat(rec.amount ?? 0),
      mena:           rec.currency || 'CZK',
      protiucet:      rec.counterparty_account || rec.counterpartyAccountNumber || '',
      nazevProtiuctu: rec.counterparty_name    || rec.counterpartyName    || '',
      vs:             rec.variable_symbol || rec.variableSymbol || '',
      ks:             rec.constant_symbol || rec.constantSymbol || '',
      ss:             rec.specific_symbol || rec.specificSymbol || '',
      zprava:         rec.message || rec.userDescription || rec.description || '',
    }));
    const { imported, skipped, matched } = await ulozPohyby(sql, { bankAccountId, pohyby });
    // Zaplacené zálohovky objednávek z nabídek: konečná faktura (po commitu
    // párování). Balík Zásilkovny po zaplacení na pozadí: odpověď banky
    // nečeká na web e-shopu a dávka webhooků pustí jen jeden běh naráz.
    if (matched) {
      const { poZaplaceniBezChyby } = await import('../nabidky-po-zaplaceni.js');
      await poZaplaceniBezChyby(sql, request.log, { baliky: 'na-pozadi' });
    }

    return reply.send({ ok: true, imported, skipped, matched });
  });

  // Zrušení párování (faktura nebo účtenka). Faktura odměny pletařky je pak zase
  // nezaplacená (odpojPlatbuOdFaktury), ostatním se jen vezme odkaz na pohyb.
  fastify.post('/ucetnictvi/banka/:id/zrusit-parovani', async (request, reply) => {
    const pohyb = await sql.begin(async (tx) => {
      const [t] = await tx`
        SELECT t.id, t.matched_invoice_id, t.matched_receipt_id, d.public_id AS interni_doklad
        FROM accounting_bank_transactions t
        LEFT JOIN interni_doklady d ON d.id = t.matched_interni_doklad_id
        WHERE t.id = ${request.params.id} FOR UPDATE OF t
      `;
      if (!t || t.interni_doklad) return t;
      if (t.matched_invoice_id && !await odpojPlatbuOdFaktury(tx, t.matched_invoice_id, t.id)) {
        await tx`UPDATE accounting_invoices SET bank_transaction_id = NULL, modified_at = NOW() WHERE id = ${t.matched_invoice_id}`;
      }
      if (t.matched_receipt_id) {
        await tx`UPDATE receipts SET bank_tx_id = NULL, updated_at = NOW() WHERE id = ${t.matched_receipt_id}`;
      }
      // Pohyb si pamatuje, kdo párování zrušil (matched_by bez dokladu):
      // dodatečné párování po stažení z Fio (sparujNezlikvidovane v src/banka.js,
      // sparujOdmeny v src/pletarky-odmeny.js) ho přeskočí, jinak by ho podle VS
      // spárovalo zpátky, nejčastěji k téže zálohovce, a zrušení by se do 10 minut
      // tiše vrátilo. Ručně spárovat jde dál, /parovat značku přepíše.
      // Nespárovaného pohybu se to netýká.
      await tx`
        UPDATE accounting_bank_transactions
        SET matched_invoice_id = NULL, matched_receipt_id = NULL, matched_at = NULL, matched_by = ${request.user.id}
        WHERE id = ${t.id} AND (matched_invoice_id IS NOT NULL OR matched_receipt_id IS NOT NULL)
      `;
      return t;
    });
    // Pohyb zlikvidovaný interním dokladem se uvolní zrušením dokladu: to vrátí
    // i jeho faktury (src/interni-doklady.js). Tady by zůstaly zaplacené bez pohybu.
    if (pohyb?.interni_doklad) return reply.redirect(`/ucetnictvi/interni-doklady/${pohyb.interni_doklad}`);
    // Zálohovka objednávky bez spárované platby a bez konečné faktury se vrací
    // na Nezaplacena (poZruseniParovani): jinak by platila jako ruční úhrada,
    // automat by podal balík a u nabídky vystavil fakturu bez peněz. Pohyb se
    // k ní sám znovu nespáruje (značka výš).
    if (pohyb?.matched_invoice_id) {
      const { poZruseniParovani } = await import('../nabidky-po-zaplaceni.js');
      await poZruseniParovani(sql, request.log, pohyb.matched_invoice_id, { uzivatelId: request.user.id });
    }
    return reply.redirect(bezpecnyNavrat(request.body?.redirect_to, '/ucetnictvi/banka'));
  });

  // ── API: Pohyby k likvidaci z detailu faktury ───────────────
  // Okno „Zlikvidovat bankou“ (views/includes/likvidace-bankou.ejs).
  fastify.get('/api/banka/pohyby', async (request, reply) => {
    const [doklad] = await sql`
      SELECT i.id, i.type, i.number, i.supplier_number, i.total_amount, i.currency, o.order_number
        FROM accounting_invoices i LEFT JOIN shop_orders o ON o.id = i.order_id
       WHERE i.id = ${parametr(request.query.doklad)} AND i.type IN ('issued', 'proforma', 'received', 'dobropis')`;
    if (!doklad) return reply.code(404).send({ error: 'Doklad nenalezen' });
    const pohyby = await pohybyKDokladu(sql, { doklad, q: parametr(request.query.q) });
    return reply.send({ pohyby });
  });

  // ── API: Vyhledávání dokladů pro párování ────────────────────
  fastify.get('/api/banka/doklady', async (request, reply) => {
    const q    = (request.query.q    || '').trim();
    const type = (request.query.type || 'invoice');
    const like = `%${q}%`;

    if (type === 'receipt') {
      const rows = await sql`
        SELECT id::text, number, vendor AS name, total_amount, currency, receipt_date AS date, 'receipt' AS doc_type
        FROM receipts
        WHERE bank_tx_id IS NULL AND status != 'Storno'
          AND (${q} = '' OR vendor ILIKE ${like} OR number ILIKE ${like} OR internal_number ILIKE ${like})
        ORDER BY receipt_date DESC LIMIT 20
      `;
      return reply.send(rows);
    }

    // Záložky okna: vydané (se zálohovkami), přijaté; invoice = obojí. Dřív byly
    // v jednom seznamu a 20 nejnovějších zaplnily vydané z e-shopů.
    const typy = { issued: ['issued', 'proforma'], received: ['received', 'dobropis'] }[type] ?? ['issued', 'proforma', 'received', 'dobropis'];
    // I zaplacené faktury bez pohybu (z POHODY, ručně, kartou) jdou zlikvidovat,
    // v nabídce jsou až za nezaplacenými. Přijatá se ukazuje jako v seznamu
    // přijatých: interní číslo, pod ním číslo od dodavatele. `balik`: zaplacená
    // zálohovka objednávky, které přiřazený pohyb pustí balík po zaplacení
    // (balikPoPripojeniPohybu), `potvrzeni`: pošle zákazníkovi potvrzení
    // přijaté platby (potvrzeniPoPripojeniPohybu v src/potvrzeni-platby.js);
    // okno pak neslibuje, že se přiřadí jen pohyb.
    const rows = await sql`
      SELECT id, COALESCE(NULLIF(internal_number, ''), number) AS number,
             CASE WHEN type = 'received' AND NULLIF(internal_number, '') IS NOT NULL
                  THEN COALESCE(NULLIF(supplier_number, ''), number) ELSE '' END AS cislo_dodavatele,
             COALESCE(NULLIF(client_name, ''), supplier, '') AS name,
             total_amount, currency, issue_date AS date, type AS doc_type, status
      FROM accounting_invoices
      WHERE bank_transaction_id IS NULL AND status != 'Storno' AND type = ANY(${typy})
        AND (${q} = '' OR number ILIKE ${like} OR internal_number ILIKE ${like} OR supplier_number ILIKE ${like}
             OR client_name ILIKE ${like} OR supplier ILIKE ${like})
      ORDER BY (status = 'Zaplacena'), issue_date DESC LIMIT 20
    `;
    const zaplaceneZalohovky = rows.filter(r => r.doc_type === 'proforma' && r.status === 'Zaplacena').map(r => r.id);
    const balik = await balikPoPripojeniPohybu(sql, zaplaceneZalohovky);
    const potvrzeni = await potvrzeniPoPripojeniPohybu(sql, zaplaceneZalohovky);
    return reply.send(rows.map(r => ({ ...r, balik: balik.has(r.id), potvrzeni: potvrzeni.has(r.id) })));
  });

  // ── API: Cash flow (12 měsíců) ───────────────────────────────
  fastify.get('/api/cashflow', async (request, reply) => {
    const months = Math.max(1, Math.min(24, parseInt(request.query.months || '12', 10)));
    const since  = new Date();
    since.setMonth(since.getMonth() - months + 1);
    since.setDate(1);
    const sinceStr = since.toISOString().slice(0, 10);

    const invoiceRows = await sql`
      SELECT
        TO_CHAR(DATE_TRUNC('month', issue_date), 'YYYY-MM') AS month,
        type,
        COALESCE(SUM(castka_czk(total_amount, currency, COALESCE(taxable_date, issue_date))), 0)::numeric AS v
      FROM accounting_invoices f
      WHERE issue_date >= ${sinceStr} AND NOT (type = 'dobropis' AND status = 'Storno') AND NOT ${zrusenaOdmenaSql.faktura(sql)}
      GROUP BY 1, 2
    `;

    const receiptRows = await sql`
      SELECT
        TO_CHAR(DATE_TRUNC('month', receipt_date), 'YYYY-MM') AS month,
        COALESCE(SUM(castka_czk(total_amount, currency, receipt_date)), 0)::numeric AS v
      FROM receipts r
      WHERE receipt_date >= ${sinceStr} AND NOT ${zrusenaOdmenaSql.uctenka(sql)}
      GROUP BY 1
    `;

    // Agregovat do mapy
    const map = {};
    for (const r of invoiceRows) {
      if (!map[r.month]) map[r.month] = { month: r.month, income: 0, expense: 0 };
      // Dobropis (záporná částka, migrace 100) příjem snižuje.
      if (r.type === 'issued' || r.type === 'dobropis') map[r.month].income += Number(r.v);
      if (r.type === 'received') map[r.month].expense += Number(r.v);
    }
    for (const r of receiptRows) {
      if (!map[r.month]) map[r.month] = { month: r.month, income: 0, expense: 0 };
      map[r.month].expense += Number(r.v);
    }

    const result = Object.values(map).sort((a, b) => a.month.localeCompare(b.month));
    return reply.send(result);
  });

  // ── Finanční přehled (KPI) ─────────────────────────────────
  // Finanční přehled ve stejném rámci jako domovská stránka (public/js/domov.js):
  // Přehled, Cash flow a Po splatnosti jako stránky přepínané v liště. Čísla
  // a grafy kreslí skript z dat vložených do stránky, po změně období
  // z /api/ucetnictvi/prehled. Tabulky po splatnosti se neváží na období,
  // proto jsou v HTML hotové.
  const obdobiZAdresy = (q) => {
    // Staré odkazy ?rok=&mesic= vedou na týž měsíc.
    if (!q.obdobi && /^\d{4}$/.test(q.rok || '')) {
      const m = Math.min(12, Math.max(1, parseInt(q.mesic || '1', 10) || 1));
      return { obdobi: `${q.rok}-${String(m).padStart(2, '0')}` };
    }
    return q;
  };

  fastify.get('/ucetnictvi/prehled', async (request, reply) => {
    // Omezený na e-shopy (src/rozsah-eshopu.js): jen doklady svých e-shopů,
    // bez banky, takže ani stránka Cash flow.
    const rozsah = rozsahEshopu(request.user);
    const strany = rozsah ? ['splatnost'] : ['cashflow', 'splatnost'];
    const strana = strany.includes(request.query.strana) ? request.query.strana : 'prehled';
    const vidi = vRozsahu(sql, request.user, sql`shop_id`);
    const [finance, overdueIssued, overdueReceived, [overdueCount]] = await Promise.all([
      dataFinancnihoPrehledu(sql, obdobiZAdresy(request.query), undefined, { rozsah }),
      // Nejstarší po splatnosti; celý seznam je na stránce faktur, proto počet zvlášť z COUNT.
      sql`SELECT id, number, client_name, total_amount, currency, due_date FROM accounting_invoices WHERE type='issued'   AND ${vidi} AND status='Po splatnosti' ORDER BY due_date, id LIMIT ${PO_SPLATNOSTI_NA_PREHLEDU}`,
      sql`SELECT id, number, supplier,    total_amount, currency, due_date FROM accounting_invoices WHERE type='received' AND ${vidi} AND status='Po splatnosti' ORDER BY due_date, id LIMIT ${PO_SPLATNOSTI_NA_PREHLEDU}`,
      sql`SELECT COUNT(*) FILTER (WHERE type='issued')::int AS issued, COUNT(*) FILTER (WHERE type='received')::int AS received
            FROM accounting_invoices WHERE status='Po splatnosti' AND ${vidi}`,
    ]);

    return reply.view('pages/accounting/prehled.ejs', {
      pageTitle: 'Finanční přehled', currentPath: '/ucetnictvi/prehled',
      user: request.user, strana, presety: PRESETY_PREHLEDU, bezBanky: Boolean(rozsah),
      data: { finance },
      overdue: { issued: overdueIssued, received: overdueReceived },
      overdueCount,
      extraCss: '<link rel="stylesheet" href="/static/css/domov.css">',
      extraJs: '<script src="/static/chart.umd.min.js"></script><script src="/static/js/domov.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // Strážce matice zná jen /ucetnictvi/prehled, ne tuhle adresu – hlídá si ji sama.
  fastify.get('/api/ucetnictvi/prehled', async (request, reply) => {
    if (!request.user || (typeof request.user.can === 'function' && !request.user.can('ucetnictvi.prehled'))) {
      return reply.code(403).send({ error: 'Přístup odepřen' });
    }
    return dataFinancnihoPrehledu(sql, obdobiZAdresy(request.query), undefined, { rozsah: rozsahEshopu(request.user) });
  });

  // ── Export objednávek CSV ─────────────────────────────────
  // Tlačítko „↓ CSV“ v Přijatých objednávkách. Sloupce jako seznam
  // (src/routes/toneracek.js): zákazník z fakturačního jména, celkem
  // total_price, stav jako v seznamu (src/stav-prehledu.js), datum přijetí
  // v pražském čase. S ?eshop= jen objednávky
  // jednoho e-shopu (dlaždice v seznamu), jinak všechny. Ostatní filtry
  // seznamu se neberou, jako u exportu faktur. Text od zákazníka jde přes
  // bezVzorce (src/csv.js), částka ne.
  fastify.get('/ucetnictvi/objednavky/export.csv', async (request, reply) => {
    const slug = parametr(request.query.eshop).toLowerCase();
    let shopId = null;
    if (slug) {
      const [shop] = await sql`SELECT id FROM shops WHERE slug = ${slug}`;
      // E-shop mimo rozsah člověka jako neexistující (src/rozsah-eshopu.js).
      if (!shop || !vidiEshop(request.user, shop.id)) return reply.code(404).send('E-shop nenalezen');
      shopId = shop.id;
    }
    const orders = await sql`
      SELECT o.order_number, o.first_name, o.last_name, o.company, o.email, o.phone,
             o.total_price, o.currency, ${stavPrehleduSql(sql)} AS status, o.created_at, s.name AS shop_name
      FROM shop_orders o LEFT JOIN shops s ON o.shop_id = s.id
      ${posledniZalohova(sql)}
      WHERE ${vRozsahu(sql, request.user, sql`o.shop_id`)}
      ${shopId ? sql`AND o.shop_id = ${shopId}` : sql``}
      ORDER BY o.created_at DESC, o.id DESC
    `;
    const zakaznik = (o) => [o.first_name, o.last_name].map(x => (x ?? '').trim()).filter(Boolean).join(' ')
      || (o.company ?? '').trim();
    const header = 'Číslo;Eshop;Zákazník;Email;Telefon;Celkem;Měna;Stav;Datum';
    const rows = orders.map(o => radekCsv([
      ...[o.order_number, o.shop_name, zakaznik(o), o.email, o.phone].map(bezVzorce),
      String(o.total_price ?? 0).replace('.', ','),
      ...[o.currency || 'CZK', o.status].map(bezVzorce),
      prazskeDatum(o.created_at) ?? '',
    ])).join('\n');
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="objednavky${slug ? `-${slug}` : ''}.csv"`);
    return reply.send('\ufeff' + header + '\n' + rows);
  });
}
