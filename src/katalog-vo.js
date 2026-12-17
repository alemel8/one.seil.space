// ============================================================
// Katalog e-shopu pro řádky vydané objednávky zboží
// ============================================================
//
// Zadání majitele 17. 12. 2026: položku do vydané objednávky zboží vybírat
// z katalogu e-shopu rozbalovací nabídkou s hledáním, ne psát volný text.
// Rozhodnutí: novou položku jen z katalogu; řádky, které v katalogu nejsou
// (starší, ručně psané), zůstanou a jde u nich měnit počet a cenu nebo je
// odstranit. Objednávka bez e-shopu nebo e-shop bez katalogu píše dál volný
// text.
//
// Katalog je sortiment e-shopu v One SEIL (sortiment_zaznamy, migrace 075),
// i dokud ho vede Airtable (import jen čte):
//
//  - Dílna (schéma dilna): varianty. Název jako na dokladu webu
//    (nazevNaDoklad v eshop-dilnavlnenka.cz: „Značka Produkt - Odstín
//    (č. 123)“), kód řádku = kód dodavatele, jinak SKU. Balíčky ne: skládají
//    se z variant, u dodavatele se neobjednávají.
//  - Toneráček (schéma toneracek): produkty, kód řádku = ID dodavatele (kód
//    TOP), jinak SKU. Multipacky a akční kupóny ne.
//
// Kód řádku je tentýž jako u řádků z přijatých objednávek (Objednat
// u dodavatele, src/objednat-u-dodavatele.js; plán TOP, src/plan-nakupu.js):
// podle něj se řádek páruje s položkami objednávek (Objednáno, rozpad,
// štítky) a se skladovou kartou.
//
// Jen čtení. Volá ho detail VO (výběr v řádcích, GET …/:id/katalog) a uložení
// (kontrola, že nový řádek je z katalogu), src/routes/nakupni-doklady.js.

import { nastaveniSortimentu } from './sortiment.js';
import { LIMITY_NAKUPU } from './nakupni-doklady.js';

const razeni = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });
const text = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const odkazy = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** Kód velkými písmeny bez okrajů (klíč řádku jako kodRadku v src/rozpad-nakupu.js). */
export const klicKodu = (k) => String(k ?? '').trim().toUpperCase().slice(0, LIMITY_NAKUPU.kod);

/**
 * Název varianty Dílny na doklad (jako nazevNaDoklad webu Dílny):
 * „Značka Produkt - Odstín (č. 123)“, značka jen když jí název produktu
 * nezačíná, číslo odstínu jen když se liší od názvu odstínu.
 */
export function nazevVariantyDilny({ produkt = '', znacka = '', varianta = '', cisloOdstinu = '' }) {
  const zaklad = znacka && !produkt.toLowerCase().startsWith(znacka.toLowerCase())
    ? `${znacka} ${produkt}`.trim() : produkt;
  const cislo = cisloOdstinu && cisloOdstinu !== varianta ? `(č. ${cisloOdstinu})` : '';
  const cast = [varianta, cislo].filter(Boolean).join(' ');
  return (zaklad && cast ? `${zaklad} - ${cast}` : zaklad || cast).slice(0, 200);
}

/** Varianty Dílny: { kod, nazev, sku } z variant, produktů a značek. */
function polozkyDilny(zaznamy) {
  const podle = (tabulka) => new Map(zaznamy.filter((z) => z.tabulka === tabulka).map((z) => [z.id, z.pole]));
  const produkty = podle('produkty');
  const znacky = podle('znacky');
  const vysledek = [];
  for (const z of zaznamy) {
    if (z.tabulka !== 'varianty' || z.pole.ukazka === true) continue;
    const v = z.pole;
    const sku = text(v.sku);
    const kod = text(v.kodDodavatele) || sku;
    if (!kod) continue;
    const p = produkty.get(odkazy(v.produkt)[0]) ?? {};
    const nazev = nazevVariantyDilny({
      produkt: text(p.nazev),
      znacka: text(znacky.get(odkazy(p.znacka)[0])?.nazev),
      varianta: text(v.nazev),
      cisloOdstinu: text(v.cisloOdstinu),
    });
    vysledek.push({ kod, nazev: nazev || sku || kod, sku });
  }
  return vysledek;
}

/** Produkty Toneráčku: { kod, nazev, sku }, bez akčních kupónů. */
function polozkyToneracku(zaznamy) {
  const vysledek = [];
  for (const z of zaznamy) {
    if (z.tabulka !== 'produkty' || z.pole.ukazka === true) continue;
    const p = z.pole;
    if (text(p.category) === 'Akční kupóny') continue;
    const sku = text(p.sku);
    const kod = text(p.supplierCode) || sku;
    if (!kod) continue;
    vysledek.push({ kod, nazev: text(p.name).replace(/\s+/g, ' ') || sku || kod, sku });
  }
  return vysledek;
}

const TABULKY = Object.freeze({ dilna: ['varianty', 'produkty', 'znacky'], toneracek: ['produkty'] });
const POLOZKY = Object.freeze({ dilna: polozkyDilny, toneracek: polozkyToneracku });

/**
 * Katalog e-shopu pro řádky VO: null, když e-shop katalog v One SEIL nemá
 * (žádný sortiment nebo prázdný). Jinak { verze, polozky } s položkami
 * { kod, nazev, sku } seřazenými podle názvu; kód je v katalogu jednou
 * (první výskyt), délky podle limitů řádku nákupního dokladu.
 */
export async function katalogVo(sql, shopId) {
  if (!shopId) return null;
  const s = await nastaveniSortimentu(sql, shopId);
  const tabulky = s && TABULKY[s.schema_webu];
  if (!tabulky) return null;
  const zaznamy = await sql`
    SELECT id, tabulka, pole FROM sortiment_zaznamy
     WHERE shop_id = ${shopId} AND tabulka = ANY(${tabulky}::text[])
     ORDER BY tabulka, poradi, id`;
  const videne = new Set();
  const polozky = [];
  for (const p of POLOZKY[s.schema_webu](zaznamy)) {
    const klic = klicKodu(p.kod);
    if (!klic || videne.has(klic) || p.kod.length > LIMITY_NAKUPU.kod) continue;
    videne.add(klic);
    polozky.push({ kod: p.kod, nazev: p.nazev.slice(0, LIMITY_NAKUPU.polozkaNazev), sku: p.sku === p.kod ? '' : p.sku });
  }
  if (!polozky.length) return null;
  polozky.sort((a, b) => razeni.compare(a.nazev, b.nazev) || razeni.compare(a.kod, b.kod));
  return { verze: s.verze, polozky };
}

/**
 * Má e-shop katalog pro řádky VO? Lehčí než katalogVo (detail VO ho volá při
 * každém zobrazení): sortiment se schématem a aspoň jeden záznam tabulky
 * s položkami. Záznam bez kódu se tu nerozlišuje, takový katalog by editor
 * ukázal prázdný.
 */
export async function maKatalogVo(sql, shopId) {
  if (!shopId) return false;
  const s = await nastaveniSortimentu(sql, shopId);
  const tabulka = s && TABULKY[s.schema_webu]?.[0];
  if (!tabulka) return false;
  const [z] = await sql`
    SELECT 1 FROM sortiment_zaznamy
     WHERE shop_id = ${shopId} AND tabulka = ${tabulka} AND NOT (pole @> '{"ukazka": true}') LIMIT 1`;
  return Boolean(z);
}

/**
 * Řádky mimo katalog, které se při uložení nesmějí objevit nově: vrací první
 * nový řádek, jehož kód není v katalogu, nebo null. Řádek, který doklad už
 * měl (stejný kód, u řádku bez kódu stejný název), projde i mimo katalog.
 */
export function radekMimoKatalog(radky, { katalog, puvodni }) {
  const vKatalogu = new Set(katalog.polozky.map((p) => klicKodu(p.kod)));
  const puvodniKody = new Set(puvodni.map((r) => klicKodu(r.kod)).filter(Boolean));
  const puvodniBezKodu = new Set(puvodni.filter((r) => !klicKodu(r.kod)).map((r) => String(r.nazev ?? '').trim()));
  return radky.find((r) => {
    const k = klicKodu(r.kod);
    if (!k) return !puvodniBezKodu.has(String(r.nazev ?? '').trim());
    return !vKatalogu.has(k) && !puvodniKody.has(k);
  }) ?? null;
}
