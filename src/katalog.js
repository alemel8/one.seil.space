/**
 * Katalog e-shopů v One SEILu (migrace 070, rozhodnutí majitele 9. 12. 2026):
 * kolekce, produkty, ceny, parametry, obsah sady a fotky, které e-shop
 * zobrazuje. První uživatel je Osami.
 *
 * Katalog patří e-shopu (`shop_id`); e-shop bez aktivního řádku
 * `shop_katalog` (Toneráček, Dílna) ho nemá a nové adresy mu vrací 404.
 *
 * Pravidla pro celý modul:
 *  - každá změna katalogu ve stejné transakci zvýší `shop_katalog.verze`
 *    přes `zvysVerziKatalogu()` – z verze je ETag pro web;
 *  - katalog pro API se sestavuje v jedné transakci REPEATABLE READ READ
 *    ONLY, takže verze i data jsou z jednoho snímku a ETag nikdy neoznačí
 *    stará data novou verzí;
 *  - uvnitř transakce se nevolá push, fetch, e-mail, sharp ani getDb(),
 *    jen `tx` – spojení ze sdíleného poolu s Toneráčkem nesmí čekat na síť;
 *  - tenhle soubor neimportuje src/push.js (hlídá test).
 */

/** Pomocné řádky objednávky, které nejsou zboží (src/expedice.js PSEUDO_SKU). */
export const POMOCNE_SKU = Object.freeze(['DOPRAVA', 'DOBIRKA', 'SLEVA-REG', 'PRACE']);

/** SKU produktu: velká písmena, číslice a pomlčka, 2–40 znaků (CHECK v migraci 070). */
export const VZOR_SKU = /^[A-Z0-9][A-Z0-9-]{1,39}$/;
/** Adresa produktu nebo kolekce na webu (CHECK v migraci 070). */
export const VZOR_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** Jméno zpracovaného souboru fotky: 32 hex obsahu + šířka (CHECK v migraci 070). */
export const VZOR_SOUBORU_FOTKY = /^[0-9a-f]{32}-[0-9]{3,4}\.(webp|jpg)$/;

/** Sazba DPH katalogu: faktura i zálohovka z objednávky počítají pevně 21 %. */
export const DPH_PROCENT = 21;

export const jeSku = (s) => typeof s === 'string' && VZOR_SKU.test(s) && !POMOCNE_SKU.includes(s);
export const jeSlug = (s, max = 80) => typeof s === 'string' && s.length <= max && VZOR_SLUG.test(s);

/**
 * Časové limity každé transakce katalogu a skladu. Zaseknutá transakce se
 * po 10 s ukončí a nepodrží zámky ani spojení, které potřebuje Toneráček.
 */
export async function limityTransakce(tx) {
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SET LOCAL statement_timeout = '15s'`;
  await tx`SET LOCAL idle_in_transaction_session_timeout = '10s'`;
}

/**
 * Zvýší verzi katalogu e-shopu. Volá ji každá změna katalogu (produkt,
 * cena, fotka, kolekce, zveřejnění, nastavení) uvnitř své transakce.
 * Vrací novou verzi.
 */
export async function zvysVerziKatalogu(tx, shopId) {
  const [r] = await tx`
    UPDATE shop_katalog SET verze = verze + 1, modified_at = NOW()
     WHERE shop_id = ${shopId}
    RETURNING verze`;
  return r ? Number(r.verze) : null;
}

/** Řádek brány katalogu e-shopu, nebo null (katalog nemá). */
export async function branaKataloguEshopu(sql, shopId) {
  const [k] = await sql`
    SELECT shop_id, aktivni, prodej_zastaven, verze, max_kusu_polozky, max_kusu_objednavky
      FROM shop_katalog WHERE shop_id = ${shopId}`;
  return k ? { ...k, verze: Number(k.verze) } : null;
}

/** ETag katalogu: e-shop a verze, nic víc (web podle něj pozná změnu). */
export const etagKatalogu = (shopId, verze) => `"k${shopId}-${verze}"`;

/** Shoduje se hlavička If-None-Match s ETagem? (seznam i slabá podoba W/). */
export function shodaEtagu(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  return String(ifNoneMatch).split(',').map((s) => s.trim().replace(/^W\//, '')).some((s) => s === etag || s === '*');
}

/**
 * Zamkne řádek katalogu e-shopu do konce transakce (FOR NO KEY UPDATE),
 * dřív než produkt nebo kolekci. Každý zápis administrace katalogu jde
 * v tomhle pořadí (shop_katalog → produkt → jeho řádky), takže se dva
 * zápisy nezablokují navzájem a dvě založení nedostanou stejné SKU.
 * Cizí klíče produktů na shop_katalog berou jen FOR KEY SHARE, ten se
 * s tímhle zámkem nebije. Vrací false, když e-shop katalog nemá.
 */
export async function zamkniKatalog(tx, shopId) {
  const [k] = await tx`SELECT shop_id FROM shop_katalog WHERE shop_id = ${shopId} FOR NO KEY UPDATE`;
  return Boolean(k);
}

/** Text bez diakritiky (NFD bez spojovacích znamének). */
export function bezDiakritiky(s) {
  return String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '');
}

/** Slova názvu bez diakritiky a interpunkce: „Sada Aka – 5 nožů“ → ['Sada', 'Aka', '5', 'nozu']. */
function slova(nazev) {
  return bezDiakritiky(nazev).replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

/** Zkrátí řetězec slov spojených pomlčkou na nejvýš `max` znaků, celá slova. */
function zkratSlova(casti, max) {
  let s = '';
  for (const c of casti) {
    const dalsi = s ? `${s}-${c}` : c;
    if (dalsi.length > max) break;
    s = dalsi;
  }
  return s || (casti[0] ?? '').slice(0, max);
}

/** Návrh adresy produktu nebo kolekce z názvu: „Sada Aka“ → „sada-aka“. */
export function navrhSlug(nazev, max = 80) {
  return zkratSlova(slova(nazev).map((x) => x.toLowerCase()), max);
}

/** Předpona SKU e-shopu: první dvě písmena nebo číslice slugu, velkými („osami“ → „OS“). */
export function predponaSku(slugEshopu) {
  const p = bezDiakritiky(slugEshopu).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase();
  return p.length === 2 ? p : 'KT';
}

/** Návrh SKU z názvu: předpona e-shopu a slova bez obecného „Sada“ („Sada Aka“ → „OS-AKA“). */
export function navrhSku(predpona, nazev) {
  const vsechna = slova(nazev).map((x) => x.toUpperCase());
  const bezSady = vsechna.filter((x) => !['SADA', 'SET'].includes(x));
  const casti = bezSady.length ? bezSady : vsechna;
  return zkratSlova([predpona, ...casti], 40);
}

/**
 * První volná varianta k návrhu: „os-aka“, „os-aka-2“, „os-aka-3“…
 * `obsazene` je množina už použitých hodnot e-shopu.
 */
export function volnaVarianta(zaklad, obsazene, max) {
  if (!obsazene.has(zaklad)) return zaklad;
  for (let i = 2; i < 1000; i++) {
    const pripona = `-${i}`;
    const kandidat = zaklad.slice(0, max - pripona.length).replace(/-+$/, '') + pripona;
    if (!obsazene.has(kandidat)) return kandidat;
  }
  return null;
}

/**
 * Cena v Kč s DPH z formuláře: celé koruny, mezery mezi tisíci a „,00“
 * nebo „,-“ na konci projdou. Vrací { cena } (null = bez ceny), nebo { chyba }.
 */
export function cenaZFormulare(hodnota) {
  const s = String(hodnota ?? '').replace(/[\s ]/g, '').replace(/(Kč|CZK)$/i, '').replace(/[,.](00|-)$/, '');
  if (s === '') return { cena: null };
  if (!/^\d{1,8}$/.test(s)) return { chyba: 'cena' };
  const cena = Number(s);
  if (cena < 1 || cena > 10_000_000) return { chyba: 'cena' };
  return { cena };
}

/** Stav produktu v administraci: zveřejněný, skrytý (byl venku) nebo koncept (nikdy nebyl). */
export function stavProduktu(p) {
  if (p.zverejneno) return 'zverejneno';
  return p.poprve_zverejneno_at ? 'skryto' : 'koncept';
}

export const POPISY_STAVU_PRODUKTU = Object.freeze({
  __proto__: null, zverejneno: 'Zveřejněno', skryto: 'Skryto', koncept: 'Koncept',
});

/**
 * Kontrolní seznam před zveřejněním. Čistá funkce: data čte routa (uvnitř
 * transakce zveřejnění znovu, pod zámkem produktu).
 *   cena          Kč nebo null
 *   fotky         [{ popisek }]
 *   kolekce       null (bez kolekce) nebo { nazev, zverejneno }
 *   rezimSkladu   'vypnuto' | 'soubeh' | 'ostry' | null (e-shop sklad nemá)
 *   maVazbu       produkt je svázaný se skladovou kartou
 * Vrací [{ klic, text, splneno }]; zveřejnit jde, když je splněné všechno.
 */
export function kontrolniSeznam({ cena, fotky = [], kolekce = null, rezimSkladu = null, maVazbu = false }) {
  const body = [
    { klic: 'cena', text: 'Cena je vyplněná', splneno: Number.isInteger(cena) && cena > 0 },
    { klic: 'fotka', text: 'Aspoň jedna fotka', splneno: fotky.length > 0 },
    {
      klic: 'popisky', text: 'Každá fotka má popisek (čte ho nevidomý zákazník i vyhledávač)',
      splneno: fotky.length > 0 && fotky.every((f) => String(f.popisek ?? '').trim() !== ''),
    },
    {
      klic: 'kolekce',
      text: kolekce ? `Kolekce ${kolekce.nazev} je zveřejněná` : 'Kolekce je zveřejněná (produkt je bez kolekce)',
      splneno: !kolekce || Boolean(kolekce.zverejneno),
    },
  ];
  if (rezimSkladu === 'ostry') {
    body.push({ klic: 'sklad', text: 'Produkt se vede skladem (sklad e-shopu je v ostrém provozu)', splneno: Boolean(maVazbu) });
  }
  return body;
}

/** Názvy parametrů, které editor nabídne u produktu bez parametrů (nože Osami). */
export const VYCHOZI_PARAMETRY = Object.freeze(['Čepel', 'Počet vrstev', 'Tvrdost HRC', 'Rukojeť', 'Délky čepelí']);

const cislo = (v) => (v === null || v === undefined ? null : Number(v));

/**
 * Zveřejněný katalog e-shopu pro web (GET /api/eshop/katalog). Jen
 * zveřejněné produkty s cenou v kolekci, která je zveřejněná (nebo bez
 * kolekce). Dostupnost tu není – verze se nemá měnit s každým prodejem;
 * tu web bere z GET /api/eshop/sklad.
 *
 * Vrací null, když e-shop nemá aktivní katalog.
 */
export async function katalogProApi(sql, shopId) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await limityTransakce(tx);
    const [k] = await tx`
      SELECT aktivni, verze, max_kusu_polozky, max_kusu_objednavky FROM shop_katalog WHERE shop_id = ${shopId}`;
    if (!k?.aktivni) return null;

    const kolekce = await tx`
      SELECT id, slug, nazev, popis, poradi FROM katalog_kolekce
       WHERE shop_id = ${shopId} AND zverejneno
       ORDER BY poradi, id`;
    const produkty = await tx`
      SELECT p.id, p.sku, p.slug, p.nazev, p.kratky_popis, p.popis, p.cena, p.poradi, kk.slug AS kolekce,
             EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.shop_id = p.shop_id AND v.sku = p.sku) AS vest_skladem
        FROM katalog_produkty p
        LEFT JOIN katalog_kolekce kk ON kk.id = p.kolekce_id
       WHERE p.shop_id = ${shopId} AND p.zverejneno AND p.cena IS NOT NULL
         AND (p.kolekce_id IS NULL OR kk.zverejneno)
       ORDER BY kk.poradi NULLS LAST, p.poradi, p.id`;
    const ids = produkty.map((p) => p.id);

    const parametry = ids.length ? await tx`
      SELECT produkt_id, nazev, hodnota FROM katalog_parametry
       WHERE produkt_id = ANY(${ids}) ORDER BY produkt_id, poradi, id` : [];
    const obsah = ids.length ? await tx`
      SELECT produkt_id, nazev, delka_cm, pocet FROM katalog_obsah
       WHERE produkt_id = ANY(${ids}) ORDER BY produkt_id, poradi, id` : [];
    const fotky = ids.length ? await tx`
      SELECT id, produkt_id, druh, popisek, sirka, vyska FROM katalog_fotky
       WHERE produkt_id = ANY(${ids}) ORDER BY produkt_id, poradi, id` : [];
    const fotkaIds = fotky.map((f) => f.id);
    const soubory = fotkaIds.length ? await tx`
      SELECT fotka_id, nazev, sirka, vyska, typ, bajtu FROM katalog_fotky_soubory
       WHERE fotka_id = ANY(${fotkaIds}) ORDER BY fotka_id, sirka, typ` : [];

    const podle = (radky, klic) => {
      const m = new Map();
      for (const r of radky) {
        if (!m.has(r[klic])) m.set(r[klic], []);
        m.get(r[klic]).push(r);
      }
      return m;
    };
    const parametryP = podle(parametry, 'produkt_id');
    const obsahP = podle(obsah, 'produkt_id');
    const fotkyP = podle(fotky, 'produkt_id');
    const souboryF = podle(soubory, 'fotka_id');

    return {
      verze: Number(k.verze),
      vygenerovano: new Date().toISOString(),
      kolekce: kolekce.map((c) => ({ slug: c.slug, nazev: c.nazev, popis: c.popis, poradi: c.poradi })),
      produkty: produkty.map((p) => ({
        sku: p.sku,
        slug: p.slug,
        nazev: p.nazev,
        kolekce: p.kolekce ?? null,
        kratkyPopis: p.kratky_popis,
        popis: p.popis,
        cena: p.cena,
        mena: 'CZK',
        dph: DPH_PROCENT,
        maxKusu: k.max_kusu_polozky,
        maxKusuObjednavky: k.max_kusu_objednavky,
        vestSkladem: p.vest_skladem,
        poradi: p.poradi,
        parametry: (parametryP.get(p.id) ?? []).map((x) => ({ nazev: x.nazev, hodnota: x.hodnota })),
        obsah: (obsahP.get(p.id) ?? []).map((x) => ({ nazev: x.nazev, delkaCm: cislo(x.delka_cm), pocet: x.pocet })),
        fotky: (fotkyP.get(p.id) ?? []).map((f) => ({
          id: f.id,
          druh: f.druh,
          popisek: f.popisek,
          sirka: f.sirka,
          vyska: f.vyska,
          soubory: (souboryF.get(f.id) ?? []).map((s) => ({
            nazev: s.nazev, sirka: s.sirka, vyska: s.vyska, typ: s.typ, bajtu: s.bajtu,
          })),
        })),
      })),
    };
  });
}
