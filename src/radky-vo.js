// ============================================================
// Objednáno a Skladem u řádků vydané objednávky zboží
// ============================================================
//
// Zadání majitele 16. 12. 2026: v kartě Položky na detailu VO (záložka
// Objednávka) dva sloupce navíc.
//
//  - **Objednáno**: kolik kusů položky si zákazníci objednali ve všech
//    přijatých objednávkách navázaných na tuto VO (nakupni_doklady_objednavky).
//    Tři objednávky po 2 ks téhož zboží = 6. Stornované a smazané objednávky
//    se nepočítají (STAVY_BEZ_PRODEJE, jako rozpad). Položka patří řádku,
//    jehož kód je její kód dodavatele, jinak její SKU (jako rozpad).
//  - **Skladem**: kolik kusů je teď na skladě One SEIL (Σ pohybů karty, bez
//    odečtu rezervací). Karta řádku podle kódu (kartyKodu: SKU s vazbou,
//    jinak kód karty nebo kód dodavatele), multipack přes násobek. Jen když
//    má e-shop sklad v One SEIL zapnutý (shop_sklad mimo Vypnuto): jinak se
//    stav karet nepočítá a číslo by klamalo.
//  - **Štítky objednávek** (zadání 17. 12. 2026, s výběrem řádků z katalogu):
//    u řádku čísla přijatých objednávek, jejichž položka patří řádku (stejné
//    párování a stejné objednávky jako Objednáno). Počítají se z vazeb, ne
//    z poznámky řádku, takže je má i řádek vybraný z katalogu až na detailu.
//    `podleKodu` nese totéž pro každý kód dodavatele i SKU položek
//    navázaných objednávek: editor podle něj ukáže Objednáno a štítky hned
//    po výběru položky, ještě před uložením.
//
// Jen čtení, volá ho detail VO (src/routes/nakupni-doklady.js).

import { kartyKodu, kodRadku } from './rozpad-nakupu.js';
import { stavKaret } from './sklad.js';
import { jePseudoPolozka } from './expedice.js';
import { STAVY_BEZ_PRODEJE } from './sortiment-sklad.js';

/**
 * Objednáno a Skladem k řádkům VO. `doklad`: { id, shop_id }, `polozky`:
 * řádky dokladu ({ kod }). VO bez e-shopu: null. Jinak { objednano, skladem }
 * (objekty kód řádku velkými písmeny → kusů; řádek bez shody v objektu
 * chybí), `stitky` (kód řádku → čísla objednávek v pořadí přijetí),
 * `podleKodu` (kód dodavatele nebo SKU položky → { kusu, objednavky }),
 * `objednavek` (navázaných, i stornovaných) a `skladZapnuty`.
 */
export async function objednanoASkladem(db, doklad, polozky) {
  if (!doklad?.shop_id) return null;
  const kody = [...new Set(polozky.map((r) => kodRadku(r.kod)).filter(Boolean))];
  const kodySet = new Set(kody);

  const objednavky = await db`
    SELECT o.id, o.status, o.order_number FROM nakupni_doklady_objednavky v JOIN shop_orders o ON o.id = v.order_id
     WHERE v.doklad_id = ${doklad.id}
     ORDER BY o.created_at, o.id`;
  const zive = objednavky.filter((o) => !STAVY_BEZ_PRODEJE.includes(o.status));
  const cislo = new Map(zive.map((o) => [o.id, String(o.order_number ?? '')]));
  const poradi = new Map(zive.map((o, i) => [o.id, i]));
  const objednano = {};
  const stitky = {};
  const podleKodu = {};
  const pridejCislo = (mapa, klic, c) => { (mapa[klic] ??= []).includes(c) || mapa[klic].push(c); };
  if (zive.length) {
    const radky = await db`
      SELECT order_id, upper(btrim(COALESCE(sku, ''))) AS sku, upper(btrim(COALESCE(supplier_code, ''))) AS kod_dodavatele, quantity
        FROM shop_order_items WHERE order_id = ANY(${zive.map((o) => o.id)}::text[]) AND quantity > 0 ORDER BY id`;
    radky.sort((a, b) => poradi.get(a.order_id) - poradi.get(b.order_id));
    for (const p of radky) {
      if (jePseudoPolozka(p.sku)) continue;
      const c = cislo.get(p.order_id);
      for (const k of new Set([p.kod_dodavatele, p.sku].filter(Boolean))) {
        const x = (podleKodu[k] ??= { kusu: 0, objednavky: [] });
        x.kusu += Number(p.quantity);
        pridejCislo(x, 'objednavky', c);
      }
      const kod = [p.kod_dodavatele, p.sku].find((k) => k && kodySet.has(k));
      if (!kod) continue;
      objednano[kod] = (objednano[kod] ?? 0) + Number(p.quantity);
      pridejCislo(stitky, kod, c);
    }
  }

  const [sklad] = await db`SELECT rezim FROM shop_sklad WHERE shop_id = ${doklad.shop_id}`;
  const skladZapnuty = Boolean(sklad) && sklad.rezim !== 'vypnuto';
  const skladem = {};
  if (skladZapnuty && kody.length) {
    const karty = new Map();
    for (const kod of kody) karty.set(kod, await kartyKodu(db, doklad.shop_id, kod));
    const stav = await stavKaret(db, [...new Set([...karty.values()].flat().map((k) => k.kartaId))]);
    for (const [kod, k] of karty) {
      if (!k.length) continue;
      skladem[kod] = Math.min(...k.map((x) => Math.floor((stav.get(x.kartaId)?.naSklade ?? 0) / x.nasobek)));
    }
  }
  return { objednano, skladem, stitky, podleKodu, objednavek: objednavky.length, skladZapnuty };
}
