// Jádro skladu e-shopů (migrace 071): stav karet, sledování objednávek,
// rezervace podle úrovně, krytí podle priority, výdej, vratka, příjem,
// inventura a oprava. Bez rout a plánovače: volá ho pokladna, administrace
// skladu a dorovnání (docs/moduly.md → Sklad).
//
// Pravidla:
//  - jedno pořadí zámků: poradní zámek objednávky (52006) → karty
//    (ORDER BY id FOR NO KEY UPDATE) → teprve pak čtení a změny rezervací.
//    Řádek sklad_rezervace se mění jen pod zámkem své karty; FOR UPDATE na
//    rezervacích ani na sklad_objednavky se nebere, takže obrácené pořadí
//    nevznikne. Kdo už drží karty, cizí objednávku nezamyká;
//  - zásoba se mění jen pohybem v sklad_pohyby (kniha se jen přidává);
//  - každá transakce, která mění zásobu nebo rezervace, končí overKryti();
//  - uvnitř transakce se nevolá push, fetch, e-mail ani getDb(): problém se
//    jen zapíše (push = TRUE) a pošle ho src/obchod-upozorneni.js po commitu;
//  - tenhle soubor neimportuje src/push.js (hlídá test).
import { limityTransakce, POMOCNE_SKU } from './katalog.js';

/** Poradní zámky obchodu (52001–52005 mají jiné moduly). */
export const ZAMEK_OBJEDNAVKY = 52_006;
export const ZAMEK_NASTAVENI = 52_007;
export const ZAMEK_DENNI_KONTROLY = 52_008;
export const ZAMEK_DOKLADU = 52_009;

export const STAV_VYRIZENA = 'Vyřízena';
export const STAV_STORNOVANA = 'Stornována';
/** videny_stav smazané objednávky (řádek shop_orders zmizel). */
export const STAV_SMAZANA = '(smazána)';
export const PLATBA_KARTOU = 'Platba kartou';
export const PLATBA_PREVODEM = 'Bankovní převod';
export const PLATBA_DOBIRKOU = 'Dobírka';

/**
 * Režimy, ve kterých sklad rezervuje kusy objednávkám (pokladna, tik,
 * API). Evidence (migrace 072) jen počítá doklady: příjem z přijatých
 * faktur, výdejky z vystavených; objednávky se nemění a nic se neodmítá.
 */
export const REZIMY_S_REZERVACI = Object.freeze(['soubeh', 'ostry']);
export const rezervuje = (rezim) => REZIMY_S_REZERVACI.includes(rezim);

const UZAVRENE = [STAV_VYRIZENA, STAV_STORNOVANA];
const KRYTI = ['nekryta-rezervace', 'zaplaceno-bez-zbozi'];
export const MAX_KUSU = 100_000;
/** Nejvíc karet v jedné inventuře (Dílna jich má kolem 900). */
export const MAX_KARET_INVENTURY = 2000;

/** Chyba pro volajícího (route, API): `kod` jde do odpovědi nebo hlášky. */
export class ChybaSkladu extends Error {
  constructor(kod, detail = {}) {
    super(`sklad: ${kod}`);
    this.name = 'ChybaSkladu';
    this.kod = kod;
    this.detail = detail;
  }
}

const OPAKOVAT = new Set(['40P01', '40001']);

/**
 * Transakce skladu s limity (lock 5 s, příkaz 15 s, nečinnost 10 s).
 * Uváznutí a chybu serializace zopakuje až třikrát; jiná chyba projde,
 * kromě té, kterou volající označí `opakovat(err)` (kolize čísla objednávky).
 */
export async function transakceSkladu(sql, fn, { pokusu = 3, opakovat = null } = {}) {
  for (let pokus = 1; ; pokus++) {
    try {
      return await sql.begin(async (tx) => {
        await limityTransakce(tx);
        return fn(tx);
      });
    } catch (err) {
      if (pokus >= pokusu || !(OPAKOVAT.has(err?.code) || opakovat?.(err))) throw err;
      await new Promise((r) => setTimeout(r, 20 * pokus + Math.floor(Math.random() * 30)));
    }
  }
}

const celaCisla = (ids) => [...new Set(ids.map(Number))].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);

// ── Zámky ──────────────────────────────────────────────────────

export async function zamkniObjednavku(tx, orderId) {
  await tx`SELECT pg_advisory_xact_lock(${ZAMEK_OBJEDNAVKY}::int, hashtext(${String(orderId)}::text))`;
}

/** Zámek objednávky jen zkusí (volající už drží karty): true = zamčeno. */
export async function zkusZamknoutObjednavku(tx, orderId) {
  const [r] = await tx`SELECT pg_try_advisory_xact_lock(${ZAMEK_OBJEDNAVKY}::int, hashtext(${String(orderId)}::text)) AS ok`;
  return r.ok;
}

/** Zamkne karty v pořadí id; vrátí id karet, které existují. */
export async function zamkniKarty(tx, ids) {
  const seznam = celaCisla(ids);
  if (!seznam.length) return [];
  const r = await tx`SELECT id FROM sklad_polozky WHERE id = ANY(${seznam}::int[]) ORDER BY id FOR NO KEY UPDATE`;
  return r.map((x) => x.id);
}

// ── Stav (jen dotazy) ──────────────────────────────────────────

/**
 * Stav karet: na skladě = Σ pohybů, aktivní a chybí = Σ rezervací v tom
 * stavu, dostupné = max(0, na skladě − aktivní − chybí). Map id → stav.
 */
export async function stavKaret(db, ids) {
  const seznam = celaCisla(ids);
  if (!seznam.length) return new Map();
  const radky = await db`
    SELECT p.id,
      COALESCE((SELECT SUM(mnozstvi) FROM sklad_pohyby    WHERE sklad_polozka_id = p.id), 0)::int                     AS na_sklade,
      COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav = 'aktivni'), 0)::int AS aktivni,
      COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace WHERE sklad_polozka_id = p.id AND stav = 'chybi'), 0)::int   AS chybi
      FROM sklad_polozky p WHERE p.id = ANY(${seznam}::int[])`;
  return new Map(radky.map((r) => [r.id, {
    naSklade: r.na_sklade, aktivni: r.aktivni, chybi: r.chybi,
    dostupne: Math.max(0, r.na_sklade - r.aktivni - r.chybi),
  }]));
}

/**
 * Dostupnost SKU e-shopu (i multipacku): min přes vazby ⌊dostupné / počet⌋.
 * Map sku → kusů; SKU bez vazby v mapě není.
 */
export async function dostupnostSku(db, shopId, skus = null) {
  const vazby = skus
    ? await db`SELECT sku, sklad_polozka_id, pocet FROM sklad_vazby WHERE shop_id = ${shopId} AND sku = ANY(${skus}::text[])`
    : await db`SELECT sku, sklad_polozka_id, pocet FROM sklad_vazby WHERE shop_id = ${shopId}`;
  const stav = await stavKaret(db, vazby.map((v) => v.sklad_polozka_id));
  const podleSku = new Map();
  for (const v of vazby) {
    const kusu = Math.floor((stav.get(v.sklad_polozka_id)?.dostupne ?? 0) / v.pocet);
    podleSku.set(v.sku, Math.min(podleSku.get(v.sku) ?? Infinity, kusu));
  }
  return podleSku;
}

/** Poslední pořizovací cena karty (Kč bez DPH za kus, 4 místa), nebo null. */
export async function posledniNakupniCena(db, kartaId) {
  const [r] = await db`
    SELECT nakupni_cena FROM sklad_pohyby
     WHERE sklad_polozka_id = ${kartaId} AND druh = 'prijem' AND nakupni_cena IS NOT NULL
     ORDER BY created_at DESC, id DESC LIMIT 1`;
  return r ? Number(r.nakupni_cena) : null;
}

/** Nastavení skladu e-shopu; bez řádku je sklad vypnutý. */
export async function nastaveniSkladu(db, shopId) {
  const [r] = await db`
    SELECT rezim, sledovat_od, faktury_od, lhuta_karty_min, max_drzeni_karty_h, lhuta_prevodu_dni
      FROM shop_sklad WHERE shop_id = ${shopId}`;
  return r ?? { rezim: 'vypnuto', sledovat_od: null, faktury_od: null, lhuta_karty_min: 120, max_drzeni_karty_h: 24, lhuta_prevodu_dni: 7 };
}

/**
 * Značka stavu karty pro inventuru: počet a součet pohybů a otisk
 * otevřených rezervací. Jakýkoli pohyb nebo změna aktivní či chybějící
 * rezervace mezi náhledem a zaúčtováním značku změní. Map id → text.
 */
export async function znackyKaret(db, ids) {
  const seznam = celaCisla(ids);
  if (!seznam.length) return new Map();
  const r = await db`
    SELECT p.id,
           (SELECT count(*) FROM sklad_pohyby WHERE sklad_polozka_id = p.id)::text || '.' ||
           COALESCE((SELECT SUM(mnozstvi) FROM sklad_pohyby WHERE sklad_polozka_id = p.id), 0)::text || '.' ||
           left(md5(COALESCE((SELECT string_agg(r.id::text || ':' || r.stav || ':' || r.mnozstvi::text, ',' ORDER BY r.id)
                                FROM sklad_rezervace r
                               WHERE r.sklad_polozka_id = p.id AND r.stav IN ('aktivni','chybi')), '')), 12) AS znacka
      FROM sklad_polozky p WHERE p.id = ANY(${seznam}::int[])`;
  return new Map(r.map((x) => [x.id, x.znacka]));
}

// ── Problémy ───────────────────────────────────────────────────

/**
 * Zapíše otevřený problém, jen když stejný (druh, předmět) otevřený není.
 * Push se pošle po commitu (outbox), jen u nově vzniklého. Vrací id, nebo null.
 */
export async function zapisProblem(tx, { druh, predmet, shopId = null, orderId = null, kartaId = null, text, detail = {}, push = false }) {
  const [r] = await tx`
    INSERT INTO obchod_problemy (druh, predmet, shop_id, order_id, sklad_polozka_id, text, detail, push)
    VALUES (${druh}, ${predmet}, ${shopId}, ${orderId}, ${kartaId}, ${String(text).slice(0, 1000)}, ${tx.json(detail)}, ${push})
    ON CONFLICT (druh, predmet) WHERE vyresen_at IS NULL DO NOTHING
    RETURNING id`;
  return r ? r.id : null;
}

/** Vyřeší otevřené problémy daných druhů a předmětů. Vrací počet. */
export async function vyresProblemy(tx, { druhy, predmety, jak = 'automaticky', uzivatelId = null }) {
  if (!predmety.length) return 0;
  const r = await tx`
    UPDATE obchod_problemy SET vyresen_at = now(), jak_vyreseno = ${jak}, vyresil = ${uzivatelId}
     WHERE vyresen_at IS NULL AND druh = ANY(${druhy}::text[]) AND predmet = ANY(${predmety}::text[])
    RETURNING id`;
  return r.length;
}

const cisloObjednavky = (r) => (r?.order_number ? `#${r.order_number}` : `(${r?.order_id ?? 'smazaná'})`);

// ── Sledování objednávky ───────────────────────────────────────

/**
 * Začne sledovat objednávku (pod zámkem 52006, e-shop musí mít řádek
 * shop_sklad): řádek sklad_objednavky a potřeby po kartách z položek
 * × vazeb. Položky se čtou jen tady, jednou. SKU bez vazby dá problém
 * `neznamy-sku`. Už sledovanou nechá být.
 */
export async function zacniSledovat(tx, objednavka, zdroj) {
  const { id: orderId, shop_id: shopId, created_at: kdy } = objednavka;
  const [novy] = await tx`
    INSERT INTO sklad_objednavky (order_id, shop_id, zdroj, objednavka_at)
    VALUES (${orderId}, ${shopId}, ${zdroj}, ${kdy})
    ON CONFLICT (order_id) DO NOTHING RETURNING order_id`;
  if (!novy) return { novy: false };

  const { potreby, nezname } = await potrebyZPolozek(tx, shopId, orderId);
  if (potreby.size) {
    await tx`INSERT INTO sklad_potreby ${tx([...potreby].map(([k, pocet]) => ({ order_id: orderId, sklad_polozka_id: k, pocet })), 'order_id', 'sklad_polozka_id', 'pocet')}`;
  }
  await problemyNeznamychSku(tx, shopId, orderId, nezname);
  return { novy: true, potreby, nezname };
}

/**
 * Kusy po kartách z položek objednávky × vazeb e-shopu (pomocné řádky
 * DOPRAVA, DOBIRKA, SLEVA-REG, PRACE se přeskočí). `nezname` = SKU bez vazby.
 */
async function potrebyZPolozek(tx, shopId, orderId) {
  const polozky = await tx`SELECT upper(btrim(sku)) AS sku, quantity FROM shop_order_items WHERE order_id = ${orderId}`;
  const kusu = new Map();
  for (const p of polozky) {
    if (!p.sku || POMOCNE_SKU.includes(p.sku) || !(p.quantity > 0)) continue;
    kusu.set(p.sku, (kusu.get(p.sku) ?? 0) + p.quantity);
  }
  const skus = [...kusu.keys()];
  const vazby = skus.length
    ? await tx`SELECT sku, sklad_polozka_id, pocet FROM sklad_vazby WHERE shop_id = ${shopId} AND sku = ANY(${skus}::text[])`
    : [];
  const potreby = new Map();
  const sVazbou = new Set();
  for (const v of vazby) {
    sVazbou.add(v.sku);
    potreby.set(v.sklad_polozka_id, (potreby.get(v.sklad_polozka_id) ?? 0) + kusu.get(v.sku) * v.pocet);
  }
  return { potreby, nezname: skus.filter((s) => !sVazbou.has(s)) };
}

/** Kusy po kartách z položek objednávky × vazeb e-shopu (Map karta → kusy), bez pomocných řádků. */
export async function potrebyObjednavky(tx, shopId, orderId) {
  return (await potrebyZPolozek(tx, shopId, orderId)).potreby;
}

/**
 * Kusy objednávky po kartách, které kryje vydaná objednávka zboží (rozpad,
 * migrace 093): už vydané při kontrole dodávky (pohyb `vydej` pod příjemkou)
 * a čekající v rozpadu nezrušených VO, které ještě nedorazily. Map karta →
 * kusy. Výdejka k faktuře je nevydá podruhé.
 */
export async function krytoNakupem(tx, orderId) {
  const radky = await tx`
    WITH vydano AS (
      SELECT d.nakupni_doklad_id AS vo, p.sklad_polozka_id AS karta, -SUM(p.mnozstvi)::int AS n
        FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem'
       WHERE p.order_id = ${orderId} AND p.druh = 'vydej'
       GROUP BY 1, 2
    ), rozpad AS (
      SELECT z.doklad_id AS vo, z.sklad_polozka_id AS karta, SUM(z.pocet)::int AS n
        FROM nakupni_doklady_rozpad z
        JOIN nakupni_doklady v ON v.id = z.doklad_id AND v.druh = 'vydana_objednavka' AND v.stav <> 'zrusena'
       WHERE z.order_id = ${orderId}
       GROUP BY 1, 2
    )
    SELECT COALESCE(v.karta, r.karta) AS karta, SUM(GREATEST(COALESCE(v.n, 0), COALESCE(r.n, 0)))::int AS n
      FROM vydano v FULL JOIN rozpad r ON r.vo = v.vo AND r.karta = v.karta
     GROUP BY 1`;
  return new Map(radky.map((r) => [r.karta, r.n]));
}

async function problemyNeznamychSku(tx, shopId, orderId, nezname, { doklad = null } = {}) {
  if (!nezname.length) return;
  const { rezim } = await nastaveniSkladu(tx, shopId);
  const [o] = await tx`SELECT order_number FROM shop_orders WHERE id = ${orderId}`;
  const cislo = cisloObjednavky({ ...o, order_id: orderId });
  for (const sku of nezname) {
    await zapisProblem(tx, {
      druh: 'neznamy-sku', predmet: `sku:${shopId}:${sku}`, shopId, orderId,
      text: doklad
        ? `SKU ${sku} (objednávka ${cislo}) se nevede skladem, výdejka ${doklad} ho neodepsala: založte kartu s vazbou a kus odepište opravou`
        : `SKU ${sku} (objednávka ${cislo}) se nevede skladem: chybí vazba na skladovou kartu`,
      detail: { sku }, push: rezim === 'ostry',
    });
  }
}

// ── Srovnání objednávky ────────────────────────────────────────

async function vydejRadku(tx, r, mnozstvi, { uzivatelId = null, dokladId = null, poznamka = '' } = {}) {
  const klic = `vydej:rez:${r.id}`;
  let [p] = await tx`
    INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id, rezervace_id, idempotentni_klic, poznamka, created_by)
    VALUES (${r.sklad_polozka_id}, 'vydej', ${-mnozstvi}, ${dokladId}, ${r.order_id}, ${r.id}, ${klic}, ${poznamka.slice(0, 500)}, ${uzivatelId})
    ON CONFLICT (idempotentni_klic) DO NOTHING RETURNING id`;
  if (!p) [p] = await tx`SELECT id FROM sklad_pohyby WHERE idempotentni_klic = ${klic}`;
  await tx`
    UPDATE sklad_rezervace
       SET stav = 'vydana', mnozstvi = ${mnozstvi}, uvolneno_duvod = NULL, vydej_pohyb_id = ${p.id}, zmeneno_at = clock_timestamp()
     WHERE id = ${r.id}`;
}

async function uvolni(tx, r, duvod) {
  await tx`UPDATE sklad_rezervace SET stav = 'uvolnena', uvolneno_duvod = ${duvod}, zmeneno_at = clock_timestamp() WHERE id = ${r.id}`;
}

async function noveKolo(tx, orderId, kartaId, kolo, mnozstvi) {
  const [r] = await tx`
    INSERT INTO sklad_rezervace (order_id, sklad_polozka_id, kolo, mnozstvi, stav)
    VALUES (${orderId}, ${kartaId}, ${kolo}, ${mnozstvi}, 'chybi')
    RETURNING id, order_id, sklad_polozka_id, kolo, mnozstvi, vraceno, stav`;
  return r;
}

/**
 * Srovná rezervace objednávky s jejím *současným* stavem (podle úrovně,
 * ne podle přechodu). Volá ji pokladna, tik, tlačítka administrace
 * i endpointy. Cíl:
 *  - smazaná nebo Stornována → ZAVRIT (otevřené řádky uvolnit);
 *  - Vyřízena → VYDAT (otevřené řádky vydat, při přechodu dorovnat novým kolem);
 *  - otevřená: nezaplacená karta / převod po lhůtě → LHUTA; uvolněná lhůtou
 *    a pořád nezaplacená → LHUTA_TRVA (beze změny, `obnovit` ji obnoví);
 *    jinak DRZET (drženo = potřeba).
 */
export async function srovnejObjednavku(tx, orderId, { obnovit = false } = {}) {
  await zamkniObjednavku(tx, orderId);
  const [so] = await tx`SELECT *, now() AS ted FROM sklad_objednavky WHERE order_id = ${orderId}`;
  if (!so) return { sledovana: false };
  const [o] = await tx`
    SELECT o.id, o.order_number, o.status, o.payment_method,
           (o.paid_at IS NOT NULL OR o.status = 'Zaplaceno'
            OR (o.payment_method = ${PLATBA_PREVODEM} AND EXISTS (
                  SELECT 1 FROM accounting_invoices i
                   WHERE i.order_id = o.id AND i.type = 'proforma' AND i.status = 'Zaplacena'))) AS zaplaceno
      FROM shop_orders o WHERE o.id = ${orderId}`;
  const nast = await nastaveniSkladu(tx, so.shop_id);
  const potreby = new Map((await tx`SELECT sklad_polozka_id, pocet FROM sklad_potreby WHERE order_id = ${orderId}`)
    .map((r) => [r.sklad_polozka_id, r.pocet]));
  const kartyRez = (await tx`SELECT DISTINCT sklad_polozka_id FROM sklad_rezervace WHERE order_id = ${orderId}`).map((r) => r.sklad_polozka_id);
  const karty = await zamkniKarty(tx, [...potreby.keys(), ...kartyRez]);
  const rezervace = await tx`
    SELECT id, order_id, sklad_polozka_id, kolo, mnozstvi, vraceno, stav FROM sklad_rezervace
     WHERE order_id = ${orderId} ORDER BY sklad_polozka_id, kolo`;

  const stav = o ? o.status : STAV_SMAZANA;
  const prechod = so.videny_stav !== stav;
  const karta = o?.payment_method === PLATBA_KARTOU;
  const prevod = o?.payment_method === PLATBA_PREVODEM;
  const zaplaceno = Boolean(o?.zaplaceno);
  const ted = so.ted;

  // Lhůta: u karty ji nastaví pokladna nebo endpoint rezervace; karta mimo
  // pokladnu dostane při první kontrole výchozí lhůtu od vzniku objednávky,
  // ať ruční „Přijata“ nedrží sadu navždy. Převod se počítá vždy od vzniku.
  let drzetDo = so.drzet_do;
  if (karta && !zaplaceno && !drzetDo && so.videny_stav === null && !so.uvolneno_lhutou) {
    drzetDo = new Date(so.objednavka_at.getTime() + nast.lhuta_karty_min * 60_000);
  }
  if (prevod && !zaplaceno && !so.uvolneno_lhutou) {
    drzetDo = nast.lhuta_prevodu_dni ? new Date(so.objednavka_at.getTime() + nast.lhuta_prevodu_dni * 86_400_000) : null;
  }

  let cil;
  if (!o || stav === STAV_STORNOVANA) cil = 'ZAVRIT';
  else if (stav === STAV_VYRIZENA) cil = 'VYDAT';
  else if ((karta || prevod) && !zaplaceno && drzetDo && drzetDo < ted) cil = 'LHUTA';
  else if (so.uvolneno_lhutou && !zaplaceno && !obnovit) cil = 'LHUTA_TRVA';
  else cil = 'DRZET';

  let vydanoCelkem = 0;
  for (const k of karty) {
    const radky = rezervace.filter((r) => r.sklad_polozka_id === k);
    const potreba = potreby.get(k) ?? 0;
    const otevreny = radky.find((r) => r.stav !== 'vydana') ?? null;
    const drziOtevreny = otevreny && otevreny.stav !== 'uvolnena' ? otevreny.mnozstvi : 0;
    const vydanoCiste = radky.filter((r) => r.stav === 'vydana').reduce((s, r) => s + r.mnozstvi - r.vraceno, 0);
    const maxKolo = radky.reduce((m, r) => Math.max(m, r.kolo), 0);
    vydanoCelkem += vydanoCiste;

    if (cil === 'DRZET') {
      const chybi = potreba - drziOtevreny - vydanoCiste;
      if (chybi > 0) {
        if (otevreny && otevreny.stav !== 'uvolnena') {
          await tx`UPDATE sklad_rezervace SET mnozstvi = mnozstvi + ${chybi}, stav = 'chybi', zmeneno_at = clock_timestamp() WHERE id = ${otevreny.id}`;
        } else if (otevreny) {
          await tx`
            UPDATE sklad_rezervace SET mnozstvi = ${chybi}, stav = 'chybi', uvolneno_duvod = NULL, zmeneno_at = clock_timestamp()
             WHERE id = ${otevreny.id}`;
        } else {
          await noveKolo(tx, orderId, k, maxKolo + 1, chybi);
        }
      } else if (chybi < 0 && drziOtevreny > 0) {
        // Drží víc, než potřebuje (nemá nastat): přebytek pustit.
        const zbude = drziOtevreny + chybi;
        if (zbude > 0) await tx`UPDATE sklad_rezervace SET mnozstvi = ${zbude}, zmeneno_at = clock_timestamp() WHERE id = ${otevreny.id}`;
        else await uvolni(tx, otevreny, 'storno');
      }
    } else if (cil === 'VYDAT') {
      let zbyva = potreba - vydanoCiste;
      if (otevreny) {
        if (zbyva > 0) {
          await vydejRadku(tx, otevreny, zbyva);
          zbyva = 0;
        } else if (otevreny.stav !== 'uvolnena') {
          await uvolni(tx, otevreny, 'storno');
        }
      }
      // Dorovnat jen při přechodu: vratka u vyřízené (odstoupení) se znovu nevydává.
      if (prechod && zbyva > 0) {
        const r = await noveKolo(tx, orderId, k, maxKolo + 1, zbyva);
        await vydejRadku(tx, r, zbyva);
      }
    } else if (cil === 'ZAVRIT' || cil === 'LHUTA') {
      if (otevreny && otevreny.stav !== 'uvolnena') {
        await uvolni(tx, otevreny, cil === 'LHUTA' ? 'lhuta' : (o ? 'storno' : 'smazana'));
      }
    }
  }

  const predmet = `obj:${orderId}`;
  const push = nast.rezim === 'ostry';
  if (cil === 'DRZET' && prechod && so.videny_stav === STAV_VYRIZENA) {
    await zapisProblem(tx, {
      druh: 'vracena-z-vyrizene', predmet, shopId: so.shop_id, orderId,
      text: `Objednávka ${cisloObjednavky(o)} se vrátila z Vyřízena: zásoba se sama nevrací, případnou vratku potvrď ve skladu`,
    });
  }
  if (cil === 'ZAVRIT' && prechod && vydanoCelkem > 0) {
    await zapisProblem(tx, {
      druh: 'storno-po-vydeji', predmet, shopId: so.shop_id, orderId, push,
      text: `Objednávka ${cisloObjednavky(o ?? { order_id: orderId })} je ${o ? 'stornovaná' : 'smazaná'}, ale zboží už odešlo (${vydanoCelkem} ks): balík se vrací, potvrď vratku`,
      detail: { kusu: vydanoCelkem },
    });
  }
  if (cil !== 'ZAVRIT' && prechod && [STAV_STORNOVANA, STAV_SMAZANA].includes(so.videny_stav)) {
    await vyresProblemy(tx, { druhy: ['storno-po-vydeji'], predmety: [predmet] });
  }

  const drzi = cil === 'DRZET' || cil === 'LHUTA_TRVA';
  const drzetDoNove = drzi && !zaplaceno && (karta || prevod) ? drzetDo : null;
  const uvolnenoLhutou = cil === 'LHUTA' ? true : cil === 'LHUTA_TRVA' ? so.uvolneno_lhutou : false;
  await tx`
    UPDATE sklad_objednavky
       SET videny_stav = ${stav}, drzet_do = ${drzetDoNove}, uvolneno_lhutou = ${uvolnenoLhutou}, zkontrolovano_at = now()
     WHERE order_id = ${orderId}`;

  await srovnejKryti(tx, karty);
  await overObjednavku(tx, orderId);
  await overKryti(tx, karty);
  return { sledovana: true, cil, prechod, stav, karty };
}

/** Drženo ≤ potřeba na každé kartě objednávky; jinak výjimka (ROLLBACK). */
async function overObjednavku(tx, orderId) {
  const r = await tx`
    SELECT k.sklad_polozka_id,
           COALESCE((SELECT pocet FROM sklad_potreby p WHERE p.order_id = ${orderId} AND p.sklad_polozka_id = k.sklad_polozka_id), 0) AS potreba,
           COALESCE(SUM(CASE WHEN r.stav IN ('aktivni','chybi') THEN r.mnozstvi
                             WHEN r.stav = 'vydana' THEN r.mnozstvi - r.vraceno ELSE 0 END), 0)::int AS drzeno
      FROM (SELECT DISTINCT sklad_polozka_id FROM sklad_rezervace WHERE order_id = ${orderId}) k
      JOIN sklad_rezervace r ON r.order_id = ${orderId} AND r.sklad_polozka_id = k.sklad_polozka_id
     GROUP BY k.sklad_polozka_id`;
  for (const x of r) {
    if (x.drzeno > x.potreba) throw new ChybaSkladu('drzeno-nad-potrebu', { orderId, karta: x.sklad_polozka_id, drzeno: x.drzeno, potreba: x.potreba });
  }
}

// ── Krytí ──────────────────────────────────────────────────────

/** Třída priority: 2 zaplaceno, 1 dobírka, 0 nezaplacená karta nebo převod. */
const trida = (r) => (r.zaplaceno ? 2 : r.payment_method === PLATBA_DOBIRKOU ? 1 : 0);

/**
 * Srovná krytí na zamčených kartách:
 *  1. převis: dokud Σ aktivních > max(0, na skladě), přejde na `chybi`
 *     aktivní řádek s nejnižší prioritou (třída ↑, novější dřív);
 *  2. přidělení: `chybi` řádky srovnaných otevřených objednávek podle
 *     třídy ↓ a stáří, first-fit (malá objednávka neuvízne za velkou);
 *  3. problémy: nekrytý řádek má otevřený problém, krytý ho vyřeší;
 *     záporná zásoba dá `zaporny-stav`.
 */
export async function srovnejKryti(tx, karty) {
  const seznam = celaCisla(karty);
  if (!seznam.length) return;
  const stav = await stavKaret(tx, seznam);
  const radky = await tx`
    SELECT r.id, r.order_id, r.sklad_polozka_id, r.mnozstvi, r.stav,
           so.objednavka_at, so.videny_stav, so.shop_id, COALESCE(s.rezim, 'vypnuto') AS rezim,
           o.status, o.order_number, o.payment_method,
           (o.paid_at IS NOT NULL OR o.status = 'Zaplaceno'
            OR (o.payment_method = ${PLATBA_PREVODEM} AND EXISTS (
                  SELECT 1 FROM accounting_invoices i
                   WHERE i.order_id = o.id AND i.type = 'proforma' AND i.status = 'Zaplacena'))) AS zaplaceno
      FROM sklad_rezervace r
      JOIN sklad_objednavky so ON so.order_id = r.order_id
      LEFT JOIN shop_sklad s ON s.shop_id = so.shop_id
      LEFT JOIN shop_orders o ON o.id = r.order_id
     WHERE r.sklad_polozka_id = ANY(${seznam}::int[]) AND r.stav IN ('aktivni','chybi')`;
  const nazvy = new Map((await tx`SELECT id, nazev FROM sklad_polozky WHERE id = ANY(${seznam}::int[])`).map((x) => [x.id, x.nazev]));
  const vOstrem = new Set((await tx`
    SELECT DISTINCT v.sklad_polozka_id FROM sklad_vazby v JOIN shop_sklad s ON s.shop_id = v.shop_id
     WHERE v.sklad_polozka_id = ANY(${seznam}::int[]) AND s.rezim = 'ostry'`).map((x) => x.sklad_polozka_id));

  for (const k of seznam) {
    const s = stav.get(k);
    if (!s) continue;
    const strop = Math.max(0, s.naSklade);
    const rk = radky.filter((r) => r.sklad_polozka_id === k);
    const puvodni = new Map(rk.map((r) => [r.id, r.stav]));
    let aktivni = rk.filter((r) => r.stav === 'aktivni').reduce((x, r) => x + r.mnozstvi, 0);

    const odNejnizsi = rk.filter((r) => r.stav === 'aktivni')
      .sort((a, b) => trida(a) - trida(b) || b.objednavka_at - a.objednavka_at || Number(b.id) - Number(a.id));
    for (const r of odNejnizsi) {
      if (aktivni <= strop) break;
      r.stav = 'chybi';
      aktivni -= r.mnozstvi;
    }

    let volno = strop - aktivni;
    const otevrena = (r) => r.status != null && r.status === r.videny_stav && !UZAVRENE.includes(r.status);
    const cekajici = rk.filter((r) => r.stav === 'chybi' && otevrena(r))
      .sort((a, b) => trida(b) - trida(a) || a.objednavka_at - b.objednavka_at || Number(a.id) - Number(b.id));
    for (const r of cekajici) {
      if (r.mnozstvi <= volno) {
        r.stav = 'aktivni';
        volno -= r.mnozstvi;
      }
    }

    for (const cil of ['aktivni', 'chybi']) {
      const ids = rk.filter((r) => r.stav === cil && puvodni.get(r.id) !== cil).map((r) => r.id);
      if (ids.length) await tx`UPDATE sklad_rezervace SET stav = ${cil}, zmeneno_at = clock_timestamp() WHERE id = ANY(${ids}::bigint[])`;
    }

    const nekryte = rk.filter((r) => r.stav === 'chybi' && otevrena(r));
    const drzitele = rk.filter((r) => r.stav === 'aktivni');
    for (const r of nekryte) {
      const druh = r.zaplaceno ? 'zaplaceno-bez-zbozi' : 'nekryta-rezervace';
      const jini = drzitele.filter((x) => x.order_id !== r.order_id).slice(0, 3).map(cisloObjednavky);
      const proc = jini.length ? `, kusy drží ${jini.join(', ')}` : s.naSklade <= 0 ? ', sklad je prázdný' : '';
      await zapisProblem(tx, {
        druh, predmet: `rez:${r.id}`, shopId: r.shop_id, orderId: r.order_id, kartaId: k,
        text: `Objednávka ${cisloObjednavky(r)}${r.zaplaceno ? ' je zaplacená, ale' : ''} nemá krytou položku ${nazvy.get(k)} (${r.mnozstvi} ks)${proc}`,
        detail: { mnozstvi: r.mnozstvi, naSklade: s.naSklade },
        push: r.rezim === 'ostry',
      });
      await vyresProblemy(tx, { druhy: KRYTI.filter((d) => d !== druh), predmety: [`rez:${r.id}`] });
    }
    const aktualni = nekryte.map((r) => `rez:${r.id}`);
    await tx`
      UPDATE obchod_problemy SET vyresen_at = now(), jak_vyreseno = 'automaticky'
       WHERE vyresen_at IS NULL AND druh = ANY(${KRYTI}::text[]) AND sklad_polozka_id = ${k}
         AND NOT (predmet = ANY(${aktualni}::text[]))`;

    if (s.naSklade < 0) {
      await zapisProblem(tx, {
        druh: 'zaporny-stav', predmet: `karta:${k}`, kartaId: k, push: vOstrem.has(k),
        text: `Skladová karta ${nazvy.get(k)} má záporný stav (${s.naSklade} ks): zkontroluj příjem nebo inventuru`,
        detail: { naSklade: s.naSklade },
      });
    } else {
      await vyresProblemy(tx, { druhy: ['zaporny-stav'], predmety: [`karta:${k}`] });
    }
  }
}

/** Σ aktivních ≤ max(0, na skladě) na každé kartě; jinak výjimka (ROLLBACK). */
export async function overKryti(tx, karty) {
  for (const [id, s] of await stavKaret(tx, karty)) {
    if (s.aktivni > Math.max(0, s.naSklade)) throw new ChybaSkladu('kryti', { karta: id, ...s });
  }
}

// ── Doklady ────────────────────────────────────────────────────

const PREDPONY = { prijem: 'PR', vydej: 'VY', inventura: 'IV', vratka: 'VR', oprava: 'OP' };

async function existujiciDoklad(tx, klic) {
  if (!klic) return null;
  await tx`SELECT pg_advisory_xact_lock(${ZAMEK_DOKLADU}::int, hashtext(${klic}::text))`;
  const [d] = await tx`SELECT id, cislo, druh FROM sklad_doklady WHERE idempotentni_klic = ${klic}`;
  return d ? { ...d, opakovani: true } : null;
}

async function zalozDoklad(tx, druh, { orderId = null, nakupniDokladId = null, fakturaId = null, dodavatel = '', vedlejsiNaklady = 0, poznamka = '', klic = null, uzivatelId = null } = {}) {
  const [d] = await tx`
    INSERT INTO sklad_doklady (cislo, druh, order_id, nakupni_doklad_id, faktura_id, dodavatel, vedlejsi_naklady, poznamka, idempotentni_klic, created_by)
    VALUES (dalsi_interni_cislo(${PREDPONY[druh]}, (now() AT TIME ZONE 'Europe/Prague')::date), ${druh}, ${orderId},
            ${nakupniDokladId}, ${fakturaId}, ${String(dodavatel).slice(0, 200)}, ${vedlejsiNaklady}, ${String(poznamka).slice(0, 2000)}, ${klic}, ${uzivatelId})
    RETURNING id, cislo, druh`;
  return d;
}

const kladneCele = (v, max = MAX_KUSU) => Number.isInteger(v) && v > 0 && v <= max;

// ── Výdej (Odesláno) ───────────────────────────────────────────

/**
 * „Odesláno – vydat ze skladu“: vydá hned otevřené (aktivní i nekryté)
 * řádky objednávky. Stav objednávky se nemění; pozdější Vyřízena už nic
 * nevydá, protože drženo = potřeba.
 */
export async function vydejObjednavky(tx, orderId, { uzivatelId = null } = {}) {
  await zamkniObjednavku(tx, orderId);
  const [so] = await tx`SELECT order_id FROM sklad_objednavky WHERE order_id = ${orderId}`;
  if (!so) throw new ChybaSkladu('nesledovana', { orderId });
  const kandidati = await tx`SELECT DISTINCT sklad_polozka_id FROM sklad_rezervace WHERE order_id = ${orderId} AND stav IN ('aktivni','chybi')`;
  const karty = await zamkniKarty(tx, kandidati.map((r) => r.sklad_polozka_id));
  const radky = await tx`
    SELECT id, order_id, sklad_polozka_id, mnozstvi, stav FROM sklad_rezervace
     WHERE order_id = ${orderId} AND stav IN ('aktivni','chybi') ORDER BY sklad_polozka_id`;
  for (const r of radky) await vydejRadku(tx, r, r.mnozstvi, { uzivatelId, poznamka: 'Odesláno' });
  await srovnejKryti(tx, karty);
  await overKryti(tx, karty);
  return { vydano: radky.reduce((s, r) => s + r.mnozstvi, 0), nekrytych: radky.filter((r) => r.stav === 'chybi').length };
}

// ── Výdejka podle vystavené faktury ────────────────────────────

/**
 * Výdejka VY k vystavené faktuře objednávky e-shopu se skladem (rozhodnutí
 * majitele 10. 12. 2026: výdej všude podle faktury). Jedna na objednávku,
 * proto opravná faktura nic nevydá podruhé. Bere jen fakturu vystavenou
 * od `faktury_od` e-shopu.
 *  - Sledovaná objednávka (Souběh, Ostrý): vydají se její otevřené řádky
 *    rezervací a chybějící kusy do potřeby novým kolem, jako u Vyřízena.
 *    Pozdější Vyřízena už nic nevydá (drženo = potřeba).
 *  - Jinak (Evidence): pohyby `vydej` podle položek objednávky × vazeb,
 *    bez rezervací, minus kusy, které objednávce vydala nebo teprve vydá
 *    dodávka z vydané objednávky zboží (krytoNakupem, rozpad z migrace 093):
 *    ty jdou ze skladu při kontrole dodávky, ne podruhé výdejkou. Záporný
 *    stav hlásí srovnejKryti jako problém.
 * SKU bez vazby dá problém `neznamy-sku`. Výdejka vznikne i prázdná, ať se
 * faktura nezpracovává znovu. Vrací null, když faktura výdej nespouští.
 */
export async function vydejka(tx, fakturaId, { uzivatelId = null } = {}) {
  const [f] = await tx`
    SELECT i.id, i.number, i.order_id, o.shop_id, s.rezim
      FROM accounting_invoices i
      JOIN shop_orders o ON o.id = i.order_id
      JOIN shop_sklad s ON s.shop_id = o.shop_id
     WHERE i.id = ${fakturaId} AND i.type = 'issued' AND NOT i.doklad_k_platbe
       AND s.rezim <> 'vypnuto' AND s.faktury_od IS NOT NULL AND i.issue_date >= s.faktury_od`;
  if (!f) return null;
  await zamkniObjednavku(tx, f.order_id);
  const [hotova] = await tx`SELECT id, cislo, druh FROM sklad_doklady WHERE druh = 'vydej' AND order_id = ${f.order_id}`;
  if (hotova) return { ...hotova, opakovani: true };

  const [so] = await tx`SELECT order_id FROM sklad_objednavky WHERE order_id = ${f.order_id}`;
  let potreby;
  let nezname = [];
  if (so) {
    potreby = new Map((await tx`SELECT sklad_polozka_id, pocet FROM sklad_potreby WHERE order_id = ${f.order_id}`)
      .map((r) => [r.sklad_polozka_id, r.pocet]));
  } else {
    ({ potreby, nezname } = await potrebyZPolozek(tx, f.shop_id, f.order_id));
  }
  const kartyRez = so
    ? (await tx`SELECT DISTINCT sklad_polozka_id FROM sklad_rezervace WHERE order_id = ${f.order_id}`).map((r) => r.sklad_polozka_id)
    : [];
  const karty = await zamkniKarty(tx, [...potreby.keys(), ...kartyRez]);
  const poznamka = `Faktura ${f.number}`.slice(0, 500);
  const doklad = await zalozDoklad(tx, 'vydej', { orderId: f.order_id, fakturaId: f.id, poznamka, uzivatelId });

  let vydano = 0;
  if (so) {
    const rezervace = await tx`
      SELECT id, order_id, sklad_polozka_id, kolo, mnozstvi, vraceno, stav FROM sklad_rezervace
       WHERE order_id = ${f.order_id} ORDER BY sklad_polozka_id, kolo`;
    for (const k of karty) {
      const radky = rezervace.filter((r) => r.sklad_polozka_id === k);
      const otevreny = radky.find((r) => r.stav !== 'vydana') ?? null;
      const vydanoCiste = radky.filter((r) => r.stav === 'vydana').reduce((s, r) => s + r.mnozstvi - r.vraceno, 0);
      const maxKolo = radky.reduce((m, r) => Math.max(m, r.kolo), 0);
      let zbyva = (potreby.get(k) ?? 0) - vydanoCiste;
      if (otevreny) {
        if (zbyva > 0) {
          await vydejRadku(tx, otevreny, zbyva, { uzivatelId, dokladId: doklad.id, poznamka });
          vydano += zbyva;
          zbyva = 0;
        } else if (otevreny.stav !== 'uvolnena') {
          await uvolni(tx, otevreny, 'storno');
        }
      }
      if (zbyva > 0) {
        const r = await noveKolo(tx, f.order_id, k, maxKolo + 1, zbyva);
        await vydejRadku(tx, r, zbyva, { uzivatelId, dokladId: doklad.id, poznamka });
        vydano += zbyva;
      }
    }
  } else {
    const kryto = await krytoNakupem(tx, f.order_id);
    for (const [k, potreba] of potreby) {
      const pocet = potreba - Math.min(potreba, kryto.get(k) ?? 0);
      if (pocet <= 0) continue;
      await tx`
        INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id, idempotentni_klic, poznamka, created_by)
        VALUES (${k}, 'vydej', ${-pocet}, ${doklad.id}, ${f.order_id}, ${`vydej:vy:${doklad.id}:${k}`}, ${poznamka}, ${uzivatelId})`;
      vydano += pocet;
    }
  }
  await problemyNeznamychSku(tx, f.shop_id, f.order_id, nezname, { doklad: doklad.cislo });
  await srovnejKryti(tx, karty);
  if (so) await overObjednavku(tx, f.order_id);
  await overKryti(tx, karty);
  return { ...doklad, opakovani: false, vydano, nezname };
}

// ── Vratka ─────────────────────────────────────────────────────

/**
 * Vratka po kartách (i částečná, i u vyřízené objednávky): doklad VR,
 * pohyby `vratka` po vydaných řádcích od nejnovějšího kola a `vraceno` +.
 * Pak srovnání objednávky: otevřená dostane nové kolo, vyřízená ne.
 * `storno-po-vydeji` se vyřeší, až je vráceno všechno.
 * `polozky`: [{ kartaId, pocet }].
 */
export async function vratka(tx, { orderId, polozky, uzivatelId = null, klic = null, poznamka = '' }) {
  const pozadavek = new Map();
  for (const p of polozky ?? []) {
    if (!Number.isInteger(p.kartaId) || !Number.isInteger(p.pocet) || p.pocet < 0 || p.pocet > MAX_KUSU) throw new ChybaSkladu('pocet');
    if (p.pocet) pozadavek.set(p.kartaId, (pozadavek.get(p.kartaId) ?? 0) + p.pocet);
  }
  if (!pozadavek.size) throw new ChybaSkladu('prazdna');
  const drive = await existujiciDoklad(tx, klic);
  if (drive) return drive;

  await zamkniObjednavku(tx, orderId);
  const [so] = await tx`SELECT order_id FROM sklad_objednavky WHERE order_id = ${orderId}`;
  if (!so) return vratkaBezRezervaci(tx, { orderId, pozadavek, uzivatelId, klic, poznamka });
  await zamkniKarty(tx, [...pozadavek.keys()]);
  const vydane = await tx`
    SELECT id, sklad_polozka_id, kolo, mnozstvi, vraceno FROM sklad_rezervace
     WHERE order_id = ${orderId} AND stav = 'vydana' AND vraceno < mnozstvi
     ORDER BY kolo DESC, id DESC`;
  for (const [k, pocet] of pozadavek) {
    const lze = vydane.filter((r) => r.sklad_polozka_id === k).reduce((s, r) => s + r.mnozstvi - r.vraceno, 0);
    if (pocet > lze) throw new ChybaSkladu('vratka-vic', { karta: k, lze });
  }

  const doklad = await zalozDoklad(tx, 'vratka', { orderId, poznamka, klic, uzivatelId });
  for (const [k, pocet] of pozadavek) {
    let zbyva = pocet;
    for (const r of vydane.filter((x) => x.sklad_polozka_id === k)) {
      if (!zbyva) break;
      const kolik = Math.min(zbyva, r.mnozstvi - r.vraceno);
      await tx`
        INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id, rezervace_id, idempotentni_klic, created_by)
        VALUES (${k}, 'vratka', ${kolik}, ${doklad.id}, ${orderId}, ${r.id}, ${`vratka:${doklad.id}:rez:${r.id}`}, ${uzivatelId})`;
      await tx`UPDATE sklad_rezervace SET vraceno = vraceno + ${kolik}, zmeneno_at = clock_timestamp() WHERE id = ${r.id}`;
      zbyva -= kolik;
    }
  }

  // Srovnání přidělí vrácené kusy (srovnejKryti) a ověří krytí karet objednávky.
  await srovnejObjednavku(tx, orderId);
  const [{ zbyva }] = await tx`
    SELECT COALESCE(SUM(mnozstvi - vraceno), 0)::int AS zbyva FROM sklad_rezervace WHERE order_id = ${orderId} AND stav = 'vydana'`;
  if (zbyva === 0) {
    await vyresProblemy(tx, { druhy: ['storno-po-vydeji'], predmety: [`obj:${orderId}`], jak: 'vratka', uzivatelId });
  }
  return { ...doklad, opakovani: false };
}

/**
 * Vratka nesledované objednávky (Evidence): vrátit jde nejvýš to, co
 * výdejky objednávky odepsaly, po odečtení dřívějších vratek.
 */
async function vratkaBezRezervaci(tx, { orderId, pozadavek, uzivatelId, klic, poznamka }) {
  const karty = await zamkniKarty(tx, [...pozadavek.keys()]);
  const bilance = new Map((await tx`
    SELECT sklad_polozka_id,
           (-COALESCE(SUM(mnozstvi) FILTER (WHERE druh = 'vydej'), 0)
            - COALESCE(SUM(mnozstvi) FILTER (WHERE druh = 'vratka'), 0))::int AS lze
      FROM sklad_pohyby WHERE order_id = ${orderId} AND druh IN ('vydej','vratka')
     GROUP BY sklad_polozka_id`).map((r) => [r.sklad_polozka_id, r.lze]));
  if (!bilance.size) throw new ChybaSkladu('nesledovana', { orderId });
  for (const [k, pocet] of pozadavek) {
    const lze = bilance.get(k) ?? 0;
    if (pocet > lze) throw new ChybaSkladu('vratka-vic', { karta: k, lze });
  }
  const doklad = await zalozDoklad(tx, 'vratka', { orderId, poznamka, klic, uzivatelId });
  for (const [k, pocet] of pozadavek) {
    await tx`
      INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id, idempotentni_klic, created_by)
      VALUES (${k}, 'vratka', ${pocet}, ${doklad.id}, ${orderId}, ${`vratka:${doklad.id}:karta:${k}`}, ${uzivatelId})`;
  }
  await srovnejKryti(tx, karty);
  await overKryti(tx, karty);
  return { ...doklad, opakovani: false };
}

// ── Příjem ─────────────────────────────────────────────────────

/**
 * Rozpočítá částku (Kč) na řádky podle základů tak, aby součet v haléřích
 * přesně seděl (největší zbytek). Vrací haléře po řádcích.
 */
export function rozpocitejNaklady(castkaKc, zaklady) {
  const haleru = Math.round(Number(castkaKc) * 100);
  const suma = zaklady.reduce((a, b) => a + b, 0);
  if (!haleru || !(suma > 0)) return zaklady.map(() => 0);
  const presne = zaklady.map((z) => (haleru * z) / suma);
  const podily = presne.map(Math.floor);
  const zbytek = haleru - podily.reduce((a, b) => a + b, 0);
  const poradi = presne.map((p, i) => [p - podily[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let j = 0; j < zbytek; j++) podily[poradi[j][1]] += 1;
  return podily;
}

const ctyriMista = (x) => Math.round(x * 10_000) / 10_000;

/**
 * Příjemka PR: pohyby + po řádcích, cena za kus bez DPH se 4 místy včetně
 * podílu vedlejších nákladů (rozpočet podle hodnoty řádků s cenou; řádek
 * bez ceny podíl nedostane). Pak přidělení `chybi` podle priority.
 * `radky`: [{ kartaId, pocet, cena (Kč bez DPH za kus, nebo null) }].
 */
export async function prijem(tx, { radky, vedlejsiNaklady = 0, dodavatel = '', nakupniDokladId = null, fakturaId = null, poznamka = '', klic = null, uzivatelId = null }) {
  if (!Array.isArray(radky) || !radky.length || radky.length > 200) throw new ChybaSkladu('prazdny');
  for (const r of radky) {
    if (!Number.isInteger(r.kartaId) || !kladneCele(r.pocet)) throw new ChybaSkladu('pocet');
    if (r.cena != null && !(Number.isFinite(r.cena) && r.cena >= 0 && r.cena < 1_000_000)) throw new ChybaSkladu('cena');
  }
  const vedlejsi = Number(vedlejsiNaklady) || 0;
  if (!(vedlejsi >= 0 && vedlejsi < 10_000_000)) throw new ChybaSkladu('vedlejsi');
  const sCenou = radky.map((r) => r.cena != null);
  if (vedlejsi > 0 && !sCenou.some(Boolean)) throw new ChybaSkladu('vedlejsi-bez-cen');
  const drive = await existujiciDoklad(tx, klic);
  if (drive) return drive;

  const karty = await zamkniKarty(tx, radky.map((r) => r.kartaId));
  if (karty.length !== celaCisla(radky.map((r) => r.kartaId)).length) throw new ChybaSkladu('karta');

  const hodnoty = radky.map((r, i) => (sCenou[i] ? r.pocet * r.cena : 0));
  const zaklady = hodnoty.some((h) => h > 0) ? hodnoty : radky.map((r, i) => (sCenou[i] ? r.pocet : 0));
  const podily = rozpocitejNaklady(vedlejsi, zaklady);

  if (fakturaId) {
    const [f] = await tx`SELECT 1 FROM accounting_invoices WHERE id = ${fakturaId} AND type = 'received'`;
    if (!f) throw new ChybaSkladu('faktura');
  }
  const doklad = await zalozDoklad(tx, 'prijem', { nakupniDokladId, fakturaId, dodavatel, vedlejsiNaklady: vedlejsi, poznamka, klic, uzivatelId });
  const ceny = [];
  for (const [i, r] of radky.entries()) {
    const cena = sCenou[i] ? ctyriMista(r.cena + podily[i] / 100 / r.pocet) : null;
    ceny.push(cena);
    await tx`
      INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, nakupni_cena, doklad_id, created_by)
      VALUES (${r.kartaId}, 'prijem', ${r.pocet}, ${cena}, ${doklad.id}, ${uzivatelId})`;
  }
  await srovnejKryti(tx, karty);
  await overKryti(tx, karty);
  return { ...doklad, opakovani: false, podilyKc: podily.map((h) => h / 100), ceny };
}

// ── Inventura ──────────────────────────────────────────────────

/**
 * Inventura IV: formulář nese pro každou kartu značku (znackyKaret) z
 * náhledu; když se pod zámkem karet liší, zaúčtování se odmítne
 * (`inventura-zmena`). Zaškrtnuté řádky, které jsou pořád otevřené, se
 * vydají (balík odešel). Rozdíl = napočítáno − na skladě po těchto
 * výdejích, takže dvojí odečet nevznikne.
 * `radky`: [{ kartaId, napocitano, znacka, odeslane: [id rezervace] }].
 */
export async function inventura(tx, { radky, uzivatelId = null, poznamka = '', klic = null }) {
  if (!Array.isArray(radky) || !radky.length || radky.length > MAX_KARET_INVENTURY) throw new ChybaSkladu('prazdna');
  for (const r of radky) {
    if (!Number.isInteger(r.kartaId) || !Number.isInteger(r.napocitano) || r.napocitano < 0 || r.napocitano > MAX_KUSU) throw new ChybaSkladu('pocet');
    if (typeof r.znacka !== 'string') throw new ChybaSkladu('znacka');
  }
  if (celaCisla(radky.map((r) => r.kartaId)).length !== radky.length) throw new ChybaSkladu('duplicita');
  const drive = await existujiciDoklad(tx, klic);
  if (drive) return drive;

  const karty = await zamkniKarty(tx, radky.map((r) => r.kartaId));
  if (karty.length !== radky.length) throw new ChybaSkladu('karta');
  const znacky = await znackyKaret(tx, karty);
  const zmenene = radky.filter((r) => znacky.get(r.kartaId) !== r.znacka).map((r) => r.kartaId);
  if (zmenene.length) throw new ChybaSkladu('inventura-zmena', { karty: zmenene });

  const doklad = await zalozDoklad(tx, 'inventura', { poznamka, klic, uzivatelId });
  const pred = await stavKaret(tx, karty);
  const vydano = new Map();
  for (const r of radky) {
    const ids = (r.odeslane ?? []).map(String).filter((x) => /^[0-9]{1,18}$/.test(x));
    if (!ids.length) continue;
    const otevrene = await tx`
      SELECT id, order_id, sklad_polozka_id, mnozstvi FROM sklad_rezervace
       WHERE id = ANY(${ids}::bigint[]) AND sklad_polozka_id = ${r.kartaId} AND stav IN ('aktivni','chybi')
       ORDER BY id`;
    for (const x of otevrene) await vydejRadku(tx, x, x.mnozstvi, { uzivatelId, dokladId: doklad.id, poznamka: `Inventura ${doklad.cislo}` });
    vydano.set(r.kartaId, otevrene.reduce((s, x) => s + x.mnozstvi, 0));
  }
  const po = await stavKaret(tx, karty);
  const rozdily = [];
  for (const r of radky) {
    const rozdil = r.napocitano - po.get(r.kartaId).naSklade;
    if (rozdil) {
      await tx`
        INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, created_by)
        VALUES (${r.kartaId}, 'inventura', ${rozdil}, ${doklad.id}, ${uzivatelId})`;
    }
    await tx`
      INSERT INTO sklad_inventury_radky (doklad_id, sklad_polozka_id, na_sklade_pred, vydano_odeslane, napocitano)
      VALUES (${doklad.id}, ${r.kartaId}, ${pred.get(r.kartaId).naSklade}, ${vydano.get(r.kartaId) ?? 0}, ${r.napocitano})`;
    rozdily.push({ kartaId: r.kartaId, rozdil, vydano: vydano.get(r.kartaId) ?? 0 });
  }
  await srovnejKryti(tx, karty);
  await overKryti(tx, karty);
  return { ...doklad, opakovani: false, rozdily };
}

// ── Oprava ─────────────────────────────────────────────────────

/** Oprava OP: ruční pohyb ± s povinným důvodem (rozbitý kus, překlep v příjmu). */
export async function oprava(tx, { kartaId, mnozstvi, poznamka, uzivatelId = null, klic = null }) {
  if (!Number.isInteger(kartaId) || !Number.isInteger(mnozstvi) || !mnozstvi || Math.abs(mnozstvi) > MAX_KUSU) throw new ChybaSkladu('pocet');
  const duvod = String(poznamka ?? '').trim();
  if (!duvod) throw new ChybaSkladu('duvod');
  const drive = await existujiciDoklad(tx, klic);
  if (drive) return drive;
  const karty = await zamkniKarty(tx, [kartaId]);
  if (!karty.length) throw new ChybaSkladu('karta');
  const doklad = await zalozDoklad(tx, 'oprava', { poznamka: duvod, klic, uzivatelId });
  await tx`
    INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, poznamka, created_by)
    VALUES (${kartaId}, 'oprava', ${mnozstvi}, ${doklad.id}, ${duvod.slice(0, 500)}, ${uzivatelId})`;
  await srovnejKryti(tx, karty);
  await overKryti(tx, karty);
  return { ...doklad, opakovani: false };
}

// ── Karty a vazby bez katalogu (Evidence: Toneráček, Dílna) ────

/**
 * Kód karty z textu (SKU e-shopu, kód dodavatele): bez diakritiky, velká
 * písmena, jiné znaky než A–Z, 0–9, tečka, podtržítko a pomlčka → pomlčka,
 * nejvýš 40 znaků (CHECK sklad_polozky_kod_check). Prázdný výsledek = ''.
 */
export function kodKarty(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().trim()
    .replace(/[^A-Z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/** SKU vazby: jako v objednávkách (upper + trim), bez pomocných řádků. */
export function skuVazby(text) {
  const sku = String(text ?? '').trim().toUpperCase();
  return sku && sku.length <= 100 && !POMOCNE_SKU.includes(sku) ? sku : '';
}

/**
 * Nová skladová karta. Kód je unikátní; obsazený dá `kod-obsazeny`.
 * Vrací { id, kod }.
 */
export async function zalozKartu(tx, { kod, nazev, kodDodavatele = '', poznamka = '', uzivatelId = null }) {
  const k = kodKarty(kod);
  if (!/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(k)) throw new ChybaSkladu('kod');
  const n = String(nazev ?? '').trim();
  if (!n || n.length > 200) throw new ChybaSkladu('nazev');
  const kd = String(kodDodavatele ?? '').trim();
  if (kd.length > 60) throw new ChybaSkladu('kod-dodavatele');
  const [r] = await tx`
    INSERT INTO sklad_polozky (kod, nazev, kod_dodavatele, poznamka, created_by)
    VALUES (${k}, ${n}, ${kd}, ${String(poznamka ?? '').slice(0, 2000)}, ${uzivatelId})
    ON CONFLICT (kod) DO NOTHING RETURNING id, kod`;
  if (!r) throw new ChybaSkladu('kod-obsazeny', { kod: k });
  return r;
}

/**
 * Vazba SKU e-shopu na kartu (× počet kusů karty v jednom kusu SKU).
 * Založí e-shopu řádek shop_sklad (Vypnuto), pokud ještě nemá: vazba
 * sama nic nesleduje, dokud se sklad e-shopu nezapne.
 */
export async function pridejVazbu(tx, { shopId, sku, kartaId, pocet = 1, uzivatelId = null }) {
  const s = skuVazby(sku);
  if (!s) throw new ChybaSkladu('sku');
  if (!Number.isInteger(pocet) || pocet < 1 || pocet > 1000) throw new ChybaSkladu('pocet');
  const [shop] = await tx`SELECT id FROM shops WHERE id = ${shopId}`;
  if (!shop) throw new ChybaSkladu('eshop');
  const [k] = await tx`SELECT id FROM sklad_polozky WHERE id = ${kartaId}`;
  if (!k) throw new ChybaSkladu('karta');
  await tx`INSERT INTO shop_sklad (shop_id, modified_by) VALUES (${shopId}, ${uzivatelId}) ON CONFLICT (shop_id) DO NOTHING`;
  await tx`
    INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id, pocet) VALUES (${shopId}, ${s}, ${kartaId}, ${pocet})
    ON CONFLICT (shop_id, sku, sklad_polozka_id) DO UPDATE SET pocet = EXCLUDED.pocet`;
  await vyresProblemy(tx, { druhy: ['neznamy-sku'], predmety: [`sku:${shopId}:${s}`], jak: 'rucne', uzivatelId });
  return { sku: s };
}

/** Zruší vazbu SKU na kartu. Pohyby ani rezervace se nemění. */
export async function odeberVazbu(tx, { shopId, sku, kartaId }) {
  const r = await tx`
    DELETE FROM sklad_vazby WHERE shop_id = ${shopId} AND sku = ${skuVazby(sku)} AND sklad_polozka_id = ${kartaId}
    RETURNING sku`;
  return r.length > 0;
}

// ── Hledání karet (tisíce karet: formuláře, přehled, inventura) ──

/** Velká písmena s diakritikou → bez ní (translate v SQL; stejné délky). */
const DIAKRITIKA_Z = 'İÁÄČĎÉĚËÍĹĽŇÓÔÖŔŘŠŤÚŮÜÝŽ';
const DIAKRITIKA_NA = 'IAACDEEEILLNOOORRSTUUUYZ';
const bezDiakritiky = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

/** Text pro ILIKE: % a _ doslova. */
const proLike = (s) => `%${s.replace(/[\\%_]/g, (z) => `\\${z}`)}%`;

/** Slova hledání (nejvýš 5, každé 1–60 znaků). */
export function slovaHledani(q) {
  return String(q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5).map((w) => w.slice(0, 60));
}

/**
 * Podmínka WHERE nad `sklad_polozky p`: každé slovo musí být v kódu,
 * názvu, kódu dodavatele nebo v SKU některé vazby. Bez slov = true.
 */
export function podminkaHledani(db, q) {
  return slovaHledani(q).reduce((acc, w) => {
    const l = proLike(w);
    return db`${acc} AND (p.kod ILIKE ${l} OR p.nazev ILIKE ${l} OR p.kod_dodavatele ILIKE ${l}
      OR EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.sklad_polozka_id = p.id AND v.sku ILIKE ${l}))`;
  }, db`TRUE`);
}

/**
 * Návrhy karet k psaní do pole (nejvýš `limit`): přesný kód nebo kód
 * dodavatele první, pak začátek kódu, pak podle názvu. Jen aktivní karty.
 */
export async function hledejKarty(db, q, { limit = 20 } = {}) {
  const slova = slovaHledani(q);
  if (!slova.length) return [];
  const cely = slova.join(' ').toUpperCase();
  return db`
    SELECT p.id, p.kod, p.nazev, p.kod_dodavatele
      FROM sklad_polozky p
     WHERE p.aktivni AND ${podminkaHledani(db, q)}
     ORDER BY (p.kod = ${cely} OR upper(p.kod_dodavatele) = ${cely}) DESC,
              (p.kod LIKE ${`${cely.replace(/[\\%_]/g, (z) => `\\${z}`)}%`}) DESC,
              p.nazev, p.id
     LIMIT ${Math.min(Math.max(1, limit), 50)}`;
}

/**
 * Karta z textu formuláře: přesný kód karty, jinak kód dodavatele (jen
 * když ho má jediná karta). Text za „ · “ se ignoruje (popisek návrhu).
 * Prázdné = null. Nenalezená `karta`, víc karet s kódem dodavatele
 * `karta-vice` (detail.text).
 */
export async function najdiKartu(db, text) {
  const t = String(text ?? '').split(' · ')[0].trim();
  if (!t) return null;
  if (t.length > 100) throw new ChybaSkladu('karta', { text: t.slice(0, 100) });
  const kod = t.toUpperCase();
  const [k] = await db`SELECT id, kod, nazev FROM sklad_polozky WHERE kod = ${kod} OR kod = ${kodKarty(t)}
                        ORDER BY (kod = ${kod}) DESC LIMIT 1`;
  if (k) return k;
  // Kód dodavatele bez ohledu na velikost písmen a diakritiku: feed Vlna-Hep
  // píše DİVA376 s tureckým İ, faktura a člověk napíšou DIVA376.
  const podleDodavatele = await db`
    SELECT id, kod, nazev FROM sklad_polozky
     WHERE kod_dodavatele <> ''
       AND translate(upper(kod_dodavatele), ${DIAKRITIKA_Z}, ${DIAKRITIKA_NA}) = ${bezDiakritiky(t)}
     ORDER BY aktivni DESC, id LIMIT 3`;
  if (podleDodavatele.length === 1) return podleDodavatele[0];
  if (podleDodavatele.length > 1) throw new ChybaSkladu('karta-vice', { text: t });
  throw new ChybaSkladu('karta', { text: t });
}

/**
 * Karta řádku vydané objednávky (src/rozpad-nakupu.js): nejdřív mezi kartami
 * s vazbou na e-shop (kód karty, nebo kód dodavatele bez ohledu na
 * diakritiku), aby se číselné kódy různých dodavatelů nepletly a kód TOP
 * sdílený víc kartami Toneráčku dal kartu jen tehdy, když ji má e-shop
 * jedinou. Pak jako najdiKartu. Nevyhazuje: nenalezená nebo nejednoznačná
 * karta je null.
 */
export async function kartaKoduVEshopu(db, text, shopId = null) {
  const t = String(text ?? '').split(' · ')[0].trim();
  if (!t || t.length > 100) return null;
  const kody = [t.toUpperCase(), kodKarty(t)];
  if (shopId) {
    const r = await db`
      SELECT p.id, p.kod, p.nazev FROM sklad_polozky p
       WHERE (p.kod = ANY(${kody}::text[])
              OR (p.kod_dodavatele <> '' AND translate(upper(p.kod_dodavatele), ${DIAKRITIKA_Z}, ${DIAKRITIKA_NA}) = ${bezDiakritiky(t)}))
         AND EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.sklad_polozka_id = p.id AND v.shop_id = ${shopId})
       ORDER BY (p.kod = ${kody[0]}) DESC, (p.kod = ${kody[1]}) DESC, p.aktivni DESC, p.id
       LIMIT 2`;
    if (r.length === 1 || (r.length > 1 && kody.includes(r[0].kod))) return r[0];
    if (r.length > 1) return null;
  }
  try {
    return await najdiKartu(db, t);
  } catch (err) {
    if (err instanceof ChybaSkladu) return null;
    throw err;
  }
}
