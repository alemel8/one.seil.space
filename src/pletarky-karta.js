// Karta Pletařky na detailu poptávky: co obsluha u které pletařky uvidí a co smí
// udělat. K tomu značky do seznamu poptávek, kde je na tahu, a karta Podmínky
// spolupráce na detailu pletařky v CRM. Jen čte.
//
// Pravidla jsou jinde a řídí se jimi i zápisy: co teď, pruh kroků a ruční
// potvrzení v src/pletarky-postup.js, hotový kus a balík zákazníkovi
// v src/pletarky-kus.js, vrácení, výměna a návrat v src/pletarky-vraceni.js,
// souhlas, platnost a dohoda v src/pletarky-dohoda.js, kdy odměnu neplatit
// v src/pletarky-vyplata.js.
// Tady se spočítají pro jednu poptávku, ať karta nenabídne nic, co by zápis
// odmítl, a předem řekne, co se po klepnutí stane. Živnost podle ARES se tu
// nečeká, doplní ji až skript (public/js/zivnost.js).

import { ceskeDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { formatujCisloZasilky } from './expedice.js';
import { STAVY_ZPET } from './packeta.js';
import { hlaskaBaliku, stavBalikuProDetail, textPrekazky } from './balik-po-zaplaceni.js';
import { maPletarky } from './pletarky.js';
import { PLATNOST_NABIDKY_DNU, kc, maHotovyKus, maSouhlas, platiDo, platnaDohoda, stavPodminek, zneniZUctu } from './pletarky-dohoda.js';
import { OTAZKA_PODANI, kusNaKarte, lzePoslat, lzeZapsatCislo, lzeZmenitMisto, videnaZakazka } from './pletarky-kus.js';
import {
  PRED_POSLANIM, ZNACKY_KROKU, balikNeseKus, cekaSeNaPrizi, cisloKusu, dalsiKrok, fotkyKusu, jdePoslatCislo, jeNaCeste, jeRucne,
  kdyPrevzal, konecZakazky, krokOdmeny, nactiZakazky, narokNaOdmenu, podkladyPotvrzeni, postupZakazky, prekazkaKusu, prekazkaRucne,
  prevzalDopravce, procNeniBalik, schvalitOd, vetaBezPotvrzeni, vyrabiSe,
} from './pletarky-postup.js';
import { UZAVRENE } from './pletarky-podminky.js';
import { lzeVratitZakazku, moznostiVyberu } from './pletarky-vraceni.js';
import { VETY_NEPLATIT, kVyplate, procNeplatit } from './pletarky-vyplata.js';
import { odkazNaPodminky } from './pletarky-zadani.js';
import { zakazekBezIco } from './pletarky-zivnost.js';
import { VYROBNI_STAVY } from './poptavky.js';

/** Popisek odkazu na detail i schválení odměny, když krok žádný svůj nemá. */
const OTEVRIT_ODMENU = 'Otevřít odměnu';

const veta = (...casti) => casti.filter(Boolean).join(' ');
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

/** Pletařka, která už zakázku nemá: jde jí vrátit, na čem jsme byli domluvení, čeká se od ní příze, co už poslala na fotkách, kdy kus předala a jak je na tom s odměnou? */
function zrusena(z, maVybranou, { fotky, now, smiOdmeny, navic }) {
  const kus = kusNaKarte(z, fotky, { now });
  const cekaNaPrizi = cekaSeNaPrizi(z);
  return {
    vratit: lzeVratitZakazku(z, maVybranou), potvrzeno: z.potvrzeno_at !== null, dohoda: platnaDohoda(z), cekaNaPrizi,
    ...(cekaNaPrizi && maHotovyKus(konecZakazky(z)) ? { cekaNaKus: true } : {}),
    fotky: kus.fotky, dny: dnyKusu(z, kus, smiOdmeny), odmena: odmenaNaKarte(z, { now, smiOdmeny, navic }),
  };
}

/**
 * Kdy kus předala a kdy ho zákazník převzal: `text` ke čtení, i když už zapsat nic nejde
 * ('' = nic), a pro formuláře predano a prevzato z kusNaKarte(). `prevzalPodle` je den
 * převzetí podle dopravce, platí i bez zápisu u zakázky. Řídí se týmž pravidlem jako
 * odměna (kdyPrevzal()): po výměně pletařky se nebere, v balíku objednávky jede kus od
 * jiné, po zrušené poptávce ano. `odmena` jsou věty do otázek u formulářů, když už je
 * o odměně rozhodnuto (vetyORozhodnute()), null = do kdy ji zaplatit, se z dnů teprve spočítá.
 */
function dnyKusu(z, { predano, prevzato }, smiOdmeny) {
  const predal = prazskeDatum(z.predano_at);
  const prevzalPodle = prazskeDatum(kdyPrevzal({ ...z, doruceno_at: null }));
  const prevzal = prazskeDatum(z.doruceno_at) ?? prevzalPodle;
  return {
    predano, prevzato, prevzalPodle, odmena: vetyORozhodnute(z.odmena, smiOdmeny),
    text: veta(
      predal && `Pletařka kus předala dopravci ${ceskeDatum(predal)}.`,
      prevzal && `Zákazník ${predal ? 'ho' : 'kus'} převzal ${ceskeDatum(prevzal)}${prevzal === prevzalPodle ? ' podle Zásilkovny' : ''}.`,
    ),
  };
}

/** Den předání ani převzetí s rozhodnutou odměnou nic neudělá: { zapsat, smazat } do otázek, než se zapíše nebo smaže. */
function vetyORozhodnute(odmena, smiOdmeny) {
  if (!odmena) return null;
  const zapsat = odmena.stav === 'neni' ? 'Zakázka je bez odměny, na tom se nic nemění.' : `Odměna už je ${odmena.zaplaceno ? 'zaplacená' : 'schválená'}, tím se nezmění.`;
  const lzeZrusit = smiOdmeny && odmena.stav === 'schvalena' && !odmena.zaplaceno;
  return { zapsat, smazat: veta(zapsat, lzeZrusit && 'Kdyby neplatila, zrušte ji zvlášť.') };
}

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

/** Druhé tlačítko rámečku vedle toho, které nese krok, nebo null: 'doplnit' | 'stitek-vyrobku' | 'dny'. */
function druheTlacitko(z, krok, kus) {
  switch (krok.kod) {
    case 'kontrola': return kus.doplnit ? 'doplnit' : null;
    case 'poslat-prizi':
    case 'odeslat-prizi': return 'stitek-vyrobku';
    // Dny zapíše sledování zásilek, jen když je kus v balíku objednávky a dopravce ho má.
    case 'podani': return kus.predano && !balikNeseKus(z) ? 'dny' : null;
    case 'na-ceste': return kus.predano && !(z.predano_at && balikNeseKus(z) && prevzalDopravce(z)) ? 'dny' : null;
    default: return null;
  }
}

/** Vybraná pletařka: kde zakázka je a co s ní jde udělat. */
function vybranaZakazka(z, krok, { dnes, now, fotky = [], smiOdmeny, navic }) {
  const { cena, termin } = platnaDohoda(z);
  const kus = kusNaKarte(z, fotky, { now });
  const zaklad = {
    id: z.osloveni_id, cena, termin, potvrzeno: z.potvrzeno_at, udaje: [], zivnost: false, kus, dny: dnyKusu(z, kus, smiOdmeny),
    odmena: odmenaNaKarte(z, { krok, now, smiOdmeny, navic }),
  };
  // U uzavřené poptávky mluví krok o objednávce, se zakázkou už se nic nedělá.
  if (!krok || UZAVRENE.includes(z.stav_poptavky)) return zaklad;
  // Dokud pletařka po vrácení k doplnění znovu neoznámí, že má upleteno, je nová fotka jediné, z čeho to jde poznat.
  if (krok.kod === 'doplnit') kus.fotky = kus.fotky.map((f, i) => ({ ...f, poVraceni: fotky[i].created_at > z.doplnit_at }));
  // U rozjeté zakázky nabídka a souhlas nic neřeší, dokud jí obsluha nechce poslat potvrzení ručně.
  const rezervace = !z.potvrzeno_at && !jeRucne(z);
  const prekazka = prekazkaRucne(z, { now });
  const lzeProdluzit = lzeProdlouzit(z, dnes);
  const zaMesic = pridejDny(dnes, PLATNOST_NABIDKY_DNU);
  return {
    ...zaklad,
    kroky: postupZakazky(z),
    udaje: rezervace ? udajeNabidky(z, dnes) : [],
    zivnost: rezervace && z.ico !== '',
    ...tlacitkoKroku(krok, { prekazka, lzeProdluzit }), druhe: druheTlacitko(z, krok, kus),
    vyber: moznostiVyberu(z, { now }),
    // Cenu a termín jde měnit, dokud kus nemá dopravce. Jestli nový termín vyjde, se ještě neví.
    dohoda: jeNaCeste(z) ? null : {
      poPotvrzeni: z.potvrzeno_at !== null,
      hned: posleSePotvrzeni({ ...z, cena_prace: 1, termin: pridejDny(dnes, 365), plati_do: zaMesic }, now),
    },
    platiDal: (rezervace || prekazka === 'platnost') && lzeProdluzit
      ? { do: zaMesic, hned: posleSePotvrzeni({ ...z, plati_do: zaMesic }, now) } : null,
    potvrzeni: podkladyPotvrzeni(z, { now }),
    cisloZnovu: jdePoslatCislo(krok),
    // Upozornění, než obsluha pošle přízi: '' u potvrzené, nezaplacené a u té, ke které už odešla.
    bezPotvrzeni: VYROBNI_STAVY.has(z.stav_poptavky) ? '' : vetaBezPotvrzeni(z, { now }),
  };
}

// ── Odměna ─────────────────────────────────────────────────────

/**
 * Co o odměnách řádek zakázky nenese: { [id odměny]: { castka (bez DPH), duvod,
 * jinak (den platby zapsala obsluha, Zaplaceno jinak) } }. Čte se jen pro toho,
 * kdo na odměny smí. Řádek nactiZakazky() jde i do API účtu.
 */
async function odmenyNavic(sql, zakazky) {
  const ids = zakazky.map((z) => z?.odmena?.id).filter(Boolean);
  const radky = ids.length ? await sql`
    SELECT id, castka, duvod, vyplaceno_dne IS NOT NULL AND druh <> 'drive' AS jinak FROM pletarky_odmeny WHERE id = ANY(${ids})` : [];
  return Object.fromEntries(radky.map((r) => [r.id, r]));
}

/** Kolik a jak na tom schválená odměna je: „800 Kč, zaplacená 3. 4. 2027“. `navic` z odmenyNavic(). */
function stavSchvalene({ k_vyplate: naUcet, zaplaceno, splatnost }, { castka, jinak }, dnes) {
  const kolik = `${kc(naUcet)}${naUcet === Number(castka) ? '' : ' i s DPH'}`;
  if (zaplaceno) return `${kolik}, zaplacená${jinak ? ' jinak' : ''} ${ceskeDatum(zaplaceno)}`;
  return `${kolik}, schválená, ${splatnost < dnes ? 'lhůta k zaplacení byla do' : 'zaplatit do'} ${ceskeDatum(splatnost)}`;
}

/** Kolik by podle dohody dostala, když odměna schválená ještě není: „968 Kč i s DPH“, nebo „podle domluvy“. */
function kolikDostane(z) {
  const { cena } = platnaDohoda(z);
  const naUcet = narokNaOdmenu(z) === 'cela' ? kVyplate(cena, z) : null;
  return naUcet === null ? 'podle domluvy' : `${kc(naUcet)}${naUcet === cena ? '' : ' i s DPH'}`;
}

/**
 * Řádek Odměna u pletařky, která na ni má nárok nebo o jejíž odměně už je
 * rozhodnuto, i po výměně, u hotové a u zrušené zakázky. Jinak null.
 *   stav      – kolik, jak na tom je a který den: „800 Kč, schválená, zaplatit do 1. 4. 2027“;
 *   vety      – co je potřeba udělat, jen když to neříká rámeček Co teď (`krok`,
 *               u zakázky, o které mlčí, null);
 *   varovani  – věty jsou na obsluze, jinak se na něco čeká;
 *   adresa, tlacitko – detail odměny, dokud není, její schválení, a popisek odkazu.
 * Kdo na Odměny pletařkám nesmí, dostane jen { stav } slovem, bez částky a dne.
 */
function odmenaNaKarte(z, { krok = null, now, smiOdmeny, navic }) {
  const { odmena } = z;
  if (!odmena && !narokNaOdmenu(z)) return null;
  const slovem = !odmena ? 'zatím neschválená' : odmena.stav === 'neni' ? 'bez odměny' : odmena.zaplaceno ? 'zaplacená' : 'schválená';
  if (!smiOdmeny) return { stav: slovem };

  const co = krokOdmeny(z, { now });
  const reklRamecek = (text) => Boolean(krok?.text.includes(text));
  if (!odmena) {
    const od = schvalitOd(z);
    const udelat = !co ? od && !reklRamecek(ceskeDatum(od)) && `Schválit ji půjde ${ceskeDatum(od)}, nebo hned, jak zákazník balík převezme.`
      // Částka už je ve stavu. Kdy jsme jí o údaje napsali, je jen v celé větě.
      : !reklRamecek(co.text) && (co.kod === 'odmena-udaje' ? co.text : co.textPripominky);
    return {
      stav: `${kolikDostane(z)}, ${slovem}`, vety: [udelat].filter(Boolean), varovani: Boolean(co?.naliehave),
      adresa: `/ucetnictvi/odmeny-pletarek/schvalit/${z.osloveni_id}`,
      tlacitko: ['odmena', 'odmena-cast', 'odmena-faktura'].includes(co?.kod) ? co.tlacitko.text : OTEVRIT_ODMENU,
    };
  }
  const adresa = `/ucetnictvi/odmeny-pletarek/${odmena.public_id}`;
  const detail = { adresa, tlacitko: OTEVRIT_ODMENU };
  if (odmena.stav === 'neni') return { stav: slovem, vety: [`Důvod: ${navic[odmena.id].duvod}`], varovani: false, ...detail };
  // Zaplacením zpráva pletařky nezmizí, rámeček o ní ale v tu chvíli mlčí.
  const vety = odmena.zaplaceno ? [odmena.nesouhlas && 'Pletařka píše, že v zaplaceném dokladu něco nesedí.'].filter(Boolean)
    : procNeplatit({ ...odmena, nesouhlas_at: odmena.nesouhlas }).slice(reklRamecek(co.text) ? 1 : 0).map((kod) => VETY_NEPLATIT[kod]);
  return { stav: stavSchvalene(odmena, navic[odmena.id], prazskeDatum(now)), vety, varovani: true, ...detail };
}

// ── Balík zákazníkovi ──────────────────────────────────────────

/** Stavy poptávky, ve kterých karta řádek Balík zákazníkovi má: od schválené nabídky dál. */
const S_BALIKEM = [...PRED_POSLANIM, 'poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova', 'zrusena'];
/** Výsledky, po kterých poptávka zůstala, jak byla (poslatZakaznikovi()). */
const NEPREPNULO_SE = ['storno', 'poptavka-uzavrena', 'zmenila-se'];


/** Co říká řádek Balík: proč číslo zásilky není, nebo co bude s číslem z doby před upletením. '' = stačí číslo samo. */
function textBaliku(z, { cislo, krok, now }) {
  const predem = PRED_POSLANIM.includes(z.stav_poptavky);
  if (cislo) {
    if (z.stav_poptavky === 'zrusena' && !prevzalDopravce(z)) return 'Zakázka je zrušená. Jestli zásilka ještě neodešla, zrušte ji v Zásilkovně.';
    if (!predem) return '';
    // Po vrácení k doplnění pletařka číslo i štítek v e-mailu už má.
    return z.zpravy.some((m) => m.druh === 'kod' && m.klic === cisloKusu(z) && m.odeslano_at)
      ? 'Kus v zásilce zatím není. Pletařka její číslo už má. Když kus ještě nemá odejít, napište jí to.'
      : 'Zásilka je založená předem, kus v ní zatím není. Pletařka dostane její číslo, až poptávku přepnete na Poslat zákazníkovi.';
  }
  if (z.order_status === 'Stornována') return textPrekazky('storno', z);
  // Důvod už říká rámeček Co teď hned nad řádkem.
  if (krok?.kod === 'balik') return 'Zatím bez čísla zásilky.';
  if (z.stav_poptavky === 'poslat_zakaznikovi') return procNeniBalik(z, now).text;
  if (!predem) {
    const stare = balikNeseKus(z) && STAVY_ZPET.includes(z.packet_status) && z.tracking_number.trim();
    return stare ? `Zásilka ${formatujCisloZasilky(stare)} se vrací.` : 'Číslo zásilky není zapsané.';
  }
  const prekazka = prekazkaKusu(z) || (balikNeseKus(z) && z.tracking_number.trim() ? 'neplatne-cislo' : 'ceka-na-kus');
  return textPrekazky(prekazka, z)
    .replace('založte ručně a zapište její číslo.', 'založíte ručně, až bude kus hotový.');
}

/** Co se stane s balíkem, když obsluha poptávku přepne na Poslat zákazníkovi. */
function coUdelaPoslani(z, { cislo, stav }) {
  // Balík, který dopravce už má, je na cestě: číslo pletařka nepotřebuje a neodejde.
  if (cislo) return z.osloveni_id && !(balikNeseKus(z) && prevzalDopravce(z)) ? 'Pletařka dostane číslo zásilky, balík už je podaný.' : 'Balík už je podaný.';
  if (prekazkaKusu(z)) return 'Zásilku na jméno zákazníka potom založte ručně a zapište její číslo.';
  if (stav.stav === 'nelze') return `Balík se zatím nepodá. ${stav.titulek}`;
  return `Založí se zásilka na jméno zákazníka${z.osloveni_id ? ' a pletařka dostane její číslo' : ''}.`;
}

/** Co se po zapsání čísla zásilky stane s pletařkou. */
function poZapsaniCisla(z) {
  if (!z.osloveni_id) return '';
  if (jeNaCeste(z)) return 'Pletařce se nic nepošle. Jestli balík podává ona, pošlete jí číslo i štítek sami.';
  return z.stav_poptavky === 'poslat_zakaznikovi' ? 'Pletařce hned odejde e-mail s tímhle číslem.'
    : 'Pletařka ho dostane, až poptávku přepnete na Poslat zákazníkovi.';
}

/**
 * Řádek Balík zákazníkovi: podle zakázky, i když pletařka vybraná není. `kod` =
 * výsledek podání z adresy (?balik=). Vrací null, dokud není co posílat, jinak
 *   cislo       – číslo zásilky po trojicích, nebo '';
 *   text        – proč není, nebo co s ním bude ('' = nic k dodání);
 *   stitek      – jde k němu vydat podací štítek (jen balík objednávky);
 *   hlaska      – { ton, text, stitek } po podání (hlaskaBaliku()), nebo null;
 *   misto       – { id, nazev } výdejní místo, dokud ho jde změnit, jinak null;
 *   zapsatCislo – { oprava, nasledek }, když jde číslo zapsat ručně, jinak null;
 *   poslat, zkusit – { otazka, videno, nejistyPokus } pro tlačítka Poslat
 *                 zákazníkovi a Zkusit znovu, nebo null;
 *   napoveda    – co udělá stav Poslat zákazníkovi zvolený v úpravě záznamu, nebo '';
 *   otazkaStavu – totéž jako otázka, než se úprava uloží, nebo ''.
 */
async function balikNaKarte(sql, z, { krok, kod, now }) {
  const cislo = cisloKusu(z);
  if (!S_BALIKEM.includes(z.stav_poptavky) || (!z.osloveni_id && !z.na_miru) || (z.stav_poptavky === 'zrusena' && !cislo)) return null;
  const [stav, [misto = null]] = await Promise.all([
    stavBalikuProDetail(sql, { id: z.order_id }, { now }),
    lzeZmenitMisto(z, now) ? sql`SELECT pickup_point_id AS id, pickup_point_name AS nazev FROM shop_orders WHERE id = ${z.order_id}` : [],
  ]);
  const zapsat = lzeZapsatCislo(z);
  // Prvních pět minut po žádosti bez odpovědi stav o předchozím pokusu mlčí. Stránka otevřená teď ale balík podá i potom.
  const predchozi = stav.stav === 'probiha' ? 'Na předchozí žádost web e-shopu ještě neodpověděl. Pokud balík v Zásilkovně už vznikl, nový nezakládejte.' : stav.predchozi;
  const pole = { videno: videnaZakazka(z), nejistyPokus: stav.nejistyPokus };
  const hlaska = hlaskaBaliku(kod, { cislo, chyba: stav.posledni?.chyba, order: z, misto: 'poptavka' });
  // Zakázka, na kterou se teprve čeká (platba, závazné potvrzení), kus ještě nemá.
  const lze = (!z.osloveni_id || vyrabiSe(z)) && lzePoslat(z);
  // Výběrem stavu v úpravě jde poslat i zakázka, které tlačítko karta ještě nenabízí.
  const coSeStane = lzePoslat(z) ? coUdelaPoslani(z, { cislo, stav }) : '';
  const neupleteno = z.osloveni_id && !z.upleteno_at && 'Pletařka ještě neoznámila, že má upleteno.';
  return {
    cislo: formatujCisloZasilky(cislo),
    text: textBaliku(z, { cislo, krok, now }),
    stitek: cislo !== '' && balikNeseKus(z),
    // Po chybě mohlo číslo mezitím dorazit a hláška o balíku už neplatí. Proč se poptávka nepřepnula, platí dál.
    hlaska: hlaska && (!cislo || hlaska.ton === 'ok' || NEPREPNULO_SE.includes(kod))
      ? { ...hlaska, stitek: hlaska.stitek && balikNeseKus(z) } : null,
    misto,
    zapsatCislo: zapsat ? { oprava: zapsat === 'oprava', nasledek: poZapsaniCisla(z) } : null,
    poslat: lze && z.osloveni_id
      ? { ...pole, otazka: veta(neupleteno, neupleteno && 'Opravdu má kus poslat?', coSeStane, predchozi) } : null,
    zkusit: z.stav_poptavky === 'poslat_zakaznikovi' && !cislo && z.order_status !== 'Stornována' && procNeniBalik(z, now).tlacitko?.kod === 'podat-balik'
      ? { ...pole, otazka: veta(OTAZKA_PODANI, predchozi) } : null,
    napoveda: coSeStane && veta(`Když zvolíte Poslat zákazníkovi, ${coSeStane[0].toLowerCase()}${coSeStane.slice(1)}`, neupleteno, predchozi),
    otazkaStavu: coSeStane && veta(neupleteno, neupleteno && 'Opravdu má kus poslat?', coSeStane, predchozi),
  };
}

/**
 * Data karty nad řádky z osloveniPoptavky():
 *   krok     – co teď (dalsiKrok()), i u zaplacené zakázky bez pletařky a u uzavřené
 *              poptávky, jejíž objednávka zůstala otevřená; null, dokud nikdo není
 *              vybraný, a když není co dělat;
 *   vybrana  – { id, cena, termin (co platí teď), potvrzeno, udaje, zivnost, kus
 *              (kusNaKarte(), u kroku doplnit s poVraceni u fotek, které přibyly potom),
 *              dny (dnyKusu()), odmena (odmenaNaKarte()) } a u otevřené poptávky i kroky (postupZakazky()), tlacitko a nejdriv
 *              (tlacitkoKroku()), druhe (druheTlacitko()), vyber (moznostiVyberu()), dohoda,
 *              platiDal, potvrzeni (podkladyPotvrzeni()), cisloZnovu (jde poslat
 *              číslo zásilky znovu) a bezPotvrzeni; co nejde, je null. Bez
 *              vybrané null;
 *   balik    – řádek Balík zákazníkovi (balikNaKarte()), nebo null;
 *   hlaskaBaliku – výsledek podání, když karta řádek nemá (zakázku mezitím někdo
 *              zrušil), jinak null;
 *   pletarky – { [id oslovení]: … }: u té, která nabídla, udaje [{ text,
 *              varovani }], zivnost (má IČO, doplní ji skript), poVyberu (věty do
 *              potvrzení výběru), hned (výběrem by hned odešlo závazné potvrzení)
 *              a platiDal; u zrušené vratit, potvrzeno, dohoda (platnaDohoda()),
 *              cekaNaPrizi (s hotovým kusem i cekaNaKus: true), fotky (kusNaKarte()),
 *              dny (dnyKusu()) a odmena (odmenaNaKarte()).
 *
 * `limitBezIco` je shop_poptavky.zakazek_bez_ico, `balik` kód výsledku podání
 * balíku z adresy, `smiOdmeny` = kdo se dívá, smí na Odměny pletařkám.
 */
export async function zakazkaNaKarte(sql, { poptavkaId, osloveni, limitBezIco, balik = '', smiOdmeny = false, now = new Date() }) {
  const resene = osloveni.filter((o) => o.stav === 'nabidla' || o.stav === 'zrusena');
  const naKarte = osloveni.find((o) => o.stav === 'vybrana');
  const [zakazky, [otevrena], bezIco] = await Promise.all([
    resene.length ? nactiZakazky(sql, { osloveniIds: resene.map((o) => o.id) }) : [],
    nactiZakazky(sql, { poptavkaIds: [poptavkaId], iNezaplacene: true }),
    zakazekBezIco(sql, resene.filter((o) => o.stav === 'nabidla').map((o) => o.pletarka_id), { now }),
  ]);
  const dnes = prazskeDatum(now);
  // Řádky karty se četly dřív. Když se výběr mezitím změnil, mluvil by rámeček o jiné pletařce, než která na kartě je.
  const zakazka = otevrena && (otevrena.osloveni_id ?? 0) === Number(naKarte?.id ?? 0) ? otevrena : null;
  const krok = zakazka ? dalsiKrok(zakazka, { now, smiOdmeny }) : null;
  const maVybranou = Boolean(naKarte);
  const resi = [zakazka, ...zakazky.filter((z) => z.stav === 'zrusena')];
  const fotky = await fotkyKusu(sql, resi.map((z) => z?.osloveni_id).filter(Boolean));
  const navic = smiOdmeny ? await odmenyNavic(sql, resi) : {};
  const radekBaliku = zakazka ? await balikNaKarte(sql, zakazka, { krok, kod: balik, now }) : null;
  return {
    krok,
    vybrana: zakazka && naKarte ? vybranaZakazka(zakazka, krok, { dnes, now, fotky: fotky.get(zakazka.osloveni_id), smiOdmeny, navic }) : null,
    balik: radekBaliku,
    hlaskaBaliku: radekBaliku ? null : hlaskaBaliku(balik, { misto: 'poptavka' }),
    pletarky: Object.fromEntries(zakazky.map((z) => [
      z.osloveni_id,
      z.stav === 'nabidla' ? nabidka(z, { dnes, now, bezIco, limit: limitBezIco })
        : zrusena(z, maVybranou, { fotky: fotky.get(z.osloveni_id), now, smiOdmeny, navic }),
    ])),
  };
}

/**
 * Značky do seznamu poptávek: { [id poptávky]: { znacka, veta } } u těch, kde je
 * na tahu obsluha (naléhavý krok, stejný jako v rámečku Co teď, i u uzavřené
 * s otevřenou objednávkou). Celá stránka seznamu jedním čtením.
 */
export async function znackyPoptavek(sql, poptavkaIds, { now = new Date(), smiOdmeny = false } = {}) {
  const zakazky = poptavkaIds.length ? await nactiZakazky(sql, { poptavkaIds, iNezaplacene: true }) : [];
  return Object.fromEntries(zakazky
    .map((z) => [z.poptavka_id, dalsiKrok(z, { now, smiOdmeny })])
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
