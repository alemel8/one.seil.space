/**
 * Návrh denních rozpočtů kampaní podle cílového PNO (etapa C plánu
 * „feedy, produkty, rozpočet“, 10. 12. 2026). Jen radí: do reklamních
 * účtů nic nezapisuje, rozpočet mění člověk v platformě.
 *
 * ## Vstupy (posledních 28 dní do včerejška)
 *
 * - Stav kampaní z `marketing_kampane` (migrace 077): stav, denní rozpočet,
 *   sdílený rozpočet, ztráta rozpočtem. Plní ho synchronizace (sync.js,
 *   `obnovKampane`) z Google Ads, Skliku (i kampaní Zboží) a Mety.
 * - Statistiky kampaní z `marketing_daily_stats` (`segment_kind =
 *   'campaign'`, segment = název kampaně): náklady, kliky, konverze
 *   a hodnota konverzí podle platformy, dny s útratou, útrata za
 *   posledních 7 dní.
 * - Objednávky One SEIL po kanálech posledního dotyku (kpi.js). Kanál
 *   odpovídá platformě 1:1 (prehled.js, PLATFORMA_KANAL).
 *
 * Stav a statistiky se párují podle platformy a názvu kampaně (statistiky
 * jiné ID nemají). Dvě kampaně stejného jména na jedné platformě se rozlišit
 * nedají – návrh je u nich vynechán.
 *
 * ## PNO kampaně
 *
 * Objednávka kampaň nezná (auto-tagging posílá jen gclid), jen kanál. Tržby
 * kanálu se proto rozdělí na kampaně podle hodnoty konverzí, kterou hlásí
 * platforma. Když platforma žádnou hodnotu nehlásí, dostane všechno jediná
 * kampaň s útratou; při víc kampaních se použije PNO celé platformy
 * (`pnoZdroj = 'platforma'`). PNO = náklady / tržby bez DPH × 100.
 *
 * ## Pravidla (v tomto pořadí)
 *
 * 1. Bez stavu, víc kampaní stejného jména, neaktivní, bez denního
 *    rozpočtu, sdílený rozpočet → bez návrhu (s důvodem).
 * 2. Náklady ≥ práh a žádná objednávka ani konverze → zvážit pozastavení.
 *    Práh = 2 průměrné objednávky × cílové PNO, nejméně 300 Kč; bez
 *    objednávek v e-shopu 500 Kč.
 * 3. Méně než 30 kliků nebo méně než 7 dní s útratou → málo dat, neměnit.
 * 4. Platforma hlásí konverze, One SEIL ke kanálu nic nepřiřadil → bez
 *    návrhu (objednávky bez click-id, typicky bez souhlasu s cookies).
 * 5. PNO nad cílem o víc než 10 % cíle → snížit o 20 %.
 * 6. PNO pod cílem o víc než 10 % cíle a rozpočet omezuje → zvýšit o 20 %.
 *    Omezuje = platforma hlásí ztrátu kvůli rozpočtu (Google ≥ 10 %
 *    zobrazení, Sklik ≥ 25 % dní s vyčerpaným rozpočtem), nebo útrata za
 *    posledních 7 dní je ≥ 90 % rozpočtu.
 * 7. Jinak ponechat.
 *
 * ## Měsíční strop
 *
 * Součet denních rozpočtů aktivních kampaní × 30,4 nesmí přes strop
 * e-shopu. Nejdřív se poměrně krátí navýšení, když nestačí, zruší se; pak
 * se krátí kampaně s PNO v cíli, nad ním nebo neznámým (nejvýš na
 * polovinu) a teprve potom všechny poměrně, ať kampaň s PNO pod cílem
 * přijde o peníze poslední. Kampaně bez návrhu (sdílený rozpočet,
 * nesoulad…) se počítají, jak jsou. Sdílený rozpočet se nesčítá, mohl by
 * se započítat víckrát.
 */

import { pridejDny } from '../prazsky-cas.js';
import { bezDph, objednavkyZaObdobi, rozdelPodleKanalu } from './kpi.js';
import { PLATFORMA_KANAL } from './prehled.js';
import { zaokrouhli2 } from './normalizace.js';

/** Platformy s denním rozpočtem kampaní (Heureka rozpočet kampaní nemá, jen nabídky CPC). */
export const PLATFORMY_ROZPOCTU = ['google_ads', 'sklik', 'zbozi', 'meta'];

export const PRAVIDLA = Object.freeze({
  oknoDni: 28,
  krok: 0.2,
  tolerance: 0.1,
  minKliku: 30,
  minDni: 7,
  posledniDni: 7,
  vyuzitiOmezeno: 0.9,
  ztrataOmezeno: { google_ads: 0.1, sklik: 0.25, zbozi: 0.25 },
  prahNasobekObjednavky: 2,
  prahMin: 300,
  prahBezObjednavek: 500,
  dniVMesici: 30.4,
});

/** Akce návrhu: popis pro štítek a tón (badge-*). Map, ne objekt: klíč z adresy nesmí najít nic z prototypu. */
export const AKCE = new Map([
  ['zvysit', { popis: 'Zvýšit', ton: 'ok' }],
  ['snizit', { popis: 'Snížit', ton: 'varovani' }],
  ['pozastavit', { popis: 'Zvážit pozastavení', ton: 'chyba' }],
  ['ponechat', { popis: 'Ponechat', ton: 'neutral' }],
  ['malo-dat', { popis: 'Málo dat', ton: 'info' }],
  ['bez-navrhu', { popis: 'Bez návrhu', ton: 'neutral' }],
]);

const kc = (n) => `${Math.round(Number(n) || 0).toLocaleString('cs-CZ')} Kč`;
const pctBez = (n) => (Math.round((Number(n) || 0) * 10) / 10).toLocaleString('cs-CZ');
const pct = (n) => `${pctBez(n)} %`;
const klic = (platform, nazev) => `${platform}\u0000${nazev}`;

/** Práh nákladů bez objednávky pro „zvážit pozastavení“ (hlavička, pravidlo 2). */
export function prahBezObjednavky({ prumernaObjednavka, cilPno }) {
  const p = Number(prumernaObjednavka);
  const c = Number(cilPno);
  if (!(p > 0) || !(c > 0)) return PRAVIDLA.prahBezObjednavek;
  return Math.max(PRAVIDLA.prahMin, Math.round(PRAVIDLA.prahNasobekObjednavky * p * c / 100));
}

/** Omezuje kampaň rozpočet? `{ omezeno, proc }` – proč, pro důvod návrhu. */
export function omezeniRozpoctem(r) {
  const prah = PRAVIDLA.ztrataOmezeno[r.platform];
  if (prah != null && r.ztrata != null && r.ztrata >= prah) {
    return {
      omezeno: true,
      proc: r.platform === 'google_ads'
        ? `kvůli rozpočtu ztrácí ${pct(r.ztrata * 100)} zobrazení`
        : `rozpočet se vyčerpal v ${pct(r.ztrata * 100)} dní`,
    };
  }
  if (r.vyuziti != null && r.vyuziti >= PRAVIDLA.vyuzitiOmezeno) {
    return { omezeno: true, proc: `za posledních ${PRAVIDLA.posledniDni} dní utratila ${pct(r.vyuziti * 100)} rozpočtu` };
  }
  return { omezeno: false, proc: '' };
}

/**
 * Řádky tabulky: každá kampaň se stavem nebo s útratou za okno. Pozastavené
 * kampaně bez útraty se jen spočítají (`skryto`); kampaň v jiném stavu
 * (s problémem, v kontrole) zůstane vidět – proto možná neutrácí.
 */
function sestavRadky({ kampane, statistiky }) {
  const stat = new Map();
  for (const s of statistiky ?? []) stat.set(klic(s.platform, s.nazev), s);
  const pocetJmen = new Map();
  for (const k of kampane ?? []) pocetJmen.set(klic(k.platform, k.nazev), (pocetJmen.get(klic(k.platform, k.nazev)) ?? 0) + 1);

  const radky = [];
  let skryto = 0;
  const pouzite = new Set();
  const radek = (k, s) => {
    const rozpocet = k?.denni_rozpocet == null ? null : Number(k.denni_rozpocet);
    const naklady7 = Number(s?.naklady7) || 0;
    return {
      platform: k?.platform ?? s.platform,
      kampanId: k?.kampan_id ?? null,
      nazev: k?.nazev ?? s.nazev,
      typ: k?.typ ?? '',
      stav: k?.stav ?? null,
      stavPlatformy: k?.stav_platformy ?? '',
      rozpocet,
      sdileny: Boolean(k?.sdileny_rozpocet),
      ztrata: k?.ztrata_rozpoctem == null ? null : Number(k.ztrata_rozpoctem),
      duplicitni: k ? (pocetJmen.get(klic(k.platform, k.nazev)) ?? 0) > 1 : false,
      naklady: Number(s?.naklady) || 0,
      kliky: Number(s?.kliky) || 0,
      konverze: Number(s?.konverze) || 0,
      hodnotaKonverzi: Number(s?.hodnota) || 0,
      dniSNaklady: Number(s?.dni) || 0,
      naklady7,
      vyuziti: rozpocet > 0 ? naklady7 / PRAVIDLA.posledniDni / rozpocet : null,
    };
  };
  for (const k of kampane ?? []) {
    // Statistiky jména jen k první kampani, ať se u dvou stejně pojmenovaných nesečtou dvakrát.
    const s = pouzite.has(klic(k.platform, k.nazev)) ? undefined : stat.get(klic(k.platform, k.nazev));
    if (s) pouzite.add(klic(k.platform, k.nazev));
    if (k.stav === 'pozastavena' && !(Number(s?.naklady) > 0)) { skryto += 1; continue; }
    radky.push(radek(k, s));
  }
  for (const s of statistiky ?? []) {
    if (pouzite.has(klic(s.platform, s.nazev)) || !(Number(s.naklady) > 0)) continue;
    radky.push(radek(null, s));
  }
  return { radky, skryto };
}

/** Tržby a objednávky kanálu na kampaně platformy (hlavička, „PNO kampaně“). Mění řádky. */
function rozdelTrzby(radky, kanaly) {
  const platformy = {};
  for (const p of PLATFORMY_ROZPOCTU) {
    const vlastni = radky.filter(r => r.platform === p);
    const kanal = kanaly?.[PLATFORMA_KANAL[p]] ?? { pocet: 0, trzbyBezDph: 0 };
    const trzby = Number(kanal.trzbyBezDph) || 0;
    const naklady = vlastni.reduce((s, r) => s + r.naklady, 0);
    const pnoPlatformy = trzby > 0 ? zaokrouhli2(naklady / trzby * 100) : null;
    platformy[p] = { naklady: zaokrouhli2(naklady), trzby, objednavky: kanal.pocet, pno: pnoPlatformy, kampani: vlastni.length };
    const sumaHodnot = vlastni.reduce((s, r) => s + r.hodnotaKonverzi, 0);
    const sNaklady = vlastni.filter(r => r.naklady > 0);
    for (const r of vlastni) {
      let podil = null;
      if (sumaHodnot > 0) podil = r.hodnotaKonverzi / sumaHodnot;
      else if (sNaklady.length === 1) podil = r.naklady > 0 ? 1 : 0;
      r.trzbyKanalu = trzby;
      r.podil = podil;
      r.trzby = podil == null ? null : zaokrouhli2(trzby * podil);
      r.objednavky = podil == null ? null : Math.round(kanal.pocet * podil * 10) / 10;
      if (r.trzby > 0) { r.pno = zaokrouhli2(r.naklady / r.trzby * 100); r.pnoZdroj = 'kampan'; }
      else if (podil == null && pnoPlatformy != null && r.naklady > 0) { r.pno = pnoPlatformy; r.pnoZdroj = 'platforma'; }
      else { r.pno = null; r.pnoZdroj = null; }
      r.pnoPlatformy = r.hodnotaKonverzi > 0 ? zaokrouhli2(r.naklady / r.hodnotaKonverzi * 100) : null;
    }
  }
  return platformy;
}

/** Akce, návrh a důvod jedné kampaně (hlavička, „Pravidla“). Mění řádek. */
function rozhodni(r, { cilPno, prah }) {
  const nastav = (akce, navrh, duvod) => Object.assign(r, { akce, navrh, duvod });
  if (!r.stav) return nastav('bez-navrhu', null, 'Stav kampaně se ještě nestáhl – načte ho noční synchronizace platformy.');
  if (r.duplicitni) return nastav('bez-navrhu', null, 'Na platformě je víc kampaní stejného názvu, statistiky je nerozliší.');
  if (r.stav === 'pozastavena') return nastav('bez-navrhu', null, 'Kampaň je pozastavená.');
  if (r.stav !== 'aktivni') return nastav('bez-navrhu', null, `Stav v platformě: ${r.stavPlatformy || 'neznámý'}.`);
  if (r.rozpocet == null) return nastav('bez-navrhu', null, 'Kampaň nemá denní rozpočet (rozpočet na celé období, nebo jen na sestavách bez denního limitu).');
  if (r.sdileny) return nastav('bez-navrhu', null, 'Sdílený rozpočet víc kampaní – mění se v platformě pro všechny najednou.');
  if (!(cilPno > 0)) return nastav('bez-navrhu', null, 'E-shop nemá nastavené cílové PNO.');

  const bezProdeje = r.konverze <= 0 && (r.trzby === 0 || (r.trzby == null && !(r.trzbyKanalu > 0)));
  if (bezProdeje && r.naklady >= prah) {
    return nastav('pozastavit', 0, `Za ${PRAVIDLA.oknoDni} dní utratila ${kc(r.naklady)} bez objednávky i konverze (práh ${kc(prah)}).`);
  }
  if (r.kliky < PRAVIDLA.minKliku || r.dniSNaklady < PRAVIDLA.minDni) {
    return nastav('malo-dat', r.rozpocet, `Jen ${r.kliky.toLocaleString('cs-CZ')} kliků za ${r.dniSNaklady} dní s útratou – na rozhodnutí je potřeba aspoň ${PRAVIDLA.minKliku} kliků a ${PRAVIDLA.minDni} dní.`);
  }
  if (r.pno == null) {
    if (r.konverze > 0) {
      return nastav('bez-navrhu', null, `Platforma hlásí ${r.konverze.toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} konverzí${r.pnoPlatformy != null ? ` (PNO podle ní ${pct(r.pnoPlatformy)})` : ''}, One SEIL kanálu žádnou objednávku nepřiřadil – objednávky bez click-id (bez souhlasu s cookies).`);
    }
    return nastav('ponechat', r.rozpocet, `Zatím bez objednávky, útrata ${kc(r.naklady)} je pod prahem ${kc(prah)}.`);
  }
  const zdroj = r.pnoZdroj === 'platforma' ? ' (PNO celé platformy, kampaně nejdou rozlišit)' : '';
  if (r.pno > cilPno * (1 + PRAVIDLA.tolerance)) {
    return nastav('snizit', Math.round(r.rozpocet * (1 - PRAVIDLA.krok)), `PNO ${pct(r.pno)} je nad cílem ${pct(cilPno)}${zdroj}.`);
  }
  if (r.pno < cilPno * (1 - PRAVIDLA.tolerance)) {
    const { omezeno, proc } = omezeniRozpoctem(r);
    if (omezeno) return nastav('zvysit', Math.round(r.rozpocet * (1 + PRAVIDLA.krok)), `PNO ${pct(r.pno)} je pod cílem ${pct(cilPno)}${zdroj} a ${proc}.`);
    return nastav('ponechat', r.rozpocet, `PNO ${pct(r.pno)} je pod cílem${zdroj}, ale rozpočet kampaň neomezuje – víc peněz by víc objednávek nepřineslo.`);
  }
  return nastav('ponechat', r.rozpocet, `PNO ${pct(r.pno)} je v pásmu cíle ${pct(cilPno)} (${pctBez(cilPno * (1 - PRAVIDLA.tolerance))}–${pct(cilPno * (1 + PRAVIDLA.tolerance))})${zdroj}.`);
}

/** Do součtu a stropu jdou aktivní kampaně s vlastním denním rozpočtem. */
const vSouctu = (r) => r.stav === 'aktivni' && r.rozpocet != null && !r.sdileny;
const denne = (r) => (r.navrh ?? r.rozpocet);

/**
 * Sníží návrhy skupiny poměrně o `castka` Kč denně, nejvýš o `maxPodil`
 * jejich součtu. Vrací, kolik ještě zbývá ubrat. Mění řádky.
 */
function snizSkupinu(skupina, castka, maxPodil) {
  const suma = skupina.reduce((s, r) => s + r.navrh, 0);
  if (!(suma > 0) || !(castka > 0)) return castka;
  const ubrat = Math.min(castka, suma * maxPodil);
  const f = ubrat / suma;
  for (const r of skupina) {
    const novy = Math.floor(r.navrh * (1 - f));
    if (novy === r.navrh) continue;
    r.navrh = novy;
    r.krateno = true;
    if (novy < r.rozpocet) r.akce = 'snizit';
    if (!r.duvod.includes('Kráceno na měsíční strop')) r.duvod += ' Kráceno na měsíční strop.';
  }
  return castka - ubrat;
}

/**
 * Měsíční strop (hlavička). Pořadí: navýšení se poměrně zkrátí, a když to
 * nestačí, zruší; pak se krátí kampaně s PNO v cíli, nad ním nebo
 * neznámým (nejvýš na polovinu); teprve potom všechny poměrně – kampaň
 * s PNO pod cílem přijde o peníze až jako poslední. Mění řádky, vrací,
 * jestli se krátilo.
 */
function uplatniStrop(radky, { strop, cilPno }) {
  if (!(strop > 0)) return false;
  const soucet = radky.filter(vSouctu);
  const stropDenne = strop / PRAVIDLA.dniVMesici;
  const prebytek = () => soucet.reduce((s, r) => s + denne(r), 0) - stropDenne;
  if (prebytek() <= 0.005) return false;

  const zvysene = soucet.filter(r => r.akce === 'zvysit');
  const navyseni = zvysene.reduce((s, r) => s + (r.navrh - r.rozpocet), 0);
  if (navyseni > 0) {
    const f = Math.min(1, prebytek() / navyseni);
    for (const r of zvysene) {
      r.navrh = Math.floor(r.rozpocet + (r.navrh - r.rozpocet) * (1 - f));
      r.krateno = true;
      if (r.navrh <= r.rozpocet) {
        r.navrh = r.rozpocet;
        r.akce = 'ponechat';
        r.duvod += ' Navýšení se nevejde do měsíčního stropu.';
      } else {
        r.duvod += ' Navýšení kráceno na měsíční strop.';
      }
    }
    if (prebytek() <= 0.005) return true;
  }

  const mennitelne = soucet.filter(r => r.navrh != null && r.navrh > 0);
  const vCiliNeboHur = mennitelne.filter(r => r.pno == null || r.pno >= cilPno * (1 - PRAVIDLA.tolerance));
  const zbyva = snizSkupinu(vCiliNeboHur, prebytek(), 0.5);
  if (zbyva > 0.005) snizSkupinu(mennitelne, prebytek(), 1);
  return true;
}

/** Pořadí řádků: nejdřív to, co chce zásah, pak podle útraty. */
const PORADI_AKCI = ['pozastavit', 'snizit', 'zvysit', 'ponechat', 'malo-dat', 'bez-navrhu'];

/**
 * Návrh pro e-shop. Čistá funkce: `kampane` z marketing_kampane,
 * `statistiky` po kampaních za okno, `kanaly` z rozdelPodleKanalu(),
 * `cilPno` a `strop` z nastavení (0 = nenastaveno), průměrná objednávka bez
 * DPH. Vrací `{ radky, platformy, souhrn }`.
 */
export function navrhniRozpocet({ kampane = [], statistiky = [], kanaly = {}, cilPno = 0, strop = 0, prumernaObjednavka = null } = {}) {
  const cil = Number(cilPno) > 0 ? Number(cilPno) : null;
  const { radky, skryto } = sestavRadky({ kampane, statistiky });
  const platformy = rozdelTrzby(radky, kanaly);
  const prah = prahBezObjednavky({ prumernaObjednavka, cilPno: cil });
  for (const r of radky) { r.krateno = false; rozhodni(r, { cilPno: cil, prah }); }
  const krateno = cil ? uplatniStrop(radky, { strop: Number(strop) || 0, cilPno: cil }) : false;
  for (const r of radky) r.zmena = r.navrh == null || r.rozpocet == null ? null : zaokrouhli2(r.navrh - r.rozpocet);

  radky.sort((a, b) => PORADI_AKCI.indexOf(a.akce) - PORADI_AKCI.indexOf(b.akce) || b.naklady - a.naklady || a.nazev.localeCompare(b.nazev, 'cs'));

  const vSoucet = radky.filter(vSouctu);
  const rozpocetDnes = zaokrouhli2(vSoucet.reduce((s, r) => s + r.rozpocet, 0));
  const rozpocetNavrh = zaokrouhli2(vSoucet.reduce((s, r) => s + denne(r), 0));
  const naklady = zaokrouhli2(radky.reduce((s, r) => s + r.naklady, 0));
  const trzby = zaokrouhli2(Object.entries(platformy).filter(([, p]) => p.kampani > 0).reduce((s, [, p]) => s + p.trzby, 0));
  const pocty = Object.fromEntries([...AKCE.keys()].map(k => [k, radky.filter(r => r.akce === k).length]));
  return {
    radky,
    platformy,
    souhrn: {
      cilPno: cil,
      strop: Number(strop) > 0 ? Number(strop) : null,
      prah,
      rozpocetDnes,
      rozpocetNavrh,
      mesicneDnes: Math.round(rozpocetDnes * PRAVIDLA.dniVMesici),
      mesicneNavrh: Math.round(rozpocetNavrh * PRAVIDLA.dniVMesici),
      naklady,
      trzby,
      pno: trzby > 0 ? zaokrouhli2(naklady / trzby * 100) : null,
      pocty,
      kZasahu: pocty.zvysit + pocty.snizit + pocty.pozastavit,
      skryto,
      krateno,
      sdilenych: radky.filter(r => r.stav === 'aktivni' && r.sdileny).length,
    },
  };
}

// ── Data z databáze ────────────────────────────────────────────

/** Statistiky kampaní platforem s rozpočtem za [od, do]: součty, dny s útratou a útrata za posledních 7 dní. */
export async function statistikyKampani(sql, { shopId, od, do: do_ }) {
  const posledni = pridejDny(do_, -(PRAVIDLA.posledniDni - 1));
  return sql`
    SELECT platform, segment AS nazev,
           COALESCE(SUM(cost), 0)::float8 AS naklady,
           COALESCE(SUM(clicks), 0)::int AS kliky,
           COALESCE(SUM(conversions), 0)::float8 AS konverze,
           COALESCE(SUM(conversion_value), 0)::float8 AS hodnota,
           COUNT(*) FILTER (WHERE cost > 0)::int AS dni,
           COALESCE(SUM(cost) FILTER (WHERE date >= ${posledni}), 0)::float8 AS naklady7
    FROM marketing_daily_stats
    WHERE shop_id = ${shopId} AND segment_kind = 'campaign'
      AND platform = ANY(${PLATFORMY_ROZPOCTU}) AND date BETWEEN ${od} AND ${do_}
    GROUP BY platform, segment`;
}

/** Poslední stav kampaní e-shopu. */
export async function stavKampani(sql, shopId) {
  return sql`
    SELECT platform, kampan_id, nazev, typ, stav, stav_platformy,
           denni_rozpocet::float8 AS denni_rozpocet, sdileny_rozpocet,
           ztrata_rozpoctem::float8 AS ztrata_rozpoctem, aktualizovano
    FROM marketing_kampane
    WHERE shop_id = ${shopId}
    ORDER BY platform, nazev, kampan_id`;
}

/**
 * Všechno pro stránku Marketing → Návrh rozpočtu: okno 28 dní do včerejška
 * (`dnes` je pražské datum), návrh a stav napojení platforem.
 */
export async function dataRozpoctu(sql, { shop, dnes }) {
  const od = pridejDny(dnes, -PRAVIDLA.oknoDni);
  const do_ = pridejDny(dnes, -1);
  const [kampane, statistiky, objednavky, zdroje] = await Promise.all([
    stavKampani(sql, shop.id),
    statistikyKampani(sql, { shopId: shop.id, od, do: do_ }),
    objednavkyZaObdobi(sql, { shopId: shop.id, od, do: do_ }),
    sql`
      SELECT platform FROM marketing_sources
      WHERE shop_id = ${shop.id} AND active = TRUE AND platform IN ('google_ads', 'sklik', 'meta')
      ORDER BY platform`,
  ]);
  const { kanaly } = rozdelPodleKanalu(objednavky);
  const trzbyVse = bezDph(objednavky.reduce((s, o) => s + (Number(o.total_price) || 0), 0));
  const prumernaObjednavka = objednavky.length ? trzbyVse / objednavky.length : null;
  const navrh = navrhniRozpocet({
    kampane, statistiky, kanaly, prumernaObjednavka,
    cilPno: shop.marketing_target_pno_pct, strop: shop.marketing_monthly_budget,
  });
  const aktualizovano = kampane.reduce((max, k) => (!max || k.aktualizovano > max ? k.aktualizovano : max), null);
  return {
    od, do: do_, ...navrh,
    napojene: zdroje.map(z => z.platform),
    maStav: kampane.length > 0,
    aktualizovano,
    prumernaObjednavka: prumernaObjednavka == null ? null : zaokrouhli2(prumernaObjednavka),
  };
}
