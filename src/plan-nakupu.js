// ============================================================
// Počty k objednání u dodavatele ze skladu One SEIL (etapa R4 = E5)
// ============================================================
//
// Rozhodnutí majitele 14. 12. 2026 (.claude/plany/sklad-dilny-z-vydanych-
// objednavek.md): po přepnutí sortimentu Dílny na One SEIL (zdroj one-seil,
// sklad e-shopu v Evidenci a výš s „faktury od“) počítá hromadná akce
// Objednat u dodavatele (src/objednat-u-dodavatele.js) počty sama, plán webu
// (`plan-objednavky`) se nebere. Musí běžet zároveň s výpočtem Skladem pro
// web (src/sortiment-sklad.js, R3): jinak by heuristika webu usuzovala špatně.
//
// Po kartách (vazby SKU e-shopu), všechny živé objednávky bez výdejky od
// nejstarší (stejný výběr jako Skladem pro web):
//  1. kusy, které objednávce už kryje vydaná objednávka (S.krytoNakupem),
//     se nepočítají;
//  2. zbytek potřeby dostane sklad (na skladě − rezervace, nejméně 0);
//  3. pak zbytky balení na cestě: zbytek do skladu z VO Rozpracovaná nebo
//     Objednaná, od nejstarší VO. Vybraná objednávka dostane řádek rozpadu
//     té VO (zbytek se o něj zmenší) a vazbu na ni;
//  4. co vybraným objednávkám zbude, jde do nové VO po kódu dodavatele,
//     zaokrouhlené nahoru na balení u dodavatele (katalog, varianty
//     `baleniDodavatele`); záporný stav karty se přidá navíc. Rozdíl je
//     zbytek do skladu v rozpadu nové VO.
// Objednávky, které nevybral nikdo, kusy jen „spotřebují“ (pořadí od
// nejstarší), nic se jim nezapíše. SKU bez skladové karty jde do VO tak, jak
// bylo objednané, s poznámkou.

import * as S from './sklad.js';
import { kodRadku } from './rozpad-nakupu.js';
import { OBJEDNAVKY_PRED_FAKTURAMI_DNI, STAVY_BEZ_PRODEJE, procNeniSklad } from './sortiment-sklad.js';
import { jePseudoPolozka, vlastniVoSql } from './expedice.js';
import { LIMITY_NAKUPU } from './nakupni-doklady.js';

/** Stavy VO, jejichž zbytek balení se smí přidělit další objednávce. */
export const STAVY_SE_ZBYTKEM = Object.freeze(['rozpracovana', 'objednana']);

const razeniKodu = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });
const seznamCisel = (cisla) => cisla.map((c) => `#${c}`).join(', ');

/**
 * Jestli e-shop objednává podle skladu One SEIL: Dílna se sortimentem na
 * One SEIL a skladem v Evidenci a výš s „faktury od“. { fakturyOd } nebo null.
 */
export async function planZeSkladu(db, shop) {
  if (shop?.schema_webu !== 'dilna' || shop?.zdroj !== 'one-seil') return null;
  const [k] = await db`SELECT rezim, to_char(faktury_od, 'YYYY-MM-DD') AS faktury_od FROM shop_sklad WHERE shop_id = ${shop.id}`;
  if (procNeniSklad(k)) return null;
  return { fakturyOd: k.faktury_od };
}

/** Zaokrouhlí nahoru na celá balení (bez známého balení beze změny). Čistá funkce. */
export function naBaleni(kusu, baleni) {
  if (!(kusu > 0)) return 0;
  if (!(Number.isInteger(baleni) && baleni > 1)) return kusu;
  return Math.ceil(kusu / baleni) * baleni;
}

/**
 * Rozdělí kusy karty mezi objednávky od nejstarší: nejdřív sklad, pak zbytky
 * na cestě (VO od nejstarší). Čistá funkce. `objednavky`: [{ orderId,
 * potreba }] v pořadí; `zbytky`: [{ voId, kusu }]. Vrací Map orderId →
 * { zeSkladu, zeZbytku: [{ voId, n }], zbyva }.
 */
export function pridelKarte(objednavky, { sklad, zbytky }) {
  let volno = Math.max(0, sklad);
  const zbyle = zbytky.map((z) => ({ ...z }));
  const vysledek = new Map();
  for (const o of objednavky) {
    let potreba = Math.max(0, o.potreba);
    const zeSkladu = Math.min(potreba, volno);
    volno -= zeSkladu;
    potreba -= zeSkladu;
    const zeZbytku = [];
    for (const z of zbyle) {
      if (!potreba) break;
      const n = Math.min(potreba, z.kusu);
      if (n > 0) { zeZbytku.push({ voId: z.voId, n }); z.kusu -= n; potreba -= n; }
    }
    vysledek.set(o.orderId, { zeSkladu, zeZbytku, zbyva: potreba });
  }
  return vysledek;
}

/** Živé objednávky e-shopu bez výdejky a bez sledování (jako Skladem pro web) a vybrané. */
async function objednavkyKPrideleni(tx, shopId, fakturyOd, vybraneIds) {
  return tx`
    SELECT o.id, o.order_number, o.created_at FROM shop_orders o
     WHERE o.shop_id = ${shopId}
       AND (o.id = ANY(${vybraneIds}::text[]) OR (
             o.status <> ALL(${STAVY_BEZ_PRODEJE}::text[])
         AND o.created_at >= ${fakturyOd}::date - ${OBJEDNAVKY_PRED_FAKTURAMI_DNI}::int
         AND NOT EXISTS (SELECT 1 FROM sklad_objednavky so WHERE so.order_id = o.id)
         AND NOT EXISTS (SELECT 1 FROM accounting_invoices f
                          WHERE f.order_id = o.id AND f.type = 'issued' AND f.issue_date < ${fakturyOd}::date)))
       AND NOT EXISTS (SELECT 1 FROM sklad_doklady d WHERE d.druh = 'vydej' AND d.order_id = o.id)
     ORDER BY o.created_at, o.id`;
}

/**
 * Zbytky balení na cestě po kartách: VO e-shopu ve stavech STAVY_SE_ZBYTKEM
 * s uloženým rozpadem. Zbytek = řádky bez objednávky a zaniklých objednávek
 * minus kusy z VO, které už přišly do skladu. Map karta → [{ voId, cislo,
 * kusu }] od nejstarší VO.
 */
async function zbytkyNaCeste(tx, shopId, karty) {
  if (!karty.length) return new Map();
  const radky = await tx`
    WITH vo AS (
      SELECT id, cislo, datum, created_at FROM nakupni_doklady
       WHERE druh = 'vydana_objednavka' AND shop_id = ${shopId} AND stav = ANY(${STAVY_SE_ZBYTKEM}::text[]) AND rozpad_at IS NOT NULL
    ), do_skladu AS (
      SELECT z.doklad_id AS vo, z.sklad_polozka_id AS karta, SUM(z.pocet)::int AS n
        FROM nakupni_doklady_rozpad z LEFT JOIN shop_orders o ON o.id = z.order_id
       WHERE z.doklad_id IN (SELECT id FROM vo) AND z.sklad_polozka_id = ANY(${karty}::int[])
         AND (z.order_id IS NULL OR o.status = ANY(${STAVY_BEZ_PRODEJE}::text[]))
       GROUP BY 1, 2
    ), dorazilo AS (
      SELECT d.nakupni_doklad_id AS vo, p.sklad_polozka_id AS karta,
             COALESCE(SUM(p.mnozstvi) FILTER (WHERE p.druh = 'prijem'), 0)::int AS prijato,
             COALESCE(-SUM(p.mnozstvi) FILTER (WHERE p.druh = 'vydej' AND p.order_id IS NOT NULL), 0)::int AS vydano
        FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem'
       WHERE d.nakupni_doklad_id IN (SELECT id FROM vo)
       GROUP BY 1, 2
    )
    SELECT s.vo, v.cislo, s.karta, GREATEST(0, s.n - GREATEST(0, COALESCE(x.prijato, 0) - COALESCE(x.vydano, 0)))::int AS kusu
      FROM do_skladu s JOIN vo v ON v.id = s.vo
      LEFT JOIN dorazilo x ON x.vo = s.vo AND x.karta = s.karta
     ORDER BY v.datum, v.created_at, v.id`;
  const mapa = new Map();
  for (const r of radky) {
    if (r.kusu <= 0) continue;
    if (!mapa.has(r.karta)) mapa.set(r.karta, []);
    mapa.get(r.karta).push({ voId: r.vo, cislo: r.cislo, kusu: r.kusu });
  }
  return mapa;
}

/** Balení u dodavatele po kartách z katalogu (varianty se SKU vazby). Map karta → ks nebo null. */
async function baleniKaret(tx, shopId, karty) {
  if (!karty.length) return new Map();
  const radky = await tx`
    SELECT v.sklad_polozka_id AS karta, (z.pole->>'baleniDodavatele') AS baleni
      FROM sklad_vazby v
      JOIN sortiment_zaznamy z ON z.shop_id = v.shop_id AND z.tabulka = 'varianty' AND upper(btrim(z.pole->>'sku')) = v.sku
     WHERE v.shop_id = ${shopId} AND v.sklad_polozka_id = ANY(${karty}::int[])`;
  const mapa = new Map();
  for (const r of radky) {
    const n = Number(r.baleni);
    if (!Number.isInteger(n) || n <= 0) continue;
    mapa.set(r.karta, mapa.has(r.karta) && mapa.get(r.karta) !== n ? null : n);
  }
  return mapa;
}

/**
 * Plán nové VO pro vybrané objednávky a přidělení zbytků na cestě. Běží
 * v transakci volajícího, který drží zámky vybraných objednávek. Nic
 * nezapisuje. `vybrane`: [{ id, order_number }], `polozky`: položky
 * vybraných objednávek (shop_order_items), `ceny`: SKU → { cena, sDph }.
 *
 * Vrací { polozky (řádky VO), cenySDph, rozpad (řádky rozpadu nové VO bez
 * kódu velkými písmeny), zeZbytku: [{ voId, cislo, kod, kartaId, orderId, n }],
 * zahrnute (čísla do nové VO), zeSkladu (čísla krytá skladem celá),
 * zeZbytkuCisla, upozorneni }.
 */
export async function planObjednani(tx, { shopId, fakturyOd, vybrane, polozky, ceny = new Map() }) {
  const vybraneIds = vybrane.map((o) => o.id);
  const cisloObjednavky = new Map(vybrane.map((o) => [o.id, o.order_number]));
  const upozorneni = [];

  // Vazby SKU → karty e-shopu, kód řádku karty: kód dodavatele z položky, karty, nebo SKU.
  const zbozi = polozky.filter((p) => !jePseudoPolozka(p.sku) && Number(p.quantity) > 0);
  const skus = [...new Set(zbozi.map((p) => String(p.sku ?? '').trim().toUpperCase()).filter(Boolean))];
  const vazby = skus.length ? await tx`
    SELECT v.sku, v.sklad_polozka_id AS karta, v.pocet, k.kod, k.kod_dodavatele, k.nazev
      FROM sklad_vazby v JOIN sklad_polozky k ON k.id = v.sklad_polozka_id
     WHERE v.shop_id = ${shopId} AND v.sku = ANY(${skus}::text[])` : [];
  const vazbySku = new Map();
  for (const v of vazby) {
    if (!vazbySku.has(v.sku)) vazbySku.set(v.sku, []);
    vazbySku.get(v.sku).push(v);
  }
  const karty = new Map(); // karta → { kod, nazev, sku }
  const bezKarty = [];     // položky bez vazby: jdou do VO, jak byly objednané
  for (const p of zbozi) {
    const sku = String(p.sku ?? '').trim().toUpperCase();
    const vs = vazbySku.get(sku);
    if (!vs) { bezKarty.push(p); continue; }
    for (const v of vs) {
      const k = karty.get(v.karta) ?? { kod: '', nazev: '', sku: new Set() };
      const kodPolozky = vs.length === 1 && v.pocet === 1 ? String(p.supplier_code ?? '').trim() : '';
      if (!k.kod) k.kod = kodPolozky || String(v.kod_dodavatele ?? '').trim() || v.kod;
      if (!k.nazev) k.nazev = vs.length === 1 ? String(p.name ?? '').trim() || v.nazev : v.nazev;
      k.sku.add(sku);
      karty.set(v.karta, k);
    }
  }
  const idKaret = [...karty.keys()];

  // Objednávky k přidělení (od nejstarší) a jejich nekrytá potřeba na kartách.
  const vsechny = idKaret.length ? await objednavkyKPrideleni(tx, shopId, fakturyOd, vybraneIds) : [];
  const potreby = new Map(); // orderId → Map karta → kusů
  for (const o of vsechny) {
    const n = await S.potrebyObjednavky(tx, shopId, o.id);
    const kryto = await S.krytoNakupem(tx, o.id);
    const nekryte = new Map();
    for (const [k, kusu] of n) {
      if (!karty.has(k)) continue;
      const zbyva = kusu - Math.min(kusu, kryto.get(k) ?? 0);
      if (zbyva > 0) nekryte.set(k, zbyva);
    }
    if (nekryte.size) potreby.set(o.id, nekryte);
  }

  const stav = await S.stavKaret(tx, idKaret);
  const zbytky = await zbytkyNaCeste(tx, shopId, idKaret);
  const baleni = await baleniKaret(tx, shopId, idKaret);

  const rozpad = [];
  const zeZbytku = [];
  const radkyKaret = [];
  const dostala = new Map(); // orderId → { zeSkladu, zeZbytku, novych }
  const zapis = (orderId, pole, n) => {
    const x = dostala.get(orderId) ?? { zeSkladu: 0, zeZbytku: 0, novych: 0 };
    x[pole] += n;
    dostala.set(orderId, x);
  };
  for (const [kartaId, k] of [...karty].sort(([, a], [, b]) => razeniKodu.compare(a.kod, b.kod))) {
    const s = stav.get(kartaId) ?? { naSklade: 0, aktivni: 0, chybi: 0 };
    const naSklade = s.naSklade - s.aktivni - s.chybi;
    const poradi = vsechny.filter((o) => potreby.get(o.id)?.has(kartaId)).map((o) => ({ orderId: o.id, potreba: potreby.get(o.id).get(kartaId) }));
    const zbytkyKarty = zbytky.get(kartaId) ?? [];
    const prideleno = pridelKarte(poradi, { sklad: naSklade, zbytky: zbytkyKarty });
    const kod = kodRadku(k.kod);
    let proObjednavky = 0;
    const cisla = [];
    for (const id of vybraneIds) {
      const p = prideleno.get(id);
      if (!p) continue;
      if (p.zeSkladu) zapis(id, 'zeSkladu', p.zeSkladu);
      for (const z of p.zeZbytku) {
        const vo = zbytkyKarty.find((x) => x.voId === z.voId);
        zeZbytku.push({ voId: z.voId, cislo: vo?.cislo, kartaId, orderId: id, n: z.n });
        zapis(id, 'zeZbytku', z.n);
      }
      if (p.zbyva > 0) {
        rozpad.push({ kod, kartaId, orderId: id, pocet: p.zbyva });
        proObjednavky += p.zbyva;
        cisla.push(cisloObjednavky.get(id));
        zapis(id, 'novych', p.zbyva);
      }
    }
    const zaporny = Math.max(0, -naSklade);
    const potreba = proObjednavky + zaporny;
    if (potreba <= 0) continue;
    const b = baleni.get(kartaId) ?? null;
    const pocet = naBaleni(potreba, b);
    const doSkladu = pocet - proObjednavky;
    if (doSkladu > 0) rozpad.push({ kod, kartaId, orderId: null, pocet: doSkladu });
    const poznamky = [b > 1 ? `balení po ${b} ks` : 'neznámé balení, zkontrolujte počet'];
    if (zaporny) poznamky.push(`doplňuje záporný stav ${zaporny} ks`);
    if (cisla.length) poznamky.push(`obj. ${seznamCisel(cisla)}`);
    if (doSkladu > 0) poznamky.push(`do skladu ${doSkladu} ks`);
    const c = [...k.sku].map((sku) => ceny.get(sku)).find((x) => x && x.cena !== null) ?? null;
    radkyKaret.push({ kod: k.kod, nazev: k.nazev || k.kod, pocet, cena: c, poznamky });
  }

  // SKU bez karty: jak bylo objednané, sečteno po kódu.
  const bez = new Map();
  for (const p of bezKarty) {
    const kod = String(p.supplier_code ?? '').trim() || String(p.sku ?? '').trim();
    const x = bez.get(kod.toUpperCase()) ?? { kod, nazev: String(p.name ?? '').trim() || kod, pocet: 0, sku: String(p.sku ?? '').trim().toUpperCase(), objednavky: new Set() };
    x.pocet += Number(p.quantity);
    x.objednavky.add(cisloObjednavky.get(p.order_id));
    bez.set(kod.toUpperCase(), x);
    zapis(p.order_id, 'novych', Number(p.quantity));
  }
  for (const x of bez.values()) {
    radkyKaret.push({ kod: x.kod, nazev: x.nazev, pocet: x.pocet, cena: ceny.get(x.sku) ?? null,
      poznamky: ['bez skladové karty, zkontrolujte balení', `obj. ${seznamCisel([...x.objednavky])}`] });
  }
  if (bez.size) upozorneni.push(`zboží bez skladové karty (${[...bez.values()].map((x) => x.kod).join(', ')}) je v objednávce, jak bylo objednané. Založte kartu se SKU, ať ho sklad počítá.`);

  const sCenou = radkyKaret.map((r) => r.cena).filter(Boolean);
  const cenySDph = sCenou.length > 0 && sCenou.every((x) => x.sDph === true);
  const polozkyVo = radkyKaret.map((r) => {
    const opacna = r.cena && typeof r.cena.sDph === 'boolean' && r.cena.sDph !== cenySDph;
    return {
      nazev: r.nazev.slice(0, LIMITY_NAKUPU.polozkaNazev),
      kod: r.kod.slice(0, LIMITY_NAKUPU.kod),
      pocet: r.pocet, jednotka: 'ks',
      cena: r.cena && !opacna ? Number(r.cena.cena).toFixed(2) : null,
      poznamka: r.poznamky.join(' · ').slice(0, LIMITY_NAKUPU.polozkaPoznamka),
    };
  });

  const zahrnute = vybrane.filter((o) => dostala.get(o.id)?.novych > 0).map((o) => o.order_number);
  const zeZbytkuCisla = vybrane.filter((o) => !dostala.get(o.id)?.novych && dostala.get(o.id)?.zeZbytku > 0).map((o) => o.order_number);
  const zeSkladu = vybrane.filter((o) => !dostala.get(o.id)?.novych && !dostala.get(o.id)?.zeZbytku).map((o) => o.order_number);
  return { polozky: polozkyVo, cenySDph, rozpad, zeZbytku, zahrnute, zeSkladu, zeZbytkuCisla, upozorneni };
}

/**
 * Zapíše přidělení zbytku na cestě objednávce: řádek rozpadu starší VO pro
 * objednávku, zbytek (řádek bez objednávky, pak řádky zaniklých objednávek)
 * o tolik menší, vazba VO ↔ objednávka a událost na VO. Vazba nese kód
 * zbytku (kody_zbytku, migrace 099, jako navazZbytky před přepnutím): už
 * navázané zbytkové vazbě kód přidá, vazbu s celým zbožím nechá. Má-li
 * objednávka už vazbu s celým zbožím na nezrušenou VO (vlastniVoSql), je
 * vložená i rozšířená zbytková vazba smíšená (`smisena`, i mimo akci; jednou
 * smíšená zůstane). Vlastní VO, kterou běh založí až potom, dopočítá
 * oznacSmisene v src/objednat-u-dodavatele.js na konci běhu. Volající drží
 * zámek VO (FOR UPDATE) a objednávky.
 */
export async function prevedZbytek(tx, { voId, kartaId, orderId, n, cisloObjednavky, uzivatelId = null }) {
  const zdroje = await tx`
    SELECT z.kod, z.order_id, z.pocet FROM nakupni_doklady_rozpad z LEFT JOIN shop_orders o ON o.id = z.order_id
     WHERE z.doklad_id = ${voId} AND z.sklad_polozka_id = ${kartaId}
       AND (z.order_id IS NULL OR o.status = ANY(${STAVY_BEZ_PRODEJE}::text[]))
     ORDER BY (z.order_id IS NULL) DESC, z.order_id`;
  let zbyva = n;
  let kod = null;
  for (const z of zdroje) {
    if (!zbyva) break;
    const m = Math.min(zbyva, z.pocet);
    kod ??= z.kod;
    if (m === z.pocet) {
      await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${voId} AND kod = ${z.kod} AND sklad_polozka_id = ${kartaId} AND order_id IS NOT DISTINCT FROM ${z.order_id}`;
    } else {
      await tx`UPDATE nakupni_doklady_rozpad SET pocet = pocet - ${m} WHERE doklad_id = ${voId} AND kod = ${z.kod} AND sklad_polozka_id = ${kartaId} AND order_id IS NOT DISTINCT FROM ${z.order_id}`;
    }
    zbyva -= m;
  }
  const prevedeno = n - zbyva;
  if (!prevedeno) return 0;
  await tx`
    INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet, created_by)
    VALUES (${voId}, ${kod}, ${kartaId}, ${orderId}, ${prevedeno}, ${uzivatelId})
    ON CONFLICT ON CONSTRAINT nakupni_doklady_rozpad_uq DO UPDATE SET pocet = nakupni_doklady_rozpad.pocet + EXCLUDED.pocet`;
  await tx`
    INSERT INTO nakupni_doklady_objednavky (doklad_id, order_id, kody_zbytku, smisena)
    VALUES (${voId}, ${orderId}, ARRAY[upper(btrim(${kod}))], ${vlastniVoSql(tx, orderId)})
    ON CONFLICT (doklad_id, order_id) DO UPDATE
      SET kody_zbytku = ARRAY(SELECT DISTINCT k FROM unnest(nakupni_doklady_objednavky.kody_zbytku || EXCLUDED.kody_zbytku) k ORDER BY k),
          smisena = nakupni_doklady_objednavky.smisena OR EXCLUDED.smisena
      WHERE cardinality(nakupni_doklady_objednavky.kody_zbytku) > 0`;
  await tx`
    INSERT INTO nakupni_doklady_udalosti (doklad_id, druh, text, detail, created_by)
    VALUES (${voId}, 'uprava', ${`Zbytek balení ${kod}: ${prevedeno} ks přiděleno objednávce #${cisloObjednavky}`},
            ${tx.json({ kod, kartaId, orderId, kusu: prevedeno })}, ${uzivatelId})`;
  return prevedeno;
}
