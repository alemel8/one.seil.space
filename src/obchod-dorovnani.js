// Tik dorovnání obchodu (katalog a sklad e-shopů, migrace 070 a 071).
//
// Každou minutu srovná sklad s objednávkami, které se změnily jinudy než
// přes pokladnu (stav v administraci, automatické vyřízení, Stripe, smazání),
// začne sledovat objednávky, které vznikly mimo pokladnu, a hlídá katalog
// (objednávka mimo pokladnu, nesouhlasící součet). Ve 3:30 pražského času
// projde všechno znovu a zkontroluje invarianty skladu, v 9:00 pošle souhrn
// nezaplacených a neodeslaných objednávek. Na konci tiku pošle upozornění
// z outboxu (src/obchod-upozorneni.js).
//
// Bez e-shopu s aktivním katalogem nebo se skladem v jiném režimu než
// Vypnuto je tik dva dotazy za minutu: rozpad nových vydaných objednávek
// zboží (src/rozpad-nakupu.js, migrace 093) a počet e-shopů. Objednávky
// Toneráčku a Dílny se nemění. OBCHOD_DOROVNANI=0 ho vypne úplně
// (testovací server).
//
// Každá objednávka jde ve vlastní transakci přes transakceSkladu (limity,
// uváznutí až třikrát znovu, zámek objednávky 52006). Chyba jedné objednávky
// tik nezastaví; po třetím neúspěchu za sebou vznikne problém
// `dorovnani-selhalo`. Dva kontejnery při nasazení jsou bezpečné: srovnání
// je pod zámkem objednávky idempotentní, denní kontrolu a souhrn si
// přivlastní jeden (řádek obchod_dorovnani_beh) a outbox bere SKIP LOCKED.

import { getDb } from './db.js';
import * as S from './sklad.js';
import { limityTransakce } from './katalog.js';
import { prazskyCas } from './prazsky-cas.js';
import { odesliUpozorneni, prijemciUpozorneni, sLimitem } from './obchod-upozorneni.js';
import { sendPushToUser as pushUzivateli } from './push.js';
import { uklidSirotku } from './katalog-fotky.js';
import { dokonciNedokoncene } from './obchod-objednavka.js';
import { doplnRozpady } from './rozpad-nakupu.js';

export const KANDIDATU_NA_TIK = 200;
export const NESLEDOVANYCH_NA_TIK = 100;
export const KONTROL_KATALOGU_NA_TIK = 100;
/** Kolik objednávek nejvýš projde denní kontrola (Osami jich má desítky). */
export const DENNE_NEJVYS = 5000;
const SELHANI_DO_PROBLEMU = 3;
const DENNI_KONTROLA_MIN = 3 * 60 + 30;
const SOUHRN_MIN = 9 * 60;
const LIMIT_PUSHE_MS = 10_000;

const UZAVRENE = [S.STAV_VYRIZENA, S.STAV_STORNOVANA, S.STAV_SMAZANA];

/** Po sobě jdoucí neúspěchy srovnání podle objednávky (v paměti procesu). */
const selhani = new Map();
let bezi = false;

export function startObchodDorovnani(log) {
  if (process.env.OBCHOD_DOROVNANI === '0') {
    log?.info?.('obchod: dorovnání vypnuté (OBCHOD_DOROVNANI=0)');
    return;
  }
  const sql = getDb();
  const tik = () => tikObchodu(sql, log).catch((err) => log?.error?.({ err }, 'obchod: tik selhal'));
  setTimeout(tik, 30_000).unref?.();
  setInterval(tik, 60_000).unref?.();
}

/**
 * Jeden tik. `jenEshopy` omezí všechno na dané e-shopy a `odeslat: false`
 * vynechá odeslání outboxu (testy běží souběžně s jinými, outbox je
 * společný); `ted` posune pražský čas pro denní kontrolu a souhrn;
 * `sendPushToUser` a `uklid` jdou předat (test).
 */
export async function tikObchodu(sql, log, volby = {}) {
  if (bezi) return { preskoceno: true };
  bezi = true;
  try {
    return await tik(sql, log, volby);
  } finally {
    bezi = false;
  }
}

/** Fragment `AND <sloupec> = ANY(…)` pro omezení na e-shopy, jinak prázdný. */
const omez = (sql, sloupec, jenEshopy) => (jenEshopy ? sql`AND ${sql(sloupec)} = ANY(${jenEshopy}::int[])` : sql``);

async function tik(sql, log, volby) {
  const { jenEshopy = null, sendPushToUser, odeslat = true } = volby;
  // Rozpad VO do objednávek a skladu (i Toneráček a Dílna se skladem Vypnuto).
  // Nevyhazuje; zapisuje jen nakupni_doklady_rozpad a rozpad_at.
  const rozpadu = await doplnRozpady(sql, log, { jenEshopy });
  const [{ n }] = await sql`
    SELECT count(*)::int AS n FROM (
      SELECT shop_id FROM shop_katalog WHERE aktivni ${omez(sql, 'shop_id', jenEshopy)}
      UNION SELECT shop_id FROM shop_sklad WHERE rezim <> 'vypnuto' ${omez(sql, 'shop_id', jenEshopy)}) x`;
  if (!n) return { eshopu: 0, rozpadu };

  const v = { eshopu: n, rozpadu, srovnano: 0, sledovano: 0, vydejek: 0, smazanychFaktur: 0, selhalo: [], katalog: 0, dokonceno: 0, denni: null, souhrn: null, upozorneni: null };
  let chyba = '';
  try {
    // Výdejky před srovnáním: faktura vystavená s Vyřízena vydá s dokladem.
    await vydejkyPodleFaktur(sql, log, v, volby);
    await dorovnejSklad(sql, log, v, volby);
    await kontrolaSmazanychFaktur(sql, log, v, volby);
    await kontrolaKatalogu(sql, log, v, volby);
    v.dokonceno = await dokonciNedokoncene(sql, log, { jenEshopy: volby.jenEshopy ?? null });
    v.denni = await denniKontrola(sql, log, volby);
    v.souhrn = await souhrnNezaplacenych(sql, log, volby);
  } catch (err) {
    chyba = textChyby(err);
    log?.error?.({ err }, 'obchod: tik dorovnání skončil chybou');
  }
  if (!chyba && v.selhalo.length) chyba = `Objednávky, které se nepodařilo srovnat se skladem: ${v.selhalo.length}`;
  try {
    await sql`
      UPDATE obchod_dorovnani_beh
         SET posledni_at = now(),
             posledni_ok_at = CASE WHEN ${chyba} = '' THEN now() ELSE posledni_ok_at END,
             posledni_chyba = ${chyba}
       WHERE id = 1`;
  } catch (err) {
    log?.warn?.({ err }, 'obchod: puls dorovnání se nezapsal');
  }
  if (odeslat) {
    v.upozorneni = await odesliUpozorneni(sql, log, sendPushToUser ? { sendPushToUser } : {})
      .catch((err) => { log?.warn?.({ err }, 'obchod: upozornění z tiku neodešla'); return null; });
  }
  return v;
}

/** Krátký popis chyby pro patičku: bez dat zákazníků, jen kód a zpráva. */
function textChyby(err) {
  return [err?.code, err?.message].filter(Boolean).join(': ').slice(0, 300) || 'neznámá chyba';
}

const cislo = (r) => (r?.order_number ? `#${r.order_number}` : `(${r?.order_id ?? r?.id ?? 'smazaná'})`);

/**
 * Jedna objednávka ve vlastní transakci. Neúspěch se počítá; po třetím
 * za sebou vznikne problém (v ostrém režimu s pushem) a objednávka se
 * zkouší dál, dokud se nesrovná.
 */
async function poObjednavce(sql, log, v, r, fn) {
  try {
    const vysledek = await S.transakceSkladu(sql, fn);
    if (selhani.delete(r.order_id)) {
      await S.transakceSkladu(sql, (tx) => S.vyresProblemy(tx, { druhy: ['dorovnani-selhalo'], predmety: [`obj:${r.order_id}`] }))
        .catch((err) => log?.warn?.({ err, objednavka: r.order_id }, 'obchod: problém dorovnání se nevyřešil'));
    }
    return vysledek;
  } catch (err) {
    const pokusu = (selhani.get(r.order_id) ?? 0) + 1;
    if (selhani.size > 1000) selhani.clear();
    selhani.set(r.order_id, pokusu);
    v.selhalo.push(r.order_id);
    log?.warn?.({ err: { code: err.code, message: err.message }, objednavka: r.order_id, pokusu }, 'obchod: srovnání objednávky se skladem selhalo');
    if (pokusu >= SELHANI_DO_PROBLEMU) {
      await S.transakceSkladu(sql, (tx) => S.zapisProblem(tx, {
        druh: 'dorovnani-selhalo', predmet: `obj:${r.order_id}`, shopId: r.shop_id, orderId: r.order_id,
        text: `Objednávku ${cislo(r)} se nepodařilo srovnat se skladem (${pokusu}× za sebou): ${textChyby(err)}`,
        push: r.rezim === 'ostry',
      })).catch((e) => log?.error?.({ err: e, objednavka: r.order_id }, 'obchod: problém dorovnání se nezapsal'));
    }
    return null;
  }
}

// ── Sklad ──────────────────────────────────────────────────────

async function dorovnejSklad(sql, log, v, { jenEshopy = null } = {}) {
  // Kandidáti bez zámků: změnil se stav, smazání, uplynulá lhůta, nebo
  // zaplacená objednávka uvolněná lhůtou. Po srovnání se každý sám vyřadí.
  const kandidati = await sql`
    SELECT so.order_id, so.shop_id, s.rezim, o.order_number
      FROM sklad_objednavky so
      JOIN shop_sklad s ON s.shop_id = so.shop_id AND s.rezim = ANY(${S.REZIMY_S_REZERVACI}::text[])
      LEFT JOIN shop_orders o ON o.id = so.order_id
     WHERE (so.objednavka_at > now() - interval '180 days'
            OR EXISTS (SELECT 1 FROM sklad_rezervace r WHERE r.order_id = so.order_id AND r.stav IN ('aktivni','chybi')))
       AND (   (o.id IS NULL AND so.videny_stav IS DISTINCT FROM ${S.STAV_SMAZANA})
            OR (o.id IS NOT NULL AND o.status IS DISTINCT FROM so.videny_stav)
            OR (so.drzet_do IS NOT NULL AND so.drzet_do < now())
            OR (so.uvolneno_lhutou AND o.status NOT IN (${S.STAV_VYRIZENA}, ${S.STAV_STORNOVANA})
                AND (o.paid_at IS NOT NULL OR o.status = 'Zaplaceno'
                     OR (o.payment_method = ${S.PLATBA_PREVODEM} AND EXISTS (
                           SELECT 1 FROM accounting_invoices i
                            WHERE i.order_id = o.id AND i.type = 'proforma' AND i.status = 'Zaplacena')))))
       ${omez(sql, 'so.shop_id', jenEshopy)}
     ORDER BY so.objednavka_at
     LIMIT ${KANDIDATU_NA_TIK}`;
  for (const r of kandidati) {
    if (await poObjednavce(sql, log, v, r, (tx) => S.srovnejObjednavku(tx, r.order_id))) v.srovnano += 1;
  }

  // Objednávky, které sklad ještě nesleduje (staré API, schválená nabídka,
  // pokladna při Vypnuto). Starší než 2 minuty: staré API vkládá položky
  // po jedné. Od `sledovat_od` (posune ho jen přechod z Evidence); objednávku
  // s výdejkou ne, ta už zboží odepsala (migrace 072).
  const nove = await sql`
    SELECT o.id AS order_id, o.id, o.shop_id, o.created_at, o.order_number, s.rezim
      FROM shop_sklad s
      JOIN shop_orders o ON o.shop_id = s.shop_id
     WHERE s.rezim = ANY(${S.REZIMY_S_REZERVACI}::text[]) AND o.created_at >= s.sledovat_od
       AND o.created_at < now() - interval '2 minutes'
       AND NOT EXISTS (SELECT 1 FROM sklad_objednavky so WHERE so.order_id = o.id)
       AND NOT EXISTS (SELECT 1 FROM sklad_doklady d WHERE d.druh = 'vydej' AND d.order_id = o.id)
       ${omez(sql, 's.shop_id', jenEshopy)}
     ORDER BY o.created_at
     LIMIT ${NESLEDOVANYCH_NA_TIK}`;
  for (const o of nove) {
    const hotovo = await poObjednavce(sql, log, v, o, async (tx) => {
      await S.zamkniObjednavku(tx, o.id);
      await S.zacniSledovat(tx, { id: o.id, shop_id: o.shop_id, created_at: o.created_at }, 'dorovnani');
      return S.srovnejObjednavku(tx, o.id);
    });
    if (hotovo) v.sledovano += 1;
  }
}

// ── Výdejky podle faktur (migrace 072) ─────────────────────────

/**
 * Vystavené faktury k objednávkám e-shopů se skladem (i Evidence) od
 * `faktury_od`, jejichž objednávka ještě nemá výdejku. Každá ve vlastní
 * transakci pod zámkem objednávky (S.vydejka).
 */
async function vydejkyPodleFaktur(sql, log, v, { jenEshopy = null } = {}) {
  const faktury = await sql`
    SELECT i.id AS faktura_id, i.order_id, o.shop_id, o.order_number, s.rezim
      FROM accounting_invoices i
      JOIN shop_orders o ON o.id = i.order_id
      JOIN shop_sklad s ON s.shop_id = o.shop_id AND s.rezim <> 'vypnuto' AND s.faktury_od IS NOT NULL
     WHERE i.type = 'issued' AND NOT i.doklad_k_platbe AND i.issue_date >= s.faktury_od
       AND NOT EXISTS (SELECT 1 FROM sklad_doklady d WHERE d.druh = 'vydej' AND d.order_id = i.order_id)
       ${omez(sql, 'o.shop_id', jenEshopy)}
     ORDER BY i.issue_date, i.created_at, i.id
     LIMIT ${KANDIDATU_NA_TIK}`;
  for (const f of faktury) {
    const d = await poObjednavce(sql, log, v, f, (tx) => S.vydejka(tx, f.faktura_id));
    if (d && !d.opakovani) v.vydejek += 1;
  }
}

/**
 * Doklady skladu, jejichž faktura zmizela. Výdejka se přepojí na jinou
 * vystavenou fakturu téže objednávky (opravná faktura), jinak vznikne
 * problém `faktura-smazana` pro člověka (vratka, oprava).
 */
async function kontrolaSmazanychFaktur(sql, log, v, { jenEshopy = null } = {}) {
  const omezDoklady = jenEshopy
    ? sql`AND (d.order_id IN (SELECT id FROM shop_orders WHERE shop_id = ANY(${jenEshopy}::int[]))
               OR (d.druh = 'prijem' AND EXISTS (SELECT 1 FROM sklad_pohyby h JOIN sklad_vazby z ON z.sklad_polozka_id = h.sklad_polozka_id
                                                  WHERE h.doklad_id = d.id AND z.shop_id = ANY(${jenEshopy}::int[]))))`
    : sql``;
  const doklady = await sql`
    SELECT d.id, d.cislo, d.druh, d.order_id, d.faktura_id, o.shop_id, o.order_number,
           (SELECT i.id FROM accounting_invoices i
             WHERE d.druh = 'vydej' AND i.order_id = d.order_id AND i.type = 'issued' AND NOT i.doklad_k_platbe
             ORDER BY i.created_at DESC, i.id DESC LIMIT 1) AS nova_faktura
      FROM sklad_doklady d
      LEFT JOIN shop_orders o ON o.id = d.order_id
     WHERE d.faktura_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.id = d.faktura_id)
       AND NOT EXISTS (SELECT 1 FROM obchod_problemy p WHERE p.druh = 'faktura-smazana' AND p.predmet = 'doklad:' || d.id)
       ${omezDoklady}
     LIMIT ${KANDIDATU_NA_TIK}`;
  if (!doklady.length) return;
  await S.transakceSkladu(sql, async (tx) => {
    for (const d of doklady) {
      if (d.nova_faktura) {
        await tx`UPDATE sklad_doklady SET faktura_id = ${d.nova_faktura} WHERE id = ${d.id} AND druh = 'vydej'`;
        continue;
      }
      const id = await S.zapisProblem(tx, {
        druh: 'faktura-smazana', predmet: `doklad:${d.id}`, shopId: d.shop_id ?? null, orderId: d.order_id ?? null,
        text: d.druh === 'vydej'
          ? `Faktura k výdejce ${d.cislo} (objednávka ${cislo(d)}) byla smazaná. Pokud zboží neodešlo, vraťte ho vratkou nebo opravou.`
          : `Přijatá faktura k příjemce ${d.cislo} byla smazaná. Zkontrolujte, jestli příjem platí; jinak ho opravte.`,
        detail: { doklad: d.cislo },
      });
      if (id) v.smazanychFaktur += 1;
    }
  }).catch((err) => log?.warn?.({ err }, 'obchod: kontrola smazaných faktur selhala'));
}

// ── Katalog ────────────────────────────────────────────────────

async function kontrolaKatalogu(sql, log, v, { jenEshopy = null } = {}) {
  // Objednávky mimo pokladnu: ceny ani sklad nikdo neověřil. Ze schválené
  // nabídky je to v pořádku (cenu schválil člověk), proto bez pushe.
  const mimo = await sql`
    SELECT o.id AS order_id, o.shop_id, o.order_number,
           EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id) AS z_nabidky
      FROM shop_katalog k
      JOIN shop_orders o ON o.shop_id = k.shop_id
     WHERE k.aktivni AND o.created_at >= k.aktivni_od
       AND o.created_at > now() - interval '7 days'
       AND o.created_at < now() - interval '2 minutes'
       AND NOT EXISTS (SELECT 1 FROM pokladna_objednavky p WHERE p.order_id = o.id)
       AND NOT EXISTS (SELECT 1 FROM obchod_problemy pr
                        WHERE pr.druh = 'objednavka-mimo-pokladnu' AND pr.predmet = 'obj:' || o.id)
       ${omez(sql, 'k.shop_id', jenEshopy)}
     ORDER BY o.created_at
     LIMIT ${KONTROL_KATALOGU_NA_TIK}`;

  // Součet zapsaný mimo pokladnu (typicky starý PATCH payment-method).
  const soucty = await sql`
    SELECT o.id AS order_id, o.shop_id, o.order_number, o.total_price, p.celkem
      FROM pokladna_objednavky p
      JOIN shop_katalog k ON k.shop_id = p.shop_id AND k.aktivni
      JOIN shop_orders o ON o.id = p.order_id
     WHERE p.created_at > now() - interval '180 days'
       AND o.status NOT IN (${S.STAV_VYRIZENA}, ${S.STAV_STORNOVANA})
       AND o.total_price <> p.celkem
       ${omez(sql, 'p.shop_id', jenEshopy)}
     LIMIT ${KONTROL_KATALOGU_NA_TIK}`;

  // Otevřené problémy součtu, které už sedí (nebo je objednávka uzavřená).
  const srovnane = await sql`
    SELECT pr.predmet FROM obchod_problemy pr
      LEFT JOIN pokladna_objednavky p ON p.order_id = pr.order_id
      LEFT JOIN shop_orders o ON o.id = pr.order_id
     WHERE pr.druh = 'soucet-nesouhlasi' AND pr.vyresen_at IS NULL
       AND (o.id IS NULL OR p.order_id IS NULL OR o.total_price = p.celkem
            OR o.status IN (${S.STAV_VYRIZENA}, ${S.STAV_STORNOVANA}))
       ${omez(sql, 'pr.shop_id', jenEshopy)}`;

  if (!mimo.length && !soucty.length && !srovnane.length) return;
  await sql.begin(async (tx) => {
    await limityTransakce(tx);
    for (const o of mimo) {
      const id = await S.zapisProblem(tx, {
        druh: 'objednavka-mimo-pokladnu', predmet: `obj:${o.order_id}`, shopId: o.shop_id, orderId: o.order_id,
        text: o.z_nabidky
          ? `Objednávka ${cislo(o)} vznikla ze schválené nabídky, ne přes pokladnu e-shopu.`
          : `Objednávka ${cislo(o)} nevznikla přes pokladnu: ceny podle katalogu nikdo neověřil. Zkontrolujte ji.`,
        push: !o.z_nabidky,
      });
      if (id) v.katalog += 1;
    }
    for (const o of soucty) {
      const id = await S.zapisProblem(tx, {
        druh: 'soucet-nesouhlasi', predmet: `obj:${o.order_id}`, shopId: o.shop_id, orderId: o.order_id,
        text: `Objednávka ${cislo(o)} má celkem ${Number(o.total_price)} Kč, pokladna ověřila ${o.celkem} Kč. Než ji vyřídíte, zkontrolujte cenu.`,
        detail: { celkem: Number(o.total_price), pokladna: o.celkem }, push: true,
      });
      if (id) v.katalog += 1;
    }
    await S.vyresProblemy(tx, { druhy: ['soucet-nesouhlasi'], predmety: srovnane.map((p) => p.predmet) });
  });
}

// ── Denní kontrola (3:30) ──────────────────────────────────────

/** Přivlastní si den v obchod_dorovnani_beh (jen jeden proces, jednou za den). */
async function privlastniDen(sql, sloupec, datum, zamek) {
  return sql.begin(async (tx) => {
    await limityTransakce(tx);
    if (zamek) {
      const [z] = await tx`SELECT pg_try_advisory_xact_lock(${zamek}, 1) AS ok`;
      if (!z.ok) return false;
    }
    const r = await tx`
      UPDATE obchod_dorovnani_beh SET ${tx(sloupec)} = ${datum}::date
       WHERE id = 1 AND ${tx(sloupec)} IS DISTINCT FROM ${datum}::date
      RETURNING id`;
    return r.length > 0;
  });
}

const minutyDne = (c) => c.hodina * 60 + c.minuta;

export async function denniKontrola(sql, log, { ted = new Date(), jenEshopy = null, uklid = uklidSirotku } = {}) {
  const c = prazskyCas(ted);
  if (minutyDne(c) < DENNI_KONTROLA_MIN) return null;
  if (!(await privlastniDen(sql, 'denni_kontrola_den', c.datum, S.ZAMEK_DENNI_KONTROLY))) return null;

  const v = { datum: c.datum, srovnano: 0, selhalo: [], poruseni: {}, uklizeno: null };
  // Všechny sledované objednávky s otevřenými řádky nebo mladší 180 dní,
  // bez ohledu na videny_stav (pojistka proti tomu, co tik nevybral).
  const vse = await sql`
    SELECT so.order_id, so.shop_id, s.rezim, o.order_number
      FROM sklad_objednavky so
      JOIN shop_sklad s ON s.shop_id = so.shop_id AND s.rezim = ANY(${S.REZIMY_S_REZERVACI}::text[])
      LEFT JOIN shop_orders o ON o.id = so.order_id
     WHERE (so.objednavka_at > now() - interval '180 days'
            OR EXISTS (SELECT 1 FROM sklad_rezervace r WHERE r.order_id = so.order_id AND r.stav IN ('aktivni','chybi')))
       ${omez(sql, 'so.shop_id', jenEshopy)}
     ORDER BY so.objednavka_at
     LIMIT ${DENNE_NEJVYS}`;
  for (const r of vse) {
    if (await poObjednavce(sql, log, v, r, (tx) => S.srovnejObjednavku(tx, r.order_id))) v.srovnano += 1;
  }

  v.poruseni = await invarianty(sql, { jenEshopy });
  const popis = Object.entries(v.poruseni).filter(([, n]) => n > 0).map(([k, n]) => `${POPISY_INVARIANTU[k]}: ${n}`);
  if (popis.length) {
    await S.transakceSkladu(sql, (tx) => S.zapisProblem(tx, {
      druh: 'invarianty', predmet: `den:${c.datum}`,
      text: `Denní kontrola skladu ${c.datum} našla nesoulad. ${popis.join('; ')}.`,
      detail: v.poruseni, push: true,
    }));
    log?.warn?.({ poruseni: v.poruseni }, 'obchod: denní kontrola skladu našla nesoulad');
  }
  if (uklid) {
    v.uklizeno = await Promise.resolve(uklid(sql, log))
      .catch((err) => { log?.warn?.({ err }, 'obchod: úklid fotek katalogu selhal'); return null; });
  }
  log?.info?.({ datum: c.datum, srovnano: v.srovnano, selhalo: v.selhalo.length }, 'obchod: denní kontrola skladu');
  return v;
}

const POPISY_INVARIANTU = Object.freeze({
  rezervovanoNadZasobu: 'karty s víc rezervovanými kusy, než je na skladě',
  vydejNesedi: 'odeslané řádky bez odpovídajícího výdeje',
  vratkyNesedi: 'řádky, kde vratky nesedí s vráceným počtem',
  drzenoNesedi: 'otevřené objednávky, které drží jiný počet kusů, než potřebují',
  otevreneUUzavrenych: 'uzavřené objednávky s rezervací',
  soucetPolozek: 'objednávky z pokladny, kde součet položek nesedí s cenou objednávky',
});

/** Počty porušení invariantů skladu (0 = v pořádku). */
export async function invarianty(sql, { jenEshopy = null } = {}) {
  const karty = jenEshopy
    ? sql`AND p.id IN (SELECT sklad_polozka_id FROM sklad_vazby WHERE shop_id = ANY(${jenEshopy}::int[]))`
    : sql``;
  const objednavky = jenEshopy
    ? sql`AND r.order_id IN (SELECT order_id FROM sklad_objednavky WHERE shop_id = ANY(${jenEshopy}::int[]))`
    : sql``;
  const [x] = await sql`
    WITH otevrene AS (
      SELECT so.order_id FROM sklad_objednavky so
       WHERE so.videny_stav IS NOT NULL AND so.videny_stav <> ALL(${UZAVRENE}::text[])
         AND NOT so.uvolneno_lhutou AND (so.drzet_do IS NULL OR so.drzet_do > now())
         ${omez(sql, 'so.shop_id', jenEshopy)}
    ), drzeno AS (
      SELECT r.order_id, r.sklad_polozka_id,
             SUM(CASE WHEN r.stav IN ('aktivni','chybi') THEN r.mnozstvi
                      WHEN r.stav = 'vydana' THEN r.mnozstvi - r.vraceno ELSE 0 END) AS n
        FROM sklad_rezervace r JOIN otevrene USING (order_id)
       GROUP BY r.order_id, r.sklad_polozka_id
    ), potreba AS (
      SELECT sp.order_id, sp.sklad_polozka_id, sp.pocet FROM sklad_potreby sp JOIN otevrene USING (order_id)
    )
    SELECT
      (SELECT count(*)::int FROM sklad_polozky p
        WHERE COALESCE((SELECT SUM(mnozstvi) FROM sklad_rezervace r WHERE r.sklad_polozka_id = p.id AND r.stav = 'aktivni'), 0)
            > GREATEST(0, COALESCE((SELECT SUM(mnozstvi) FROM sklad_pohyby h WHERE h.sklad_polozka_id = p.id), 0))
          ${karty}) AS "rezervovanoNadZasobu",
      (SELECT count(*)::int FROM sklad_rezervace r LEFT JOIN sklad_pohyby h ON h.id = r.vydej_pohyb_id
        WHERE r.stav = 'vydana'
          AND (h.id IS NULL OR h.druh <> 'vydej' OR -h.mnozstvi <> r.mnozstvi OR h.sklad_polozka_id <> r.sklad_polozka_id)
          ${objednavky}) AS "vydejNesedi",
      (SELECT count(*)::int FROM sklad_rezervace r
        WHERE r.vraceno <> COALESCE((SELECT SUM(h.mnozstvi) FROM sklad_pohyby h WHERE h.rezervace_id = r.id AND h.druh = 'vratka'), 0)
          ${objednavky}) AS "vratkyNesedi",
      (SELECT count(DISTINCT COALESCE(p.order_id, d.order_id))::int
         FROM potreba p FULL JOIN drzeno d ON d.order_id = p.order_id AND d.sklad_polozka_id = p.sklad_polozka_id
        WHERE COALESCE(p.pocet, 0) <> COALESCE(d.n, 0)) AS "drzenoNesedi",
      (SELECT count(DISTINCT r.order_id)::int FROM sklad_rezervace r JOIN sklad_objednavky so USING (order_id)
        WHERE r.stav IN ('aktivni','chybi') AND so.videny_stav = ANY(${UZAVRENE}::text[])
          ${objednavky}) AS "otevreneUUzavrenych",
      (SELECT count(*)::int FROM pokladna_objednavky p JOIN shop_orders o ON o.id = p.order_id
        WHERE p.created_at > now() - interval '180 days' AND o.status <> ${S.STAV_STORNOVANA}
          AND o.total_price <> (SELECT COALESCE(SUM(i.price * i.quantity), 0) FROM shop_order_items i WHERE i.order_id = o.id)
          ${omez(sql, 'p.shop_id', jenEshopy)}) AS "soucetPolozek"`;
  return { ...x };
}

// ── Ranní souhrn (9:00) ────────────────────────────────────────

/**
 * Souhrn objednávek, které drží kusy a nehýbou se: převody přes 3 dny,
 * nezaplacené karty přes 6 hodin, dobírky neodeslané přes 5 dní. Jen
 * e-shopy v ostrém režimu (souběh push neposílá), jednou za den, jen když
 * je co hlásit.
 */
export async function souhrnNezaplacenych(sql, log, { ted = new Date(), jenEshopy = null, sendPushToUser = pushUzivateli } = {}) {
  const c = prazskyCas(ted);
  if (minutyDne(c) < SOUHRN_MIN) return null;
  if (!(await privlastniDen(sql, 'souhrn_den', c.datum, null))) return null;

  const [p] = await sql`
    WITH drzi AS (
      SELECT so.order_id, so.objednavka_at, o.payment_method, o.paid_at, o.status,
             bool_or(r.stav = 'aktivni') AS aktivni, bool_or(r.stav = 'vydana') AS vydano
        FROM sklad_objednavky so
        JOIN shop_sklad s ON s.shop_id = so.shop_id AND s.rezim = 'ostry'
        JOIN shop_orders o ON o.id = so.order_id
        JOIN sklad_rezervace r ON r.order_id = so.order_id
       WHERE o.status NOT IN (${S.STAV_VYRIZENA}, ${S.STAV_STORNOVANA})
         ${omez(sql, 'so.shop_id', jenEshopy)}
       GROUP BY so.order_id, so.objednavka_at, o.payment_method, o.paid_at, o.status
    )
    SELECT
      count(*) FILTER (WHERE aktivni AND payment_method = ${S.PLATBA_PREVODEM} AND paid_at IS NULL AND status <> 'Zaplaceno'
                       AND objednavka_at < now() - interval '3 days')::int AS prevody,
      count(*) FILTER (WHERE aktivni AND payment_method = ${S.PLATBA_KARTOU} AND paid_at IS NULL AND status <> 'Zaplaceno'
                       AND objednavka_at < now() - interval '6 hours')::int AS karty,
      count(*) FILTER (WHERE payment_method = ${S.PLATBA_DOBIRKOU} AND NOT vydano
                       AND objednavka_at < now() - interval '5 days')::int AS dobirky
      FROM drzi`;
  const casti = [];
  if (p.prevody) casti.push(`převodem nezaplaceno přes 3 dny: ${p.prevody}`);
  if (p.karty) casti.push(`kartou nezaplaceno přes 6 hodin: ${p.karty}`);
  if (p.dobirky) casti.push(`dobírka neodeslaná přes 5 dní: ${p.dobirky}`);
  const v = { datum: c.datum, ...p, odeslano: 0, selhalo: 0 };
  if (!casti.length) return v;

  const payload = {
    title: 'Obchod: objednávky drží zboží',
    body: `Objednávky, které drží sady: ${casti.join(', ')}. Zvažte připomínku nebo storno.`,
    url: '/obchod/sklad?tab=rezervace',
  };
  for (const uid of await prijemciUpozorneni(sql, 'obchod.sklad')) {
    try {
      const r = await sLimitem(Promise.resolve().then(() => sendPushToUser(uid, payload)), LIMIT_PUSHE_MS);
      if (r?.odeslano) v.odeslano += 1;
      else v.selhalo += 1;
    } catch (err) {
      v.selhalo += 1;
      log?.warn?.({ err, uzivatel: uid }, 'obchod: souhrn neodešel');
    }
  }
  return v;
}
