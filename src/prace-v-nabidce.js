// Práce pletařky v nabídce zákazníkovi: cena, termín dodání a věty pro obsluhu.
// Čisté funkce, bez databáze.
//
// Pletařka řekne cenu za práci, zákazník platí cenu s DPH. Nejnižší cena práce
// v nabídce je ta, ze které po odvedení DPH zbude právě na pletařku. Doporučená
// k ní přidá přirážku e-shopu (shop_poptavky.prirazka_prace) a předvyplní se
// s ní první nabídka (zalozNabidku() v src/nabidky.js). Potom se uložené ceny
// samy nemění a nic se neblokuje, obsluha se jen dozví, co nevychází.
//
// Cena a termín pletařky jsou vždy ty, které platí teď (platnaDohoda()
// v src/pletarky-dohoda.js). Věty se ukazují na nabídce, v jejím náhledu,
// u schválení a na kartě poptávky.

import { jePrace } from './na-miru.js';
import { PRIZE_DORAZI_DNU, REZERVA_PLETENI_DNU, kc, platiDo, platnaDohoda } from './pletarky-dohoda.js';
import { soucetRadku } from './poptavky.js';
import { ceskeDatum, jenDatum, pridejDny } from './prazsky-cas.js';

/** O kolik dnů později, než má pletařka hotovo, slibujeme kus zákazníkovi. */
export const REZERVA_DODANI_DNU = 7;

/**
 * Cena práce v nabídce zákazníkovi podle ceny pletařky (celé koruny):
 * { nejnizsi, doporucena }, obojí zaokrouhlené nahoru.
 *
 * prirazka   – přirážka e-shopu v procentech
 * seilPlatce – neplátce DPH neodvádí, cena je u něj bez ní
 */
export function cenyPrace(cena, { prirazka = 0, seilPlatce = true } = {}) {
  const sDph = cena * (seilPlatce ? 121 : 100);
  return { nejnizsi: Math.ceil(sDph / 100), doporucena: Math.ceil((sDph * (100 + prirazka)) / 10_000) };
}

/**
 * Jak vychází řádky nabídky proti ceně vybrané pletařky:
 *   chybi – žádný řádek PRACE;
 *   pod   – řádky PRACE (víc se sčítá, i s počtem kusů) nedají nejnižší cenu;
 *   ok    – všechno ostatní, i když pletařka cenu neřekla (null).
 */
export function stavPrace(radky, cenaPletarky, { seilPlatce = true } = {}) {
  const prace = radky.filter(jePrace);
  if (!prace.length) return 'chybi';
  return cenaPletarky !== null && soucetRadku(prace) < cenyPrace(cenaPletarky, { seilPlatce }).nejnizsi ? 'pod' : 'ok';
}

/** Do kdy zákazníkovi slíbit kus: termín pletařky a rezerva, nikdy před dneškem. Bez termínu null. */
export function terminDodani(termin, dnes) {
  if (!termin) return null;
  const den = pridejDny(termin, REZERVA_DODANI_DNU);
  return den < dnes ? dnes : den;
}

/** Věta, že na práci v nabídce proděláme. Bez `smiCastky` neřekne kolik. */
function vetaPodCenou(radky, cenaPletarky, { seilPlatce, smiCastky }) {
  if (!smiCastky) return 'Práce pletařky je v nabídce pod nejnižší cenou. Na zakázce proděláte.';
  const { nejnizsi } = cenyPrace(cenaPletarky, { seilPlatce });
  return `Práce pletařky je v nabídce za ${kc(soucetRadku(radky.filter(jePrace)))}, to je pod nejnižší cenou ${kc(nejnizsi)}. Na zakázce proděláte.`;
}

/**
 * Věty k otevřené nabídce zákazníkovi: { cena, varovani }, bez vybrané
 * pletařky null.
 *   cena     – kolik pletařka chce a kolik za práci patří do nabídky, '' když
 *              cenu neřekla nebo ji ten, kdo se dívá, vidět nesmí;
 *   varovani – co nevychází: [věta].
 *
 * vybrana   – řádek vybrané pletařky (osloveniPoptavky()), nebo null
 * radky     – řádky nabídky
 * platnost  – dokdy platí nabídka zákazníkovi, null = bez omezení
 * dodaniDo  – den, do kterého v ní slibujeme dodat, nebo null
 * dnes      – pražské datum
 * smiCastky – smí ten, kdo se dívá, vidět částky (právo Přijaté poptávky)?
 * prirazka, seilPlatce – jako u cenyPrace()
 */
export function praceVNabidce({ vybrana, radky, platnost, dodaniDo = null, dnes = '', prirazka = 0, seilPlatce = true, smiCastky = false }) {
  if (!vybrana) return null;
  const { cena, termin } = platnaDohoda(vybrana);
  const varovani = [];

  const stav = stavPrace(radky, cena, { seilPlatce });
  if (stav === 'chybi') varovani.push('V nabídce chybí řádek Práce pletařky.');
  if (stav === 'pod') varovani.push(vetaPodCenou(radky, cena, { seilPlatce, smiCastky }));

  const konec = jenDatum(platnost);
  const konecPletarky = platiDo(vybrana);
  if (konecPletarky && (!konec || konec > konecPletarky)) {
    varovani.push(`Nabídka pletařky platí do ${ceskeDatum(konecPletarky)}, nabídka zákazníkovi déle. Zkraťte platnost, nebo se s pletařkou domluvte.`);
  }
  if (termin && konec && termin < pridejDny(konec, PRIZE_DORAZI_DNU + REZERVA_PLETENI_DNU)) {
    varovani.push(`Když zákazník zaplatí až poslední den platnosti, pletařka termín ${ceskeDatum(termin)} nestihne. Domluvte s ní pozdější, nebo platnost zkraťte.`);
  }
  const slib = jenDatum(dodaniDo);
  const vychazi = terminDodani(termin, dnes);
  if (slib && vychazi && slib < vychazi) {
    varovani.push(`Slibujeme dodání do ${ceskeDatum(slib)}, podle pletařky to ale bude až ${ceskeDatum(vychazi)}. Upravte termín dodání, nebo se s ní domluvte.`);
  }

  let veta = '';
  if (cena !== null && smiCastky) {
    const { nejnizsi, doporucena } = cenyPrace(cena, { prirazka, seilPlatce });
    veta = `Pletařka chce ${kc(cena)}. Nejnižší cena${seilPlatce ? ' s DPH' : ''} ${kc(nejnizsi)}, doporučená ${kc(doporucena)} (přirážka ${prirazka} %).`;
  }
  return { cena: veta, varovani };
}

/**
 * Věty u jedné pletařky na kartě poptávky: [věta].
 *  - že práce ve schválené nabídce chybí, nebo její cenu nepokryje (domluvila
 *    se na vyšší až po schválení, nebo se vybírá náhradnice);
 *  - že kus nestihneme dodat, jak jsme slíbili.
 * Má je vybraná a dřív, než ji obsluha vybere, i ta, která nabídla.
 *
 * o       – řádek osloveniPoptavky()
 * radky   – řádky schválené nabídky, bez ní prázdné
 * slibeno – den, do kterého jsme zákazníkovi slíbili dodat (YYYY-MM-DD), nebo null
 */
export function varovaniUPletarky(o, { radky = [], slibeno = null, seilPlatce = true }) {
  if (o.stav !== 'vybrana' && o.stav !== 'nabidla') return [];
  const { cena, termin } = platnaDohoda(o);
  const vety = [];
  const stav = stavPrace(radky, cena, { seilPlatce });
  // Bez schválené nabídky řádky nejsou, není s čím porovnat.
  if (stav === 'chybi' && radky.length) vety.push('Ve schválené nabídce chybí řádek Práce pletařky. Ověřte, že ji zákazník zaplatí.');
  if (stav === 'pod') vety.push(vetaPodCenou(radky, cena, { seilPlatce, smiCastky: true }));
  if (slibeno && termin && pridejDny(termin, REZERVA_DODANI_DNU) > slibeno) {
    vety.push(`Zákazníkovi jsme slíbili ${ceskeDatum(slibeno)}, napište mu.`);
  }
  return vety;
}
