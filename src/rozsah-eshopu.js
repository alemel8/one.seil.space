// Rozsah e-shopů: data kterých e-shopů člověk vidí (migrace 078).
//
// Přístupová matice (src/access.js) rozhoduje, které stránky člověk vidí.
// Tenhle modul rozhoduje, které záznamy na nich: člověk s vlajkou
// users.jen_vybrane_eshopy vidí jen data e-shopů z user_eshopy a nic, co
// k e-shopu nepatří (faktury SEILu, banku, účtenky, firmy bez objednávky nebo
// faktury jeho e-shopu). Kdo vlajku nemá, tomu se nic nemění: všechny funkce
// tu pro něj vrací „bez omezení“ a strážce adres se ho netýká.
//
// Omezení se vynucuje na třech místech:
//
//  1. Stránky bez e-shopu (Banka, Účtenky, Vydané objednávky, Sklad,
//     Nastavení, Lidé & Kultura) mají v katalogu přístupů `bezEshopu` a
//     isAllowed() je omezenému člověku zavře i se zaškrtnutím v matici.
//  2. Adresy jednoho záznamu (detail faktury, objednávky, kontaktu, příloha…)
//     hlídá centrálně strážce `strazRozsahu` podle PRAVIDLA_ADRES: záznam
//     cizího e-shopu vrátí 404, jako by neexistoval (id jdou po sobě).
//  3. Seznamy, součty, exporty a hromadné akce filtrují samy routy přes
//     vRozsahu() / vidiEshop(); v PRAVIDLA_ADRES mají druh 'kod'.
//
// Aby nová adresa neobešla omezení potichu, overPokrytiAdres() při startu
// serveru projde všechny routy pod PREFIXY_S_DATY a každá musí mít pravidlo,
// nebo ji musí zavírat katalog (bod 1). Jinak server nenastartuje.

import { matchAccessItem } from './access.js';

// ── Rozsah uživatele ────────────────────────────────────────────

/** Omezený na vybrané e-shopy? Uživatele načítá strážce v src/server.js. */
export function jeOmezeny(user) {
  return Boolean(user?.jen_vybrane_eshopy);
}

/** Id e-shopů, které omezený člověk vidí; null = bez omezení. */
export function rozsahEshopu(user) {
  if (!jeOmezeny(user)) return null;
  return (user.eshopy ?? []).map(Number).filter(Number.isInteger);
}

/** Vidí záznam e-shopu `shopId`? Záznam bez e-shopu (null) omezený nevidí. */
export function vidiEshop(user, shopId) {
  const rozsah = rozsahEshopu(user);
  if (!rozsah) return true;
  return shopId !== null && shopId !== undefined && rozsah.includes(Number(shopId));
}

/**
 * Podmínka do WHERE: `sloupec` (fragment, např. sql`i.shop_id`) patří
 * e-shopu v rozsahu. Bez omezení TRUE, s prázdným výběrem FALSE; řádek
 * s NULL e-shopem podmínkou neprojde (ANY s NULL není pravda).
 */
export function vRozsahu(sql, user, sloupec) {
  const rozsah = rozsahEshopu(user);
  if (!rozsah) return sql`TRUE`;
  if (!rozsah.length) return sql`FALSE`;
  return sql`(${sloupec} = ANY(${rozsah}::int[]))`;
}

/** E-shopy (objekty s `id`) z výběru, které člověk vidí. */
export function eshopyVRozsahu(user, eshopy) {
  return (eshopy ?? []).filter(e => vidiEshop(user, e.id));
}

// ── Viditelnost záznamů bez vlastního e-shopu ───────────────────

/**
 * Kontakt CRM patří e-shopu, když v něm má účet, objednávku, doklad nebo
 * poptávku. Fragment pro WHERE nad aliasem `c` (crm_contacts).
 */
export function kontaktVRozsahu(sql, user, kontakt = sql`c.id`) {
  const rozsah = rozsahEshopu(user);
  if (!rozsah) return sql`TRUE`;
  if (!rozsah.length) return sql`FALSE`;
  return sql`(
       EXISTS (SELECT 1 FROM crm_contact_shops cs WHERE cs.contact_id = ${kontakt} AND cs.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM shop_orders o WHERE o.crm_contact_id = ${kontakt} AND o.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.crm_contact_id = ${kontakt} AND i.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM poptavky p WHERE p.crm_contact_id = ${kontakt} AND p.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM nakupni_doklady n WHERE n.crm_contact_id = ${kontakt} AND n.shop_id = ANY(${rozsah}::int[]))
  )`;
}

/**
 * Firma CRM patří e-shopu, když má objednávku, doklad (vydaný i přijatý),
 * poptávku nebo nákupní doklad toho e-shopu. Fragment nad aliasem `co`.
 */
export function firmaVRozsahu(sql, user, firma = sql`co.id`) {
  const rozsah = rozsahEshopu(user);
  if (!rozsah) return sql`TRUE`;
  if (!rozsah.length) return sql`FALSE`;
  return sql`(
       EXISTS (SELECT 1 FROM shop_orders o WHERE o.crm_company_id = ${firma} AND o.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.crm_company_id = ${firma} AND i.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM poptavky p WHERE p.crm_company_id = ${firma} AND p.shop_id = ANY(${rozsah}::int[]))
    OR EXISTS (SELECT 1 FROM nakupni_doklady n WHERE n.crm_company_id = ${firma} AND n.shop_id = ANY(${rozsah}::int[]))
  )`;
}

// ── Strážce adres jednoho záznamu ───────────────────────────────

/**
 * Kandidáti na číselné id z parametru adresy. Routy čtou id různě
 * (parseInt, Number, celeCislo) a „0x0a“ nebo „1e1“ dává v každém jiné
 * číslo. Strážce proto zkontroluje všechna, ať routa vezme kterékoli.
 */
export function kandidatiId(hodnota) {
  const s = String(hodnota ?? '');
  const out = new Set();
  for (const n of [parseInt(s, 10), Number(s), Number(s.replace(/\s/g, ''))]) {
    if (Number.isSafeInteger(n) && n > 0 && n <= 2147483647) out.add(n);
  }
  return [...out];
}

/**
 * Pravidlo „záznam tabulky“: dotaz vrátí pro každé nalezené id e-shop
 * (`shop_id`). Žádný řádek = záznam neexistuje a rozhodne routa (404).
 * Aspoň jeden řádek mimo rozsah = odepřít.
 */
function zaznam(dotaz, { cislo = false, param = 'id' } = {}) {
  return {
    druh: 'zaznam',
    async over(sql, params, rozsah) {
      const ids = cislo ? kandidatiId(params[param]) : [String(params[param] ?? '')];
      if (!ids.length) return null;
      const radky = await dotaz(sql, ids);
      if (!radky.length) return null;
      return radky.every(r => r.shop_id !== null && rozsah.includes(Number(r.shop_id)));
    },
  };
}

/** Pravidlo s vlastním dotazem na viditelnost: vrací true/false, nebo null (nenalezeno). */
function viditelnost(fn) {
  return { druh: 'zaznam', over: fn };
}

const ODEPRIT = (duvod) => ({ druh: 'odeprit', duvod });
const KOD = (popis) => ({ druh: 'kod', popis });
const NEUTRALNI = (popis) => ({ druh: 'neutralni', popis });

const faktura = zaznam((sql, ids) => sql`SELECT shop_id FROM accounting_invoices WHERE id = ANY(${ids})`);
const objednavka = zaznam((sql, ids) => sql`SELECT shop_id FROM shop_orders WHERE id = ANY(${ids})`);
const poptavka = zaznam((sql, ids) => sql`SELECT shop_id FROM poptavky WHERE id = ANY(${ids})`);
const nabidka = zaznam((sql, ids) => sql`
  SELECT p.shop_id FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id WHERE n.id = ANY(${ids})`);
const nakupniDoklad = zaznam((sql, ids) => sql`SELECT shop_id FROM nakupni_doklady WHERE id = ANY(${ids})`);
const pletarka = zaznam((sql, ids) => sql`SELECT shop_id FROM pletarky WHERE id = ANY(${ids})`);
const upominka = zaznam((sql, ids) => sql`
  SELECT i.shop_id FROM invoice_reminders r JOIN accounting_invoices i ON i.id = r.invoice_id
   WHERE r.id = ANY(${ids}::int[])`, { cislo: true });
const produktKatalogu = zaznam((sql, ids) => sql`SELECT shop_id FROM katalog_produkty WHERE id = ANY(${ids}::int[])`, { cislo: true });
const kolekce = zaznam((sql, ids) => sql`SELECT shop_id FROM katalog_kolekce WHERE id = ANY(${ids}::int[])`, { cislo: true, param: 'kid' });
const problemObchodu = zaznam((sql, ids) => sql`SELECT shop_id FROM obchod_problemy WHERE id = ANY(${ids}::bigint[])`, { cislo: true, param: 'pid' });
const zaznamSortimentu = zaznam((sql, ids) => sql`SELECT shop_id FROM sortiment_zaznamy WHERE id = ANY(${ids})`, { param: 'zid' });
const slevovyKod = zaznam((sql, ids) => sql`SELECT shop_id FROM slevove_kody WHERE id = ANY(${ids}::int[])`, { cislo: true });
const rucniNaklad = zaznam((sql, ids) => sql`SELECT shop_id FROM marketing_manual_costs WHERE id = ANY(${ids}::int[])`, { cislo: true });

const kontakt = viditelnost(async (sql, params, rozsah, user) => {
  const id = String(params.id ?? '');
  const [k] = await sql`SELECT c.id, ${kontaktVRozsahu(sql, user)} AS vidi FROM crm_contacts c WHERE c.id = ${id}`;
  return k ? k.vidi : null;
});

const firma = viditelnost(async (sql, params, rozsah, user) => {
  const id = String(params.id ?? '');
  const [f] = await sql`SELECT co.id, ${firmaVRozsahu(sql, user)} AS vidi FROM crm_companies co WHERE co.id = ${id}`;
  return f ? f.vidi : null;
});

// Příloha záznamu: e-shop vlastníka. Vlastníci bez e-shopu (osobní záznamy,
// úkoly) se řídí dál jen pravidly src/attachments.js.
const priloha = viditelnost(async (sql, params, rozsah) => {
  const ids = kandidatiId(params.id);
  if (!ids.length) return null;
  const radky = await sql`
    SELECT a.poptavka_id, a.pletarka_id, a.nakupni_doklad_id,
           COALESCE(p.shop_id, pl.shop_id, nd.shop_id) AS shop_id
      FROM attachments a
      LEFT JOIN poptavky        p  ON p.id  = a.poptavka_id
      LEFT JOIN pletarky        pl ON pl.id = a.pletarka_id
      LEFT JOIN nakupni_doklady nd ON nd.id = a.nakupni_doklad_id
     WHERE a.id = ANY(${ids}::int[])`;
  if (!radky.length) return null;
  return radky.every(r => {
    const eshopovy = r.poptavka_id != null || r.pletarka_id != null || r.nakupni_doklad_id != null;
    return !eshopovy || (r.shop_id !== null && rozsah.includes(Number(r.shop_id)));
  });
});

// Soubor dokladu podle jména (/doklady/soubor/): omezený dostane jen
// soubor faktury svého e-shopu. Účtenky a cokoli jiného ne, ani když
// soubor existuje: jména jsou časová razítka a dají se zkoušet.
const souborDokladu = viditelnost(async (sql, params, rozsah) => {
  const nazev = String(params.filename ?? '').split('/').pop();
  const [f] = await sql`
    SELECT bool_and(shop_id = ANY(${rozsah}::int[])) AS vidi
      FROM accounting_invoices WHERE attachment_path = ${nazev} OR pdf_path = ${nazev}`;
  return f?.vidi === true ? true : false;
});

// /media/ vydává soubory dokladů podle jména stejně jako /doklady/soubor/.
// Stránky z něj berou jen profilové fotky; omezený dostane jen ty.
const mediaSoubor = viditelnost(async (sql, params) => {
  const nazev = String(params['*'] ?? '');
  if (!nazev || nazev.includes('/')) return false;
  const [u] = await sql`SELECT 1 AS ok FROM users WHERE photo = ${nazev} LIMIT 1`;
  return Boolean(u);
});

const fotkaKatalogu = viditelnost(async (sql, params, rozsah) => {
  const [f] = await sql`
    SELECT bool_and(p.shop_id = ANY(${rozsah}::int[])) AS vidi, count(*)::int AS n
      FROM katalog_fotky_soubory s
      JOIN katalog_fotky ft ON ft.id = s.fotka_id
      JOIN katalog_produkty p ON p.id = ft.produkt_id
     WHERE s.nazev = ${String(params.nazev ?? '')}`;
  return f.n ? f.vidi : null;
});

/**
 * Pravidla adres pro omezené lidi, klíčem je vzor routy (Fastify url).
 * Druhy:
 *   zaznam     – strážce dohledá e-shop záznamu z parametrů adresy;
 *   kod        – seznam, součet, export nebo hromadná akce: filtruje routa sama;
 *   odeprit    – data bez e-shopu, omezený nedostane nic (403);
 *   neutralni  – žádná data e-shopů (veřejný ARES, stav úlohy).
 * Adresy, které zavírá katalog přístupů (bezEshopu), tu být nemusí.
 */
export const PRAVIDLA_ADRES = Object.freeze({
  // Domovská stránka a hledání
  '/': KOD('domovská stránka: e-shopy a Finance v rozsahu'),
  '/api/prehled/finance': KOD('Finance domovské stránky v rozsahu'),
  '/api/prehled/monitoring': NEUTRALNI('stav VPS a domén, řídí ho matice'),
  '/hledat': KOD('výsledky hledání v rozsahu'),
  '/api/hledat': KOD('výsledky hledání v rozsahu'),

  // Soubory
  '/doklady/soubor/:filename': souborDokladu,
  '/doklady/priloha/:id': priloha,
  '/media/*': mediaSoubor,

  // Účetnictví: přehled
  '/ucetnictvi/prehled': KOD('Finanční přehled v rozsahu'),
  '/api/ucetnictvi/prehled': KOD('Finanční přehled v rozsahu'),
  '/api/cashflow': ODEPRIT('cash flow celé firmy'),

  // Objednávky
  '/ucetnictvi/objednavky': KOD('seznam objednávek v rozsahu'),
  '/ucetnictvi/objednavky/export.csv': KOD('export objednávek v rozsahu'),
  '/ucetnictvi/objednavky/:id': objednavka,
  '/ucetnictvi/objednavky/:id/stitek': objednavka,
  '/ucetnictvi/objednavky/:id/stav': objednavka,
  '/ucetnictvi/objednavky/:id/expedice': objednavka,
  '/ucetnictvi/objednavky/:id/sklad': objednavka,
  '/ucetnictvi/objednavky/:id/poznamka': objednavka,
  '/ucetnictvi/objednavky/:id/generovat-zalohovou-fakturu': objednavka,
  '/ucetnictvi/objednavky/:id/generovat-fakturu': objednavka,
  '/ucetnictvi/objednavky/expedice': KOD('hromadné odeslání do skladu jen objednávek v rozsahu'),
  '/ucetnictvi/objednavky/vybrane/expedice': KOD('vybrané objednávky jen v rozsahu'),
  '/ucetnictvi/objednavky/vybrane/stitky': KOD('vybrané objednávky jen v rozsahu'),
  '/ucetnictvi/migrace': ODEPRIT('převod objednávek z Airtable'),

  // Poptávky a nabídky
  '/ucetnictvi/poptavky': KOD('seznam poptávek v rozsahu'),
  '/ucetnictvi/poptavky/vytvorit': KOD('nová poptávka jen pro e-shop v rozsahu'),
  '/ucetnictvi/poptavky/:id': poptavka,
  '/ucetnictvi/poptavky/:id/*': poptavka,
  '/ucetnictvi/vydane-nabidky': KOD('seznam nabídek v rozsahu'),
  '/ucetnictvi/vydane-nabidky/:id': nabidka,
  '/ucetnictvi/vydane-nabidky/:id/*': nabidka,
  '/ucetnictvi/vydane-poptavky': KOD('seznam v rozsahu'),
  '/ucetnictvi/prijate-nabidky': KOD('seznam v rozsahu'),
  '/ucetnictvi/vydane-poptavky/vytvorit': KOD('jen pro e-shop v rozsahu'),
  '/ucetnictvi/prijate-nabidky/vytvorit': KOD('jen pro e-shop v rozsahu'),
  '/ucetnictvi/vydane-poptavky/:id': nakupniDoklad,
  '/ucetnictvi/vydane-poptavky/:id/*': nakupniDoklad,
  '/ucetnictvi/prijate-nabidky/:id': nakupniDoklad,
  '/ucetnictvi/prijate-nabidky/:id/*': nakupniDoklad,
  '/ucetnictvi/prijate-nabidky/z-poptavky/:id': nakupniDoklad,

  // Vydané faktury a upomínky
  '/ucetnictvi/vydane-faktury': KOD('seznam v rozsahu'),
  '/ucetnictvi/zalohove-faktury': KOD('seznam v rozsahu'),
  '/ucetnictvi/vydane-faktury/vytvorit': KOD('jen řada e-shopu v rozsahu'),
  '/ucetnictvi/vydane-faktury/smazat-vybrane': KOD('jen faktury v rozsahu'),
  '/ucetnictvi/vydane-faktury/export.csv': KOD('export v rozsahu'),
  '/ucetnictvi/vydane-faktury/pohoda-xml': KOD('export v rozsahu'),
  '/ucetnictvi/vydane-faktury/:id': faktura,
  '/ucetnictvi/vydane-faktury/:id/*': faktura,
  '/ucetnictvi/upominky': KOD('seznam v rozsahu'),
  '/ucetnictvi/upominky/:id/*': upominka,
  '/ucetnictvi/sablony-faktur': ODEPRIT('šablony pravidelných faktur SEILu'),

  // Přijaté faktury
  '/ucetnictvi/prijate-faktury': KOD('seznam v rozsahu'),
  '/ucetnictvi/prijate-faktury/vytvorit': KOD('jen pro e-shop v rozsahu'),
  '/ucetnictvi/prijate-faktury/analyze-pdf': NEUTRALNI('jen přečte nahrané PDF, nic neukládá'),
  '/ucetnictvi/prijate-faktury/smazat-vybrane': KOD('jen faktury v rozsahu'),
  '/ucetnictvi/prijate-faktury/export.csv': KOD('export v rozsahu'),
  '/ucetnictvi/prijate-faktury/pohoda-xml': KOD('export v rozsahu'),
  '/ucetnictvi/prijate-faktury/gdrive': ODEPRIT('import z Disku je pro všechny doklady'),
  '/ucetnictvi/prijate-faktury/gdrive/import': ODEPRIT('import z Disku je pro všechny doklady'),
  '/ucetnictvi/prijate-faktury/gdrive/status': ODEPRIT('import z Disku je pro všechny doklady'),
  '/ucetnictvi/prijate-faktury/schranka': ODEPRIT('schránka invoice@ je pro všechny doklady'),
  '/ucetnictvi/prijate-faktury/schranka/:id/znovu': ODEPRIT('schránka invoice@ je pro všechny doklady'),
  '/ucetnictvi/prijate-faktury/:id': faktura,
  '/ucetnictvi/prijate-faktury/:id/*': faktura,

  // CRM
  '/crm/firmy': KOD('seznam firem v rozsahu'),
  '/crm/firmy/vytvorit': ODEPRIT('firmu zakládá člověk bez omezení'),
  '/crm/firmy/doplnit-z-ares': ODEPRIT('hromadné doplnění všech firem'),
  '/crm/firmy/doplnit-z-ares/stav': ODEPRIT('hromadné doplnění všech firem'),
  '/crm/firmy/:id': firma,
  '/crm/firmy/:id/smlouvy/vytvorit': ODEPRIT('smlouvy SEILu nepatří e-shopu'),
  '/crm/firmy/:id/*': firma,
  '/crm/smlouvy/:id': ODEPRIT('smlouvy SEILu nepatří e-shopu'),
  '/crm/smlouvy/:id/*': ODEPRIT('smlouvy SEILu nepatří e-shopu'),
  '/crm/kontakty': KOD('seznam kontaktů v rozsahu'),
  '/crm/kontakty/vytvorit': ODEPRIT('kontakt zakládá člověk bez omezení'),
  '/crm/kontakty/:id': kontakt,
  '/crm/kontakty/:id/*': kontakt,
  '/crm/pletarky': KOD('seznam pletařek v rozsahu'),
  '/crm/pletarky/vytvorit': KOD('jen pro e-shop v rozsahu'),
  '/crm/pletarky/:id': pletarka,
  '/crm/pletarky/:id/*': pletarka,
  '/api/ares/:ico': NEUTRALNI('veřejný rejstřík ARES'),

  // Marketing
  '/marketing': KOD('přehled jen e-shopů v rozsahu'),
  '/api/marketing/prehled': KOD('přehled jen e-shopů v rozsahu'),
  '/marketing/naklady': KOD('e-shop jen v rozsahu'),
  '/marketing/naklady/vytvorit': KOD('e-shop jen v rozsahu'),
  '/marketing/naklady/:id/smazat': rucniNaklad,
  '/marketing/feedy': KOD('e-shop jen v rozsahu'),
  '/marketing/feedy/spustit': KOD('e-shop jen v rozsahu'),
  '/marketing/produkty': KOD('e-shop jen v rozsahu'),
  '/marketing/produkty/export.csv': KOD('e-shop jen v rozsahu'),
  '/marketing/rozpocet': KOD('e-shop jen v rozsahu'),
  '/marketing/sync': KOD('e-shop jen v rozsahu'),
  '/marketing/sync/spustit': KOD('e-shop jen v rozsahu'),

  // Obchod (Sklad zavírá katalog přístupů)
  '/obchod': KOD('rozcestník obchodu'),
  '/obchod/katalog': KOD('e-shop jen v rozsahu'),
  '/obchod/katalog/zalozit': KOD('e-shop jen v rozsahu'),
  '/obchod/katalog/vytvorit': KOD('e-shop jen v rozsahu'),
  '/obchod/katalog/kolekce': KOD('e-shop jen v rozsahu'),
  '/obchod/katalog/kolekce/:kid': kolekce,
  '/obchod/katalog/kolekce/:kid/smazat': kolekce,
  '/obchod/katalog/problemy/:pid/vyresit': problemObchodu,
  '/obchod/katalog/fotky/:nazev': fotkaKatalogu,
  '/obchod/katalog/sortiment': KOD('e-shop jen v rozsahu'),
  '/obchod/katalog/sortiment/hromadne': KOD('e-shop jen v rozsahu'),
  '/obchod/katalog/sortiment/:zid': zaznamSortimentu,
  '/obchod/katalog/:id': produktKatalogu,
  '/obchod/katalog/:id/*': produktKatalogu,
  '/obchod/slevove-kody': KOD('e-shop jen v rozsahu'),
  '/obchod/slevove-kody/:id/ukoncit': slevovyKod,
  '/obchod/nastaveni': KOD('e-shop jen v rozsahu'),
  '/obchod/nastaveni/*': KOD('e-shop jen v rozsahu'),
});

/**
 * Prefixy adres, které nesou data e-shopů nebo účetnictví. Každá routa pod
 * nimi musí mít pravidlo, nebo ji musí zavírat katalog (overPokrytiAdres).
 */
export const PREFIXY_S_DATY = Object.freeze([
  '/ucetnictvi', '/crm', '/marketing', '/obchod', '/doklady', '/media', '/hledat',
  '/api/banka', '/api/cashflow', '/api/ucetnictvi', '/api/marketing', '/api/prehled', '/api/hledat', '/api/ares',
]);

/** Pravidlo pro vzor routy. Vzory „…/:id/*“ v tabulce kryjí všechny podadresy. */
export function pravidloAdresy(vzor) {
  if (Object.hasOwn(PRAVIDLA_ADRES, vzor)) return PRAVIDLA_ADRES[vzor];
  // Nejdelší vzor s hvězdičkou, jehož začátek sedí po segmentech.
  let best = null;
  let bestLen = -1;
  for (const [klic, pravidlo] of Object.entries(PRAVIDLA_ADRES)) {
    if (!klic.endsWith('/*') || klic === '/media/*') continue;
    const zaklad = klic.slice(0, -1);   // včetně koncového lomítka
    if (vzor.startsWith(zaklad) && zaklad.length > bestLen) {
      best = pravidlo;
      bestLen = zaklad.length;
    }
  }
  return best;
}

/** Zavírá adresu omezenému člověku už katalog přístupů (bezEshopu)? */
function zaviraKatalog(vzor) {
  const item = matchAccessItem(vzor);
  return Boolean(item && !item.locked && (item.bezEshopu || item.section?.bezEshopu));
}

const podPrefixem = (vzor) => vzor === '/' || PREFIXY_S_DATY.some(p => vzor === p || vzor.startsWith(p + '/'));

/**
 * Kontrola při startu: každá routa pod PREFIXY_S_DATY má pravidlo, nebo ji
 * zavírá katalog. `routy` jsou vzory (Fastify url) všech metod.
 * @throws {Error} se seznamem nepokrytých adres
 */
export function overPokrytiAdres(routy) {
  const chybi = [...new Set(routy)]
    .filter(podPrefixem)
    .filter(vzor => !pravidloAdresy(vzor) && !zaviraKatalog(vzor))
    .sort();
  if (chybi.length) {
    throw new Error(`Rozsah e-shopů (src/rozsah-eshopu.js): adresy bez pravidla pro omezené lidi:\n- ${chybi.join('\n- ')}`);
  }
}

/**
 * preHandler strážce: omezenému člověku odepře záznam cizího e-shopu (404)
 * a adresy s daty bez e-shopu (403). Ostatních se netýká.
 */
/** Hodnoty parametru eshop z dotazu i těla (i opakované), neprázdné. */
function hodnotyEshopu(request) {
  const out = [];
  for (const zdroj of [request.query, request.body]) {
    const v = zdroj && typeof zdroj === 'object' ? zdroj.eshop : undefined;
    for (const h of Array.isArray(v) ? v : [v]) {
      if (typeof h === 'string' && h.trim()) out.push(h.trim().toLowerCase());
    }
  }
  return out;
}

async function eshopParametruVRozsahu(sql, request, user) {
  const hodnoty = hodnotyEshopu(request);
  if (!hodnoty.length) return true;
  const radky = await sql`SELECT id FROM shops WHERE lower(slug) = ANY(${hodnoty}) OR id::text = ANY(${hodnoty})`;
  return radky.every(r => vidiEshop(user, r.id));
}

export function strazRozsahu(sql) {
  return async function strazRozsahuEshopu(request, reply) {
    const user = request.user;
    if (!jeOmezeny(user)) return;
    const vzor = request.routeOptions?.url;
    if (!vzor) return;
    const pravidlo = pravidloAdresy(vzor);
    if (!pravidlo) return;

    if (pravidlo.druh === 'odeprit') {
      request.log.info({ url: request.url, userId: user.id }, `rozsah e-shopů: ${pravidlo.duvod}`);
      return reply.code(403).send('K těmto datům nemáte přístup: patří k jinému e-shopu nebo k žádnému.');
    }
    if (pravidlo.druh === 'neutralni') return;

    // Parametr eshop (?eshop= nebo pole formuláře, slug i id): e-shop mimo
    // rozsah je nenalezený u každé adresy, ať se kód stránky nemusí spoléhat
    // jen na svůj výběr výchozího e-shopu. Neznámou hodnotu nechá na stránce.
    if (!(await eshopParametruVRozsahu(sql, request, user))) {
      request.log.info({ url: request.url, userId: user.id }, 'rozsah e-shopů: parametr eshop mimo rozsah');
      return reply.code(404).send('Nenalezeno');
    }
    if (pravidlo.druh !== 'zaznam') return;

    const vidi = await pravidlo.over(sql, request.params ?? {}, rozsahEshopu(user), user);
    if (vidi === false) {
      request.log.info({ url: request.url, userId: user.id }, 'rozsah e-shopů: záznam mimo rozsah');
      return reply.code(404).send('Nenalezeno');
    }
  };
}

// ── Načtení a uložení ───────────────────────────────────────────

/** Rozsah více lidí: { [user_id]: { omezeny, eshopy: Set } } pro matici. */
export async function nactiRozsahy(sql, userIds) {
  if (!userIds.length) return {};
  const [lide, vyber] = await Promise.all([
    sql`SELECT id, jen_vybrane_eshopy FROM users WHERE id = ANY(${userIds})`,
    sql`SELECT user_id, shop_id FROM user_eshopy WHERE user_id = ANY(${userIds})`,
  ]);
  const out = {};
  for (const u of lide) out[u.id] = { omezeny: u.jen_vybrane_eshopy, eshopy: new Set() };
  for (const r of vyber) out[r.user_id]?.eshopy.add(r.shop_id);
  return out;
}

/** Uloží rozsah jednoho člověka: vlajku a celý výběr e-shopů. */
export async function ulozRozsah(sql, userId, { omezeny, eshopy }) {
  await sql`UPDATE users SET jen_vybrane_eshopy = ${Boolean(omezeny)}, updated_at = NOW() WHERE id = ${userId}`;
  const ids = [...new Set(eshopy)].map(Number).filter(Number.isInteger);
  await sql`DELETE FROM user_eshopy WHERE user_id = ${userId} AND NOT (shop_id = ANY(${ids}::int[]))`;
  if (ids.length) {
    await sql`
      INSERT INTO user_eshopy (user_id, shop_id)
      SELECT ${userId}, s.id FROM shops s WHERE s.id = ANY(${ids}::int[])
      ON CONFLICT DO NOTHING`;
  }
}
