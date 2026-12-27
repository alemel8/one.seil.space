// ============================================================
// Katalog e-shopu pro úpravu položek přijaté objednávky
// ============================================================
//
// Požadavek majitele 27. 12. 2026: produkt v přijaté objednávce jde vyměnit
// jen za produkt z katalogu téhož e-shopu, výběrem s hledáním. Na rozdíl od
// katalogu pro vydané objednávky (src/katalog-vo.js, podle kódu dodavatele)
// je klíčem SKU a položka nese prodejní cenu s DPH, takže sem patří
// i balíčky a multipacky.
//
//  - Dílna (sortiment, schéma dilna): zobrazené varianty zobrazených
//    produktů (cena varianty, jinak základní cena produktu) a balíčky
//    s pevným obsahem (s volbou odstínu ne, ten by z objednávky nebyl znát).
//  - Toneráček (schéma toneracek): zobrazené produkty a multipacky, bez
//    akčních kupónů. Kód dodavatele multipacku jsou kódy složek „A + B“.
//  - Katalog One SEIL (shop_katalog, Osami): zveřejněné produkty.
//
// Bez ceny (prázdná nebo 0 = neprodává se) položka v katalogu není. Jen čtení.

import crypto from 'node:crypto';
import { nastaveniSortimentu } from './sortiment.js';
import { nazevVariantyDilny } from './katalog-vo.js';
import { POMOCNE_SKU } from './katalog.js';
import { dostupnostSku, nastaveniSkladu } from './sklad.js';

const razeni = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });
const text = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const odkazy = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
/** Číslo z pole sortimentu (i pole s jednou hodnotou, tak drží nákupní cenu Toneráček), jinak null. */
const cislo = (v) => {
  const x = Array.isArray(v) ? v[0] : v;
  const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x.trim().replace(',', '.')) : NaN;
  return Number.isFinite(n) ? n : null;
};
const kusy = (v) => { const n = cislo(v); return n === null ? null : Math.max(0, Math.floor(n)); };

/** SKU velkými písmeny bez okrajů (klíč položky). */
export const klicSku = (s) => String(s ?? '').trim().toUpperCase();

function polozkyDilny(zaznamy) {
  const podle = (tabulka) => new Map(zaznamy.filter((z) => z.tabulka === tabulka).map((z) => [z.id, z.pole]));
  const produkty = podle('produkty');
  const znacky = podle('znacky');
  const varianty = podle('varianty');
  // Kód dodavatele („A × 2 + B“, jako web Dílny) a kolik balíčků u dodavatele
  // vyjde. Null: balíček s volbou odstínu (obsah by z objednávky nebyl znát),
  // prázdný, nebo se složkou, která se neprodává.
  const obsahBalicku = (id) => {
    const radky = zaznamy.filter((z) => z.tabulka === 'polozkyBalicku' && odkazy(z.pole.balicek)[0] === id)
      .sort((a, b) => (cislo(a.pole.poradi) ?? Infinity) - (cislo(b.pole.poradi) ?? Infinity) || 0);
    const kody = [];
    let dodavatel = Infinity;
    for (const { pole } of radky) {
      const v = varianty.get(odkazy(pole.varianta)[0]);
      const n = cislo(pole.mnozstvi);
      if (!v || v.zobrazeno !== true || !(n >= 1)) return null;
      kody.push((text(v.kodDodavatele) || text(v.sku)) + (n > 1 ? ` × ${n}` : ''));
      dodavatel = Math.min(dodavatel, Math.floor((kusy(v.skladDodavatele) ?? 0) / n));
    }
    return kody.length ? { kod: kody.join(' + '), dodavatel } : null;
  };
  const vysledek = [];
  for (const z of zaznamy) {
    const v = z.pole;
    if (v.ukazka === true || v.zobrazeno !== true) continue;
    if (z.tabulka === 'balicky') {
      const obsah = obsahBalicku(z.id);
      if (!obsah) continue;
      vysledek.push({
        sku: text(v.sku), nazev: text(v.nazev), cena: cislo(v.cena), kod: obsah.kod, dodavatel: obsah.dodavatel, produktId: z.id,
      });
    } else if (z.tabulka === 'varianty') {
      const p = produkty.get(odkazy(v.produkt)[0]);
      if (!p || p.zobrazeno !== true) continue;
      vysledek.push({
        sku: text(v.sku),
        nazev: nazevVariantyDilny({
          produkt: text(p.nazev), znacka: text(znacky.get(odkazy(p.znacka)[0])?.nazev),
          varianta: text(v.nazev), cisloOdstinu: text(v.cisloOdstinu),
        }),
        cena: cislo(v.cena) ?? cislo(p.zakladniCena),
        kod: text(v.kodDodavatele), dodavatel: kusy(v.skladDodavatele), produktId: z.id,
      });
    }
  }
  return vysledek;
}

function polozkyToneracku(zaznamy) {
  const produkty = new Map(zaznamy.filter((z) => z.tabulka === 'produkty').map((z) => [z.id, z.pole]));
  const vysledek = [];
  for (const z of zaznamy) {
    const p = z.pole;
    if (p.ukazka === true || p.zobrazeno !== true || text(p.category) === 'Akční kupóny') continue;
    const zaklad = {
      sku: text(p.sku), nazev: text(p.name).replace(/\s+/g, ' '), cena: cislo(p.price),
      dodavatel: kusy(p.stock), produktId: z.id,
    };
    if (z.tabulka === 'produkty') {
      vysledek.push({ ...zaklad, kod: text(p.supplierCode), nakup: cislo(p.costPrice) });
    } else if (z.tabulka === 'multipacky') {
      const slozky = odkazy(p.productLinks).map((id) => produkty.get(id)).filter(Boolean);
      const nakupy = slozky.map((s) => cislo(s.costPrice));
      vysledek.push({
        ...zaklad,
        kod: slozky.map((s) => text(s.supplierCode)).filter(Boolean).join(' + '),
        nakup: slozky.length && nakupy.every((n) => n !== null) ? nakupy.reduce((s, n) => s + n, 0) : null,
      });
    }
  }
  return vysledek;
}

const TABULKY = Object.freeze({ dilna: ['varianty', 'produkty', 'znacky', 'balicky', 'polozkyBalicku'], toneracek: ['produkty', 'multipacky'] });
const POLOZKY = Object.freeze({ dilna: polozkyDilny, toneracek: polozkyToneracku });

async function surovePolozky(sql, shopId) {
  const s = await nastaveniSortimentu(sql, shopId);
  const tabulky = s && TABULKY[s.schema_webu];
  if (tabulky) {
    return POLOZKY[s.schema_webu](await sql`
      SELECT id, tabulka, pole FROM sortiment_zaznamy
       WHERE shop_id = ${shopId} AND tabulka = ANY(${tabulky}::text[])
       ORDER BY tabulka, poradi, id`);
  }
  const produkty = await sql`
    SELECT id, sku, nazev, nazev_na_doklad, cena FROM katalog_produkty
     WHERE shop_id = ${shopId} AND zverejneno ORDER BY poradi, id`;
  return produkty.map((p) => ({
    sku: p.sku, nazev: p.nazev_na_doklad || p.nazev, cena: p.cena, kod: '', dodavatel: null, produktId: String(p.id),
  }));
}

/**
 * Položky katalogu e-shopu podle názvu: { sku, nazev, cena (celé Kč s DPH),
 * kod (kód dodavatele), nakup (Kč bez DPH nebo null), dodavatel (kusů
 * u dodavatele nebo null), produktId }. SKU je v katalogu jednou (první
 * výskyt). E-shop bez katalogu v One SEIL vrátí prázdné pole.
 */
export async function katalogObjednavky(sql, shopId) {
  if (!shopId) return [];
  const videne = new Set(POMOCNE_SKU);
  const polozky = [];
  for (const p of await surovePolozky(sql, shopId)) {
    const sku = klicSku(p.sku);
    const cena = p.cena === null || p.cena === undefined ? 0 : Math.round(Number(p.cena));
    if (!sku || videne.has(sku) || !(cena > 0)) continue;
    videne.add(sku);
    polozky.push({
      sku, nazev: (p.nazev || sku).slice(0, 300), cena, kod: p.kod || '',
      nakup: p.nakup ?? null, dodavatel: p.dodavatel ?? null, produktId: p.produktId ?? null,
    });
  }
  return polozky.sort((a, b) => razeni.compare(a.nazev, b.nazev) || razeni.compare(a.sku, b.sku));
}

/** Má e-shop katalog, ze kterého jde vybírat? Lehčí než katalogObjednavky. */
export async function maKatalogObjednavky(sql, shopId) {
  const [r] = await sql`
    SELECT EXISTS (SELECT 1 FROM sortiment_zaznamy z JOIN sortiment_eshopu s ON s.shop_id = z.shop_id
                    WHERE z.shop_id = ${shopId} AND z.tabulka = ANY(${['varianty', 'produkty']}::text[]))
        OR EXISTS (SELECT 1 FROM katalog_produkty WHERE shop_id = ${shopId} AND zverejneno) AS ma`;
  return r.ma;
}

/**
 * Data pro výběr v prohlížeči: [[sku, název, cena, dostupnost], …] a ETag
 * z obsahu. Dostupnost je hotový text („skladem 3 ks“, „u dodavatele 12 ks“,
 * „vyprodáno“), '' když ji One SEIL nezná.
 */
export async function katalogProVyber(sql, shopId) {
  const polozky = await katalogObjednavky(sql, shopId);
  const { rezim } = await nastaveniSkladu(sql, shopId);
  const skladem = rezim === 'vypnuto' ? new Map() : await dostupnostSku(sql, shopId);
  const data = polozky.map((p) => {
    const nas = skladem.get(p.sku) ?? 0;
    const casti = [];
    if (nas > 0) casti.push(`skladem ${nas} ks`);
    if (p.dodavatel > 0) casti.push(`u dodavatele ${p.dodavatel} ks`);
    const dostupnost = casti.join(', ') || (p.dodavatel === 0 || skladem.has(p.sku) ? 'vyprodáno' : '');
    return [p.sku, p.nazev, p.cena, dostupnost];
  });
  const etag = `"ko-${crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex')}"`;
  return { polozky: data, etag };
}
