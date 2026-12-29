// Přístupová matice – katalog sekcí systému a vyhodnocení práv.
//
// Jeden zdroj pravdy pro tři místa: matici v Lidé & Kultura → Přístupy,
// levé menu a strážce rout na serveru. Menu skládá src/menu.js z tohoto
// katalogu a sidebar vlastní seznam nemá: nová stránka se přidá jen sem
// (u Účetnictví do stromu `strom`), nová sekce navíc do pořadí MENU_SEKCE
// v src/menu.js. Co katalog nezná, matice neukáže a strážce pustí každého.
//
// List smí mít `menuPod` (klíč jiného listu téže sekce): v menu pak nemá
// vlastní řádek, pokud člověk vidí ten druhý list, a na jeho adresách svítí
// ten druhý; kdo ho nevidí, má v menu tenhle list (s vlastním popiskem) na
// jeho místě. Tak jsou Vydané objednávky v menu jednou, i když práce a zboží
// mají každá své právo.
//
// Strom (`strom` místo `items`, dnes jen Účetnictví) dává menu třetí
// úroveň. List je položka s klíčem a cestou jako jinde. Skupina
// { skupina, label, items } je jen o jednu úroveň. Odkaz menu
// { odkaz, label, path, pravo } je adresa v menu bez vlastního práva:
// řídí ho list `pravo` a strážce zná jeho adresu z extraPaths toho listu.
// Matice, strážce, hledání i otisk katalogu dál stojí na plochém `items`,
// které z listů stromu odvodí normalizujKatalog(); odkaz menu v něm není,
// v matici by neměl co ukládat. Chyby stromu zastaví start (overKatalog).
//
// Práva umí jen ubírat, ne přidávat: co je adminOnly, zůstane adminOnly i
// se zaškrtnutým políčkem. Bez uloženého záznamu platí „vidí“ – jinak by
// nasazení migrace odřízlo všechny od všeho. Výjimkou jsou položky
// s defaultDeny, které se otevřou až vědomým zaškrtnutím v matici.
//
// Hledání (/hledat) v katalogu záměrně není: nemá vlastní data a každou
// skupinu výsledků filtruje přes isAllowed() týmž klíčem, kterým strážce
// hlídá URL detailu (src/hledani.js).
//
// Podpráva (`podprava` u položky) nerozhoduje o adrese, ale o rozsahu dat
// na ní: nemá cestu, strážce rout ani menu ji neznají a platí jen spolu se
// svou položkou. Má vlastní řádek v matici i v user_access.
//
// Rozsah podprojektů (migrace 078 a 079, src/rozsah-eshopu.js) je druhá osa:
// člověk omezený na vybrané podprojekty vidí v Projektech jen je a v modulech
// jen data jejich e-shopů. Položka nebo sekce s `bezEshopu` nemá data
// podprojektu vůbec (banka, účtenky, mzdy, Monitoring celého VPS…), takže ji
// omezenému isAllowed() zavře i se zaškrtnutím, stejně tvrdě jako role.
// Správce omezený není nikdy.
//
// Přehled sekce (`prehledSekce`, první položka Práce, Monitoringu, CRM
// a Obchodu) je dashboard z ostatních stránek sekce. Má vlastní řádek
// v matici, ale sekci sám nikdy neotevře: isAllowed() ho pustí jen tomu,
// kdo smí aspoň jednu další stránku téže sekce. Karty na něm se řídí
// právy stránek, ze kterých berou čísla (src/prehledy-sekci.js).

import { createHash } from 'node:crypto';

export const ACCESS_SECTIONS = [
  {
    key: 'home',
    label: 'Domovská stránka',
    items: [
      { key: 'home.prehled', label: 'Přehled', path: '/', exact: true },
    ],
  },
  {
    key: 'projekty',
    label: 'Projekty',
    items: [
      { key: 'projekty.seznam', label: 'Projekty', path: '/projekty' },
    ],
  },
  {
    key: 'monitoring',
    label: 'Monitoring',
    // VPS, domény a healthchecky celé firmy. Omezený na podprojekty vidí
    // stav své aplikace na detailu podprojektu (Projekty).
    bezEshopu: true,
    items: [
      { key: 'monitoring.prehled', label: 'Přehled', path: '/monitoring/prehled', prehledSekce: true },
      { key: 'monitoring.vps', label: 'Aktuální stav VPS', path: '/monitoring' },
      { key: 'monitoring.domeny', label: 'Domény', path: '/monitoring/domeny' },
      {
        key: 'monitoring.healthchecky', label: 'Healthchecky & notifikace',
        path: '/nastaveni/healthchecky', extraPaths: ['/nastaveni/notifikace'],
        adminOnly: true,
      },
    ],
  },
  {
    key: 'ucetnictvi',
    label: 'Účetnictví',
    // Každý list nese povinné `finance`: true otevírá Finance na domovské
    // stránce (tržby, náklady, mzdy, FINANCNI_KLICE). Povinné je proto, aby
    // nová položka (nabídky, nákup) Finance neotevřela jen tím, že přibyla.
    // Pořadí listů je pořadí v matici i otisk katalogu, při přesunu ve
    // stromu se nesmí změnit (test/access.test.js).
    strom: [
      { key: 'ucetnictvi.prehled', label: 'Finanční přehled', path: '/ucetnictvi/prehled', finance: true },
      {
        skupina: 'poptavky', label: 'Poptávky',
        items: [
          // Poptávky nesou osobní údaje zákazníků; výchozí práva převzala z Přijatých objednávek (migrace 058).
          // Bez Všech systémů vidí jen poptávky systémů, ke kterým je přiřazený, a ty, které vyřizuje (src/poptavky.js).
          // Finance ne: koordinátorka poptávek nemá vidět tržby a mzdy.
          // Seznam se jmenuje Přijaté poptávky (vedle něj přibudou vydané dodavatelům),
          // klíč i adresa zůstaly z doby, kdy byl jediný: drží je uložená práva a odkazy.
          {
            key: 'ucetnictvi.poptavky', label: 'Přijaté poptávky', path: '/ucetnictvi/poptavky', finance: false,
            podprava: [
              // Jednatel (rozhodnutí majitele 5. 12. 2026). Při nasazení dostali současní správci (migrace 061).
              { key: 'ucetnictvi.poptavky-vse', label: 'Všechny systémy', adminOnly: true, defaultDeny: true,
                popis: 'vidí poptávky všech systémů i bez e-shopu; push jen u systému bez člověka a u poptávky bez e-shopu' },
            ],
          },
          // Nákupní strana (migrace 068): poptávky dodavatelům. Ceny dodavatelů
          // vidí, kdo vidí jejich faktury: výchozí práva převzala z Přijatých
          // faktur, koordinátorka Dílny je nevidí. Finance ne.
          { key: 'ucetnictvi.vydane-poptavky', label: 'Vydané poptávky', path: '/ucetnictvi/vydane-poptavky', finance: false },
        ],
      },
      {
        skupina: 'nabidky', label: 'Nabídky',
        items: [
          // Nabídky od dodavatelů (migrace 068), práva jako Vydané poptávky.
          { key: 'ucetnictvi.prijate-nabidky', label: 'Přijaté nabídky', path: '/ucetnictvi/prijate-nabidky', finance: false },
          // Vyřizuje je ten, kdo vyřizuje poptávky: vidí nabídky poptávek ve svém rozsahu
          // (Všechny systémy platí i tady), výchozí práva převzala z Přijatých poptávek
          // (migrace 067). Finance ne, stejně jako poptávky.
          { key: 'ucetnictvi.vydane-nabidky', label: 'Vydané nabídky', path: '/ucetnictvi/vydane-nabidky', finance: false },
        ],
      },
      {
        skupina: 'objednavky', label: 'Objednávky',
        items: [
          { key: 'ucetnictvi.objednavky', label: 'Přijaté objednávky', path: '/ucetnictvi/objednavky', finance: true },
          // Dřív Fakturační podklady v Lidé & Kultura (klíč lide.podklady, migrace 054).
          // Částky jsou výdělky konkrétních lidí, proto zůstává jen pro správce.
          // Od migrace 080 záložka Práce téže stránky jako zboží.
          { key: 'ucetnictvi.vydane-objednavky', label: 'Vydané objednávky', path: '/ucetnictvi/vydane-objednavky', adminOnly: true, bezEshopu: true, finance: true },
          // Zboží dodavatelům (migrace 080): záložka Zboží téže stránky. V menu
          // nemá vlastní řádek, když člověk vidí práci (menuPod), jinak se ukáže
          // místo ní. Ceny dodavatelů: výchozí práva převzala z Přijatých faktur
          // jako Vydané poptávky. Rozsah e-shopů platí (bez bezEshopu). Finance ne.
          {
            key: 'ucetnictvi.vydane-objednavky-zbozi', label: 'Vydané objednávky – zboží', menuPod: 'ucetnictvi.vydane-objednavky',
            path: '/ucetnictvi/vydane-objednavky/zbozi', finance: false,
          },
        ],
      },
      {
        skupina: 'faktury', label: 'Faktury',
        items: [
          // Hromadné mazání ze seznamu jen pro jednatele (rozhodnutí majitele 5. 12. 2026),
          // seed migrace 063. Jednotlivou fakturu na detailu smaže každý, kdo seznam vidí.
          {
            key: 'ucetnictvi.prijate-faktury', label: 'Přijaté faktury', path: '/ucetnictvi/prijate-faktury', finance: true,
            podprava: [
              { key: 'ucetnictvi.prijate-faktury-mazani', label: 'Hromadné mazání', adminOnly: true, defaultDeny: true,
                popis: 'jednatel: smaže v seznamu víc vybraných faktur najednou' },
            ],
          },
          {
            // Zálohové faktury mají vlastní adresu, ale ne vlastní právo (odkaz
            // menu níž): strážce je přes extraPaths hlídá právem Vydaných faktur.
            key: 'ucetnictvi.vydane-faktury', label: 'Vydané faktury', path: '/ucetnictvi/vydane-faktury',
            extraPaths: ['/ucetnictvi/zalohove-faktury', '/ucetnictvi/dobropisy'], finance: true,
            podprava: [
              { key: 'ucetnictvi.vydane-faktury-mazani', label: 'Hromadné mazání', adminOnly: true, defaultDeny: true,
                popis: 'jednatel: smaže v seznamu víc vybraných faktur najednou' },
            ],
          },
          // Zálohovky jsou vydané faktury typu proforma: v menu mají vlastní
          // položku (rozhodnutí majitele), právo i řádek matice sdílejí
          // s Vydanými fakturami.
          { odkaz: 'ucetnictvi.zalohove-faktury', label: 'Zálohové faktury', path: '/ucetnictvi/zalohove-faktury', pravo: 'ucetnictvi.vydane-faktury' },
          // Dobropisy (opravné daňové doklady, migrace 100) jsou vydané doklady
          // k fakturám: vlastní odkaz, právo s Vydanými fakturami.
          { odkaz: 'ucetnictvi.dobropisy', label: 'Dobropisy', path: '/ucetnictvi/dobropisy', pravo: 'ucetnictvi.vydane-faktury' },
          { key: 'ucetnictvi.upominky', label: 'Upomínky', path: '/ucetnictvi/upominky', finance: true },
        ],
      },
      // Účtenky a banka k e-shopu nepatří: omezený na e-shopy je nevidí (bezEshopu).
      { key: 'ucetnictvi.uctenky', label: 'Účtenky', path: '/ucetnictvi/uctenky', bezEshopu: true, finance: true },
      { key: 'ucetnictvi.banka',   label: 'Banka',   path: '/ucetnictvi/banka', extraPaths: ['/api/banka', '/ucetnictvi/interni-doklady'], bezEshopu: true, finance: true },
      // Interní doklady (migrace 097) likvidují pohyby v bance, právo sdílejí s Bankou.
      { odkaz: 'ucetnictvi.interni-doklady', label: 'Interní doklady', path: '/ucetnictvi/interni-doklady', pravo: 'ucetnictvi.banka' },
      // Uzávěrka (migrace 120) nese všechny doklady firmy: vlastní právo, omezený na e-shopy ji nevidí.
      { key: 'ucetnictvi.uzaverka', label: 'Uzávěrka pro POHODU', path: '/ucetnictvi/uzaverka', bezEshopu: true, finance: true },
      // Odměny pletařkám (migrace 114): výdělky, čísla účtů a data narození konkrétních lidí.
      // Bez uloženého práva je nevidí ani správce a neotevře ani PDF Dokladu o odměně
      // u účtenky (src/routes/documents.js). Finance ne.
      { key: 'ucetnictvi.odmeny-pletarek', label: 'Odměny pletařkám', path: '/ucetnictvi/odmeny-pletarek', bezEshopu: true, defaultDeny: true, finance: false },
    ],
  },
  {
    key: 'crm',
    label: 'CRM',
    items: [
      // Součty firem, kontaktů, pletařek i tržeb celé firmy: omezený na podprojekty ho nevidí.
      { key: 'crm.prehled', label: 'Přehled', path: '/crm/prehled', prehledSekce: true, bezEshopu: true },
      { key: 'crm.firmy',    label: 'Firmy',    path: '/crm/firmy', extraPaths: ['/crm/smlouvy'] },
      { key: 'crm.kontakty', label: 'Kontakty', path: '/crm/kontakty' },
      // Registrované pletařky Dílny (src/pletarky.js). Profil a ukázky práce jsou osobní
      // údaje: výchozí práva převzala z Kontaktů (migrace 065) a bez práva neotevře
      // ukázku přes /doklady/priloha ani správce (pravidlo v src/attachments.js).
      { key: 'crm.pletarky', label: 'Pletařky', path: '/crm/pletarky' },
    ],
  },
  {
    // Katalog a sklad e-shopů v One SEILu (migrace 070 a 071), první je Osami.
    // Bez uloženého práva ji nevidí nikdo (defaultDeny); při nasazení právo
    // dostanou současní aktivní správci, další lidi přidá majitel v Přístupech.
    key: 'obchod',
    label: 'Obchod',
    items: [
      // Bez defaultDeny: sekci stejně otevře až jiná stránka Obchodu (prehledSekce).
      // Sklad je společný všem e-shopům, omezený ho nevidí, a s ním ani přehled.
      { key: 'obchod.prehled', label: 'Přehled', path: '/obchod/prehled', prehledSekce: true, bezEshopu: true },
      { key: 'obchod.katalog', label: 'Katalog', path: '/obchod/katalog', defaultDeny: true },
      // Nákupní ceny a zásoba: bez uloženého práva ani správce (migrace 071 ho vložila aktivním správcům).
      // Sklad je společný všem e-shopům (karta může patřit víc e-shopům), omezený ho nevidí.
      { key: 'obchod.sklad', label: 'Sklad', path: '/obchod/sklad', defaultDeny: true, bezEshopu: true },
      // Slevové kódy e-shopů (migrace 074, src/slevove-kody.js): bez uloženého
      // práva ji nevidí nikdo, migrace ho zkopírovala z Nastavení obchodu.
      { key: 'obchod.slevy', label: 'Slevové kódy', path: '/obchod/slevove-kody', defaultDeny: true },
      // Zapnutí katalogu, zastavení prodeje, mantinely pokladny a režim skladu:
      // jen správce a jen s uloženým právem (migrace 071 ho vložila aktivním správcům).
      { key: 'obchod.nastaveni', label: 'Nastavení obchodu', path: '/obchod/nastaveni', adminOnly: true, defaultDeny: true },
    ],
  },
  {
    key: 'marketing',
    label: 'Marketing',
    items: [
      { key: 'marketing.prehled', label: 'Přehled',       path: '/marketing' },
      { key: 'marketing.produkty', label: 'Produkty',     path: '/marketing/produkty' },
      { key: 'marketing.rozpocet', label: 'Návrh rozpočtu', path: '/marketing/rozpocet' },
      { key: 'marketing.naklady', label: 'Ruční náklady', path: '/marketing/naklady' },
      { key: 'marketing.feedy',   label: 'Feedy',         path: '/marketing/feedy' },
      // Emailing: rozesílky, automatický e-mail po objednávce a publikum
      // (migrace 088 zkopírovala práva z Přehledu; klíč i adresa zůstaly z doby, kdy se záložka jmenovala Rozesílky).
      { key: 'marketing.rozesilky', label: 'Emailing',    path: '/marketing/rozesilky' },
      { key: 'marketing.sync',    label: 'Synchronizace', path: '/marketing/sync' },
    ],
  },
  {
    key: 'trade',
    label: 'Trade SEIL',
    items: [
      { key: 'trade.prehled', label: 'Paper trading', path: '/trade' },
    ],
  },
  {
    key: 'prace',
    label: 'Práce',
    items: [
      // Bez adminOnly – kdo si měří čas, musí se ke svým úkolům dostat.
      // Že vidí jen svoje, řeší routy, ne matice; ta umí jen celou URL.
      // Přehled: čas jen přihlášeného, úkoly jako seznam Úkolů (src/prehledy-sekci.js).
      { key: 'prace.prehled', label: 'Přehled', path: '/prace/prehled', prehledSekce: true },
      { key: 'prace.muj-cas', label: 'Můj čas', path: '/prace', exact: true },
      {
        key: 'prace.ukoly', label: 'Úkoly', path: '/prace/ukoly',
        podprava: [
          // Rozhodnutí majitele 14. 12. 2026: bez tohohle člověk vidí jen svoje
          // úkoly (src/ukoly.js). Správce vidí všechny vždy, zaškrtnutí je pro
          // ostatní, proto bez adminOnly a bez seedu v migraci.
          { key: 'prace.ukoly-vse', label: 'Všechny úkoly', defaultDeny: true,
            popis: 'vidí úkoly všech lidí; bez toho jen ty, které řeší, založil nebo ve kterých byl označený (správce vždy všechny)' },
        ],
      },
      { key: 'prace.vykazy',  label: 'Výkazy',  path: '/prace/vykazy' },
    ],
  },
  {
    key: 'nastaveni',
    label: 'Nastavení',
    adminOnly: true,
    // Nastavení firmy a všech e-shopů včetně klíčů API: omezený ho nevidí.
    bezEshopu: true,
    items: [
      { key: 'nastaveni.firma',         label: 'Nastavení firmy',   path: '/nastaveni/firma' },
      { key: 'nastaveni.ucetni-osnova', label: 'Účetní osnova',     path: '/nastaveni/ucetni-osnova' },
      { key: 'nastaveni.eshopy',        label: 'Eshopy', path: '/nastaveni/eshopy' },
    ],
  },
  {
    key: 'lide',
    label: 'Lidé & Kultura',
    adminOnly: true,
    // Mzdy a ekonomika lidí nepatří e-shopu. Přístupy zůstanou správci
    // i s omezením (locked), jinak by se mohl zamknout.
    bezEshopu: true,
    items: [
      { key: 'lide.tym',       label: 'Tým',                 path: '/lide/tym' },
      { key: 'lide.ekonomika', label: 'Ekonomika lidí',      path: '/lide/ekonomika', defaultDeny: true },
      { key: 'lide.mzdy',      label: 'Mzdy',                path: '/lide/mzdy',      defaultDeny: true },
      // Editor přístupů si nelze odebrat – viz isAllowed()
      { key: 'lide.pristupy',  label: 'Přístupy',            path: '/lide/pristupy', locked: true },
    ],
  },
];

// ── Strom katalogu ──────────────────────────────────────────────

/**
 * Druh uzlu stromu: 'list', 'odkaz' (odkaz menu), 'skupina', jinak null.
 * List se pozná podle klíče dřív než skupina: po normalizaci nese list
 * ve skupině vlastnost `skupina` taky, jen jako objekt { klic, label }.
 */
export function druhUzlu(uzel) {
  if (typeof uzel?.key === 'string') return 'list';
  if (typeof uzel?.odkaz === 'string') return 'odkaz';
  if (typeof uzel?.skupina === 'string') return 'skupina';
  return null;
}

/** Uzly první úrovně sekce: strom, u sekce bez stromu rovnou její položky. */
function uzlySekce(section) {
  return section.strom ?? section.items ?? [];
}

/**
 * Kontrola katalogu, kterou modul spustí při načtení, takže chyba zastaví
 * start serveru. Test ji zkouší na kopiích katalogu (parametr `sekce`).
 * Hlídá to, co by jinak prošlo potichu: isAllowed neznámý klíč pouští, takže
 * překlep v právu odkazu menu by stránku otevřel všem; ze dvou stejných
 * adres by strážce i menu vybraly jednu podle pořadí v katalogu; prázdnou
 * skupinu by menu nemělo kam vést.
 * @throws {Error} se všemi nalezenými chybami najednou
 */
export function overKatalog(sekce = ACCESS_SECTIONS) {
  const chyby = [];
  const listy = [];    // [list, sekce] celého katalogu
  const odkazy = [];   // [odkaz menu, sekce]

  for (const section of sekce) {
    const zarad = (uzel, skupina) => {
      const druh = druhUzlu(uzel);
      if (druh === 'list') listy.push([uzel, section]);
      else if (druh === 'odkaz') odkazy.push([uzel, section]);
      else if (druh === 'skupina') {
        // Název skupiny je její klíč v menu; prázdný by navíc prošel vnořením
        // a normalizace by vnitřní listy do plochého seznamu nedala, strážce
        // by je nemapoval. Vnoření se proto pozná podle null, ne pravdivosti.
        if (!uzel.skupina.trim()) {
          chyby.push(`${section.key}: skupina bez názvu (skupina: ${JSON.stringify(uzel.skupina)})`);
          return;
        }
        if (skupina !== null) {
          chyby.push(`${section.key}: skupina ${uzel.skupina} je vnořená ve skupině ${skupina}, menu má nejvýš tři úrovně`);
          return;
        }
        const vnitrek = Array.isArray(uzel.items) ? uzel.items : [];
        if (!vnitrek.length) chyby.push(`${section.key}: skupina ${uzel.skupina} je prázdná`);
        for (const v of vnitrek) zarad(v, uzel.skupina);
      } else {
        chyby.push(`${section.key}: uzel bez key, odkaz i skupina: ${JSON.stringify(uzel)}`);
      }
      // Mimo strom se nic nenormalizuje: skupina nebo odkaz v `items` by se
      // dostaly do matice jako položka bez klíče.
      if (druh && druh !== 'list' && !section.strom) {
        chyby.push(`${section.key}: skupina nebo odkaz menu patří do stromu (strom), ne do items`);
      }
    };
    for (const uzel of uzlySekce(section)) zarad(uzel, null);
  }

  // Adresy. Cesta, která není řetězec od lomítka, by strážce shodila na
  // každém požadavku; extraPaths jako řetězec by se rozpadl na znaky a „/“
  // by chytilo všechno.
  const adresy = new Map();   // adresa → [{ druh, klic, pravo }]
  const zapis = (adresa, puvod) => {
    if (typeof adresa !== 'string' || !adresa.startsWith('/')) {
      chyby.push(`${puvod.klic}: adresa ${JSON.stringify(adresa)} musí být řetězec začínající /`);
      return;
    }
    adresy.set(adresa, [...(adresy.get(adresa) ?? []), puvod]);
  };
  for (const [list, section] of listy) {
    zapis(list.path, { druh: 'path', klic: list.key });
    if (list.extraPaths !== undefined && !Array.isArray(list.extraPaths)) {
      chyby.push(`${list.key}: extraPaths musí být pole adres`);
    } else {
      for (const extra of list.extraPaths ?? []) zapis(extra, { druh: 'extraPaths', klic: list.key });
    }
    if (section.key === 'ucetnictvi' && typeof list.finance !== 'boolean') {
      chyby.push(`${list.key}: chybí finance: true/false (otevírá položka Finance na domovské stránce?)`);
    }
  }
  for (const [odkaz] of odkazy) zapis(odkaz.path, { druh: 'odkaz', klic: odkaz.odkaz, pravo: odkaz.pravo });

  // Přehled sekce stojí na ostatních stránkách sekce: bez nich by ho isAllowed
  // nepustil nikomu, a dva přehledy by se v menu i v matici pletly.
  for (const section of sekce) {
    const vlastni = listy.filter(([, s]) => s === section).map(([list]) => list);
    const prehledy = vlastni.filter(list => list.prehledSekce);
    if (prehledy.length > 1) chyby.push(`${section.key}: víc přehledů sekce (${prehledy.map(l => l.key).join(', ')})`);
    if (prehledy.length && prehledy.length === vlastni.length) chyby.push(`${section.key}: přehled sekce bez další stránky, kterou by shrnoval`);
  }

  for (const [adresa, puvody] of adresy) {
    if (puvody.length < 2) continue;
    // Jediný dovolený překryv: odkaz menu a extraPaths listu, jehož právem se řídí.
    const odkaz = puvody.find(p => p.druh === 'odkaz');
    const povoleny = puvody.length === 2 && odkaz
      && puvody.some(p => p.druh === 'extraPaths' && p.klic === odkaz.pravo);
    if (!povoleny) {
      chyby.push(`adresa ${adresa} je v katalogu víckrát: ${puvody.map(p => `${p.klic} (${p.druh})`).join(', ')}`);
    }
  }

  // menuPod: jiný list téže sekce, který sám pod nikým není.
  for (const [list, section] of listy) {
    if (list.menuPod === undefined) continue;
    const cil = listy.find(([l, s]) => s === section && l.key === list.menuPod)?.[0];
    if (!cil || cil === list) chyby.push(`${list.key}: menuPod ${JSON.stringify(list.menuPod)} není jiný list sekce ${section.key}`);
    else if (cil.menuPod !== undefined) chyby.push(`${list.key}: menuPod ${list.menuPod} je sám pod jiným listem`);
  }

  // Odkaz menu ukazuje a strážce hlídá týmž listem `pravo`.
  const vsechnyListy = listy.map(([list]) => list);
  for (const [odkaz, section] of odkazy) {
    if (!listy.some(([list, s]) => s === section && list.key === odkaz.pravo)) {
      chyby.push(`odkaz menu ${odkaz.odkaz}: právo ${odkaz.pravo} není list sekce ${section.key}`);
    } else if (najdiPolozku(vsechnyListy, odkaz.path)?.key !== odkaz.pravo) {
      chyby.push(`odkaz menu ${odkaz.odkaz}: strážce mapuje ${odkaz.path} jinam než na ${odkaz.pravo} (patří do jeho extraPaths)`);
    }
  }

  if (chyby.length) throw new Error(`Katalog přístupů (src/access.js):\n- ${chyby.join('\n- ')}`);
}

/**
 * Z listů stromu odvodí ploché `items` v pořadí stromu, bez odkazů menu.
 * List ve skupině dostane jen popis skupiny `skupina: { klic, label }`,
 * ne odkaz na ni: surové objekty katalogu nenesou zpětné odkazy (isAllowed
 * je dohledává podle klíče, viz test/access.test.js).
 */
function normalizujKatalog(sekce) {
  for (const section of sekce) {
    if (!section.strom) continue;
    section.items = [];
    for (const uzel of section.strom) {
      const druh = druhUzlu(uzel);
      if (druh === 'list') section.items.push(uzel);
      if (druh !== 'skupina') continue;
      for (const list of uzel.items.filter(v => druhUzlu(v) === 'list')) {
        list.skupina = { klic: uzel.skupina, label: uzel.label };
        section.items.push(list);
      }
    }
  }
}

overKatalog();
normalizujKatalog(ACCESS_SECTIONS);

// Plochý seznam všech položek i s odkazem na nadřazenou sekci.
export const ACCESS_ITEMS = ACCESS_SECTIONS.flatMap(
  section => section.items.map(item => ({ ...item, section }))
);

/**
 * Podpráva položky s odkazem na položku (`parent`) i sekci. V ACCESS_ITEMS
 * není: nemá cestu, takže ji strážce rout, menu ani hledání stránek nevidí.
 */
export const ACCESS_SUBITEMS = ACCESS_ITEMS.flatMap(
  item => (item.podprava || []).map(sub => ({ ...sub, section: item.section, parent: item }))
);

/** Všechny klíče, které matice ukládá: položky i podpráva. */
export const ACCESS_KEYS = [...ACCESS_ITEMS, ...ACCESS_SUBITEMS].map(i => i.key);

/**
 * Otisk katalogu, který nese formulář matice. Matice ukládá každý klíč
 * katalogu (nezaškrtnutý = false), takže stránka otevřená před nasazením
 * nové položky by ji po nasazení všem vypnula, třeba seed „Všechny systémy“
 * z migrace 061. Formulář s jiným otiskem se neuloží (src/routes/people.js).
 */
// „rozsah-podprojektu“ v otisku: formulář ze stránky otevřené před nasazením
// migrace 079 nese e-shopy místo podprojektů a uložení by lidem výběr smazalo.
export const VERZE_KATALOGU = createHash('sha256').update([...ACCESS_KEYS, 'rozsah-podprojektu'].join('\n')).digest('hex').slice(0, 12);

/**
 * Klíče položek, se kterými jsou vidět Finance na domovské stránce (tržby,
 * náklady, mzdy), v pořadí katalogu. Rozhoduje výslovné `finance: true`
 * u položky, ne výčet výjimek: nová položka Finance neotevře, dokud ji
 * někdo vědomě neoznačí (u Účetnictví je příznak povinný, overKatalog).
 */
export const FINANCNI_KLICE = ACCESS_ITEMS.filter(i => i.finance === true).map(i => i.key);

const ITEMS_BY_KEY = new Map([...ACCESS_ITEMS, ...ACCESS_SUBITEMS].map(i => [i.key, i]));

export function accessItem(key) {
  return ITEMS_BY_KEY.get(key) ?? null;
}

// ── Vyhodnocení práv ────────────────────────────────────────────

/**
 * Vidí uživatel danou položku?
 * @param user  řádek z users, včetně `access` (objekt key → bool)
 * @param item  položka katalogu nebo její klíč
 */
export function isAllowed(user, item) {
  if (!user) return false;
  // Objekt z katalogu se dohledá podle klíče: jen záznam z katalogu nese
  // sekci a u podpráva i položku nad ním (`parent`), syrový objekt
  // z ACCESS_SECTIONS by kontrolu role nebo položky přeskočil.
  const it = typeof item === 'string' ? accessItem(item) : (accessItem(item?.key) ?? item);
  if (!it) return true;               // co katalog nezná, to neomezuje

  // Podpráva rozšiřuje položku, nenahrazuje ji: bez položky neplatí.
  if (it.parent && !isAllowed(user, it.parent)) return false;

  // Přehled sekce sekci sám neotevře: platí jen s aspoň jednou další její
  // stránkou (hlavička souboru). Ostatní pravidla pak platí i pro něj.
  if (it.prehledSekce && !(it.section?.items ?? []).some(i => !i.prehledSekce && isAllowed(user, i))) return false;

  // Role je tvrdší než matice – zaškrtnutí nepovýší uživatele na správce.
  if ((it.adminOnly || it.section?.adminOnly) && !user.is_admin) return false;

  // Pojistka proti zamčení: správce vždy dosáhne na editor přístupů.
  if (it.locked && user.is_admin) return true;

  // Omezený na vybrané podprojekty nevidí stránky bez jejich dat, ani se
  // zaškrtnutím (src/rozsah-eshopu.js). Podpráva dědí položku nad sebou.
  // Správce omezený není (jeOmezeny), i kdyby vlajku v databázi měl.
  if (user.jen_vybrane_eshopy && !user.is_admin && (it.bezEshopu || it.section?.bezEshopu || it.parent?.bezEshopu)) return false;

  const saved = user.access?.[it.key];
  if (saved !== undefined && saved !== null) return Boolean(saved);

  // Bez uloženého záznamu platí „vidí" – jinak by přidání nové sekce
  // odřízlo všechny, dokud by někdo neproklikal matici. U citlivých
  // položek je to ale obráceně: výplatní pásku má vidět ten, komu ji
  // někdo vědomě zpřístupní, ne každý, kdo se náhodou stal správcem.
  return !it.defaultDeny;
}

/** Sekce je vidět, pokud je vidět aspoň jedna její položka. */
export function visibleItems(user, section) {
  return section.items.filter(item => isAllowed(user, { ...item, section }));
}

/**
 * Sekce s plochými položkami, které uživatel vidí – pro hledání stránek
 * (src/hledani.js). Prázdné sekce vypadnou. Menu se skupinami a odkazy
 * menu skládá src/menu.js.
 */
export function visibleSections(user) {
  return ACCESS_SECTIONS
    .map(section => ({ ...section, items: visibleItems(user, section) }))
    .filter(section => section.items.length > 0);
}

// ── Mapování URL → položka katalogu ─────────────────────────────

/**
 * Sedí cesta `pathname` na `base` (přesně, nebo jako podstrom)? Po
 * segmentech: /ucetnictvi/objednavkyX pod /ucetnictvi/objednavky nespadá.
 * Totéž pravidlo používá zvýraznění v menu (src/menu.js).
 */
export function matchesPath(pathname, base, exact) {
  if (pathname === base) return true;
  if (exact) return false;
  return pathname.startsWith(base.endsWith('/') ? base : base + '/');
}

/** Nejdelší shoda URL mezi `polozky` (cesty i extraPaths), jinak null. */
function najdiPolozku(polozky, url) {
  const pathname = String(url || '').split('?')[0].split('#')[0] || '/';
  let best = null;
  let bestLen = -1;

  for (const item of polozky) {
    for (const base of [item.path, ...(item.extraPaths || [])]) {
      // Vadnou adresu ohlásí overKatalog; tady by jen shodila hledání.
      if (typeof base !== 'string') continue;
      if (matchesPath(pathname, base, item.exact) && base.length > bestLen) {
        best = item;
        bestLen = base.length;
      }
    }
  }
  return best;
}

/**
 * Najde položku katalogu, pod kterou spadá URL požadavku.
 * Vrací null pro cesty mimo katalog (API, profil, statika) – ty matice neřeší.
 * Při překryvu vyhrává nejdelší shoda (/nastaveni/eshopy před /nastaveni).
 */
export function matchAccessItem(url) {
  return najdiPolozku(ACCESS_ITEMS, url);
}

// ── Načtení z DB ────────────────────────────────────────────────

/** Uloží celou matici jednoho uživatele; `allowedKeys` je seznam zaškrtnutých. */
export async function saveUserAccess(sql, userId, allowedKeys) {
  const allowed = new Set(allowedKeys);
  const rows = ACCESS_KEYS.map(key => ({
    user_id: userId,
    access_key: key,
    allowed: allowed.has(key),
  }));

  await sql`
    INSERT INTO user_access ${sql(rows, 'user_id', 'access_key', 'allowed')}
    ON CONFLICT (user_id, access_key)
    DO UPDATE SET allowed = EXCLUDED.allowed, updated_at = NOW()
  `;
}

/** Matice více uživatelů najednou: { [user_id]: { [key]: bool } }. */
export async function loadAccessMatrix(sql, userIds) {
  if (!userIds.length) return {};
  const rows = await sql`
    SELECT user_id, access_key, allowed FROM user_access
    WHERE user_id = ANY(${userIds})
  `;
  const out = {};
  for (const id of userIds) out[id] = {};
  for (const r of rows) {
    if (out[r.user_id]) out[r.user_id][r.access_key] = r.allowed;
  }
  return out;
}
