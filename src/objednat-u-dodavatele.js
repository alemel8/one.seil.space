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
// s poznámkou k doplnění počtu. Platí do přepnutí skladu Dílny do One SEILu.
// Po přepnutí (sortiment na One SEIL, sklad v Evidenci a výš s „faktury od“,
// etapa R4 = E5) počítá počty One SEIL sám (src/plan-nakupu.js): sklad od
// nejstarší objednávky, zbytky balení na cestě, pak celá balení; zapíše
// rozpad nové VO i přidělené zbytky starších VO, vše v jedné transakci.
// Ostatní e-shopy: položky objednávek, jak byly objednané
// (radkyObjednavkyDodavateli, stejně jako objednávka z expedice).
//
// **Dodavatel** (rozhodnutí majitele 16. 12. 2026): firma z CRM, kterou
// obsluha vybere na liště hromadné akce (dodavateleKVyberu), jinak dodavatel
// zboží e-shopu. Platí pro všechny VO jednoho kliknutí.
//
// **Víc VO na jednu přijatou** (16. 12. 2026): přijatá objednávka může být
// u víc dodavatelů. Položka objednávky je „u dodavatele“, když její kód
// dodavatele nebo SKU je kódem řádku nezrušené VO navázané na tu objednávku
// (objednaneKody). Nová VO dostane jen položky, které u dodavatele ještě
// nejsou; řádek smazaný z VO tím položku uvolní pro další VO. Objednávka,
// jejíž zboží je celé u dodavatele, se vynechá (`uz`) a webu se neposílá.
//
// **Co se vynechá** (do objednávky nejde a nenaváže se, jde vybrat znovu):
// stornovaná objednávka, objednávka, jejíž zboží je celé ve vydaných
// objednávkách, u plánu webu objednávka bez plánu (nezaplacená, starší než
// 29. 11. 2026, neznámé číslo), s odpisem, který právě běží, s chybou bez
// uloženého plánu a ta, která nic objednat nepotřebuje (skladem nebo ze
// zbytku balení). Plán s chybou odpisu se vezme s upozorněním: web podle
// něj počítá zbytky (smlouva, bod 9).
//
// **Zbytek balení z plánu webu** (`zeZbytku`, vazbyZbytku): objednávka, která
// bere kusy ze zbytku balení jiné objednávky, se naváže na VO, která to
// balení nese, jako prevedZbytek po přepnutí. Zdroj v zakládané VO → do
// ní (bez vlastních řádků s poznámkou „Jen ze zbytku balení“), zdroj ve
// starší nezrušené VO s řádkem téhož kódu → k ní s událostí `navazani`
// a objednávka bez vlastních řádků je vynechaná jako `uz`. Objednávka, jejíž
// vlastní řádky už jsou ve VO (`uz` z plánu), se k VO zdroje (starší
// i zakládané) naváže jen zbytkovou vazbou s kódem. Po Dorazilo té VO je
// pak Připraveno k odeslání. Taková vazba nese kódy zbytku
// (nakupni_doklady_objednavky.kody_zbytku, migrace 099, i prevedZbytek po
// přepnutí): u dodavatele je jen zboží s těmi kódy (objednaneKody) a vazba
// platí, dokud objednávka nepřijde o vlastní balení (ucinnaVazbaSql
// v src/expedice.js). Objednávka s vazbou s celým zbožím na nezrušenou VO
// (vlastní zboží u dodavatele) má zbytkové vazby smíšené (`smisena`,
// migrace 099): oznacSmisene je dopočítá na konci každého běhu akce pro
// všechny jeho objednávky podle jejich stavu, ať vlastní VO zakládá tento
// běh, nebo už byla, a navazZbytky i prevedZbytek je zapíšou už při zápisu.
// Smíšená platí jen s vazbou s celým zbožím na nezrušenou VO, takže
// smíšená objednávka je po zrušení i po smazání své VO zase K objednání
// a akce ji vezme celou. Když jí akce pak nic nového neobjedná (zbytek
// balení a sklad stačí), vlastní VO už nepotřebuje a její zbytkové vazby na
// nezrušené VO se změní na celé (zbytkyNaCele).
//
// **Zboží skladem** (`skladem`, opravy fáze 2 po kontrole 17. 12. 2026):
// objednávka se zbožím a bez platné vazby na nezrušenou VO, které plán webu
// nedal nic k objednání ani ze zbytku balení (po přepnutí: celá ze skladu
// One SEIL), dostane značku objednavky_vykryte_skladem (migrace 099). Stav
// skladu je pak Připraveno k odeslání, vlastní VO má vždy přednost. Běh,
// který objednávku dá do VO, naváže na zbytek, nebo jí nic nevykryje, značku
// smaže; zápis i smazání jdou pod zámky objednávek jako vazby. Výsledek akce
// je vyjmenuje (`skladem`, hláška data-skladem v seznamu objednávek).
//
// **Nákupní ceny.** Cena za kus je nákupní cena položky objednávky
// (`cost_price`). Dílna ji s objednávkou neposílá, proto se doplní z katalogu
// e-shopu v One SEIL: varianta se stejným SKU (nebo kódem dodavatele),
// `nakupCenaDph` (feed Vlna-Hep po partnerské slevě) / 1,21 jako vzorec Dílny
// (DELITEL_DPH_DILNA). Tlačítko na detailu objednávky (doplnCenyZKatalogu)
// doplní totéž řádkům bez ceny dodatečně.
//
// Web se ptá mimo transakci. Transakce pak zamkne vybrané objednávky a znovu
// ověří, že k nim mezitím nikdo nezaložil ani nezrušil jinou VO (podpisVazeb);
// jinak e-shop vynechá celý (souběh dvou kliknutí nezaloží dvě objednávky
// na tytéž položky).

import { jePseudoPolozka, radkyObjednavkyDodavateli, ucinnaVazbaSql, vlastniVoSql, webhookSecretEshopu } from './expedice.js';
import { LIMITY_NAKUPU, zalozObjednavkuDodavateli, zapisUdalostNakupu } from './nakupni-doklady.js';
import { firmaVRozsahu, vRozsahu } from './rozsah-eshopu.js';
import { ceskeDatum, prazskyCas } from './prazsky-cas.js';
import { DELITEL_DPH_DILNA } from './sortiment-vypocty.js';
import { navrhRozpadu, ulozRozpad } from './rozpad-nakupu.js';
import { STAVY_SE_ZBYTKEM, planObjednani, planZeSkladu, prevedZbytek } from './plan-nakupu.js';

/** Kolik čísel objednávek web přijme v jednom dotazu (smlouva, bod 1). */
export const MAX_PLANU = 200;
const TIMEOUT_PLANU = 30_000;
const STORNOVANA = 'Stornována';
/** Od kdy web ukládá plán balení (smlouva, bod 13). */
const PLAN_OD = '29. 11. 2026';

/** Proč objednávka do vydané objednávky nešla, řečí obsluhy (seznam, poznámka). */
export const DUVODY_VYNECHANI = Object.freeze({
  uz: 'všechno zboží už je ve vydané objednávce',
  storno: 'stornovaná',
  'bez-planu': `bez plánu webu: nezaplacená, nebo z doby před ${PLAN_OD}`,
  probiha: 'odpis skladu na webu právě běží, zkuste to za pár minut',
  chyba: 'odpis skladu na webu skončil chybou bez plánu, objednejte ručně',
  nic: 'nic objednat nepotřebuje (skladem nebo ze zbytku balení)',
  skladem: 'zboží je skladem, připravená k odeslání',
});

/** Chyby e-shopu, kvůli kterým jeho objednávka nevznikla. */
export const CHYBY_OBJEDNANI = Object.freeze({
  tajemstvi: 'E-shop nemá tajemství pro volání webu (Nastavení → Eshopy).',
  adresa: 'E-shop nemá vyplněnou adresu webu (Nastavení → Eshopy).',
  odmitnuto: 'Web odmítl tajemství e-shopu, plán objednání se nenačetl.',
  web: 'Plán objednání se z webu nepodařilo načíst, zkuste to znovu.',
  soubeh: 'Některou z vybraných objednávek mezitím objednal někdo jiný, zkuste to znovu.',
  radku: `Řádků by bylo víc, než unese jedna vydaná objednávka. Vyberte méně objednávek.`,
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
 * `kryte`: číslo objednávky → { kody, vo } z objednaneKody. Řádek plánu,
 * jehož kód dodavatele nebo SKU je mezi `kody`, je už u dodavatele a do VO
 * nejde; objednávka, které tak nezbude nic, je vynechaná jako `uz` s `vo`.
 *
 * Vrací { polozky, cenySDph, zahrnute, vynechane: [{ cislo, duvod, vo? }],
 * sChybou, zeZbytku: [{ cislo, zObjednavky, sku, kusu }], skuObjednavek }.
 * `skuObjednavek`: číslo zahrnuté objednávky → SKU velkými písmeny, se
 * kterými jde do řádků nové VO (vazbyZbytku podle něj pozná, že zbytek
 * balení nese právě zakládaná VO).
 */
export function radkyZPlanuWebu(plan, { cisla, ceny = new Map(), kryte = new Map() }) {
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
  const skuObjednavek = new Map();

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
    if (sku) {
      if (!skuObjednavek.has(c)) skuObjednavek.set(c, new Set());
      skuObjednavek.get(c).add(kodVelky(sku));
    }
  };

  for (const c of cisla.map(String)) {
    const o = podleCisla.get(c);
    const u = kryte.get(c);
    const volny = (r) => !u || ![r?.kodDodavatele, r?.sku].some((k) => jeVSade(u.kody, k));
    const vsechnyObjednat = (Array.isArray(o?.objednat) ? o.objednat : []).filter((r) => kusu(r?.kusu));
    const vsechnyBezBaleni = (Array.isArray(o?.bezBaleni) ? o.bezBaleni : []).filter((r) => kusu(r?.kusu));
    const objednat = vsechnyObjednat.filter(volny);
    const bezBaleni = vsechnyBezBaleni.filter(volny);
    const maPlan = objednat.length + bezBaleni.length > 0;
    const vseKryte = !maPlan && vsechnyObjednat.length + vsechnyBezBaleni.length > 0;
    for (const z of Array.isArray(o?.zeZbytku) ? o.zeZbytku : []) {
      const zObjednavky = String(z?.zObjednavky ?? '').trim();
      if (zObjednavky && kusu(z?.kusu)) zeZbytku.push({ cislo: c, zObjednavky, sku: String(z?.sku ?? '').trim(), kusu: kusu(z.kusu) });
    }

    if (!o || (o.stav !== 'plan' && o.stav !== 'chyba' && o.stav !== 'probiha')) {
      vynechane.push({ cislo: c, duvod: 'bez-planu' });
    } else if (o.stav === 'probiha') {
      vynechane.push({ cislo: c, duvod: 'probiha' });
    } else if (vseKryte) {
      vynechane.push({ cislo: c, duvod: 'uz', vo: u.vo });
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

  return { polozky, cenySDph, zahrnute, vynechane, sChybou, zeZbytku, skuObjednavek };
}

/** Kód velkými písmeny bez okrajů (jako kodRadku v src/rozpad-nakupu.js). */
const kodVelky = (k) => String(k ?? '').trim().toUpperCase();
const jeVSade = (sada, k) => Boolean(kodVelky(k)) && sada.has(kodVelky(k));

/** Položka objednávky je u dodavatele: její kód dodavatele nebo SKU je kódem řádku VO. */
export const jeUDodavatele = (polozka, kody) => Boolean(kody)
  && [polozka.supplier_code, polozka.sku].some((k) => jeVSade(kody, k));

/**
 * Co z přijatých objednávek už je u dodavatele: řádky nezrušených vydaných
 * objednávek navázaných na objednávku, u vazby jen kvůli zbytku balení
 * (kody_zbytku, migrace 099) jen řádky těch kódů, a jen vazby, které platí
 * (ucinnaVazbaSql v src/expedice.js, jako stav skladu). Map orderId →
 * { kody (kódy řádků velkými písmeny), cisla, vo (čísla VO čárkou, od
 * nejstarší), ids, vos ([{ id, cislo, kody }] po jednotlivých VO, od
 * nejstarší) }.
 */
export async function objednaneKody(db, orderIds) {
  if (!orderIds.length) return new Map();
  const radky = await db`
    SELECT v.order_id, d.id, d.cislo,
           COALESCE(array_agg(DISTINCT upper(btrim(p.kod))) FILTER (
             WHERE btrim(COALESCE(p.kod, '')) <> ''
               AND (cardinality(v.kody_zbytku) = 0 OR upper(btrim(p.kod)) = ANY(v.kody_zbytku))), '{}') AS kody
      FROM nakupni_doklady_objednavky v
      JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka' AND d.stav <> 'zrusena'
      LEFT JOIN nakupni_doklady_polozky p ON p.doklad_id = d.id
     WHERE v.order_id = ANY(${orderIds}::text[]) AND ${ucinnaVazbaSql(db, 'v')}
     GROUP BY v.order_id, d.id, d.cislo, d.created_at
     ORDER BY d.created_at, d.id`;
  const mapa = new Map();
  for (const r of radky) {
    const x = mapa.get(r.order_id) ?? { kody: new Set(), cisla: [], ids: [], vos: [] };
    for (const k of r.kody) x.kody.add(k);
    x.cisla.push(r.cislo);
    x.ids.push(r.id);
    x.vos.push({ id: r.id, cislo: r.cislo, kody: new Set(r.kody) });
    mapa.set(r.order_id, x);
  }
  for (const x of mapa.values()) x.vo = x.cisla.join(', ');
  return mapa;
}

/** Otisk vazeb objednávek na nezrušené VO: změní se, když mezitím vznikne nebo zanikne VO. */
const podpisVazeb = (objednane, ids) => [...ids].sort().map((id) => `${id}:${(objednane.get(id)?.ids ?? []).join('+')}`).join(',');

/**
 * Firmy z CRM na výběr dodavatele hromadné akce (rozsah uživatele) a popisek
 * volby „dodavatel e-shopu“: u seznamu jednoho e-shopu s jeho dodavatelem.
 */
export async function dodavateleKVyberu(sql, user, shop = null) {
  const firmy = await sql`
    SELECT co.id, co.name, co.ico FROM crm_companies co WHERE ${firmaVRozsahu(sql, user)} ORDER BY co.name, co.id`;
  const vlastni = shop?.dodavatel_crm_company_id ? firmy.find((f) => f.id === shop.dodavatel_crm_company_id) : null;
  return {
    firmy,
    vychozi: shop ? (vlastni ? `Dodavatel e-shopu (${vlastni.name})` : 'Dodavatel e-shopu (nenastaven)') : 'Dodavatel podle e-shopu',
  };
}

/** Vybraná firma dodavatele: id firmy v rozsahu uživatele, '' = dodavatel e-shopu, null = neplatná. */
export async function overDodavatele(sql, user, id) {
  const firma = String(id ?? '').trim();
  if (!firma) return '';
  const [f] = await sql`SELECT co.id FROM crm_companies co WHERE co.id = ${firma} AND ${firmaVRozsahu(sql, user)}`;
  return f ? f.id : null;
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

/**
 * Nákupní ceny z katalogu e-shopu (sortiment_zaznamy, tabulka varianty):
 * klíč (SKU nebo kód dodavatele, velkými písmeny) → { cena, sDph }. Shoda
 * podle SKU má přednost před kódem dodavatele; když klíči odpovídá víc
 * variant s různou cenou, cena se nevezme. `sDph`: cena s DPH tak, jak ji
 * vede katalog, jinak bez DPH (÷ 1,21 jako vzorec Dílny), na haléře.
 */
export async function cenyZKatalogu(sql, shopId, klice, { sDph = false } = {}) {
  const hledane = [...new Set(klice.map((k) => String(k ?? '').trim().toUpperCase()).filter(Boolean))];
  if (!shopId || !hledane.length) return new Map();
  const varianty = await sql`
    SELECT upper(btrim(pole->>'sku')) AS sku, upper(btrim(COALESCE(pole->>'kodDodavatele', ''))) AS kod,
           pole->>'nakupCenaDph' AS cena_dph
      FROM sortiment_zaznamy
     WHERE shop_id = ${shopId} AND tabulka = 'varianty'
       AND (upper(btrim(pole->>'sku')) = ANY(${hledane}::text[])
            OR upper(btrim(COALESCE(pole->>'kodDodavatele', ''))) = ANY(${hledane}::text[]))`;
  const ceny = new Map();
  for (const klic of hledane) {
    const podleSku = varianty.filter((v) => v.sku === klic);
    const shody = podleSku.length ? podleSku : varianty.filter((v) => v.kod === klic);
    const hodnoty = [...new Set(shody.map((v) => Number(v.cena_dph)).filter((n) => Number.isFinite(n) && n > 0))];
    if (hodnoty.length !== 1) continue;
    const cena = sDph ? hodnoty[0] : hodnoty[0] / DELITEL_DPH_DILNA;
    ceny.set(klic, { cena: Math.round((cena + Number.EPSILON) * 100) / 100, sDph });
  }
  return ceny;
}

/**
 * Doplní řádkům vydané objednávky bez ceny nákupní cenu z katalogu e-shopu
 * objednávky (podle kódu řádku: SKU nebo kód dodavatele), ceny s DPH jen
 * u dokladu s cenami s DPH. Zrušenou nemění. Vrací null (doklad není),
 * { doplneno, bezCeny } nebo { chyba: 'zrusena' | 'bezKatalogu' }.
 */
export async function doplnCenyZKatalogu(sql, { dokladId, uzivatelId = null }) {
  return sql.begin(async (tx) => {
    const [d] = await tx`
      SELECT id, stav, shop_id, ceny_s_dph FROM nakupni_doklady
       WHERE id = ${String(dokladId)} AND druh = 'vydana_objednavka' FOR UPDATE`;
    if (!d) return null;
    if (d.stav === 'zrusena') return { chyba: 'zrusena' };
    const [katalog] = d.shop_id ? await tx`SELECT 1 FROM sortiment_eshopu WHERE shop_id = ${d.shop_id}` : [];
    if (!katalog) return { chyba: 'bezKatalogu' };
    const radky = await tx`
      SELECT id, kod FROM nakupni_doklady_polozky
       WHERE doklad_id = ${d.id} AND cena_za_jednotku IS NULL AND btrim(kod) <> '' ORDER BY poradi`;
    const ceny = await cenyZKatalogu(tx, d.shop_id, radky.map((r) => r.kod), { sDph: d.ceny_s_dph });
    let doplneno = 0;
    for (const r of radky) {
      const c = ceny.get(r.kod.trim().toUpperCase());
      if (!c) continue;
      await tx`UPDATE nakupni_doklady_polozky SET cena_za_jednotku = ${c.cena} WHERE id = ${r.id}`;
      doplneno++;
    }
    if (doplneno) {
      await tx`UPDATE nakupni_doklady SET modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${d.id}`;
      await tx`
        INSERT INTO nakupni_doklady_udalosti (doklad_id, druh, text, detail, created_by)
        VALUES (${d.id}, 'uprava', ${`Doplněny nákupní ceny z katalogu (řádků: ${doplneno})`}, ${tx.json({ doplneno })}, ${uzivatelId})`;
    }
    return { doplneno, bezCeny: radky.length - doplneno };
  });
}

/**
 * Poznámka vydané objednávky: odkud jsou počty, objednávky, vynechané,
 * upozornění. `zbytkem`: [{ cislo, zObjednavky }] objednávky bez vlastních
 * řádků, navázané jen kvůli zbytku balení z objednávky této VO.
 */
function textObjednavky({ zdroj, kdy, zahrnute, vynechane, upozorneni, castecne = [], zbytkem = [] }) {
  const ZDROJE = {
    web: `Z vybraných přijatých objednávek podle plánu balení webu (dotaz ${kdy}). Počty jsou celá balení; řádky s neznámým balením doplňte ručně.`,
    sklad: `Z vybraných přijatých objednávek podle skladu One SEIL (${kdy}): objednávky dostaly nejdřív kusy ze skladu a ze zbytků balení na cestě, zbytek je po celých baleních. Co balení přebývá, jde do skladu.`,
    polozky: `Z vybraných přijatých objednávek (${kdy}): počty, jak byly objednané.`,
  };
  const radky = [
    ZDROJE[zdroj] ?? ZDROJE.polozky,
    `Přijaté objednávky: ${seznamCisel(zahrnute)}.`,
  ];
  if (vynechane.length) {
    radky.push(`Vynechané: ${vynechane.map((v) => `#${v.cislo} ${v.vo ? `(už ve ${v.vo})` : `(${DUVODY_VYNECHANI[v.duvod]})`}`).join(', ')}.`);
  }
  const jenZbytek = castecne.filter((x) => zahrnute.includes(x.cislo));
  if (jenZbytek.length) {
    radky.push(`Část zboží už je v jiné vydané objednávce, sem šlo jen zbylé: ${jenZbytek.map((x) => `#${x.cislo} (${x.vo})`).join(', ')}.`);
  }
  const zdrojeZbytku = new Map();
  for (const x of zbytkem) zdrojeZbytku.set(x.cislo, new Set([...(zdrojeZbytku.get(x.cislo) ?? []), x.zObjednavky]));
  if (zdrojeZbytku.size) {
    radky.push(`Jen ze zbytku balení (bez vlastních řádků): ${[...zdrojeZbytku].map(([c, z]) => `#${c} (z ${seznamCisel([...z])})`).join(', ')}.`);
  }
  for (const u of upozorneni) radky.push(`Upozornění: ${u}`);
  return radky.join('\n').slice(0, LIMITY_NAKUPU.text);
}

/**
 * Hromadná akce: vydaná objednávka za každý e-shop z vybraných přijatých
 * objednávek. `ids`: id objednávek (mimo rozsah e-shopů se přeskočí jako
 * neexistující). `firmaId`: dodavatel z CRM pro všechny založené VO (ověřený
 * overDodavatele), bez něj dodavatel zboží e-shopu. Vrací { zalozene: [{ id,
 * cislo, shopId, eshop, objednavek, radku }], vynechane: [{ cislo, duvod,
 * vo? }], skladem: [{ id, cislo, shopId }] (označené Připraveno k odeslání,
 * ve `vynechane` nejsou), chyby: [{ shopId, eshop, kod }] }.
 */
export async function objednatUDodavatele(sql, { user, ids, firmaId = null, fetchImpl = fetch, log } = {}) {
  const vysledek = { zalozene: [], vynechane: [], skladem: [], chyby: [] };
  if (!ids?.length) return vysledek;

  const objednavky = await sql`
    SELECT o.id, o.order_number, o.shop_id, o.status
      FROM shop_orders o
     WHERE o.id = ANY(${ids}::text[]) AND o.shop_id IS NOT NULL AND ${vRozsahu(sql, user, sql`o.shop_id`)}
     ORDER BY o.created_at, o.id`;
  if (!objednavky.length) return vysledek;

  const objednane = await objednaneKody(sql, objednavky.map((o) => o.id));
  const shopIds = [...new Set(objednavky.map((o) => o.shop_id))];
  const shopy = await sql`
    SELECT s.id, s.name, s.slug, s.url, s.dodavatel_crm_company_id, se.schema_webu, se.zdroj
      FROM shops s LEFT JOIN sortiment_eshopu se ON se.shop_id = s.id
     WHERE s.id = ANY(${shopIds}::int[]) ORDER BY s.id`;

  for (const shop of shopy) {
    const jeho = objednavky.filter((o) => o.shop_id === shop.id);
    const vynechane = [];
    const zive = [];
    for (const o of jeho) {
      if (o.status === STORNOVANA) vynechane.push({ cislo: o.order_number, duvod: 'storno' });
      else zive.push(o);
    }
    const vsechnyPolozky = zive.length ? await sql`
      SELECT id, order_id, sku, supplier_code, name, quantity, cost_price, cost_price_vat_included
        FROM shop_order_items WHERE order_id = ANY(${zive.map((o) => o.id)}::text[]) ORDER BY id` : [];

    // Objednávka s VO: dál jen zboží, které v žádné její VO ještě není.
    const kandidati = [];
    const castecne = [];
    for (const o of zive) {
      const u = objednane.get(o.id);
      if (!u) { kandidati.push(o); continue; }
      const zbyva = vsechnyPolozky.filter((p) => p.order_id === o.id && !jePseudoPolozka(p.sku) && Number(p.quantity) > 0 && !jeUDodavatele(p, u.kody));
      if (!zbyva.length) vynechane.push({ cislo: o.order_number, duvod: 'uz', vo: u.vo });
      else { kandidati.push(o); castecne.push({ cislo: o.order_number, vo: u.vo }); }
    }
    if (!kandidati.length) {
      vysledek.vynechane.push(...vynechane);
      continue;
    }
    const idKandidatu = new Set(kandidati.map((o) => o.id));
    const polozkyObjednavek = vsechnyPolozky.filter((p) => idKandidatu.has(p.order_id) && !jeUDodavatele(p, objednane.get(p.order_id)?.kody));
    const dodavatel = firmaId || shop.dodavatel_crm_company_id || null;
    const ted = new Date();
    const kdy = `${ceskeDatum(prazskyCas(ted).datum)} ${ted.toLocaleTimeString('cs-CZ', { timeZone: 'Europe/Prague', hour: 'numeric', minute: '2-digit' })}`;
    let radky;
    const upozorneni = [];
    // Zbytky balení z plánu webu (vazbyZbytku): do nové VO, nebo k nezrušené VO zdroje.
    let zbytky = { doNove: [], kExistujicim: [], kNove: [] };
    // Plán webu jim nedal nic k objednání ani ze zbytku balení: značka „skladem“.
    const skladem = [];
    // Plán webu nic nedal, skladem ale nejsou (zbytek ze zdroje bez VO, bez
    // zboží, vlastní VO): případná značka se smaže.
    const bezZnacky = [];
    const idCisla = new Map(kandidati.map((o) => [String(o.order_number), o.id]));

    const zeSkladu = await planZeSkladu(sql, shop);
    if (zeSkladu) {
      const v = await objednatZeSkladu(sql, { shop, kandidati, polozkyObjednavek, fakturyOd: zeSkladu.fakturyOd, kdy, ted, user, dodavatel, objednane, castecne });
      vysledek.vynechane.push(...vynechane, ...v.vynechane.filter((x) => x.duvod !== 'skladem'));
      if (v.skladem?.length) {
        log?.info?.({ shopId: shop.id, objednavek: v.skladem.map((x) => x.cislo) }, 'Objednávky se zbožím skladem označeny Připraveno k odeslání');
        vysledek.skladem.push(...v.skladem.map((x) => ({ ...x, shopId: shop.id })));
      }
      if (v.chyba) {
        vysledek.chyby.push({ shopId: shop.id, eshop: shop.name, kod: v.chyba });
        continue;
      }
      if (v.zalozena) {
        log?.info?.({ nakup: v.zalozena.id, cislo: v.zalozena.cislo, shopId: shop.id, objednavek: v.objednavek, zeZbytku: v.zeZbytku }, 'Vydaná objednávka ze skladu One SEIL založena');
        vysledek.zalozene.push({ id: v.zalozena.id, cislo: v.zalozena.cislo, shopId: shop.id, eshop: shop.name, objednavek: v.objednavek, radku: v.radku });
      }
      continue;
    }

    if (shop.schema_webu === 'dilna') {
      const plan = await nactiPlanWebu(shop, kandidati.map((o) => o.order_number), { fetchImpl, log });
      if (!plan.ok) {
        vysledek.chyby.push({ shopId: shop.id, eshop: shop.name, kod: plan.kod });
        vysledek.vynechane.push(...vynechane);
        continue;
      }
      // Cena z položky objednávky, jinak z katalogu e-shopu (Dílna nákupní cenu neposílá).
      const ceny = cenyZPolozek(polozkyObjednavek);
      const skuPlanu = plan.objednavky.flatMap((o) => [...(Array.isArray(o?.objednat) ? o.objednat : []), ...(Array.isArray(o?.bezBaleni) ? o.bezBaleni : [])])
        .map((r) => String(r?.sku ?? '').trim().toUpperCase()).filter((sku) => sku && !ceny.has(sku));
      for (const [sku, c] of await cenyZKatalogu(sql, shop.id, skuPlanu)) ceny.set(sku, c);
      const kryte = new Map(kandidati.filter((o) => objednane.has(o.id)).map((o) => [String(o.order_number), objednane.get(o.id)]));
      const z = radkyZPlanuWebu(plan.objednavky, { cisla: kandidati.map((o) => o.order_number), ceny, kryte });
      // Objednávka, které stačí zbytek balení, se naváže na VO, která balení
      // nese (jako prevedZbytek po přepnutí): po Dorazilo je pak Připraveno
      // k odeslání. Bez vlastních řádků už není vynechaná (`nic`): s balením
      // v nové VO jde do ní, s balením ve starší VO je `uz` s jejím číslem.
      zbytky = await vazbyZbytku(sql, { shopId: shop.id, z, plan: plan.objednavky, kandidati });
      const doNove = new Set(zbytky.doNove.map((x) => x.cislo).filter((c) => !z.zahrnute.includes(c)));
      // Skladem je objednávka se zbožím, bez platné vazby na nezrušenou VO,
      // které plán nedal nic k objednání ani ze zbytku balení.
      const zeZbytku = new Set(z.zeZbytku.map((x) => x.cislo));
      const sZbozim = new Set(polozkyObjednavek.filter((p) => !jePseudoPolozka(p.sku) && Number(p.quantity) > 0).map((p) => p.order_id));
      for (const v of z.vynechane) {
        const vo = [...new Set(zbytky.kExistujicim.filter((x) => x.cislo === v.cislo).map((x) => x.voCislo))];
        const id = idCisla.get(v.cislo);
        // Vlastní řádky už ve VO: s VO zdroje zbytku ze starší VO v čísle.
        if (v.duvod === 'uz') { vynechane.push({ ...v, vo: [...new Set([...(objednane.get(id)?.cisla ?? []), ...vo])].join(', ') }); continue; }
        if (v.duvod !== 'nic') { vynechane.push(v); continue; }
        if (doNove.has(v.cislo)) continue;
        if (vo.length) vynechane.push({ cislo: v.cislo, duvod: 'uz', vo: vo.join(', ') });
        else if (!zeZbytku.has(v.cislo) && sZbozim.has(id) && !objednane.has(id)) skladem.push({ id, cislo: v.cislo });
        else { vynechane.push(v); bezZnacky.push(id); }
      }
      if (z.sChybou.length) {
        upozorneni.push(`odpis skladu na webu skončil u ${seznamCisel(z.sChybou)} chybou, počty jsou z uloženého plánu webu. Zkontrolujte je.`);
      }
      upozorneni.push(...await zbytkyBezObjednavky(sql, shop.id, z.zeZbytku, z.zahrnute));
      radky = {
        polozky: z.polozky, cenySDph: z.cenySDph, zahrnute: z.zahrnute, zdroj: 'web',
        zbytkem: zbytky.doNove.filter((x) => doNove.has(x.cislo)),
      };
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

    if (radky.polozky.length > LIMITY_NAKUPU.polozek) {
      upozorneni.push(`řádků je víc než ${LIMITY_NAKUPU.polozek}, objednávka nese jen prvních ${LIMITY_NAKUPU.polozek}. Zbytek objednejte zvlášť.`);
      radky.polozky = radky.polozky.slice(0, LIMITY_NAKUPU.polozek);
    }

    const zahrnuteIds = kandidati.filter((o) => radky.zahrnute.includes(o.order_number)).map((o) => o.id);
    // Do nové VO: zahrnuté a objednávky jen ze zbytku jejího balení.
    const doVo = [...zahrnuteIds, ...new Set((radky.zbytkem ?? []).map((x) => idCisla.get(x.cislo)))];
    const kZbytku = [...zbytky.kExistujicim, ...zbytky.kNove].map((x) => x.orderId);
    // Značka „skladem“ (jen plán webu) se smaže objednávce, kterou běh dá do
    // VO, naváže na zbytek, nebo které nic nevykryl. Bez jiného zápisu se do
    // transakce jde, jen když ji některá z nich má.
    const smazat = radky.zdroj === 'web' ? [...new Set([...doVo, ...kZbytku, ...bezZnacky])] : [];
    const seZnackou = smazat.length > 0 && (await sql`
      SELECT 1 FROM objednavky_vykryte_skladem WHERE order_id = ANY(${smazat}::text[]) LIMIT 1`).length > 0;
    if (!radky.polozky.length && !zbytky.kExistujicim.length && !skladem.length && !seZnackou) {
      vysledek.vynechane.push(...vynechane);
      continue;
    }
    const zamknout = [...new Set([...doVo, ...kZbytku, ...skladem.map((x) => x.id), ...smazat])];
    const cilove = [...new Set(zbytky.kExistujicim.map((x) => x.voId))].sort();
    const datum = prazskyCas(ted).datum;
    const vynechaneSeSkladem = [...vynechane, ...skladem.map((x) => ({ cislo: x.cislo, duvod: 'skladem' }))];
    const zapsano = await sql.begin(async (tx) => {
      await tx`SELECT id FROM shop_orders WHERE id = ANY(${zamknout}::text[]) ORDER BY id FOR UPDATE`;
      // Pod zámek ještě před porovnáním vazeb i nezrušené VO, na které mají
      // objednávky běhu vazbu s celým zbožím, spolu s VO zdroje zbytku.
      // Smazání a zrušení VO (smazNakup, uložení dokladu) zamyká jen VO, ne
      // objednávky: bez toho by vlastní VO mohla zaniknout mezi kontrolou
      // a zápisem zbytkové vazby a ta by vznikla bez příznaku smíšené
      // (F2P-RA-1). Takhle smazání buď doběhne dřív (podpis nesedí, běh
      // skončí souběhem), nebo počká na konec běhu. Pořadí zámků objednávky →
      // VO jako u objednatZeSkladu; smazání a uložení VO objednávky nezamyká.
      const zive = await tx`
        SELECT id FROM nakupni_doklady
         WHERE druh = 'vydana_objednavka' AND stav <> 'zrusena'
           AND (id = ANY(${cilove}::text[]) OR id IN (
                 SELECT doklad_id FROM nakupni_doklady_objednavky
                  WHERE order_id = ANY(${zamknout}::text[]) AND cardinality(kody_zbytku) = 0))
         ORDER BY id FOR UPDATE`;
      if (podpisVazeb(await objednaneKody(tx, zamknout), zamknout) !== podpisVazeb(objednane, zamknout)) return null;
      // VO zdroje zbytku mezitím zrušená: vazba by vedla na zboží, které nepřijde.
      const zamcene = new Set(zive.map((x) => x.id));
      if (cilove.some((id) => !zamcene.has(id))) return null;
      const zalozena = radky.polozky.length ? await zalozObjednavkuDodavateli(tx, {
        nazev: `Z přijatých objednávek ${ceskeDatum(datum)}`,
        datum, stav: 'rozpracovana', shopId: shop.id, firmaId: dodavatel,
        cenySDph: radky.cenySDph,
        text: textObjednavky({ zdroj: radky.zdroj, kdy, zahrnute: radky.zahrnute, vynechane: vynechaneSeSkladem, upozorneni, castecne, zbytkem: radky.zbytkem }),
        polozky: radky.polozky, objednavky: doVo, uzivatelId: user?.id ?? null,
        udalost: `Vydaná objednávka založena z vybraných přijatých objednávek (objednávek: ${doVo.length})`,
      }) : null;
      // Objednávky s vlastními řádky už ve VO, jejichž zdroj zbytku jde do zakládané VO: zbytková vazba k ní.
      const kNove = zalozena ? zbytky.kNove.map((x) => ({ ...x, voId: zalozena.id, voCislo: zalozena.cislo })) : [];
      const navazano = await navazZbytky(tx, [...zbytky.kExistujicim, ...kNove], user?.id ?? null);
      // Bez vlastních řádků v nové VO bere objednávka jen zbytek: vlastní VO nepotřebuje.
      const doNoveVo = new Set(doVo);
      await zbytkyNaCele(tx, zbytky.kExistujicim.filter((x) => !doNoveVo.has(x.orderId)).map((x) => ({ orderId: x.orderId, voId: x.voId })));
      await zapisZnacky(tx, { skladem, zdroj: 'plan-webu', polozky: polozkyObjednavek, smazat, uzivatelId: user?.id ?? null });
      // Příznak smíšené podle stavu všech objednávek běhu (i s vlastní VO
      // z dřívějška), až po zbytkyNaCele: zbytkové vazby platí jen s vlastní VO.
      await oznacSmisene(tx, zamknout);
      return { zalozena, navazano };
    }).catch((err) => {
      // Uváznutí (40P01): doplnění rozpadu zamkne VO a pak čeká na objednávku,
      // kterou drží tento běh. Postgres jednu transakci vrátí; tenhle běh se
      // pak hlásí jako souběh (zkusit znovu), ne jako chyba serveru.
      if (err?.code === '40P01') {
        log?.warn?.({ shopId: shop.id }, 'Objednat u dodavatele: uváznutí zámků, běh vrácen jako souběh');
        return null;
      }
      throw err;
    });
    vysledek.vynechane.push(...vynechane);
    if (!zapsano) {
      vysledek.chyby.push({ shopId: shop.id, eshop: shop.name, kod: 'soubeh' });
      continue;
    }
    if (skladem.length) {
      log?.info?.({ shopId: shop.id, objednavek: skladem.map((x) => x.cislo) }, 'Objednávky se zbožím skladem označeny Připraveno k odeslání');
      vysledek.skladem.push(...skladem.map((x) => ({ ...x, shopId: shop.id })));
    }
    if (zapsano.navazano) {
      log?.info?.({ shopId: shop.id, vazeb: zapsano.navazano, vo: cilove }, 'Objednávky ze zbytku balení navázány na vydané objednávky zdroje');
    }
    const { zalozena } = zapsano;
    if (!zalozena) continue;
    log?.info?.({ nakup: zalozena.id, cislo: zalozena.cislo, shopId: shop.id, objednavek: doVo.length }, 'Vydaná objednávka z vybraných objednávek založena');
    vysledek.zalozene.push({
      id: zalozena.id, cislo: zalozena.cislo, shopId: shop.id, eshop: shop.name,
      objednavek: doVo.length, radku: radky.polozky.length,
    });
  }
  return vysledek;
}

/**
 * Zbytky balení z plánu webu (`z.zeZbytku` z radkyZPlanuWebu) k navázání
 * objednávky na vydanou objednávku, která balení nese. Bere zahrnuté
 * objednávky, ty, které nic objednat nepotřebují (`nic`), a ty, jejichž
 * vlastní řádky už jsou ve VO (`uz` z plánu); běžící odpis ani chyba bez
 * plánu se nenavážou.
 *
 *   doNove        [{ cislo, zObjednavky, sku, kusu }]: zdroj jde do zakládané
 *                 VO s řádkem téhož SKU (skuObjednavek), objednávka do ní
 *   kNove         [{ cislo, orderId, zObjednavky, sku, kusu, kod }]: totéž
 *                 u objednávky `uz`, k zakládané VO jen zbytkovou vazbou
 *                 s kódem řádku (navazZbytky po založení VO)
 *   kExistujicim  [{ cislo, orderId, zObjednavky, sku, kusu, voId, voCislo,
 *                 kod }]: nezrušené VO zdroje, jejichž řádek má kód zbytku
 *                 (SKU, nebo kód dodavatele téhož SKU z plánu webu a položek
 *                 obou objednávek)
 *
 * Zdroj bez takové VO nic nenaváže, objednávka zůstane `nic` nebo `uz` jen
 * s vlastní VO (zdroj v žádné VO upozorní zbytkyBezObjednavky).
 */
async function vazbyZbytku(sql, { shopId, z, plan, kandidati }) {
  const vysledek = { doNove: [], kExistujicim: [], kNove: [] };
  const idCisla = new Map(kandidati.map((o) => [String(o.order_number), o.id]));
  const sVlastniVo = new Set(z.vynechane.filter((v) => v.duvod === 'uz').map((v) => v.cislo));
  const povolene = new Set([...z.zahrnute, ...z.vynechane.filter((v) => v.duvod === 'nic').map((v) => v.cislo), ...sVlastniVo]);
  const zbytky = z.zeZbytku.filter((x) => povolene.has(x.cislo) && idCisla.has(x.cislo) && kodVelky(x.sku) && x.zObjednavky !== x.cislo);
  if (!zbytky.length) return vysledek;

  const cislaZdroju = [...new Set(zbytky.map((x) => x.zObjednavky))];
  const zdroje = await sql`
    SELECT id, order_number FROM shop_orders WHERE shop_id = ${shopId} AND order_number = ANY(${cislaZdroju}::text[])`;
  const idZdroje = new Map(zdroje.map((o) => [o.order_number, o.id]));
  const voZdroju = await objednaneKody(sql, zdroje.map((o) => o.id));

  // Kódy, pod kterými může mít VO řádek SKU zbytku: SKU a kódy dodavatele.
  const kodySku = new Map();
  const pridejKod = (sku, kod) => {
    const s = kodVelky(sku);
    if (!s) return;
    if (!kodySku.has(s)) kodySku.set(s, new Set([s]));
    if (kodVelky(kod)) kodySku.get(s).add(kodVelky(kod));
  };
  for (const o of Array.isArray(plan) ? plan : []) {
    for (const r of [...(Array.isArray(o?.objednat) ? o.objednat : []), ...(Array.isArray(o?.bezBaleni) ? o.bezBaleni : [])]) {
      pridejKod(r?.sku, r?.kodDodavatele);
    }
  }
  const idPolozek = [...new Set([...zdroje.map((o) => o.id), ...zbytky.map((x) => idCisla.get(x.cislo))])];
  for (const p of await sql`SELECT sku, supplier_code FROM shop_order_items WHERE order_id = ANY(${idPolozek}::text[])`) {
    pridejKod(p.sku, p.supplier_code);
  }

  const kodyNove = new Set(z.polozky.map((p) => kodVelky(p.kod)));
  for (const x of zbytky) {
    const sku = kodVelky(x.sku);
    const kody = kodySku.get(sku) ?? new Set([sku]);
    if (z.skuObjednavek.get(x.zObjednavky)?.has(sku)) {
      if (!sVlastniVo.has(x.cislo)) { vysledek.doNove.push(x); continue; }
      const kod = [...kody].find((k) => kodyNove.has(k));
      if (kod) vysledek.kNove.push({ ...x, orderId: idCisla.get(x.cislo), kod });
      continue;
    }
    for (const vo of voZdroju.get(idZdroje.get(x.zObjednavky))?.vos ?? []) {
      const kod = [...kody].find((k) => vo.kody.has(k));
      if (kod) vysledek.kExistujicim.push({ ...x, orderId: idCisla.get(x.cislo), voId: vo.id, voCislo: vo.cislo, kod });
    }
  }
  return vysledek;
}

/**
 * Vazby objednávek na VO zdroje zbytku (vazbyZbytku → kExistujicim a kNove)
 * s událostí na VO, za objednávku a VO jedna. Vazba nese kódy zbytku
 * (kody_zbytku, migrace 099): u dodavatele je pro objednávku jen zboží těch
 * kódů. Už navázané zbytkové vazbě kódy přidá, vazbu s celým zbožím nechá.
 * Má-li objednávka vazbu s celým zbožím na nezrušenou VO (vlastniVoSql), je
 * vložená i rozšířená vazba smíšená (`smisena`, i mimo akci; jednou smíšená
 * zůstane). Volající drží zámky objednávek. Vrací počet nových vazeb.
 */
export async function navazZbytky(tx, kExistujicim, uzivatelId) {
  const skupiny = new Map();
  for (const x of kExistujicim) {
    const klic = `${x.voId}|${x.orderId}`;
    if (!skupiny.has(klic)) skupiny.set(klic, { voId: x.voId, orderId: x.orderId, cislo: x.cislo, zbytky: [], kody: new Set() });
    skupiny.get(klic).zbytky.push({ kod: x.kod, kusu: x.kusu, zObjednavky: x.zObjednavky });
    skupiny.get(klic).kody.add(kodVelky(x.kod));
  }
  let navazano = 0;
  for (const s of skupiny.values()) {
    const kody = [...s.kody].sort();
    const [nova] = await tx`
      INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id, kody_zbytku, smisena)
      VALUES (${s.voId}, ${s.orderId}, ${kody}::text[], ${vlastniVoSql(tx, s.orderId)})
      ON CONFLICT DO NOTHING RETURNING order_id`;
    if (!nova) {
      await tx`
        UPDATE nakupni_doklady_objednavky
           SET kody_zbytku = ARRAY(SELECT DISTINCT k FROM unnest(kody_zbytku || ${kody}::text[]) k ORDER BY k),
               smisena = smisena OR ${vlastniVoSql(tx, s.orderId)}
         WHERE doklad_id = ${s.voId} AND order_id = ${s.orderId} AND cardinality(kody_zbytku) > 0`;
      continue;
    }
    navazano += 1;
    const co = s.zbytky.map((x) => `${x.kod} ${Number(x.kusu).toLocaleString('cs-CZ')} ks z #${x.zObjednavky}`).join(', ');
    await zapisUdalostNakupu(tx, s.voId, 'navazani', `Objednávka #${s.cislo} navázána: bere zbytek balení ${co} (plán webu)`,
      { orderId: s.orderId, zbytky: s.zbytky }, uzivatelId);
  }
  return navazano;
}

/**
 * Příznak smíšené podle stavu objednávek `orderIds` (všechny objednávky běhu
 * akce, na jeho konci): zbytkové vazby objednávky, která má vazbu s celým
 * zbožím na nezrušenou VO (vlastniVoSql), jsou smíšené (`smisena`, migrace
 * 099) a platí jen s takovou vazbou (ucinnaVazbaSql). Nezáleží na tom, jestli
 * vlastní VO zakládá tento běh, nebo už byla, ani jestli zbytková vazba
 * vznikla dřív, v témže běhu, nebo později. Zrušení i smazání vlastní VO
 * objednávku vrátí do K objednání; smazání vezme vazbu s celým zbožím
 * kaskádou, příznak zůstane. Označí jen vazby, které teď platí (stav ani
 * objednaneKody se tím nezmění), proto smí až po zbytkyNaCele: vazba
 * převedená na celou je od té chvíle vlastní. Volající drží zámky objednávek.
 */
async function oznacSmisene(tx, orderIds) {
  if (!orderIds.length) return;
  await tx`
    UPDATE nakupni_doklady_objednavky v SET smisena = TRUE
     WHERE v.order_id = ANY(${orderIds}::text[]) AND cardinality(v.kody_zbytku) > 0 AND NOT v.smisena
       AND ${vlastniVoSql(tx, tx`v.order_id`)}`;
}

/**
 * Objednávka, které běh nedal nic do nové VO (zbytek balení na cestě a sklad
 * stačí), vlastní VO nepotřebuje: zbytkové vazby `pary` ([{ orderId, voId }])
 * na nezrušené VO, které kvůli zrušené nebo smazané vlastní VO neplatí
 * (ucinnaVazbaSql), se změní na vazby s celým zbožím (příznak smíšené
 * zmizí). Jinak by smíšená objednávka po zrušení své VO zůstala
 * K objednání, i když jí zbytek a sklad stačí. Platné vazby ani vazby
 * s celým zbožím nemění. Vrací [{ orderId, cislo (VO) }].
 */
async function zbytkyNaCele(tx, pary) {
  if (!pary.length) return [];
  return tx`
    UPDATE nakupni_doklady_objednavky v SET kody_zbytku = '{}', smisena = FALSE
      FROM nakupni_doklady d,
           unnest(${pary.map((x) => x.orderId)}::text[], ${pary.map((x) => x.voId)}::text[]) AS x(order_id, doklad_id)
     WHERE v.order_id = x.order_id AND v.doklad_id = x.doklad_id
       AND d.id = v.doklad_id AND d.druh = 'vydana_objednavka' AND d.stav <> 'zrusena'
       AND cardinality(v.kody_zbytku) > 0 AND NOT ${ucinnaVazbaSql(tx, 'v')}
    RETURNING v.order_id AS "orderId", d.cislo`;
}

/**
 * Značky „skladem“ (objednavky_vykryte_skladem, migrace 099) pod zámky
 * objednávek: `skladem` ([{ id, cislo }]) dostanou značku se zbožím
 * objednávky v detailu (opakovaný běh ji obnoví i s časem zjištění),
 * `smazat` (id) o ni přijdou.
 */
async function zapisZnacky(tx, { skladem, zdroj, polozky, smazat = [], uzivatelId = null }) {
  for (const x of skladem) {
    const zbozi = polozky.filter((p) => p.order_id === x.id && !jePseudoPolozka(p.sku) && Number(p.quantity) > 0)
      .map((p) => ({ sku: String(p.sku ?? '').trim(), kusu: Number(p.quantity) }));
    await tx`
      INSERT INTO objednavky_vykryte_skladem (order_id, zdroj, detail, created_by)
      VALUES (${x.id}, ${zdroj}, ${tx.json({ cislo: x.cislo, polozky: zbozi })}, ${uzivatelId})
      ON CONFLICT (order_id) DO UPDATE
        SET zdroj = EXCLUDED.zdroj, detail = EXCLUDED.detail, created_by = EXCLUDED.created_by, created_at = NOW()`;
  }
  if (smazat.length) await tx`DELETE FROM objednavky_vykryte_skladem WHERE order_id = ANY(${smazat}::text[])`;
}

/**
 * Dílna po přepnutí (R4): plán ze skladu One SEIL a zápis v jedné
 * transakci. Zamkne vybrané objednávky (pořadí id) a pak VO e-shopu se
 * zbytky (pořadí id), VO bez uloženého rozpadu ho dostanou z návrhu.
 * Objednávka celá ze skladu (bez platné vazby na nezrušenou VO) dostane
 * značku „skladem“, ostatní vybrané o ni přijdou (zapisZnacky). Vrací
 * { zalozena, objednavek, radku, zeZbytku, vynechane (i `skladem` do
 * poznámky VO), skladem: [{ id, cislo }], chyba }.
 */
async function objednatZeSkladu(sql, { shop, kandidati, polozkyObjednavek, fakturyOd, kdy, ted, user, dodavatel, objednane, castecne }) {
  const ceny = cenyZPolozek(polozkyObjednavek);
  const chybiCena = [...new Set(polozkyObjednavek.map((p) => String(p.sku ?? '').trim().toUpperCase()))].filter((sku) => sku && !ceny.has(sku));
  for (const [sku, c] of await cenyZKatalogu(sql, shop.id, chybiCena)) ceny.set(sku, c);
  const uzivatelId = user?.id ?? null;
  return sql.begin(async (tx) => {
    const ids = kandidati.map((o) => o.id);
    await tx`SELECT id FROM shop_orders WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
    if (podpisVazeb(await objednaneKody(tx, ids), ids) !== podpisVazeb(objednane, ids)) return { chyba: 'soubeh', vynechane: [] };
    const vos = await tx`
      SELECT id, shop_id, rozpad_at FROM nakupni_doklady
       WHERE druh = 'vydana_objednavka' AND shop_id = ${shop.id} AND stav = ANY(${STAVY_SE_ZBYTKEM}::text[])
       ORDER BY id FOR UPDATE`;
    for (const vo of vos.filter((x) => !x.rozpad_at)) {
      await ulozRozpad(tx, vo.id, (await navrhRozpadu(tx, vo)).radky, { uzivatelId });
    }
    const plan = await planObjednani(tx, { shopId: shop.id, fakturyOd, vybrane: kandidati, polozky: polozkyObjednavek, ceny });
    if (plan.polozky.length > LIMITY_NAKUPU.polozek) return { chyba: 'radku', vynechane: [] };

    const cisla = new Map(kandidati.map((o) => [o.id, o.order_number]));
    const idCisla = new Map(kandidati.map((o) => [o.order_number, o.id]));
    for (const z of plan.zeZbytku) {
      await prevedZbytek(tx, { ...z, cisloObjednavky: cisla.get(z.orderId), uzivatelId });
    }
    // Bez nových řádků (sklad a zbytky na cestě stačí): zbytkové vazby na
    // VO, které objednávce podle rozpadu kryjí zboží, jsou celé.
    const bezNovych = [...plan.zeSkladu, ...plan.zeZbytkuCisla].map((c) => idCisla.get(c));
    const cele = await zbytkyNaCele(tx, bezNovych.length ? await tx`
      SELECT DISTINCT z.order_id AS "orderId", z.doklad_id AS "voId" FROM nakupni_doklady_rozpad z
       WHERE z.order_id = ANY(${bezNovych}::text[])` : []);
    const sZbozim = new Set(polozkyObjednavek.filter((p) => !jePseudoPolozka(p.sku) && Number(p.quantity) > 0).map((p) => p.order_id));
    const skladem = [];
    const vynechane = [];
    for (const c of plan.zeSkladu) {
      const id = idCisla.get(c);
      const vo = [...new Set(cele.filter((x) => x.orderId === id).map((x) => x.cislo))];
      if (vo.length) vynechane.push({ cislo: c, duvod: 'uz', vo: vo.join(', ') });
      else if (sZbozim.has(id) && !objednane.has(id)) {
        skladem.push({ id, cislo: c });
        vynechane.push({ cislo: c, duvod: 'skladem' });
      } else vynechane.push({ cislo: c, duvod: 'nic' });
    }
    vynechane.push(...plan.zeZbytkuCisla.map((c) => ({ cislo: c, duvod: 'uz', vo: plan.zeZbytku.find((z) => cisla.get(z.orderId) === c)?.cislo })));
    const sklademIds = new Set(skladem.map((x) => x.id));
    await zapisZnacky(tx, { skladem, zdroj: 'sklad', polozky: polozkyObjednavek, smazat: ids.filter((id) => !sklademIds.has(id)), uzivatelId });
    if (!plan.polozky.length) {
      // Příznak smíšené podle stavu všech vybraných, po zbytkyNaCele (i bez nové VO).
      await oznacSmisene(tx, ids);
      return { zalozena: null, vynechane, skladem, zeZbytku: plan.zeZbytku.length };
    }

    const upozorneni = [...plan.upozorneni];
    const zbytkemZahrnute = plan.zeZbytku.filter((z) => plan.zahrnute.includes(cisla.get(z.orderId)));
    if (zbytkemZahrnute.length) {
      upozorneni.push(`část kusů dostaly ze zbytku balení na cestě: ${zbytkemZahrnute.map((z) => `#${cisla.get(z.orderId)} ${z.n} ks (${z.cislo})`).join(', ')}.`);
    }
    const zahrnuteIds = kandidati.filter((o) => plan.zahrnute.includes(o.order_number)).map((o) => o.id);
    const datum = prazskyCas(ted).datum;
    const zalozena = await zalozObjednavkuDodavateli(tx, {
      nazev: `Z přijatých objednávek ${ceskeDatum(datum)}`,
      datum, stav: 'rozpracovana', shopId: shop.id, firmaId: dodavatel,
      cenySDph: plan.cenySDph,
      text: textObjednavky({ zdroj: 'sklad', kdy, zahrnute: plan.zahrnute, vynechane, upozorneni, castecne }),
      polozky: plan.polozky, objednavky: zahrnuteIds, uzivatelId,
      udalost: `Vydaná objednávka založena z vybraných přijatých objednávek podle skladu One SEIL (objednávek: ${zahrnuteIds.length})`,
    });
    await ulozRozpad(tx, zalozena.id, plan.rozpad, { uzivatelId });
    // Příznak smíšené podle stavu všech vybraných (zahrnuté mají teď novou VO,
    // jiné vlastní VO z dřívějška): zbytková vazba platí jen s vlastní VO.
    await oznacSmisene(tx, ids);
    return { zalozena, objednavek: zahrnuteIds.length, radku: plan.polozky.length, zeZbytku: plan.zeZbytku.length, vynechane, skladem };
  });
}

/** Objednávky navázané na nezrušenou vydanou objednávku: id → čísla VO čárkou, od nejstarší. */
export async function uzObjednane(sql, orderIds) {
  return new Map([...await objednaneKody(sql, orderIds)].map(([id, x]) => [id, x.vo]));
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
