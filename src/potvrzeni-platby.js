/**
 * Potvrzení přijaté platby převodem a QR platbou.
 *
 * Požadavek majitele 16. 12. 2026: zákazník, který zaplatil převodem nebo QR
 * platbou (QR přichází z webu jako „Bankovní převod“), nevěděl, že peníze
 * dorazily, a volal. Teď mu e-shop pošle e-mail „Platbu za objednávku #…
 * jsme přijali“ s tím, že objednávku začínáme vyřizovat (potvrzeniPlatby()
 * v src/email.js). Jednou na objednávku a hned, i v noci: je to odpověď na
 * krok zákazníka, ne nevyžádaná zpráva.
 *
 * ## Kdy
 *
 * Vlastní plánovač nemá. Volá ho háček po zaplacení (poZaplaceniBezChyby
 * v src/nabidky-po-zaplaceni.js) ze všech cest, kterými se zálohovka stane
 * zaplacenou: ruční spárování a ruční stav Zaplacena (jen ta objednávka,
 * e-mail odejde hned po kliknutí), webhook banky a konec každého stažení
 * z Fio (všechny objednávky, nejpozději do 10 minut). Stažení z Fio dožene
 * i zálohovku zaplacenou importem CSV výpisů a opakování po chybě.
 *
 * ## Komu
 *
 * Objednávka aktivního e-shopu (shops.active, jako balík po zaplacení) se
 * zapnutým přepínačem (shops.potvrzeni_platby, migrace 094 zapnula Dílnu
 * a Toneráček), která:
 *   • se platí převodem a má zaplacenou zálohovku (karta a dobírka nikdy);
 *   • není ze schválené nabídky: ta po zaplacení dostává rovnou fakturu
 *     „Děkujeme za platbu objednávky #…“ (src/nabidky-po-zaplaceni.js);
 *   • není stornovaná, vyřízená ani ve stavu platby kartou (Čeká na platbu,
 *     Platba se nezdařila) a má e-mail;
 *   • má zálohovku, kterou One SEIL zapsal jako zaplacenou po posledním
 *     zapnutí přepínače (zaplacenoOdSql v src/zaplaceni-zalohove.js: bez
 *     spárovaného příjmu jen s dnem platby ode dne zapnutí, úprava nebo
 *     odeslání staré ruční úhrady e-mailem potvrzení nepošle), s dnem
 *     platby nejvýš NEJSTARSI_DNI dní starým (platbaVOknuSql: den
 *     úhrady i každý spárovaný příjem, nikdy den spárování): nasazení ani
 *     zapnutí nerozešle e-maily ke starým objednávkám a dodatečně spárovaná,
 *     importovaná nebo k dávno zaplacené zálohovce jen přiřazená stará
 *     platba taky ne;
 *   • má zálohovku pokrytou platbami (pokrytiZalohove, rozdíl do 1 Kč, ruční
 *     stav bez pohybu = celá částka). Banka zálohovku „zaplatí“ při jakékoli
 *     částce se správným VS. S nedoplatkem e-mail neodejde a obsluha dostane
 *     jeden push. Doplatek se k zaplacené zálohovce sám nespáruje (banka
 *     páruje jen nezaplacené doklady, src/banka.js); až ho obsluha spáruje
 *     v Bance (v okně dne platby), e-mail odejde sám.
 *
 * ## Jednou a bez dvojího odeslání
 *
 * Deník potvrzeni_plateb má jeden řádek na objednávku. Odeslání drží
 * advisory lock na objednávku (ZAMEK_POTVRZENI) a pod ním podmínky i pokrytí
 * ověří znovu: dva kontejnery při nasazení ani ruční párování během stažení
 * z Fio nepošlou dva e-maily. Pád po přijetí zprávy Resendem kryje klíč
 * idempotence `potvrzeni-platby/<id objednávky>` (Resend ho drží 24 hodin),
 * proto je obsah e-mailu stálý.
 *
 * ## Chyby
 *
 * Neúspěšné odeslání se zkusí znovu po ODSTUP_MIN a 2 × ODSTUP_MIN minutách
 * (nejvýš MAX_POKUSU pokusů, opakování spustí další stažení z Fio). Trvalá
 * chyba (neúplná identita e-shopu, neplatná nebo chybějící adresa, data,
 * která Resend odmítne) končí hned. Po posledním neúspěchu dostane obsluha
 * jeden push a detail objednávky ukáže důvod (popisPotvrzeniPlatby).
 *
 * ## Varování předem
 *
 * Zpětná likvidace, okno Zlikvidovat bankou a Spárovat v Bance řeknou, že po
 * zaplacení nebo přiřazení pohybu může potvrzení odejít, touž podmínkou jako
 * odeslání (potvrzeniPlatbySql, potvrzeniPlatbyMozne,
 * potvrzeniPoPripojeniPohybu). Zpětná likvidace takový pár nechá
 * nezaškrtnutý, jako pár, po kterém se může podat balík.
 */

import { BrandIncompleteError, brandForShopId } from './brand.js';
import { castkaProZakaznika, sendPaymentReceivedEmail } from './email.js';
import { rozdelAdresy } from './fakturacni-email.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { sendPushToAll } from './push.js';
import { pokrytiZalohove, zaplacenoOdSql } from './zaplaceni-zalohove.js';

/** Platby se dnem platby staršími než tolik dní se nepotvrzují. */
export const NEJSTARSI_DNI = 7;

/** Pokusů o odeslání nejvýš; další jde po ODSTUP_MIN × počet dosavadních pokusů. */
export const MAX_POKUSU = 3;
export const ODSTUP_MIN = 15;

/** Nejvýš tolik pokusů o odeslání za jeden průchod (stažení z Fio drží příznak běhu). */
export const DAVKA = 20;

/** Druh záznamu v notification_log a typ push notifikace. */
export const UDALOST = 'potvrzeni_platby';

/**
 * První klíč advisory locku, jmenný prostor „potvrzení platby“ (52_001
 * vyřízení, 52_002 připomínka platby a poptávky, 52_003 e-mail po
 * objednávce a systém poptávek, 52_005 pletařky, 52_006 až 52_009 sklad).
 */
const ZAMEK_POTVRZENI = 52_004;

/** Klíč idempotence pro Resend: týž pro všechny pokusy k jedné objednávce. */
export const klicIdempotence = (orderId) => `potvrzeni-platby/${orderId}`;

// Jedna adresa (případně „Jméno <adresa>“) bez mezer a oddělovačů.
const ADRESA = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** První neplatná adresa z e-mailu objednávky, nebo null. */
function neplatnaAdresa(email) {
  const adresy = rozdelAdresy(email);
  if (!adresy.length) return '(prázdná)';
  return adresy.find((a) => !ADRESA.test((a.match(/<([^>]*)>/)?.[1] ?? a).trim())) ?? null;
}

// Chyby Resendu, které další pokus nespraví (neplatná data, ne výpadek).
const TRVALE_CHYBY_RESENDU = new Set([
  'validation_error', 'invalid_from_address', 'missing_required_field', 'invalid_parameter',
  'invalid_idempotency_key', 'invalid_idempotent_request',
]);

/**
 * Chyba, kterou opakování nespraví: neúplná identita e-shopu, adresa, která
 * nemůže existovat nebo chybí, odesílatel z domény SEILu, data odmítnutá
 * Resendem. Ostatní (výpadek, 429, 5xx) se zkouší znovu.
 */
export function jeTrvalaChyba(err) {
  if (!err) return false;
  if (err instanceof BrandIncompleteError || err.name === 'BrandIncompleteError' || err.trvala) return true;
  if (TRVALE_CHYBY_RESENDU.has(err.resendName)) return true;
  return /^(Adresa nemůže existovat|Chybí adresa příjemce|Zákaznický e-mail se pokusil odejít z firemní adresy)|nemá značku e-shopu/
    .test(String(err.message || ''));
}

/**
 * Nejstarší den platby, ke kterému potvrzení ještě odejde: NEJSTARSI_DNI dní
 * před pražským dnem `now`. Sdílí ho najdiKPotvrzeniPlatby (platbaVOknuSql)
 * a varování před likvidací (potvrzeniPlatbyMozne).
 */
export function nejstarsiDenPotvrzeni(now = new Date()) {
  return pridejDny(prazskeDatum(now), -NEJSTARSI_DNI);
}

/**
 * Platba zálohovky (alias i) je v okně NEJSTARSI_DNI: den úhrady
 * (paid_date) i každý k ní spárovaný příjem v její měně. Den úhrady je den
 * pohybu na účtu (zaplatDokladPohybem v src/banka.js), u ručního stavu den
 * z formuláře, nikdy den spárování. Pohyb přiřazený už zaplacené zálohovce
 * (zpětná likvidace, Zlikvidovat bankou, Spárovat v Bance) den úhrady
 * nemění: ruční úhrada zapsaná nedávno (formulář nabízí dnešek)
 * k penězům, které přišly dávno, by jinak po přiřazení starého pohybu
 * poslala potvrzení ke staré platbě. Totéž v JS: potvrzeniPlatbyMozne.
 */
function platbaVOknuSql(sql, now) {
  const od = nejstarsiDenPotvrzeni(now);
  return sql`(i.paid_date >= ${od}::date AND ${od}::date <= ALL(${dnyPrijmuSql(sql, 'i')}))`;
}

/**
 * Dny příjmů spárovaných k zálohovce (`alias` tabulky accounting_invoices)
 * v její měně jako pole date. Sdílí ho platbaVOknuSql a varování před
 * likvidací (potvrzeniPoPripojeniPohybu, návrh zpětné likvidace).
 */
export function dnyPrijmuSql(sql, alias = 'i') {
  const z = sql(alias);
  return sql`ARRAY(SELECT t.transaction_date FROM accounting_bank_transactions t
                    WHERE t.matched_invoice_id = ${z}.id AND t.type = 'credit'
                      AND t.currency = COALESCE(${z}.currency, 'CZK'))`;
}

/**
 * Část podmínky potvrzení, která nezávisí na platbě (aliasy o = shop_orders,
 * s = shops, e = potvrzeni_plateb přes LEFT JOIN): aktivní e-shop (jako
 * balík po zaplacení, objednavkaAutomatuSql) se zapnutým
 * přepínačem, převod (i QR) mimo storno, vyřízení a stavy platby kartou,
 * s e-mailem, mimo schválenou nabídku a potvrzení ještě neodešlo (chyba
 * s pokusy navíc se bere jako neodeslané). S `now` i odstup dalšího pokusu
 * po chybě (najdiKPotvrzeniPlatby), bez něj ne: varování před likvidací
 * (potvrzeniPlatbySql) neví, kdy přesně se pošle, jen že může.
 */
function objednavkaPotvrzeniSql(sql, now = null) {
  return sql`(
        s.active AND s.potvrzeni_platby AND s.potvrzeni_platby_od IS NOT NULL
    AND o.payment_method = 'Bankovní převod'
    AND o.status NOT IN ('Stornována', 'Vyřízena', 'Čeká na platbu', 'Platba se nezdařila')
    AND btrim(o.email) <> ''
    AND NOT EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id)
    AND (e.order_id IS NULL
         OR (e.stav = 'chyba' AND e.pokusu < ${MAX_POKUSU}
             ${now ? sql`AND e.posledni_pokus_at <= ${now}::timestamptz - make_interval(mins => (${ODSTUP_MIN}::int * e.pokusu)::int)` : sql``}))
  )`;
}

/**
 * Objednávky, kterým je čas potvrdit platbu (podmínky viz hlavička), i ty
 * s nedoplatkem: pokrytí se ověřuje až pod zámkem. Na objednávku jeden
 * řádek; z víc zálohovek rozhoduje zaplacená s posledním dnem platby.
 * Chybový záznam se vrací, až uplyne odstup od posledního pokusu. `orderId`
 * a `shopId` výběr zúží (háček s jednou objednávkou, kontrola pod zámkem,
 * testy ve sdílené databázi).
 */
export async function najdiKPotvrzeniPlatby(sql, { now = new Date(), orderId = null, shopId = null } = {}) {
  return sql`
    SELECT * FROM (
      SELECT DISTINCT ON (o.id)
             o.id AS order_id, o.order_number, btrim(o.email) AS email, o.shop_id,
             i.id AS proforma_id, i.number, i.total_amount, i.currency, i.paid_date,
             e.stav, e.pokusu
        FROM accounting_invoices i
        JOIN shop_orders o ON o.id = i.order_id
        JOIN shops s ON s.id = o.shop_id
        LEFT JOIN potvrzeni_plateb e ON e.order_id = o.id
       WHERE i.type = 'proforma' AND i.status = 'Zaplacena'
         AND ${objednavkaPotvrzeniSql(sql, now)}
         AND ${platbaVOknuSql(sql, now)}
         AND ${zaplacenoOdSql(sql, 'i', sql`s.potvrzeni_platby_od`)}
         ${orderId ? sql`AND o.id = ${String(orderId)}` : sql``}
         ${shopId ? sql`AND o.shop_id = ${shopId}` : sql``}
       ORDER BY o.id, i.paid_date DESC, i.created_at DESC, i.id DESC
    ) k
    ORDER BY k.paid_date, k.order_number, k.order_id`;
}

/**
 * Pošle potvrzení, až se zálohovka objednávky zaplatí pohybem nebo se k ní
 * pohyb přiřadí? Pro varování dřív, než se to stane: návrh zpětné likvidace
 * (src/zpetna-likvidace.js), okno Zlikvidovat bankou na detailu zálohovky
 * a Spárovat v Bance (potvrzeniPoPripojeniPohybu). Podmínka je táž jako
 * u odeslání (objednavkaPotvrzeniSql, nejstarsiDenPotvrzeni), stejně jako
 * u balíku po zaplacení (balikPoZaplaceniSql, balikPoZaplaceniMozny
 * v src/balik-po-zaplaceni.js). Zapsaná je taková platba vždy po zapnutí
 * přepínače: párování zapisuje matched_at teď, i u pohybu přiřazeného už
 * zaplacené zálohovce. Pokrytí zálohovky se nepočítá (nedoplatek návrh
 * hlásí rozdílem částky), proto „může“.
 *
 * SQL část (aliasy o, s = shops, e = potvrzeni_plateb přes LEFT JOIN) dává
 * potvrzeniPlatbySql. `dny` ('YYYY-MM-DD' nebo jejich pole) jsou dny, které
 * po likvidaci rozhodnou jako v platbaVOknuSql, všechny musí být v okně:
 * u nezaplacené zálohovky den pohybu (bude i dnem úhrady), u zaplacené její
 * den úhrady (přiřazení ho nemění) a den přiřazovaného pohybu, u obou
 * i dny už spárovaných příjmů (dnyPrijmuSql).
 */
export function potvrzeniPlatbySql(sql) {
  return objednavkaPotvrzeniSql(sql);
}

export function potvrzeniPlatbyMozne(objednavka, dny, now = new Date()) {
  const od = nejstarsiDenPotvrzeni(now);
  const seznam = [].concat(dny ?? []);
  return Boolean(objednavka) && seznam.length > 0 && seznam.every((den) => String(den ?? '') >= od);
}

/**
 * Zaplacené zálohovky z `invoiceIds`, kterým může přiřazení pohybu poslat
 * potvrzení platby (Set jejich id), pro okno Zlikvidovat bankou a Spárovat
 * v Bance jako balikPoPripojeniPohybu u balíku. Rozhoduje den úhrady
 * dokladu a dny už spárovaných příjmů; den pohybu, který obsluha vybere,
 * okno předem nezná, proto „může“ (starý pohyb potvrzení nepošle).
 */
export async function potvrzeniPoPripojeniPohybu(sql, invoiceIds, now = new Date()) {
  const ids = [...new Set([].concat(invoiceIds ?? []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const radky = await sql`
    SELECT i.id, i.paid_date::text AS den, COALESCE(${potvrzeniPlatbySql(sql)}, FALSE) AS objednavka,
           ${dnyPrijmuSql(sql, 'i')}::text[] AS pohyby
      FROM accounting_invoices i
      JOIN shop_orders o ON o.id = i.order_id
      JOIN shops s ON s.id = o.shop_id
      LEFT JOIN potvrzeni_plateb e ON e.order_id = o.id
     WHERE i.id = ANY(${ids}) AND i.type = 'proforma' AND i.status = 'Zaplacena'`;
  return new Set(radky.filter((x) => potvrzeniPlatbyMozne(x.objednavka, [x.den, ...x.pohyby], now)).map((x) => x.id));
}

/**
 * Všechno, co e-mail potřebuje, bez odeslání a bez zápisu: sdílí ho odeslání
 * i náhled (scripts/nahled-potvrzeni-platby.js), ať náhled ukazuje přesně to,
 * co dostane zákazník. Den platby je poslední příchozí platba spárovaná
 * k zálohovce v její měně (doplatek), bez ní den úhrady zálohovky (ruční
 * stav). Obsah je stálý, žádné „teď“: opakovaný pokus nese týž klíč
 * idempotence. Neúplná identita e-shopu vyhodí BrandIncompleteError.
 */
export async function pripravPotvrzeniPlatby(sql, orderId, proformaId) {
  const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${String(orderId)}`;
  if (!order) throw new Error(`Objednávka ${orderId} neexistuje`);
  const [proforma] = await sql`
    SELECT * FROM accounting_invoices WHERE id = ${proformaId} AND type = 'proforma' AND order_id = ${order.id}`;
  if (!proforma) throw new Error(`Objednávka #${order.order_number} nemá zálohovou fakturu ${proformaId}`);
  const items = await sql`SELECT name, quantity, price FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`;
  const [platba] = await sql`
    SELECT MAX(transaction_date) AS den FROM accounting_bank_transactions
     WHERE matched_invoice_id = ${proforma.id} AND type = 'credit' AND currency = ${proforma.currency || 'CZK'}`;
  const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const brand = await brandForShopId(order.shop_id);
  return {
    brand, issuer: issuer || {}, order, items, proforma,
    denPlatby: jenDatum(platba?.den) ?? jenDatum(proforma.paid_date),
    email: String(order.email ?? '').trim(),
  };
}

/** Záznam push notifikace v notification_log, jen poprvé: true = poslat. */
async function zapisOznameni(tx, klic, text) {
  const [uz] = await tx`SELECT 1 FROM notification_log WHERE event_type = ${UDALOST} AND event_key = ${klic} LIMIT 1`;
  if (uz) return false;
  await tx`INSERT INTO notification_log (event_type, event_key, message) VALUES (${UDALOST}, ${klic}, ${text.slice(0, 500)})`;
  return true;
}

/**
 * Pošle potvrzení k jedné objednávce. Pod zámkem objednávky znovu ověří, že
 * je pořád na řadě (mezitím ho mohl poslat druhý kontejner) a že platby
 * zálohovku pokryly. Výsledek zapíše do potvrzeni_plateb v téže transakci,
 * takže druhý čekající na zámku ho už vidí. Push (nedoplatek, poslední
 * neúspěch) se zapíše do notification_log taky pod zámkem a odejde až po
 * transakci, jednou na objednávku a důvod.
 *
 * Vrací { vysledek: 'odeslano' | 'chyba' | 'nizsi' | 'preskoceno', chyba?,
 * posledni?, zaplaceno?, castka?, oznameni? }.
 */
export async function odesliPotvrzeniPlatby(sql, kandidat, {
  now = new Date(), odeslat = sendPaymentReceivedEmail, priprav = pripravPotvrzeniPlatby,
} = {}) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK_POTVRZENI}, hashtext(${String(kandidat.order_id)}))`;
    const [k] = await najdiKPotvrzeniPlatby(tx, { now, orderId: kandidat.order_id });
    if (!k) return { vysledek: 'preskoceno' };

    const mena = k.currency || 'CZK';
    const pokryti = await pokrytiZalohove(tx, { id: k.proforma_id, total_amount: k.total_amount, currency: mena });
    if (!pokryti.pokryto) {
      // Doplatek banka k zaplacené zálohovce sama nespáruje (najdiDokladKPlatbe
      // bere jen nezaplacené doklady): push říká, že ho musí spárovat obsluha.
      const doDne = ceskeDatum(pridejDny(jenDatum(k.paid_date), NEJSTARSI_DNI));
      const text = `#${k.order_number}: platby pokryly ${castkaProZakaznika(pokryti.zaplaceno, mena)} z ${castkaProZakaznika(pokryti.castka, mena)}. `
        + `Potvrzení platby zákazníkovi neodešlo, odejde samo, až doplatek spárujete v Bance (nejpozději ${doDne}).`;
      const oznamit = await zapisOznameni(tx, `nizsi:${k.order_id}`, text);
      return {
        vysledek: 'nizsi', zaplaceno: pokryti.zaplaceno, castka: pokryti.castka,
        oznameni: oznamit ? { title: 'Platba nepokryla zálohovou fakturu', body: text } : null,
      };
    }

    const pokus = Number(k.pokusu ?? 0) + 1;
    const zapis = (stav, { pokusu = pokus, chyba = '', resendId = '' } = {}) => tx`
      INSERT INTO potvrzeni_plateb (order_id, shop_id, proforma_id, email, stav, pokusu, chyba, resend_id, posledni_pokus_at, odeslano_at)
      VALUES (${k.order_id}, ${k.shop_id}, ${k.proforma_id}, ${k.email}, ${stav}, ${pokusu}, ${String(chyba).slice(0, 500)},
              ${resendId}, ${now}, ${stav === 'odeslano' ? now : null})
      ON CONFLICT (order_id) DO UPDATE SET
        proforma_id = EXCLUDED.proforma_id, email = EXCLUDED.email, stav = EXCLUDED.stav, pokusu = EXCLUDED.pokusu,
        chyba = EXCLUDED.chyba, resend_id = EXCLUDED.resend_id, posledni_pokus_at = EXCLUDED.posledni_pokus_at,
        odeslano_at = EXCLUDED.odeslano_at`;

    try {
      const spatna = neplatnaAdresa(k.email);
      if (spatna) throw Object.assign(new Error(`Neplatná adresa zákazníka: ${spatna}`), { trvala: true });
      // Příprava ve vlastním savepointu: chyba dotazu nesmí shodit transakci,
      // která pak zapisuje výsledek.
      const zprava = await tx.savepoint((sp) => priprav(sp, k.order_id, k.proforma_id));
      const odpoved = await odeslat({ ...zprava, idempotencyKey: klicIdempotence(k.order_id) });
      await zapis('odeslano', { resendId: String(odpoved?.resendId ?? '') });
      return { vysledek: 'odeslano' };
    } catch (err) {
      const chyba = err?.message || 'neznámá chyba';
      const pokusu = jeTrvalaChyba(err) ? MAX_POKUSU : Math.min(pokus, MAX_POKUSU);
      await zapis('chyba', { pokusu, chyba });
      const posledni = pokusu >= MAX_POKUSU;
      const text = `#${k.order_number}: ${chyba}`;
      const oznamit = posledni && await zapisOznameni(tx, `chyba:${k.order_id}`, text);
      return {
        vysledek: 'chyba', chyba, posledni,
        oznameni: oznamit ? { title: 'Potvrzení platby neodešlo', body: text } : null,
      };
    }
  });
}

/**
 * Projde objednávky k potvrzení (s `orderId` jen tu jednu) a pošle e-maily,
 * nejvýš DAVKA pokusů. Push obsluze e-shopu (bez jména zákazníka) při
 * nedoplatku a po posledním neúspěchu. Závislosti jdou podstrčit v testech.
 * Vrací pole { orderId, orderNumber, vysledek, chyba? }.
 */
export async function potvrdPlatby(sql, log, {
  orderId = null, shopId = null, now = new Date(),
  odeslat = sendPaymentReceivedEmail, priprav = pripravPotvrzeniPlatby, notify = sendPushToAll,
} = {}) {
  const kandidati = await najdiKPotvrzeniPlatby(sql, { now, orderId, shopId });
  const vysledky = [];
  let pokusu = 0;
  for (const k of kandidati) {
    if (pokusu >= DAVKA) break;
    const zaklad = { orderId: k.order_id, orderNumber: k.order_number };
    let v;
    try {
      v = await odesliPotvrzeniPlatby(sql, k, { now, odeslat, priprav });
    } catch (err) {
      log?.error?.({ err, orderId: k.order_id }, 'Potvrzení přijaté platby se nepodařilo zpracovat');
      vysledky.push({ ...zaklad, vysledek: 'chyba', chyba: err?.message || 'neznámá chyba' });
      continue;
    }
    if (v.vysledek === 'odeslano' || v.vysledek === 'chyba') pokusu += 1;
    if (v.vysledek === 'odeslano') log?.info?.({ order: k.order_number }, 'Potvrzení přijaté platby odesláno');
    if (v.vysledek === 'chyba') {
      log?.[v.posledni ? 'error' : 'warn']?.({ order: k.order_number, chyba: v.chyba, posledni: v.posledni }, 'Potvrzení přijaté platby neodešlo');
    }
    if (v.oznameni) {
      try {
        await notify({ ...v.oznameni, url: `/ucetnictvi/objednavky/${encodeURIComponent(k.order_id)}` }, UDALOST, { shopId: k.shop_id });
      } catch (err) {
        log?.warn?.({ err, orderId: k.order_id }, 'Push o potvrzení platby neodešel');
      }
    }
    vysledky.push({ ...zaklad, vysledek: v.vysledek, ...(v.chyba ? { chyba: v.chyba } : {}) });
  }
  return vysledky;
}

/**
 * Bezpečné volání z háčku po zaplacení: chyba jde jen do logu, párování ani
 * ostatní kroky po zaplacení nezastaví.
 */
export async function potvrdPlatbyBezChyby(sql, log, opts = {}) {
  try {
    return await potvrdPlatby(sql, log, opts);
  } catch (err) {
    log?.error?.({ err, orderId: opts.orderId ?? null }, 'Potvrzení přijatých plateb selhalo');
    return [];
  }
}

/**
 * Záznam potvrzení k objednávce pro detail, nebo null. U chyby, po které
 * ještě zbývá pokus, navíc `zkusiSe`, jestli další pokus opravdu přijde:
 * false, když objednávka podmínku odeslání už nesplní (Vyřízená,
 * Stornovaná, vypnutý přepínač e-shopu, platba v době dalšího pokusu mimo
 * okno NEJSTARSI_DNI), null u zálohovky, která teď zaplacená není
 * (rozhodne až nová úhrada), jinak true. Podmínka je táž jako u odeslání
 * (objednavkaPotvrzeniSql, platbaVOknuSql, zaplacenoOdSql); další pokus
 * přijde nejdřív po odstupu od posledního (ODSTUP_MIN × pokusů).
 */
export async function nactiPotvrzeniPlatby(sql, orderId, { now = new Date() } = {}) {
  if (!orderId) return null;
  const [r] = await sql`
    SELECT stav, email, pokusu, chyba, resend_id, odeslano_at, posledni_pokus_at
      FROM potvrzeni_plateb WHERE order_id = ${String(orderId)}`;
  if (!r) return null;
  if (r.stav !== 'chyba' || Number(r.pokusu) >= MAX_POKUSU) return r;
  const poOdstupu = r.posledni_pokus_at
    ? new Date(new Date(r.posledni_pokus_at).getTime() + ODSTUP_MIN * Number(r.pokusu) * 60_000)
    : now;
  const dalsi = poOdstupu > now ? poOdstupu : now;
  const [d] = await sql`
    SELECT COALESCE(${objednavkaPotvrzeniSql(sql)}, FALSE) AS objednavka,
           (SELECT bool_or(COALESCE(${platbaVOknuSql(sql, dalsi)} AND ${zaplacenoOdSql(sql, 'i', sql`s.potvrzeni_platby_od`)}, FALSE))
              FROM accounting_invoices i
             WHERE i.order_id = o.id AND i.type = 'proforma' AND i.status = 'Zaplacena') AS platba
      FROM shop_orders o
      JOIN shops s ON s.id = o.shop_id
      LEFT JOIN potvrzeni_plateb e ON e.order_id = o.id
     WHERE o.id = ${String(orderId)}`;
  const zkusiSe = !d?.objednavka ? false : d.platba === null ? null : Boolean(d.platba);
  return { ...r, zkusiSe };
}

/**
 * Řádek o potvrzení platby pro detail objednávky, nebo null. `potvrzeni` je
 * záznam z nactiPotvrzeniPlatby. Objednávka z nabídky, karta a dobírka
 * potvrzení nedostávají.
 *
 * `zaplaceno`: zálohová je teď Zaplacená. Po zrušeném spárování platby se
 * vrací na Nezaplacenou (poZruseniParovani v src/nabidky-po-zaplaceni.js),
 * záznam potvrzení ale zůstává: řádek pak nesmí vypadat, že je zaplaceno,
 * a opakování po chybě čeká na novou úhradu (najdiKPotvrzeniPlatby bere
 * jen zaplacenou zálohovou).
 *
 * „Zkusí se znovu“ řádek slibuje, jen když další pokus opravdu přijde
 * (`potvrzeni.zkusiSe` z nactiPotvrzeniPlatby není false). Vyřízená nebo
 * Stornovaná objednávka, vypnutý přepínač a platba mimo okno dostanou
 * konečnou větu jako po posledním pokusu.
 */
export function popisPotvrzeniPlatby({ order, potvrzeni, zNabidky = false, zaplaceno = true } = {}) {
  if (!potvrzeni || zNabidky || order?.payment_method !== 'Bankovní převod') return null;
  if (potvrzeni.stav === 'odeslano') {
    const den = ceskeDatum(prazskeDatum(potvrzeni.odeslano_at ?? potvrzeni.posledni_pokus_at));
    if (!zaplaceno) {
      return { ton: 'varovani', text: `Potvrzení platby odesláno ${den} na ${potvrzeni.email}, zálohová faktura ale teď zaplacená není.` };
    }
    return { ton: 'ok', text: `Potvrzení platby odesláno ${den} na ${potvrzeni.email}.` };
  }
  const chyba = String(potvrzeni.chyba || 'neznámá chyba').replace(/\.\s*$/, '');
  if (Number(potvrzeni.pokusu) < MAX_POKUSU && potvrzeni.zkusiSe !== false) {
    if (!zaplaceno) {
      return { ton: 'varovani', text: `Potvrzení platby zatím neodešlo (${chyba}). Zálohová faktura teď zaplacená není, znovu se zkusí až po její úhradě.` };
    }
    return { ton: 'varovani', text: `Potvrzení platby zatím neodešlo (${chyba}), zkusí se znovu.` };
  }
  return { ton: 'chyba', text: `Potvrzení platby neodešlo: ${chyba}. Samo se už nepošle.` };
}
