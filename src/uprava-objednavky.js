// ============================================================
// Úprava položek přijaté objednávky (migrace 104)
// ============================================================
//
// Požadavek majitele 27. 12. 2026: zákazník chce jiný produkt, nebo je
// produkt vyprodaný a zákazník si vybere jiný či ho z objednávky vypustí.
// Na detailu objednávky (záložka Základní informace, tužka v kartě Položky)
// jde produkt vyměnit, přidat, odebrat, změnit počet i cenu. Nový produkt
// jen z katalogu téhož e-shopu (src/katalog-objednavky.js).
//
// **Kdy to nejde** (prekazkaUpravy): stornovaná nebo vyřízená objednávka,
// vystavená faktura, objednávka z nabídky (mění se nabídkou), odeslaná do
// skladu, běžící expedice, balík převzatý Zásilkovnou, nedokončená platba
// kartou (Stripe by strhl původní částku), nejistý výsledek podání balíku.
//
// **Peníze.** Celkem = součet řádků + to, co objednávka nesla mimo řádky
// (starší objednávky bez řádku dopravy). Procentní sleva se přepočítá ze
// zboží. Zaplacená objednávka nejde zdražit: doplatek by neměl na čem
// přijít; zlevnění ukáže, kolik zákazníkovi vrátit (vrací se ručně).
// Nezaplacená zálohová faktura se přepíše na místě, číslo a variabilní
// symbol zůstanou; zákazníkovi ji znovu pošle obsluha.
//
// **Dobírka.** Podané zásilce se změní dobírka u Zásilkovny (zmenDobirku,
// ověří se čtením) a štítek stačí vytisknout znovu. Když to Zásilkovna
// u zásilky nedovolí, zásilka se zruší a balík se podá znovu přes web
// e-shopu, s novým číslem. Když neodpoví, objednávka se nezmění vůbec: jinak
// by zákazník platil při převzetí jinou částku, než má na faktuře.
//
// **Sklad.** Kusy, které už pro objednávku dorazily a nová podoba je nechce,
// vrátí vratka do skladu. Rozpad vydaných objednávek bez dodávky se
// přepočítá, značka „všechno ze skladu“ se smaže.
//
// Pořadí zámků: 52_001 (vyřízení) → 52_010 (balík) → vydané objednávky
// FOR UPDATE podle id → 52_006 (sklad objednávky) → karty.

import { katalogObjednavky, klicSku } from './katalog-objednavky.js';
import { POMOCNE_SKU } from './katalog.js';
import { desetinneCislo, zapisUdalostNakupu } from './nakupni-doklady.js';
import { ChybaDobirky, zmenDobirku, zrusZasilku } from './packeta.js';
import { ZAMEK_BALIKU, podejBalik } from './balik-po-zaplaceni.js';
import { ZAMEK_VYRIZENI } from './vyrizeni-objednavky.js';
import { STAVY_BEZ_ROZPADU, maDodavku, navrhRozpadu, ulozRozpad } from './rozpad-nakupu.js';
import * as S from './sklad.js';
import crypto from 'node:crypto';

export const MAX_RADKU = 100;
export const MAX_KUSU_RADKU = 999;
/** Skryté řádky formuláře pro nové položky, po jednom je ukazuje tlačítko Přidat položku. */
export const NOVYCH_RADKU = 20;
/** Web podává balík dobírky hned při vzniku objednávky; do té doby by úprava minula zásilku. */
const ZAKLADANI_MIN = 5;
/** Běžící expedice, která se nehlásí déle, je spadlá a úpravu nedrží. */
const BEH_EXPEDICE_MIN = 60;

/** Stavy, ve kterých Zásilkovna balík nemá; ostatní (i cesta zpátky) úpravu zavírají. */
const BALIK_NEPREVZAT = Object.freeze(['', 'received data', 'cancelled', 'unknown']);

const haleru = (n) => Math.round(Number(n) * 100);
const kc = (h) => h / 100;

/** Proč položky teď nejde upravit. Kódy z prekazkaUpravy. */
export const PREKAZKY_UPRAVY = Object.freeze({
  stornovana: 'Objednávka je stornovaná.',
  vyrizena: 'Objednávka je vyřízená, položky už měnit nejde.',
  faktura: 'K objednávce je vystavená faktura. Rozdíl vyřešte dobropisem.',
  nabidka: 'Objednávka vznikla ze schválené nabídky, položky se tu měnit nedají.',
  sklad: 'Objednávka je odeslaná do skladu. Domluvte se se skladem, zrušte označení v řádku Sklad a pak položky upravte.',
  expedice: 'Právě běží expedice do skladu. Zkuste to za chvíli.',
  prevzata: 'Zásilkovna už balík převzala, položky měnit nejde.',
  platba: 'Platba kartou není potvrzená. Upravit půjde, až bude zaplaceno.',
  mena: 'Objednávka není v korunách, položky se tu měnit nedají.',
  zaklada: 'Objednávka právě vznikla a e-shop k ní zakládá balík. Zkuste to za pár minut.',
  balik: 'Podání balíku nemá jistý výsledek. Nejdřív ověřte zásilku v Zásilkovně a balík podejte ikonou v záhlaví.',
});

/** Chyby uložení (?error=polozky-<kod>). Kódy překážek platí taky. */
export const CHYBY_UPRAVY = Object.freeze({
  ...PREKAZKY_UPRAVY,
  zmena: 'Objednávku mezitím změnil někdo jiný. Zkontrolujte položky a úpravu zadejte znovu.',
  pocet: `Počet musí být celé číslo od 1 do ${MAX_KUSU_RADKU}.`,
  cena: 'Cena musí být částka v korunách, nejvýš se dvěma desetinnými místy a bez minusu.',
  katalog: 'Vybraný produkt není v katalogu tohoto e-shopu, nebo se neprodává. Vyberte ho znovu ze seznamu.',
  prazdna: 'V objednávce musí zůstat aspoň jeden produkt. Když zákazník nechce nic, objednávku stornujte.',
  radky: 'Objednávka má moc řádků.',
  celkem: 'Celková cena musí být aspoň 1 Kč.',
  zaplaceno: 'Objednávka je zaplacená a nová cena je vyšší než platba. Snižte cenu produktu, nebo rozdíl prodejte novou objednávkou.',
  parovani: 'K zálohové faktuře už je spárovaná platba, která ji celou nepokryla. Nejdřív vyřešte platbu v Bance.',
  'sklad-vydano': 'Část zboží už sklad pro tuto objednávku vydal. Nejdřív ji vraťte v Obchod → Sklad → Vratka.',
  'sklad-chyba': 'Sklad úpravu nepřijal, objednávka se nezměnila. Zkuste to znovu.',
  'dobirka-pozde': 'Zásilkovna už má balík u sebe a dobírku nezmění. Objednávka se nezměnila.',
  'dobirka-zasilka': 'Zásilkovna číslo zásilky nezná, dobírku změnit nejde. Objednávka se nezměnila.',
  'dobirka-nejiste': 'Zásilkovna změnu dobírky nepotvrdila. Objednávka se nezměnila, dobírku u zásilky ale zkontrolujte v klientské sekci Zásilkovny a úpravu zkuste znovu.',
});

export class ChybaUpravy extends Error {
  constructor(kod, detail = null) {
    super(`uprava objednavky: ${kod}`);
    this.kod = kod;
    this.detail = detail;
  }
}

// ── Čisté funkce ───────────────────────────────────────────────

export const jePomocny = (p) => POMOCNE_SKU.includes(klicSku(p?.sku));

/** Procenta slevy z názvu řádku („Sleva s kódem VLNENKA5 (5 %)“), jinak null. */
export function procentaSlevy(polozka) {
  if (klicSku(polozka?.sku) !== 'SLEVA-REG') return null;
  const m = String(polozka.name ?? '').match(/\((\d{1,2}(?:[.,]\d{1,2})?)\s*%\)/);
  const n = m ? Number(m[1].replace(',', '.')) : 0;
  return n > 0 && n < 100 ? n : null;
}

const soucet = (radky) => radky.reduce((s, r) => s + haleru(r.price) * Number(r.quantity), 0);
const zbozi = (radky) => radky.filter((r) => !jePomocny(r));
/** Sleva v haléřích jako na webu: celé koruny ze zboží. */
const slevaZeZbozi = (radky, pct) => -Math.round((kc(soucet(zbozi(radky))) * pct) / 100) * 100;

/**
 * Procenta, podle kterých se sleva přepočítá: jen když jimi vychází i teď
 * (na korunu). Jinak byla sleva počítaná jinak a zůstává ruční částkou.
 */
export function automatickaSleva(polozka, polozky) {
  const pct = procentaSlevy(polozka);
  if (pct === null) return null;
  return Math.abs(slevaZeZbozi(polozky, pct) - haleru(polozka.price) * Number(polozka.quantity)) <= 100 ? pct : null;
}

/** Otisk položek a celkové ceny: formulář ho nese a uložení pozná cizí změnu. */
export function otiskObjednavky(order, polozky) {
  const data = [String(order.total_price), ...polozky.map((p) => [p.id, p.sku, p.quantity, String(p.price)])];
  return crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex').slice(0, 20);
}

/**
 * Řádky z formuláře: radek_<i>_id (řádek objednávky, prázdné = nový),
 * _volba ('=' nechat, '' odebrat, jinak SKU z katalogu), _ks, _cena.
 * `poradi` = čísla řádků, jak je člověk seřadil („0,2,1“): řádek dostane
 * svou pozici, bez platného seznamu žádnou a pořadí se nemění.
 */
export function radkyFormulare(b = {}) {
  const radky = [];
  const hodnota = (i, pole) => { const v = b[`radek_${i}_${pole}`]; return typeof v === 'string' ? v.trim() : ''; };
  const poradi = typeof b.poradi === 'string' && /^\d{1,3}(,\d{1,3})*$/.test(b.poradi) ? b.poradi.split(',').map(Number) : [];
  for (let i = 0; i < MAX_RADKU + NOVYCH_RADKU; i++) {
    if (!Object.hasOwn(b, `radek_${i}_volba`)) continue;
    const id = hodnota(i, 'id');
    radky.push({ id: /^\d{1,9}$/.test(id) ? Number(id) : null, volba: hodnota(i, 'volba'), ks: hodnota(i, 'ks'), cena: hodnota(i, 'cena') });
    if (poradi.includes(i)) radky.at(-1).pozice = poradi.indexOf(i);
  }
  return radky;
}

/**
 * Nová podoba položek. `polozky` = řádky shop_order_items, `radky`
 * z radkyFormulare, `katalog` z katalogObjednavky, `celkem` = total_price.
 * Řádek objednávky, který ve formuláři chybí, zůstává (odebrat jde jen
 * výslovně); řádek bez pozice drží místo za předchozím. Vyhazuje ChybaUpravy. Vrací { po, celkem, zmeneno, zmenaZbozi }.
 */
export function sestavUpravu({ polozky, radky, katalog, celkem }) {
  const podleSku = new Map(katalog.map((k) => [k.sku, k]));
  const formular = new Map(radky.filter((r) => r.id !== null).map((r) => [r.id, r]));
  const zPole = (r, puvodni) => {
    if (!/^\d{1,3}$/.test(r.ks || '1') || Number(r.ks || 1) < 1) throw new ChybaUpravy('pocet');
    const c = desetinneCislo(r.cena, { mist: 2, cele: 7 });
    if (c === null || (c === '' && puvodni === null)) throw new ChybaUpravy('cena');
    return { quantity: Number(r.ks || 1), price: c === '' ? puvodni : Number(c) };
  };
  const zKatalogu = (r) => {
    const k = podleSku.get(klicSku(r.volba));
    if (!k) throw new ChybaUpravy('katalog');
    const { quantity, price } = zPole(r, k.cena);
    if (price < 0) throw new ChybaUpravy('cena');
    return {
      sku: k.sku, name: k.nazev, quantity, price, product_id: k.produktId, supplier_code: k.kod,
      cost_price: k.nakup, cost_price_vat_included: k.nakup === null ? null : false,
    };
  };

  const po = [];
  const pozice = new Map();
  let posledni = -1;
  for (const p of polozky) {
    const r = formular.get(p.id);
    posledni = r?.pozice ?? posledni;
    pozice.set(p.id, posledni);
    if (!r) { po.push({ ...p }); continue; }
    if (r.volba === '') continue;
    const jiny = r.volba !== '=' && klicSku(r.volba) !== klicSku(p.sku);
    if (jePomocny(p)) {
      if (jiny) throw new ChybaUpravy('katalog');
      if (automatickaSleva(p, polozky) !== null) { po.push({ ...p }); continue; }
      const { price } = zPole({ ...r, ks: '1' }, Number(p.price));
      // Sleva je záporná, doprava a dobírka ne.
      if (klicSku(p.sku) === 'SLEVA-REG' ? price > 0 : price < 0) throw new ChybaUpravy('cena');
      po.push({ ...p, price });
    } else if (jiny) {
      po.push({ id: p.id, ...zKatalogu(r) });
    } else {
      const { quantity, price } = zPole(r, Number(p.price));
      if (price < 0) throw new ChybaUpravy('cena');
      po.push({ ...p, quantity, price });
    }
  }
  for (const r of radky) {
    if (r.id !== null || !r.volba || r.volba === '=') continue;
    const novy = { id: null, ...zKatalogu(r) };
    pozice.set(novy, r.pozice ?? Infinity);
    po.push(novy);
  }
  const misto = (p) => pozice.get(p.id ?? p);
  po.sort((a, b) => (misto(a) === misto(b) ? 0 : misto(a) - misto(b)));

  if (po.length > MAX_RADKU) throw new ChybaUpravy('radky');
  if (!zbozi(po).length) throw new ChybaUpravy('prazdna');
  for (const p of po) {
    const pct = p.id === null ? null : automatickaSleva(p, polozky);
    if (pct !== null && jePomocny(p)) { p.price = kc(slevaZeZbozi(po, pct)); p.quantity = 1; }
  }

  const mimo = haleru(celkem) - soucet(polozky);
  const nove = soucet(po) + mimo;
  if (nove < 100) throw new ChybaUpravy('celkem');
  const klic = (r) => JSON.stringify([r.id, klicSku(r.sku), Number(r.quantity), haleru(r.price)]);
  const kusy = (radkyZbozi) => {
    const m = new Map();
    for (const r of zbozi(radkyZbozi)) m.set(klicSku(r.sku), (m.get(klicSku(r.sku)) ?? 0) + Number(r.quantity));
    return JSON.stringify([...m].sort());
  };
  return {
    po, celkem: kc(nove),
    zmeneno: JSON.stringify(polozky.map(klic)) !== JSON.stringify(po.map(klic)),
    zmenaZbozi: kusy(polozky) !== kusy(po),
  };
}

// ── Stav objednávky pro úpravu ─────────────────────────────────

/** Podklady pro překážku a peníze úpravy (detail i uložení). */
export async function stavUpravy(db, order) {
  const [r] = await db`
    SELECT EXISTS (SELECT 1 FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued' AND status <> 'Storno')
           OR EXISTS (SELECT 1 FROM sklad_doklady WHERE order_id = ${order.id} AND druh = 'vydej')          AS faktura,
           EXISTS (SELECT 1 FROM nabidky WHERE shop_order_id = ${order.id})                                 AS nabidka,
           EXISTS (SELECT 1 FROM warehouse_dispatches WHERE shop_id = ${order.shop_id} AND status = 'probiha'
                      AND started_at > now() - make_interval(mins => ${BEH_EXPEDICE_MIN}))                  AS expedice,
           (SELECT COALESCE(btrim(warehouse_email), '') <> '' FROM shops WHERE id = ${order.shop_id})       AS ma_sklad,
           (SELECT kod = 'nejiste' OR (kod = 'bez-odpovedi' AND posledni_pokus_at > now() - make_interval(mins => ${ZAKLADANI_MIN}))
              FROM podani_baliku WHERE order_id = ${order.id})                                              AS balik_nejisty,
           ${order.created_at}::timestamptz > now() - make_interval(mins => ${ZAKLADANI_MIN})               AS nova`;
  const [zalohova] = await db`
    SELECT id, number, status, total_amount FROM accounting_invoices
     WHERE order_id = ${order.id} AND type = 'proforma' AND status <> 'Storno'
     ORDER BY (status = 'Zaplacena') DESC, created_at DESC, id DESC LIMIT 1`;
  const [posledni] = await db`
    SELECT zaplaceno FROM objednavky_upravy WHERE order_id = ${order.id} AND zaplaceno IS NOT NULL ORDER BY id DESC LIMIT 1`;

  const dobirka = order.payment_method === S.PLATBA_DOBIRKOU;
  const prevod = order.payment_method === S.PLATBA_PREVODEM;
  // Kolik zákazník zaplatil: převod podle zálohovky, karta podle ceny před první úpravou.
  let zaplaceno = null;
  if (prevod) zaplaceno = zalohova?.status === 'Zaplacena' ? Number(zalohova.total_amount) : null;
  else if (!dobirka && (order.paid_at || order.status === 'Zaplaceno')) zaplaceno = Number(posledni?.zaplaceno ?? order.total_price);
  return {
    faktura: r.faktura, nabidka: r.nabidka, expedice: r.expedice, maSklad: Boolean(r.ma_sklad),
    balikNejisty: Boolean(r.balik_nejisty), nova: r.nova,
    dobirka, prevod, zaplaceno, zalohova: zalohova ?? null,
  };
}

/** Kód překážky, proč položky teď nejde upravit, nebo ''. */
export function prekazkaUpravy(order, stav) {
  if (order.status === S.STAV_STORNOVANA) return 'stornovana';
  if (order.status === S.STAV_VYRIZENA) return 'vyrizena';
  if (stav.faktura) return 'faktura';
  if (stav.nabidka) return 'nabidka';
  if ((order.currency || 'CZK') !== 'CZK') return 'mena';
  if (!BALIK_NEPREVZAT.includes(String(order.packet_status ?? '').trim().toLowerCase())) return 'prevzata';
  if (order.warehouse_sent_at && stav.maSklad) return 'sklad';
  if (stav.expedice) return 'expedice';
  if (!stav.dobirka && !stav.prevod && stav.zaplaceno === null) return 'platba';
  if (stav.balikNejisty) return 'balik';
  if (stav.dobirka && !String(order.tracking_number ?? '').trim() && stav.nova) return 'zaklada';
  return '';
}

/** Historie úprav pro detail, nejnovější první. */
export function historieUprav(db, orderId) {
  return db`
    SELECT u.id, u.pred, u.po, u.celkem_pred, u.celkem_po, u.zaplaceno, u.vratit, u.dobirka, u.upozorneni, u.created_at,
           btrim(concat(k.first_name, ' ', k.last_name)) AS kdo
      FROM objednavky_upravy u LEFT JOIN users k ON k.id = u.created_by
     WHERE u.order_id = ${orderId} ORDER BY u.id DESC`;
}

/** Co se úpravou změnilo, po řádcích textu („Příze A 2 ks → Příze B 1 ks“). */
export function popisZmen(pred, po) {
  const radek = (p) => `${p.name} (${Number(p.quantity)} ks po ${Number(p.price).toLocaleString('cs-CZ')} Kč)`;
  const nove = new Map(po.map((p) => [p.id, p]));
  const texty = [];
  for (const p of pred) {
    const n = nove.get(p.id);
    if (!n) texty.push(`Odebráno: ${radek(p)}`);
    else if (klicSku(n.sku) !== klicSku(p.sku)) texty.push(`Vyměněno: ${radek(p)} → ${radek(n)}`);
    else if (Number(n.quantity) !== Number(p.quantity) || haleru(n.price) !== haleru(p.price)) texty.push(`Změněno: ${radek(p)} → ${radek(n)}`);
  }
  const drive = new Set(pred.map((p) => p.id));
  for (const p of po) if (!drive.has(p.id)) texty.push(`Přidáno: ${radek(p)}`);
  const spolecne = (a, b) => a.map((p) => p.id).filter((id) => b.some((p) => p.id === id)).join();
  if (spolecne(pred, po) !== spolecne(po, pred)) texty.push('Změněno pořadí položek');
  return texty;
}

// ── Uložení ────────────────────────────────────────────────────

const proHistorii = (p) => ({ id: p.id, sku: p.sku ?? '', name: p.name, quantity: Number(p.quantity), price: Number(p.price) });

async function zapisPolozky(tx, orderId, polozky, po) {
  const zustava = po.filter((p) => p.id !== null).map((p) => p.id);
  await tx`DELETE FROM shop_order_items WHERE order_id = ${orderId} AND NOT (id = ANY(${zustava}::int[]))`;
  const puvodni = new Map(polozky.map((p) => [p.id, p]));
  for (const p of po) {
    if (p.id === null) {
      const [n] = await tx`
        INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, product_id, cost_price, cost_price_vat_included)
        VALUES (${orderId}, ${p.sku}, ${p.supplier_code}, ${p.name}, ${p.quantity}, ${p.price}, ${p.product_id}, ${p.cost_price}, ${p.cost_price_vat_included})
        RETURNING id`;
      p.id = n.id;
    } else if (klicSku(p.sku) !== klicSku(puvodni.get(p.id).sku)) {
      await tx`
        UPDATE shop_order_items
           SET sku = ${p.sku}, supplier_code = ${p.supplier_code}, name = ${p.name}, quantity = ${p.quantity}, price = ${p.price},
               product_id = ${p.product_id}, multipack_id = NULL, cost_price = ${p.cost_price}, cost_price_vat_included = ${p.cost_price_vat_included}
         WHERE id = ${p.id}`;
    } else {
      await tx`UPDATE shop_order_items SET quantity = ${p.quantity}, price = ${p.price} WHERE id = ${p.id}`;
    }
  }
  // Pořadí položek je všude (doklady, e-maily, sklad, weby) pořadí id a nic
  // na id neodkazuje: když nesedí, dostanou řádky nová id. Historie drží
  // původní, aby se pred a po daly porovnat.
  if (po.some((p, i) => i > 0 && p.id < po[i - 1].id)) {
    for (const p of po) {
      await tx`UPDATE shop_order_items SET id = nextval(pg_get_serial_sequence('shop_order_items', 'id')) WHERE id = ${p.id}`;
    }
  }
}

/** Sklad a vydané objednávky po změně zboží. Vrací upozornění pro obsluhu. */
async function srovnejSklad(tx, order, { vydane, uzivatelId }) {
  const upozorneni = [];
  const potreby = await S.potrebyObjednavky(tx, order.shop_id, order.id);
  const poznamka = `Úprava objednávky #${order.order_number}`;
  const [so] = await tx`SELECT 1 FROM sklad_objednavky WHERE order_id = ${order.id}`;
  if (so) {
    const vydano = await tx`
      SELECT sklad_polozka_id AS karta, SUM(mnozstvi - vraceno)::int AS n FROM sklad_rezervace
       WHERE order_id = ${order.id} AND stav = 'vydana' GROUP BY 1`;
    if (vydano.some((v) => v.n > (potreby.get(v.karta) ?? 0))) throw new ChybaUpravy('sklad-vydano');
    await tx`DELETE FROM sklad_potreby WHERE order_id = ${order.id}`;
    if (potreby.size) {
      await tx`INSERT INTO sklad_potreby ${tx([...potreby].map(([k, pocet]) => ({ order_id: order.id, sklad_polozka_id: k, pocet })), 'order_id', 'sklad_polozka_id', 'pocet')}`;
    }
    await S.srovnejObjednavku(tx, order.id, { obnovit: true });
  } else {
    // Evidence: kusy vydané pro objednávku při Dorazilo, po odečtení vratek.
    const vydano = await tx`
      SELECT p.sklad_polozka_id AS karta, k.nazev, (-SUM(p.mnozstvi))::int AS n,
             COALESCE(SUM(p.mnozstvi) FILTER (WHERE p.druh = 'vratka'), 0)::int AS vraceno
        FROM sklad_pohyby p JOIN sklad_polozky k ON k.id = p.sklad_polozka_id
       WHERE p.order_id = ${order.id} AND p.druh IN ('vydej','vratka') GROUP BY 1, 2 ORDER BY 1`;
    const prebytek = vydano.map((v) => ({ kartaId: v.karta, nazev: v.nazev, pocet: v.n - (potreby.get(v.karta) ?? 0) })).filter((v) => v.pocet > 0);
    if (prebytek.length) {
      const d = await S.vratka(tx, { orderId: order.id, polozky: prebytek.map(({ kartaId, pocet }) => ({ kartaId, pocet })), uzivatelId, poznamka });
      upozorneni.push(`Zpátky do skladu se zapsalo zboží, které pro objednávku už dorazilo (${d.cislo}): ${prebytek.map((p) => `${p.nazev} ${p.pocet} ks`).join(', ')}.`);
    }
    // Kusy jednou vrácené a teď znovu potřebné výdejka neodepíše (krytoNakupem je počítá za vydané).
    const znovu = vydano.filter((v) => v.vraceno > 0 && (potreby.get(v.karta) ?? 0) > v.n);
    if (znovu.length) upozorneni.push(`Po vyřízení zkontrolujte stav skladu, dřív vrácené kusy se samy neodepíšou: ${znovu.map((v) => v.nazev).join(', ')}.`);
  }

  for (const v of vydane) {
    if (v.rozpad_at && !(await maDodavku(tx, v.id))) {
      const navrh = await navrhRozpadu(tx, v);
      await ulozRozpad(tx, v.id, navrh.radky, { uzivatelId });
      await zapisUdalostNakupu(tx, v.id, 'uprava', `Změnily se položky objednávky #${order.order_number}, rozpad je přepočítaný`, { orderId: order.id }, uzivatelId);
    }
    if (v.stav !== 'dodana') upozorneni.push(`Vydaná objednávka ${v.cislo} počítala s původním zbožím: upravte ji a dejte vědět dodavateli.`);
  }
  await tx`DELETE FROM objednavky_vykryte_skladem WHERE order_id = ${order.id}`;
  return upozorneni;
}

/** Nezaplacená zálohová faktura dostane nové řádky a částky, číslo a VS zůstanou. */
async function prepisZalohovou(tx, order, zalohova, celkem) {
  const [z] = await tx`SELECT id, status FROM accounting_invoices WHERE id = ${zalohova.id} FOR UPDATE`;
  if (z.status === 'Zaplacena') throw new ChybaUpravy('zmena');
  const [platba] = await tx`SELECT 1 FROM accounting_bank_transactions WHERE matched_invoice_id = ${z.id} LIMIT 1`;
  if (platba) throw new ChybaUpravy('parovani');
  const { insertOrderInvoiceItems } = await import('./routes/invoices.js');
  const sazba = 21; // jako generateProformaForOrder
  const zaklad = +(celkem / (1 + sazba / 100)).toFixed(2);
  await tx`DELETE FROM accounting_invoice_items WHERE invoice_id = ${z.id}`;
  await insertOrderInvoiceItems(tx, await tx`SELECT * FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`, z.id, sazba, celkem);
  await tx`
    UPDATE accounting_invoices
       SET amount = ${zaklad}, vat_amount = ${+(celkem - zaklad).toFixed(2)}, total_amount = ${celkem}, modified_at = NOW()
     WHERE id = ${z.id}`;
}

/**
 * Uloží úpravu položek. Vyhazuje ChybaUpravy (kód do CHYBY_UPRAVY).
 * Vrací { zmeneno, celkemPred, celkem, dobirka, balik } (balik = výsledek
 * podejBalik po zrušení staré zásilky).
 * `packeta` jde podstrčit v testech.
 */
export async function upravPolozky(sql, log, { orderId, shopId, radky, otisk, uzivatelId = null, packeta = { zmenDobirku, zrusZasilku } }) {
  const id = String(orderId);
  let vracet = null; // zásilka se změněnou dobírkou, kdyby transakce nakonec neprošla
  let v;
  try {
    v = await S.transakceSkladu(sql, async (tx) => {
      // Zásilkovna se volá v transakci, limit nečinnosti 10 s na to nestačí.
      await tx`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_VYRIZENI}, hashtext(${id}))`;
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${id}))`;
      const vydane = await tx`
        SELECT id, cislo, stav, shop_id, rozpad_at FROM nakupni_doklady
         WHERE id IN (SELECT doklad_id FROM nakupni_doklady_objednavky WHERE order_id = ${id})
           AND druh = 'vydana_objednavka' AND stav <> ALL(${STAVY_BEZ_ROZPADU}::text[])
         ORDER BY id FOR UPDATE`;
      await S.zamkniObjednavku(tx, id);
      const [order] = await tx`SELECT * FROM shop_orders WHERE id = ${id} AND shop_id = ${shopId} FOR UPDATE`;
      if (!order) throw new ChybaUpravy('zmena');
      const stav = await stavUpravy(tx, order);
      const prekazka = prekazkaUpravy(order, stav);
      if (prekazka) throw new ChybaUpravy(prekazka);

      const polozky = await tx`SELECT * FROM shop_order_items WHERE order_id = ${id} ORDER BY id`;
      if (otisk !== otiskObjednavky(order, polozky)) throw new ChybaUpravy('zmena');
      const u = sestavUpravu({ polozky, radky, katalog: await katalogObjednavky(tx, shopId), celkem: order.total_price });
      const celkemPred = Number(order.total_price);
      if (!u.zmeneno) return { zmeneno: false, celkemPred, celkem: celkemPred, dobirka: '' };
      if (stav.zaplaceno !== null && haleru(u.celkem) > haleru(stav.zaplaceno)) throw new ChybaUpravy('zaplaceno');

      const pred = polozky.map(proHistorii);
      await zapisPolozky(tx, id, polozky, u.po);
      await tx`UPDATE shop_orders SET total_price = ${u.celkem}, modified_at = NOW(), modified_by = ${uzivatelId} WHERE id = ${id}`;
      await tx`UPDATE pokladna_objednavky SET celkem = ${Math.round(u.celkem)} WHERE order_id = ${id}`;
      const upozorneni = u.zmenaZbozi ? await srovnejSklad(tx, order, { vydane, uzivatelId }) : [];
      const zmenaCeny = haleru(u.celkem) !== haleru(celkemPred);
      if (stav.zalohova && stav.zalohova.status !== 'Zaplacena') await prepisZalohovou(tx, order, stav.zalohova, u.celkem);

      // Zásilkovna až nakonec, když databáze změnu přijala.
      let dobirka = '';
      const zasilka = String(order.tracking_number ?? '').trim();
      if (stav.dobirka && zasilka && zmenaCeny) {
        try {
          await packeta.zmenDobirku(zasilka, Math.round(u.celkem));
          vracet = { zasilka, castka: Math.round(celkemPred) };
          dobirka = 'zmenena';
        } catch (err) {
          if (!(err instanceof ChybaDobirky) || err.druh !== 'nejde') throw err;
          log?.warn?.({ err, orderId: id }, 'Zásilkovna změnu dobírky nedovolila, zásilka se ruší a podá znovu');
          try {
            await packeta.zrusZasilku(zasilka);
          } catch (e) {
            throw new ChybaDobirky(e?.nejdeZrusit ? 'pozde' : 'nejiste', e);
          }
          await tx`
            UPDATE shop_orders
               SET tracking_number = '', label_url = '', packet_status = '', packet_status_text = '', packet_status_at = NULL, packet_checked_at = NULL
             WHERE id = ${id}`;
          dobirka = 'nova-zasilka';
          log?.info?.({ orderId: id, zasilka }, 'Zásilka zrušena kvůli změně dobírky');
        }
      }
      const vratit = stav.zaplaceno === null ? 0 : kc(haleru(stav.zaplaceno) - haleru(u.celkem));
      await tx`
        INSERT INTO objednavky_upravy (order_id, pred, po, celkem_pred, celkem_po, zaplaceno, vratit, dobirka, upozorneni, created_by)
        VALUES (${id}, ${tx.json(pred)}, ${tx.json(u.po.map(proHistorii))}, ${celkemPred}, ${u.celkem}, ${stav.zaplaceno}, ${vratit},
                ${dobirka}, ${tx.json(upozorneni)}, ${uzivatelId})`;
      return { zmeneno: true, celkemPred, celkem: u.celkem, dobirka };
    });
  } catch (err) {
    if (vracet) {
      await packeta.zmenDobirku(vracet.zasilka, vracet.castka)
        .catch((e) => log?.error?.({ err: e, orderId: id, ...vracet }, 'Dobírku se po neúspěšné úpravě nepodařilo vrátit'));
    }
    if (err instanceof ChybaDobirky) {
      log?.warn?.({ err, orderId: id }, 'Úprava objednávky: dobírku se nepodařilo změnit');
      throw new ChybaUpravy(`dobirka-${err.druh}`, err.message);
    }
    if (err instanceof S.ChybaSkladu) {
      log?.warn?.({ err, orderId: id }, 'Úprava objednávky: sklad změnu nepřijal');
      throw new ChybaUpravy('sklad-chyba', err.message);
    }
    throw err;
  }

  // Nová zásilka po commitu: web čte z One SEIL už novou cenu.
  if (v.dobirka === 'nova-zasilka') {
    v.balik = await podejBalik(sql, log, id, { zdroj: 'rucne', uzivatelId, cekat: true })
      .catch((err) => { log?.error?.({ err, orderId: id }, 'Balík po změně dobírky se nepodařilo podat'); return null; });
  }
  return v;
}
