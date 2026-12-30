/**
 * Sledování zásilek odeslaných do skladu.
 *
 * Objednávka, která odešla do skladu, čeká, až ji sklad zabalí a předá
 * Zásilkovně. Plánovač se každých pár minut ptá Zásilkovny na stav zásilek
 * (packetStatus) a jakmile hlásí, že balík převzala (`jePrevzataDopravcem`
 * v src/packeta.js), objednávku vyřídí – stejně, jako kdyby ji obsluha
 * přepnula na „Vyřízena“: vznikne faktura a zákazník dostane e-mail s ní
 * a se sledovacím číslem (src/vyrizeni-objednavky.js).
 *
 * ## Koho se ptá
 *
 * Jen objednávek, které skladu odešly (`warehouse_sent_at`) v posledních
 * SLEDOVAT_DNI dnech, ještě nejsou vyřízené ani stornované, mají číslo
 * zásilky a nemají vydanou fakturu. Faktura u nevyřízené objednávky znamená,
 * že na ni sáhl člověk (záchranné „Vystavit fakturu“, vrácení stavu
 * z „Vyřízena“), a automat mu do toho nemluví. Výjimkou je objednávka ze
 * schválené nabídky: ta fakturu dostává už po zaplacení zálohovky
 * (src/nabidky-po-zaplaceni.js), takže se sleduje i s ní a vyřízení pak jen
 * přepne stav (druhou fakturu nevystaví, e-mail nepošle, o balík nežádá).
 * Stejně tak objednávka, kterou automat už jednou vyřídil
 * (`auto_fulfilled_at`) a člověk ji vrátil zpátky.
 *
 * Jednu zásilku se ptá nejvýš jednou za INTERVAL_KONTROLY_MIN minut. Sklad
 * předává balíky jednou dvakrát denně, takže zákazník dostane e-mail do půl
 * hodiny od převzetí a Zásilkovna nedostává zbytečné dotazy.
 *
 * Zásilka, která za SLEDOVAT_DNI dní nikdy převzatá nebyla, už sledovaná
 * není. Bez faktury ji pak najde upozornění na lhůtu pro daňový doklad
 * (checkUninvoicedPaidOrders v src/healthcheck-worker.js) dřív, než lhůta
 * uplyne.
 *
 * ## Co když se něco nepovede
 *
 * Chyba Zásilkovny u jedné zásilky: zapíše se čas dotazu a další se zkusí za
 * INTERVAL_KONTROLY_MIN. Nevznikne faktura nebo neodejde e-mail: důvod
 * zůstane u objednávky (`auto_fulfill_error`, vidět na detailu) a správci
 * dostanou push – nejvýš jednou za sedm dní na objednávku. Nevzniklá faktura
 * se zkouší znovu při další kontrole, neodeslaný e-mail ne (objednávka už je
 * vyřízená a e-mail jde poslat z detailu faktury).
 *
 * ## Doručení dobírek
 *
 * Vyřízená objednávka na dobírku se sleduje dál, až do doručení (nejvýš
 * jednou za INTERVAL_DORUCENI_MIN, DORUCENI_DNI od založení). Den doručení
 * (`doruceno_at`) je den, kdy zákazník dobírku zaplatil: podle něj automat
 * skládá výplatu od Zásilkovny do interního dokladu (src/interni-doklady.js).
 * Vrácená dobírka nic neplatí: správci dostanou push, že fakturu je potřeba
 * stornovat (nejvýš jednou na objednávku).
 *
 * ## Zakázky na míru
 *
 * Balík s hotovým kusem (zakazkaPletarkySql v src/expedice.js) podává pletařka,
 * ne sklad, a sleduje se až do doručení i bez dobírky: nejvýš jednou za
 * INTERVAL_DORUCENI_MIN a jen v tom, co z dávky zbylo po předchozích. Převzetí
 * dopravcem a doručení se zapíše i k zakázce (zapsatStavZasilky v src/pletarky-kus.js),
 * ať je první zjistí kterékoli z těch tří hledání. Stáří se počítá od posledního,
 * co je o balíku známé: založení mohlo skončit bez odpovědi a u zakázek rozjetých
 * dřív vzniklo číslo už po zaplacení, týdny před hotovým kusem. Chyba u zakázky
 * ostatní zásilky nezdrží.
 *
 * Převzetím se objednávka vyřídí jako ta ze skladu, ale jen když je poptávka
 * Odeslaná zákazníkovi nebo Hotová: balík, který odešel dřív než kus, ji
 * nevyřídí. Fakturu má zákazník od zaplacení, vyřízení tedy jen přepne stav a e-mail,
 * že je kus na cestě, pošle src/pletarky-na-ceste.js;
 * u dobírky ji teprve vystaví a pošle, jako u běžné objednávky. Stornovanou,
 * ani tu, kterou automat vyřídil a člověk ji vrátil, nechá být. Nepovedené
 * vyřízení se zkusí znovu při dalším dotazu na dopravce, u doručeného balíku,
 * na který se už neptá, po INTERVAL_DORUCENI_MIN a nejdéle DORUCENI_KUSU_DNI
 * od doručení. Doručení se sleduje dál i u vyřízené.
 */

import { getDb } from './db.js';
import { fetchPacketStatus, jePrevzataDopravcem, STAVY_KONECNE, STAVY_PREVZATO } from './packeta.js';
import { normalizujCisloZasilky, zakazkaPletarkySql } from './expedice.js';
import { vyridObjednavku } from './vyrizeni-objednavky.js';
import { textChyby } from './pletarky-rozeslani.js';
import { zapsatStavZasilky } from './pletarky-kus.js';
import { sendPushToAll } from './push.js';

/** Jak často se nejvýš ptát na jednu zásilku. */
export const INTERVAL_KONTROLY_MIN = 30;

/** Jak dlouho po odeslání do skladu zásilku sledovat. */
export const SLEDOVAT_DNI = 14;

/** Jak často se nejvýš ptát na doručení vyřízené dobírky. Výplata přijde až týden po doručení. */
export const INTERVAL_DORUCENI_MIN = 60;

/** Jak dlouho od založení objednávky čekat na doručení dobírky. */
export const DORUCENI_DNI = 45;

/** Jak dlouho čekat na doručení balíku s hotovým kusem. */
export const DORUCENI_KUSU_DNI = 60;

/** Kolik zásilek nejvýš za jeden tik – Zásilkovna odpovídá i po desítkách sekund. */
const DAVKA = 40;

/** Jak často tik běží. */
const TIK_MS = 5 * 60_000;

export async function najdiSledovaneZasilky(sql, { now = new Date(), davka = DAVKA } = {}) {
  return sql`
    SELECT o.id, o.order_number, o.shop_id, o.tracking_number, o.packet_status, ${zakazkaPletarkySql(sql)} AS zakazka
    FROM shop_orders o
    WHERE o.warehouse_sent_at IS NOT NULL
      AND o.warehouse_sent_at > ${now}::timestamptz - make_interval(days => ${SLEDOVAT_DNI})
      AND o.status NOT IN ('Vyřízena', 'Stornována')
      AND o.tracking_number <> ''
      AND o.auto_fulfilled_at IS NULL
      AND o.packet_status <> ALL(${STAVY_KONECNE}::text[])
      AND (o.packet_checked_at IS NULL
           OR o.packet_checked_at <= ${now}::timestamptz - make_interval(mins => ${INTERVAL_KONTROLY_MIN}))
      AND (NOT EXISTS (
             SELECT 1 FROM accounting_invoices i WHERE i.order_id = o.id AND i.type = 'issued'
           )
           OR EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id))
    ORDER BY o.packet_checked_at NULLS FIRST, o.warehouse_sent_at
    LIMIT ${davka}`;
}

/**
 * Vyřízené dobírky, u kterých se čeká na doručení (viz hlavička). Zásilka
 * vrácená nebo zrušená už se nesleduje (STAVY_KONECNE).
 */
export async function najdiDobirkyKDoruceni(sql, { now = new Date(), davka = DAVKA } = {}) {
  return sql`
    SELECT o.id, o.order_number, o.shop_id, o.tracking_number, o.packet_status, ${zakazkaPletarkySql(sql)} AS zakazka
    FROM shop_orders o
    WHERE o.payment_method = 'Dobírka' AND o.status = 'Vyřízena'
      AND o.doruceno_at IS NULL
      AND o.tracking_number <> ''
      AND o.created_at > ${now}::timestamptz - make_interval(days => ${DORUCENI_DNI})
      AND o.packet_status <> ALL(${STAVY_KONECNE}::text[])
      AND (o.packet_checked_at IS NULL
           OR o.packet_checked_at <= ${now}::timestamptz - make_interval(mins => ${INTERVAL_DORUCENI_MIN}))
    ORDER BY o.packet_checked_at NULLS FIRST, o.created_at
    LIMIT ${davka}`;
}

/** Balíky s hotovým kusem, u kterých se čeká na převzetí dopravcem nebo na doručení (viz hlavička). */
export async function najdiZakazkyPletarek(sql, { now = new Date(), davka = DAVKA } = {}) {
  return sql`
    SELECT o.id, o.order_number, o.shop_id, o.tracking_number, o.packet_status, TRUE AS zakazka
    FROM shop_orders o
    LEFT JOIN podani_baliku b ON b.order_id = o.id
    WHERE ${zakazkaPletarkySql(sql)}
      AND o.doruceno_at IS NULL
      AND o.tracking_number <> ''
      AND o.packet_status <> ALL(${STAVY_KONECNE}::text[])
      AND (o.packet_checked_at IS NULL
           OR o.packet_checked_at <= ${now}::timestamptz - make_interval(mins => ${INTERVAL_DORUCENI_MIN}))
      AND GREATEST(o.created_at, b.podano_at, b.posledni_pokus_at, (
            SELECT MAX(m.created_at) FROM pletarky_zpravy m
              JOIN poptavky_pletarky pp ON pp.id = m.osloveni_id
              JOIN nabidky n ON n.poptavka_id = pp.poptavka_id
             WHERE n.shop_order_id = o.id AND m.druh = 'kod'
          )) > ${now}::timestamptz - make_interval(days => ${DORUCENI_KUSU_DNI})
    ORDER BY o.packet_checked_at NULLS FIRST, o.created_at
    LIMIT ${davka}`;
}

/**
 * Nevyřízené zakázky na míru, jejichž kus už odešel (viz hlavička): ty, u kterých
 * dopravce převzetí hlásí právě teď (`prevzate` = id objednávek), a doručené, na
 * které se už neptá, nejvýš jednou za INTERVAL_DORUCENI_MIN.
 */
export async function najdiZakazkyKVyrizeni(sql, { now = new Date(), prevzate = [], davka = DAVKA } = {}) {
  return sql`
    SELECT o.id, o.order_number, o.shop_id, o.tracking_number, o.packet_status, TRUE AS zakazka
    FROM shop_orders o
    WHERE ${zakazkaPletarkySql(sql)}
      AND EXISTS (SELECT 1 FROM nabidky n JOIN poptavky q ON q.id = n.poptavka_id
                   WHERE n.shop_order_id = o.id AND n.stav = 'schvalena' AND q.stav IN ('odeslana_zakaznikovi', 'hotova'))
      AND o.status NOT IN ('Vyřízena', 'Stornována')
      AND o.auto_fulfilled_at IS NULL
      AND lower(btrim(o.packet_status)) = ANY(${STAVY_PREVZATO}::text[])
      AND (o.id = ANY(${prevzate}::text[])
           OR (o.doruceno_at > ${now}::timestamptz - make_interval(days => ${DORUCENI_KUSU_DNI})
               AND o.packet_checked_at <= ${now}::timestamptz - make_interval(mins => ${INTERVAL_DORUCENI_MIN})))
    ORDER BY o.packet_checked_at, o.created_at
    LIMIT ${davka}`;
}

/**
 * Doplní zakázkám na míru (`na_miru`) údaje pro texty detailu a seznamu, u ostatních
 * objednávek nic nečte ani nemění:
 *   nese_kus          automat ji vyřídí sám, až dopravce převezme balík s hotovým kusem.
 *                     Totéž co najdiZakazkyKVyrizeni(), jen dopředu: ne po zrušení
 *                     poptávky, když kus odešel jinak (Odeslaná zákazníkovi nebo Hotová
 *                     bez čísla zásilky) a déle než DORUCENI_KUSU_DNI po doručení;
 *   poptavka_zrusena  poptávka je zrušená: objednávka, která pořád platí, se má stornovat.
 */
export async function doplnZakazky(sql, objednavky) {
  const ids = objednavky.filter((o) => o.na_miru).map((o) => o.id);
  if (!ids.length) return;
  const zakazky = await sql`
    SELECT o.id, q.stav = 'zrusena' AS poptavka_zrusena,
           ${zakazkaPletarkySql(sql)} AND q.stav <> 'zrusena'
             AND (btrim(o.tracking_number) <> '' OR q.stav NOT IN ('odeslana_zakaznikovi', 'hotova'))
             AND (o.doruceno_at IS NULL OR o.doruceno_at > NOW() - make_interval(days => ${DORUCENI_KUSU_DNI})) AS nese_kus
      FROM shop_orders o JOIN nabidky n ON n.shop_order_id = o.id JOIN poptavky q ON q.id = n.poptavka_id
     WHERE o.id = ANY(${ids}::text[])`;
  const podleId = new Map(zakazky.map((z) => [z.id, z]));
  for (const o of objednavky) Object.assign(o, podleId.get(o.id));
}

/** Zapíše stav zásilky a u doručené i den doručení (doruceno_at se nepřepisuje). */
async function zapisStav(sql, id, stav, now) {
  const doruceno = stav.codeText === 'delivered' && !stav.isReturning ? (stav.dateTime ?? now) : null;
  await sql`
    UPDATE shop_orders
    SET packet_status = ${stav.codeText}, packet_status_text = ${String(stav.statusText ?? '').slice(0, 500)},
        packet_status_at = ${stav.dateTime ?? null}, packet_checked_at = ${now},
        doruceno_at = COALESCE(doruceno_at, ${doruceno}::timestamptz)
    WHERE id = ${id}`;
}

/**
 * Zapíše stav zásilky k objednávce, u zakázky na míru i k ní. Vrací, jestli se
 * zapsal: ne, když číslo zásilky mezitím někdo přepsal, nebo zápis selhal.
 */
async function zapisZasilku(sql, z, cislo, stav, { now, log, zpracuj, naCeste }) {
  if (!z.zakazka) {
    await zapisStav(sql, z.id, stav, now);
    return true;
  }
  try {
    return await zapsatStavZasilky(sql, z.id, { cislo, stav, zapis: zapisStav, now, log, zpracuj, naCeste });
  } catch (err) {
    log?.error?.({ order: z.order_number, zasilka: cislo, chyba: textChyby(err) }, 'Stav zásilky se k zakázce na míru nepodařilo zapsat');
    await sql`UPDATE shop_orders SET packet_checked_at = ${now} WHERE id = ${z.id}`;
    return false;
  }
}

/** Zeptá se na zásilku a stav zapíše. Null, když se ho nepodařilo zjistit nebo zapsat. `popis` = co do logu po chybě dopravce. */
async function zjistiDoruceni(sql, z, { nactiStav, now, log, zpracuj, naCeste }, popis) {
  const cislo = normalizujCisloZasilky(z.tracking_number);
  let stav = null;
  if (cislo) {
    try {
      stav = await nactiStav(cislo);
    } catch (err) {
      log?.warn?.({ err, order: z.order_number, zasilka: cislo }, popis);
    }
  }
  if (!stav) {
    await sql`UPDATE shop_orders SET packet_checked_at = ${now} WHERE id = ${z.id}`;
    return null;
  }
  return await zapisZasilku(sql, z, cislo, stav, { now, log, zpracuj, naCeste }) ? stav : null;
}

/** Push o vrácené dobírce, jednou na objednávku. */
async function oznamVracene(sql, vracene, log, notify) {
  const nove = [];
  for (const z of vracene) {
    const [uz] = await sql`
      SELECT 1 FROM notification_log WHERE event_type = 'dobirka_vracena' AND event_key = ${String(z.id)} LIMIT 1`;
    if (uz) continue;
    nove.push(z);
    await sql`
      INSERT INTO notification_log (event_type, event_key, message)
      VALUES ('dobirka_vracena', ${String(z.id)}, ${`#${z.order_number}: dobírka se vrací odesílateli`})`;
  }
  if (!nove.length) return;
  await notify({
    title: nove.length === 1 ? 'Dobírka se vrací odesílateli' : `Vrací se ${nove.length} dobírky`,
    body: `${nove.slice(0, 5).map(z => `#${z.order_number}`).join(', ')}${nove.length > 5 ? ` a další` : ''}: zákazník nezaplatil, fakturu je potřeba stornovat.`,
    url: nove.length === 1 ? `/ucetnictvi/objednavky/${encodeURIComponent(nove[0].id)}` : '/ucetnictvi/objednavky',
  }, 'expedice').catch(err => log?.warn?.({ err }, 'Push o vrácené dobírce neodešel'));
}

/**
 * Push o objednávkách, které automat nevyřídil celé. Dedupe na sedm dní
 * podle objednávky, jinak by nevznikající faktura bzučela každou půlhodinu.
 */
async function oznamProblemy(sql, problemy, log, notify) {
  const nove = [];
  for (const { zasilka, chyba } of problemy) {
    const [uz] = await sql`
      SELECT 1 FROM notification_log
      WHERE event_type = 'vyrizeni_po_prevzeti' AND event_key = ${String(zasilka.id)}
        AND sent_at > NOW() - INTERVAL '7 days'
      LIMIT 1`;
    if (uz) continue;
    nove.push({ zasilka, chyba });
    await sql`
      INSERT INTO notification_log (event_type, event_key, message)
      VALUES ('vyrizeni_po_prevzeti', ${String(zasilka.id)}, ${`#${zasilka.order_number}: ${chyba}`.slice(0, 500)})`;
  }
  if (!nove.length) return;

  const prvni = nove[0];
  await notify({
    title: 'Zásilkovna převzala balík, vyřízení se nepovedlo celé',
    body: nove.slice(0, 5).map(p => `#${p.zasilka.order_number} – ${p.chyba}`).join('; ')
      + (nove.length > 5 ? ` a dalších ${nove.length - 5}` : ''),
    url: nove.length === 1 ? `/ucetnictvi/objednavky/${encodeURIComponent(prvni.zasilka.id)}` : '/ucetnictvi/objednavky',
  }, 'expedice').catch(err => log?.warn?.({ err }, 'Push o nevyřízených objednávkách neodešel'));
}

/**
 * Vyřídí objednávku, jejíž balík dopravce převzal, a zapíše, jak to dopadlo, do
 * `vyrizene` a `problemy`. `stav` = kód stavu zásilky do logu. Nevyhazuje.
 */
async function vyridPoPrevzeti(sql, zasilka, stav, { vyrid, log, vyrizene, problemy }) {
  let vysledek;
  try {
    vysledek = await vyrid(sql, log, zasilka.id, { automat: true });
  } catch (err) {
    // Chyba databáze nese i data řádku, u zakázky na míru patří do logu jen její text.
    log?.error?.({ ...(zasilka.zakazka ? { chyba: textChyby(err) } : { err }), order: zasilka.order_number },
      'Vyřízení objednávky po převzetí zásilky spadlo');
    vysledek = { vysledek: 'chyba', chyba: err.message };
    await sql`
      UPDATE shop_orders SET auto_fulfill_error = ${`Vyřízení spadlo: ${err.message}`.slice(0, 500)}
      WHERE id = ${zasilka.id}`;
  }

  if (vysledek.vysledek === 'vyrizena') {
    vyrizene.push(zasilka.order_number);
    log?.info?.({ order: zasilka.order_number, zasilka: normalizujCisloZasilky(zasilka.tracking_number), stav, email: vysledek.email },
      'Objednávka vyřízena po převzetí zásilky Zásilkovnou');
  }
  if (vysledek.chyba) problemy.push({ zasilka, chyba: vysledek.chyba });
}

let bezi = false;

/**
 * Jeden průchod. Závislosti jdou podstrčit kvůli testům; v provozu se volá
 * jen s `log`.
 */
export async function tikSledovaniZasilek(log, {
  sql = getDb(), now = new Date(), nactiStav = fetchPacketStatus,
  vyrid = vyridObjednavku, notify = sendPushToAll, zpracuj, naCeste,
} = {}) {
  if (bezi) return { preskoceno: 'bezi' };
  // Bez hesla se Zásilkovny zeptat nejde – stejně jako štítky v expedici.
  if (nactiStav === fetchPacketStatus && !process.env.PACKETA_API_PASSWORD) return { preskoceno: 'bez-hesla' };

  bezi = true;
  const volby = { nactiStav, now, log, zpracuj, naCeste };
  try {
    const zasilky = await najdiSledovaneZasilky(sql, { now });
    const vyrizene = [];
    const problemy = [];

    for (const zasilka of zasilky) {
      // Čas dotazu se zapisuje i po chybě, ať se rozbitá zásilka nezkouší každý tik.
      // modified_at schválně ne: dotaz na stav není změna objednávky.
      const norm = normalizujCisloZasilky(zasilka.tracking_number);
      if (!norm) {
        await sql`UPDATE shop_orders SET packet_checked_at = ${now} WHERE id = ${zasilka.id}`;
        continue;
      }

      let stav;
      try {
        stav = await nactiStav(norm);
      } catch (err) {
        log?.warn?.({ err, order: zasilka.order_number, zasilka: norm }, 'Stav zásilky se nepodařilo zjistit');
        await sql`UPDATE shop_orders SET packet_checked_at = ${now} WHERE id = ${zasilka.id}`;
        continue;
      }

      if (!await zapisZasilku(sql, zasilka, norm, stav, volby)) continue;

      if (!jePrevzataDopravcem(stav)) continue;

      await vyridPoPrevzeti(sql, zasilka, stav.codeText, { vyrid, log, vyrizene, problemy });
    }

    await oznamProblemy(sql, problemy, log, notify);

    // Vyřízené dobírky: čeká se na doručení (den zaplacení zákazníkem).
    const dobirky = await najdiDobirkyKDoruceni(sql, { now });
    let doruceno = 0;
    const vracene = [];
    for (const z of dobirky) {
      const stav = await zjistiDoruceni(sql, z, volby, 'Doručení dobírky se nepodařilo zjistit');
      if (!stav) continue;
      if (stav.codeText === 'delivered' && !stav.isReturning) doruceno++;
      else if (stav.isReturning || stav.codeText === 'returned') vracene.push(z);
    }
    if (vracene.length) await oznamVracene(sql, vracene, log, notify);

    // Balíky s hotovým kusem se vejdou jen do zbytku dávky, ostatní počkají na další tik.
    const zakazky = await najdiZakazkyPletarek(sql, { now, davka: Math.max(0, DAVKA - zasilky.length - dobirky.length) });
    const prevzate = [];
    for (const z of zakazky) {
      const stav = await zjistiDoruceni(sql, z, volby, 'Stav balíku s hotovým kusem se nepodařilo zjistit');
      if (jePrevzataDopravcem(stav)) prevzate.push(z.id);
    }

    // Právě převzaté, u kterých kus odešel, a doručené, které se minule vyřídit nepovedlo.
    const problemyZakazek = [];
    for (const z of await najdiZakazkyKVyrizeni(sql, { now, prevzate })) {
      // Čas pokusu, ať se další zkusí až za hodinu. Převzaté ho mají od dotazu.
      if (!prevzate.includes(z.id)) await sql`UPDATE shop_orders SET packet_checked_at = ${now} WHERE id = ${z.id}`;
      await vyridPoPrevzeti(sql, z, z.packet_status, { vyrid, log, vyrizene, problemy: problemyZakazek });
    }
    await oznamProblemy(sql, problemyZakazek, log, notify);

    return {
      zkontrolovano: zasilky.length, vyrizene, problemy: problemy.length + problemyZakazek.length,
      dobirky: dobirky.length, doruceno, zakazky: zakazky.length,
    };
  } finally {
    bezi = false;
  }
}

export function startSledovaniZasilekScheduler(log) {
  const tik = () => tikSledovaniZasilek(log).catch(err => log?.error?.({ err }, 'sledování zásilek tick error'));
  setTimeout(tik, 90_000);
  setInterval(tik, TIK_MS);
}
