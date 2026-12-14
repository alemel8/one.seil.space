// Levé menu a záložka Účetnictví ve spodní liště: data pro šablonu.
//
// Menu nemá vlastní seznam stránek. Popisky, adresy, práva i strom
// Účetnictví bere z katalogu přístupů (src/access.js), takže se menu,
// matice a strážce rout nemůžou rozejít. Tady je jen to, co katalog neví:
// pořadí v menu, které sekce jsou jediná stránka, cesta sekce a sekce jen
// pro správce. Ikona sekce je z src/ikony-sekci.js (tutéž sadu mají dlaždice
// domovské stránky).
//
// Čistá funkce bez databáze. Kreslí ji i stránky 403, 404 a 500, proto
// nikdy nevyhodí výjimku: ta by tam skončila holou odpovědí JSON.

import { ACCESS_SECTIONS, druhUzlu, isAllowed, matchesPath } from './access.js';
import { ikonaSekce } from './ikony-sekci.js';

/**
 * Pořadí v menu jako v dosavadním sidebaru. Trade SEIL v menu není,
 * otevírá se hledáním a adresou.
 *   sekce       klíč sekce katalogu
 *   samostatna  sekce s jedinou stránkou, v menu přímý odkaz s popiskem sekce
 *   cesta       pod touto adresou zůstane sekce rozbalená i bez svítící
 *               stránky (stránky 403 a 404, vedlejší adresy z extraPaths)
 *   jenSpravce  sekci uvidí jen správce, ať matice povolí cokoli
 */
export const MENU_SEKCE = [
  { sekce: 'home',       samostatna: true },
  { sekce: 'projekty',   samostatna: true },
  { sekce: 'prace',      cesta: '/prace' },
  { sekce: 'monitoring', cesta: null },
  { sekce: 'ucetnictvi', cesta: '/ucetnictvi' },
  { sekce: 'crm',        cesta: '/crm' },
  { sekce: 'obchod',     cesta: '/obchod' },
  { sekce: 'marketing',  cesta: '/marketing' },
  { sekce: 'nastaveni',  cesta: '/nastaveni', jenSpravce: true },
  { sekce: 'lide',       cesta: '/lide',      jenSpravce: true },
];

/**
 * Stránka menu: list katalogu, nebo odkaz menu, který řídí list `pravo`.
 * `menuPod` je klíč listu, pod kterým se stránka v menu schová (src/access.js).
 */
function stranka(uzel) {
  const odkazMenu = druhUzlu(uzel) === 'odkaz';
  return {
    klic: odkazMenu ? uzel.odkaz : uzel.key,
    pravo: odkazMenu ? uzel.pravo : uzel.key,
    label: uzel.label,
    path: uzel.path,
    exact: Boolean(uzel.exact),
    menuPod: odkazMenu ? null : (uzel.menuPod ?? null),
  };
}

// Kostra menu z katalogu, jednou při načtení. Chyba v MENU_SEKCE zastaví
// start serveru jako chyba katalogu (overKatalog v src/access.js).
const KOSTRA = MENU_SEKCE.map(({ sekce, samostatna = false, cesta = null, jenSpravce = false }) => {
  const section = ACCESS_SECTIONS.find(s => s.key === sekce);
  if (!section) throw new Error(`Menu (src/menu.js): sekce ${sekce} v katalogu přístupů není`);
  const uzly = (section.strom ?? section.items).map(uzel => (druhUzlu(uzel) === 'skupina'
    ? { skupina: uzel.skupina, label: uzel.label, stranky: uzel.items.map(stranka) }
    : stranka(uzel)));
  if (samostatna && (uzly.length !== 1 || uzly[0].stranky)) {
    throw new Error(`Menu (src/menu.js): samostatná sekce ${sekce} musí mít právě jednu stránku`);
  }
  return {
    klic: sekce, label: section.label, samostatna, cesta,
    // Role je tvrdší než matice, stejně jako v isAllowed.
    jenSpravce: Boolean(jenSpravce || section.adminOnly),
    uzly,
  };
});

const STRANKY = KOSTRA.flatMap(m => m.uzly.flatMap(u => u.stranky ?? [u]));
const STRANKA_PODLE_KLICE = new Map(STRANKY.map(s => [s.klic, s]));

// Bez uživatele (stránka 404 nepřihlášeného) platí práva nového člena týmu
// bez role správce a bez uložených práv: nic adminOnly ani defaultDeny.
const ANONYM = { is_admin: false, access: {} };

/**
 * Smí uživatel klíč? Jako dosavadní sidebar: user.can, jinak isAllowed.
 * Výjimka z can stránku jen skryje, menu kvůli ní nespadne.
 */
function opravneni(user) {
  if (!user || typeof user !== 'object') return klic => isAllowed(ANONYM, klic);
  if (typeof user.can !== 'function') return klic => isAllowed(user, klic);
  return (klic) => {
    try {
      return Boolean(user.can(klic));
    } catch {
      return false;
    }
  };
}

/** Adresa bez ?… a #…, chybové stránky posílají request.url. Jiný typ nesvítí nic. */
function cistaCesta(currentPath) {
  if (typeof currentPath !== 'string') return '';
  return currentPath.split('?')[0].split('#')[0];
}

/**
 * Klíč stránky menu, pod kterou adresa spadá: nejdelší shoda po segmentech
 * (matchesPath, s ohledem na exact) mezi vlastními adresami stránek menu.
 * extraPaths se nepočítají, slouží strážci a jejich stránky posílají adresu
 * rodiče; dvě stránky se stejnou adresou katalog nedovolí, shoda je proto
 * vždy jediná. Práva se tu neberou v úvahu: na stránce 403 nemá svítit
 * kratší sousední stránka, kterou uživatel smí.
 */
function aktivniStranka(cesta) {
  let klic = null;
  let delka = -1;
  for (const s of STRANKY) {
    if (s.path.length > delka && matchesPath(cesta, s.path, s.exact)) {
      klic = s.klic;
      delka = s.path.length;
    }
  }
  return klic;
}

/**
 * Menu pro uživatele a stránku: co smí vidět, co svítí a co je rozbalené.
 * Šablona z něj kreslí levé menu (dvě i tři úrovně) a záložku Účetnictví
 * ve spodní liště: `menu.polozky.find(p => p.klic === 'ucetnictvi')`, odkaz
 * záložky je `odkaz` sekce a svítí podle `aktivni`; bez sekce se nekreslí.
 *
 * Filtruje jako dosavadní sidebar: user.can(klíč), bez něj isAllowed. Sekce
 * jen pro správce vidí jen správce. Odkaz menu je vidět jen s právem `pravo`.
 * Skupina a sekce bez viditelné stránky vypadnou, takže `polozky` nejsou
 * nikdy prázdné a `odkaz` sekce i skupiny vede na první stránku, kterou
 * uživatel smí (do hloubky, i ve skupině).
 *
 * @param {object|null} user  request.user (is_admin, access, can); bez
 *   uživatele menu ukáže jen to, co vidí člen týmu bez role správce a bez
 *   uložených práv (žádné adminOnly ani defaultDeny)
 * @param {*} currentPath  adresa stránky, smí nést ?… a #…; jiný typ než
 *   řetězec je prázdná cesta a nesvítí nic
 * @returns {Menu}
 *
 * @typedef {object} Menu
 * @property {Array<Samostatna|Sekce>} polozky  první úroveň v pořadí MENU_SEKCE
 * @property {string|null} aktivniKlic  klíč svítící stránky (list nebo odkaz
 *   menu), null když v menu nesvítí nic
 *
 * @typedef {object} Samostatna  sekce s jedinou stránkou, přímý odkaz bez podmenu
 * @property {'samostatna'} typ
 * @property {string} klic     klíč sekce katalogu (home, projekty)
 * @property {string} ikona    SVG ikony sekce (src/ikony-sekci.js)
 * @property {string} pravo    klíč stránky (home.prehled)
 * @property {string} label    popisek sekce (Domovská stránka)
 * @property {string} odkaz    adresa stránky
 * @property {boolean} aktivni
 *
 * @typedef {object} Sekce  sekce s podstránkami (druhá úroveň)
 * @property {'sekce'} typ
 * @property {string} klic     klíč sekce katalogu
 * @property {string} ikona    SVG ikony sekce (src/ikony-sekci.js)
 * @property {string} label
 * @property {string} odkaz    první stránka, kterou uživatel smí
 * @property {boolean} aktivni  svítí některá stránka sekce (i ve skupině)
 * @property {boolean} otevrena aktivni, nebo je adresa pod cestou sekce
 *   z MENU_SEKCE (stránky 403 a 404)
 * @property {Array<Stranka|Skupina>} polozky  v pořadí katalogu
 *
 * @typedef {object} Skupina  třetí úroveň, jen ve stromu katalogu (Účetnictví)
 * @property {'skupina'} typ
 * @property {string} klic     klíč skupiny v sekci (poptavky, objednavky, faktury)
 * @property {string} label
 * @property {string} odkaz    první stránka skupiny, kterou uživatel smí
 * @property {boolean} aktivni  svítí některá její stránka
 * @property {boolean} otevrena totéž co aktivni: otevřená je jen cesta k aktivní stránce
 * @property {Stranka[]} polozky
 *
 * @typedef {object} Stranka  odkaz na stránku: list katalogu nebo odkaz menu
 * @property {'stranka'} typ
 * @property {string} klic     klíč listu, u odkazu menu jeho klíč (ucetnictvi.zalohove-faktury)
 * @property {string} pravo    klíč práva, které stránku ukazuje (u listu týž klíč)
 * @property {string} label
 * @property {string} odkaz    adresa stránky
 * @property {boolean} aktivni  právě tahle stránka svítí (aria-current="page")
 */
export function sestavMenu(user, currentPath) {
  const cesta = cistaCesta(currentPath);
  const smi = opravneni(user);
  const spravce = Boolean(user?.is_admin);
  // Stránka pod jinou (menuPod) má v menu vlastní řádek, jen když tu druhou
  // člověk nevidí. Jinak svítí ta druhá i na jejích adresách, ale jen když
  // člověk smí i tu schovanou: na stránce 403 nesvítí nic (viz aktivniStranka).
  const schovana = (s) => Boolean(s.menuPod) && smi(STRANKA_PODLE_KLICE.get(s.menuPod).pravo);
  const vMenu = (s) => smi(s.pravo) && !schovana(s);
  let svitici = aktivniStranka(cesta);
  const sviticiStranka = STRANKA_PODLE_KLICE.get(svitici);
  if (sviticiStranka && schovana(sviticiStranka) && smi(sviticiStranka.pravo)) svitici = sviticiStranka.menuPod;
  let aktivniKlic = null;

  const uzelStranky = (s) => {
    const aktivni = s.klic === svitici;
    if (aktivni) aktivniKlic = s.klic;
    return { typ: 'stranka', klic: s.klic, pravo: s.pravo, label: s.label, odkaz: s.path, aktivni };
  };

  const polozky = [];
  for (const m of KOSTRA) {
    if (m.jenSpravce && !spravce) continue;

    if (m.samostatna) {
      const [s] = m.uzly;
      if (!vMenu(s)) continue;
      const { pravo, odkaz, aktivni } = uzelStranky(s);
      polozky.push({ typ: 'samostatna', klic: m.klic, ikona: ikonaSekce(m.klic), pravo, label: m.label, odkaz, aktivni });
      continue;
    }

    const uzly = [];
    for (const u of m.uzly) {
      if (!u.stranky) {
        if (vMenu(u)) uzly.push(uzelStranky(u));
        continue;
      }
      const stranky = u.stranky.filter(vMenu).map(uzelStranky);
      if (!stranky.length) continue;
      const aktivni = stranky.some(s => s.aktivni);
      uzly.push({
        typ: 'skupina', klic: u.skupina, label: u.label, odkaz: stranky[0].odkaz,
        aktivni, otevrena: aktivni, polozky: stranky,
      });
    }
    if (!uzly.length) continue;

    const aktivni = uzly.some(u => u.aktivni);
    polozky.push({
      typ: 'sekce', klic: m.klic, ikona: ikonaSekce(m.klic), label: m.label, odkaz: uzly[0].odkaz, aktivni,
      otevrena: aktivni || (m.cesta !== null && matchesPath(cesta, m.cesta, false)),
      polozky: uzly,
    });
  }
  return { polozky, aktivniKlic };
}
