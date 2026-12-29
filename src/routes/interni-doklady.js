// Interní doklady (src/interni-doklady.js): seznam, detail, ruční založení
// k pohybu v bance a zrušení. Právo a menu má Banka (src/access.js), adresa
// detailu nese veřejné ID (src/verejne-adresy.js). Výplata Stripe dostane
// ve formuláři rozpis ze Stripe (src/stripe-vyplaty.js).

import { getDb } from '../db.js';
import { parametr, strankovani } from '../strankovani.js';
import { jeVerejneId } from '../verejne-id.js';
import {
  CHYBY, ChybaDokladu, DRUHY_DOKLADU, DRUHY_RADKU, DUVODY_NAVRHU, castkaPohybu, cisloFaktury, druhPohybu,
  detailDokladu, navrhVyplatyZasilkovny, zalozInterniDoklad, zrusInterniDoklad,
} from '../interni-doklady.js';
import { DUVODY_STRIPE, PROBLEMY_PLATEB, navrhVyplatyStripe, uhradFakturyPoplatku } from '../stripe-vyplaty.js';

/** Pohyb z ?pohyb= (veřejné ID z odkazu v Bance, nebo číselné id). */
async function nactiPohyb(sql, hodnota) {
  const h = parametr(hodnota);
  if (!h) return null;
  const [t] = jeVerejneId(h)
    ? await sql`SELECT t.*, t.transaction_date::text AS datum, a.name AS ucet FROM accounting_bank_transactions t
                  JOIN accounting_bank_accounts a ON a.id = t.bank_account_id WHERE t.public_id = ${h}`
    : /^\d{1,9}$/.test(h)
      ? await sql`SELECT t.*, t.transaction_date::text AS datum, a.name AS ucet FROM accounting_bank_transactions t
                    JOIN accounting_bank_accounts a ON a.id = t.bank_account_id WHERE t.id = ${Number(h)}`
      : [];
  return t ?? null;
}

/** Návrh k výplatě Stripe; chyba API je důvod, ne pád stránky. */
async function navrhStripe(sql, t, log) {
  try {
    return await navrhVyplatyStripe(sql, t);
  } catch (err) {
    log.warn({ pohyb: t.id, chyba: err.message }, 'Rozpis výplaty Stripe se nepodařilo načíst');
    return { duvod: 'api' };
  }
}

/** Řádek formuláře z faktury: stejný tvar, jaký skládá skript stránky. */
function radekFaktury(f) {
  const prijata = f.type === 'received';
  return {
    invoiceId: f.id, druh: prijata ? 'prijata' : f.type === 'dobropis' ? 'dobropis' : 'vydana', cislo: cisloFaktury(f),
    popis: f.nazev || '', castka: (prijata ? -1 : 1) * Number(f.total_amount), stav: f.status,
    doruceno: f.doruceno ?? null, objednavka: f.order_number ?? null,
  };
}

export default async function interniDokladyRoutes(fastify) {
  const sql = getDb();

  fastify.get('/ucetnictvi/interni-doklady', async (request, reply) => {
    const druh = Object.hasOwn(DRUHY_DOKLADU, parametr(request.query.druh)) ? parametr(request.query.druh) : '';
    const kde = druh ? sql`WHERE d.druh = ${druh}` : sql``;
    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM interni_doklady d ${kde}`;
    const strany = strankovani({ cesta: '/ucetnictvi/interni-doklady', query: request.query, celkem: count, naStranku: 50, zachovat: ['druh'] });
    const doklady = await sql`
      SELECT d.id, d.public_id, d.cislo, d.druh, d.datum::text AS datum, d.castka, d.mena, d.popis, d.automaticky, d.zrusen_at,
             (SELECT COUNT(*)::int FROM interni_doklady_radky r WHERE r.doklad_id = d.id AND r.druh = 'vydana') AS vydanych,
             (SELECT COUNT(*)::int FROM interni_doklady_radky r WHERE r.doklad_id = d.id AND r.druh <> 'vydana') AS ostatnich,
             t.counterparty_name
        FROM interni_doklady d
        LEFT JOIN accounting_bank_transactions t ON t.id = d.bank_transaction_id
        ${kde}
       ORDER BY d.datum DESC, d.id DESC
       LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
    return reply.view('pages/accounting/interni-doklady.ejs', {
      pageTitle: 'Interní doklady', currentPath: '/ucetnictvi/interni-doklady',
      user: request.user, doklady, strany, druh, total: count, DRUHY_DOKLADU,
    }, { layout: 'layouts/base.ejs' });
  });

  // Ruční založení k pohybu. U výplaty Zásilkovny stránka nabídne návrh
  // automatu (src/interni-doklady.js), i když nesedí, a doručené dobírky bez dokladu.
  fastify.get('/ucetnictvi/interni-doklady/novy', async (request, reply) => {
    const t = await nactiPohyb(sql, request.query.pohyb);
    if (!t) return reply.code(404).send('Pohyb nenalezen');
    if (t.matched_interni_doklad_id) {
      const [d] = await sql`SELECT public_id FROM interni_doklady WHERE id = ${t.matched_interni_doklad_id}`;
      if (d) return reply.redirect(`/ucetnictvi/interni-doklady/${d.public_id}`);
    }
    const druh = druhPohybu(t);
    const navrh = druh === 'zasilkovna' && t.type === 'credit' ? await navrhVyplatyZasilkovny(sql, t) : null;
    const stripe = druh === 'stripe' && t.type === 'credit' && !t.matched_invoice_id && !t.matched_receipt_id
      ? await navrhStripe(sql, t, request.log) : null;

    // Návrh do formuláře: přesný celý, jinak aspoň faktura Zásilkovny k odečtení.
    // U Stripe celý rozpis, nebo jeho část, kterou se podařilo najít.
    let radky = [];
    const zNavrhu = navrh ? (navrh.radky ?? (navrh.faktura && navrh.zapocet ? [{ invoiceId: navrh.faktura.id }] : []))
      : (stripe?.radky ?? stripe?.castecne ?? []);
    {
      const ids = zNavrhu.filter(r => r.invoiceId).map(r => r.invoiceId);
      if (ids.length) {
        const faktury = await sql`
          SELECT i.id, i.type, i.status, i.number, i.internal_number, i.total_amount,
                 COALESCE(NULLIF(i.client_name, ''), i.supplier, '') AS nazev, o.order_number,
                 (o.doruceno_at AT TIME ZONE 'Europe/Prague')::date::text AS doruceno
            FROM accounting_invoices i LEFT JOIN shop_orders o ON o.id = i.order_id
           WHERE i.id = ANY(${ids})`;
        const podleId = new Map(faktury.map(f => [f.id, f]));
        radky = ids.map(id => podleId.get(id)).filter(Boolean).map(radekFaktury);
      }
      radky.push(...zNavrhu.filter(r => !r.invoiceId)
        .map(r => ({ druh: r.druh, popis: r.popis, castka: Number(r.castka), obdobi: r.obdobi ?? null })));
    }
    // Doručené dobírky bez dokladu do výběru (jen u Zásilkovny).
    const dobirky = (navrh?.kandidati ?? []).map(k => ({
      invoiceId: k.invoice_id, druh: 'vydana', cislo: k.number, castka: Number(k.total_amount), stav: k.status,
      doruceno: k.doruceno, objednavka: k.order_number, eshop: k.eshop || '',
    }));

    return reply.view('pages/accounting/interni-doklad-novy.ejs', {
      pageTitle: 'Nový interní doklad', currentPath: '/ucetnictvi/interni-doklady',
      user: request.user, t, druh, castka: castkaPohybu(t), navrh, radky, dobirky,
      DRUHY_DOKLADU, DRUHY_RADKU, duvod: navrh?.radky ? null : (navrh ? DUVODY_NAVRHU[navrh.duvod] : null),
      stripe, DUVODY_STRIPE, PROBLEMY_PLATEB,
      chyba: CHYBY[parametr(request.query.chyba)] || '', rozdil: parametr(request.query.rozdil),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/interni-doklady', async (request, reply) => {
    const b = request.body || {};
    const t = await nactiPohyb(sql, b.pohyb);
    if (!t) return reply.code(404).send('Pohyb nenalezen');
    let radky;
    try { radky = JSON.parse(String(b.radky ?? '[]')); } catch { radky = []; }
    const zpet = (kod, data = {}) => {
      const q = new URLSearchParams({ pohyb: t.public_id, chyba: kod, ...(data.rozdil ? { rozdil: data.rozdil } : {}) });
      return reply.redirect(`/ucetnictvi/interni-doklady/novy?${q}`);
    };
    // Výplatu Stripe z formuláře server ověří ve Stripe znovu: z ní je účet,
    // podle kterého se uhradí měsíční faktura za poplatky.
    let stripe = null;
    const payoutId = parametr(b.stripe_payout);
    if (payoutId) {
      const n = await navrhStripe(sql, t, request.log);
      if (n.duvod === 'api') return zpet('stripe-api');
      if (n.payout?.id !== payoutId || !n.ucet) return zpet('stripe-vyplata');
      stripe = { payoutId, ucet: n.ucet };
    }
    try {
      const d = await zalozInterniDoklad(sql, {
        txId: t.id, radky: Array.isArray(radky) ? radky : [], popis: b.popis, uzivatelId: request.user?.id ?? null, stripe,
      });
      request.log.info({ doklad: d.cislo, pohyb: t.id, userId: request.user?.id }, 'Interní doklad založen ručně');
      if (stripe) await uhradFakturyPoplatku(sql, { log: request.log });
      return reply.redirect(`/ucetnictvi/interni-doklady/${d.public_id}?ulozeno=1`);
    } catch (err) {
      if (err instanceof ChybaDokladu) return zpet(err.kod, err.data);
      throw err;
    }
  });

  fastify.get('/ucetnictvi/interni-doklady/:id', async (request, reply) => {
    const d = await detailDokladu(sql, request.params.id);
    if (!d) return reply.code(404).send('Interní doklad nenalezen');
    return reply.view('pages/accounting/interni-doklad.ejs', {
      pageTitle: `Interní doklad ${d.cislo}`, currentPath: '/ucetnictvi/interni-doklady',
      user: request.user, d, DRUHY_DOKLADU, DRUHY_RADKU,
      ulozeno: request.query.ulozeno === '1', zruseno: request.query.zruseno === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/interni-doklady/:id/zrusit', async (request, reply) => {
    const v = await zrusInterniDoklad(sql, { id: request.params.id, uzivatelId: request.user?.id ?? null });
    if (!v) return reply.code(404).send('Interní doklad nenalezen');
    if (v.zrusen) request.log.info({ doklad: request.params.id, userId: request.user?.id }, 'Interní doklad zrušen');
    return reply.redirect(`/ucetnictvi/interni-doklady/${request.params.id}?zruseno=1`);
  });
}
