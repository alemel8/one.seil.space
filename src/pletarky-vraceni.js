// Vrácení výběru, výměna pletařky a návrat zrušené zakázky – jádro bez Fastify.
//
// Co obsluha s vybranou pletařkou udělá na kartě poptávky, když zakázku plést nebude:
//
//   • vratitVyber(): výběr byl omyl, nebo pletařka vzala nabídku zpět. Jde,
//     dokud na výběru nic nestojí: objednávka, schválená nabídka zákazníkovi,
//     výroba, štítek Zásilkovny ani závazné potvrzení;
//   • vymenitPletarku(): potom už jen výměna. Původní oslovení skončí jako
//     zrušené i s důvodem a smlouva (potvrzeni) u něj zůstane, zakázku dostane
//     jiná. Cena pro zákazníka se nemění a nic se mu neposílá;
//   • vratitZakazku(): zrušené oslovení zpátky téže pletařce, když se poptávka
//     zrušila nebo vyměnila omylem, nebo se s ní domluvila znovu. Znovu ho
//     rozeslat nejde, přepsala by se tím smlouva (src/pletarky-rozeslani.js);
//   • prizeJeZpatky(): zrušené zakázce se vrátila příze.
//
// Co karta v tu chvíli nabídne a před čím varuje, řekne moznostiVyberu()
// a lzeVratitZakazku() nad řádkem nactiZakazky(). Týmiž pravidly rozhodují
// i zápisy, jen nad řádkem přečteným pod zámkem.
//
// ## Ostatní pletařky
//
// Výběr uzavřel ostatní otevřená oslovení jako nevybraná ve stejném čase
// (rozhodnuto_at), podle něj se zase najdou. Proto se vracejí vždycky dřív, než
// se změní řádek vybrané: potom už čas k porovnání není. Porovnává ho databáze,
// JavaScript by z něj ztratil mikrosekundy. Řekli jsme jim, že zakázku má někdo
// jiný, proto jejich nabídka platí jen do včerejška a musí ji potvrdit.
//
// ## Zámky
//
// Poptávka (zamkniPoptavku) → profily pletařek FOR SHARE → oslovení podle id → odměna.
// Profily proto, že nový stav oslovení závisí na tom, jestli pletařka ještě
// spolupracuje. Přepnutí na Nespolupracuje (src/pletarky.js) zamyká profil,
// zavře její otevřená oslovení a na nevybraná se nedívá: bez zámku by se vrácená
// nabídka pletařky, která mezitím skončila, zase otevřela. Do profilu se odsud
// nepíše, stejné pořadí má rozeslání.
//
// E-maily až po commitu (rozesliRozhodnuti). Do logu a historie jen id, počty
// a kódy, nikdy jméno ani adresa.

import { deleteAttachment } from './attachments.js';
import { ceskeDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { VYROBNI_STAVY, popisStavu, zapisUdalost } from './poptavky.js';
import { UZAVRENE, ciselneId } from './pletarky-podminky.js';
import { zamkniPoptavku } from './pletarky-rozeslani.js';
import { maHotovyKus, odstoupitOd, vyporadani } from './pletarky-dohoda.js';
import { zakazkaPokracuje } from './pletarky-odmeny.js';
import {
  balikNeseKus, cekaSeNaPrizi, cisloKusu, jeNaCeste, konecZakazky, nactiZakazky, odesilaSePotvrzeni, podavaSeBalik, prevzalDopravce, prizeOdesla,
  zacniZnovu,
} from './pletarky-postup.js';
import { jmenoPletarky, rozesliRozhodnuti } from './pletarky-zakazky.js';

/** Proč se výběr vrací: kód → text volby na kartě. */
export const DUVODY_VRACENI = Object.freeze({
  omyl: 'Vybrali jsme ji omylem',
  'vzala-zpet': 'Nabídku vzala zpět',
});

/**
 * Proč se pletařka mění: kód → text volby. Volný text schválně ne, lákal by
 * k údajům o zdraví. Nabídku jde vzít zpět jen do závazného potvrzení.
 */
export const DUVODY_VYMENY = Object.freeze({
  vratila: 'Zakázku vrátila',
  neozyva: 'Neozývá se',
  dohoda: 'Ukončili jsme to po dohodě',
  chyba: 'Naše chyba',
  'vzala-zpet': 'Nabídku vzala zpět',
});

const JEN_VYMENIT = 'Výběr už nejde vrátit, jen pletařku vyměnit.';

/** Proč vrácení, výměna nebo návrat neprošly: kód → věta pro kartu poptávky. */
export const PREKAZKY_VYBERU = Object.freeze({
  nenalezeno: 'Oslovení neexistuje.',
  duvod: 'Vyberte důvod.',
  uzavrena: 'Poptávka je hotová nebo zrušená.',
  'bez-vyberu': 'Tahle pletařka už vybraná není.',
  objednavka: `Poptávka má objednávku. ${JEN_VYMENIT}`,
  schvalena: `Zákazník nabídku schválil. ${JEN_VYMENIT}`,
  vyroba: `Zakázka už je ve výrobě. ${JEN_VYMENIT}`,
  stitek: `K zakázce je vydaný štítek Zásilkovny. ${JEN_VYMENIT}`,
  potvrzeno: `Pletařka má závazné potvrzení. ${JEN_VYMENIT}`,
  vratit: 'Výběr jde vrátit, měnit pletařku není potřeba.',
  bezi: 'Závazné potvrzení se právě posílá. Zkuste to za chvíli.',
  balik: 'Balík pro zákazníka je podaný, nebo se právě podává. Pletařku už nejde vyměnit.',
  odeslana: 'Kus už jede k zákazníkovi. Pletařku už nejde vyměnit.',
  vybrana: 'Zakázku má jiná pletařka.',
  stav: 'Zakázka u téhle pletařky není zrušená, nebo na ni nic nenabídla.',
  pletarka: 'Pletařka už nespolupracuje, zakázku jí vrátit nejde.',
  prize: 'Od téhle pletařky se žádná příze nečeká.',
  predano: 'Za tuhle poptávku už kus předala. Na další kus založte novou poptávku.',
  odmena: 'Za tuhle zakázku už je odměna. Nezaplacenou zrušte v Odměnách pletařkám, po zaplacené založte novou poptávku.',
});

/** Kód překážky, která neříká „nejde ani vyměnit“. */
const jePred = (kod) => kod === 'uzavrena' || kod === 'bez-vyberu';

// ── Co jde ─────────────────────────────────────────────────────

/** Předala kus, zákazník ho převzal, nebo má odměnu? S novou nabídkou by o předání i cenu přišla. */
const odvedla = (z) => Boolean(z.predano_at || z.doruceno_at || z.odmena);

/**
 * Co brání vrátit výběr: kód první překážky, nebo null. Štítek i pro jinou pletařku: příze k zakázce už jde.
 * 'predano' až nakonec, ostatní řeknou víc.
 */
function prekazkaVraceni(z) {
  if (UZAVRENE.includes(z.stav_poptavky)) return 'uzavrena';
  if (z.stav !== 'vybrana') return 'bez-vyberu';
  if (z.order_id) return 'objednavka';
  if (z.nabidka_id) return 'schvalena';
  if (VYROBNI_STAVY.has(z.stav_poptavky)) return 'vyroba';
  if (z.stitek_poptavky) return 'stitek';
  if (z.potvrzeno_at) return 'potvrzeno';
  return odvedla(z) ? 'predano' : null;
}

/**
 * Co brání vyměnit pletařku. Dokud jde výběr vrátit, vrací se ('vratit'). Potom
 * jde měnit, dokud hotový kus nejede k zákazníkovi: balík objednávky, který ho
 * nenese (příze pro pletařku, zboží odeslané před výběrem, balík, který odešel
 * před upletením), nebrání.
 */
function prekazkaVymeny(z, now) {
  const vraceni = prekazkaVraceni(z);
  if (jePred(vraceni)) return vraceni;
  if (!vraceni) return 'vratit';
  if (balikNeseKus(z) && (cisloKusu(z) || podavaSeBalik(z, now))) return 'balik';
  return jeNaCeste(z) || z.zasilka_cislo.trim() ? 'odeslana' : null;
}

/**
 * Co brání vrátit zrušenou zakázku téže pletařce. Se závazným potvrzením ji dokončí, i když už nespolupracuje.
 * Bez něj by se z ní stala jen nabídka, za předaný kus ('predano') by odměnu nedostala. Schválená odměna
 * ('odmena') až nakonec: zrušení dokladu, který pletařka má, má smysl, jen když nic dalšího nebrání.
 */
function prekazkaNavratu(z, maVybranou) {
  if (UZAVRENE.includes(z.stav_poptavky)) return 'uzavrena';
  if (maVybranou) return 'vybrana';
  if (z.stav !== 'zrusena' || z.cena_prace === null) return 'stav';
  if (!z.potvrzeno_at && odvedla(z)) return 'predano';
  if (z.profil_smazan_at || (!z.potvrzeno_at && z.pletarka_stav !== 'spolupracuje')) return 'pletarka';
  return z.odmena?.stav === 'schvalena' ? 'odmena' : null;
}

/** Co o odměně slíbí e-mail po výměně, podle vyporadani().odmena. */
const SLIBIME = Object.freeze({
  cast: 'V e-mailu jí slíbíme část odměny podle toho, kolik má hotové, za dokončený kus celou.',
  cela: 'Kus už má upletený, v e-mailu jí slíbíme celou odměnu.',
  dohoda: 'V e-mailu bude, že odměna za hotovou část platí podle vaší domluvy. Domluvte se s ní dřív, než to potvrdíte.',
});

const duvodyVymeny = (z) => Object.fromEntries(Object.entries(DUVODY_VYMENY).filter(([kod]) => kod !== 'vzala-zpet' || !z.potvrzeno_at));

/**
 * Co jde udělat s výběrem, pro kartu poptávky. Čistá funkce nad řádkem
 * nactiZakazky(). Nikdy nejde vrátit i vyměnit najednou. Vrací
 *   akce     – 'vratit' | 'vymenit' | null (nejde ani jedno);
 *   proc     – věta, proč teď ani vyměnit nejde, když to jde napravit, jinak chybí;
 *   duvody   – nabídka důvodů { kód: text };
 *   varovani – věty, které má obsluha vidět, než akci potvrdí;
 *   varovaniDuvodu – { kód důvodu: věta }, co platí jen pro ten důvod.
 */
export function moznostiVyberu(z, { now = new Date() } = {}) {
  const nic = { duvody: {}, varovani: [], varovaniDuvodu: {} };
  const prekazka = prekazkaVymeny(z, now);
  if (prekazka === 'vratit') {
    return {
      ...nic, akce: 'vratit', duvody: DUVODY_VRACENI,
      varovani: z.nabidka_odeslana ? ['Nabídku má zákazník u sebe. Vyberte jinou pletařku dřív, než ji schválí.'] : [],
    };
  }
  if (prekazka === 'balik' && cisloKusu(z) && !prevzalDopravce(z)) return { ...nic, akce: null, proc: 'Pletařku teď nejde vyměnit ani jí kus vrátit k doplnění, balík už má číslo zásilky. Napřed zásilku zrušte v Zásilkovně, tlačítka se tu objeví, jakmile to nahlásí.' };
  if (prekazka) return { ...nic, akce: null };

  const konec = konecZakazky(z);
  const uNi = !konec.predano; // Po předání už po ní e-mail nic nechce.
  const varovani = [];
  if (uNi && maHotovyKus(konec)) varovani.push('Kus už má upletený. V e-mailu ji požádáme, ať ho i se zbytkem příze pošle nám.');
  else if (uNi && prizeOdesla(z)) varovani.push('Příze už k ní odešla. V e-mailu ji požádáme, ať ji pošle zpět.');
  else if (uNi && z.ma_stitek) varovani.push('K zakázce má vydaný štítek Zásilkovny. Jestli jste balík ještě nepodali, napřed štítek zrušte na kartě pletařky.');
  if (z.doruceni === 'prijemce') varovani.push('Balík s přízí je na jméno původní pletařky, přízi nové pošlete sami.');
  const smime = odstoupitOd(z);
  const brzy = smime !== null && smime > prazskeDatum(now);
  const duvody = duvodyVymeny(z);
  const varovaniDuvodu = {};
  // Totéž, z čeho vyjde e-mail i nárok na odměnu. Když už je o ní rozhodnuto, e-mail nic neslíbí.
  if ((konec.potvrzeno || konec.predano) && !z.odmena) {
    for (const duvod of Object.keys(duvody)) {
      const lhuta = duvod === 'neozyva' && konec.potvrzeno && brzy ? `Podle podmínek můžete odstoupit až od ${ceskeDatum(smime)}. ` : '';
      const veta = lhuta + (SLIBIME[vyporadani({ ...konec, duvod, poLhute: smime !== null && !brzy }).odmena] ?? '');
      if (veta) varovaniDuvodu[duvod] = veta;
    }
  }
  return { ...nic, akce: 'vymenit', duvody, varovani, varovaniDuvodu };
}

/** Jde zrušenou zakázku vrátit téže pletařce? `maVybranou`: je u poptávky někdo vybraný? */
export const lzeVratitZakazku = (z, maVybranou) => prekazkaNavratu(z, maVybranou) === null;

// ── Zápisy ─────────────────────────────────────────────────────

/**
 * Najde oslovení, zamkne poptávku, profily a oslovení (hlavička) a nad zakázkou
 * přečtenou pod zámkem spustí `prace(tx, z)`. Oslovení cizí poptávky nebo
 * e-shopu bez výrobních kroků je 'nenalezeno'.
 */
async function podZamkem(sql, { poptavkaId, osloveniId }, prace) {
  const oid = ciselneId(osloveniId);
  const [o] = oid ? await sql`SELECT poptavka_id FROM poptavky_pletarky WHERE id = ${oid}` : [];
  if (!o || (poptavkaId != null && o.poptavka_id !== String(poptavkaId))) return { chyba: 'nenalezeno' };
  return sql.begin(async (tx) => {
    if (!await zamkniPoptavku(tx, o.poptavka_id)) return { chyba: 'nenalezeno' };
    await tx`
      SELECT 1 FROM pletarky
       WHERE id IN (SELECT pletarka_id FROM poptavky_pletarky WHERE poptavka_id = ${o.poptavka_id})
       ORDER BY id FOR SHARE
    `;
    await tx`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${o.poptavka_id} ORDER BY id FOR UPDATE`;
    const [z] = await nactiZakazky(tx, { osloveniIds: [oid] });
    return z ? prace(tx, z) : { chyba: 'nenalezeno' };
  });
}

/**
 * Stav uzavřeného oslovení, které je zase otevřené: podle toho, jak pletařka
 * odpověděla. Která mezitím přestala spolupracovat, má zrušené. Alias `o` =
 * poptavky_pletarky, `p` = pletarky.
 */
const otevrenyStavSql = (sql) => sql`CASE
  WHEN p.stav <> 'spolupracuje' OR p.profil_smazan_at IS NOT NULL THEN 'zrusena'
  WHEN o.cena_prace IS NOT NULL THEN 'nabidla'
  WHEN o.odpoved_at IS NOT NULL THEN 'odmitla'
  ELSE 'odeslano' END`;

/**
 * Otevře oslovení, která výběr uzavřel. Volat před změnou řádku vybrané
 * (hlavička). Vrací [{ id, pletarka_id, stav }] v pořadí oslovení, v něm
 * odcházejí i zprávy.
 */
async function vratOstatni(tx, z, dnes) {
  return [...await tx`
    UPDATE poptavky_pletarky o
       SET stav = ${otevrenyStavSql(tx)}, rozhodnuto_at = NULL,
           plati_do = CASE WHEN o.cena_prace IS NOT NULL THEN ${pridejDny(dnes, -1)}::date END
      FROM pletarky p
     WHERE p.id = o.pletarka_id AND o.poptavka_id = ${z.poptavka_id} AND o.stav = 'nevybrana'
       AND o.rozhodnuto_at = (SELECT v.rozhodnuto_at FROM poptavky_pletarky v WHERE v.id = ${z.osloveni_id})
    RETURNING o.id, o.pletarka_id, o.stav
  `].sort((a, b) => Number(a.id) - Number(b.id));
}

/** „Zakázka je zase volná“ těm, které o ni můžou stát: nabídly, nebo ještě neodpověděly. */
const zpravyVolna = (ostatni) => ostatni.filter((r) => r.stav === 'nabidla' || r.stav === 'odeslano')
  .map((r) => ({ osloveniId: Number(r.id), pletarkaId: r.pletarka_id, druh: 'volna', ocekavany: r.stav, nabidla: r.stav === 'nabidla' }));

const male = (veta) => veta.charAt(0).toLowerCase() + veta.slice(1);
const oOstatnich = (ostatni) => (ostatni.length ? `, ostatních znovu otevřeno ${ostatni.length}` : '');

const NEPLATNY_DUVOD = Object.freeze({ chyba: 'neplatna-data', chyby: Object.freeze({ duvod: 'neplatne' }) });
const jeDuvod = (duvody, duvod) => typeof duvod === 'string' && Object.hasOwn(duvody, duvod);

/**
 * Obsluha vrátí výběr: poptávka zase nemá pletařku a vybrat jde kohokoli, kdo
 * nabídl. Vybraná omylem je zpátky mezi nabídkami a dostane omluvu. Ta, která
 * nabídku vzala zpět, má zakázku odmítnutou a nepíše se jí nic. Ostatní, které
 * výběr uzavřel, se otevřou a s `napsatOstatnim` se to dozvědí.
 *
 * Parametry: poptavkaId (karta: musí sedět), osloveniId (vybraná), duvod
 * (DUVODY_VRACENI), napsatOstatnim, uzivatelId, now a volby rozesliRozhodnuti()
 * (posli, znacka, log, odstupMs, cekej).
 *
 * Vrací { ok: true, otevreno (kolik ostatních), emaily: { odeslano, chyby } }, nebo
 * { chyba: 'nenalezeno' } | { chyba: 'neplatna-data', chyby: { duvod } }
 * | { chyba: 'bezi' } (závazné potvrzení se jí právě posílá)
 * | { chyba: 'konflikt', duvod: 'uzavrena' | 'bez-vyberu' | 'objednavka' | 'schvalena'
 * | 'vyroba' | 'stitek' | 'potvrzeno' }.
 */
export async function vratitVyber(sql, {
  poptavkaId = null, osloveniId, duvod, napsatOstatnim = false, uzivatelId = null, now = new Date(), log = null, ...volby
} = {}) {
  if (!jeDuvod(DUVODY_VRACENI, duvod)) return NEPLATNY_DUVOD;
  const krok = await podZamkem(sql, { poptavkaId, osloveniId }, async (tx, z) => {
    const prekazka = prekazkaVraceni(z);
    if (prekazka) return { chyba: 'konflikt', duvod: prekazka };
    if (await odesilaSePotvrzeni(tx, z.osloveni_id)) return { chyba: 'bezi' };
    const ostatni = await vratOstatni(tx, z, prazskeDatum(now));
    const fotky = await zacniZnovu(tx, z.osloveni_id);
    if (duvod === 'omyl') {
      await tx`
        UPDATE poptavky_pletarky o SET stav = ${otevrenyStavSql(tx)}, rozhodnuto_at = NULL, zivnost = NULL, potvrdit_samo = TRUE
          FROM pletarky p WHERE p.id = o.pletarka_id AND o.id = ${z.osloveni_id}
      `;
    } else {
      await tx`
        UPDATE poptavky_pletarky
           SET stav = 'odmitla', cena_prace = NULL, termin = NULL, plati_do = NULL, zprava = '', podminky_verze = NULL,
               odpoved_at = NOW(), rozhodnuto_at = NULL, zivnost = NULL
         WHERE id = ${z.osloveni_id}
      `;
    }
    await tx`UPDATE poptavky SET zhotovitel = '', modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${z.poptavka_id}`;
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', `Výběr pletařky vrácený: ${male(DUVODY_VRACENI[duvod])}${oOstatnich(ostatni)}`,
      { akce: 'vraceni', duvod, pletarka_ids: [z.pletarka_id], otevreno: ostatni.length }, uzivatelId);
    return { z, ostatni, fotky };
  });
  if (krok.chyba) return krok;

  const { z, ostatni, fotky } = krok;
  for (const soubor of fotky) await deleteAttachment(soubor);
  log?.info?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, duvod, otevreno: ostatni.length, userId: uzivatelId }, 'Výběr pletařky vrácený');
  const emaily = await rozesliRozhodnuti(sql, z.poptavka_id, [
    // Dokud ji nebo jinou zase nevybrali, neplatí „zatím ji nemá nikdo“.
    ...(duvod === 'omyl' ? [{
      osloveniId: z.osloveni_id, pletarkaId: z.pletarka_id, druh: 'omylem', ocekavany: ['odeslano', 'nabidla', 'odmitla', 'zrusena'],
    }] : []),
    ...(napsatOstatnim === true ? zpravyVolna(ostatni) : []),
  ], { ...volby, log, uzivatelId });
  return { ok: true, otevreno: ostatni.length, emaily };
}

/**
 * Obsluha vymění pletařku u zakázky, u které už výběr vrátit nejde. Původní
 * oslovení je zrušené s důvodem, závazné potvrzení i domluvené změny u něj
 * zůstanou. Poptávka, u které už šla příze nebo je kus hotový, se vrátí na
 * Objednaná, ať nová pletařka začne od příze. Vybrat ji jde hned potom.
 * Původní dostane e-mail, co s odměnou a s přízí, ostatní jen s `napsatOstatnim`.
 *
 * Parametry jako vratitVyber(), duvod z DUVODY_VYMENY ('vzala-zpet' jen bez
 * závazného potvrzení).
 *
 * Vrací { ok: true, otevreno, emaily }, nebo { chyba: 'nenalezeno' }
 * | { chyba: 'neplatna-data', chyby: { duvod } } | { chyba: 'bezi' } (závazné
 * potvrzení se jí právě posílá) | { chyba: 'konflikt', duvod: 'uzavrena'
 * | 'bez-vyberu' | 'vratit' (jde vrátit výběr) | 'balik' | 'odeslana' }.
 */
export async function vymenitPletarku(sql, {
  poptavkaId = null, osloveniId, duvod, napsatOstatnim = false, uzivatelId = null, now = new Date(), log = null, ...volby
} = {}) {
  const krok = await podZamkem(sql, { poptavkaId, osloveniId }, async (tx, z) => {
    const prekazka = prekazkaVymeny(z, now);
    if (prekazka) return { chyba: 'konflikt', duvod: prekazka };
    if (!jeDuvod(duvodyVymeny(z), duvod)) return NEPLATNY_DUVOD;
    if (await odesilaSePotvrzeni(tx, z.osloveni_id)) return { chyba: 'bezi' };
    const ostatni = await vratOstatni(tx, z, prazskeDatum(now));
    await tx`
      UPDATE poptavky_pletarky SET stav = 'zrusena', duvod_zruseni = ${duvod}, rozhodnuto_at = NOW() WHERE id = ${z.osloveni_id}
    `;
    const stav = VYROBNI_STAVY.has(z.stav_poptavky) ? 'objednana' : z.stav_poptavky;
    await tx`UPDATE poptavky SET zhotovitel = '', stav = ${stav}, modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${z.poptavka_id}`;
    if (stav !== z.stav_poptavky) {
      await zapisUdalost(tx, z.poptavka_id, 'stav', `Stav: ${popisStavu(z.stav_poptavky)} → ${popisStavu(stav)}`,
        { z: z.stav_poptavky, na: stav }, uzivatelId);
    }
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', `Pletařka vyměněná: ${male(DUVODY_VYMENY[duvod])}${oOstatnich(ostatni)}`,
      { akce: 'vymena', duvod, pletarka_ids: [z.pletarka_id], otevreno: ostatni.length }, uzivatelId);
    // Až po změně: jestli jí odešla příze, se pozná i podle stavu, ze kterého se poptávka vrátila.
    const [po] = await nactiZakazky(tx, { osloveniIds: [z.osloveni_id] });
    return { z, ostatni, konec: konecZakazky(po) };
  });
  if (krok.chyba) return krok;

  const { z, ostatni, konec } = krok;
  log?.info?.({
    poptavka: z.poptavka_id, osloveni: z.osloveni_id, duvod, potvrzeno: konec.potvrzeno, otevreno: ostatni.length, userId: uzivatelId,
  }, 'Pletařka vyměněná');
  const emaily = await rozesliRozhodnuti(sql, z.poptavka_id, [
    {
      osloveniId: z.osloveni_id, pletarkaId: z.pletarka_id, druh: 'vymenena', ocekavany: 'zrusena', ...konec,
      ...(z.odmena ? { maOdmenu: true } : {}),
      // Od smlouvy se odstupuje podle znění, kterým se řídí, ne podle dnešního.
      podminkyOdkaz: z.potvrzeni?.podminkyOdkaz ?? '',
    },
    ...(napsatOstatnim === true ? zpravyVolna(ostatni) : []),
  ], { ...volby, log, uzivatelId });
  return { ok: true, otevreno: ostatni.length, emaily };
}

/**
 * Obsluha vrátí zrušenou zakázku téže pletařce, když je poptávka otevřená
 * a nikdo není vybraný.
 *
 * Se závazným potvrzením je zase vybraná, smlouva platí beze změny a přijde jí
 * „Zakázka pokračuje“. Po výměně se vrátí i stav poptávky, když přízi pořád má.
 * Oslovení, která mezitím čekala, jsou nevybraná jako po výběru, a to všechna ve
 * stejném čase: jinak by je další výměna nenašla.
 * Bez potvrzení je zpátky mezi nabídkami, vybere se znovu, nic se neposílá a co
 * k zakázce zapsala nebo vyfotila, se zahodí (zacniZnovu). Příze, kterou mezitím
 * vrátila, u ní už není.
 * Když u zakázky bylo rozhodnuto, že za ni nic nedostane, přestane to platit.
 *
 * Parametry: poptavkaId (karta: musí sedět), osloveniId, uzivatelId, now
 * a volby rozesliRozhodnuti().
 *
 * Vrací { ok: true, vybrana, emaily }, nebo { chyba: 'nenalezeno' } | { chyba: 'bezi' }
 * | { chyba: 'konflikt', duvod: 'uzavrena' | 'vybrana' | 'stav' | 'predano' | 'pletarka'
 * | 'odmena' (už schválená) }.
 */
export async function vratitZakazku(sql, { poptavkaId = null, osloveniId, uzivatelId = null, now = new Date(), log = null, ...volby } = {}) {
  const krok = await podZamkem(sql, { poptavkaId, osloveniId }, async (tx, z) => {
    const ostatni = await tx`SELECT id, pletarka_id, stav FROM poptavky_pletarky WHERE poptavka_id = ${z.poptavka_id} AND id <> ${z.osloveni_id} ORDER BY id`;
    const prekazka = prekazkaNavratu(z, ostatni.some((r) => r.stav === 'vybrana'));
    if (prekazka) return { chyba: 'konflikt', duvod: prekazka };
    if (await odesilaSePotvrzeni(tx, z.osloveni_id)) return { chyba: 'bezi' };

    const vybrana = z.potvrzeno_at !== null;
    let fotky = [];
    if (vybrana) {
      await tx`
        UPDATE poptavky_pletarky SET stav = 'nevybrana', rozhodnuto_at = NOW()
         WHERE poptavka_id = ${z.poptavka_id} AND id <> ${z.osloveni_id} AND stav IN ('odeslano', 'nabidla', 'nevybrana')
      `;
      // Výměna vrátila poptávku na Objednaná. Příze zůstala u ní, takže je zase tam, kde byla.
      const stav = z.duvod_zruseni && z.stav_poptavky === 'objednana' && !z.prize_zpet_at && VYROBNI_STAVY.has(z.stav_pred)
        ? z.stav_pred : z.stav_poptavky;
      await tx`
        UPDATE poptavky SET zhotovitel = ${await jmenoPletarky(tx, z.pletarka_id)}, stav = ${stav}, modified_by = ${uzivatelId}, modified_at = NOW()
         WHERE id = ${z.poptavka_id}
      `;
      if (stav !== z.stav_poptavky) {
        await zapisUdalost(tx, z.poptavka_id, 'stav', `Stav: ${popisStavu(z.stav_poptavky)} → ${popisStavu(stav)}`,
          { z: z.stav_poptavky, na: stav }, uzivatelId);
      }
    } else fotky = await zacniZnovu(tx, z.osloveni_id);
    await tx`
      UPDATE poptavky_pletarky
         SET stav = ${vybrana ? 'vybrana' : 'nabidla'}, duvod_zruseni = '', rozhodnuto_at = ${vybrana ? tx`NOW()` : null},
             zivnost = ${vybrana ? tx`zivnost` : null}, potvrdit_samo = TRUE,
             prize_prijata_dne = CASE WHEN prize_zpet_at IS NULL THEN prize_prijata_dne END, prize_zpet_at = NULL
       WHERE id = ${z.osloveni_id}
    `;
    await zakazkaPokracuje(tx, z, { uzivatelId, now });
    await zapisUdalost(tx, z.poptavka_id, 'pletarky',
      `Zakázka vrácená téže pletařce, ${vybrana ? 'platí dál závazné potvrzení' : 'zase čeká její nabídka'}${fotky.length ? `, smazané fotky kusu: ${fotky.length}` : ''}`,
      { akce: 'navrat', pletarka_ids: [z.pletarka_id], potvrzeno: vybrana }, uzivatelId);
    return { z, vybrana, fotky, cekaly: ostatni.filter((r) => r.stav === 'odeslano' || r.stav === 'nabidla') };
  });
  if (krok.chyba) return krok;

  const { z, vybrana, cekaly } = krok;
  for (const soubor of krok.fotky) await deleteAttachment(soubor);
  log?.info?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, vybrana, userId: uzivatelId }, 'Zakázka vrácená téže pletařce');
  const emaily = await rozesliRozhodnuti(sql, z.poptavka_id, vybrana ? [
    { osloveniId: z.osloveni_id, pletarkaId: z.pletarka_id, druh: 'pokracuje', ocekavany: 'vybrana' },
    ...cekaly.map((r) => ({ osloveniId: Number(r.id), pletarkaId: r.pletarka_id, druh: 'nevybrana', ocekavany: 'nevybrana' })),
  ] : [], { ...volby, log, uzivatelId });
  return { ok: true, vybrana, emaily };
}

/**
 * Příze od pletařky, která už zakázku nemá, je zpátky u nás („Příze je
 * zpátky“). Jde i u uzavřené poptávky. Druhé klepnutí nic nemění.
 *
 * Vrací { ok: true, bezeZmeny } | { chyba: 'nenalezeno' }
 * | { chyba: 'konflikt', duvod: 'prize' } (žádná se od ní nečeká).
 */
export async function prizeJeZpatky(sql, { poptavkaId = null, osloveniId, uzivatelId = null, log = null } = {}) {
  const krok = await podZamkem(sql, { poptavkaId, osloveniId }, async (tx, z) => {
    if (z.prize_zpet_at) return { z, bezeZmeny: true };
    if (!cekaSeNaPrizi(z)) return { chyba: 'konflikt', duvod: 'prize' };
    await tx`UPDATE poptavky_pletarky SET prize_zpet_at = NOW() WHERE id = ${z.osloveni_id}`;
    if (z.profil_smazan_at) {
      // Až tady: ten modul bere důvody výměny odsud.
      const { doplnSmlouvu } = await import('./pletarky-archiv.js');
      await doplnSmlouvu(tx, z.osloveni_id);
    }
    await zapisUdalost(tx, z.poptavka_id, 'pletarky', 'Příze od pletařky je zpátky',
      { akce: 'prize-zpet', pletarka_ids: [z.pletarka_id] }, uzivatelId);
    return { z, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  log?.info?.({ poptavka: krok.z.poptavka_id, osloveni: krok.z.osloveni_id, bezeZmeny: krok.bezeZmeny, userId: uzivatelId }, 'Příze od pletařky je zpátky');
  return { ok: true, bezeZmeny: krok.bezeZmeny };
}
