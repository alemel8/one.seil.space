// Výběr stavu přijaté objednávky v záhlaví detailu.
//
// Požadavek majitele 16. 12. 2026: změna stavu v záhlaví a po výběru
// potvrzovací okno One SEIL (public/js/potvrzeni.js, select
// data-potvrdit-zmenu). Každá volba nese vlastní otázku a ta říká jen to,
// co přepnutí opravdu udělá:
//
//   Vyřízena    vyridObjednavku (src/vyrizeni-objednavky.js): s fakturou jen
//               stav; jinak podání balíku (bez čísla zásilky, karta i bez
//               potvrzené platby), faktura a e-mail s ní; převod bez
//               zaplacené zálohovky nepustí. Balík nežádá po nejistém
//               výsledku (podá ho jen ikona) ani 5 minut po žádosti bez
//               odpovědi: e-mail pak odejde bez čísla zásilky. Co vyřízení
//               s balíkem udělá, říká stavBalikuProDetail (`priVyrizeni`).
//   Stornována  POST /stav (src/routes/toneracek.js): jen stav a e-mail
//               o stornu, když je zaškrtnutý a objednávka má e-mail.
//               Poptávku ani pletařku, která podle ní plete, nezruší
//   Přijata     jen stav, zákazníkovi nic
//
// Dopad na expedici do skladu (podminka v src/expedice.js, stav po přepnutí
// z stavSkladuPoZmene) jen u e-shopu s adresou skladu. Dílna a ostatní
// e-shopy bez skladu do skladu nic neposílají, otázka o skladu mlčí. Po
// nejistém výsledku balíku expedice balík nepodá a objednávku zadrží, takže
// věty o skladu nic neslibují (stavSkladuPoZmene to nevidí, je to jen SQL
// podmínka zaplacení). Rada po nejistém výsledku je táž jako všude jinde
// (radaPoNejistem ze src/expedice.js, jen text bez databáze).
// Čistý modul bez databáze, data dodá routa detailu.

import { ceskeDatum, prazskeDatum, prazskyCas } from './prazsky-cas.js';
import { SKLAD_PO_NEJISTEM } from './stav-skladu.js';
import { radaPoNejistem } from './expedice.js';

const VYRIZENA = 'Vyřízena';
const STORNOVANA = 'Stornována';
const PRIJATA = 'Přijata';
const NEZDARILA = 'Platba se nezdařila';

/** Stavy skladu, ze kterých objednávka jde do skladu (STAVY_K_ODESLANI v src/stav-skladu.js). */
const DO_SKLADU = new Set(['ceka', 'blokovano']);

/** Popisek vypnuté volby Vyřízena u nezaplaceného převodu. */
export const VYRIZENA_CEKA_NA_PLATBU = 'Vyřízena (čeká na platbu)';

/** Zaškrtávátko formuláře, které okno ukáže u storna (POST /stav čte send_email). */
export const VOLBA_EMAILU_STORNA = 'send_email';
/** Zaškrtávátko dobropisu při stornu objednávky s fakturou (src/dobropisy.js). */
export const VOLBA_DOBROPISU = 'dobropis';

const text = (v) => String(v ?? '').trim();
const spoj = (vety) => vety.filter(Boolean).join(' ');

/** Pražský čas okamžiku jako „9:46“, neplatný nebo chybějící ''. */
function hodinaMinuta(okamzik) {
  const d = okamzik instanceof Date ? okamzik : new Date(okamzik ?? NaN);
  if (Number.isNaN(d.getTime())) return '';
  const { hodina, minuta } = prazskyCas(d);
  return `${hodina}:${String(minuta).padStart(2, '0')}`;
}

/**
 * Po nejistém výsledku podání (podani_baliku.kod 'nejiste', stavBalikuProDetail
 * ho nese v `posledni`): zásilka mohla v Zásilkovně vzniknout a znovu balík
 * podá jen ikona. Se štítkem je `posledni.kod` prázdný.
 */
const nejistyBalik = (balik) => balik?.posledni?.kod === 'nejiste';

/** Věty okna Vyřízena po nejistém výsledku: vyřízení balík nepodá (provedPodani). */
const VYRIZENI_PO_NEJISTEM = 'Balík se nepodá: web e-shopu ho minule nepotvrdil a zásilka mohla v Zásilkovně vzniknout.'
  + ' Vystaví se faktura a zákazník ji dostane e-mailem bez sledovacího čísla zásilky.';

/**
 * Rada po VYRIZENI_PO_NEJISTEM: táž jako řádek Balík a hlášky
 * (radaPoNejistem, rozhodnutí majitele 16. 12. 2026 „Nic samo, jen
 * ikonou“), jen kdy ikonou podat, se řídí ikonou v záhlaví. Když ikona jde
 * použít (`balik.stav` 'podat'), nejdřív Zpět a balík podat ikonou. Jinak je
 * šedá jen u karty bez potvrzené platby (překážka 'nezaplaceno', vyřízení ji
 * nemá): ikona pak balík podá až po vyřízení, Vyřízena se u karty počítá
 * jako zaplacená (prekazkaBalikuSql).
 */
const RADA_PO_NEJISTEM = `Zkontrolujte Zásilkovnu: ${radaPoNejistem(' v záhlaví')}.`;
const PO_NEJISTEM_IKONOU = `Nejdřív zvolte Zpět a zkontrolujte Zásilkovnu: ${radaPoNejistem(' v záhlaví')}.`;
const PO_NEJISTEM_PO_VYRIZENI = `${RADA_PO_NEJISTEM} Ikonou balík podáte až po vyřízení (teď je ikona vypnutá).`;


/** Převod bez zaplacené zálohovky a bez faktury: vyřízení ho odmítne (proforma-nezaplacena). */
export function cekaNaPlatbu(order, { invoice = null, proforma = null } = {}) {
  return order?.payment_method === 'Bankovní převod' && !invoice && proforma?.status !== 'Zaplacena';
}

/**
 * Věta o expedici do skladu po přepnutí na `cil`, jen u e-shopu se skladem.
 * Do skladu jde objednávka ve stavu Čeká na expedici nebo Nešlo do skladu
 * (podminkaKExpedici, tlačítko Odeslat do skladu); zadrženou zkusí další běh
 * znovu, ale může ji zadržet zase, proto u ní slib jen pokusu. Po nejistém
 * výsledku balíku (`nejisty`) ji expedice ani ruční odeslání bez čísla
 * zásilky nepošle: místo slibu věta, že čeká na ikonu.
 */
function vetaSkladu(cil, { order, maSklad, skladPo, kadence, nejisty = false }) {
  if (!maSklad) return '';
  if (cil === STORNOVANA && order.warehouse_sent_at) {
    return `Sklad ji dostal ${ceskeDatum(prazskeDatum(order.warehouse_sent_at))}, storno mu dejte vědět sami.`;
  }
  if (!skladPo || !Object.hasOwn(skladPo, cil)) return '';
  const ted = DO_SKLADU.has(order.sklad_stav);
  const po = DO_SKLADU.has(skladPo[cil]);
  if (ted && po) return cil === VYRIZENA ? (nejisty ? SKLAD_PO_NEJISTEM : 'Vyřízení ji z expedice do skladu nevyřadí.') : '';
  if (ted) return cil === STORNOVANA ? 'Do skladu už nepůjde.' : 'Do skladu pak nepůjde.';
  if (po && nejisty) return SKLAD_PO_NEJISTEM;
  if (po && !kadence?.pristi) return 'Do skladu ji pak půjde poslat ručně, automat neposílá.';
  if (po && skladPo[cil] === 'blokovano') return `Příští expedice (${kadence.pristi}) ji zkusí poslat znovu, minule ji zadržela.`;
  if (po) return `Do skladu pak půjde v příští expedici (${kadence.pristi}).`;
  return '';
}

/**
 * Vysvětlení k Vyřízena (bez nadpisu). Balík podle `balik.priVyrizeni`
 * (stavBalikuProDetail: totéž pořadí podmínek jako provedPodani se zdrojem
 * 'vyrizeni'), ne podle ikony: kartu bez potvrzené platby vyřízení podá,
 * po nejistém výsledku a do `cekaDo` po žádosti bez odpovědi ne. Jen rada po
 * nejistém výsledku, kdy podat balík ikonou, se řídí ikonou (`balik.stav`).
 */
function otazkaVyrizeni(order, { invoice, balik, bezZbozi }) {
  if (invoice) return `Faktura ${invoice.number} už existuje, nová nevznikne a zákazníkovi se nic nepošle.`;
  const vety = [];
  const tracking = text(order.tracking_number);
  const priVyrizeni = text(balik?.priVyrizeni);
  const podaBalik = Boolean(text(order.email)) && !tracking && !bezZbozi && priVyrizeni === 'podat';
  if (!text(order.email)) {
    vety.push('Vystaví se faktura. Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
  } else if (tracking) {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem se sledovacím číslem zásilky.');
  } else if (bezZbozi) {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem.');
  } else if (podaBalik) {
    vety.push('Nejdřív se přes web e-shopu podá balík do Zásilkovny, pak se vystaví faktura a zákazník ji dostane'
      + ' e-mailem se sledovacím číslem. Když se balík nepodá, e-mail odejde bez něj.');
  } else if (priVyrizeni === 'nejiste') {
    vety.push(VYRIZENI_PO_NEJISTEM, balik?.stav === 'podat' ? PO_NEJISTEM_IKONOU : PO_NEJISTEM_PO_VYRIZENI);
  } else if (priVyrizeni === 'probiha') {
    const doKdy = hodinaMinuta(balik?.cekaDo);
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem. Předchozí žádost o balík ještě nemá odpověď'
      + ` a vyřízení ho${doKdy ? ` do ${doKdy}` : ''} znovu nepodá: když číslo zásilky mezitím nedorazí, e-mail odejde bez něj.`);
  } else {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.');
  }
  // uhradaFakturyObjednavky (src/danovy-doklad.js): dobírka nezaplacená, karta vždy zaplacená.
  // Balík vyřízení u karty podá i bez potvrzené platby (prekazkaBalikuSql s `vyrizeni`).
  if (order.payment_method === 'Dobírka') vety.push('Faktura bude nezaplacená, zákazník platí při převzetí.');
  if (order.payment_method === 'Platba kartou' && !order.paid_at && !['Zaplaceno', VYRIZENA].includes(order.status)) {
    const platba = order.status === NEZDARILA ? 'Platba kartou se nezdařila' : 'Platba kartou zatím není potvrzená';
    vety.push(podaBalik
      ? `${platba}, balík se přesto podá a faktura se vystaví jako zaplacená.`
      : `${platba}, faktura se přesto vystaví jako zaplacená.`);
  }
  return spoj(vety);
}

/**
 * Zakázku z poptávky už má pletařka a storno objednávky ji nezastaví: věta do
 * okna Stornována a po stornu na detail. `cislo` poptávky jen pro toho, kdo ji
 * vidí, `upleteno` = kus už je hotový, takže dál neplete.
 */
export const vetaZrusteIPoptavku = (cislo = '', { upleteno = false } = {}) =>
  `Zrušte i poptávku${cislo && ` ${cislo}`}${upleteno ? '' : ', jinak pletařka plete dál'}.`;

/** Vysvětlení ke Stornována (bez nadpisu a bez e-mailu, ten je zaškrtávátko v okně). */
function otazkaStorna(order, { invoice, balik, sledovani, nakupy, dobropis, poptavka }) {
  const vety = [];
  if (!text(order.email)) vety.push('Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
  // Storno s fakturou nabídne dobropis na zbytek faktury (zaškrtávátko v okně,
  // rozhodnutí majitele 17. 12. 2026, src/dobropisy.js).
  if (invoice && dobropis) {
    vety.push(`Faktura ${invoice.number} zůstane, storno ji samo nezruší. Zaškrtnutý dobropis ji opraví`
      + ` a po uložení se otevře s postupem vrácení peněz${text(order.email) ? ', s odesláním e-mailu ho zákazník dostane hned' : ''}.`
      + ' Jen část vrátíte dobropisem z detailu faktury.');
  } else if (dobropis?.kPlatbe) {
    // Zaplaceno předem, faktura ještě není (src/doklad-k-platbe.js).
    vety.push('Objednávka je zaplacená a nemá fakturu. Zaškrtnutá volba vystaví daňový doklad k přijaté platbě a hned dobropis,'
      + ' DPH se tak vyrovná. Peníze pak vraťte zákazníkovi, postup se otevře po uložení.');
  } else if (invoice) vety.push(`Faktura ${invoice.number} zůstane, storno ji nezruší.`);
  const zasilka = (balik?.stav === 'stitek' && balik.zobrazeni) || text(order.tracking_number);
  if (zasilka) vety.push(`Zásilku ${zasilka} storno v One SEIL nezruší.`);
  // Bez čísla zásilky po nejistém výsledku nebo žádosti bez odpovědi mohla
  // zásilka vzniknout. Z rady radaPoNejistem platí jen zrušení vzniklé
  // zásilky (jako DUVODY_KRATCE): stornované objednávce se balík nepodává.
  // Po stornu to při téže podmínce řekne řádek Balík (UPOZORNENI_STORNO_NEJISTE).
  else if (nejistyBalik(balik) || balik?.posledni?.kod === 'bez-odpovedi') {
    vety.push('Zásilka mohla v Zásilkovně vzniknout (poslední podání balíku nemá jistý výsledek) a storno v One SEIL ji nezruší:'
      + ' zkontrolujte Zásilkovnu a vzniklou zásilku zrušte.');
  }
  // Zakázka na míru se vyřídí sama taky, zásilku ale ještě mít nemusí.
  if (sledovani?.ceka && order.tracking_number) vety.push('Po převzetí zásilky se už sama nevyřídí.');
  const otevrene = (Array.isArray(nakupy) ? nakupy : []).filter((n) => n?.otevrena).map((n) => n.cislo);
  if (otevrene.length) {
    vety.push(otevrene.length === 1
      ? `Vydaná objednávka ${otevrene[0]} u dodavatele zůstane.`
      : `Vydané objednávky ${otevrene.join(', ')} u dodavatele zůstanou.`);
  }
  if (poptavka) vety.push(vetaZrusteIPoptavku(poptavka.cislo, poptavka));
  return spoj(vety);
}

/**
 * Vysvětlení k Přijata (bez nadpisu). Karta bez čísla zásilky: expedice do
 * skladu (podminka v src/expedice.js) ji bere jako zaplacenou jen ve stavu
 * Zaplaceno nebo Vyřízena, podání balíku (prekazkaBalikuSql) i s paid_at
 * (platbu ohlásil web ze Stripe). Po přepnutí na Přijata tedy expedice
 * zaplacenou nevezme (jen u e-shopu se skladem, jinde expedice není)
 * a balík jen bez paid_at. Zaplacená karta vrácená ze storna na tom je
 * stejně.
 */
function otazkaPrijeti(order, { invoice, maSklad }) {
  const vety = [invoice ? `Faktura ${invoice.number} zůstane a zákazníkovi se nic nepošle.` : 'Zákazníkovi se nic nepošle.'];
  const zaplacena = ['Zaplaceno', VYRIZENA].includes(order.status);
  if (order.payment_method === 'Platba kartou' && !text(order.tracking_number)) {
    const expedice = maSklad && (zaplacena || Boolean(order.paid_at));
    const balik = zaplacena && !order.paid_at;
    if (expedice && balik) vety.push('Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená.');
    else if (expedice) vety.push('Platba kartou se pak pro expedici do skladu nepočítá jako zaplacená, pro podání balíku ano.');
    else if (balik) vety.push('Platba kartou se pak pro podání balíku nepočítá jako zaplacená.');
  }
  return spoj(vety);
}

/**
 * Volby výběru stavu v záhlaví detailu. Vrací pole
 * { hodnota, popisek, vybrana, vypnuta, otazka, nadpis, ano, nebezpecne, volba }
 * v pořadí výběru:
 *   - stav mimo `stavy` (Zaplaceno, Čeká na platbu … z e-shopu, prázdný)
 *     první, vybraný a vypnutý (formulář ho neodešle);
 *   - `stavy` v jejich pořadí, dnešní vybraný bez otázky;
 *   - Vyřízena u převodu bez zaplacené zálohovky a bez faktury vypnutá
 *     s popiskem „Vyřízena (čeká na platbu)“, routa ji i tak odmítne.
 * `otazka` je vysvětlení pod nadpisem okna (smí být prázdné), `volba` jméno
 * zaškrtávátka e-mailu o stornu ve formuláři, jinak ''. Storno má navíc
 * `volbyOkna`: jména zaškrtávátek, která okno ukáže (e-mail a dobropis,
 * oddělená mezerou, data-potvrdit-volba).
 *
 *   order      řádek objednávky se `sklad_stav` (objednavkySeStavemSkladu)
 *   stavy      stavy, na které jde přepnout (ORDER_STATUSES)
 *   invoice    vydaná faktura { number } nebo null (táž jako vyřízení)
 *   proforma   zálohová faktura { status } nebo null (táž jako vyřízení)
 *   balik      stavBalikuProDetail: { stav, zobrazeni, priVyrizeni, cekaDo,
 *              posledni } (posledni.kod 'nejiste' = nejistý výsledek podání)
 *   bezZbozi   objednávka bez řádku zboží (jen práce a doprava)
 *   maSklad    e-shop má adresu skladu (shops.warehouse_email)
 *   skladPo    { [stav]: sklad_stav } po přepnutí (stavSkladuPoZmene)
 *   kadence    { pristi } příští automatická expedice, bez automatu bez ní
 *   sledovani  { ceka } automat objednávku vyřídí po převzetí zásilky
 *   nakupy     vydané objednávky zboží k objednávce ({ cislo, otevrena })
 *   dobropis   storno nabídne dobropis na zbytek faktury (dobropisovatelnaFaktura
 *              se zbývající částkou), jinak null
 *   poptavka   { cislo } otevřené poptávky s vybranou pletařkou ('' = uživatel ji
 *              nevidí), jinak null
 */
export function volbyStavu(order, {
  stavy = [PRIJATA, VYRIZENA, STORNOVANA], invoice = null, proforma = null, balik = null, bezZbozi = false,
  maSklad = false, skladPo = {}, kadence = null, sledovani = null, nakupy = [], dobropis = null, poptavka = null,
} = {}) {
  const ted = text(order?.status);
  const cislo = `#${order?.order_number ?? ''}`;
  const volby = [];
  const prazdna = { otazka: '', nadpis: '', ano: '', nebezpecne: false, volba: '' };
  const nejisty = !text(order?.tracking_number) && nejistyBalik(balik);

  if (!stavy.includes(ted)) {
    volby.push({ hodnota: ted, popisek: ted || 'Bez stavu', vybrana: true, vypnuta: true, ...prazdna });
  }

  for (const s of stavy) {
    if (s === ted) {
      // Převod ve stavu Přijata se jmenuje jako v přehledu (Čeká na platbu, Zaplaceno;
      // src/stav-prehledu.js), hodnota zůstává uložený stav.
      volby.push({ hodnota: s, popisek: text(order.stav_prehledu) || s, vybrana: true, vypnuta: false, ...prazdna });
      continue;
    }
    const sklad = vetaSkladu(s, { order, maSklad, skladPo, kadence, nejisty });
    if (s === VYRIZENA) {
      if (cekaNaPlatbu(order, { invoice, proforma })) {
        volby.push({ hodnota: s, popisek: VYRIZENA_CEKA_NA_PLATBU, vybrana: false, vypnuta: true, ...prazdna });
        continue;
      }
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: spoj([otazkaVyrizeni(order, { invoice, balik, bezZbozi }), sklad]),
        nadpis: `Vyřídit objednávku ${cislo}?`, ano: 'Vyřídit', nebezpecne: false, volba: '',
      });
    } else if (s === STORNOVANA) {
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: spoj([otazkaStorna(order, { invoice, balik, sledovani, nakupy, dobropis, poptavka }), sklad]),
        nadpis: `Stornovat objednávku ${cislo}?`, ano: 'Stornovat', nebezpecne: true,
        volba: text(order.email) ? VOLBA_EMAILU_STORNA : '',
        // Zaškrtávátka okna (data-potvrdit-volba): e-mail o stornu a dobropis.
        volbyOkna: [text(order.email) ? VOLBA_EMAILU_STORNA : '', (invoice && dobropis) || dobropis?.kPlatbe ? VOLBA_DOBROPISU : ''].filter(Boolean).join(' '),
      });
    } else if (s === PRIJATA) {
      const vratit = [VYRIZENA, STORNOVANA].includes(ted);
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: spoj([otazkaPrijeti(order, { invoice, maSklad }), sklad]),
        nadpis: vratit ? `Vrátit objednávku ${cislo} do stavu Přijata?` : `Přepnout objednávku ${cislo} na Přijata?`,
        ano: vratit ? 'Vrátit' : 'Přepnout', nebezpecne: false, volba: '',
      });
    } else {
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: sklad, nadpis: `Změnit stav objednávky ${cislo} na ${s}?`, ano: 'Změnit stav', nebezpecne: false, volba: '',
      });
    }
  }
  return volby;
}
