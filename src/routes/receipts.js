import { getDb } from '../db.js';
import { buildPohodaXml } from '../pohoda.js';
import { doplnProPohodu } from '../pohoda-doklady.js';
import { PAYMENT_METHODS, hotoveVCiziMene, isCashReceipt, nastaveniPohody } from '../pohoda-uctovani.js';
import { saveAttachment, deleteAttachment, isSupportedMime, markMissingAttachments } from '../attachments.js';
import { rezimUprav } from '../upravy.js';
import { jenDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { bezpecnyNavrat } from '../navrat.js';
import { bezVzorce, bunkaCsv } from '../csv.js';
import { filtrDokladu, podminkyFiltru } from '../filtr-dokladu.js';
import {
  KATEGORIE_ODMEN, KODY_DOKLADU_ODMENY, STAVY_UCTENKY_ODMENY, VETY_DOKLADU_ODMENY, meniZamcene, vazbaUctenky, vazbaUctenkySql,
} from '../doklad-odmeny.js';
import { zkratkaPohody } from './invoices.js';
import Anthropic from '@anthropic-ai/sdk';

export const STATUSES = ['Nezaúčtována', 'Zaúčtována', 'Storno'];
export const CATEGORIES = ['Kancelář', 'Cestovné', 'PHM', 'Stravné', 'Reprezentace',
                    'IT & Software', 'Marketing', 'Provoz', KATEGORIE_ODMEN, 'Ostatní'];

// Kategorie bez odpočtu DPH: reprezentaci ho zákon nepřipouští (§ 72 ZDPH,
// pohoštění a dary), restaurace účtuje účetní v POHODĚ stejně.
export const NO_VAT_CATEGORIES = ['Reprezentace', 'Stravné'];

/** DIČ dodavatele z formuláře bez mezer, prázdné = null. */
const dicZ = (b) => String(b.vendor_dic || '').replace(/\s+/g, '').toUpperCase().slice(0, 18) || null;

// Hlášky detailu účtenky podle ?error=. Text nikdy nejde z adresy,
// odkaz by jinak přihlášenému mohl podstrčit vymyšlenou systémovou zprávu.
const CHYBY_DETAILU = {
  __proto__: null,
  datum: 'Vyplňte platné datum dokladu.',
  [KODY_DOKLADU_ODMENY.nas]:       VETY_DOKLADU_ODMENY.nas,
  [KODY_DOKLADU_ODMENY.prirazeny]: VETY_DOKLADU_ODMENY.prirazeny,
};

// Nárok na odpočet: u reprezentace a stravného se neuplatňuje, jinak rozhoduje uživatel.
// Checkbox se z prohlížeče posílá jen když je zaškrtnutý, proto 'on'/'1'/'true'.
function vatDeductibleFrom(body) {
  if (NO_VAT_CATEGORIES.includes(body.category)) return false;
  return ['on', '1', 'true'].includes(String(body.vat_deductible ?? ''));
}

function paymentMethodFrom(body) {
  const m = (body.payment_method || '').trim();
  return PAYMENT_METHODS.includes(m) ? m : 'Hotovost';
}

/**
 * Uloží úpravu účtenky, kterou vystavil systém k odměně pletařky: zapíše jen
 * předkontaci, členění DPH, poznámku a u nezrušené stav. Ostatní pole z těla
 * nebere, chybějící nechá. Jiný stav než Nezaúčtována a Zaúčtována odmítne celý
 * zápis. Vrací kód chyby, nebo null.
 */
async function ulozUctenkuOdmeny(tx, id, ted, b) {
  const zmeny = {};
  if (ted.status !== 'Storno' && b.status !== undefined) {
    if (!STAVY_UCTENKY_ODMENY.includes(b.status)) return KODY_DOKLADU_ODMENY.nas;
    zmeny.status = b.status;
  }
  for (const pole of ['account_debit', 'account_credit']) if (b[pole] !== undefined) zmeny[pole] = String(b[pole] ?? '').trim();
  if (b.pohoda_cleneni_dph !== undefined) zmeny.pohoda_cleneni_dph = zkratkaPohody(b.pohoda_cleneni_dph);
  if (b.notes !== undefined) zmeny.notes = String(b.notes ?? '').trim() || null;
  await tx`UPDATE receipts SET ${tx({ ...zmeny, updated_at: new Date() })} WHERE id = ${id}`;
  return null;
}

export default async function receiptsRoutes(fastify) {
  const sql = getDb();

  // Formulář účtenky chodí jako multipart – kromě polí veze i foto dokladu.
  // Prohlížeč ho posílá i bez souboru, proto je příloha vždy nepovinná.
  async function parseReceiptForm(request) {
    const fields = {};
    let attachment = null;

    // Fallback pro klasický urlencoded submit (vypnutý JS, starý prohlížeč)
    if (!request.isMultipart()) return { fields: request.body || {}, attachment: null };

    for await (const part of request.parts()) {
      if (!part.file) { fields[part.fieldname] = part.value ?? ''; continue; }

      const mime = part.mimetype || '';
      const buf  = await part.toBuffer();
      if (buf.length === 0 || !isSupportedMime(mime)) continue;
      attachment = await saveAttachment(buf, mime, 'uctenka', { log: fastify.log });
    }

    return { fields, attachment };
  }

  // ── Seznam účtenek ────────────────────────────────────────────
  fastify.get('/ucetnictvi/uctenky', async (request, reply) => {
    const filtr         = filtrDokladu(request.query);
    const statusFilter  = parametr(request.query.status);
    const paymentFilter = parametr(request.query.platba);

    const conditions = [sql`TRUE`, ...podminkyFiltru(sql, filtr, {
      datum: 'receipt_date', dodavatel: 'vendor', vEvidenci: false,
      hledat: ['internal_number', 'vendor', 'vendor_ico', 'number', 'notes'],
    })];
    if (statusFilter)  conditions.push(sql`status = ${statusFilter}`);
    if (paymentFilter) conditions.push(sql`payment_method = ${paymentFilter}`);
    const where = sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}`;

    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM receipts ${where}`;
    const strany = strankovani({ cesta: '/ucetnictvi/uctenky', query: request.query, celkem: count, zachovat: [...filtr.zachovat, 'status', 'platba'] });
    const receipts = await sql`
      SELECT *, ${vazbaUctenkySql(sql, sql`receipts.id`)} AS vazba_odmeny FROM receipts ${where}
      ORDER BY receipt_date DESC, id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    markMissingAttachments(receipts);

    return reply.view('pages/receipts/list.ejs', {
      pageTitle: 'Účtenky', currentPath: '/ucetnictvi/uctenky',
      user: request.user, receipts, total: count, strany,
      filtr, statusFilter, paymentFilter, STATUSES, CATEGORIES, PAYMENT_METHODS,
      NO_VAT_CATEGORIES, STAVY_UCTENKY_ODMENY,
      dodavatele: (await sql`
        SELECT vendor FROM receipts WHERE vendor <> '' GROUP BY vendor ORDER BY vendor LIMIT 500
      `).map(r => r.vendor),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Detail účtenky ───────────────────────────────────────────
  // Statické segmenty (export.csv, pohoda-xml) mají v routeru přednost
  // před :id, takže si nepřekáží.
  fastify.get('/ucetnictvi/uctenky/:id', async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!Number.isInteger(id)) return reply.code(404).send('Účtenka nenalezena');

    const [receipt] = await sql`SELECT *, ${vazbaUctenkySql(sql, sql`receipts.id`)} AS vazba_odmeny FROM receipts WHERE id = ${id}`;
    if (!receipt) return reply.code(404).send('Účtenka nenalezena');
    markMissingAttachments([receipt]);

    return reply.view('pages/receipts/detail.ejs', {
      pageTitle: `Účtenka ${receipt.internal_number || receipt.number || '#' + receipt.id}`,
      currentPath: '/ucetnictvi/uctenky',
      user: request.user, receipt, STATUSES, CATEGORIES, PAYMENT_METHODS,
      NO_VAT_CATEGORIES, STAVY_UCTENKY_ODMENY,
      vetaOdmeny: VETY_DOKLADU_ODMENY[receipt.vazba_odmeny] ?? null,
      saved: request.query.saved === '1',
      error: CHYBY_DETAILU[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── AI: vytěžení dat z PDF/obrázku účtenky ───────────────────
  fastify.post('/ucetnictvi/uctenky/analyze-pdf', async (request, reply) => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey || apiKey.length < 20 || apiKey.includes('XXX')) {
      return reply.code(503).send({ error: 'ANTHROPIC_API_KEY není nastavena na serveru. Nastavte ji v prostředí (Coolify env vars).' });
    }

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Žádný soubor nebyl nahrán.' });

    const buf = await data.toBuffer();
    if (buf.length === 0) return reply.code(400).send({ error: 'Nahraný soubor je prázdný.' });

    const mimeType = data.mimetype || 'application/pdf';
    const base64 = buf.toString('base64');

    try {
      const client = new Anthropic({ apiKey });

      const contentBlock = mimeType.startsWith('image/')
        ? { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } }
        : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } };

      const message = await client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            contentBlock,
            {
              type: 'text',
              text: `Z tohoto dokladu (účtenka/paragon) vyextrahuj data. Vrať POUZE platný JSON objekt bez markdown bloků:
{"number":"číslo dokladu nebo null","vendor":"název prodejce/dodavatele","vendor_ico":"IČO nebo null","vendor_dic":"DIČ prodejce nebo null","amount":základ_bez_DPH_číslo_nebo_0,"vat_amount":DPH_číslo_nebo_0,"total_amount":celková_částka_číslo,"currency":"CZK","receipt_date":"YYYY-MM-DD nebo null","category":"jedna z: Kancelář|Cestovné|PHM|Stravné|Reprezentace|IT & Software|Marketing|Provoz|Ostatní","payment_method":"jedna z: Hotovost|Karta|Převodem podle údaje o platbě na dokladu (PLATBA KARTOU/CARD → Karta, HOTOVOST/CASH → Hotovost, jinak null)","notes":"předmět nákupu nebo null"}

Kategorie PHM použij u nákupu pohonných hmot, Reprezentace u pohoštění, občerstvení pro obchodní partnery a darů.`,
            },
          ],
        }],
      });

      const text = (message.content?.[0]?.text || '{}').trim()
        .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');

      let extracted = {};
      try { extracted = JSON.parse(text); } catch {
        fastify.log.warn({ text }, 'Claude vrátil neplatný JSON pro účtenku');
      }
      return reply.send(extracted);
    } catch (err) {
      fastify.log.error({ err }, 'Chyba Anthropic API při zpracování účtenky');
      return reply.code(502).send({ error: 'Chyba Claude API: ' + (err?.message || 'Neznámá chyba') });
    }
  });

  // ── Vytvořit účtenku ─────────────────────────────────────────
  fastify.post('/ucetnictvi/uctenky/vytvorit', async (request, reply) => {
    let form;
    try {
      form = await parseReceiptForm(request);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    const b = form.fields;
    const a = form.attachment;
    const amount      = parseFloat(b.amount      || 0);
    const vatAmount   = parseFloat(b.vat_amount  || 0);
    const totalAmount = b.total_amount ? parseFloat(b.total_amount) : (amount + vatAmount);

    const [row] = await sql`
      INSERT INTO receipts (number, vendor, vendor_ico, vendor_dic, amount, vat_amount, total_amount,
                            currency, receipt_date, category, notes, status,
                            payment_method, vat_deductible,
                            account_debit, account_credit,
                            attachment_path, attachment_mime, attachment_size)
      VALUES (
        ${(b.number   || '').trim() || null},
        ${(b.vendor   || '').trim()},
        ${(b.vendor_ico || '').trim() || null}, ${dicZ(b)},
        ${amount}, ${vatAmount}, ${totalAmount},
        ${b.currency || 'CZK'},
        ${b.receipt_date || new Date().toISOString().split('T')[0]},
        ${b.category || 'Ostatní'},
        ${(b.notes || '').trim() || null},
        ${b.status || 'Nezaúčtována'},
        ${paymentMethodFrom(b)}, ${vatDeductibleFrom(b)},
        ${(b.account_debit  || '').trim()},
        ${(b.account_credit || '').trim()},
        ${a?.filename ?? null}, ${a?.mime ?? null}, ${a?.size ?? null}
      )
      RETURNING id
    `;
    return reply.code(201).send({ id: row.id });
  });

  // ── Upravit účtenku ──────────────────────────────────────────
  //
  // Doklad u odměny pletařky (src/doklad-odmeny.js): u našeho se zapíše jen
  // předkontace, členění DPH, poznámka a stav, u přiřazeného nejde změnit částka
  // ani měna a nejde stornovat. Čím u odměny je, se zjistí až pod zámkem řádku:
  // odměna si doklad zamyká, než si ho přiřadí.
  fastify.post('/ucetnictvi/uctenky/:id/upravit', async (request, reply) => {
    let form;
    try {
      form = await parseReceiptForm(request);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    const b = form.fields;
    const { chyba, vazba, replaced } = await sql.begin(async (tx) => {
      const [ted] = await tx`
        SELECT amount, vat_amount, total_amount, currency, status, attachment_path FROM receipts WHERE id = ${request.params.id} FOR UPDATE
      `;
      const vazba = ted ? await vazbaUctenky(tx, request.params.id) : null;
      if (vazba === 'nas') return { vazba, chyba: await ulozUctenkuOdmeny(tx, request.params.id, ted, b) };

      // Sloupec je NOT NULL a postgres.js datum převádí přes Date: prázdné nebo
      // s překlepem v roce by skončilo chybou 500. jenDatum odmítne i 30. 2.
      const datum = jenDatum(b.receipt_date);
      if (!datum) return { chyba: 'datum' };
      // Zamčená pole formulář přiřazeného dokladu neposílá, platí uložené hodnoty.
      if (vazba) for (const pole of ['amount', 'vat_amount', 'total_amount', 'currency']) b[pole] ??= ted[pole];
      const amount      = parseFloat(b.amount      || 0);
      const vatAmount   = parseFloat(b.vat_amount  || 0);
      const totalAmount = b.total_amount ? parseFloat(b.total_amount) : (amount + vatAmount);
      const currency    = String(b.currency || 'CZK');
      const status      = String(b.status || 'Nezaúčtována');
      if (vazba && meniZamcene(ted, { amount, vat_amount: vatAmount, total_amount: totalAmount, currency, status })) {
        return { chyba: KODY_DOKLADU_ODMENY[vazba] };
      }

      // Přílohu přepisujeme jen když nějaká přišla – jinak zůstává původní.
      const attachmentSet = form.attachment ? tx`
          attachment_path = ${form.attachment.filename},
          attachment_mime = ${form.attachment.mime},
          attachment_size = ${form.attachment.size},` : tx``;

      await tx`
        UPDATE receipts SET
          ${attachmentSet}
          number         = ${(b.number || '').trim() || null},
          vendor         = ${(b.vendor || '').trim()},
          vendor_ico     = ${(b.vendor_ico || '').trim() || null},
          ${b.vendor_dic !== undefined ? tx`vendor_dic = ${dicZ(b)},` : tx``}
          amount         = ${amount},
          vat_amount     = ${vatAmount},
          total_amount   = ${totalAmount},
          currency       = ${currency},
          receipt_date   = ${datum},
          category       = ${b.category || 'Ostatní'},
          notes          = ${(b.notes || '').trim() || null},
          status         = ${status},
          payment_method = ${paymentMethodFrom(b)},
          vat_deductible = ${vatDeductibleFrom(b)},
          account_debit  = ${(b.account_debit  || '').trim()},
          account_credit = ${(b.account_credit || '').trim()},
          updated_at     = NOW()
        WHERE id = ${request.params.id}
      `;
      return { replaced: form.attachment ? ted?.attachment_path : null };
    });

    // Nahraný soubor se nepoužil: uložení neprošlo, nebo jde o PDF dokladu o odměně, které se nemění.
    if (form.attachment && (chyba || vazba === 'nas')) await deleteAttachment(form.attachment.filename);
    // Starý soubor mažeme až po úspěšném zápisu, ať o doklad nepřijdeme.
    if (replaced) await deleteAttachment(replaced);

    // Detail posílá klasický formulář (Accept: text/html) a čeká přesměrování,
    // ostatní klienti dostanou JSON.
    const html = (request.headers.accept || '').includes('text/html');
    if (chyba) {
      if (html) return reply.redirect(`/ucetnictvi/uctenky/${request.params.id}?error=${chyba}&upravit=1`);
      return reply.code(chyba === 'datum' ? 400 : 409).send({ error: CHYBY_DETAILU[chyba] });
    }
    if (html) return reply.redirect(`/ucetnictvi/uctenky/${request.params.id}?saved=1`);
    return reply.code(200).send({ id: Number(request.params.id) });
  });

  // ── Příloha k existující účtence (dofocení dokladu) ──────────
  fastify.post('/ucetnictvi/uctenky/:id/priloha', async (request, reply) => {
    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Žádný soubor nebyl nahrán.' });

    const mime = data.mimetype || '';
    if (!isSupportedMime(mime)) return reply.code(400).send({ error: 'Podporujeme jen PDF nebo obrázek.' });
    // Doklad o odměně má i pletařka, jeho PDF se nemění.
    if (await vazbaUctenky(sql, request.params.id) === 'nas') return reply.code(409).send({ error: VETY_DOKLADU_ODMENY.nas });

    const buf = await data.toBuffer();
    let saved;
    try {
      saved = await saveAttachment(buf, mime, `uctenka${request.params.id}`, { log: fastify.log });
    } catch (err) {
      fastify.log.warn({ err }, 'Uložení přílohy účtenky selhalo');
      return reply.code(400).send({ error: err.message });
    }

    const [prev] = await sql`SELECT attachment_path FROM receipts WHERE id = ${request.params.id}`;
    await sql`
      UPDATE receipts SET
        attachment_path = ${saved.filename},
        attachment_mime = ${saved.mime},
        attachment_size = ${saved.size},
        updated_at      = NOW()
      WHERE id = ${request.params.id}
    `;
    if (prev?.attachment_path) await deleteAttachment(prev.attachment_path);
    return reply.send({ id: Number(request.params.id), attachment_path: saved.filename });
  });

  // ── Smazat účtenku ───────────────────────────────────────────
  // Účtenku u odměny pletařky ne: obsluha skončí na jejím detailu s větou proč.
  fastify.post('/ucetnictvi/uctenky/:id/smazat', async (request, reply) => {
    const { chyba, soubor } = await sql.begin(async (tx) => {
      // Pohyb před účtenkou, jako párování v Bance: smazání z něj odkaz odebírá a v opačném pořadí by se zablokovaly.
      await tx`SELECT 1 FROM accounting_bank_transactions WHERE matched_receipt_id = ${request.params.id} FOR UPDATE`;
      const [prev] = await tx`SELECT attachment_path FROM receipts WHERE id = ${request.params.id} FOR UPDATE`;
      const vazba = prev ? await vazbaUctenky(tx, request.params.id) : null;
      if (vazba) return { chyba: KODY_DOKLADU_ODMENY[vazba] };
      await tx`DELETE FROM receipts WHERE id = ${request.params.id}`;
      return { soubor: prev?.attachment_path };
    });
    if (chyba) return reply.redirect(`/ucetnictvi/uctenky/${request.params.id}?error=${chyba}`);
    if (soubor) await deleteAttachment(soubor);
    return reply.redirect(bezpecnyNavrat(request.body?.redirect_to, '/ucetnictvi/uctenky'));
  });

  // ── Stav účtenky (inline) ────────────────────────────────────
  // U účtenky od odměny pletařky ne Storno, u naší jen Nezaúčtována a Zaúčtována, u zrušené nic.
  fastify.post('/ucetnictvi/uctenky/:id/stav', async (request, reply) => {
    const status = String(request.body?.status || '');
    const chyba = status ? await sql.begin(async (tx) => {
      const [ted] = await tx`SELECT status FROM receipts WHERE id = ${request.params.id} FOR UPDATE`;
      const vazba = ted ? await vazbaUctenky(tx, request.params.id) : null;
      const nejde = vazba === 'nas' ? ted.status === 'Storno' || !STAVY_UCTENKY_ODMENY.includes(status) : vazba && status === 'Storno';
      if (nejde) return KODY_DOKLADU_ODMENY[vazba];
      await tx`UPDATE receipts SET status = ${status}, updated_at = NOW() WHERE id = ${request.params.id}`;
      return null;
    }) : null;
    if (chyba) return reply.redirect(`/ucetnictvi/uctenky/${request.params.id}?error=${chyba}`);
    return reply.redirect(bezpecnyNavrat(request.body?.redirect_to, '/ucetnictvi/uctenky'));
  });

  // ── POHODA XML export (Pokladna + Ostatní závazky) ────────────
  //
  // Hotovostní účtenka jde do pokladny, účtenka placená kartou nebo převodem
  // do ostatních závazků – z pokladny ji účetní stejně vyhazuje, protože
  // peníze odešly z účtu. Rozřazení řeší buildPohodaXml podle payment_method.
  // Bez výběru jdou jen účtenky, které ještě neodešly.
  fastify.post('/ucetnictvi/uctenky/pohoda-xml', async (request, reply) => {
    const ids = [].concat(request.body?.ids || []).map(Number).filter(Boolean);
    const receipts = (ids.length > 0
      ? await sql`SELECT * FROM receipts WHERE id = ANY(${ids}) AND status <> 'Storno' ORDER BY receipt_date DESC`
      : await sql`SELECT * FROM receipts WHERE status <> 'Storno' AND pohoda_exported_at IS NULL ORDER BY receipt_date DESC`
    ).map(r => ({ ...r, _type: 'receipt' }));

    const plain = txt => reply.code(400).type('text/plain; charset=utf-8').send(txt);

    if (receipts.length === 0) {
      return plain('Není co exportovat – vybrané účtenky jsou ve stavu Storno nebo už všechny odešly.');
    }

    const cizi = receipts.filter(hotoveVCiziMene);
    if (cizi.length) {
      return plain(`Účtenka v cizí měně placená hotově do korunové pokladny nejde: ${cizi.map(r => r.internal_number || r.vendor).join(', ')}. Přepište ji na koruny (cizí DPH bez odpočtu), nebo ji účetní zadá ručně.`);
    }

    // IČO určuje účetní jednotku, do které POHODA balíček naimportuje
    const [company] = await sql`SELECT * FROM company_settings LIMIT 1`;
    if (!company?.ico) {
      return plain('Chybí IČO firmy – POHODA bez něj nepozná účetní jednotku. Doplňte jej v Nastavení firmy na záložce Základní údaje.');
    }

    const xml = buildPohodaXml(await doplnProPohodu(sql, receipts), { ...nastaveniPohody(company), note: 'Účtenky z one.seil.space' });

    // Datum exportu drží seznam, aby šlo poznat, co už účetní jednou dostala
    await sql`UPDATE receipts SET pohoda_exported_at = NOW() WHERE id = ANY(${receipts.map(r => r.id)})`;

    reply.header('Content-Type', 'application/xml; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="pohoda-uctenky.xml"');
    return reply.send(xml);
  });

  // ── Export CSV ───────────────────────────────────────────────
  fastify.get('/ucetnictvi/uctenky/export.csv', async (request, reply) => {
    const rows = await sql`SELECT * FROM receipts ORDER BY receipt_date DESC, id DESC`;
    const header = 'ID,Číslo,Dodavatel,IČO,Základ,DPH,Celkem,Měna,Datum,Kategorie,Úhrada,Odpočet DPH,Agenda POHODA,Stav,Poznámka,Interní číslo\n';
    const lines = rows.map(r => [
      // Jméno na Dokladu o odměně si píše pletařka sama. Ostatní řádky zůstávají, jak jsou.
      r.id, r.number || '', r.category === KATEGORIE_ODMEN ? bunkaCsv(bezVzorce(r.vendor)) : r.vendor, r.vendor_ico || '',
      r.amount, r.vat_amount, r.total_amount, r.currency,
      r.receipt_date, r.category,
      r.payment_method || 'Hotovost',
      r.vat_deductible === false ? 'ne' : 'ano',
      isCashReceipt(r) ? 'Pokladna' : 'Ostatní závazky',
      r.status, (r.notes || '').replace(/,/g, ' '), r.internal_number || '',
    ].join(',')).join('\n');
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="uctenky.csv"');
    return reply.send('﻿' + header + lines);
  });
}
