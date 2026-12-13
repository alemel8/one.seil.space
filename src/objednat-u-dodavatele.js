// ============================================================
// Objednat u dodavatele: vydaná objednávka z vybraných přijatých objednávek
// (etapa E2, rozhodnutí majitele 13. 12. 2026)
// ============================================================
//
// Hromadná akce v Přijatých objednávkách (src/routes/toneracek.js). Z vybraných
// objednávek vznikne za každý e-shop jedna vydaná objednávka zboží
// (nakupni_doklady, zalozObjednavkuDodavateli) ve stavu Rozpracovaná pro
// dodavatele zboží e-shopu (shops.dodavatel_crm_company_id). Objednává majitel
// sám, One SEIL dodavateli nic neposílá.
//
// **Odkud jsou počty.** E-shop se schématem sortimentu Dílny
// (sortiment_eshopu.schema_webu = 'dilna') bere plán balení z webu: čtecí API
// `POST <web>/api/orders/plan-objednavky` (web Dílny, route
// src/app/api/orders/plan-objednavky/route.ts, commit 617cc30; smlouva
// zapsaná v zadání relace webu, oddíl Výsledná smlouva).
// Web zaokrouhluje na celá balení a počítá se zbytky balení z dřívějších
// objednávek; když se objedná jinak, rozejde se jeho pole Skladem (ks)
// se skutečností. One SEIL proto řádky `objednat` jen sečte po kódu
// dodavatele a odstíny bez známého balení (`bezBaleni`) přidá zvlášť
// s poznámkou k doplnění počtu. Platí do přepnutí skladu Dílny do One SEILu
// (etapa E5). Ostatní e-shopy: položky objednávek, jak byly objednané
// (radkyObjednavkyDodavateli, stejně jako objednávka z expedice).
//
// **Co se vynechá** (do objednávky nejde a nenaváže se, jde vybrat znovu):
// stornovaná objednávka, objednávka už navázaná na nezrušenou vydanou
// objednávku, u plánu webu objednávka bez plánu (nezaplacená, starší než
// 29. 11. 2026, neznámé číslo), s odpisem, který právě běží, s chybou bez
// uloženého plánu a ta, která nic objednat nepotřebuje (skladem nebo ze
// zbytku balení). Plán s chybou odpisu se vezme s upozorněním: web podle
// něj počítá zbytky (smlouva, bod 9).
//
// Web se ptá mimo transakci. Transakce pak zamkne vybrané objednávky a znovu
// ověří, že je mezitím nikdo neobjednal; jinak e-shop vynechá celý
// (souběh dvou kliknutí nezaloží dvě objednávky na tytéž přijaté).

import { jePseudoPolozka, radkyObjednavkyDodavateli, webhookSecretEshopu } from './expedice.js';
import { LIMITY_NAKUPU, zalozObjednavkuDodavateli } from './nakupni-doklady.js';
import { vRozsahu } from './rozsah-eshopu.js';
import { ceskeDatum, prazskyCas } from './prazsky-cas.js';

/** Kolik čísel objednávek web přijme v jednom dotazu (smlouva, bod 1). */
export const MAX_PLANU = 200;
const TIMEOUT_PLANU = 30_000;
const STORNOVANA = 'Stornována';
/** Od kdy web ukládá plán balení (smlouva, bod 13). */
const PLAN_OD = '29. 11. 2026';

/** Proč objednávka do vydané objednávky nešla, řečí obsluhy (seznam, poznámka). */
export const DUVODY_VYNECHANI = Object.freeze({
  uz: 'už je ve vydané objednávce',
  storno: 'stornovaná',
  'bez-planu': `bez plánu webu: nezaplacená, nebo z doby před ${PLAN_OD}`,
  probiha: 'odpis skladu na webu právě běží, zkuste to za pár minut',
  chyba: 'odpis skladu na webu skončil chybou bez plánu, objednejte ručně',
  nic: 'nic objednat nepotřebuje (skladem nebo ze zbytku balení)',
});

/** Chyby e-shopu, kvůli kterým jeho objednávka nevznikla. */
export const CHYBY_OBJEDNANI = Object.freeze({
  tajemstvi: 'E-shop nemá tajemství pro volání webu (Nastavení → Eshopy).',
  adresa: 'E-shop nemá vyplněnou adresu webu (Nastavení → Eshopy).',
  odmitnuto: 'Web odmítl tajemství e-shopu, plán objednání se nenačetl.',
  web: 'Plán objednání se z webu nepodařilo načíst, zkuste to znovu.',
  soubeh: 'Některou z vybraných objednávek mezitím objednal někdo jiný, zkuste to znovu.',
});

const cislo = (n) => Number(n.toFixed(3));
const kc = (n) => `${Number(n).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;
const razeniKodu = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });
const seznamCisel = (cisla) => cisla.map((c) => `#${c}`).join(', ');

/**
 * Plán objednání z webu e-shopu. Nevyhazuje: { ok: true, objednavky } nebo
 * { ok: false, kod } s klíčem CHYBY_OBJEDNANI (podrobnosti jdou do logu).
 */
export async function nactiPlanWebu(shop, cisla, { fetchImpl = fetch, log } = {}) {
  const secret = await webhookSecretEshopu(shop.id, log);
  if (!secret) return { ok: false, kod: 'tajemstvi' };
  const web = String(shop.url ?? '').trim().replace(/\/+$/, '');
  if (!web) return { ok: false, kod: 'adresa' };

  try {
    const res = await fetchImpl(`${web}/api/orders/plan-objednavky`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify({ orderNumbers: cisla.slice(0, MAX_PLANU) }),
      signal: AbortSignal.timeout(TIMEOUT_PLANU),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      log?.error?.({ shopId: shop.id, status: res.status, data }, 'Web odmítl plán objednání');
      return { ok: false, kod: res.status === 401 ? 'odmitnuto' : 'web' };
    }
    if (!Array.isArray(data?.objednavky)) {
      log?.error?.({ shopId: shop.id }, 'Web vrátil plán objednání v neznámém tvaru');
      return { ok: false, kod: 'web' };
    }
    return { ok: true, objednavky: data.objednavky };
  } catch (err) {
    log?.error?.({ err, shopId: shop.id }, 'Plán objednání se z webu nepodařilo načíst');
    return { ok: false, kod: 'web' };
  }
}

/** Kladný počet kusů z odpovědi webu, jinak 0. */
function kusu(hodnota) {
  const n = Number(hodnota);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Řádky vydané objednávky z plánu webu (čistá funkce).
 *
 * `plan`: pole `objednavky` z odpovědi webu. `cisla`: čísla objednávek, která
 * se smí zahrnout, v pořadí do poznámky (ostatní z odpovědi se přeskočí,
 * chybějící jsou bez plánu). `ceny`: SKU velkými písmeny → { cena, sDph }
 * z položek vybraných objednávek (nákupní cena za kus).
 *
 * Řádky `objednat` se sečtou po kódu dodavatele (bez kódu po SKU s poznámkou),
 * `bezBaleni` zvlášť s poznámkou „neznámé balení“. Doklad má ceny s DPH, jen
 * když je tak hlásí každý řádek s cenou; řádek s opačným příznakem cenu
 * nedostane, jen poznámku (jako radkyObjednavkyDodavateli).
 *
 * Vrací { polozky, cenySDph, zahrnute, vynechane: [{ cislo, duvod }],
 * sChybou, zeZbytku: [{ cislo, zObjednavky }] }.
 */
export function radkyZPlanuWebu(plan, { cisla, ceny = new Map() }) {
  const povolene = new Set(cisla.map(String));
  const podleCisla = new Map();
  for (const o of Array.isArray(plan) ? plan : []) {
    const c = String(o?.orderNumber ?? '').trim();
    if (povolene.has(c) && !podleCisla.has(c)) podleCisla.set(c, o);
  }

  const radky = new Map();
  const zahrnute = [];
  const vynechane = [];
  const sChybou = [];
  const zeZbytku = [];

  const pridej = (druh, r, c) => {
    const sku = String(r?.sku ?? '').trim();
    const kodDodavatele = String(r?.kodDodavatele ?? '').trim();
    const kod = kodDodavatele || sku || '?';
    const klic = `${druh}|${kod.toUpperCase()}`;
    let radek = radky.get(klic);
    if (!radek) {
      radek = { druh, kod, nazev: '', pocet: 0, sku: new Set(), baleni: new Set(), objednavky: new Set(), bezKodu: !kodDodavatele };
      radky.set(klic, radek);
    }
    radek.pocet += kusu(r.kusu);
    if (!radek.nazev && String(r?.nazev ?? '').trim()) radek.nazev = String(r.nazev).trim();
    if (sku) radek.sku.add(sku);
    if (druh === 'objednat' && kusu(r.baleni)) radek.baleni.add(kusu(r.baleni));
    radek.objednavky.add(c);
  };

  for (const c of cisla.map(String)) {
    const o = podleCisla.get(c);
    const objednat = (Array.isArray(o?.objednat) ? o.objednat : []).filter((r) => kusu(r?.kusu));
    const bezBaleni = (Array.isArray(o?.bezBaleni) ? o.bezBaleni : []).filter((r) => kusu(r?.kusu));
    const maPlan = objednat.length + bezBaleni.length > 0;
    for (const z of Array.isArray(o?.zeZbytku) ? o.zeZbytku : []) {
      const zObjednavky = String(z?.zObjednavky ?? '').trim();
      if (zObjednavky && kusu(z?.kusu)) zeZbytku.push({ cislo: c, zObjednavky });
    }

    if (!o || (o.stav !== 'plan' && o.stav !== 'chyba' && o.stav !== 'probiha')) {
      vynechane.push({ cislo: c, duvod: 'bez-planu' });
    } else if (o.stav === 'probiha') {
      vynechane.push({ cislo: c, duvod: 'probiha' });
    } else if (o.stav === 'chyba' && !maPlan) {
      vynechane.push({ cislo: c, duvod: 'chyba' });
    } else if (!maPlan) {
      vynechane.push({ cislo: c, duvod: 'nic' });
    } else {
      zahrnute.push(c);
      if (o.stav === 'chyba') sChybou.push(c);
      for (const r of objednat) pridej('objednat', r, c);
      for (const r of bezBaleni) pridej('bezBaleni', r, c);
    }
  }

  // Cena podle prvního SKU řádku, které ji v položkách objednávek má.
  const cenaRadku = (r) => [...r.sku].map((s) => ceny.get(s.toUpperCase())).find((x) => x && x.cena !== null) ?? null;
  const sCenou = [...radky.values()].map(cenaRadku).filter(Boolean);
  const cenySDph = sCenou.length > 0 && sCenou.every((x) => x.sDph === true);

  const poradi = (a, b) => (a.druh === b.druh ? 0 : a.druh === 'objednat' ? -1 : 1) || razeniKodu.compare(a.kod, b.kod);
  const polozky = [...radky.values()].sort(poradi).map((r) => {
    const c = cenaRadku(r);
    const opacna = c && typeof c.sDph === 'boolean' && c.sDph !== cenySDph;
    const poznamky = [];
    if (r.druh === 'bezBaleni') poznamky.push('neznámé balení, doplňte počet');
    else if (r.baleni.size) poznamky.push(`balení po ${[...r.baleni].sort((a, b) => a - b).join(' / ')} ks`);
    if (r.bezKodu) poznamky.push('chybí kód dodavatele');
    if (opacna) poznamky.push(`nákupní cena ${c.sDph ? 's DPH' : 'bez DPH'} ${kc(c.cena)}`);
    poznamky.push(`obj. ${seznamCisel([...r.objednavky])}`);
    return {
      nazev: (r.nazev || [...r.sku][0] || r.kod).slice(0, LIMITY_NAKUPU.polozkaNazev),
      kod: r.kod.slice(0, LIMITY_NAKUPU.kod),
      pocet: cislo(r.pocet),
      jednotka: 'ks',
      cena: c && !opacna ? Number(c.cena).toFixed(2) : null,
      poznamka: poznamky.join(' · ').slice(0, LIMITY_NAKUPU.polozkaPoznamka),
    };
  });

  return { polozky, cenySDph, zahrnute, vynechane, sChybou, zeZbytku };
}

/** Nákupní ceny z položek objednávek: SKU velkými písmeny → první cena s příznakem DPH. */
export function cenyZPolozek(polozky) {
  const ceny = new Map();
  for (const p of polozky) {
    const sku = String(p.sku ?? '').trim().toUpperCase();
    const maCenu = p.cost_price !== null && p.cost_price !== undefined && p.cost_price !== '';
    if (!sku || !maCenu || ceny.has(sku)) continue;
    ceny.set(sku, { cena: Number(p.cost_price), sDph: typeof p.cost_price_vat_included === 'boolean' ? p.cost_price_vat_included : null });
  }
  return ceny;
}

/** Poznámka vydané objednávky: odkud jsou počty, objednávky, vynechané, upozornění. */
function textObjednavky({ zdroj, kdy, zahrnute, vynechane, upozorneni }) {
  const radky = [
    zdroj === 'web'
      ? `Z vybraných přijatých objednávek podle plánu balení webu (dotaz ${kdy}). Počty jsou celá balení; řádky s neznámým balením doplňte ručně.`
      : `Z vybraných přijatých objednávek (${kdy}): počty, jak byly objednané.`,
    `Přijaté objednávky: ${seznamCisel(zahrnute)}.`,
  ];
  if (vynechane.length) {
    radky.push(`Vynechané: ${vynechane.map((v) => `#${v.cislo} ${v.vo ? `(už ve ${v.vo})` : `(${DUVODY_VYNECHANI[v.duvod]})`}`).join(', ')}.`);
  }
  for (const u of upozorneni) radky.push(`Upozornění: ${u}`);
  return radky.join('\n').slice(0, LIMITY_NAKUPU.text);
}

/**
 * Hromadná akce: vydaná objednávka za každý e-shop z vybraných přijatých
 * objednávek. `ids`: id objednávek (mimo rozsah e-shopů se přeskočí jako
 * neexistující). Vrací { zalozene: [{ id, cislo, shopId, eshop, objednavek,
 * radku }], vynechane: [{ cislo, duvod, vo? }], chyby: [{ shopId, eshop, kod }] }.
 */
export async function objednatUDodavatele(sql, { user, ids, fetchImpl = fetch, log } = {}) {
  const vysledek = { zalozene: [], vynechane: [], chyby: [] };
  if (!ids?.length) return vysledek;

  const objednavky = await sql`
    SELECT o.id, o.order_number, o.shop_id, o.status
      FROM shop_orders o
     WHERE o.id = ANY(${ids}::text[]) AND o.shop_id IS NOT NULL AND ${vRozsahu(sql, user, sql`o.shop_id`)}
     ORDER BY o.created_at, o.id`;
  if (!objednavky.length) return vysledek;

  const navazane = await uzObjednane(sql, objednavky.map((o) => o.id));
  const shopIds = [...new Set(objednavky.map((o) => o.shop_id))];
  const shopy = await sql`
    SELECT s.id, s.name, s.slug, s.url, s.dodavatel_crm_company_id, se.schema_webu
      FROM shops s LEFT JOIN sortiment_eshopu se ON se.shop_id = s.id
     WHERE s.id = ANY(${shopIds}::int[]) ORDER BY s.id`;

  for (const shop of shopy) {
    const jeho = objednavky.filter((o) => o.shop_id === shop.id);
    const vynechane = [];
    const kandidati = [];
    for (const o of jeho) {
      if (navazane.has(o.id)) vynechane.push({ cislo: o.order_number, duvod: 'uz', vo: navazane.get(o.id) });
      else if (o.status === STORNOVANA) vynechane.push({ cislo: o.order_number, duvod: 'storno' });
      else kandidati.push(o);
    }
    if (!kandidati.length) {
      vysledek.vynechane.push(...vynechane);
      continue;
    }

    const polozkyObjednavek = await sql`
      SELECT id, order_id, sku, supplier_code, name, quantity, cost_price, cost_price_vat_included
        FROM shop_order_items WHERE order_id = ANY(${kandidati.map((o) => o.id)}::text[])`;
    const ted = new Date();
    const kdy = `${ceskeDatum(prazskyCas(ted).datum)} ${ted.toLocaleTimeString('cs-CZ', { timeZone: 'Europe/Prague', hour: 'numeric', minute: '2-digit' })}`;
    let radky;
    const upozorneni = [];

    if (shop.schema_webu === 'dilna') {
      const plan = await nactiPlanWebu(shop, kandidati.map((o) => o.order_number), { fetchImpl, log });
      if (!plan.ok) {
        vysledek.chyby.push({ shopId: shop.id, eshop: shop.name, kod: plan.kod });
        vysledek.vynechane.push(...vynechane);
        continue;
      }
      const z = radkyZPlanuWebu(plan.objednavky, { cisla: kandidati.map((o) => o.order_number), ceny: cenyZPolozek(polozkyObjednavek) });
      vynechane.push(...z.vynechane);
      if (z.sChybou.length) {
        upozorneni.push(`odpis skladu na webu skončil u ${seznamCisel(z.sChybou)} chybou, počty jsou z uloženého plánu webu. Zkontrolujte je.`);
      }
      upozorneni.push(...await zbytkyBezObjednavky(sql, shop.id, z.zeZbytku, z.zahrnute));
      radky = { polozky: z.polozky, cenySDph: z.cenySDph, zahrnute: z.zahrnute, zdroj: 'web' };
    } else {
      const zbozi = polozkyObjednavek.filter((p) => !jePseudoPolozka(p.sku));
      const sZbozim = new Set(zbozi.map((p) => p.order_id));
      for (const o of kandidati) if (!sZbozim.has(o.id)) vynechane.push({ cislo: o.order_number, duvod: 'nic' });
      const zahrnuteObj = kandidati.filter((o) => sZbozim.has(o.id));
      const poradi = new Map(zahrnuteObj.map((o, i) => [o.id, i]));
      const serazene = zbozi.sort((a, b) => poradi.get(a.order_id) - poradi.get(b.order_id) || a.id - b.id);
      const { cenySDph, polozky } = radkyObjednavkyDodavateli(serazene, new Map(zahrnuteObj.map((o) => [o.id, o.order_number])));
      radky = { polozky, cenySDph, zahrnute: zahrnuteObj.map((o) => o.order_number), zdroj: 'polozky' };
    }

    if (!radky.polozky.length) {
      vysledek.vynechane.push(...vynechane);
      continue;
    }
    if (radky.polozky.length > LIMITY_NAKUPU.polozek) {
      upozorneni.push(`řádků je víc než ${LIMITY_NAKUPU.polozek}, objednávka nese jen prvních ${LIMITY_NAKUPU.polozek}. Zbytek objednejte zvlášť.`);
      radky.polozky = radky.polozky.slice(0, LIMITY_NAKUPU.polozek);
    }

    const zahrnuteIds = kandidati.filter((o) => radky.zahrnute.includes(o.order_number)).map((o) => o.id);
    const datum = prazskyCas(ted).datum;
    const zalozena = await sql.begin(async (tx) => {
      await tx`SELECT id FROM shop_orders WHERE id = ANY(${zahrnuteIds}::text[]) ORDER BY id FOR UPDATE`;
      if ((await uzObjednane(tx, zahrnuteIds)).size) return null;
      return zalozObjednavkuDodavateli(tx, {
        nazev: `Z přijatých objednávek ${ceskeDatum(datum)}`,
        datum, stav: 'rozpracovana', shopId: shop.id, firmaId: shop.dodavatel_crm_company_id ?? null,
        cenySDph: radky.cenySDph,
        text: textObjednavky({ zdroj: radky.zdroj, kdy, zahrnute: radky.zahrnute, vynechane, upozorneni }),
        polozky: radky.polozky, objednavky: zahrnuteIds, uzivatelId: user?.id ?? null,
        udalost: `Vydaná objednávka založena z vybraných přijatých objednávek (objednávek: ${zahrnuteIds.length})`,
      });
    });
    vysledek.vynechane.push(...vynechane);
    if (!zalozena) {
      vysledek.chyby.push({ shopId: shop.id, eshop: shop.name, kod: 'soubeh' });
      continue;
    }
    log?.info?.({ nakup: zalozena.id, cislo: zalozena.cislo, shopId: shop.id, objednavek: zahrnuteIds.length }, 'Vydaná objednávka z vybraných objednávek založena');
    vysledek.zalozene.push({
      id: zalozena.id, cislo: zalozena.cislo, shopId: shop.id, eshop: shop.name,
      objednavek: zahrnuteIds.length, radku: radky.polozky.length,
    });
  }
  return vysledek;
}

/** Objednávky navázané na nezrušenou vydanou objednávku: id → číslo VO. */
export async function uzObjednane(sql, orderIds) {
  if (!orderIds.length) return new Map();
  const radky = await sql`
    SELECT v.order_id, d.cislo
      FROM nakupni_doklady_objednavky v
      JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka' AND d.stav <> 'zrusena'
     WHERE v.order_id = ANY(${orderIds}::text[])
     ORDER BY d.created_at, d.id`;
  const mapa = new Map();
  for (const r of radky) if (!mapa.has(r.order_id)) mapa.set(r.order_id, r.cislo);
  return mapa;
}

/**
 * Upozornění na zbytky balení z objednávek, které zatím v žádné vydané
 * objednávce nejsou: objednávka bere kusy z balení, které nikdo neobjednal.
 */
async function zbytkyBezObjednavky(sql, shopId, zeZbytku, zahrnute) {
  const zdroje = [...new Set(zeZbytku.map((z) => z.zObjednavky))].filter((c) => !zahrnute.includes(c));
  if (!zdroje.length) return [];
  const objednane = new Set((await sql`
    SELECT o.order_number
      FROM shop_orders o
      JOIN nakupni_doklady_objednavky v ON v.order_id = o.id
      JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka' AND d.stav <> 'zrusena'
     WHERE o.shop_id = ${shopId} AND o.order_number = ANY(${zdroje}::text[])`).map((r) => r.order_number));
  return zdroje.filter((c) => !objednane.has(c)).map((c) => {
    const kdo = [...new Set(zeZbytku.filter((z) => z.zObjednavky === c).map((z) => z.cislo))];
    return `${seznamCisel(kdo)} ${kdo.length === 1 ? 'bere' : 'berou'} zbytek balení z objednávky #${c}, která v žádné vydané objednávce není. Pokud ji objednáváte až teď, přidejte ji do výběru.`;
  });
}
