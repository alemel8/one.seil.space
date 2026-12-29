// Karta Pletařky na detailu poptávky: co obsluha u které pletařky uvidí a co smí
// udělat. K tomu značky do seznamu poptávek, kde je na tahu, a karta Podmínky
// spolupráce na detailu pletařky v CRM. Jen čte.
//
// Pravidla jsou jinde a řídí se jimi i zápisy: co teď, pruh kroků a ruční
// potvrzení v src/pletarky-postup.js, vrácení, výměna a návrat
// v src/pletarky-vraceni.js, souhlas, platnost a dohoda v src/pletarky-dohoda.js.
// Tady se spočítají pro jednu poptávku, ať karta nenabídne nic, co by zápis
// odmítl, a předem řekne, co se po klepnutí stane. Živnost podle ARES se tu
// nečeká, doplní ji až skript (public/js/zivnost.js).

import { ceskeDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { maPletarky } from './pletarky.js';
import { PLATNOST_NABIDKY_DNU, kc, maSouhlas, platiDo, platnaDohoda, stavPodminek, zneniZUctu } from './pletarky-dohoda.js';
import {
  VETA_BALIK_PODANY, ZNACKY_KROKU, balikNeseKus, cekaSeNaPrizi, cisloObjednavky, dalsiKrok, jeNaCeste, jeRucne, nactiZakazky, podkladyPotvrzeni,
  postupZakazky, prekazkaRucne, vetaBezPotvrzeni,
} from './pletarky-postup.js';
import { lzeVratitZakazku, moznostiVyberu } from './pletarky-vraceni.js';
import { odkazNaPodminky } from './pletarky-zadani.js';
import { zakazekBezIco } from './pletarky-zivnost.js';
import { VYROBNI_STAVY } from './poptavky.js';

const udaj = (text, varovani = false) => ({ text, varovani });
const zakazek = (n) => `${n} ${n === 1 ? 'zakázku' : n < 5 ? 'zakázky' : 'zakázek'}`;

/** Odešlo by u zakázky v tomhle stavu hned závazné potvrzení? */
const posleSePotvrzeni = (z, now) => dalsiKrok(z, { now })?.kod === 'potvrzeni';

/** Dokdy nabídka platí a jestli pletařka odsouhlasila podmínky: [{ text, varovani }]. */
function udajeNabidky(z, dnes) {
  const plati = platiDo(z);
  const udaje = [];
  if (plati !== null) udaje.push(plati < dnes ? udaj(`Nabídka vypršela ${ceskeDatum(plati)}`, true) : udaj(`Nabídka platí do ${ceskeDatum(plati)}`));
  udaje.push(udaj(z.podminky ? `Podmínky odsouhlasila ${ceskeDatum(prazskeDatum(z.podminky.potvrzeno))}` : 'Podmínky zatím neodsouhlasila'));
  if (z.podminky && !maSouhlas(z.podminky, { ico: z.ico, dnes })) {
    const { prohlaseniDo } = z.podminky;
    udaje.push(udaj(prohlaseniDo ? `Prohlášení o práci bez IČO platilo do ${ceskeDatum(prohlaseniDo)}` : 'Chybí prohlášení o práci bez IČO', true));
  }
  return udaje;
}

/** Kolikátá zakázka bez IČO by to byla. `pocet` = kolik jich za 12 měsíců už má, `limit` = nastavení e-shopu. */
function udajBezIco(pocet, limit) {
  if (pocet < limit) return udaj(`Bez IČO, byla by to ${pocet + 1}. zakázka za 12 měsíců (nejvýš ${limit}).`);
  if (!pocet) return udaj('Bez IČO. Zakázku by měla dělat na živnost.', true);
  return udaj(`Bez IČO už má ${zakazek(pocet)} za 12 měsíců. Další by měla dělat na živnost.`, true);
}

/** Jde nabídku prodloužit? Ne s termínem, který už uběhl: ten je potřeba domluvit nový. Bez nabídky (null) neprojde porovnání. */
const lzeProdlouzit = (z, dnes) => z.cena_prace !== null && z.termin >= dnes && platiDo(z) < pridejDny(dnes, PLATNOST_NABIDKY_DNU);

/** Co potvrzení výběru řekne o tom, co bude potom: jestli ho půjde vrátit, co ve schválené nabídce chybí a jestli hned vznikne smlouva. */
function vetyVyberu(z, now) {
  const vybrana = { ...z, stav: 'vybrana' };
  const vraceni = {
    vratit: 'Výběr půjde vrátit jen do schválení nabídky.', vymenit: 'Výběr už nepůjde vrátit, jen pletařku vyměnit.',
  }[moznostiVyberu(vybrana, { now }).akce] ?? 'Výběr už nepůjde vrátit.';
  const vety = [vraceni];
  if (z.nabidka_id && !z.na_miru) {
    vety.push('Ve schválené nabídce chybí řádek Práce pletařky a zákazník nedostal poučení, že od smlouvy nejde odstoupit. Nejdřív se s ním domluvte.');
  }
  if (posleSePotvrzeni(vybrana, now)) {
    vety.push(`Hned jí odejde závazné potvrzení za ${kc(z.cena_prace)} s termínem ${ceskeDatum(z.termin)} a vznikne smlouva.`);
  }
  return vety;
}

/** Pletařka, která čeká na výběr. */
function nabidka(z, { dnes, now, bezIco, limit }) {
  const udaje = udajeNabidky(z, dnes);
  if (z.termin < dnes) udaje.push(udaj('Termín už uběhl, domluvte nový a zapište ho', true));
  if (!z.ico) udaje.push(udajBezIco(bezIco.get(z.pletarka_id) ?? 0, limit));
  return {
    udaje, zivnost: z.ico !== '', poVyberu: vetyVyberu(z, now), hned: posleSePotvrzeni({ ...z, stav: 'vybrana' }, now),
    // Dokud platí, není co prodlužovat.
    platiDal: platiDo(z) < dnes && lzeProdlouzit(z, dnes),
  };
}

/** Pletařka, která už zakázku nemá: jde jí vrátit, na čem jsme byli domluvení a čeká se od ní příze? */
const zrusena = (z, maVybranou) => ({
  vratit: lzeVratitZakazku(z, maVybranou), potvrzeno: z.potvrzeno_at !== null, dohoda: platnaDohoda(z), cekaNaPrizi: cekaSeNaPrizi(z),
});

/** Co udělat dřív, než obsluha pošle závazné potvrzení sama: kód z prekazkaRucne() → věta a tlačítko (kódy z dalsiKrok()). */
const NEJDRIV = Object.freeze({
  nastaveni: { text: 'Nejdřív ale doplňte v nastavení e-shopu odkaz na podmínky spolupráce.', tlacitko: 'nastaveni' },
  souhlas: { text: 'Nejdřív ale potřebujete její souhlas s podmínkami.', tlacitko: 'zapsat-souhlas' },
  platnost: { text: 'Nejdřív ale ověřte, že její nabídka platí dál.', tlacitko: 'prodlouzit' },
  termin: { text: 'Nejdřív ale domluvte nový termín a zapište ho.', tlacitko: 'dohoda' },
});

/**
 * Tlačítko rámečku Co teď a věta, co udělat nejdřív. Krok nabízí i to, co zatím
 * nejde: potvrzení bez souhlasu, nebo prodloužení nabídky, jejíž termín už uběhl.
 */
function tlacitkoKroku(krok, { prekazka, lzeProdluzit }) {
  const kod = krok.tlacitko?.kod ?? null;
  if (kod === 'prodlouzit' && !lzeProdluzit) return { nejdriv: NEJDRIV.termin, tlacitko: 'dohoda' };
  const nejdriv = NEJDRIV[prekazka === 'platnost' && !lzeProdluzit ? 'termin' : prekazka] ?? null;
  if (kod === 'poslat-potvrzeni' && prekazka) return { nejdriv, tlacitko: nejdriv?.tlacitko ?? null };
  return { nejdriv: krok.poznamka ? nejdriv : null, tlacitko: kod };
}

/** Vybraná pletařka: kde zakázka je a co s ní jde udělat. */
function vybranaZakazka(z, krok, { dnes, now }) {
  const { cena, termin } = platnaDohoda(z);
  const zaklad = { id: z.osloveni_id, cena, termin, potvrzeno: z.potvrzeno_at, udaje: [], zivnost: false, vety: [] };
  if (!krok) return zaklad;
  // U rozjeté zakázky nabídka a souhlas nic neřeší, dokud jí obsluha nechce poslat potvrzení ručně.
  const rezervace = !z.potvrzeno_at && !jeRucne(z);
  const prekazka = prekazkaRucne(z, { now });
  const lzeProdluzit = lzeProdlouzit(z, dnes);
  const zaMesic = pridejDny(dnes, PLATNOST_NABIDKY_DNU);
  const balikBezKusu = z.nabidka_id !== null && !balikNeseKus(z) && z.doruceni !== 'prijemce' && cisloObjednavky(z) !== '';
  const kusUzJede = jeNaCeste(z) || z.doruceno_at !== null || z.zasilka_cislo !== '';
  return {
    ...zaklad,
    kroky: postupZakazky(z),
    udaje: rezervace ? udajeNabidky(z, dnes) : [],
    zivnost: rezervace && z.ico !== '',
    vety: balikBezKusu && !kusUzJede && krok.text !== VETA_BALIK_PODANY ? [VETA_BALIK_PODANY] : [],
    ...tlacitkoKroku(krok, { prekazka, lzeProdluzit }),
    vyber: moznostiVyberu(z, { now }),
    // Cenu a termín jde měnit, dokud kus nemá dopravce. Jestli nový termín vyjde, se ještě neví.
    dohoda: z.predano_at ? null : {
      poPotvrzeni: z.potvrzeno_at !== null,
      hned: posleSePotvrzeni({ ...z, cena_prace: 1, termin: pridejDny(dnes, 365), plati_do: zaMesic }, now),
    },
    platiDal: (rezervace || prekazka === 'platnost') && lzeProdluzit
      ? { do: zaMesic, hned: posleSePotvrzeni({ ...z, plati_do: zaMesic }, now) } : null,
    potvrzeni: podkladyPotvrzeni(z, { now }),
    // Upozornění, než obsluha pošle přízi: '' u potvrzené, nezaplacené a u té, ke které už odešla.
    bezPotvrzeni: VYROBNI_STAVY.has(z.stav_poptavky) ? '' : vetaBezPotvrzeni(z, { now }),
  };
}

/**
 * Data karty nad řádky z osloveniPoptavky():
 *   krok     – co teď (dalsiKrok()), i u zaplacené zakázky bez pletařky; null
 *              u uzavřené poptávky a dokud nikdo není vybraný;
 *   vybrana  – { id, cena, termin (co platí teď), potvrzeno, udaje, zivnost,
 *              vety } a u otevřené poptávky i kroky (postupZakazky()), tlacitko
 *              a nejdriv (tlacitkoKroku()), vyber (moznostiVyberu()), dohoda,
 *              platiDal, potvrzeni (podkladyPotvrzeni()) a bezPotvrzeni; co nejde,
 *              je null. Bez vybrané null;
 *   pletarky – { [id oslovení]: … }: u té, která nabídla, udaje [{ text,
 *              varovani }], zivnost (má IČO, doplní ji skript), poVyberu (věty do
 *              potvrzení výběru), hned (výběrem by hned odešlo závazné potvrzení)
 *              a platiDal; u zrušené vratit, potvrzeno, dohoda (platnaDohoda())
 *              a cekaNaPrizi.
 *
 * `limitBezIco` je shop_poptavky.zakazek_bez_ico.
 */
export async function zakazkaNaKarte(sql, { poptavkaId, osloveni, limitBezIco, now = new Date() }) {
  const resene = osloveni.filter((o) => o.stav === 'nabidla' || o.stav === 'zrusena');
  const naKarte = osloveni.find((o) => o.stav === 'vybrana');
  const [zakazky, [otevrena], bezIco] = await Promise.all([
    resene.length ? nactiZakazky(sql, { osloveniIds: resene.map((o) => o.id) }) : [],
    nactiZakazky(sql, { poptavkaIds: [poptavkaId] }),
    zakazekBezIco(sql, resene.filter((o) => o.stav === 'nabidla').map((o) => o.pletarka_id), { now }),
  ]);
  const dnes = prazskeDatum(now);
  // Řádky karty se četly dřív. Když se výběr mezitím změnil, mluvil by rámeček o jiné pletařce, než která na kartě je.
  const zakazka = otevrena && (otevrena.osloveni_id ?? 0) === Number(naKarte?.id ?? 0) ? otevrena : null;
  const krok = zakazka ? dalsiKrok(zakazka, { now }) : null;
  const maVybranou = Boolean(naKarte);
  return {
    krok,
    vybrana: zakazka && naKarte ? vybranaZakazka(zakazka, krok, { dnes, now }) : null,
    pletarky: Object.fromEntries(zakazky.map((z) => [
      z.osloveni_id, z.stav === 'nabidla' ? nabidka(z, { dnes, now, bezIco, limit: limitBezIco }) : zrusena(z, maVybranou),
    ])),
  };
}

/**
 * Značky do seznamu poptávek: { [id poptávky]: { znacka, veta } } u těch, kde je
 * na tahu obsluha (naléhavý krok, stejný jako v rámečku Co teď). Celá stránka
 * seznamu jedním čtením.
 */
export async function znackyPoptavek(sql, poptavkaIds, { now = new Date() } = {}) {
  const zakazky = poptavkaIds.length ? await nactiZakazky(sql, { poptavkaIds }) : [];
  return Object.fromEntries(zakazky
    .map((z) => [z.poptavka_id, dalsiKrok(z, { now })])
    .filter(([, krok]) => krok?.naliehave)
    .map(([id, krok]) => [id, { znacka: ZNACKY_KROKU[krok.kod], veta: krok.text }]));
}

/**
 * Podmínky spolupráce na detailu pletařky v CRM. Null u e-shopu bez výrobních
 * kroků, jinak:
 *   souhlas      – poslední souhlas (hodnota ze stavPodminek()), nebo null;
 *   chybi        – nejde s ním závazně potvrdit zakázku (maSouhlas());
 *   zneni        – co nabídnout k zápisu souhlasu z e-mailu: znění, která už
 *                  některá pletařka e-shopu odsouhlasila v účtu;
 *   odkaz        – podmínky na webu e-shopu, nebo '';
 *   poSouhlasu   – odešlo by po zapsaném souhlasu hned závazné potvrzení?
 *   bezPotvrzeni – { [id poptávky]: věta } u jejích zaplacených zakázek bez
 *                  závazného potvrzení, do formuláře štítku s přízí.
 *
 * `p` je profil s id, shop_id a ico.
 */
export async function podminkyVCrm(sql, p, { now = new Date() } = {}) {
  if (!(await maPletarky(sql, p.shop_id))) return null;
  const [stavy, zneni, odkaz, cekaji] = await Promise.all([
    stavPodminek(sql, [p.id]), zneniZUctu(sql, p.shop_id), odkazNaPodminky(sql, p.shop_id),
    sql`SELECT id FROM poptavky_pletarky WHERE pletarka_id = ${p.id} AND stav = 'vybrana' AND potvrzeno_at IS NULL`,
  ]);
  const zakazky = await nactiZakazky(sql, { osloveniIds: cekaji.map((o) => o.id) });
  const souhlas = stavy.get(p.id);
  const dnes = prazskeDatum(now);
  const novy = { verze: dnes, potvrzeno: now, prohlaseni: true, prohlaseniDo: dnes };
  return {
    souhlas, chybi: !maSouhlas(souhlas, { ico: p.ico, dnes }), odkaz,
    zneni,
    poSouhlasu: zakazky.some((z) => posleSePotvrzeni({ ...z, podminky: novy }, now)),
    bezPotvrzeni: Object.fromEntries(zakazky.map((z) => [z.poptavka_id, vetaBezPotvrzeni(z, { now })]).filter(([, veta]) => veta)),
  };
}
