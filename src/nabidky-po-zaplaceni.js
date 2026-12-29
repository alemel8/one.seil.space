// Co se děje po zaplacení zálohovky k objednávce: u objednávky ze schválené
// nabídky faktura a odpis skladu, u běžné objednávky převodem potvrzení
// platby zákazníkovi (bod 3 níž).
// Jeden vstup pro všechny cesty, kterými se zálohovka stane zaplacenou:
//
//   - konec každého stažení z Fio (src/fio-banka.js), pro všechny
//     objednávky: záchranná síť i pro přímý UPDATE skriptu CSV výpisů,
//     nejpozději do 10 minut;
//   - webhook banky po uložení pohybů (src/routes/accounting.js);
//   - ruční spárování pohybu a ruční stav Zaplacena na detailu zálohovky
//     (jen ta objednávka).
//
// Volá se vždy až po commitu párování, nikdy v jeho transakci: e-mail by
// jinak odešel i při rollbacku.
//
// Po zaplacení:
//   1. konečná faktura (vystavFakturuPoZaplaceni v src/vyrizeni-objednavky.js),
//      datum plnění = den platby;
//   2. žádost na web e-shopu o odpis skladu (vyzadejOdpisSkladu), jen
//      u e-shopu se zapnutým přepínačem Zakázky z nabídky
//      (shop_poptavky.zakazky_z_nabidky). Web odepíše zboží jako u své
//      objednávky a pošle „Objednat u dodavatele“, každou objednávku jen
//      jednou, opakovaný požadavek nic nezdvojí. Úspěch zapíše
//      nabidky.sklad_vyzadan_at. U dobírky se odpis žádá hned po schválení
//      (src/nabidky-objednavka.js), další běhy tady jsou jen nový pokus;
//   3. e-mail zákazníkovi „Platbu za objednávku #… jsme přijali“
//      (potvrdPlatbyBezChyby v src/potvrzeni-platby.js): běžná objednávka
//      převodem nebo QR platbou u e-shopu se zapnutým přepínačem
//      shops.potvrzeni_platby, jen platby zapsané po zapnutí. Objednávky
//      z nabídek ne, ty mají fakturu z bodu 1. Vlastní try/catch, chyba
//      nezastaví ostatní body ani naopak;
//   4. balík Zásilkovny po zaplacení převodem (podejBalikyPoZaplaceni
//      v src/balik-po-zaplaceni.js) pro všechny objednávky e-shopů se
//      zapnutým přepínačem, ne jen z nabídek; samostatný krok v
//      poZaplaceniBezChyby (balikyPoZaplaceni), až po faktuře a potvrzení
//      platby, ať e-mail zákazníkovi na web e-shopu nečeká;
//   5. zakázka pletařky (zpracujZakazky v src/pletarky-postup.js), jen
//      u e-shopu s výrobními kroky: vybraná dostane závazné potvrzení, nebo
//      zprávu, co k němu ještě chybí. Až nakonec, sama nikdy nevyhodí. Hned jen
//      u jedné objednávky (ruční spárování a stav), po stažení z Fio
//      a z webhooku ji do 5 minut vyřídí plánovač (tikZakazek
//      v src/pletarky-rozeslani.js), ať banka nečeká na poštu.
//
// Když platby nepokryjí zálohovku, faktura nevznikne a objednávka nejde do
// skladu (podminka v src/expedice.js hlídá zaplaceno_at). Obsluha dostane
// push a buď spáruje doplatek, nebo na nabídce přijme nižší platbu
// (prijmoutNizsi). Chyba nezastaví párování ani ostatní objednávky: důvod
// jde do historie nabídky, jen když se změnil text, obsluha dostane jeden
// push na objednávku a druh problému a další běh to zkusí znovu. Po 10 dnech
// upozorní i hlídání lhůty daňového dokladu (src/healthcheck-worker.js).

import { sendPushToAll } from './push.js';
import { brandForShopId } from './brand.js';
import { PSEUDO_SKU, pozadejEshopOOdpisSkladu } from './expedice.js';
import { zapisUdalostNabidky } from './nabidky.js';
import { podZamkemObjednavky, vystavFakturuPoZaplaceni } from './vyrizeni-objednavky.js';
import { podejBalikyNaPozadi, podejBalikyPoZaplaceni } from './balik-po-zaplaceni.js';
import { potvrdPlatbyBezChyby } from './potvrzeni-platby.js';
import { pushObsluze } from './pletarky-rozeslani.js';
import { zpracujZakazky } from './pletarky-postup.js';

const kc = (n) => `${Number(n || 0).toLocaleString('cs-CZ')} Kč`;

/** Druh záznamu v notification_log: jeden push na objednávku a druh problému. */
const UDALOST_PUSH = 'nabidka_po_zaplaceni';

/** Čeho se problém týká, do nadpisu push notifikace. */
const TEMA_PROBLEMU = { __proto__: null, odpis: 'odpis skladu' };

/**
 * Objednávky ze schválených nabídek bez zaplaceno_at, jejichž poslední
 * nestornovaná zálohovka je Zaplacena. Bere jen nabidky.shop_order_id, tedy
 * objednávky vzniklé schválením nabídky; starší objednávky z poptávek
 * fakturuje dál vyřízení.
 */
export async function objednavkyKFakturePoZaplaceni(sql, { orderId = null } = {}) {
  return sql`
    SELECT n.id AS nabidka_id, n.cislo, n.shop_order_id
      FROM nabidky n
      JOIN LATERAL (
        SELECT status FROM accounting_invoices
         WHERE order_id = n.shop_order_id AND type = 'proforma' AND status <> 'Storno'
         ORDER BY created_at DESC, id DESC LIMIT 1
      ) z ON TRUE
     WHERE n.stav = 'schvalena' AND n.shop_order_id IS NOT NULL AND n.zaplaceno_at IS NULL
       AND z.status = 'Zaplacena'
       ${orderId ? sql`AND n.shop_order_id = ${String(orderId)}` : sql``}
     ORDER BY n.rozhodnuto_at NULLS LAST, n.id
  `;
}

/**
 * Problém k nabídce: do historie jen při změně textu, push jednou na
 * objednávku a druh. Sám nikdy nevyhodí (párování nesmí spadnout).
 */
async function ohlasProblem(sql, log, notify, { nabidkaId, orderId, orderNumber, druh, text }) {
  try {
    // Faktura a odpis skladu mají každý svou poslední hlášku, ať se
    // střídavé problémy nezapisují při každém běhu znovu.
    const odpis = druh === 'odpis';
    const [posledni] = await sql`
      SELECT text FROM nabidky_udalosti
       WHERE nabidka_id = ${nabidkaId} AND druh = 'upozorneni' AND detail->>'poZaplaceni' = 'true'
         AND (detail->>'druh' = 'odpis') = ${odpis}
       ORDER BY created_at DESC, id DESC LIMIT 1`;
    if (posledni?.text !== text) {
      await zapisUdalostNabidky(sql, nabidkaId, 'upozorneni', text, { poZaplaceni: true, druh, orderId });
    }
    const klic = `${orderId}:${druh}`;
    const [uz] = await sql`SELECT 1 FROM notification_log WHERE event_type = ${UDALOST_PUSH} AND event_key = ${klic} LIMIT 1`;
    if (uz) return;
    await sql`INSERT INTO notification_log (event_type, event_key, message) VALUES (${UDALOST_PUSH}, ${klic}, ${text.slice(0, 500)})`;
    const tema = TEMA_PROBLEMU[druh] ?? 'faktura po zaplacení';
    await notify({
      title: orderNumber ? `Objednávka #${orderNumber} z nabídky: ${tema}` : `Objednávka z nabídky: ${tema}`,
      body: text,
      url: `/ucetnictvi/vydane-nabidky/${encodeURIComponent(nabidkaId)}#navazane`,
    }, 'expedice');
  } catch (err) {
    log?.warn?.({ err, nabidka: nabidkaId, orderId }, 'Problém po zaplacení zálohovky se nepodařilo ohlásit');
  }
}

/**
 * Objednávky ze schválených nabídek, u kterých se má vyžádat odpis skladu:
 * e-shop se zapnutým přepínačem Zakázky z nabídky, odpis ještě nepotvrzený
 * (sklad_vyzadan_at), objednávka nestornovaná, zaplacená (zaplaceno_at:
 * platby pokryly zálohovku, nebo obsluha přijala nižší platbu) nebo na
 * dobírku, a aspoň jeden řádek se SKU zboží (práce a doprava se
 * neodepisují). Nedoplacená objednávka tak neodepíše nic.
 */
export async function objednavkyKOdpisuSkladu(sql, { orderId = null } = {}) {
  return sql`
    SELECT n.id AS nabidka_id, n.cislo, o.id AS order_id, o.order_number, o.email, o.shop_id
      FROM nabidky n
      JOIN shop_orders o ON o.id = n.shop_order_id
      JOIN shop_poptavky sp ON sp.shop_id = o.shop_id AND sp.zakazky_z_nabidky
     WHERE n.stav = 'schvalena' AND n.sklad_vyzadan_at IS NULL
       AND o.status <> 'Stornována'
       AND (n.zaplaceno_at IS NOT NULL OR o.payment_method = 'Dobírka')
       AND EXISTS (SELECT 1 FROM shop_order_items i
                    WHERE i.order_id = o.id AND btrim(i.sku) <> ''
                      AND upper(btrim(i.sku)) <> ALL(${PSEUDO_SKU}::text[]))
       ${orderId ? sql`AND o.id = ${String(orderId)}` : sql``}
     ORDER BY n.rozhodnuto_at NULLS LAST, n.id
  `;
}

/**
 * Požádá web e-shopu o odpis skladu u objednávek z objednavkyKOdpisuSkladu
 * (s `orderId` jen u té jedné). Úspěch zapíše sklad_vyzadan_at a událost,
 * chyba jde do historie (jen při změně textu) a obsluha dostane jeden push.
 * Další běh to zkusí znovu. Volání webu běží mimo transakci; souběžné běhy
 * nevadí, web odepisuje každou objednávku jen jednou. Sám nikdy nevyhodí.
 *
 * `pozadej` a `znacka` jdou podstrčit v testech. Vrací pole
 * { orderId, nabidkaId, vysledek: 'odepsano' | 'chyba', chyba? }.
 */
export async function vyzadejOdpisSkladu(sql, log, {
  orderId = null, uzivatelId = null, notify = sendPushToAll,
  pozadej = pozadejEshopOOdpisSkladu, znacka = brandForShopId,
} = {}) {
  let kandidati;
  try {
    kandidati = await objednavkyKOdpisuSkladu(sql, { orderId });
  } catch (err) {
    log?.error?.({ err, orderId }, 'Objednávky k odpisu skladu se nepodařilo načíst');
    return [];
  }
  const vysledky = [];
  for (const k of kandidati) {
    const zaklad = { orderId: k.order_id, nabidkaId: k.nabidka_id };
    let chyba;
    try {
      const brand = await znacka(k.shop_id);
      const r = await pozadej(log, brand, { shop_id: k.shop_id, order_number: k.order_number, email: k.email });
      if (r.ok) {
        const [zapsano] = await sql`
          UPDATE nabidky SET sklad_vyzadan_at = NOW() WHERE id = ${k.nabidka_id} AND sklad_vyzadan_at IS NULL RETURNING id`;
        if (zapsano) {
          await zapisUdalostNabidky(sql, k.nabidka_id, 'objednavka',
            r.uzOdepsano
              ? `Web e-shopu potvrdil, že sklad k objednávce #${k.order_number} už byl odepsaný.`
              : `Web e-shopu odepsal sklad k objednávce #${k.order_number} (co ve skladu chybí, hlásí e-mailem „Objednat u dodavatele“).`,
            { orderId: k.order_id, odpisSkladu: true, uzOdepsano: Boolean(r.uzOdepsano) }, uzivatelId);
        }
        log?.info?.({ nabidka: k.nabidka_id, orderId: k.order_id }, 'odpis skladu u e-shopu vyžádán');
        vysledky.push({ ...zaklad, vysledek: 'odepsano' });
        continue;
      }
      chyba = r.error || 'neznámá chyba';
    } catch (err) {
      chyba = err?.message || 'neznámá chyba';
      log?.error?.({ err, orderId: k.order_id, nabidka: k.nabidka_id }, 'Odpis skladu se nepodařilo vyžádat');
    }
    await ohlasProblem(sql, log, notify, {
      ...zaklad, orderNumber: k.order_number, druh: 'odpis',
      text: `Žádost o odpis skladu na webu e-shopu se nepovedla: ${chyba}. Další pokus proběhne při příštím stažení z banky.`,
    });
    vysledky.push({ ...zaklad, vysledek: 'chyba', chyba });
  }
  return vysledky;
}

/**
 * Projde zaplacené zálohovky objednávek z nabídek (s `orderId` jen tu jednu)
 * a vystaví konečné faktury. `prijmoutNizsi` (tlačítko na nabídce) vystaví
 * fakturu i z nižší platby. Pak vyžádá odpis skladu (vyzadejOdpisSkladu,
 * volby `pozadejOdpis`, `znacka`). Vrací pole faktur { orderId, nabidkaId,
 * vysledek, … }.
 */
export async function zpracujZaplaceneNabidky(sql, log, {
  orderId = null, prijmoutNizsi = false, uzivatelId = null, now = new Date(),
  notify = sendPushToAll, odesliFakturu, pozadejOdpis, znacka,
} = {}) {
  const kandidati = await objednavkyKFakturePoZaplaceni(sql, { orderId });
  const vysledky = [];
  for (const k of kandidati) {
    const zaklad = { orderId: k.shop_order_id, nabidkaId: k.nabidka_id };
    try {
      const v = await vystavFakturuPoZaplaceni(sql, log, {
        orderId: k.shop_order_id, prijmoutNizsi, uzivatelId, now, ...(odesliFakturu ? { odesliFakturu } : {}),
      });
      const orderNumber = v.order?.order_number ?? null;
      if (v.vysledek === 'nizsi') {
        await ohlasProblem(sql, log, notify, {
          ...zaklad, orderNumber, druh: 'nizsi',
          text: `Platby pokryly ${kc(v.zaplaceno)} z ${kc(v.castka)} zálohové faktury ${v.proforma.number}. Faktura nevznikla a objednávka nejde do skladu: spárujte doplatek, nebo přijměte nižší platbu.`,
        });
      } else if (v.vysledek === 'stornovana') {
        await ohlasProblem(sql, log, notify, {
          ...zaklad, orderNumber, druh: 'storno',
          text: `Objednávka #${orderNumber} je stornovaná, ale zálohová faktura ${v.proforma.number} je zaplacená. Konečná faktura se nevystaví: platbu zákazníkovi vraťte, nebo objednávku obnovte.`,
        });
      } else if (v.vysledek === 'vystavena' && v.email === 'chyba') {
        await ohlasProblem(sql, log, notify, { ...zaklad, orderNumber, druh: 'email', text: `${v.chyba}. Pošlete ji z detailu faktury.` });
      } else if (v.vysledek === 'vystavena' && v.email === 'bez-adresy') {
        await ohlasProblem(sql, log, notify, {
          ...zaklad, orderNumber, druh: 'email',
          text: `Faktura ${v.faktura.number} je vystavená, ale objednávka nemá e-mail zákazníka. Pošlete ji ručně.`,
        });
      }
      vysledky.push({ ...zaklad, vysledek: v.vysledek, fakturaId: v.faktura?.id ?? null, email: v.email ?? null });
    } catch (err) {
      log?.error?.({ err, orderId: k.shop_order_id, nabidka: k.nabidka_id }, 'Fakturu po zaplacení zálohovky se nepodařilo vystavit');
      await ohlasProblem(sql, log, notify, {
        ...zaklad, orderNumber: null, druh: 'chyba',
        text: `Fakturu po zaplacení zálohové faktury se nepodařilo vystavit: ${err.message}. Další pokus proběhne při příštím stažení z banky.`,
      });
      vysledky.push({ ...zaklad, vysledek: 'chyba', chyba: err.message });
    }
  }
  // Odpis skladu až po faktuře: zaplaceno_at z ní je podmínkou odpisu převodu.
  await vyzadejOdpisSkladu(sql, log, {
    orderId, uzivatelId, notify, ...(pozadejOdpis ? { pozadej: pozadejOdpis } : {}), ...(znacka ? { znacka } : {}),
  });
  return vysledky;
}

/**
 * Zrušené párování pohybu se zálohovkou objednávky (rozhodnutí majitele
 * 16. 12. 2026): když k zálohovce nezůstal spárovaný žádný pohyb a objednávka
 * ještě nemá konečnou fakturu (vydanou, ne stornovanou), vrátí ji na
 * Nezaplacena. Zaplacená zálohovka bez pohybu by jinak platila jako ruční
 * úhrada celé částky (pokrytiZalohove): automat po zaplacení by podal
 * balík, expedice ji poslala do skladu a u objednávky z nabídky by vznikla
 * faktura, kterou nikdo nezaplatil. U objednávky ze schválené nabídky platí
 * dál i zaplaceno_at (konečná faktura z ní ještě nevznikla) a vrácení se
 * zapíše do její historie. Zálohovky bez objednávky (B2B) a ostatní doklady
 * zrušení párování nemění. Pod zámkem objednávky, takže se nepotká
 * s vystavováním faktury ani vyřízením. Vrací true, když zálohovku vrátil;
 * chyba jde jen do logu. Pohyb se k ní sám znovu nespáruje: routa zrušení
 * mu zapíše matched_by a dodatečné párování po stažení z Fio ho přeskočí
 * (sparujNezlikvidovane v src/banka.js).
 */
export async function poZruseniParovani(sql, log, invoiceId, { uzivatelId = null } = {}) {
  try {
    const [z] = await sql`
      SELECT i.id, i.number, i.order_id
        FROM accounting_invoices i
       WHERE i.id = ${invoiceId} AND i.type = 'proforma' AND i.status = 'Zaplacena' AND i.order_id IS NOT NULL`;
    if (!z) return false;
    return await podZamkemObjednavky(sql, z.order_id, async (tx) => {
      const [n] = await tx`SELECT id, stav, zaplaceno_at FROM nabidky WHERE shop_order_id = ${z.order_id} LIMIT 1`;
      if (n && (n.stav !== 'schvalena' || n.zaplaceno_at)) return false;
      const [faktura] = await tx`
        SELECT 1 FROM accounting_invoices
         WHERE order_id = ${z.order_id} AND type = 'issued' AND status <> 'Storno' LIMIT 1`;
      if (faktura) return false;
      const [zbyva] = await tx`SELECT 1 FROM accounting_bank_transactions WHERE matched_invoice_id = ${z.id} LIMIT 1`;
      if (zbyva) return false;
      const zmena = await tx`
        UPDATE accounting_invoices SET status = 'Nezaplacena', paid_date = NULL, bank_transaction_id = NULL, modified_at = NOW()
         WHERE id = ${z.id} AND status = 'Zaplacena'`;
      if (!zmena.count) return false;
      if (n) {
        await zapisUdalostNabidky(tx, n.id, 'platba',
          `Párování platby se zálohovou fakturou ${z.number} bylo zrušeno a jiná platba k ní spárovaná není: zálohová faktura je zase nezaplacená.`,
          { proformaId: z.id, zrusenoParovani: true }, uzivatelId);
      }
      log?.info?.({ invoiceId: z.id, orderId: z.order_id, nabidka: n?.id ?? null }, 'Zálohovka po zrušení párování zase nezaplacená');
      return true;
    });
  } catch (err) {
    log?.error?.({ err, invoiceId }, 'Zálohovku po zrušení párování se nepodařilo vrátit na nezaplacenou');
    return false;
  }
}

/**
 * Bezpečné volání z míst, kde zálohovka mohla zaplacenou právě stát
 * (párování, ruční stav, stažení z banky): chyba jde jen do logu. Vrací pole
 * faktur ze zpracujZaplaceneNabidky. Další kroky: potvrzení platby (s `now`
 * volajícího, `odeslatPotvrzeni` podstrčí odeslání v testech), balík po
 * zaplacení (balikyPoZaplaceni, volby `baliky`, `nowBaliku`, `pozadejBalik`
 * viz tam; `now` balík nebere) a zakázka pletařky (zakazkyPoZaplaceni).
 */
export async function poZaplaceniBezChyby(sql, log, opts = {}) {
  let faktury = [];
  try {
    faktury = await zpracujZaplaceneNabidky(sql, log, opts);
  } catch (err) {
    log?.error?.({ err, orderId: opts.orderId ?? null }, 'Zpracování zaplacených nabídek selhalo');
  }
  // Potvrzení přijaté platby zákazníkovi (bod 3 v hlavičce), nezávisle na nabídkách.
  try {
    await potvrdPlatbyBezChyby(sql, log, {
      orderId: opts.orderId ?? null, now: opts.now, notify: opts.notify, odeslat: opts.odeslatPotvrzeni,
    });
  } catch (err) {
    log?.error?.({ err, orderId: opts.orderId ?? null }, 'Potvrzení přijaté platby selhalo');
  }
  // Balík Zásilkovny po zaplacení (bod 4), až po faktuře a potvrzení platby.
  await balikyPoZaplaceni(sql, log, opts);
  // Závazné potvrzení pletařce (bod 5): zaplaceno_at zapsala faktura výš.
  await zakazkyPoZaplaceni(sql, log, opts);
  return faktury;
}

/**
 * Balík Zásilkovny po zaplacení převodem (src/balik-po-zaplaceni.js), až po
 * faktuře: zaplaceno_at z ní pouští balík objednávky z nabídky. Samostatný
 * krok, chyba jde jen do logu. S `baliky: 'na-pozadi'` (webhook banky,
 * tlačítko Stáhnout z Fio, zpětná likvidace) se na web e-shopu nečeká
 * a naráz běží jen jeden takový běh (podejBalikyNaPozadi). `now` stažení
 * z Fio sem nejde: pokus o balík nese skutečný čas žádosti, jinak by se
 * zkrátila 5minutová ochrana po žádosti bez odpovědi (testy mají
 * `nowBaliku`). `pozadejBalik` a `znacka` jdou podstrčit v testech.
 */
async function balikyPoZaplaceni(sql, log, opts) {
  const chyba = (err) => log?.error?.({ err, orderId: opts.orderId ?? null }, 'Balík po zaplacení selhal');
  const volby = {
    orderId: opts.orderId ?? null, now: opts.nowBaliku, notify: opts.notify, pozadej: opts.pozadejBalik, znacka: opts.znacka,
  };
  try {
    if (opts.baliky === 'na-pozadi') podejBalikyNaPozadi(sql, log, volby).catch(chyba);
    else await podejBalikyPoZaplaceni(sql, log, volby);
  } catch (err) {
    chyba(err);
  }
}

/**
 * Zakázka pletařky po zaplacení (src/pletarky-postup.js). Nevyhodí. Bez
 * `orderId` nic, viz bod 5 v hlavičce. Připomínka obsluze jde lidem s právem
 * Poptávky, v testech přes `notify`.
 */
function zakazkyPoZaplaceni(sql, log, { orderId = null, now, notify }) {
  if (!orderId) return undefined;
  const push = notify ? (db, poptavka, zprava, volby) => pushObsluze(db, poptavka, zprava, {
    ...volby, odeslat: (_komu, payload) => notify(payload, 'nova_poptavka'),
  }) : undefined;
  return zpracujZakazky(sql, { orderId, now, push, log });
}
