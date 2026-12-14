// ============================================================
// Rozpad vydané objednávky zboží na přijaté objednávky a sklad
// (etapa R1, migrace 093)
// ============================================================
//
// Rozhodnutí majitele 14. 12. 2026 (.claude/plany/sklad-dilny-z-vydanych-
// objednavek.md): interní sklad Dílny i Toneráčku se řídí vydanými
// objednávkami zboží (VO) a přijatými fakturami k nim. Příklad majitele:
// objednávka A chce 4 ks kódu 123, B 2 ks, dodavatel prodává po 10 ks.
// VO má jeden řádek 10 ks a rozpad „4 → #A, 2 → #B, 4 do skladu“.
//
// **Rozpad** (nakupni_doklady_rozpad) jsou kusy skladové karty, které řádek
// VO (podle kódu řádku) nese pro přijatou objednávku e-shopu, a zbytek do
// skladu (řádek bez objednávky). Kusy objednávky, která zanikla (storno,
// čeká na platbu, platba se nezdařila, smazání; STAVY_BEZ_PRODEJE), se
// při čtení počítají do skladu. Proto storno před naskladněním nic
// nepřepisuje.
//
// **Kdy vzniká:**
//  - VO bez rozpadu (rozpad_at NULL) dostane návrh z navázaných přijatých
//    objednávek v tiku obchodu (doplnRozpady). Tak ho mají VO z expedice
//    Toneráčku (E3) i z hromadné akce (E2), aniž by se jejich kód měnil.
//  - Tlačítko Přepočítat rozpad na detailu VO (přepočitejRozpad), dokud
//    k ní nic nedorazilo.
//  - Uložení řádků VO přepočítá zbytek do skladu (prepocitejZbytek): ubraný
//    řádek ubere nejdřív zbytek, pak nejmladší objednávce.
//
// **Návrh:** objednávky od nejstarší, položky × vazby e-shopu → karty.
// Řádek VO se k položce najde podle kódu dodavatele položky, SKU, nebo
// podle karty (kód karty, kód dodavatele karty). Objednávka dostane nejvýš
// tolik kusů, kolik řádek na kartě ještě nese, zbytek jde do skladu.
//
// **Karta řádku** (kartyKodu): SKU s vazbou na e-shop VO (multipack dá víc
// karet s násobkem), jinak kód karty nebo kód dodavatele (kartaKoduVEshopu).
// Kód TOP sdílí víc karet Toneráčku: řádek pak kartu nemá a karty dávají
// položky objednávek; zbytek takového řádku bez jediné karty se do skladu
// zapsat nedá a hlásí se jako upozornění.
//
// Bez rout a bez push: volají ho routy Vydaných objednávek, skladu a tik
// obchodu (src/obchod-dorovnani.js).

import { POMOCNE_SKU } from './katalog.js';
import { kartaKoduVEshopu } from './sklad.js';
import { STAVY_BEZ_PRODEJE } from './sortiment-sklad.js';

const MAX_KUSU = 100_000;
/** Kolik VO bez rozpadu tik obchodu doplní najednou. */
export const ROZPADU_NA_TIK = 20;
/** VO, jejichž rozpad kryje objednávky. Zrušená nekryje nic. */
export const STAVY_BEZ_ROZPADU = Object.freeze(['zrusena']);
/** Stav VO, jejíž zbytek na cestě web Dílny ukazuje jako Skladem (rozhodnutí 2: VO odeslaná). */
export const STAV_NA_CESTE = 'objednana';

/** Kód řádku VO, jak ho drží rozpad: velká písmena bez okrajových mezer. */
export const kodRadku = (kod) => String(kod ?? '').trim().toUpperCase().slice(0, 100);

/** Celé kladné kusy z počtu řádku VO (NUMERIC), jinak null. */
export function celeKusy(pocet) {
  const n = Number(pocet);
  return Number.isInteger(n) && n > 0 && n <= MAX_KUSU ? n : null;
}

const zivaObjednavka = (o) => Boolean(o) && !STAVY_BEZ_PRODEJE.includes(o.status);

// ── Řádky a karty ──────────────────────────────────────────────

/**
 * Řádky VO sečtené po kódu: [{ kod, nazev, pocet, kusu }] (kusu = celé
 * kusy, nebo null u desetinného počtu) a názvy řádků bez kódu.
 */
export async function radkyPodleKodu(db, dokladId) {
  const radky = await db`
    SELECT kod, nazev, pocet FROM nakupni_doklady_polozky WHERE doklad_id = ${dokladId} ORDER BY poradi, id`;
  const mapa = new Map();
  const bezKodu = [];
  for (const r of radky) {
    const kod = kodRadku(r.kod);
    if (!kod) { bezKodu.push(r.nazev); continue; }
    const x = mapa.get(kod) ?? { kod, nazev: r.nazev, pocet: 0 };
    x.pocet = Math.round((x.pocet + Number(r.pocet)) * 1000) / 1000;
    mapa.set(kod, x);
  }
  return { radky: [...mapa.values()].map((x) => ({ ...x, kusu: celeKusy(x.pocet) })), bezKodu };
}

/**
 * Karty, které řádek s kódem nese: [{ kartaId, nasobek }]. SKU s vazbou
 * na e-shop (multipack víc karet), jinak jediná karta podle kódu. Prázdné
 * pole = karta řádku není známá (nenalezená, nebo kód sdílí víc karet).
 */
export async function kartyKodu(db, shopId, kod) {
  if (!kod) return [];
  if (shopId) {
    const vazby = await db`
      SELECT sklad_polozka_id AS id, pocet FROM sklad_vazby WHERE shop_id = ${shopId} AND sku = ${kod} ORDER BY sklad_polozka_id`;
    if (vazby.length) return vazby.map((v) => ({ kartaId: v.id, nasobek: v.pocet }));
  }
  const k = await kartaKoduVEshopu(db, kod, shopId);
  return k ? [{ kartaId: k.id, nasobek: 1 }] : [];
}

async function kartyRadku(db, shopId, radky) {
  const mapa = new Map();
  for (const r of radky) mapa.set(r.kod, shopId ? await kartyKodu(db, shopId, r.kod) : []);
  return mapa;
}

// ── Návrh ──────────────────────────────────────────────────────

/**
 * Návrh rozpadu VO z navázaných živých objednávek (nic nezapisuje).
 * `doklad`: { id, shop_id }. Vrací { radky: [{ kod, kartaId, orderId|null,
 * pocet }], upozorneni: [text] }. VO bez e-shopu rozpad nemá.
 */
export async function navrhRozpadu(db, doklad) {
  const vysledek = { radky: [], upozorneni: [] };
  if (!doklad.shop_id) return vysledek;
  const { radky } = await radkyPodleKodu(db, doklad.id);
  if (!radky.length) return vysledek;
  const karty = await kartyRadku(db, doklad.shop_id, radky);

  // Kolik kusů karty řádek ještě nese: kod|karta, u řádku bez známé karty kod|* (násobek 1).
  const zbyva = new Map();
  for (const r of radky) {
    if (!r.kusu) {
      vysledek.upozorneni.push(`Řádek ${r.kod} nemá celé kusy (${r.pocet}), rozpad ho vynechá.`);
      continue;
    }
    const k = karty.get(r.kod);
    if (k.length) for (const x of k) zbyva.set(`${r.kod}|${x.kartaId}`, r.kusu * x.nasobek);
    else zbyva.set(`${r.kod}|*`, r.kusu);
  }

  const objednavky = await db`
    SELECT o.id, o.shop_id, o.status
      FROM nakupni_doklady_objednavky v
      JOIN shop_orders o ON o.id = v.order_id
     WHERE v.doklad_id = ${doklad.id}
     ORDER BY o.created_at, o.id`;
  const zive = objednavky.filter(zivaObjednavka);
  const polozky = zive.length ? await db`
    SELECT order_id, upper(btrim(sku)) AS sku, upper(btrim(COALESCE(supplier_code, ''))) AS kod_dodavatele, quantity
      FROM shop_order_items
     WHERE order_id = ANY(${zive.map((o) => o.id)}::text[]) AND quantity > 0
     ORDER BY id` : [];
  const skus = [...new Set(polozky.map((p) => p.sku).filter(Boolean))];
  const vazby = skus.length ? await db`
    SELECT v.shop_id, v.sku, v.sklad_polozka_id, v.pocet, upper(p.kod) AS kod, upper(p.kod_dodavatele) AS kod_dodavatele
      FROM sklad_vazby v JOIN sklad_polozky p ON p.id = v.sklad_polozka_id
     WHERE v.sku = ANY(${skus}::text[]) AND v.shop_id = ANY(${[...new Set(zive.map((o) => o.shop_id))]}::int[])` : [];
  const kodySet = new Set(radky.filter((r) => r.kusu).map((r) => r.kod));
  const radekKarty = (kartaId) => radky.find((r) => r.kusu && karty.get(r.kod).some((x) => x.kartaId === kartaId))?.kod ?? null;

  const kusy = new Map(); // kod|karta|order → pocet
  const pridej = (kod, kartaId, orderId, n) => {
    const klic = `${kod}|${kartaId}|${orderId ?? ''}`;
    kusy.set(klic, (kusy.get(klic) ?? 0) + n);
  };
  const bezRadku = new Set();
  const bezKarty = new Set();
  for (const o of zive) {
    for (const p of polozky.filter((x) => x.order_id === o.id)) {
      if (!p.sku || POMOCNE_SKU.includes(p.sku)) continue;
      const vz = vazby.filter((v) => v.shop_id === o.shop_id && v.sku === p.sku);
      if (!vz.length) { bezKarty.add(p.sku); continue; }
      // Řádek podle položky (kód dodavatele, SKU), jinak podle karty vazby.
      const kodPolozky = [p.kod_dodavatele, p.sku].find((k) => k && kodySet.has(k)) ?? null;
      for (const v of vz) {
        const kod = kodPolozky ?? radekKarty(v.sklad_polozka_id)
          ?? [v.kod_dodavatele, v.kod].find((k) => k && kodySet.has(k)) ?? null;
        if (!kod) { bezRadku.add(p.sku); continue; }
        const klicKarty = zbyva.has(`${kod}|${v.sklad_polozka_id}`) ? `${kod}|${v.sklad_polozka_id}` : zbyva.has(`${kod}|*`) ? `${kod}|*` : null;
        if (!klicKarty) { bezRadku.add(p.sku); continue; }
        const n = Math.min(p.quantity * v.pocet, zbyva.get(klicKarty));
        if (n > 0) {
          pridej(kod, v.sklad_polozka_id, o.id, n);
          zbyva.set(klicKarty, zbyva.get(klicKarty) - n);
        }
      }
    }
  }

  // Zbytek do skladu: řádek se známou kartou po kartách; řádek bez karty jen
  // když všechny jeho kusy pro objednávky leží na jediné kartě.
  for (const [klic, n] of zbyva) {
    if (n <= 0) continue;
    const [kod, karta] = klic.split('|');
    if (karta !== '*') { pridej(kod, Number(karta), null, n); continue; }
    const kartyObjednavek = [...new Set([...kusy.keys()].filter((k) => k.startsWith(`${kod}|`)).map((k) => k.split('|')[1]))];
    if (kartyObjednavek.length === 1) pridej(kod, Number(kartyObjednavek[0]), null, n);
    else vysledek.upozorneni.push(`Řádek ${kod}: zbytek ${n} ks nemá jednoznačnou skladovou kartu, do skladu se nezapíše.`);
  }
  if (bezKarty.size) {
    vysledek.upozorneni.push(`SKU bez skladové karty (chybí vazba): ${[...bezKarty].sort().join(', ')}.`);
  }
  if (bezRadku.size) {
    vysledek.upozorneni.push(`Položky objednávek bez řádku nebo bez místa v řádku: ${[...bezRadku].sort().join(', ')}.`);
  }
  vysledek.radky = [...kusy].map(([klic, pocet]) => {
    const [kod, karta, order] = klic.split('|');
    return { kod, kartaId: Number(karta), orderId: order || null, pocet };
  }).filter((r) => r.pocet > 0 && r.pocet <= MAX_KUSU);
  return vysledek;
}

// ── Zápis ──────────────────────────────────────────────────────

/** Přepíše rozpad VO (v transakci volajícího) a zapíše rozpad_at. */
export async function ulozRozpad(tx, dokladId, radky, { uzivatelId = null } = {}) {
  await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${dokladId}`;
  if (radky.length) {
    await tx`
      INSERT INTO nakupni_doklady_rozpad ${tx(radky.map((r) => ({
        doklad_id: dokladId, kod: r.kod, sklad_polozka_id: r.kartaId, order_id: r.orderId, pocet: r.pocet, created_by: uzivatelId,
      })), 'doklad_id', 'kod', 'sklad_polozka_id', 'order_id', 'pocet', 'created_by')}`;
  }
  await tx`UPDATE nakupni_doklady SET rozpad_at = now() WHERE id = ${dokladId}`;
}

/** Jestli k VO už něco dorazilo (příjemka s touto VO): pak se rozpad nepřepočítává. */
export async function maDodavku(db, dokladId) {
  const [r] = await db`SELECT 1 FROM sklad_doklady WHERE druh = 'prijem' AND nakupni_doklad_id = ${dokladId} LIMIT 1`;
  return Boolean(r);
}

/**
 * Navrhne a uloží rozpad VO znovu (tlačítko Přepočítat rozpad). Zamkne VO.
 * Vrací null (není), { chyba: 'zrusena' | 'dodavka' } nebo { radku, upozorneni }.
 */
export async function prepocitejRozpad(sql, { dokladId, uzivatelId = null }) {
  return sql.begin(async (tx) => {
    const [d] = await tx`
      SELECT id, stav, shop_id FROM nakupni_doklady WHERE id = ${String(dokladId)} AND druh = 'vydana_objednavka' FOR UPDATE`;
    if (!d) return null;
    if (STAVY_BEZ_ROZPADU.includes(d.stav)) return { chyba: 'zrusena' };
    if (await maDodavku(tx, d.id)) return { chyba: 'dodavka' };
    const navrh = await navrhRozpadu(tx, d);
    await ulozRozpad(tx, d.id, navrh.radky, { uzivatelId });
    await tx`
      INSERT INTO nakupni_doklady_udalosti (doklad_id, druh, text, detail, created_by)
      VALUES (${d.id}, 'uprava', ${`Rozpad do objednávek a skladu přepočítán (řádků rozpadu: ${navrh.radky.length})`},
              ${tx.json({ radku: navrh.radky.length, upozorneni: navrh.upozorneni })}, ${uzivatelId})`;
    return { radku: navrh.radky.length, upozorneni: navrh.upozorneni };
  });
}

/**
 * Po uložení řádků VO (v transakci volajícího, po zapisRadkyNakupu):
 * smaže rozpad řádků, které zmizely, ubere kusy nad nový počet řádku
 * (nejdřív zbytku, pak nejmladší objednávce) a dopočítá zbytek do skladu
 * u řádků se známou kartou. VO bez rozpadu nechá na tiku.
 */
export async function prepocitejZbytek(tx, dokladId) {
  const [d] = await tx`SELECT id, shop_id, rozpad_at FROM nakupni_doklady WHERE id = ${dokladId} AND druh = 'vydana_objednavka'`;
  if (!d?.rozpad_at) return;
  const { radky } = await radkyPodleKodu(tx, d.id);
  const kody = radky.filter((r) => r.kusu).map((r) => r.kod);
  await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${d.id} AND NOT (kod = ANY(${kody}::text[]))`;
  const karty = await kartyRadku(tx, d.shop_id, radky);
  // Pořadí ubírání: zbytek do skladu, kusy zaniklých objednávek, pak od nejmladší objednávky.
  const ulozene = (await tx`
    SELECT z.kod, z.sklad_polozka_id, z.order_id, z.pocet, o.status, o.created_at
      FROM nakupni_doklady_rozpad z LEFT JOIN shop_orders o ON o.id = z.order_id
     WHERE z.doklad_id = ${d.id}`)
    .map((z) => ({ ...z, poradi: !z.order_id ? 0 : zivaObjednavka(z) ? 2 : 1 }))
    .sort((a, b) => a.poradi - b.poradi || (b.created_at ?? 0) - (a.created_at ?? 0) || String(b.order_id).localeCompare(String(a.order_id)));
  for (const r of radky.filter((x) => x.kusu)) {
    const k = karty.get(r.kod);
    const kartyRozpadu = [...new Set(ulozene.filter((z) => z.kod === r.kod).map((z) => z.sklad_polozka_id))];
    // Kolik kusů karty řádek nese: známá karta podle násobku, jinak jediná karta rozpadu.
    const nese = k.length
      ? new Map(k.map((x) => [x.kartaId, r.kusu * x.nasobek]))
      : new Map(kartyRozpadu.length === 1 ? [[kartyRozpadu[0], r.kusu]] : []);
    for (const [kartaId, objednano] of nese) {
      const radkyKarty = ulozene.filter((z) => z.kod === r.kod && z.sklad_polozka_id === kartaId);
      let nad = radkyKarty.reduce((s, z) => s + z.pocet, 0) - objednano;
      // Nad počtem řádku: ubrat od zbytku (NULLS FIRST), pak od nejmladší objednávky.
      for (const z of radkyKarty) {
        if (nad <= 0) break;
        const ubrat = Math.min(nad, z.pocet);
        if (ubrat === z.pocet) {
          await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${d.id} AND kod = ${z.kod} AND sklad_polozka_id = ${kartaId} AND order_id IS NOT DISTINCT FROM ${z.order_id}`;
        } else {
          await tx`UPDATE nakupni_doklady_rozpad SET pocet = pocet - ${ubrat} WHERE doklad_id = ${d.id} AND kod = ${z.kod} AND sklad_polozka_id = ${kartaId} AND order_id IS NOT DISTINCT FROM ${z.order_id}`;
        }
        z.pocet -= ubrat;
        nad -= ubrat;
      }
      const proObjednavky = radkyKarty.filter((z) => z.order_id).reduce((s, z) => s + z.pocet, 0);
      const doSkladu = objednano - proObjednavky;
      if (doSkladu > 0) {
        await tx`
          INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet)
          VALUES (${d.id}, ${r.kod}, ${kartaId}, NULL, ${doSkladu})
          ON CONFLICT ON CONSTRAINT nakupni_doklady_rozpad_uq DO UPDATE SET pocet = EXCLUDED.pocet`;
      } else {
        await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${d.id} AND kod = ${r.kod} AND sklad_polozka_id = ${kartaId} AND order_id IS NULL`;
      }
    }
  }
}

/**
 * VO bez rozpadu (rozpad_at NULL, ne zrušené) dostanou návrh: VO z expedice
 * Toneráčku, z hromadné akce a ručně založené. Každá ve vlastní transakci
 * pod zámkem VO. Nevyhazuje. Vrací počet doplněných.
 */
export async function doplnRozpady(sql, log, { limit = ROZPADU_NA_TIK, jenEshopy = null } = {}) {
  let doplneno = 0;
  try {
    const kandidati = await sql`
      SELECT id FROM nakupni_doklady
       WHERE druh = 'vydana_objednavka' AND rozpad_at IS NULL AND stav <> ALL(${STAVY_BEZ_ROZPADU}::text[])
         ${jenEshopy ? sql`AND shop_id = ANY(${jenEshopy}::int[])` : sql``}
       ORDER BY created_at, id
       LIMIT ${limit}`;
    for (const { id } of kandidati) {
      try {
        const hotovo = await sql.begin(async (tx) => {
          const [d] = await tx`
            SELECT id, shop_id, stav, rozpad_at FROM nakupni_doklady WHERE id = ${id} AND druh = 'vydana_objednavka' FOR UPDATE`;
          if (!d || d.rozpad_at || STAVY_BEZ_ROZPADU.includes(d.stav)) return false;
          const navrh = await navrhRozpadu(tx, d);
          await ulozRozpad(tx, d.id, navrh.radky);
          return true;
        });
        if (hotovo) doplneno += 1;
      } catch (err) {
        log?.warn?.({ err, nakup: id }, 'rozpad vydané objednávky se nepodařilo doplnit');
      }
    }
  } catch (err) {
    log?.warn?.({ err }, 'rozpady vydaných objednávek se nepodařilo načíst');
  }
  return doplneno;
}

// ── Čtení ──────────────────────────────────────────────────────

/** Příjem a výdej podle příjemek VO (etapa R2): Map `${doklad}|${karta}` a `${doklad}|${karta}|${order}`. */
async function pohybyDodavek(db, dokladIds) {
  if (!dokladIds.length) return { prijato: new Map(), vydano: new Map() };
  const radky = await db`
    SELECT d.nakupni_doklad_id AS doklad_id, p.sklad_polozka_id AS karta, p.druh, p.order_id, SUM(p.mnozstvi)::int AS n
      FROM sklad_pohyby p
      JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem'
     WHERE d.nakupni_doklad_id = ANY(${dokladIds}::text[]) AND p.druh IN ('prijem', 'vydej')
     GROUP BY 1, 2, 3, 4`;
  const prijato = new Map();
  const vydano = new Map();
  for (const r of radky) {
    if (r.druh === 'prijem') prijato.set(`${r.doklad_id}|${r.karta}`, (prijato.get(`${r.doklad_id}|${r.karta}`) ?? 0) + r.n);
    else if (r.order_id) vydano.set(`${r.doklad_id}|${r.karta}|${r.order_id}`, -r.n);
  }
  return { prijato, vydano };
}

/**
 * Rozpad VO pro detail: uložený, jinak návrh (ulozeny false). Řádky VO
 * s kartami, objednávkami (4 → #A), kusy do skladu (i kusy zaniklých
 * objednávek) a přijatými kusy. Vrací null, když VO není.
 */
export async function rozpadNakupu(db, dokladId) {
  const [d] = await db`
    SELECT id, cislo, stav, shop_id, rozpad_at FROM nakupni_doklady WHERE id = ${String(dokladId)} AND druh = 'vydana_objednavka'`;
  if (!d) return null;
  const { radky, bezKodu } = await radkyPodleKodu(db, d.id);
  let ulozene;
  let upozorneni = [];
  if (d.rozpad_at) {
    ulozene = (await db`
      SELECT kod, sklad_polozka_id AS karta_id, order_id, pocet FROM nakupni_doklady_rozpad WHERE doklad_id = ${d.id}`)
      .map((r) => ({ kod: r.kod, kartaId: r.karta_id, orderId: r.order_id, pocet: r.pocet }));
  } else {
    ({ radky: ulozene, upozorneni } = await navrhRozpadu(db, d));
  }
  const orderIds = [...new Set(ulozene.map((r) => r.orderId).filter(Boolean))];
  const objednavky = new Map((orderIds.length ? await db`
    SELECT id, order_number, status, created_at FROM shop_orders WHERE id = ANY(${orderIds}::text[])` : [])
    .map((o) => [o.id, o]));
  const kartaIds = [...new Set(ulozene.map((r) => r.kartaId))];
  const karty = new Map((kartaIds.length ? await db`
    SELECT id, kod, nazev FROM sklad_polozky WHERE id = ANY(${kartaIds}::int[])` : []).map((k) => [k.id, k]));
  const { prijato, vydano } = await pohybyDodavek(db, [d.id]);

  const kodyRadku = new Set(radky.map((r) => r.kod));
  const vystup = radky.map((r) => {
    const moje = ulozene.filter((z) => z.kod === r.kod);
    const kartyRadku = [...new Set(moje.map((z) => z.kartaId))].map((id) => karty.get(id)).filter(Boolean);
    const proObjednavky = moje.filter((z) => z.orderId).map((z) => {
      const o = objednavky.get(z.orderId);
      return {
        orderId: z.orderId, cislo: o?.order_number ?? null, stav: o?.status ?? null, zive: zivaObjednavka(o),
        kartaId: z.kartaId, pocet: z.pocet, vydano: vydano.get(`${d.id}|${z.kartaId}|${z.orderId}`) ?? 0,
        datum: o?.created_at ?? null,
      };
    }).sort((a, b) => (a.datum ?? 0) - (b.datum ?? 0));
    const doSkladu = moje.filter((z) => !z.orderId).reduce((s, z) => s + z.pocet, 0)
      + proObjednavky.filter((o) => !o.zive).reduce((s, o) => s + o.pocet, 0);
    return {
      kod: r.kod, nazev: r.nazev, pocet: r.pocet, kusu: r.kusu, karty: kartyRadku,
      objednavky: proObjednavky.filter((o) => o.zive), zaniklych: proObjednavky.filter((o) => !o.zive).length,
      doSkladu,
      prijato: kartyRadku.reduce((s, k) => s + (prijato.get(`${d.id}|${k.id}`) ?? 0), 0),
    };
  });
  const sirotci = ulozene.filter((z) => !kodyRadku.has(z.kod));
  if (sirotci.length) upozorneni = [...upozorneni, `Rozpad má kusy pro řádky, které už ve VO nejsou: ${[...new Set(sirotci.map((z) => z.kod))].join(', ')}.`];
  return {
    doklad: d, ulozeny: Boolean(d.rozpad_at), radky: vystup, bezKodu, upozorneni,
    maDodavku: [...prijato.values()].some((n) => n > 0),
  };
}

/**
 * Kusy na cestě po kartách (karta skladu, Skladem pro web v etapě R3):
 * Map kartaId → [{ dokladId, cislo, stav, objednano, prijato, proObjednavky,
 * doSkladu }] přes nezrušené VO s uloženým rozpadem. proObjednavky = kusy
 * živých objednávek, které ještě nedostaly výdej z této VO; doSkladu =
 * nedodané kusy nad ně (zbytek na cestě, u zaniklých objednávek i jejich).
 */
export async function naCesteKaret(db, kartaIds) {
  const ids = [...new Set(kartaIds.map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return new Map();
  const radky = await db`
    SELECT z.doklad_id, d.cislo, d.stav, d.public_id, z.sklad_polozka_id AS karta, z.order_id, z.pocet,
           (o.id IS NOT NULL AND o.status <> ALL(${STAVY_BEZ_PRODEJE}::text[])) AS zive
      FROM nakupni_doklady_rozpad z
      JOIN nakupni_doklady d ON d.id = z.doklad_id AND d.druh = 'vydana_objednavka' AND d.stav <> ALL(${STAVY_BEZ_ROZPADU}::text[])
      LEFT JOIN shop_orders o ON o.id = z.order_id
     WHERE z.sklad_polozka_id = ANY(${ids}::int[])
     ORDER BY d.datum, d.cislo`;
  const { prijato, vydano } = await pohybyDodavek(db, [...new Set(radky.map((r) => r.doklad_id))]);
  const podle = new Map();
  for (const r of radky) {
    const klic = `${r.doklad_id}|${r.karta}`;
    const x = podle.get(klic) ?? { dokladId: r.doklad_id, publicId: r.public_id, cislo: r.cislo, stav: r.stav, karta: r.karta, objednano: 0, cekajici: 0 };
    x.objednano += r.pocet;
    if (r.order_id && r.zive) x.cekajici += Math.max(0, r.pocet - (vydano.get(`${klic}|${r.order_id}`) ?? 0));
    podle.set(klic, x);
  }
  const vysledek = new Map();
  for (const [klic, x] of podle) {
    const prij = prijato.get(klic) ?? 0;
    const nedodano = Math.max(0, x.objednano - prij);
    const radek = {
      dokladId: x.dokladId, publicId: x.publicId, cislo: x.cislo, stav: x.stav,
      objednano: x.objednano, prijato: prij, proObjednavky: x.cekajici, doSkladu: Math.max(0, nedodano - x.cekajici),
    };
    vysledek.set(x.karta, [...(vysledek.get(x.karta) ?? []), radek]);
  }
  return vysledek;
}
