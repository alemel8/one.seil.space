// Globální hledání napříč systémem (pole v horní liště, stránka /hledat).
//
// Čistá logika bez Fastify: skupiny výsledků, jejich dotazy a filtrování
// podle přístupové matice. Routy jsou v src/routes/hledani.js.
//
// Smlouva „hledání = seznam“: skupina hledá přesně v těch sloupcích, ve
// kterých filtruje seznam, na který odkazuje „Všechny v seznamu“ – kdo
// najde firmu podle IČO tady, musí ji najít i v seznamu firem. Kdo přidá
// sloupec sem, přidá ho i do filtru seznamu (a naopak).
//
// Práva: skupina se vůbec nedotáže, když uživatel nesmí na její seznam
// (isAllowed s týmž klíčem, kterým strážce rout hlídá URL detailu). Proto
// /hledat nepatří do katalogu v access.js – nemá vlastní data.

import { ukolVRozsahu } from './ukoly.js';
import { ACCESS_KEYS, isAllowed, visibleSections } from './access.js';
import { PODKLAD_STAVY } from './hr.js';
import { popisStavu, rozsahPoptavek } from './poptavky.js';
import { firmaVRozsahu, kontaktVRozsahu, projektVRozsahu, vRozsahu } from './rozsah-eshopu.js';
import { popisStavuNabidky, rozsahNabidek, zobrazenyStav } from './nabidky.js';
import { DRUHY_NAKUPU, hledaniNakupu, popisStavuNakupu } from './nakupni-doklady.js';
import { posledniZalohova } from './expedice.js';
import { stavPrehleduSql } from './stav-prehledu.js';
import { tonStavu } from './stavy.js';

export const MIN_DELKA = 2;
export const MAX_DELKA = 100;

/**
 * Jen řetězec (`?q=a&q=b` dá pole), bez NUL (Postgres ho v parametru
 * odmítne a stránka by spadla na 500), sbalené mezery, oříznuté.
 */
export function normalizujDotaz(vstup) {
  if (typeof vstup !== 'string') return '';
  return vstup.replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_DELKA);
}

/** `%` a `_` jsou v LIKE zástupné znaky, `\` je výchozí escape. */
export function escapujLike(s) {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

/** Bez diakritiky a malými písmeny – pro hledání v názvech stránek katalogu. */
export function bezDiakritiky(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

const datum  = (d) => (d ? new Date(d).toLocaleDateString('cs-CZ') : '');
const castka = (n) => (n == null ? '' : Number(n).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' Kč');
const spoj   = (...casti) => casti.filter(Boolean).join(' · ');
const jmeno  = (r) => [r.first_name, r.last_name].filter(Boolean).join(' ').trim();

const STAVY_OBJEDNAVKY = Object.fromEntries(PODKLAD_STAVY);
const STAVY_UKOLU = { todo: 'Nezačato', in_progress: 'Pracuje se', testing: 'Testuje se', on_hold: 'Odloženo', done: 'Hotovo' };

/**
 * Skupina nákupních dokladů jednoho druhu (vydané poptávky, přijaté
 * nabídky, vydané objednávky zboží). Hledá týmiž sloupci jako filtr seznamu (hledaniNakupu
 * v src/nakupni-doklady.js): číslo dokladu i navázaného dokladu, předmět,
 * číslo nabídky dodavatele, název a IČO dodavatele. Seznam otevře záložku
 * Vše, ať najde i uzavřené.
 */
function skupinaNakupu(klic, druh, nazev = DRUHY_NAKUPU[druh].seznam) {
  const cfg = DRUHY_NAKUPU[druh];
  return {
    klic, nazev, pravo: cfg.pravo,
    odkazSeznam: (q) => `${cfg.cesta}?q=${encodeURIComponent(q)}&tab=vse`,
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT d.id, d.cislo, d.nazev, d.stav, d.datum, d.shop_id, f.name AS firma, s.name AS eshop
        FROM nakupni_doklady d
        LEFT JOIN crm_companies f ON f.id = d.crm_company_id
        LEFT JOIN shops s ON s.id = d.shop_id
       WHERE d.druh = ${druh} AND ${hledaniNakupu(sql, vzor)} AND ${vRozsahu(sql, user, sql`d.shop_id`)}
       ORDER BY d.created_at DESC, d.id DESC LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: spoj(r.cislo, r.nazev || r.firma),
      popis: spoj(r.firma, r.shop_id ? r.eshop : 'SEIL', datum(r.datum)),
      url: `${cfg.cesta}/${r.id}`, stitek: popisStavuNakupu(druh, r.stav),
    }),
  };
}

/**
 * Skupiny výsledků v pořadí, v jakém se ukazují. `pravo` je klíč položky
 * z ACCESS_SECTIONS; `dotaz` dostane LIKE vzor, limit a uživatele (rozsah
 * dat uvnitř sekce, třeba poptávky jen svých systémů); `polozka` převede
 * řádek na { titulek, popis, url, stitek }; `odkazSeznam` dostane dotaz
 * a nalezené řádky (objednávky podle nich volí e-shop).
 */
export const SKUPINY = [
  {
    klic: 'firmy', nazev: 'Firmy', pravo: 'crm.firmy',
    odkazSeznam: (q) => `/crm/firmy?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT co.id, co.name, co.company_type, co.ico, co.city
        FROM crm_companies co
       WHERE (co.name ILIKE ${vzor} OR co.city ILIKE ${vzor} OR co.country ILIKE ${vzor} OR co.ico ILIKE ${vzor})
         AND ${firmaVRozsahu(sql, user)}
       ORDER BY co.name LIMIT ${limit}`,
    polozka: (r) => ({ titulek: r.name, popis: spoj(r.ico && `IČO ${r.ico}`, r.city), url: `/crm/firmy/${r.id}`, stitek: r.company_type || '' }),
  },
  {
    klic: 'kontakty', nazev: 'Kontakty', pravo: 'crm.kontakty',
    odkazSeznam: (q) => `/crm/kontakty?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT c.id, c.first_name, c.last_name, c.email, c.phone, co.name AS firma
        FROM crm_contacts c LEFT JOIN crm_companies co ON co.id = c.company_id
       WHERE (c.first_name ILIKE ${vzor} OR c.last_name ILIKE ${vzor} OR c.email ILIKE ${vzor} OR c.phone ILIKE ${vzor})
         AND ${kontaktVRozsahu(sql, user)}
       ORDER BY c.last_name, c.first_name LIMIT ${limit}`,
    polozka: (r) => ({ titulek: jmeno(r) || r.email || '–', popis: spoj(r.email, r.firma), url: `/crm/kontakty/${r.id}`, stitek: '' }),
  },
  {
    // Hledá v týchž sloupcích jako filtr seznamu (podminkaPoptavek v src/poptavky.js),
    // telefon i bez mezer, a jen v poptávkách, které uživatel smí vidět
    // (rozsahPoptavek). Seznam otevře záložku Vše, ať najde i uzavřené.
    klic: 'poptavky', nazev: 'Přijaté poptávky', pravo: 'ucetnictvi.poptavky',
    odkazSeznam: (q) => `/ucetnictvi/poptavky?q=${encodeURIComponent(q)}&tab=vse`,
    dotaz: (sql, vzor, limit, user) => {
      const cislice = vzor.replace(/\D/g, '');
      const vzorTelefonu = cislice.length >= 3 ? `%${cislice}%` : null;
      return sql`
        SELECT p.id, p.cislo, p.nazev, p.stav, p.jmeno, p.firma, p.email, p.telefon, p.prijato_at, s.name AS eshop
          FROM poptavky p LEFT JOIN shops s ON s.id = p.shop_id
         WHERE (p.cislo ILIKE ${vzor} OR p.jmeno ILIKE ${vzor} OR p.email ILIKE ${vzor}
            OR p.telefon ILIKE ${vzor} OR p.firma ILIKE ${vzor} OR p.nazev ILIKE ${vzor}
            OR (${vzorTelefonu}::text IS NOT NULL AND regexp_replace(p.telefon, '\\D', '', 'g') LIKE ${vzorTelefonu}))
           AND ${rozsahPoptavek(sql, user)}
         ORDER BY p.prijato_at DESC, p.id DESC LIMIT ${limit}`;
    },
    polozka: (r) => ({
      titulek: spoj(r.cislo, r.nazev || r.jmeno || r.firma || r.email),
      popis: spoj(r.eshop || 'SEIL', datum(r.prijato_at), r.jmeno || r.firma || r.email || r.telefon),
      url: `/ucetnictvi/poptavky/${r.id}`, stitek: popisStavu(r.stav),
    }),
  },
  skupinaNakupu('vydane-poptavky', 'vydana_poptavka'),
  skupinaNakupu('prijate-nabidky', 'prijata_nabidka'),
  {
    // Hledá v týchž sloupcích jako filtr seznamu (podminkaNabidek v src/nabidky.js):
    // číslo nabídky i poptávky, telefon i bez mezer, jen v nabídkách poptávek,
    // které uživatel smí vidět. Seznam otevře záložku Vše, ať najde i uzavřené.
    klic: 'vydane-nabidky', nazev: 'Vydané nabídky', pravo: 'ucetnictvi.vydane-nabidky',
    odkazSeznam: (q) => `/ucetnictvi/vydane-nabidky?q=${encodeURIComponent(q)}&tab=vse`,
    dotaz: (sql, vzor, limit, user) => {
      const cislice = vzor.replace(/\D/g, '');
      const vzorTelefonu = cislice.length >= 3 ? `%${cislice}%` : null;
      return sql`
        SELECT n.id, n.cislo, n.nazev, n.stav, n.plati_do, n.jmeno, n.firma, n.email, n.telefon, n.created_at,
               p.cislo AS poptavka_cislo, s.name AS eshop
          FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id LEFT JOIN shops s ON s.id = p.shop_id
         WHERE (n.cislo ILIKE ${vzor} OR p.cislo ILIKE ${vzor} OR n.jmeno ILIKE ${vzor} OR n.email ILIKE ${vzor}
            OR n.telefon ILIKE ${vzor} OR n.firma ILIKE ${vzor} OR n.nazev ILIKE ${vzor}
            OR (${vzorTelefonu}::text IS NOT NULL AND regexp_replace(n.telefon, '\\D', '', 'g') LIKE ${vzorTelefonu}))
           AND ${rozsahNabidek(sql, user)}
         ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit}`;
    },
    polozka: (r) => ({
      titulek: spoj(r.cislo, r.nazev || r.jmeno || r.firma || r.email),
      popis: spoj(r.eshop || 'SEIL', datum(r.created_at), `k poptávce ${r.poptavka_cislo}`),
      url: `/ucetnictvi/vydane-nabidky/${r.id}`, stitek: popisStavuNabidky(zobrazenyStav(r)),
    }),
  },
  {
    klic: 'objednavky', nazev: 'Přijaté objednávky', pravo: 'ucetnictvi.objednavky',
    // Seznam bez parametru je celkový přehled všech e-shopů. Když všechny
    // nalezené objednávky patří jednomu e-shopu, odkaz ho předá; jinak vede
    // na celkový přehled, kde je u každé objednávky logo e-shopu.
    odkazSeznam: (q, radky = []) => {
      const slugy = new Set(radky.map((r) => r.eshop_slug));
      const slug = slugy.size === 1 ? [...slugy][0] : null;
      const p = [`q=${encodeURIComponent(q)}`];
      if (slug) p.push(`eshop=${encodeURIComponent(slug)}`);
      return `/ucetnictvi/objednavky?${p.join('&')}`;
    },
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT o.id, o.order_number, ${stavPrehleduSql(sql)} AS status, o.first_name, o.last_name, o.company, o.email,
             o.total_price, o.created_at, s.name AS eshop, s.slug AS eshop_slug
        FROM shop_orders o JOIN shops s ON s.id = o.shop_id
        ${posledniZalohova(sql)}
       WHERE (o.order_number ILIKE ${vzor} OR o.first_name ILIKE ${vzor} OR o.last_name ILIKE ${vzor}
          OR o.email ILIKE ${vzor} OR o.phone ILIKE ${vzor} OR o.invoice_number ILIKE ${vzor} OR o.company ILIKE ${vzor})
         AND ${vRozsahu(sql, user, sql`o.shop_id`)}
       ORDER BY o.created_at DESC LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: spoj(`#${r.order_number}`, r.company || jmeno(r) || r.email),
      popis: spoj(r.eshop, datum(r.created_at), castka(r.total_price)),
      url: `/ucetnictvi/objednavky/${r.id}`, stitek: r.status || '', ton: tonStavu(r.status),
    }),
  },
  {
    // Hledá v týchž sloupcích jako filtr seznamu (podminkaPodkladu v src/hr.js).
    klic: 'vydane-objednavky', nazev: 'Vydané objednávky – práce', pravo: 'ucetnictvi.vydane-objednavky',
    odkazSeznam: (q) => `/ucetnictvi/vydane-objednavky?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit) => sql`
      SELECT w.id, w.title, w.status, w.report_date, w.total_amount, w.currency,
             u.first_name, u.last_name, c.name AS firma,
             ARRAY(SELECT p.project_code FROM hr_work_report_projects p
                    WHERE p.report_id = w.id ORDER BY p.project_code) AS kody
        FROM hr_work_reports w
        JOIN users u ON u.id = w.user_id
        LEFT JOIN crm_companies c ON c.id = w.crm_company_id
       WHERE w.title ILIKE ${vzor} OR w.invoice_number ILIKE ${vzor} OR c.name ILIKE ${vzor}
          OR EXISTS (SELECT 1 FROM hr_work_report_projects p WHERE p.report_id = w.id AND p.project_code ILIKE ${vzor})
       ORDER BY w.report_date DESC, w.id DESC LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: (r.kody || []).join(', ') || r.title || 'Vydaná objednávka',
      popis: spoj(r.firma, jmeno(r), datum(r.report_date),
        r.total_amount == null ? '' : Number(r.total_amount).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          + ' ' + (!r.currency || r.currency === 'CZK' ? 'Kč' : r.currency)),
      url: `/ucetnictvi/vydane-objednavky/${r.id}`, stitek: STAVY_OBJEDNAVKY[r.status] || '',
    }),
  },
  skupinaNakupu('vydane-objednavky-zbozi', 'vydana_objednavka', 'Vydané objednávky – zboží'),
  {
    klic: 'vydane-faktury', nazev: 'Vydané faktury', pravo: 'ucetnictvi.vydane-faktury',
    // Vydané a zálohové faktury mají každá svůj seznam. Samé zálohové vedou na
    // Zálohové faktury, jinak Vydané: odznak záložky Zálohové tam řekne, kolik shod je u nich.
    odkazSeznam: (q, radky = []) => `${radky.length && radky.every(r => r.type === 'proforma')
      ? '/ucetnictvi/zalohove-faktury'
      : radky.length && radky.every(r => r.type === 'dobropis') ? '/ucetnictvi/dobropisy' : '/ucetnictvi/vydane-faktury'}?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT id, number, type, status, client_name, issue_date, total_amount
        FROM accounting_invoices
       WHERE type IN ('issued', 'proforma', 'dobropis') AND (number ILIKE ${vzor} OR client_name ILIKE ${vzor} OR client_ico ILIKE ${vzor} OR notes ILIKE ${vzor})
         AND ${vRozsahu(sql, user, sql`shop_id`)}
       ORDER BY issue_date DESC, number DESC LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: r.number, popis: spoj(r.client_name, datum(r.issue_date), castka(r.total_amount)),
      url: `/ucetnictvi/vydane-faktury/${r.id}`, stitek: r.type === 'proforma' ? 'Zálohová' : r.type === 'dobropis' ? 'Dobropis' : (r.status || ''),
    }),
  },
  {
    klic: 'prijate-faktury', nazev: 'Přijaté faktury', pravo: 'ucetnictvi.prijate-faktury',
    odkazSeznam: (q) => `/ucetnictvi/prijate-faktury?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT id, internal_number, number, status, supplier, issue_date, total_amount
        FROM accounting_invoices
       WHERE type = 'received' AND (internal_number ILIKE ${vzor} OR number ILIKE ${vzor} OR supplier_number ILIKE ${vzor} OR supplier ILIKE ${vzor} OR supplier_ico ILIKE ${vzor} OR notes ILIKE ${vzor})
         AND ${vRozsahu(sql, user, sql`shop_id`)}
       ORDER BY issue_date DESC LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: r.internal_number || r.number, popis: spoj(r.supplier, datum(r.issue_date), castka(r.total_amount)),
      url: `/ucetnictvi/prijate-faktury/${r.id}`, stitek: r.status || '',
    }),
  },
  {
    klic: 'uctenky', nazev: 'Účtenky', pravo: 'ucetnictvi.uctenky',
    odkazSeznam: (q) => `/ucetnictvi/uctenky?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit) => sql`
      SELECT id, vendor, number, receipt_date, category, total_amount, status
        FROM receipts
       WHERE internal_number ILIKE ${vzor} OR vendor ILIKE ${vzor} OR vendor_ico ILIKE ${vzor} OR number ILIKE ${vzor} OR notes ILIKE ${vzor}
       ORDER BY receipt_date DESC, id DESC LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: r.vendor || r.number || 'Účtenka', popis: spoj(r.vendor && r.number, datum(r.receipt_date), r.category, castka(r.total_amount)),
      url: `/ucetnictvi/uctenky/${r.id}`, stitek: r.status || '',
    }),
  },
  {
    klic: 'projekty', nazev: 'Projekty', pravo: 'projekty.seznam',
    odkazSeznam: (q) => `/projekty?q=${encodeURIComponent(q)}`,
    // Omezený na podprojekty jen projekty se svým podprojektem (src/rozsah-eshopu.js).
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT p.id, p.name, p.status, c.name AS firma
        FROM projects p JOIN crm_companies c ON c.id = p.company_id
       WHERE (p.name ILIKE ${vzor} OR c.name ILIKE ${vzor})
         AND ${projektVRozsahu(sql, user)}
       ORDER BY p.modified_at DESC LIMIT ${limit}`,
    polozka: (r) => ({ titulek: r.name, popis: r.firma || '', url: `/projekty/${r.id}`, stitek: r.status || '' }),
  },
  {
    klic: 'ukoly', nazev: 'Úkoly', pravo: 'prace.ukoly',
    // Jako /prace/ukoly: správce všechny, ostatní jen svoje (src/ukoly.js);
    // `vse=1` kvůli tomu, že seznam bez něj skrývá hotové.
    odkazSeznam: (q) => `/prace/ukoly?q=${encodeURIComponent(q)}&vse=1`,
    dotaz: (sql, vzor, limit, user) => sql`
      SELECT t.id, t.code, t.summary, t.status, c.name AS klient
        FROM tasks t LEFT JOIN crm_companies c ON c.id = t.company_id
       WHERE (t.summary ILIKE ${vzor} OR t.code ILIKE ${vzor}) AND ${ukolVRozsahu(sql, user)}
       ORDER BY (t.status = 'done'), t.modified_at DESC LIMIT ${limit}`,
    polozka: (r) => ({ titulek: spoj(r.code, r.summary) || 'Úkol', popis: r.klient || '', url: `/prace/ukoly/${r.id}`, stitek: STAVY_UKOLU[r.status] || '' }),
  },
  {
    klic: 'tym', nazev: 'Tým', pravo: 'lide.tym',
    odkazSeznam: (q) => `/lide/tym?q=${encodeURIComponent(q)}`,
    dotaz: (sql, vzor, limit) => sql`
      SELECT public_id, first_name, last_name, email, is_admin, is_active
        FROM users
       WHERE first_name ILIKE ${vzor} OR last_name ILIKE ${vzor} OR email ILIKE ${vzor}
       ORDER BY last_name, first_name LIMIT ${limit}`,
    polozka: (r) => ({
      titulek: jmeno(r) || r.email, popis: r.email, url: `/lide/tym/${r.public_id}`,
      stitek: r.is_admin ? 'Správce' : (r.is_active === false ? 'Neaktivní' : ''),
    }),
  },
];

for (const s of SKUPINY) {
  // Překlep v právu by skupinu otevřel všem – isAllowed neznámý klíč neomezuje.
  if (!ACCESS_KEYS.includes(s.pravo)) throw new Error(`Hledání: skupina ${s.klic} má právo mimo katalog: ${s.pravo}`);
}

/** Skupiny, na jejichž seznam uživatel smí. */
export function povoleneSkupiny(user) {
  return SKUPINY.filter((s) => isAllowed(user, s.pravo));
}

/**
 * Stránky z katalogu přístupové matice (visibleSections), na které uživatel
 * vidí – včetně těch mimo levé menu (např. /trade). Porovnání bez
 * diakritiky, ať „ucetnictvi“ najde Účetnictví. Dotaz už je normalizovaný.
 */
export function hledejStranky(user, q) {
  const hledany = bezDiakritiky(q);
  if (!hledany) return [];
  const polozky = [];
  for (const section of visibleSections(user)) {
    for (const item of section.items) {
      if (!bezDiakritiky(`${section.label} ${item.label}`).includes(hledany)) continue;
      polozky.push({ titulek: item.label, popis: item.label === section.label ? '' : section.label, url: item.path, stitek: '' });
    }
  }
  return polozky;
}

/**
 * Výsledky po skupinách: [{ klic, nazev, odkazSeznam, polozky, plny }].
 * `plny` = skupina dosáhla limitu, seznam má víc. Pod MIN_DELKA se do
 * databáze nejde vůbec.
 */
export async function hledej(sql, user, vstup, { limitNaSkupinu = 10 } = {}) {
  const q = normalizujDotaz(vstup);
  if (q.length < MIN_DELKA) return [];
  const limit = Math.min(50, Math.max(1, limitNaSkupinu | 0));
  const vzor = '%' + escapujLike(q) + '%';

  const povolene = povoleneSkupiny(user);
  const radky = await Promise.all(povolene.map((s) => s.dotaz(sql, vzor, limit, user)));

  const skupiny = [];
  const stranky = hledejStranky(user, q);
  if (stranky.length) {
    skupiny.push({ klic: 'stranky', nazev: 'Stránky', odkazSeznam: '', polozky: stranky.slice(0, limit), plny: stranky.length > limit });
  }
  povolene.forEach((s, i) => {
    if (!radky[i].length) return;
    skupiny.push({
      klic: s.klic, nazev: s.nazev, odkazSeznam: s.odkazSeznam(q, radky[i]),
      polozky: radky[i].map(s.polozka), plny: radky[i].length >= limit,
    });
  });
  return skupiny;
}
