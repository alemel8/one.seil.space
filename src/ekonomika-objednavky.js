// Ekonomika přijaté objednávky: záložka Ekonomika na detailu objednávky
// (požadavek majitele 16. 12. 2026, migrace 096). Nákup a prodej zboží,
// doprava, sleva, práce pletařky, marže a čistý zisk, vše bez DPH.
//
// Počítá se při každém zobrazení z dat, která už existují. Uložený je jen
// ručně zadaný nákup dopravy (ekonomika_objednavek.doprava_nakup, NULL =
// stejně jako prodej dopravy, zadání majitele). Nic se nepředpočítává,
// zápis objednávky z e-shopů ani jejich API se nemění.
//
// Nákupní cena řádku zboží (za kus, Kč bez DPH); vyhrává první nalezený zdroj:
//  1. vydaná objednávka zboží (VO) navázaná na objednávku: řádek se stejným
//     kódem (klicPolozky = kód řádku VO z expedice), jednotka ks nebo žádná;
//     víc různých cen jen s rozpadem kusů této objednávky (vážený průměr),
//     bez rozpadu je cena nejednoznačná a jde se na další zdroj;
//  2. snímek z objednávky (shop_order_items.cost_price, Toneráček od 29. 10. 2026);
//  3. dnešní katalog e-shopu (cenyZKatalogu, jen tabulka varianty, tedy Dílna);
//  4. jinak cena chybí: řádek je vidět s prodejem, do nákupu, marže ani zisku
//     se nepočítá a výsledek je neúplný. Žádný odhad: Marketing odhaduje podle
//     marže e-shopu, u jedné objednávky by odhad vypadal jako skutečné číslo.
//
// Prodejní strana: price je s DPH za kus, total_price s DPH. Dopočtené řádky
// (PSEUDO_SKU) jdou zvlášť: DOPRAVA a DOBIRKA do dopravy, SLEVA-REG do slevy,
// PRACE do práce pletařky. Rozdíl total_price − Σ(price × ks) dorovnává
// stejně jako faktura (src/routes/invoices.js): kladný jde do dopravy,
// záporný do slevy, pod haléř se nebere. Tržby = total_price ÷ 1,21, takže
// sedí se základem faktury.
//
// Neplátce DPH (company_settings.vat_payer) počítá všude s DPH: prodej se
// nedělí, nákup bez DPH se násobí 1,21 (vzor src/ziskovost.js).
//
// Čistý modul: importuje jen sazbu a pseudo řádky z Marketingu, zaokrouhlení
// a pravidlo, jaká cena s pletařkou platí (src/pletarky-dohoda.js).
// expedice.js, objednat-u-dodavatele.js ani rozpad-nakupu.js ne: test by přes
// ně natáhl db.js (důvod v src/marketing/kpi.js). Kód řádku je proto kopie
// (klicPolozky), test hlídá, že se od expedice neliší. Načtení dat
// (nactiEkonomikuObjednavky) dostane dotaz, katalog a práva od routy.

import { SAZBA_DPH, jePseudoPolozka } from './marketing/kpi.js';
import { zaokrouhli2 } from './marketing/normalizace.js';
import { platnaDohoda } from './pletarky-dohoda.js';

const MENA = 'CZK';
const SAZBA = 1 + SAZBA_DPH / 100;
/** Jednotky řádku VO, u kterých je cena za kus. Balení (bal, kart) by dalo špatnou cenu kusu. */
const JEDNOTKY_KUSU = ['', 'ks'];

const TEXT_MENA = 'Ekonomika se počítá jen u objednávek v korunách.';
const TEXT_AIRTABLE = 'Objednávka převzatá z Airtable nemá ceny položek, ekonomiku nelze spočítat.';
const TEXT_BEZ_POLOZEK = 'Objednávka nemá žádné položky, ekonomiku nelze spočítat.';

// ── Pomocné ────────────────────────────────────────────────────

const cislo = (n) => { const x = Number(n); return Number.isFinite(x) ? x : 0; };
/** Číslo z databáze, null pro NULL, prázdné a nečíselné (jako marzeObjednavek v kpi.js). */
const neboNull = (n) => {
  if (n === null || n === undefined || n === '') return null;
  const x = Number(n);
  return Number.isFinite(x) ? x : null;
};
/** Na haléře, bez záporné nuly („-0,00 Kč“); null zůstane. */
const r2 = (n) => (n === null || n === undefined ? null : zaokrouhli2(n) + 0);
/** Procento na jedno desetinné místo, jen při kladném základu. */
const procento = (citatel, zaklad) => (zaklad > 0 ? Math.round((citatel / zaklad * 100 + Number.EPSILON) * 10) / 10 + 0 : null);
const normalizujKod = (kod) => String(kod ?? '').trim().toUpperCase().slice(0, 100);
const kc = (n) => `${(zaokrouhli2(n) + 0).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;

/** „A“, „A a B“, „A, B a C“. */
function vycet(polozky) {
  if (polozky.length <= 1) return polozky.join('');
  return `${polozky.slice(0, -1).join(', ')} a ${polozky[polozky.length - 1]}`;
}

/**
 * Kód řádku VO pro položku objednávky: kód dodavatele, jinak SKU, velkými
 * písmeny. Stejný klíč jako radekPolozky + kodRadku (src/expedice.js,
 * src/rozpad-nakupu.js), jen položka bez obou kódů dá '' místo „?“: VO
 * s řádkem „?“ by jinak spárovala dvě různé položky bez kódu.
 */
export function klicPolozky(item) {
  return normalizujKod(String(item?.supplier_code ?? '').trim() || String(item?.sku ?? '').trim());
}

/** Složená položka (balíček Dílny, multipack Toneráčku): SKU sestavy nebo kódy složek. */
function jeSestava(item) {
  return /[+*]/.test(String(item?.sku ?? '')) || /[+×]/.test(String(item?.supplier_code ?? ''));
}

/** Řádek zboží staré objednávky Toneráčku převzaté z Airtable: bez SKU, kódu i ceny. */
function bezProdejniCeny(item) {
  return !String(item?.sku ?? '').trim() && !String(item?.supplier_code ?? '').trim() && !(Number(item?.price) > 0);
}

function nelze(duvod, platce) {
  return { lzeSpocitat: false, duvod, platce, zbozi: null, sleva: 0, prace: null, doprava: null, vysledek: null, upozorneni: [] };
}

/**
 * Ceny z VO podle kódu: kód → { nakupKs, doklady } nebo { nejednoznacne, doklady }.
 * `prevod(cena, sDph)` převede cenu řádku na základ výpočtu (bez DPH, u neplátce s DPH).
 * Ceny se porovnávají na haléře: tatáž cena zadaná jednou s DPH a jednou bez je jedna.
 */
function cenyZVo(radkyVo, rozpad, prevod) {
  const kusy = new Map();
  for (const r of rozpad ?? []) {
    const klic = `${r.dokladId}\u0000${normalizujKod(r.kod)}`;
    kusy.set(klic, (kusy.get(klic) ?? 0) + cislo(r.kusu));
  }

  const podleKodu = new Map();
  for (const r of radkyVo ?? []) {
    const kod = normalizujKod(r.kod);
    const cena = Number(r.cena);
    if (!kod || !Number.isFinite(cena) || !(cena > 0)) continue;
    if (!JEDNOTKY_KUSU.includes(String(r.jednotka ?? '').trim().toLowerCase())) continue;
    if (String(r.mena || MENA).trim().toUpperCase() !== MENA) continue;
    const zaKus = prevod(cena, r.sDph === true);
    let doklady = podleKodu.get(kod);
    if (!doklady) podleKodu.set(kod, (doklady = new Map()));
    let dok = doklady.get(r.dokladId);
    if (!dok) doklady.set(r.dokladId, (dok = { id: r.dokladId, cislo: String(r.cislo ?? ''), url: r.url || null, ceny: new Map() }));
    const halere = Math.round(zaKus * 100);
    if (!dok.ceny.has(halere)) dok.ceny.set(halere, zaKus);
  }

  const vysledek = new Map();
  const odkaz = ({ id, cislo: c, url }) => ({ id, cislo: c, url });
  for (const [kod, doklady] of podleKodu) {
    const seznam = [...doklady.values()];
    const ceny = new Map();
    for (const dok of seznam) for (const [h, c] of dok.ceny) if (!ceny.has(h)) ceny.set(h, c);
    if (ceny.size === 1) {
      vysledek.set(kod, { nakupKs: [...ceny.values()][0], doklady: seznam.map(odkaz) });
      continue;
    }
    // Víc cen: vážený průměr podle kusů, které rozpad dal této objednávce.
    // Doklad bez jejích kusů cenu nedodal; doklad se dvěma cenami kódu
    // rozpad nerozliší, ten je nejednoznačný vždy.
    const sKusy = seznam.map((dok) => ({ dok, kusu: kusy.get(`${dok.id}\u0000${kod}`) ?? 0 })).filter((x) => x.kusu > 0);
    if (sKusy.length && sKusy.every((x) => x.dok.ceny.size === 1)) {
      const kusuCelkem = sKusy.reduce((s, x) => s + x.kusu, 0);
      const nakupKs = sKusy.reduce((s, x) => s + [...x.dok.ceny.values()][0] * x.kusu, 0) / kusuCelkem;
      vysledek.set(kod, { nakupKs, doklady: sKusy.map((x) => odkaz(x.dok)), prumer: sKusy.length > 1 });
      continue;
    }
    vysledek.set(kod, { nejednoznacne: true, doklady: seznam.map(odkaz) });
  }
  return vysledek;
}

function textNejednoznacne(doklady, kod) {
  const cisla = doklady.map((d) => d.cislo);
  return cisla.length === 1
    ? `${cisla[0]} má pro kód ${kod} víc různých cen. Nákupní cena se proto bere z dalšího zdroje.`
    : `${vycet(cisla)} mají pro kód ${kod} různou cenu. Nákupní cena se proto bere z dalšího zdroje.`;
}

/** Cena z katalogu pro položku: shoda podle SKU má přednost před kódem dodavatele. */
function cenaZKatalogu(katalog, item) {
  if (!(katalog instanceof Map)) return null;
  for (const klic of [item?.sku, item?.supplier_code]) {
    const k = String(klic ?? '').trim().toUpperCase();
    const c = k ? katalog.get(k) : undefined;
    if (c && Number.isFinite(Number(c.cena)) && Number(c.cena) >= 0) return c;
  }
  return null;
}

// ── Výpočet ────────────────────────────────────────────────────

/**
 * Ekonomika jedné objednávky. Vstup:
 *   totalPrice    shop_orders.total_price (s DPH)
 *   mena          shop_orders.currency
 *   polozky       řádky shop_order_items (price s DPH za kus, quantity, sku,
 *                 supplier_code, cost_price, cost_price_vat_included)
 *   cenyVo        řádky VO navázaných na objednávku (bez zrušených):
 *                 { dokladId, cislo, url, kod, jednotka, cena, sDph, mena }
 *   rozpad        kusy této objednávky v rozpadu VO: { dokladId, kod, kusu }
 *   cenyKatalogu  Map klíč (SKU nebo kód dodavatele, velkými) → { cena, sDph }
 *                 z cenyZKatalogu (src/objednat-u-dodavatele.js)
 *   nakupPrace    kolik stojí práce pletařek na zakázce (Kč bez DPH, viz
 *                 nakladPrace()), null = neznámé, 'skryto' = člověk bez práva
 *                 k poptávkám
 *   dopravaNakup  ruční nákup dopravy v Kč bez DPH, null = stejně jako prodej
 *   platce        SEIL je plátce DPH (výchozí ano)
 *
 * Všechny částky ve výsledku jsou na haléře; počítá se nezaokrouhleně
 * a zaokrouhluje se až výsledek (marže zboží tak při samých snímcích sedí
 * s marzeObjednavek v Marketingu na haléř). Procenta na jedno desetinné
 * místo, null tam, kde není z čeho („–“).
 */
export function spoctiEkonomikuObjednavky({
  totalPrice, mena = MENA, polozky = [], cenyVo = [], rozpad = [], cenyKatalogu = null,
  nakupPrace = null, dopravaNakup = null, platce = true,
} = {}) {
  const jePlatce = platce !== false;
  if (String(mena || MENA).trim().toUpperCase() !== MENA) return nelze(TEXT_MENA, jePlatce);
  const radky = Array.isArray(polozky) ? polozky : [];
  if (!radky.length) return nelze(TEXT_BEZ_POLOZEK, jePlatce);
  const zbozi = radky.filter((p) => !jePseudoPolozka(p.sku));
  if (zbozi.some(bezProdejniCeny)) return nelze(TEXT_AIRTABLE, jePlatce);

  // Plátce: prodej ÷ 1,21, nákup s DPH ÷ 1,21. Neplátce: prodej celý, nákup bez DPH × 1,21.
  const delitel = jePlatce ? SAZBA : 1;
  const naZaklad = (cena, sDph) => (jePlatce ? (sDph ? cena / SAZBA : cena) : (sDph ? cena : cena * SAZBA));
  const upozorneni = [];

  // ── Zboží ──
  const vo = cenyZVo(cenyVo, rozpad, naZaklad);
  const hlaseneKody = new Set();
  let prodejZbozi = 0, prodejZnamych = 0, nakupZbozi = 0, marzeZbozi = 0, chybi = 0;
  const radkyZbozi = zbozi.map((p) => {
    const ks = cislo(p.quantity);
    const prodejKs = cislo(p.price) / delitel;
    const kod = klicPolozky(p);
    let nakupKs = null;
    let zdroj = { druh: null, popis: 'nákupní cena chybí', doklady: [] };

    const zVo = kod ? vo.get(kod) : undefined;
    if (zVo && !zVo.nejednoznacne) {
      nakupKs = zVo.nakupKs;
      zdroj = { druh: 'vo', popis: `nákup z ${vycet(zVo.doklady.map((d) => d.cislo))}`, doklady: zVo.doklady };
    } else {
      if (zVo?.nejednoznacne && !hlaseneKody.has(kod)) {
        hlaseneKody.add(kod);
        upozorneni.push(textNejednoznacne(zVo.doklady, kod));
      }
      const snimek = neboNull(p.cost_price);
      const katalog = snimek === null ? cenaZKatalogu(cenyKatalogu, p) : null;
      if (snimek !== null) {
        nakupKs = naZaklad(snimek, p.cost_price_vat_included === true);
        zdroj = { druh: 'objednavka', popis: 'nákup z objednávky', doklady: [] };
      } else if (katalog) {
        nakupKs = naZaklad(Number(katalog.cena), katalog.sDph === true);
        zdroj = { druh: 'katalog', popis: 'nákup z katalogu (dnešní cena)', doklady: [] };
      }
    }

    const znamy = nakupKs !== null;
    const prodej = prodejKs * ks;
    // Marže řádku jako marzeObjednavek: (prodej za kus − nákup za kus) × ks.
    const marze = znamy ? (prodejKs - nakupKs) * ks : null;
    prodejZbozi += prodej;
    if (znamy) {
      prodejZnamych += prodej;
      nakupZbozi += nakupKs * ks;
      marzeZbozi += marze;
    } else {
      chybi++;
    }
    return {
      id: p.id ?? null,
      nazev: String(p.name ?? '').trim() || 'bez názvu',
      sku: String(p.sku ?? '').trim(),
      kod,
      ks,
      prodejKs: r2(prodejKs),
      nakupKs: znamy ? r2(nakupKs) : null,
      prodej: r2(prodej),
      nakup: znamy ? r2(nakupKs * ks) : null,
      marze: znamy ? r2(marze) : null,
      marzePct: znamy ? procento(marze, prodej) : null,
      zdroj,
      balicek: !znamy && jeSestava(p),
    };
  });

  // ── Dopočtené řádky a dorovnání ──
  let soucetRadku = 0;
  let doprava = 0, dobirka = 0, slevaRadky = 0, praceRadky = 0;
  let radekPrace = false;
  for (const p of radky) {
    const castka = cislo(p.price) * cislo(p.quantity);
    soucetRadku += castka;
    if (!jePseudoPolozka(p.sku)) continue;
    const druh = String(p.sku ?? '').trim().toUpperCase();
    if (druh === 'DOPRAVA') doprava += castka;
    else if (druh === 'DOBIRKA') dobirka += castka;
    else if (druh === 'SLEVA-REG') slevaRadky += castka;
    else if (druh === 'PRACE') { praceRadky += castka; radekPrace = true; }
  }
  let zbytek = cislo(totalPrice) - soucetRadku;
  if (Math.abs(zbytek) < 0.01) zbytek = 0;
  const dorovnani = Math.max(zbytek, 0);

  const sleva = (slevaRadky + Math.min(zbytek, 0)) / delitel;

  // ── Práce pletařky ──
  const skryto = nakupPrace === 'skryto';
  const nakupPraceKc = skryto ? null : neboNull(nakupPrace);
  const praceProdej = praceRadky / delitel;
  const praceZnama = nakupPraceKc !== null;
  const prace = {
    ma: radekPrace || skryto || praceZnama,
    prodej: r2(praceProdej),
    nakup: praceZnama ? r2(nakupPraceKc) : null,
    skryto,
    znamy: praceZnama,
    zisk: praceZnama ? r2(praceProdej - nakupPraceKc) : null,
  };

  // ── Doprava ──
  const prodejDopravy = (doprava + dobirka + dorovnani) / delitel;
  const rucne = neboNull(dopravaNakup);
  const nakupDopravy = rucne !== null ? (jePlatce ? rucne : rucne * SAZBA) : prodejDopravy;
  const rozpis = [];
  if (doprava !== 0 || radky.some((p) => String(p.sku ?? '').trim().toUpperCase() === 'DOPRAVA')) {
    rozpis.push({ druh: 'doprava', popis: doprava === 0 ? 'doprava zdarma' : 'doprava', castka: r2(doprava / delitel) });
  }
  if (dobirka !== 0) rozpis.push({ druh: 'dobirka', popis: 'dobírka', castka: r2(dobirka / delitel) });
  if (dorovnani > 0) rozpis.push({ druh: 'dorovnani', popis: 'dorovnání celkové ceny', castka: r2(dorovnani / delitel) });
  // Zákazník za samotnou dopravu nic neplatil (Dílna od 3 000 Kč posílá DOPRAVA 0 Kč):
  // nákup „stejně jako prodej“ by byl 0 Kč a zisk o cenu dopravy vyšší, než je.
  const zdarma = doprava <= 0 && dorovnani === 0;
  let upozorneniDopravy = '';
  if (zdarma && rucne === null) {
    upozorneniDopravy = dobirka > 0
      ? `Doprava byla pro zákazníka zdarma, nákup dopravy je proto jen dobírka ${kc(dobirka / delitel)}. Skutečnou cenu zadejte ručně.`
      : 'Doprava byla pro zákazníka zdarma, nákup dopravy je proto 0 Kč. Skutečnou cenu zadejte ručně.';
  }

  // ── Výsledek ──
  const trzby = cislo(totalPrice) / delitel;
  const zisk = marzeZbozi + sleva + (praceZnama ? praceProdej - nakupPraceKc : 0) + (prodejDopravy - nakupDopravy);
  const naklady = nakupZbozi + (praceZnama ? nakupPraceKc : 0) + nakupDopravy;
  // Procento ze známých tržeb: bez prodeje zboží bez nákupu a práce bez nákupu.
  const zakladZisku = trzby - (prodejZbozi - prodejZnamych) - (praceZnama ? 0 : praceProdej);
  const neuplne = [];
  if (chybi) neuplne.push(`chybí nákupní cena u ${chybi} ${chybi === 1 ? 'položky' : 'položek'}`);
  if (prace.ma && !praceZnama) neuplne.push(skryto ? 'cena práce pletařky je skrytá' : 'chybí cena práce pletařky');

  return {
    lzeSpocitat: true,
    duvod: '',
    platce: jePlatce,
    zbozi: {
      radky: radkyZbozi,
      prodej: r2(prodejZbozi),
      nakup: r2(nakupZbozi),
      marze: r2(marzeZbozi),
      marzePct: procento(marzeZbozi, prodejZnamych),
      chybi,
      hlaska: !chybi ? ''
        : chybi === 1
          ? 'U 1 položky chybí nákupní cena. Do nákupu, marže ani čistého zisku se nepočítá.'
          : `U ${chybi} položek chybí nákupní cena. Do nákupu, marže ani čistého zisku se nepočítají.`,
    },
    sleva: r2(sleva),
    prace,
    doprava: {
      prodej: r2(prodejDopravy),
      // Pole se zadává vždy bez DPH (i u neplátce), placeholder proto bez DPH.
      prodejBezDph: r2((doprava + dobirka + dorovnani) / SAZBA),
      rozpis,
      nakup: r2(nakupDopravy),
      rucne: rucne !== null,
      zadano: rucne,
      zdarma,
      zisk: r2(prodejDopravy - nakupDopravy),
      upozorneni: upozorneniDopravy,
    },
    vysledek: {
      trzby: r2(trzby),
      naklady: r2(naklady),
      zisk: r2(zisk),
      ziskPct: procento(zisk, zakladZisku),
      uplny: !neuplne.length,
      neuplne,
      text: neuplne.length ? `Výsledek je neúplný: ${neuplne.join('; ')}.` : '',
    },
    upozorneni,
  };
}

// ── Načtení dat ────────────────────────────────────────────────

/**
 * Kolik stojí práce na zakázce: odměny, které k poptávce jsou (i pletařky, kterou
 * nahradila jiná), a u vybrané, která odměnu ještě nemá, cena ze závazného
 * potvrzení nebo z pozdější dohody, bez nich z její nabídky. Bez DPH, stejně jako
 * odměny. `p` je řádek dotazu níž. Null = na zakázce nikdo není, nebo cena
 * vybrané chybí: součet bez ní by vypadal jako celý náklad.
 */
function nakladPrace(p) {
  const cena = p.vybrana ? platnaDohoda(p).cena : 0;
  return cena == null ? null : (Math.round(Number(p.odmeny) * 100) + Math.round(Number(cena) * 100)) / 100;
}

/**
 * Data pro výpočet a výsledek s údaji o ruční úpravě. Dotazy běží jen tady,
 * routa detailu loader volá jen na záložce Ekonomika.
 *
 *   order, items  řádek shop_orders a jeho shop_order_items (SELECT *)
 *   shop          e-shop objednávky (katalog Dílny podle shop.id)
 *   user          (smí být v objektu) kdo se dívá; modul práva nezná, vyhodnotí
 *                 je routa a předá ve volbách smiPrace a cestaVo
 *   cenyZKatalogu funkce z src/objednat-u-dodavatele.js (podstrčí routa, čistý
 *                 modul ji importovat nesmí)
 *   smiPrace      vidí cenu práce pletařek: true/false, nebo funkce
 *                 (poptavkaId) → boolean | Promise<boolean>, která dostane
 *                 poptávku zakázky. Routa dává funkci: cenu vidí jen ten, kdo
 *                 vidí poptávku (právo Přijaté poptávky a rozsahPoptavek,
 *                 rozhodnutí majitele 5. 12. 2026), jinak „skryto“
 *   cestaVo       cesta detailu VO (DRUHY_NAKUPU.vydana_objednavka.cesta) pro
 *                 odkaz u zdroje ceny; bez ní jen číslo
 *
 * Vrací výsledek spoctiEkonomikuObjednavky a `uprava` = { upravil, upravenoAt,
 * upravenoDne } posledního ručního zápisu, nebo null.
 */
export async function nactiEkonomikuObjednavky(sql, { order, items, shop = null } = {}, { cenyZKatalogu = null, smiPrace = false, cestaVo = null } = {}) {
  const polozky = Array.isArray(items) ? items : [];
  const mena = String(order?.currency || MENA).trim().toUpperCase();
  if (mena !== MENA) return { ...spoctiEkonomikuObjednavky({ totalPrice: order?.total_price, mena, polozky }), uprava: null };

  const [radkyVo, rozpad, [prace], [rucne], [nastaveni]] = await Promise.all([
    sql`
      SELECT d.id AS doklad_id, d.cislo, d.ceny_s_dph, d.mena, p.kod, p.jednotka, p.cena_za_jednotku::float8 AS cena
        FROM nakupni_doklady_objednavky v
        JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka' AND d.stav <> 'zrusena'
        JOIN nakupni_doklady_polozky p ON p.doklad_id = d.id
       WHERE v.order_id = ${order.id} AND p.cena_za_jednotku > 0 AND btrim(p.kod) <> ''
       ORDER BY d.created_at, d.id, p.poradi, p.id`,
    sql`
      SELECT doklad_id, kod, SUM(pocet)::int AS kusu
        FROM nakupni_doklady_rozpad
       WHERE order_id = ${order.id}
       GROUP BY doklad_id, kod`,
    // Poptávka je ze schválené nabídky, ne přes vybranou pletařku: ta už na zakázce být nemusí, její odměna ano.
    sql`
      SELECT n.poptavka_id, odm.odmen, odm.odmeny, pp.id IS NOT NULL AS vybrana,
             pp.cena_prace, pp.termin, pp.potvrzeni, pp.zmeny, pp.prize_prijata_dne
        FROM nabidky n
        CROSS JOIN LATERAL (
          SELECT COUNT(*)::int AS odmen, COALESCE(SUM(castka), 0) AS odmeny
            FROM pletarky_odmeny WHERE poptavka_id = n.poptavka_id AND stav <> 'storno') odm
        LEFT JOIN poptavky_pletarky pp ON pp.poptavka_id = n.poptavka_id AND pp.stav = 'vybrana'
          AND NOT EXISTS (SELECT 1 FROM pletarky_odmeny x WHERE x.osloveni_id = pp.id AND x.stav <> 'storno')
       WHERE n.shop_order_id = ${order.id} AND n.stav = 'schvalena'
       LIMIT 1`,
    sql`
      SELECT e.doprava_nakup, e.upraveno_at,
             to_char(e.upraveno_at AT TIME ZONE 'Europe/Prague', 'FMDD. FMMM. YYYY') AS upraveno_dne,
             COALESCE(NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email) AS upravil
        FROM ekonomika_objednavek e
        LEFT JOIN users u ON u.id = e.upravil
       WHERE e.order_id = ${order.id}`,
    sql`SELECT vat_payer FROM company_settings LIMIT 1`,
  ]);

  // Katalog jen pro zboží bez snímku ceny; e-shop bez tabulky varianty vrátí prázdno.
  const bezSnimku = polozky.filter((p) => !jePseudoPolozka(p.sku) && neboNull(p.cost_price) === null);
  const cenyKatalogu = typeof cenyZKatalogu === 'function' && shop?.id && bezSnimku.length
    ? await cenyZKatalogu(sql, shop.id, bezSnimku.flatMap((p) => [p.sku, p.supplier_code]))
    : new Map();
  // Cena pletařky je údaj poptávky: kdo poptávku nevidí, dostane jen „skryto“.
  const maPraci = Boolean(prace && (prace.vybrana || prace.odmen));
  const vidiPraci = maPraci
    ? Boolean(typeof smiPrace === 'function' ? await smiPrace(prace.poptavka_id) : smiPrace)
    : false;

  const vysledek = spoctiEkonomikuObjednavky({
    totalPrice: order.total_price,
    mena,
    polozky,
    cenyVo: radkyVo.map((r) => ({
      dokladId: r.doklad_id, cislo: r.cislo, url: cestaVo ? `${cestaVo}/${encodeURIComponent(r.doklad_id)}` : null,
      kod: r.kod, jednotka: r.jednotka, cena: r.cena, sDph: r.ceny_s_dph, mena: r.mena,
    })),
    rozpad: rozpad.map((r) => ({ dokladId: r.doklad_id, kod: r.kod, kusu: r.kusu })),
    cenyKatalogu,
    nakupPrace: maPraci ? (vidiPraci ? nakladPrace(prace) : 'skryto') : null,
    dopravaNakup: rucne ? rucne.doprava_nakup : null,
    platce: nastaveni ? nastaveni.vat_payer !== false : true,
  });
  return {
    ...vysledek,
    uprava: rucne ? { upravil: rucne.upravil || '', upravenoAt: rucne.upraveno_at, upravenoDne: rucne.upraveno_dne || '' } : null,
  };
}
