// Přístupová matice – katalog sekcí systému a vyhodnocení práv.
//
// Jeden zdroj pravdy pro tři místa: matici v Lidé & Kultura → Přístupy,
// položky v levém menu a strážce rout na serveru. Kdo přidá novou sekci do
// sidebaru, přidá ji i sem – jinak ji matice nezná a zůstane přístupná všem.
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
    items: [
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
    items: [
      { key: 'ucetnictvi.prehled',         label: 'Finanční přehled', path: '/ucetnictvi/prehled' },
      // Poptávky nesou osobní údaje zákazníků; výchozí práva převzala z Přijatých objednávek (migrace 058).
      // Bez Všech systémů vidí jen poptávky systémů, ke kterým je přiřazený, a ty, které vyřizuje (src/poptavky.js).
      {
        key: 'ucetnictvi.poptavky', label: 'Poptávky', path: '/ucetnictvi/poptavky',
        podprava: [
          // Jednatel (rozhodnutí majitele 5. 12. 2026). Při nasazení dostali současní správci (migrace 061).
          { key: 'ucetnictvi.poptavky-vse', label: 'Všechny systémy', adminOnly: true, defaultDeny: true,
            popis: 'vidí poptávky všech systémů i bez e-shopu; push jen u systému bez člověka a u poptávky bez e-shopu' },
        ],
      },
      { key: 'ucetnictvi.objednavky',      label: 'Přijaté objednávky', path: '/ucetnictvi/objednavky', extraPaths: ['/ucetnictvi/migrace'] },
      // Dřív Fakturační podklady v Lidé & Kultura (klíč lide.podklady, migrace 054).
      // Částky jsou výdělky konkrétních lidí, proto zůstává jen pro správce.
      { key: 'ucetnictvi.vydane-objednavky', label: 'Vydané objednávky', path: '/ucetnictvi/vydane-objednavky', adminOnly: true },
      // Hromadné mazání ze seznamu jen pro jednatele (rozhodnutí majitele 5. 12. 2026),
      // seed migrace 063. Jednotlivou fakturu na detailu smaže každý, kdo seznam vidí.
      {
        key: 'ucetnictvi.prijate-faktury', label: 'Přijaté faktury', path: '/ucetnictvi/prijate-faktury',
        podprava: [
          { key: 'ucetnictvi.prijate-faktury-mazani', label: 'Hromadné mazání', adminOnly: true, defaultDeny: true,
            popis: 'jednatel: smaže v seznamu víc vybraných faktur najednou' },
        ],
      },
      {
        key: 'ucetnictvi.vydane-faktury', label: 'Vydané faktury', path: '/ucetnictvi/vydane-faktury',
        podprava: [
          { key: 'ucetnictvi.vydane-faktury-mazani', label: 'Hromadné mazání', adminOnly: true, defaultDeny: true,
            popis: 'jednatel: smaže v seznamu víc vybraných faktur najednou' },
        ],
      },
      { key: 'ucetnictvi.upominky',        label: 'Upomínky',         path: '/ucetnictvi/upominky' },
      { key: 'ucetnictvi.uctenky',         label: 'Účtenky',          path: '/ucetnictvi/uctenky' },
      { key: 'ucetnictvi.banka',           label: 'Banka',            path: '/ucetnictvi/banka', extraPaths: ['/api/banka'] },
    ],
  },
  {
    key: 'crm',
    label: 'CRM',
    items: [
      { key: 'crm.firmy',    label: 'Firmy',    path: '/crm/firmy', extraPaths: ['/crm/smlouvy'] },
      { key: 'crm.kontakty', label: 'Kontakty', path: '/crm/kontakty' },
      // Registrované pletařky Dílny (src/pletarky.js). Profil a ukázky práce jsou osobní
      // údaje: výchozí práva převzala z Kontaktů (migrace 065) a bez práva neotevře
      // ukázku přes /doklady/priloha ani správce (src/routes/documents.js).
      { key: 'crm.pletarky', label: 'Pletařky', path: '/crm/pletarky' },
    ],
  },
  {
    key: 'marketing',
    label: 'Marketing',
    items: [
      { key: 'marketing.prehled', label: 'Přehled',       path: '/marketing' },
      { key: 'marketing.naklady', label: 'Ruční náklady', path: '/marketing/naklady' },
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
      { key: 'prace.muj-cas', label: 'Můj čas', path: '/prace', exact: true },
      { key: 'prace.ukoly',   label: 'Úkoly',   path: '/prace/ukoly' },
      { key: 'prace.vykazy',  label: 'Výkazy',  path: '/prace/vykazy' },
    ],
  },
  {
    key: 'nastaveni',
    label: 'Nastavení',
    adminOnly: true,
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
    items: [
      { key: 'lide.tym',       label: 'Tým',                 path: '/lide/tym' },
      { key: 'lide.ekonomika', label: 'Ekonomika lidí',      path: '/lide/ekonomika', defaultDeny: true },
      { key: 'lide.mzdy',      label: 'Mzdy',                path: '/lide/mzdy',      defaultDeny: true },
      // Editor přístupů si nelze odebrat – viz isAllowed()
      { key: 'lide.pristupy',  label: 'Přístupy',            path: '/lide/pristupy', locked: true },
    ],
  },
];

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
export const VERZE_KATALOGU = createHash('sha256').update(ACCESS_KEYS.join('\n')).digest('hex').slice(0, 12);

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

  // Role je tvrdší než matice – zaškrtnutí nepovýší uživatele na správce.
  if ((it.adminOnly || it.section?.adminOnly) && !user.is_admin) return false;

  // Pojistka proti zamčení: správce vždy dosáhne na editor přístupů.
  if (it.locked && user.is_admin) return true;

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
 * Strom katalogu ořezaný na to, co uživatel vidí – pro sidebar.
 * Prázdné sekce vypadnou.
 */
export function visibleSections(user) {
  return ACCESS_SECTIONS
    .map(section => ({ ...section, items: visibleItems(user, section) }))
    .filter(section => section.items.length > 0);
}

// ── Mapování URL → položka katalogu ─────────────────────────────

/** Sedí cesta `pathname` na `base` (přesně, nebo jako podstrom)? */
function matchesPath(pathname, base, exact) {
  if (pathname === base) return true;
  if (exact) return false;
  return pathname.startsWith(base.endsWith('/') ? base : base + '/');
}

/**
 * Najde položku katalogu, pod kterou spadá URL požadavku.
 * Vrací null pro cesty mimo katalog (API, profil, statika) – ty matice neřeší.
 * Při překryvu vyhrává nejdelší shoda (/nastaveni/eshopy před /nastaveni).
 */
export function matchAccessItem(url) {
  const pathname = String(url || '').split('?')[0].split('#')[0] || '/';
  let best = null;
  let bestLen = -1;

  for (const item of ACCESS_ITEMS) {
    for (const base of [item.path, ...(item.extraPaths || [])]) {
      if (matchesPath(pathname, base, item.exact) && base.length > bestLen) {
        best = item;
        bestLen = base.length;
      }
    }
  }
  return best;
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
