// Karta Navázané doklady: řetěz prodeje
//
//   Přijatá poptávka → Vydaná nabídka → Přijatá objednávka → Zálohová faktura → Vydaná faktura
//
// Řetěz se skládá jen z cizích klíčů: nabidky.poptavka_id,
// nabidky.shop_order_id (u objednávek vzniklých postaru poptavky.shop_order_id)
// a accounting_invoices.order_id. Je stejný z kteréhokoli článku: na detailu
// poptávky, nabídky, objednávky, zálohovky i faktury.
//
// Kdo nemá právo na druh dokladu (nebo nevidí poptávku, viz rozsahPoptavek),
// uvidí jen druh a stav, bez čísla, data, částky a odkazu. Koordinátorka
// e-shopu tak pozná, že zákazník zaplatil, i bez práva na faktury.
//
// Za posledním dokladem je další krok, nebo proč ještě nejde (DUVODY_KROKU).
// Tlačítko kroku dostane jen ten, kdo má právo cílové routy. Ruční
// „Vystavit fakturu“ z detailu objednávky karta nenabízí: u objednávky
// z nabídky ji vystaví platba (src/nabidky-po-zaplaceni.js).

import { isAllowed } from './access.js';
import { CESTA_NABIDEK, OTEVRENE_STAVY, PRAVO_NABIDKY, popisStavuNabidky, zobrazenyStav } from './nabidky.js';
import { PRAVO_POPTAVKY, popisStavu, rozsahPoptavek } from './poptavky.js';
import { ceskeDatum, jenDatum, prazskeDatum } from './prazsky-cas.js';
import { tonStavu } from './stavy.js';
import { posledniZalohova as zalohovaObjednavky } from './expedice.js';
import { stavPrehleduSql } from './stav-prehledu.js';

export const PRAVO_OBJEDNAVKY = 'ucetnictvi.objednavky';
export const PRAVO_FAKTURY = 'ucetnictvi.vydane-faktury';

/** Kroky prodeje v pořadí řetězu: název druhu a právo, které ukáže číslo a odkaz. */
export const KROKY = Object.freeze({
  poptavka:   { druh: 'Přijatá poptávka',   pravo: PRAVO_POPTAVKY },
  nabidka:    { druh: 'Vydaná nabídka',     pravo: PRAVO_NABIDKY },
  objednavka: { druh: 'Přijatá objednávka', pravo: PRAVO_OBJEDNAVKY },
  zalohova:   { druh: 'Zálohová faktura',   pravo: PRAVO_FAKTURY },
  faktura:    { druh: 'Vydaná faktura',     pravo: PRAVO_FAKTURY },
});

/** Proč další krok ještě nejde. Sdílí je karta i routy kroků. */
export const DUVODY_KROKU = Object.freeze({
  bezNabidky: 'K poptávce zatím není nabídka.',
  zadnaOtevrena: 'Žádná nabídka není otevřená, další jde vytvořit z poptávky.',
  poptavkaZrusena: 'Poptávka je zrušená.',
  neodeslana: 'Nabídka ještě neodešla. Až zákazník souhlasí, zapište schválení.',
  cekaNaZakaznika: 'Čeká se na rozhodnutí zákazníka.',
  bezEshopu: 'Nabídka bez e-shopu: objednávka se nezakládá, fakturu vystavte ručně ve Vydaných fakturách.',
  objednavkaStornovana: 'Objednávka je stornovaná.',
  bezZalohove: 'Zálohová faktura chybí.',
  bezZalohovePostaru: 'Zálohová faktura chybí, vystavíte ji na detailu objednávky.',
  zalohovaStorno: 'Zálohová faktura je stornovaná.',
  cekaNaPlatbu: 'Čeká se na platbu zálohové faktury.',
  cekaNaPlatbuNabidka: 'Čeká se na platbu zálohové faktury. Hned po zaplacení se konečná faktura vystaví a odešle sama.',
  poZaplaceni: 'Zálohová faktura je zaplacená, konečná faktura se vystaví při nejbližším zpracování plateb.',
  nizsiBezPrava: 'Platby nepokryly celou zálohovou fakturu, konečná faktura nevznikla. Doplatek nebo přijetí nižší platby vyřeší ten, kdo má přístup k Vydaným fakturám.',
  chybaBezPrava: 'Konečná faktura po zaplacení zatím nevznikla. Důvod vidí ten, kdo má přístup k Vydaným fakturám.',
  fakturaSmazana: 'Konečná faktura po zaplacení byla smazána a sama znovu nevznikne. Vystaví ji až vyřízení objednávky.',
  fakturaStorno: 'Konečná faktura je stornovaná a nová sama nevznikne. Vystavte ji ve Vydaných fakturách.',
  priVyrizeni: 'Faktura vznikne při vyřízení objednávky.',
  dobirka: 'Dobírka: faktura vznikne při vyřízení objednávky.',
});

const kc = (n, mena = 'CZK') => {
  const castka = Number(n || 0).toLocaleString('cs-CZ', { maximumFractionDigits: 2 });
  return mena && mena !== 'CZK' ? `${castka} ${mena}` : `${castka} Kč`;
};

/** Doklad do karty; bez práva jen druh a stav. */
function doklad(krok, vidi, aktualni, { id, cislo, url, stav, stavText, ton, datum, castka }) {
  const zaklad = { krok, druh: KROKY[krok].druh, stav, stavText, ton, aktualni };
  if (!vidi) return { ...zaklad, omezeny: true };
  return { ...zaklad, id, cislo, url, datum, castka };
}

/**
 * Poptávka, ke které kotva patří: přímo, přes nabídku, nebo přes objednávku
 * (schválená nabídka, jinak objednávka vzniklá postaru). Fakturu převede na
 * její objednávku. Null, když kotva k žádné poptávce nevede (běžná objednávka
 * z webu nebo faktura bez objednávky).
 */
async function poptavkaKotvy(sql, kotva) {
  if (kotva.poptavkaId) return { poptavkaId: String(kotva.poptavkaId), orderId: null };
  if (kotva.nabidkaId) {
    const [n] = await sql`SELECT poptavka_id FROM nabidky WHERE id = ${String(kotva.nabidkaId)}`;
    return n ? { poptavkaId: n.poptavka_id, orderId: null } : null;
  }
  let orderId = kotva.orderId ? String(kotva.orderId) : null;
  if (kotva.invoiceId) {
    const [f] = await sql`SELECT order_id FROM accounting_invoices WHERE id = ${kotva.invoiceId} AND type IN ('issued', 'proforma')`;
    orderId = f?.order_id ?? null;
  }
  if (!orderId) return null;
  const [x] = await sql`
    SELECT poptavka_id FROM (
      SELECT poptavka_id, 1 AS poradi FROM nabidky WHERE shop_order_id = ${orderId}
      UNION ALL
      SELECT id, 2 FROM poptavky WHERE shop_order_id = ${orderId}
    ) k ORDER BY poradi LIMIT 1`;
  return x ? { poptavkaId: x.poptavka_id, orderId } : null;
}

/** Co uživatel smí u řetězu vidět: poptávku a nabídky jen v rozsahu poptávky (rozsahPoptavek). */
export function pravaRetezu(user, vRozsahu) {
  return {
    poptavka: isAllowed(user, PRAVO_POPTAVKY) && Boolean(vRozsahu),
    nabidky: isAllowed(user, PRAVO_NABIDKY) && Boolean(vRozsahu),
    objednavka: isAllowed(user, PRAVO_OBJEDNAVKY),
    faktury: isAllowed(user, PRAVO_FAKTURY),
  };
}

/**
 * Řetěz dokladů pro kartu. `kotva` je { poptavkaId } | { nabidkaId } |
 * { orderId } | { invoiceId }: doklad stránky, ten karta zvýrazní.
 *
 * Vrací null, když doklad k poptávce nevede; jinak výsledek sestavRetez.
 */
export async function retezDokladu(sql, user, kotva, { dnes = prazskeDatum(new Date()) } = {}) {
  const k = await poptavkaKotvy(sql, kotva);
  if (!k) return null;
  const [p] = await sql`
    SELECT p.id, p.cislo, p.stav, p.prijato_at, p.created_at, p.shop_order_id, (${rozsahPoptavek(sql, user)}) AS v_rozsahu
      FROM poptavky p WHERE p.id = ${k.poptavkaId}`;
  if (!p) return null;

  const nabidky = await sql`
    SELECT n.id, n.cislo, n.stav, n.plati_do, n.created_at, n.shop_order_id, n.zaplaceno_at, n.na_miru,
           (SELECT COALESCE(SUM(r.pocet * r.cena_za_kus), 0)::bigint FROM nabidky_polozky r WHERE r.nabidka_id = n.id) AS soucet
      FROM nabidky n WHERE n.poptavka_id = ${p.id}
     ORDER BY n.created_at, n.id`;
  const schvalena = nabidky.find(n => n.stav === 'schvalena') ?? null;
  const orderId = schvalena?.shop_order_id ?? p.shop_order_id ?? k.orderId;
  const [order] = orderId
    ? await sql`
        SELECT o.id, o.order_number, o.status, ${stavPrehleduSql(sql)} AS stav_prehledu, o.payment_method, o.total_price, o.created_at
          FROM shop_orders o ${zalohovaObjednavky(sql)} WHERE o.id = ${orderId}`
    : [];
  const faktury = order
    ? await sql`
        SELECT id, type, number, status, issue_date, due_date, total_amount, currency
          FROM accounting_invoices WHERE order_id = ${order.id} AND type IN ('proforma', 'issued')
         ORDER BY created_at, id`
    : [];
  // Zaplacená zálohovka a faktura po zaplacení ještě nevznikla: poslední
  // ohlášený důvod z historie nabídky (nižší platba, chyba).
  const zalohove = faktury.filter(f => f.type === 'proforma');
  const cekaNaFakturu = schvalena && order && !schvalena.zaplaceno_at
    && !faktury.some(f => f.type === 'issued') && zalohove.at(-1)?.status === 'Zaplacena';
  const [problem] = cekaNaFakturu
    ? await sql`
        SELECT text, detail FROM nabidky_udalosti
         WHERE nabidka_id = ${schvalena.id} AND druh = 'upozorneni' AND detail->>'poZaplaceni' = 'true'
         ORDER BY created_at DESC, id DESC LIMIT 1`
    : [];

  return sestavRetez({ poptavka: p, nabidky, order: order ?? null, faktury, problem: problem ?? null }, {
    prava: pravaRetezu(user, p.v_rozsahu), kotva, dnes,
  });
}

/**
 * Čisté sestavení karty z načtených řádků (bez databáze, testovatelné).
 *
 * Vrací { doklady, dalsi }: doklady v pořadí řetězu ({ krok, druh, stav,
 * stavText, ton, aktualni, a s právem id, cislo, url, datum, castka; bez
 * práva omezeny: true }), dalsi je další krok { krok, druh, duvod, akce }
 * nebo null, když je řetěz celý.
 */
export function sestavRetez({ poptavka: p, nabidky = [], order = null, faktury = [], problem = null },
  { prava, kotva = {}, dnes = prazskeDatum(new Date()) }) {
  const zalohove = faktury.filter(f => f.type === 'proforma');
  const vydane = faktury.filter(f => f.type === 'issued');
  const je = (druh, id) => Boolean(kotva[druh]) && String(kotva[druh]) === String(id);

  const doklady = [
    doklad('poptavka', prava.poptavka, je('poptavkaId', p.id), {
      id: p.id, cislo: p.cislo, url: `/ucetnictvi/poptavky/${encodeURIComponent(p.id)}`,
      stav: p.stav, stavText: popisStavu(p.stav), ton: tonStavu(p.stav),
      datum: ceskeDatum(prazskeDatum(p.prijato_at ?? p.created_at)),
    }),
    ...nabidky.map((n) => {
      const st = zobrazenyStav(n, dnes);
      return doklad('nabidka', prava.nabidky, je('nabidkaId', n.id), {
        id: n.id, cislo: n.cislo, url: `${CESTA_NABIDEK}/${encodeURIComponent(n.id)}`,
        stav: st, stavText: popisStavuNabidky(st), ton: tonStavu(st, 'nabidka'),
        datum: ceskeDatum(prazskeDatum(n.created_at)), castka: kc(n.soucet),
      });
    }),
  ];
  if (order) {
    const stavObjednavky = order.stav_prehledu ?? order.status;
    doklady.push(doklad('objednavka', prava.objednavka, je('orderId', order.id), {
      id: order.id, cislo: `#${order.order_number}`, url: `/ucetnictvi/objednavky/${encodeURIComponent(order.id)}`,
      stav: order.status, stavText: stavObjednavky, ton: tonStavu(stavObjednavky),
      datum: ceskeDatum(prazskeDatum(order.created_at)), castka: kc(order.total_price),
    }));
  }
  for (const f of [...zalohove, ...vydane]) {
    doklady.push(doklad(f.type === 'proforma' ? 'zalohova' : 'faktura', prava.faktury, je('invoiceId', f.id), {
      id: f.id, cislo: f.number, url: `/ucetnictvi/vydane-faktury/${f.id}`,
      stav: f.status, stavText: f.status, ton: tonStavu(f.status),
      datum: ceskeDatum(f.issue_date), castka: kc(f.total_amount, f.currency),
    }));
  }

  const dalsi = dalsiKrok({
    p, nabidky, order, vydane, posledniZalohova: zalohove.at(-1) ?? null, problem, prava,
    naPoptavce: je('poptavkaId', p.id),
  });
  return { doklady, dalsi };
}

/** Další krok řetězu a proč ještě nejde, s tlačítkem jen pro toho, kdo má právo cílové routy. */
function dalsiKrok({ p, nabidky, order, vydane, posledniZalohova, problem, prava, naPoptavce }) {
  const krok = (klic, duvod, akce = null) => ({ krok: klic, druh: KROKY[klic].druh, duvod, akce });
  const schvalena = nabidky.find(n => n.stav === 'schvalena') ?? null;

  if (!order) {
    if (schvalena) return krok('faktura', DUVODY_KROKU.bezEshopu);
    const otevrena = nabidky.findLast(n => OTEVRENE_STAVY.includes(n.stav));
    if (otevrena) {
      return krok('objednavka',
        otevrena.stav === 'rozpracovana' ? DUVODY_KROKU.neodeslana : DUVODY_KROKU.cekaNaZakaznika,
        prava.nabidky ? { klic: 'schvalit', text: 'Zákazník schválil…', url: `${CESTA_NABIDEK}/${encodeURIComponent(otevrena.id)}#rozhodnuti` } : null);
    }
    if (p.stav === 'zrusena') return krok('nabidka', DUVODY_KROKU.poptavkaZrusena);
    // Na poptávce je „Vytvořit nabídku“ v hlavičce karty, jinde tlačítkem kroku.
    return krok('nabidka', nabidky.length ? DUVODY_KROKU.zadnaOtevrena : DUVODY_KROKU.bezNabidky,
      prava.poptavka && prava.nabidky && !naPoptavce
        ? { klic: 'vytvorit-nabidku', text: 'Vytvořit nabídku', metoda: 'post', url: `/ucetnictvi/poptavky/${encodeURIComponent(p.id)}/vytvorit-nabidku` }
        : null);
  }

  if (vydane.some(f => f.status !== 'Storno')) return null;
  if (vydane.length) return krok('faktura', DUVODY_KROKU.fakturaStorno);
  if (order.status === 'Stornována') return krok('faktura', DUVODY_KROKU.objednavkaStornovana);
  if (order.payment_method === 'Dobírka') return krok('faktura', DUVODY_KROKU.dobirka);
  if (order.payment_method !== 'Bankovní převod') return krok('faktura', DUVODY_KROKU.priVyrizeni);

  if (!posledniZalohova) {
    if (!schvalena) return krok('zalohova', DUVODY_KROKU.bezZalohovePostaru);
    return krok('zalohova', DUVODY_KROKU.bezZalohove, prava.nabidky
      ? { klic: 'zalohova', text: 'Vystavit zálohovou fakturu', metoda: 'post', url: `${CESTA_NABIDEK}/${encodeURIComponent(schvalena.id)}/zalohova` }
      : null);
  }
  if (posledniZalohova.status === 'Storno') return krok('zalohova', DUVODY_KROKU.zalohovaStorno);
  if (posledniZalohova.status !== 'Zaplacena') {
    const splatnost = jenDatum(posledniZalohova.due_date);
    const text = schvalena ? DUVODY_KROKU.cekaNaPlatbuNabidka : DUVODY_KROKU.cekaNaPlatbu;
    return krok('faktura', splatnost ? `${text} Splatnost ${ceskeDatum(splatnost)}.` : text);
  }
  if (!schvalena) return krok('faktura', DUVODY_KROKU.priVyrizeni);
  if (schvalena.zaplaceno_at) return krok('faktura', DUVODY_KROKU.fakturaSmazana);

  // Důvod z historie nabídky nese částky a čísla faktur: celý jen s právem na
  // nabídku i faktury, jinak jen jeho druh.
  const nizsi = problem?.detail?.druh === 'nizsi';
  const celyDuvod = prava.nabidky && prava.faktury;
  const duvod = !problem?.text ? DUVODY_KROKU.poZaplaceni
    : celyDuvod ? problem.text
    : nizsi ? DUVODY_KROKU.nizsiBezPrava : DUVODY_KROKU.chybaBezPrava;
  return krok('faktura', duvod, nizsi && celyDuvod ? {
    klic: 'prijmout-nizsi', text: 'Přijmout nižší platbu a vystavit fakturu', metoda: 'post',
    url: `${CESTA_NABIDEK}/${encodeURIComponent(schvalena.id)}/prijmout-nizsi`,
    potvrdit: 'Vystavit konečnou fakturu, i když platby nepokryly celou zálohovou fakturu? '
      + (schvalena.na_miru ? 'Příze pak půjde pletařce.' : 'Objednávka pak půjde do skladu.'),
  } : null);
}

/**
 * Řetěz pro detail objednávky nebo faktury: dotaz jen u objednávky, na kterou
 * ukazuje nabídka nebo poptávka (jinak null bez dalších dotazů). Chyba kartu
 * jen skryje a jde do logu, stránka se vykreslí.
 */
export async function retezKObjednavce(sql, user, { orderId, invoiceId = null }, log) {
  if (!orderId) return null;
  try {
    const [napojena] = await sql`
      SELECT 1 FROM nabidky WHERE shop_order_id = ${String(orderId)}
      UNION ALL SELECT 1 FROM poptavky WHERE shop_order_id = ${String(orderId)} LIMIT 1`;
    if (!napojena) return null;
    return await retezDokladu(sql, user, invoiceId ? { invoiceId } : { orderId });
  } catch (err) {
    log?.error?.({ err, orderId, invoiceId }, 'Navázané doklady se nepodařilo načíst');
    return null;
  }
}
