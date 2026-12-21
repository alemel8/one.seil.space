// ============================================================
// Skladem u položek přijaté objednávky a „Objednávka kompletní“
// ============================================================
//
// Požadavek majitele 21. 12. 2026: na detailu přijaté objednávky vidět
// u položek počet skladem (barevně) a v záhlaví vedle čísla objednávky
// „Objednávka kompletní“, když je všechno zboží objednávky v interním skladu.
//
// Jen e-shop se skladem One SEIL (shop_sklad v Evidenci a výš s „faktury
// od“, procNeniSklad v src/sortiment-sklad.js), jen otevřená objednávka:
// ne Vyřízená ani Stornovaná, bez výdejky, bez sledování rezervacemi (Souběh,
// Ostrý) a bez faktury z doby před „faktury od“. Jinak null a detail sloupec
// ani odznak neukáže.
//
// Pořadí je stejné jako u akce Objednat u dodavatele (pridelKarte
// v src/plan-nakupu.js) a Skladem pro web (src/sortiment-sklad.js):
//  - kusy, které objednávce kryje vydaná objednávka zboží (S.krytoNakupem),
//    jsou její, jen když už dorazily (vydané při Dorazilo pod příjemkou);
//    nedorazilé kryté kusy objednávka nebere ze skladu, i kdyby tam byly:
//    výdejka je při vyřízení neodepíše (počítá s dodávkou), sklad by se
//    rozešel;
//  - zbytek potřeby bere ze skladu (na skladě − rezervace) až po starších
//    živých objednávkách (stejný výběr jako Skladem pro web: bez storna,
//    nezaplacené karty a smazaných, bez výdejky, sledování a staré faktury).
//    Objednávka, která sama sklad nedrží (Čeká na platbu, Platba se
//    nezdařila), je až za všemi živými.
//
// Na kartě: hotovo = dorazilé kryté + min(nekrytá potřeba, volno po
// starších); karta je pokrytá, když hotovo ≥ potřeba. Položka je pokrytá,
// když jsou pokryté všechny její karty (multipack), objednávka je kompletní,
// když jsou pokryté všechny položky se zbožím. Položka bez vazby na kartu
// (sklad ji nezná) kompletnost vylučuje.
//
// Číslo u položky = kusy toho SKU, které objednávka ve skladu má: volno po
// starších + dorazilé pro ni, po kartách ⌊/ počet⌋, nejmenší. Může být víc,
// než objednala (ukazuje, kolik je skladem), a u nedorazilé vydané
// objednávky i víc, a přesto nepokryté: řádek pod číslem řekne proč.

import * as S from './sklad.js';
import { POMOCNE_SKU } from './katalog.js';
import { OBJEDNAVKY_PRED_FAKTURAMI_DNI, STAVY_BEZ_PRODEJE, procNeniSklad } from './sortiment-sklad.js';

/** Stavy, ve kterých zboží už odešlo nebo nepůjde: sloupec ani odznak se neukazují. */
const UZAVRENE = Object.freeze([S.STAV_VYRIZENA, S.STAV_STORNOVANA]);

/** Kolik čísel starších objednávek nejvýš vyjmenovat v popisu. */
const MAX_CISEL = 5;

const sku = (s) => String(s ?? '').trim().toUpperCase();
const cislo = (n) => Number(n).toLocaleString('cs-CZ');

/** Položka se zbožím: ne pomocný řádek (doprava, dobírka, sleva, práce) a kladný počet. */
export const jeZbozi = (polozka) => Number(polozka?.quantity) > 0 && !POMOCNE_SKU.includes(sku(polozka?.sku));

/**
 * Pokrytí karet objednávky. Čistá funkce, ať se pravidla dají otestovat.
 * `karty`: Map karta → { potreba, kryto, dorazilo, sklad, starsi }, kde
 * `sklad` = na skladě − rezervace (smí být záporné), `starsi` = nekrytá
 * potřeba starších živých objednávek. Vrací Map karta → { volno, dorazilo,
 * ceka, starsi, hotovo, pokryta }.
 */
export function pokrytiKaret(karty) {
  const vysledek = new Map();
  for (const [id, k] of karty) {
    const potreba = Math.max(0, k.potreba);
    const kryto = Math.min(potreba, Math.max(0, k.kryto));
    const dorazilo = Math.min(kryto, Math.max(0, k.dorazilo));
    const volno = Math.max(0, Math.max(0, k.sklad) - Math.max(0, k.starsi));
    const hotovo = dorazilo + Math.min(potreba - kryto, volno);
    vysledek.set(id, {
      volno, dorazilo, ceka: kryto - dorazilo,
      // Kolik volných kusů starší objednávky skutečně vzaly (ne víc, než bylo).
      starsi: Math.min(Math.max(0, k.sklad), Math.max(0, k.starsi)),
      hotovo, pokryta: hotovo >= potreba,
    });
  }
  return vysledek;
}

/**
 * Popis položek a kompletnost z vazeb a pokrytí karet. Čistá funkce.
 * `polozky`: řádky shop_order_items, `vazby`: Map SKU → [{ karta, pocet,
 * kod }], `pokryti`: z pokrytiKaret, `starsiCisla`: Map karta → [čísla
 * objednávek], `naSklade`: Map karta → kusů na skladě (popis).
 * Vrací { kompletni, polozky: Map id položky → { kusu, ton, pod, titulek } }.
 */
export function popisPolozek(polozky, { vazby, pokryti, starsiCisla = new Map(), naSklade = new Map() }) {
  const vysledek = new Map();
  let zbozi = 0;
  let kompletni = true;
  for (const p of polozky) {
    if (!jeZbozi(p)) continue;
    zbozi++;
    const vs = vazby.get(sku(p.sku)) ?? [];
    if (!vs.length) {
      kompletni = false;
      vysledek.set(p.id, {
        kusu: null, ton: 'chyba', pod: 'bez skladové karty',
        titulek: sku(p.sku)
          ? `SKU ${sku(p.sku)} nemá vazbu na skladovou kartu, sklad ho nepočítá.`
          : 'Položka nemá SKU, sklad ji nepočítá.',
      });
      continue;
    }
    let kusu = Infinity;
    let pokryta = true;
    let ceka = 0;
    let starsi = 0;
    const cisla = new Set();
    const casti = [];
    for (const v of vs) {
      const k = pokryti.get(v.karta);
      if (!k) { pokryta = false; kusu = 0; continue; }
      kusu = Math.min(kusu, Math.floor((k.volno + k.dorazilo) / v.pocet));
      if (!k.pokryta) pokryta = false;
      ceka = Math.max(ceka, Math.ceil(k.ceka / v.pocet));
      starsi = Math.max(starsi, Math.ceil(k.starsi / v.pocet));
      for (const c of starsiCisla.get(v.karta) ?? []) cisla.add(c);
      const kusy = [`na skladě ${cislo(Math.max(0, naSklade.get(v.karta) ?? 0))} ks`];
      if (k.starsi > 0) kusy.push(`${cislo(k.starsi)} ks drží starší objednávky`);
      if (k.dorazilo > 0) kusy.push(`${cislo(k.dorazilo)} ks dorazilo pro tuto objednávku od dodavatele`);
      if (k.ceka > 0) kusy.push(`${cislo(k.ceka)} ks čeká na dodávku od dodavatele`);
      casti.push((vs.length > 1 || v.pocet > 1 ? `${v.kod} (${v.pocet} ks v balení): ` : '') + kusy.join(', '));
    }
    if (!Number.isFinite(kusu)) kusu = 0;
    if (!pokryta) kompletni = false;
    const seznam = [...cisla].slice(0, MAX_CISEL).map((c) => `#${c}`).join(', ') + (cisla.size > MAX_CISEL ? ' …' : '');
    // Řádek pod číslem jen u nepokryté položky: proč nestačí.
    let pod = '';
    if (!pokryta && ceka > 0) pod = `${cislo(ceka)} ks čeká na dodávku`;
    else if (!pokryta && starsi > 0) pod = `${cislo(starsi)} ks drží starší objednávky`;
    vysledek.set(p.id, {
      kusu, ton: pokryta ? 'ok' : kusu > 0 ? 'varovani' : 'chyba', pod,
      titulek: velkym(casti.join('; ')) + '.' + (seznam ? ` Starší objednávky: ${seznam}.` : ''),
    });
  }
  return { kompletni: zbozi > 0 && kompletni, polozky: vysledek };
}

const velkym = (s) => s.charAt(0).toLocaleUpperCase('cs-CZ') + s.slice(1);

/**
 * Nekrytá potřeba starších živých objednávek e-shopu na kartách: řádky
 * { order_id, order_number, karta, n } od nejstarší. Výběr objednávek je
 * týž jako Skladem pro web (kusySkladu v src/sortiment-sklad.js), krytí
 * vydanou objednávkou jako S.krytoNakupem. `vsechny` = bez omezení stářím
 * (objednávka, která sama sklad nedrží, je za všemi živými).
 */
async function starsiPotreby(db, { shopId, orderId, fakturyOd, karty, vsechny }) {
  if (!karty.length) return [];
  return db`
    WITH objednavky AS (
      SELECT o.id, o.order_number, o.created_at FROM shop_orders o
       WHERE o.shop_id = ${shopId} AND o.id <> ${orderId}
         ${vsechny ? db`` : db`AND (o.created_at, o.id) < (SELECT created_at, id FROM shop_orders WHERE id = ${orderId})`}
         AND o.status <> ALL(${STAVY_BEZ_PRODEJE}::text[])
         AND o.created_at >= ${fakturyOd}::date - ${OBJEDNAVKY_PRED_FAKTURAMI_DNI}::int
         AND NOT EXISTS (SELECT 1 FROM sklad_doklady d WHERE d.druh = 'vydej' AND d.order_id = o.id)
         AND NOT EXISTS (SELECT 1 FROM sklad_objednavky so WHERE so.order_id = o.id)
         AND NOT EXISTS (SELECT 1 FROM accounting_invoices f
                          WHERE f.order_id = o.id AND f.type = 'issued' AND f.issue_date < ${fakturyOd}::date)
    ), potreby AS (
      SELECT o.id AS order_id, v.sklad_polozka_id AS karta, SUM(i.quantity * v.pocet)::int AS n
        FROM objednavky o
        JOIN shop_order_items i ON i.order_id = o.id AND i.quantity > 0
        JOIN sklad_vazby v ON v.shop_id = ${shopId} AND v.sku = upper(btrim(i.sku)) AND v.sklad_polozka_id = ANY(${karty}::int[])
       GROUP BY 1, 2
    ), vydano AS (
      SELECT d.nakupni_doklad_id AS vo, p.order_id, p.sklad_polozka_id AS karta, -SUM(p.mnozstvi)::int AS n
        FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem'
       WHERE p.druh = 'vydej' AND p.order_id IN (SELECT id FROM objednavky) AND p.sklad_polozka_id = ANY(${karty}::int[])
       GROUP BY 1, 2, 3
    ), rozpad AS (
      SELECT z.doklad_id AS vo, z.order_id, z.sklad_polozka_id AS karta, SUM(z.pocet)::int AS n
        FROM nakupni_doklady_rozpad z
        JOIN nakupni_doklady nd ON nd.id = z.doklad_id AND nd.druh = 'vydana_objednavka' AND nd.stav <> 'zrusena'
       WHERE z.order_id IN (SELECT id FROM objednavky) AND z.sklad_polozka_id = ANY(${karty}::int[])
       GROUP BY 1, 2, 3
    ), kryto AS (
      SELECT COALESCE(a.order_id, b.order_id) AS order_id, COALESCE(a.karta, b.karta) AS karta,
             SUM(GREATEST(COALESCE(a.n, 0), COALESCE(b.n, 0)))::int AS n
        FROM vydano a FULL JOIN rozpad b ON b.vo = a.vo AND b.order_id = a.order_id AND b.karta = a.karta
       GROUP BY 1, 2
    )
    SELECT x.order_id, o.order_number, x.karta, (x.n - COALESCE(k.n, 0))::int AS n
      FROM potreby x
      JOIN objednavky o ON o.id = x.order_id
      LEFT JOIN kryto k ON k.order_id = x.order_id AND k.karta = x.karta
     WHERE x.n - COALESCE(k.n, 0) > 0
     ORDER BY o.created_at, o.id, x.karta`;
}

/**
 * Skladem u položek objednávky a kompletnost pro detail přijaté objednávky.
 * `order`: řádek shop_orders, `items`: jeho shop_order_items, `shop`: řádek
 * shops. Vrací null (sloupec ani odznak se neukazují), nebo { kompletni,
 * polozky: Map id položky → { kusu, ton, pod, titulek } }. Jen čtení.
 */
export async function sklademKObjednavce(db, { shop, order, items }) {
  if (!shop || !order || UZAVRENE.includes(order.status)) return null;
  const zbozi = items.filter(jeZbozi);
  if (!zbozi.length) return null;
  const [k] = await db`SELECT rezim, to_char(faktury_od, 'YYYY-MM-DD') AS faktury_od FROM shop_sklad WHERE shop_id = ${shop.id}`;
  if (procNeniSklad(k)) return null;
  const [mimo] = await db`
    SELECT EXISTS (SELECT 1 FROM sklad_doklady WHERE druh = 'vydej' AND order_id = ${order.id}) AS vydejka,
           EXISTS (SELECT 1 FROM sklad_objednavky WHERE order_id = ${order.id}) AS sledovana,
           EXISTS (SELECT 1 FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued'
                     AND issue_date < ${k.faktury_od}::date) AS stara_faktura`;
  if (mimo.vydejka || mimo.sledovana || mimo.stara_faktura) return null;

  const skus = [...new Set(zbozi.map((p) => sku(p.sku)).filter(Boolean))];
  const radkyVazeb = skus.length ? await db`
    SELECT v.sku, v.sklad_polozka_id AS karta, v.pocet, k.kod
      FROM sklad_vazby v JOIN sklad_polozky k ON k.id = v.sklad_polozka_id
     WHERE v.shop_id = ${shop.id} AND v.sku = ANY(${skus}::text[])
     ORDER BY v.sku, k.kod, v.sklad_polozka_id` : [];
  const vazby = new Map();
  for (const v of radkyVazeb) {
    if (!vazby.has(v.sku)) vazby.set(v.sku, []);
    vazby.get(v.sku).push({ karta: v.karta, pocet: v.pocet, kod: v.kod });
  }

  // Potřeba objednávky po kartách (jako S.potrebyObjednavky, z načtených položek).
  const potreba = new Map();
  for (const p of zbozi) {
    for (const v of vazby.get(sku(p.sku)) ?? []) {
      potreba.set(v.karta, (potreba.get(v.karta) ?? 0) + Number(p.quantity) * v.pocet);
    }
  }
  const karty = [...potreba.keys()];
  if (!karty.length) return popisPolozek(items, { vazby, pokryti: new Map() });

  const [kryto, dorazilo, stav, starsi] = await Promise.all([
    S.krytoNakupem(db, order.id),
    db`
      SELECT p.sklad_polozka_id AS karta, -SUM(p.mnozstvi)::int AS n
        FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem'
       WHERE p.order_id = ${order.id} AND p.druh = 'vydej'
       GROUP BY 1`.then((r) => new Map(r.map((x) => [x.karta, x.n]))),
    S.stavKaret(db, karty),
    starsiPotreby(db, {
      shopId: shop.id, orderId: order.id, fakturyOd: k.faktury_od, karty,
      vsechny: STAVY_BEZ_PRODEJE.includes(order.status),
    }),
  ]);

  const sklad = (id) => {
    const s = stav.get(id) ?? { naSklade: 0, aktivni: 0, chybi: 0 };
    return s.naSklade - s.aktivni - s.chybi;
  };
  // Starší objednávky berou volné kusy od nejstarší (řádky jdou v tom
  // pořadí); vyjmenují se jen ty, na které nějaký kus opravdu zbyl.
  const starsiKarty = new Map();
  const starsiCisla = new Map();
  const zbyva = new Map(karty.map((id) => [id, Math.max(0, sklad(id))]));
  for (const r of starsi) {
    starsiKarty.set(r.karta, (starsiKarty.get(r.karta) ?? 0) + r.n);
    if (zbyva.get(r.karta) > 0) {
      zbyva.set(r.karta, Math.max(0, zbyva.get(r.karta) - r.n));
      if (!starsiCisla.has(r.karta)) starsiCisla.set(r.karta, []);
      starsiCisla.get(r.karta).push(r.order_number);
    }
  }
  const pokryti = pokrytiKaret(new Map(karty.map((id) => [id, {
    potreba: potreba.get(id), kryto: kryto.get(id) ?? 0, dorazilo: dorazilo.get(id) ?? 0,
    sklad: sklad(id), starsi: starsiKarty.get(id) ?? 0,
  }])));
  return popisPolozek(items, {
    vazby, pokryti, starsiCisla,
    naSklade: new Map(karty.map((id) => [id, stav.get(id)?.naSklade ?? 0])),
  });
}
