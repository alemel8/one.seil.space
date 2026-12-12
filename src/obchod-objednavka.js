// Pokladna e-shopu s katalogem v One SEILu (POST /api/eshop/objednavky,
// rezervace a změna platby; migrace 070 a 071, první uživatel Osami).
//
// Objednávka vzniká v JEDNÉ transakci: klíč opakování, ověření cen proti
// katalogu, rezervace skladu, číslo z řady, řádky objednávky. Selže-li cokoli,
// nevznikne nic (ani číslo, ani rezervace, klíč zůstane volný). Kroky mimo
// databázi (CRM, zálohovka, push) běží až po commitu a jsou idempotentní:
// opakování se stejným klíčem nebo tik dorovnání je doběhne, když se
// nedokončily (výpůjčka 2 minuty, `pokladna_objednavky.dokonceno_at`).
//
// Starý POST /api/eshop/orders (src/routes/eshop-api.js), přes který jdou
// Dílna a Toneráček, se nemění. INSERT do shop_orders je kopie jeho seznamu
// sloupců a PLATBY kopie PAYMENT_LABELS – shodu hlídá test.
//
// Pořadí zámků: řádek pokladna_objednavky (klíč) → produkty FOR SHARE →
// zámky objednávek kandidátů na uvolnění (jen zkusit) → karty ORDER BY id
// FOR NO KEY UPDATE → řada čísel → nová objednávka. Uvnitř transakce není
// push, síť, e-mail ani getDb() (statický test v test/sklad-jadro.test.js).

import crypto from 'node:crypto';
import { generateId } from './db.js';
import { BrandIncompleteError, brandForShopId } from './brand.js';
import { sendPushToAll } from './push.js';
import { atribuceZTela } from './atribuce-objednavky.js';
import { upsertCustomerToCRM, issueProformaForOrder, prideleneCisloObjednavky } from './routes/eshop-api.js';
import { POMOCNE_SKU } from './katalog.js';
import * as S from './sklad.js';
import { odesliUpozorneni } from './obchod-upozorneni.js';

/** Kopie PAYMENT_LABELS z src/routes/eshop-api.js (test hlídá shodu). */
export const PLATBY = Object.freeze({
  card: 'Platba kartou',
  transfer: 'Bankovní převod',
  cod: 'Dobírka',
});

export const STAV_CEKA_NA_PLATBU = 'Čeká na platbu';
export const STAV_PRIJATA = 'Přijata';
const STAVY_KARTY_K_PREPNUTI = Object.freeze([STAV_CEKA_NA_PLATBU, 'Platba se nezdařila']);
const UZAVRENE = Object.freeze(['Zaplaceno', S.STAV_VYRIZENA, S.STAV_STORNOVANA]);

export const MAX_POLOZEK = 50;
const VZOR_KLICE = /^[A-Za-z0-9_-]{8,100}$/;
const VZOR_SKU_POLOZKY = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
/** Rezerva mezi koncem relace Stripe a koncem držení kusu (restart, opakovaný webhook). */
const REZERVA_PLATBY_MIN = 60;
/** Nejkratší nové držení karty, se kterým má smysl otevírat relaci Stripe. */
const MIN_DRZENI_MIN = 90;

/** Chyba pokladny pro odpověď API: HTTP status, kód a detail. */
export class ChybaPokladny extends Error {
  constructor(status, kod, detail = {}) {
    super(`pokladna: ${kod}`);
    this.name = 'ChybaPokladny';
    this.status = status;
    this.kod = kod;
    this.detail = detail;
  }
}

const chyba = (status, kod, detail) => new ChybaPokladny(status, kod, detail);
const celeCislo = (x) => typeof x === 'number' && Number.isInteger(x);
const text = (x, max = 500) => (typeof x === 'string' ? x.trim().slice(0, max) : '');

/** Kolize čísla objednávky (UNIQUE (shop_id, order_number)): celá transakce znovu. */
const kolizeCisla = (err) => err?.code === '23505' && err?.constraint_name === 'shop_orders_shop_id_order_number_key';

// ── Ověření těla (mimo transakci, jen 400) ─────────────────────

/**
 * Ověří tvar těla POST /api/eshop/objednavky a mantinely pomocných řádků
 * (podle nastavení katalogu e-shopu). Ceny zboží ověří až transakce.
 * Vrací normalizovaná data, jinak hodí ChybaPokladny (400).
 */
export function overTeloObjednavky(b, katalog) {
  const spatne = (pole) => chyba(400, 'neplatna-data', { pole });
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw spatne('telo');
  const klic = typeof b.idempotencyKey === 'string' ? b.idempotencyKey.trim() : '';
  if (!VZOR_KLICE.test(klic)) throw spatne('idempotencyKey');
  const platba = typeof b.paymentMethod === 'string' && Object.hasOwn(PLATBY, b.paymentMethod) ? b.paymentMethod : null;
  if (!platba) throw spatne('paymentMethod');
  const stav = b.status === undefined || b.status === null || b.status === '' ? null : b.status;
  if (platba === 'card' ? stav !== STAV_CEKA_NA_PLATBU : (stav !== null && stav !== STAV_PRIJATA)) throw spatne('status');

  const c = b.customer;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw spatne('customer');
  const email = text(c.email, 200);
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw spatne('customer.email');
  const sh = b.shipping;
  if (!sh || typeof sh !== 'object' || Array.isArray(sh) || !text(sh.method, 200)) throw spatne('shipping.method');

  if (!celeCislo(b.totalPrice) || b.totalPrice < 1) throw spatne('totalPrice');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > MAX_POLOZEK) throw spatne('items');

  const polozky = [];
  const videne = new Set();
  for (const [i, p] of b.items.entries()) {
    if (!p || typeof p !== 'object') throw spatne(`items[${i}]`);
    const sku = typeof p.sku === 'string' ? p.sku.trim().toUpperCase() : '';
    if (!VZOR_SKU_POLOZKY.test(sku)) throw spatne(`items[${i}].sku`);
    if (!celeCislo(p.quantity) || p.quantity < 1 || p.quantity > 999) throw spatne(`items[${i}].quantity`);
    if (!celeCislo(p.price) || Math.abs(p.price) > 10_000_000) throw spatne(`items[${i}].price`);
    if (videne.has(sku)) throw chyba(400, 'duplicitni-polozka', { sku });
    videne.add(sku);
    if (sku === 'PRACE') throw chyba(400, 'neznama-polozka', { sku });
    polozky.push({ sku, quantity: p.quantity, price: p.price, name: text(p.name, 200) });
  }

  const zbozi = polozky.filter((p) => !POMOCNE_SKU.includes(p.sku));
  const pomocny = (sku) => polozky.find((p) => p.sku === sku) ?? null;
  const pomocnyChyba = (sku, duvod) => chyba(400, 'pomocny-radek', { sku, duvod });
  if (!zbozi.length) throw spatne('items');
  for (const p of polozky) {
    if (POMOCNE_SKU.includes(p.sku) && p.quantity !== 1) throw pomocnyChyba(p.sku, 'mnozstvi');
  }
  const doprava = pomocny('DOPRAVA');
  if (!doprava) throw pomocnyChyba('DOPRAVA', 'chybi');
  if (doprava.price < 0 || doprava.price > katalog.doprava_max_kc) throw pomocnyChyba('DOPRAVA', 'mantinel');
  const dobirka = pomocny('DOBIRKA');
  if (dobirka && platba !== 'cod') throw pomocnyChyba('DOBIRKA', 'jen-dobirka');
  if (dobirka && (dobirka.price < 0 || dobirka.price > katalog.dobirka_max_kc)) throw pomocnyChyba('DOBIRKA', 'mantinel');
  const sleva = pomocny('SLEVA-REG');
  if (sleva) {
    const zakladZbozi = zbozi.reduce((s, p) => s + p.price * p.quantity, 0);
    const strop = Math.round(zakladZbozi * Number(katalog.sleva_max_pct) / 100);
    if (sleva.price > 0 || -sleva.price > strop) throw pomocnyChyba('SLEVA-REG', 'mantinel');
  }

  return {
    klic, platba, stav: platba === 'card' ? STAV_CEKA_NA_PLATBU : STAV_PRIJATA,
    polozky, zbozi, totalPrice: b.totalPrice,
    customer: c, email, shipping: sh, ipAddress: text(b.ipAddress, 100), marketing: b.marketing,
  };
}

/**
 * Otisk obsahu objednávky pro klíč opakování: položky, platba, doprava,
 * výdejní místo, e-mail a součet. Jiná adresa nebo telefon otisk nemění
 * (pokladna webu při jejich změně klíč neobnovuje).
 */
export function otiskObjednavky(d) {
  const polozky = [...d.polozky].sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0)).map((p) => [p.sku, p.quantity, p.price]);
  const data = [polozky, d.platba, text(d.shipping.method, 200), text(String(d.shipping.pickupPointId ?? ''), 100), d.email.toLowerCase(), d.totalPrice];
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

// ── Pomocníci pro sklad ────────────────────────────────────────

/** Potřeba karet z položek a vazeb: Map karta → kusů, a SKU bez vazby. */
function potrebaKaret(zbozi, vazby) {
  const potreba = new Map();
  const sVazbou = new Set();
  for (const v of vazby) {
    const p = zbozi.find((x) => x.sku === v.sku);
    if (!p) continue;
    sVazbou.add(v.sku);
    potreba.set(v.sklad_polozka_id, (potreba.get(v.sklad_polozka_id) ?? 0) + p.quantity * v.pocet);
  }
  return { potreba, bezVazby: zbozi.filter((p) => !sVazbou.has(p.sku)).map((p) => p.sku) };
}

/** Chybějící kusy po SKU (pro 409 nedostatek): dostupné = min přes vazby ⌊volné / počet⌋. */
function chybejiciKusy(zbozi, vazby, stav, potreba) {
  const chybi = [];
  for (const p of zbozi) {
    const vlastni = vazby.filter((v) => v.sku === p.sku);
    if (!vlastni.length) continue;
    const nedostatek = vlastni.some((v) => (stav.get(v.sklad_polozka_id)?.dostupne ?? 0) < potreba.get(v.sklad_polozka_id));
    if (!nedostatek) continue;
    const dostupne = Math.min(...vlastni.map((v) => Math.floor((stav.get(v.sklad_polozka_id)?.dostupne ?? 0) / v.pocet)));
    chybi.push({ sku: p.sku, dostupne: Math.max(0, dostupne), pozadovano: p.quantity });
  }
  return chybi;
}

/**
 * Uvolní kusy, které drží objednávky, co už je držet nemají (storno,
 * smazání, uplynulá lhůta), dřív než tik: jen ty, jejichž zámek jde vzít
 * hned. Volá se před zamčením karet (pořadí zámků objednávka → karty).
 */
async function uvolniPropadle(tx, karty) {
  if (!karty.length) return [];
  const kandidati = await tx`
    SELECT DISTINCT r.order_id
      FROM sklad_rezervace r
      JOIN sklad_objednavky so ON so.order_id = r.order_id
      LEFT JOIN shop_orders o ON o.id = r.order_id
     WHERE r.sklad_polozka_id = ANY(${karty}::int[]) AND r.stav IN ('aktivni','chybi')
       AND (o.id IS NULL OR o.status = ${S.STAV_STORNOVANA} OR (so.drzet_do IS NOT NULL AND so.drzet_do < now()))
     LIMIT 50`;
  const zamcene = [];
  for (const k of kandidati) {
    if (await S.zkusZamknoutObjednavku(tx, k.order_id)) zamcene.push(k.order_id);
  }
  return zamcene;
}

async function kartyObjednavek(tx, orderIds) {
  if (!orderIds.length) return [];
  const r = await tx`
    SELECT sklad_polozka_id FROM sklad_potreby WHERE order_id = ANY(${orderIds}::text[])
    UNION SELECT sklad_polozka_id FROM sklad_rezervace WHERE order_id = ANY(${orderIds}::text[])`;
  return r.map((x) => x.sklad_polozka_id);
}

/** Nákupní cena za kus produktu (karta × počet ve vazbě), na haléře; ≥ 1 000 000 nebo neznámá = null. */
async function nakupZVazby(tx, vazby) {
  if (vazby.length !== 1) return null;
  const cena = await S.posledniNakupniCena(tx, vazby[0].sklad_polozka_id);
  if (cena === null || cena === undefined) return null;
  const n = Math.round((Number(cena) * vazby[0].pocet + Number.EPSILON) * 100) / 100;
  return Number.isFinite(n) && n >= 0 && n < 1_000_000 ? n : null;
}

const platitDo = (drzetDo) => (drzetDo ? new Date(new Date(drzetDo).getTime() - REZERVA_PLATBY_MIN * 60_000) : null);

// ── Založení objednávky ────────────────────────────────────────

/**
 * Založí objednávku z pokladny. `shop` je řádek e-shopu z klíče,
 * `katalog` řádek shop_katalog (brána). Vrací { orderId, orderNumber,
 * invoiceNumber, drzetDo, platitDo, opakovani }; chyby jako ChybaPokladny.
 * Kroky po commitu spustí sama (bez čekání na push).
 */
export async function zalozObjednavku(sql, log, shop, katalog, telo) {
  const d = overTeloObjednavky(telo, katalog);
  try {
    await brandForShopId(shop.id);
  } catch (err) {
    if (err instanceof BrandIncompleteError) throw chyba(503, 'identita');
    throw err;
  }
  const otisk = otiskObjednavky(d);
  const atribuce = atribuceZTela(d.marketing);

  const v = await S.transakceSkladu(sql, async (tx) => {
    // a) Klíč opakování. Souběžný požadavek se stejným klíčem počká na commit prvního.
    const [novy] = await tx`
      INSERT INTO pokladna_objednavky (shop_id, klic, otisk, dokoncuje_od)
      VALUES (${shop.id}, ${d.klic}, ${otisk}, now())
      ON CONFLICT (shop_id, klic) DO NOTHING RETURNING klic`;
    if (!novy) {
      const [p] = await tx`
        SELECT p.otisk, p.order_id, o.order_number, so.drzet_do
          FROM pokladna_objednavky p
          LEFT JOIN shop_orders o ON o.id = p.order_id
          LEFT JOIN sklad_objednavky so ON so.order_id = p.order_id
         WHERE p.shop_id = ${shop.id} AND p.klic = ${d.klic}`;
      if (p.otisk !== otisk) throw chyba(409, 'klic-pouzit', { orderId: p.order_id, orderNumber: p.order_number ?? null });
      return { opakovani: true, orderId: p.order_id, orderNumber: p.order_number, drzetDo: p.drzet_do };
    }

    // b) Ceny a limity kusů proti katalogu (FOR SHARE: změna ceny bere FOR UPDATE).
    const skus = d.zbozi.map((p) => p.sku);
    const produkty = await tx`
      SELECT p.id, p.sku, p.nazev, p.nazev_na_doklad, p.cena, p.zverejneno,
             (p.kolekce_id IS NULL OR k.zverejneno) AS kolekce_zverejnena
        FROM katalog_produkty p LEFT JOIN katalog_kolekce k ON k.id = p.kolekce_id
       WHERE p.shop_id = ${shop.id} AND p.sku = ANY(${skus}::text[])
       ORDER BY p.id
       FOR SHARE OF p`;
    const podleSku = new Map(produkty.map((p) => [p.sku, p]));
    const neznamy = skus.find((s) => !podleSku.has(s));
    if (neznamy) throw chyba(400, 'neznama-polozka', { sku: neznamy });
    const skryty = d.zbozi.find((p) => !podleSku.get(p.sku).zverejneno || !podleSku.get(p.sku).kolekce_zverejnena);
    if (skryty) throw chyba(409, 'nezverejneno', { sku: skryty.sku });
    if (d.zbozi.some((p) => podleSku.get(p.sku).cena !== p.price)) {
      throw chyba(409, 'cena-zmenena', { polozky: d.zbozi.map((p) => ({ sku: p.sku, cena: podleSku.get(p.sku).cena })) });
    }
    const moc = d.zbozi.find((p) => p.quantity > katalog.max_kusu_polozky);
    if (moc) throw chyba(409, 'prilis-kusu', { sku: moc.sku, max: katalog.max_kusu_polozky });
    if (d.zbozi.reduce((s, p) => s + p.quantity, 0) > katalog.max_kusu_objednavky) {
      throw chyba(409, 'prilis-kusu-objednavky', { max: katalog.max_kusu_objednavky });
    }
    const ocekavano = d.polozky.reduce((s, p) => s + p.price * p.quantity, 0);
    if (ocekavano !== d.totalPrice) throw chyba(409, 'soucet-nesedi', { ocekavano });

    // c) Sklad: uvolnit propadlé, zamknout karty, ověřit dostupnost.
    const nast = await S.nastaveniSkladu(tx, shop.id);
    const vedeSklad = S.rezervuje(nast.rezim); // Evidence nerezervuje (migrace 072)
    const ostry = nast.rezim === 'ostry';
    let vazby = [];
    let karty = [];
    if (vedeSklad) {
      vazby = await tx`
        SELECT sku, sklad_polozka_id, pocet FROM sklad_vazby
         WHERE shop_id = ${shop.id} AND sku = ANY(${skus}::text[]) ORDER BY sklad_polozka_id`;
      const { potreba, bezVazby } = potrebaKaret(d.zbozi, vazby);
      if (ostry && bezVazby.length) throw chyba(409, 'bez-skladu', { sku: bezVazby[0] });
      const kartyZbozi = [...potreba.keys()];
      const propadle = await uvolniPropadle(tx, kartyZbozi);
      karty = await S.zamkniKarty(tx, [...kartyZbozi, ...(await kartyObjednavek(tx, propadle))]);
      for (const id of propadle) await S.srovnejObjednavku(tx, id);
      const stav = await S.stavKaret(tx, kartyZbozi);
      const chybi = chybejiciKusy(d.zbozi, vazby, stav, potreba);
      if (ostry && chybi.length) throw chyba(409, 'nedostatek', { chybi });
    }

    // d) Číslo z řady (zámek řádku řady do commitu). Bez řady nikdy „poslední + 1“.
    const [rada] = await tx`
      SELECT 1 FROM invoice_number_series
       WHERE shop_id = ${shop.id} AND entity_type = 'objednavka' AND active = TRUE LIMIT 1`;
    if (!rada) throw chyba(503, 'rada-chybi');
    const orderNumber = await prideleneCisloObjednavky(tx, shop.id);
    const orderId = generateId();
    const c = d.customer;
    const sh = d.shipping;

    // e) Objednávka: sloupce jako POST /api/eshop/orders (src/routes/eshop-api.js).
    const [o] = await tx`
      INSERT INTO shop_orders (
        id, shop_id, order_number, status, payment_method, shipping_method,
        first_name, last_name, company, ic, dic,
        email, phone, address, city, zip, country,
        shipping_first_name, shipping_last_name, shipping_company,
        shipping_phone, shipping_address, shipping_city, shipping_zip,
        pickup_point_id, pickup_point_name,
        total_price, invoice_number, ip_address, paid_at,
        utm_source_first, utm_medium_first, utm_campaign_first, utm_term_first, utm_content_first,
        click_id_kind_first, click_id_first, referrer_host_first, landing_page_first, touch_first_at,
        utm_source_last, utm_medium_last, utm_campaign_last, utm_term_last, utm_content_last,
        click_id_kind_last, click_id_last, referrer_host_last, landing_page_last, touch_last_at,
        attribution_consent
      ) VALUES (
        ${orderId}, ${shop.id}, ${orderNumber}, ${d.stav},
        ${PLATBY[d.platba]},
        ${text(sh.method, 200)},
        ${text(c.firstName)}, ${text(c.lastName)},
        ${text(c.company)}, ${text(c.ic)}, ${text(c.dic)},
        ${d.email}, ${text(c.phone)},
        ${text(c.address)}, ${text(c.city)}, ${text(c.zip)},
        ${text(c.stat) || 'Česká republika'},
        ${text(c.shippingFirstName ?? c.firstName)},
        ${text(c.shippingLastName ?? c.lastName)},
        ${text(c.shippingCompany ?? c.company)},
        ${text(c.shippingPhone ?? c.phone)},
        ${text(c.shippingAddress ?? c.address)},
        ${text(c.shippingCity ?? c.city)},
        ${text(c.shippingZip ?? c.zip)},
        ${text(String(sh.pickupPointId ?? ''), 100)},
        ${text(sh.pickupPointName)},
        ${d.totalPrice}, '', ${d.ipAddress}, NULL,
        ${atribuce.utm_source_first}, ${atribuce.utm_medium_first}, ${atribuce.utm_campaign_first},
        ${atribuce.utm_term_first}, ${atribuce.utm_content_first},
        ${atribuce.click_id_kind_first}, ${atribuce.click_id_first}, ${atribuce.referrer_host_first},
        ${atribuce.landing_page_first}, ${atribuce.touch_first_at},
        ${atribuce.utm_source_last}, ${atribuce.utm_medium_last}, ${atribuce.utm_campaign_last},
        ${atribuce.utm_term_last}, ${atribuce.utm_content_last},
        ${atribuce.click_id_kind_last}, ${atribuce.click_id_last}, ${atribuce.referrer_host_last},
        ${atribuce.landing_page_last}, ${atribuce.touch_last_at},
        ${atribuce.attribution_consent}
      )
      RETURNING id, shop_id, created_at`;

    // f) Položky: název a cena z katalogu, nákupní cena ze skladu.
    for (const p of d.polozky) {
      const produkt = podleSku.get(p.sku);
      if (!produkt) {
        await tx`
          INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, product_id, cost_price, cost_price_vat_included)
          VALUES (${orderId}, ${p.sku}, '', ${p.name || p.sku}, ${p.quantity}, ${p.price}, NULL, NULL, NULL)`;
        continue;
      }
      const vlastni = vazby.filter((x) => x.sku === p.sku);
      const nakup = await nakupZVazby(tx, vlastni);
      const kod = vlastni.length === 1 && vlastni[0].pocet === 1
        ? (await tx`SELECT kod FROM sklad_polozky WHERE id = ${vlastni[0].sklad_polozka_id}`)[0]?.kod ?? ''
        : '';
      await tx`
        INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, product_id, cost_price, cost_price_vat_included)
        VALUES (${orderId}, ${p.sku}, ${kod}, ${produkt.nazev_na_doklad || produkt.nazev}, ${p.quantity}, ${p.price},
                ${String(produkt.id)}, ${nakup}, ${nakup === null ? null : false})`;
    }

    // g) Rezervace: v ostrém režimu musí všechno skončit `aktivni`.
    let drzetDo = null;
    if (vedeSklad) {
      await S.zamkniObjednavku(tx, orderId);
      await S.zacniSledovat(tx, o, 'pokladna');
      await S.srovnejObjednavku(tx, orderId);
      if (ostry) {
        const nekryte = await tx`SELECT sklad_polozka_id FROM sklad_rezervace WHERE order_id = ${orderId} AND stav <> 'aktivni'`;
        if (nekryte.length) {
          const stav = await S.stavKaret(tx, karty);
          const { potreba } = potrebaKaret(d.zbozi, vazby);
          throw chyba(409, 'nedostatek', { chybi: chybejiciKusy(d.zbozi, vazby, stav, potreba) });
        }
      }
      drzetDo = (await tx`SELECT drzet_do FROM sklad_objednavky WHERE order_id = ${orderId}`)[0].drzet_do;
    }

    // h) Ověřený součet ke klíči.
    await tx`UPDATE pokladna_objednavky SET order_id = ${orderId}, celkem = ${d.totalPrice} WHERE shop_id = ${shop.id} AND klic = ${d.klic}`;
    if (karty.length) await S.overKryti(tx, karty);
    return { opakovani: false, orderId, orderNumber, drzetDo };
  }, { opakovat: kolizeCisla }).catch((err) => {
    if (err instanceof S.ChybaSkladu) throw chyba(409, err.kod === 'kryti' ? 'nedostatek' : err.kod, err.detail);
    throw err;
  });

  // Kroky po commitu: nová objednávka má výpůjčku od INSERTu, opakování si ji musí vzít.
  const muze = v.opakovani ? await vypujcka(sql, shop.id, d.klic) : true;
  if (muze) {
    await dokonciKroky(sql, log, shop, d.klic, v.orderId).catch((err) =>
      log?.error?.({ err: { name: err.name, code: err.code, message: err.message }, objednavka: v.orderId }, 'pokladna: kroky po založení selhaly'));
  }
  return {
    orderId: v.orderId, orderNumber: v.orderNumber, invoiceNumber: '',
    drzetDo: v.drzetDo ?? null, platitDo: platitDo(v.drzetDo), opakovani: v.opakovani,
  };
}

/** Výpůjčka kroků po commitu na 2 minuty: true = můžu je dokončit já. */
export async function vypujcka(sql, shopId, klic) {
  const r = await sql`
    UPDATE pokladna_objednavky SET dokoncuje_od = now()
     WHERE shop_id = ${shopId} AND klic = ${klic} AND order_id IS NOT NULL AND dokonceno_at IS NULL
       AND (dokoncuje_od IS NULL OR dokoncuje_od < now() - interval '2 minutes')
    RETURNING klic`;
  return r.length > 0;
}

/**
 * Kroky po commitu (idempotentní): CRM jen bez crm_contact_id, zálohovka
 * u převodu jen jednou (issueProformaForOrder), push o nové objednávce
 * jednou díky dokonceno_at. Pak outbox problémů. Volající drží výpůjčku.
 */
export async function dokonciKroky(sql, log, shop, klic, orderId) {
  const [o] = await sql`SELECT * FROM shop_orders WHERE id = ${orderId} AND shop_id = ${shop.id}`;
  if (!o) return false;
  if (!o.crm_contact_id && !o.crm_company_id) {
    try {
      const { contactId, companyId } = await upsertCustomerToCRM(sql, shop, {
        email: o.email, firstName: o.first_name, lastName: o.last_name,
        company: o.company, phone: o.phone, city: o.city, country: o.country || 'Česká republika',
      });
      if (contactId || companyId) {
        await sql`UPDATE shop_orders SET crm_contact_id = ${contactId}, crm_company_id = ${companyId} WHERE id = ${orderId}`;
      }
    } catch (err) {
      log?.warn?.({ err: { name: err.name, message: err.message }, objednavka: orderId }, 'pokladna: CRM selhalo (nekritické)');
    }
  }
  if (o.payment_method === PLATBY.transfer) await issueProformaForOrder(sql, log, orderId);

  const [hotovo] = await sql`
    UPDATE pokladna_objednavky SET dokonceno_at = now()
     WHERE shop_id = ${shop.id} AND klic = ${klic} AND dokonceno_at IS NULL RETURNING klic`;
  if (hotovo) {
    sendPushToAll({
      title: `Nová objednávka – ${shop.name}`,
      body: `#${o.order_number} · ${o.first_name} ${o.last_name} · ${Number(o.total_price)} CZK`,
      url: `/ucetnictvi/objednavky/${orderId}`,
    }, 'new_order', { shopId: shop.id })
      .then(({ odeslano, selhalo, duvod }) => {
        if (!odeslano) log?.warn?.({ orderNumber: o.order_number, selhalo, duvod }, 'Push o nové objednávce neodešel');
      })
      .catch((err) => log?.error?.({ err, orderNumber: o.order_number }, 'Push o nové objednávce selhal'));
  }
  void odesliUpozorneni(sql, log).catch((err) => log?.warn?.({ err }, 'pokladna: upozornění neodešla'));
  return Boolean(hotovo);
}

/**
 * Pojistka tiku: kroky po commitu, které nikdo nedokončil (pád po
 * commitu, ztracená odpověď bez opakování). Starší než 5 minut, mladší
 * než 3 dny.
 */
export async function dokonciNedokoncene(sql, log, { jenEshopy = null } = {}) {
  const radky = await sql`
    SELECT p.shop_id, p.klic, p.order_id, s.id, s.name, s.slug
      FROM pokladna_objednavky p JOIN shops s ON s.id = p.shop_id
     WHERE p.order_id IS NOT NULL AND p.dokonceno_at IS NULL
       AND p.created_at < now() - interval '5 minutes' AND p.created_at > now() - interval '3 days'
       ${jenEshopy ? sql`AND p.shop_id = ANY(${jenEshopy}::int[])` : sql``}
     ORDER BY p.created_at LIMIT 20`;
  let dokonceno = 0;
  for (const r of radky) {
    if (!(await vypujcka(sql, r.shop_id, r.klic))) continue;
    try {
      if (await dokonciKroky(sql, log, { id: r.shop_id, name: r.name, slug: r.slug }, r.klic, r.order_id)) dokonceno += 1;
    } catch (err) {
      log?.error?.({ err: { name: err.name, code: err.code, message: err.message }, objednavka: r.order_id }, 'pokladna: dokončení kroků z tiku selhalo');
    }
  }
  return dokonceno;
}

// ── Rezervace pro platbu kartou ────────────────────────────────

/**
 * Obnoví nebo prodlouží držení kusů nezaplacené karty před relací Stripe
 * (`{}`), nebo je podrží po zaplacení (`{ platbaPrijata: true }` z webhooku).
 */
export async function obnovRezervaci(sql, shop, orderId, { platbaPrijata = false } = {}) {
  const [o0] = await sql`
    SELECT o.id, o.status, o.payment_method, o.created_at,
           EXISTS (SELECT 1 FROM pokladna_objednavky p WHERE p.order_id = o.id) AS z_pokladny
      FROM shop_orders o WHERE o.id = ${orderId} AND o.shop_id = ${shop.id}`;
  if (!o0) throw chyba(404, 'nenalezeno');
  if (UZAVRENE.includes(o0.status)) throw chyba(409, 'objednavka-uzavrena');
  if (o0.payment_method !== PLATBY.card) throw chyba(409, 'jina-platba');
  if (!o0.z_pokladny && Date.now() - new Date(o0.created_at).getTime() < 2 * 60_000) throw chyba(409, 'objednavka-se-zaklada');

  return S.transakceSkladu(sql, async (tx) => {
    await S.zamkniObjednavku(tx, orderId);
    const [o] = await tx`SELECT id, shop_id, created_at, status FROM shop_orders WHERE id = ${orderId} AND shop_id = ${shop.id}`;
    if (!o) throw chyba(404, 'nenalezeno');
    if (UZAVRENE.includes(o.status)) throw chyba(409, 'objednavka-uzavrena');
    await S.zacniSledovat(tx, o, 'dorovnani');
    const potreb = await tx`SELECT 1 FROM sklad_potreby WHERE order_id = ${orderId} LIMIT 1`;
    if (!potreb.length) throw chyba(409, 'bez-skladu');

    const nast = await S.nastaveniSkladu(tx, shop.id);
    const [{ drzet: navrh, ted }] = await tx`
      SELECT CASE WHEN ${platbaPrijata}::boolean THEN now() + make_interval(mins => ${nast.lhuta_karty_min})
                  ELSE least(now() + make_interval(mins => ${nast.lhuta_karty_min}),
                             so.objednavka_at + make_interval(hours => ${nast.max_drzeni_karty_h})) END AS drzet,
             now() AS ted
        FROM sklad_objednavky so WHERE so.order_id = ${orderId}`;
    if (!platbaPrijata && navrh.getTime() - ted.getTime() < MIN_DRZENI_MIN * 60_000) throw chyba(409, 'drzeni-vycerpano');
    await tx`UPDATE sklad_objednavky SET drzet_do = ${navrh}, uvolneno_lhutou = FALSE WHERE order_id = ${orderId}`;
    await S.srovnejObjednavku(tx, orderId, { obnovit: true });

    const rezervace = await tx`
      SELECT v.sku, r.mnozstvi, r.stav
        FROM sklad_rezervace r
        LEFT JOIN LATERAL (SELECT sku FROM sklad_vazby WHERE shop_id = ${shop.id} AND sklad_polozka_id = r.sklad_polozka_id ORDER BY sku LIMIT 1) v ON TRUE
       WHERE r.order_id = ${orderId} AND r.stav IN ('aktivni','chybi')
       ORDER BY r.sklad_polozka_id, r.kolo`;
    const chybi = rezervace.filter((r) => r.stav !== 'aktivni');
    if (chybi.length && !platbaPrijata) {
      throw chyba(409, 'nedostatek', { chybi: chybi.map((r) => ({ sku: r.sku, pozadovano: r.mnozstvi })) });
    }
    // Zaplaceno bez zboží: srovnejObjednavku vede u zaplacené problém sám;
    // tady ještě není `Zaplaceno` (webhook ho zapíše až po této odpovědi).
    if (chybi.length) {
      await S.zapisProblem(tx, {
        druh: 'zaplaceno-bez-zbozi', predmet: `obj:${orderId}`, shopId: shop.id, orderId,
        text: `Objednávka zaplacená kartou nemá všechno zboží na skladě (${chybi.map((r) => `${r.sku ?? 'zboží'} ${r.mnozstvi} ks`).join(', ')}). Doobjednejte nebo domluvte se zákazníkem.`,
        push: nast.rezim === 'ostry',
      });
    }
    const [so] = await tx`SELECT drzet_do FROM sklad_objednavky WHERE order_id = ${orderId}`;
    const drzetDo = so.drzet_do ?? navrh;
    return { ok: true, drzetDo, platitDo: platitDo(drzetDo), rezervace: rezervace.map((r) => ({ sku: r.sku, mnozstvi: r.mnozstvi, stav: r.stav })) };
  }).catch((err) => {
    if (err instanceof S.ChybaSkladu) throw chyba(409, err.kod === 'kryti' ? 'nedostatek' : err.kod, err.detail);
    throw err;
  });
}

// ── Změna způsobu platby ───────────────────────────────────────

/**
 * Nezaplacená karta → převod nebo dobírka: řádek DOBIRKA podle mantinelu,
 * total_price = Σ položek, stav Přijata, ověřený součet ke klíči, srovnání
 * skladu (převod dostane lhůtu převodu, dobírka drží do odeslání).
 */
export async function zmenPlatbu(sql, log, shop, katalog, orderId, b) {
  const cil = b && typeof b === 'object' && ['transfer', 'cod'].includes(b.paymentMethod) ? b.paymentMethod : null;
  if (!cil) throw chyba(400, 'neplatna-data', { pole: 'paymentMethod' });
  let dobirkaKc = null;
  if (cil === 'cod') {
    if (!celeCislo(b.dobirkaKc) || b.dobirkaKc < 0 || b.dobirkaKc > katalog.dobirka_max_kc) throw chyba(400, 'neplatna-data', { pole: 'dobirkaKc' });
    dobirkaKc = b.dobirkaKc;
  } else if (b.dobirkaKc !== undefined && b.dobirkaKc !== null) {
    throw chyba(400, 'neplatna-data', { pole: 'dobirkaKc' });
  }

  const v = await S.transakceSkladu(sql, async (tx) => {
    await S.zamkniObjednavku(tx, orderId);
    const [p] = await tx`SELECT klic FROM pokladna_objednavky WHERE order_id = ${orderId} AND shop_id = ${shop.id}`;
    const [o0] = await tx`SELECT id FROM shop_orders WHERE id = ${orderId} AND shop_id = ${shop.id}`;
    if (!o0) throw chyba(404, 'nenalezeno');
    if (!p) throw chyba(409, 'mimo-pokladnu');
    const nast = await S.nastaveniSkladu(tx, shop.id);
    const vedeSklad = S.rezervuje(nast.rezim); // Evidence nerezervuje (migrace 072)
    const karty = vedeSklad ? await S.zamkniKarty(tx, await kartyObjednavek(tx, [orderId])) : [];
    const [o] = await tx`SELECT * FROM shop_orders WHERE id = ${orderId} AND shop_id = ${shop.id} FOR UPDATE`;

    if (o.payment_method === PLATBY[cil]) {
      return { ok: true, totalPrice: Number(o.total_price), status: o.status, uzPrepnuto: true };
    }
    if (o.payment_method !== PLATBY.card || o.paid_at || !STAVY_KARTY_K_PREPNUTI.includes(o.status)) {
      throw chyba(409, 'objednavka-uzavrena');
    }
    await tx`DELETE FROM shop_order_items WHERE order_id = ${orderId} AND upper(btrim(sku)) = 'DOBIRKA'`;
    if (cil === 'cod') {
      await tx`
        INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, product_id, cost_price, cost_price_vat_included)
        VALUES (${orderId}, 'DOBIRKA', '', 'Dobírka', 1, ${dobirkaKc}, NULL, NULL, NULL)`;
    }
    const [{ soucet }] = await tx`SELECT COALESCE(SUM(price * quantity), 0)::int AS soucet FROM shop_order_items WHERE order_id = ${orderId}`;
    if (soucet < 1) throw chyba(409, 'soucet-nesedi', { ocekavano: soucet });
    await tx`
      UPDATE shop_orders SET payment_method = ${PLATBY[cil]}, total_price = ${soucet}, status = ${STAV_PRIJATA}, modified_at = NOW()
       WHERE id = ${orderId}`;
    await tx`UPDATE pokladna_objednavky SET celkem = ${soucet} WHERE shop_id = ${shop.id} AND klic = ${p.klic}`;
    if (vedeSklad) {
      // Lhůtu převodu spočítá srovnání od vzniku; karta už nedrží.
      await tx`UPDATE sklad_objednavky SET drzet_do = NULL WHERE order_id = ${orderId}`;
      await S.srovnejObjednavku(tx, orderId, { obnovit: true });
      if (nast.rezim === 'ostry') {
        const nekryte = await tx`SELECT 1 FROM sklad_rezervace WHERE order_id = ${orderId} AND stav = 'chybi' LIMIT 1`;
        if (nekryte.length) throw chyba(409, 'nedostatek', {});
      }
      if (karty.length) await S.overKryti(tx, karty);
    }
    return { ok: true, totalPrice: soucet, status: STAV_PRIJATA, uzPrepnuto: false };
  }).catch((err) => {
    if (err instanceof S.ChybaSkladu) throw chyba(409, err.kod === 'kryti' ? 'nedostatek' : err.kod, err.detail);
    throw err;
  });

  if (!v.uzPrepnuto) {
    if (cil === 'transfer') await issueProformaForOrder(sql, log, orderId);
    void odesliUpozorneni(sql, log).catch((err) => log?.warn?.({ err }, 'pokladna: upozornění neodešla'));
  }
  return v;
}
