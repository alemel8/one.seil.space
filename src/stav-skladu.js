// Stav skladu přijaté objednávky řečí obsluhy: ikona a tooltip ve sloupci
// Sklad seznamu objednávek, řádek Sklad na detailu, čipy a volby filtru nad
// seznamem a značky na dlaždicích e-shopů. Jediné místo, kde se stav ukazuje:
// seznam i detail berou ikony, barvy a texty odsud.
//
// Hodnotu `sklad_stav` počítá SQL (stavZPodminky v src/expedice.js), tady je
// jen to, jak ji ukázat. Čistý modul bez databáze a e-mailu; šablony ho
// dostávají z routy jako local `stavSkladu` (src/routes/toneracek.js).
//
// Stavy (rozhodnutí majitele 16. 12. 2026: Dílna Vlněnka už nic do skladu
// neposílá, zboží objedná vydanou objednávkou a po Dorazilo odešle sama):
//
//   k_objednani  e-shop bez skladu: zaplaceno, zboží je potřeba objednat u dodavatele
//   objednano    e-shop s vypnutým přepínačem Objednávka u dodavatele (s adresou
//                skladu i bez ní): objednávka je v otevřené vydané objednávce
//                zboží (Rozpracovaná, Objednaná), čeká na zboží od dodavatele
//   naskladneno  e-shop bez skladu: vydaná objednávka je Dodaná, nebo Objednat
//                u dodavatele zjistilo, že je zboží skladem (`skladem_at`);
//                odeslat zákazníkovi, u zakázky na míru příze jde pletařce
//                (`na_miru`, doplní routa z nabídky objednávky)
//   ceka         zaplaceno, čeká na expedici do skladu (automat nebo ručně);
//                po nejistém výsledku balíku (`balik_nejisty`) ale nepůjde,
//                dokud balík nepodá ikona
//   blokovano    expedice objednávku zadržela (warehouse_hold_reason; text
//                důvodu podle duvod_skladu, viz textDuvoduSkladu)
//   odeslano     sklad objednávku dostal (warehouse_sent_at)
//   vyrizeno     e-shop bez skladu: objednávka je Vyřízená
//   neplati      do skladu nepatří: nezaplacená, stornovaná, bez zboží (zakázku
//                na míru vyřídí sledování zásilek, `nese_kus` z routy),
//                zaplacená přijatá před začátkem expedice (`pred_spustenim`)
//
// E-shop bez skladu = nemá adresu skladu a jeho sklad není dodavatel
// (Dílna, Osami, ISVANA), nikdy nemá ceka ani blokovano. Toneráček (sklad je
// dodavatel TOP) má stavy beze změny. Řádek objednávky to nese jako
// `bez_skladu` (bezSkladuSql v src/expedice.js); texty mimo stavy skladu
// (neplati) u něj sklad nezmiňují (popisMimoSkladu).

/** Ikony z lucide (stroke, 24 × 24); dnešní tři zůstaly. */
const IKONY = Object.freeze({
  // clipboard-list
  k_objednani: '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  // truck
  objednano: '<path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/>',
  // package-check
  naskladneno: '<path d="m16 16 2 2 4-4"/><path d="M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14"/><path d="m7.5 4.27 9 5.15"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" x2="12" y1="22" y2="12"/>',
  ceka: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  blokovano: '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  odeslano: '<circle cx="12" cy="12" r="10"/><polyline points="16 10 11 15 8 12"/>',
  // circle-check
  vyrizeno: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
});

/**
 * Stavy v pořadí, ve kterém jdou čipy, volby filtru i značky dlaždic: tón
 * (barva ikony, čipu a značky), popisek volby filtru a text čipu za počtem.
 * Bez popisku filtru se stav ve výběru nenabízí, bez čipu nemá čip ani značku.
 */
const DEFINICE = Object.freeze({
  k_objednani: Object.freeze({ ton: 'varovani', filtr: 'K objednání u dodavatele', cip: 'k objednání' }),
  objednano:   Object.freeze({ ton: 'info',     filtr: 'Objednáno do skladu',      cip: 'objednáno do skladu' }),
  naskladneno: Object.freeze({ ton: 'ok',       filtr: 'Připraveno k odeslání',    cip: 'připraveno k odeslání' }),
  ceka:        Object.freeze({ ton: 'varovani', filtr: 'Čeká na sklad',            cip: 'čeká na sklad' }),
  blokovano:   Object.freeze({ ton: 'chyba',    filtr: 'Nešlo do skladu',          cip: 'nešlo do skladu' }),
  odeslano:    Object.freeze({ ton: 'ok',       filtr: 'Odesláno do skladu',       cip: null }),
  vyrizeno:    Object.freeze({ ton: 'neutral',  filtr: null,                       cip: null }),
  neplati:     Object.freeze({ ton: null,       filtr: null,                       cip: null }),
});

/** Všechny hodnoty `sklad_stav`; filtr seznamu (?sklad=) jiné nepřijme. */
export const STAVY_SKLADU = Object.freeze(Object.keys(DEFINICE));

/** Stavy s čipem nad seznamem a značkou na dlaždici (počty počítá routa). */
export const STAVY_S_CIPEM = Object.freeze(STAVY_SKLADU.filter((s) => DEFINICE[s].cip));

/** Stavy, ze kterých jde objednávka poslat do skladu (tlačítko na detailu, hromadné odeslání). */
export const STAVY_K_ODESLANI = Object.freeze(['ceka', 'blokovano']);

/** Volby výběru Sklad nad seznamem: [hodnota, popisek], první „vše“ (celkový přehled). */
export const VOLBY_FILTRU_SKLADU = Object.freeze([
  Object.freeze(['', 'Sklad: vše']),
  ...STAVY_SKLADU.filter((s) => DEFINICE[s].filtr).map((s) => Object.freeze([s, DEFINICE[s].filtr])),
]);

/**
 * E-shop bez skladu z řádku shops (jako bezSkladuSql v src/expedice.js):
 * přepínač Objednávka u dodavatele vypnutý a prázdná adresa skladu. Bez
 * načtených sloupců se bere jako e-shop se skladem, ať se Toneráček nikdy
 * nepřepne na e-shop bez skladu.
 */
function eshopBezSkladu(eshop) {
  return eshop?.expedice_objednavka === false && typeof eshop.warehouse_email === 'string' && !eshop.warehouse_email.trim();
}

/** Stavy, které má e-shop bez skladu (Dílna): nikdy nečeká na sklad ani nešel do skladu. */
const STAVY_BEZ_SKLADU = Object.freeze(['k_objednani', 'objednano', 'naskladneno', 'odeslano']);

/**
 * Volby výběru Sklad nad seznamem jednoho e-shopu (`eshop` = řádek shops),
 * bez e-shopu (celkový přehled) všechny. E-shop bez skladu nabízí jen své
 * stavy (STAVY_BEZ_SKLADU), e-shop se skladem Čeká na sklad, Nešlo do skladu
 * a Odesláno, Objednáno do skladu jen s vypnutým přepínačem Objednávka
 * u dodavatele (sklad není dodavatel, stavZPodminky v src/expedice.js).
 * Zvolený stav z adresy (`vybrany`) ve výběru zůstane, i když ho e-shop
 * nemá, ať filtr nezmizí.
 */
export function volbyFiltruSkladu(eshop = null, vybrany = '') {
  if (!eshop) return VOLBY_FILTRU_SKLADU;
  const stavy = eshopBezSkladu(eshop) ? STAVY_BEZ_SKLADU
    : eshop.expedice_objednavka === true ? ['ceka', 'blokovano', 'odeslano']
      : ['objednano', 'ceka', 'blokovano', 'odeslano'];
  return VOLBY_FILTRU_SKLADU.filter(([hodnota]) => !hodnota || stavy.includes(hodnota) || hodnota === vybrany);
}

const definice = (stav) => (Object.hasOwn(DEFINICE, stav) ? DEFINICE[stav] : null);
const cislo = (n) => Number(n).toLocaleString('cs-CZ');
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const male = (s) => String(s ?? '').toLocaleLowerCase('cs-CZ');
const velkym = (s) => String(s ?? '').charAt(0).toLocaleUpperCase('cs-CZ') + String(s ?? '').slice(1);

/** Tón stavu (ok, varovani, chyba, info, neutral), u neplati null. */
export function tonSkladu(stav) {
  return definice(stav)?.ton ?? null;
}

/** Barva ikony a textu stavu (proměnná CSS); stav bez tónu tlumeně. */
export function barvaSkladu(stav) {
  const ton = tonSkladu(stav);
  return ton ? `var(--ton-${ton}-text)` : 'var(--text-muted)';
}

/**
 * Ikona stavu jako celé <svg> (16 px, barva z currentColor); stav bez ikony ''.
 * Ve flexu vedle dlouhého textu (řádek Sklad na telefonu) se nesmí zmenšit.
 */
export function svgSkladu(stav, velikost = 16) {
  const obsah = Object.hasOwn(IKONY, stav) ? IKONY[stav] : '';
  if (!obsah) return '';
  return `<svg width="${velikost}" height="${velikost}" viewBox="0 0 24 24" fill="none" stroke="currentColor"`
    + ` stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex-shrink:0">${obsah}</svg>`;
}

/** Jde objednávka v tomto stavu poslat do skladu? */
export function lzeOdeslatDoSkladu(stav) {
  return STAVY_K_ODESLANI.includes(stav);
}

/**
 * Text důvodu zadržení (Nešlo do skladu) pro seznam i detail. Klíč textu
 * v `duvody` (DUVODY_POZASTAVENI) je `duvod_skladu`, když ho routa doplnila
 * (duvodZadrzeni v src/expedice.js: po nejistém výsledku podání balíku
 * 'balik-nepotvrzen', v databázi dál 'balik-nepodan'), jinak
 * `warehouse_hold_reason`. Neznámý klíč se ukáže tak, jak je v databázi.
 */
export function textDuvoduSkladu(o, duvody = {}) {
  const klic = o?.duvod_skladu || o?.warehouse_hold_reason;
  return (klic && Object.hasOwn(duvody, klic) ? duvody[klic] : '') || o?.warehouse_hold_reason || '';
}

/**
 * Po nejistém výsledku podání balíku (podani_baliku.kod 'nejiste', bez čísla
 * zásilky; `balik_nejisty` doplní routa) expedice ani tlačítko Odeslat do
 * skladu balík nepodají a objednávku zadrží (duvodNepodanehoBaliku
 * v src/expedice.js): znovu ho podá jen ikona na detailu.
 */
const nejistyBalik = (o) => Boolean(o?.balik_nejisty);

/**
 * Půjde objednávka (řádek se `sklad_stav` a `balik_nejisty`) poslat do
 * skladu? Stav k odeslání (lzeOdeslatDoSkladu), ale po nejistém výsledku
 * balíku ne: expedice by ji jen zase zadržela. Sdílí ji tlačítko na detailu
 * (popisSkladuDetail) a počet na liště výběru v seznamu (data-sklad).
 */
export function pujdeDoSkladu(o) {
  return lzeOdeslatDoSkladu(o?.sklad_stav) && !nejistyBalik(o);
}

/**
 * Věta o skladu po nejistém výsledku podání balíku (rozhodnutí majitele
 * 16. 12. 2026 „Nic samo, jen ikonou“): nic neslibuje, ranní ani ruční
 * expedice balík nepodá a objednávku zadrží, dokud ho nepodá ikona. Jediný
 * text pro řádek Sklad na detailu, tooltip sloupce Sklad v seznamu a okno
 * Vyřízena (src/stav-objednavky.js); `kde` upřesní ikonu („ v záhlaví“ na
 * detailu, „ na detailu“ v seznamu).
 */
export function skladPoNejistem(kde = ' v záhlaví') {
  return `do skladu nepůjde, dokud balík nepodáte ikonou${kde}: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží`;
}

/** Věta skladPoNejistem na detailu (řádek Sklad, okno Vyřízena): ikona je v záhlaví. */
export const SKLAD_PO_NEJISTEM = `${velkym(skladPoNejistem(' v záhlaví'))}.`;

/**
 * Začátek textu stavu K objednání u dodavatele: dobírka do něj jde
 * nezaplacená (podminka v src/expedice.js ji bere jako připravenou),
 * zákazník platí až při převzetí.
 */
const zacatekKObjednani = (o) => (o?.payment_method === 'Dobírka' ? 'Dobírka' : 'Zaplaceno');

/**
 * Text objednávky, která do stavů skladu nepatří (neplati), pro seznam
 * i detail: stornovaná, bez zboží (z nabídky jen s prací a dopravou,
 * bezZboziSql v src/expedice.js: sklad nemá co balit; zakázka na míru, které
 * v balíku objednávky jede hotový kus, `o.nese_kus`, se vyřídí sama, pokud ji
 * automat už jednou nevyřídil, a se zrušenou poptávkou, `o.poptavka_zrusena`,
 * se má stornovat), zaplacená přijatá
 * před spuštěním expedice (`o.pred_spustenim` ze SQL, predSpustenimSql
 * v src/expedice.js: pražská půlnoc a táž podmínka zaplacení), jinak
 * nezaplacená, i když je stará. E-shop bez skladu (`o.bez_skladu`) do
 * skladu nic neposílá: texty o skladu nemluví a stará zaplacená objednávka
 * vyzve k ručnímu vyřízení, One SEIL její zboží nesleduje.
 */
function popisMimoSkladu(o, { bezZbozi = Boolean(o?.bez_zbozi) } = {}) {
  const bezSkladu = Boolean(o?.bez_skladu);
  const doSkladu = bezSkladu ? '' : ' – do skladu nejde';
  if (o.status === 'Stornována') return 'Stornováno' + doSkladu;
  if (bezZbozi) {
    const vyrizeni = o.poptavka_zrusena ? 'poptávka je zrušená, stornujte i objednávku'
      : o.nese_kus && !o.auto_fulfilled_at ? 'vyřídí se sama, až Zásilkovna převezme balík s hotovým kusem' : 'Vyřízenou ji označte ručně';
    return 'Bez zboží (jen práce nebo doprava)' + doSkladu + (o.status === 'Vyřízena' ? '' : `, ${vyrizeni}`);
  }
  if (o?.pred_spustenim) {
    return 'Přijata před spuštěním expedice – ' + (bezSkladu ? 'Vyřízenou ji označte ručně' : 'sklad ji dostal ručně');
  }
  return bezSkladu ? 'Nezaplaceno – čeká na platbu' : 'Nezaplaceno – do skladu nejde';
}

const DEN_SKLADEM = new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric' });
const CAS_SKLADEM = new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', hour: 'numeric', minute: '2-digit' });

/** Kam jde zboží, které už máme: zákazníkovi, ze zakázky na míru (`o.na_miru`) pletařce. */
const kamZbozi = (o) => (o.na_miru ? 'příze jde pletařce' : 'připraveno k odeslání zákazníkovi');

/**
 * Připraveno k odeslání podle značky „skladem“ (`o.skladem_at`, sklademAtSql
 * v src/expedice.js): kdy to Objednat u dodavatele zjistilo, pražským časem.
 */
function textSkladem(o) {
  const d = new Date(o.skladem_at);
  return `Zboží je skladem (zjištěno při Objednat u dodavatele ${DEN_SKLADEM.format(d)} v ${CAS_SKLADEM.format(d)}) – ${kamZbozi(o)}`;
}

/**
 * Tooltip sloupce Sklad v seznamu. `eshop` je e-shop objednávky s kadencí
 * pro UI (`kadence.pristi`), `duvody` texty důvodů zadržení
 * (DUVODY_POZASTAVENI ze src/expedice.js), klíč textu `o.duvod_skladu`
 * (textDuvoduSkladu), po nejistém výsledku balíku `o.balik_nejisty`, e-shop
 * bez skladu `o.bez_skladu` a stará zaplacená `o.pred_spustenim`
 * (popisMimoSkladu), zboží skladem `o.skladem_at` (textSkladem), zakázka
 * na míru `o.na_miru` (kamZbozi).
 */
export function popisSkladuSeznam(o, { eshop = null, duvody = {} } = {}) {
  switch (o.sklad_stav) {
    case 'odeslano':
      return 'Odesláno do skladu ' + new Date(o.warehouse_sent_at).toLocaleString('cs-CZ')
        + (o.warehouse_dispatch_id && o.sklad_beh !== 'rucni' ? ' (automatická expedice)' : ' (ručně)');
    case 'blokovano':
      return 'Nešlo do skladu: ' + textDuvoduSkladu(o, duvody);
    case 'ceka': {
      if (nejistyBalik(o)) return 'Zaplaceno – ' + skladPoNejistem(' na detailu');
      const pristi = eshop?.kadence?.pristi;
      return (pristi ? 'Zaplaceno – půjde do skladu v příští expedici (' + pristi + ')'
                     : 'Zaplaceno – automat neposílá, do skladu jde jen ručně')
        + (o.tracking_number ? '' : ', zásilka se podá při expedici');
    }
    case 'k_objednani': return zacatekKObjednani(o) + ' – zboží je potřeba objednat u dodavatele';
    case 'objednano':   return 'Objednáno do skladu – čeká na zboží od dodavatele';
    case 'naskladneno': return o.skladem_at ? textSkladem(o) : `Zboží od dodavatele dorazilo – ${kamZbozi(o)}`;
    case 'vyrizeno':    return 'Vyřízeno';
    default: return popisMimoSkladu(o);
  }
}

/**
 * Buňka sloupce Sklad: ikona s nativním tooltipem (title=, jiný v aplikaci
 * není), stav bez ikony pomlčka. Vrací HTML, šablona ho vypíše přes <%-.
 */
export function ikonaSkladuSeznam(o, volby = {}) {
  const popis = escHtml(popisSkladuSeznam(o, volby));
  const svg = svgSkladu(o.sklad_stav);
  if (!svg) return `<span title="${popis}" style="color:var(--text-muted);">–</span>`;
  return `<span title="${popis}" aria-label="${popis}" style="display:inline-flex;color:${barvaSkladu(o.sklad_stav)};">${svg}</span>`;
}

/**
 * Čipy nad seznamem z počtů { [stav]: n }: jen stavy s čipem a nenulovým
 * počtem, v pořadí stavů. `ton` je přípona třídy badge-<ton>.
 */
export function cipySkladu(pocty = {}) {
  return STAVY_S_CIPEM.filter((s) => (pocty?.[s] ?? 0) > 0)
    .map((s) => ({ stav: s, n: pocty[s], text: DEFINICE[s].cip, ton: DEFINICE[s].ton }));
}

/** Značky dlaždice e-shopu z jeho souhrnu { [stav]: n }: [{ text: 'N k objednání', ton }]. */
export function popisDlazdiceSkladu(souhrn = {}) {
  return cipySkladu(souhrn).map((c) => ({ text: `${cislo(c.n)} ${c.text}`, ton: c.ton }));
}

/**
 * Řádek Sklad na detailu objednávky.
 *
 *   order          řádek s `sklad_stav`, `bez_zbozi`, `pred_spustenim`
 *                  a `skladem_at` (objednavkySeStavemSkladu), případně
 *                  s `na_miru` (kamZbozi), `duvod_skladu` (textDuvoduSkladu) a `balik_nejisty`
 *                  (po nejistém výsledku balíku: text bez slibu expedice
 *                  a bez tlačítka Odeslat do skladu)
 *   nakupy         vydané objednávky zboží k objednávce (nakupyKObjednavce
 *                  v src/nakupni-doklady.js: cislo, stav, stavText, otevrena,
 *                  fakturaId, fakturaCislo, cekaNaDorazilo)
 *   chybejici      kusy, které při Dorazilo chyběly ([{ kod, kusu }],
 *                  chybejiciKObjednavce v src/dodavka-nakupu.js)
 *   smiSklad       právo obchod.sklad: výzva dostane odkaz na Dorazilo
 *   kadence        kadence pro UI ({ pristi }), duvody (na detailu
 *                  duvodyNaDetailu ze src/expedice.js),
 *   sentBy, rucneOdeslano  kdo a jak objednávku do skladu poslal
 *   kompletni      všechno zboží je v interním skladu (odznak Objednávka
 *                  kompletní, src/skladem-objednavky.js): K objednání pak
 *                  neříká, že je potřeba objednávat, ale jak ji označit
 *                  Připraveno k odeslání (stav sám se nemění)
 *
 * Vrací { stav, text, ton, barva, svg, odeslat, vyzva, upozorneni }:
 * `odeslat` = patří sem tlačítko Odeslat do skladu (po nejistém výsledku
 * balíku ne), `vyzva` = { text,
 * fakturaId, fakturaCislo, odkaz, popisek } k potvrzení dodávky (jen
 * Objednáno do skladu, odkaz jen s právem obchod.sklad), `upozorneni` =
 * text o chybějících kusech (jen Připraveno k odeslání), jinak null.
 */
export function popisSkladuDetail(order, {
  nakupy = [], chybejici = [], smiSklad = false, kadence = null, duvody = {},
  sentBy = null, rucneOdeslano = false, bezZbozi = Boolean(order?.bez_zbozi), kompletni = false,
} = {}) {
  const stav = order.sklad_stav;
  const vo = Array.isArray(nakupy) ? nakupy : [];
  let text;
  switch (stav) {
    case 'odeslano':
      text = 'Odesláno do skladu ' + new Date(order.warehouse_sent_at).toLocaleString('cs-CZ')
        + (order.warehouse_dispatch_id && !rucneOdeslano ? ' automatickou expedicí' : (sentBy ? ' ručně – ' + sentBy : ' ručně'));
      break;
    case 'blokovano':
      text = 'Nešlo do skladu: ' + textDuvoduSkladu(order, duvody);
      break;
    case 'ceka':
      text = nejistyBalik(order)
        ? SKLAD_PO_NEJISTEM
        : (kadence?.pristi ? 'Čeká na příští expedici (' + kadence.pristi + ')' : 'Čeká na ruční odeslání – automat neposílá')
          + (order.tracking_number ? '' : ' – zásilka se podá až při expedici');
      break;
    case 'k_objednani':
      text = kompletni
        ? zacatekKObjednani(order) + ' – zboží je celé skladem, objednávat nic není potřeba. Jako Připraveno k odeslání ji označí akce Objednat u dodavatele v seznamu objednávek.'
        : zacatekKObjednani(order) + ' – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.';
      break;
    case 'objednano': {
      const otevrene = vo.filter((n) => n.otevrena);
      text = 'Objednáno do skladu – čeká na zboží od dodavatele'
        + (otevrene.length ? ' (' + otevrene.map((n) => `${n.cislo}, ${male(n.stavText)}`).join('; ') + ')' : '');
      break;
    }
    case 'naskladneno': {
      if (order.skladem_at) {
        text = textSkladem(order) + '.';
        break;
      }
      const dodane = vo.filter((n) => n.stav === 'dodana');
      text = 'Zboží od dodavatele dorazilo' + (dodane.length ? ' (' + dodane.map((n) => n.cislo).join(', ') + ')' : '')
        + ` – ${kamZbozi(order)}.`;
      break;
    }
    case 'vyrizeno':
      text = 'Vyřízeno.';
      break;
    default:
      text = popisMimoSkladu(order, { bezZbozi });
  }

  // Přiřazená faktura dodavatele bez potvrzené dodávky: potvrdit Dorazilo
  // (formulář /obchod/sklad/dodavka jako tlačítko na detailu přijaté faktury).
  const ceka = stav === 'objednano' ? vo.find((n) => n.otevrena && n.cekaNaDorazilo && n.fakturaId) : null;
  const vyzva = ceka ? {
    text: `Faktura dodavatele ${ceka.fakturaCislo} je přiřazená. Zkontrolujte, jestli dorazily všechny položky, a potvrďte dodávku.`,
    fakturaId: ceka.fakturaId,
    fakturaCislo: ceka.fakturaCislo,
    odkaz: smiSklad ? `/obchod/sklad/dodavka?faktura=${encodeURIComponent(ceka.fakturaId)}` : null,
    popisek: '📦 Dorazilo',
  } : null;

  const chybi = stav === 'naskladneno' && Array.isArray(chybejici) ? chybejici.filter((c) => c && Number(c.kusu) > 0) : [];
  const upozorneni = chybi.length
    ? 'Při dodávce chyběly: ' + chybi.map((c) => `${c.kod} ${cislo(c.kusu)} ks`).join(', ') + '.'
    : null;

  return {
    stav, text, ton: tonSkladu(stav), barva: barvaSkladu(stav), svg: svgSkladu(stav),
    // Po nejistém výsledku by odeslání objednávku jen zase zadrželo (balík podá jen ikona).
    odeslat: pujdeDoSkladu(order), vyzva, upozorneni,
  };
}
