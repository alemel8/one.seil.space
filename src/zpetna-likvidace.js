/**
 * Zpětná likvidace: návrh, ke kterému dokladu patří nezlikvidované pohyby
 * z banky, a provedení párů, které člověk v návrhu nechal zaškrtnuté.
 *
 * Automatické párování (src/banka.js) bere jen nové pohyby a dodatečně jen
 * ty za 90 dní, které přišly z banky samy. Starší pohyby z importu CSV
 * a z doplnění historie z Fio (doplnHistorii v src/fio-banka.js) zůstávají
 * nezlikvidované, i když v One SEIL doklad mají, a faktura pak vypadá jako
 * po splatnosti. Proto návrh: stejná pravidla jako automatické párování,
 * jen přísnější a s kontrolou člověkem, protože zaplacení staré zálohovky
 * může poslat objednávku do skladu nebo vystavit konečnou fakturu z nabídky.
 *
 * ## Pravidla
 *
 * Příjem: VS proti posledním 10 číslicím čísla vydané faktury nebo
 * zálohovky (bez dobírky, tu posílá Zásilkovna souhrnně), když nic, tak
 * zálohovka podle čísla objednávky (viz najdiDokladKPlatbe). Výdaj: VS proti
 * číslu přijaté faktury od dodavatele (bez něj proti číslu faktury) a navíc
 * přesně částka (viz najdiPrijatouKPlatbe). Vždy musí sedět měna. Doklad
 * nesmí být stornovaný ani mít pohyb.
 *
 * Víc kandidátů rozhodne přesná částka; když ani ta ne, pár se nenavrhne
 * a pohyb je v seznamu nejasných. Totéž, když jeden doklad sedí na víc
 * pohybů (dvě platby téže faktury) a přesná částka nerozhodne.
 *
 * Zaplacený doklad bez pohybu (z POHODY, ručně) se navrhne jen s přesnou
 * částkou a dostane jen odkaz na pohyb, stav i den úhrady zůstanou.
 * Nezaplacený se zaplatí ke dni pohybu (zaplatDokladPohybem). U zaplacené
 * zálohovky objednávky ale i přiřazený pohyb může pustit balík po zaplacení:
 * automat ho bere jako platbu zapsanou teď (kandidatAutomatuSql
 * v src/balik-po-zaplaceni.js) a den platby je den úhrady dokladu, takže
 * podá balík i k ruční úhradě, kterou dřív nebral.
 *
 * ## Co je předem nezaškrtnuté
 *
 * Pár s varováním: částka se liší od dokladu; pohyb, jehož párování nebo
 * interní doklad někdo zrušil (značka matched_by bez dokladu, zrušený
 * doklad v interni_doklady: rozhodl člověk a dodatečné párování ho samo
 * nebere, sparujNezlikvidovane v src/banka.js); zálohovka objednávky,
 * které by po zaplacení něco odešlo, podle jejího e-shopu: do skladu
 * neodeslaná u e-shopu se skladem (ranní expedice by ji poslala), balík
 * Zásilkovny, který by podal automat po zaplacení (balikPoZaplaceniSql
 * v src/balik-po-zaplaceni.js: přepínač e-shopu, převod bez čísla zásilky,
 * a jen platba za posledních OKNO_DNI dní, starší automat nevezme), a konečná
 * faktura z nabídky, která by se vystavila a odeslala
 * (src/nabidky-po-zaplaceni.js). Zálohovka e-shopu bez skladu (Dílna) bez
 * balíku po zaplacení a mimo nabídku varování nemá: po zaplacení se s ní
 * nic nestane. Už zaplacená zálohovka objednávky, které se pohyb jen
 * přiřadí, má varování, když by automat po přiřazení podal balík (tatáž
 * podmínka, den platby je její den úhrady); pár pak má `balik` a stránka
 * neslibuje, že se jen přiřadí pohyb. Stejně potvrzení přijaté platby
 * zákazníkovi (potvrzeniPlatbySql a potvrzeniPlatbyMozne
 * v src/potvrzeni-platby.js, táž podmínka jako odeslání: přepínač e-shopu,
 * převod, potvrzení ještě neodešlo, den platby nejvýš NEJSTARSI_DNI dní
 * starý): po zaplacení i po přiřazení pohybu varování, pár má `potvrzeni`.
 *
 * Po provedení běží poZaplaceniBezChyby() jako po ručním párování, i pro
 * zálohovky objednávek, kterým se pohyb jen přiřadil, jen balík po zaplacení
 * na pozadí (routa, `poZaplaceni`), viz provedLikvidaci.
 */

import { klicVs, pripojPohybKZaplaceneFakture, zaplatDokladPohybem } from './banka.js';
import { balikPoZaplaceniMozny, balikPoZaplaceniSql } from './balik-po-zaplaceni.js';
import { dnyPrijmuSql, potvrzeniPlatbyMozne, potvrzeniPlatbySql } from './potvrzeni-platby.js';

/** Od kdy se pohyby v návrhu berou, když člověk nezadá jiný den. */
export const NAVRH_OD = '2026-01-01';

const stejnaCastka = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

/** Klíč čísla dokladu nebo objednávky stejně jako v SQL párování: klicVs(). */
const klicCisla = (cislo) => klicVs(cislo);

/**
 * Návrh párů. Vrací { pary, nejasne }:
 *   pary:    [{ pohyb, doklad, akce: 'zaplati' | 'pripoji', varovani: [text], zaskrtnout, balik, potvrzeni }]
 *   nejasne: [{ pohyb, kandidati: [doklad], duvod }]
 * `balik`: po provedení může automat podat balík Zásilkovny (zálohovka
 * objednávky, balikPoZaplaceniMozny). `potvrzeni`: po provedení může
 * zákazníkovi odejít potvrzení přijaté platby (potvrzeniPlatbyMozne).
 * `pohyb` a `doklad` jsou řádky pro stránku (čísla, názvy, částky, data).
 * `now` určuje okno automatu po zaplacení (testy).
 */
export async function navrhLikvidace(sql, { od = NAVRH_OD, now = new Date() } = {}) {
  const pohyby = await sql`
    SELECT t.id, t.bank_account_id, t.type, t.amount, t.currency, t.transaction_date::text AS datum,
           t.variable_symbol, t.counterparty_name, t.counterparty_account, t.message, a.name AS ucet,
           t.matched_by IS NOT NULL AS zruseno_parovani,
           EXISTS (SELECT 1 FROM interni_doklady d WHERE d.bank_transaction_id = t.id) AS zruseny_doklad
      FROM accounting_bank_transactions t
      JOIN accounting_bank_accounts a ON a.id = t.bank_account_id
     WHERE t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL
       AND t.transaction_date >= ${od} AND t.variable_symbol ~ '[1-9]'
     ORDER BY t.transaction_date, t.id
  `;
  if (!pohyby.length) return { pary: [], nejasne: [] };

  const doklady = await sql`
    SELECT i.id, i.type, i.status, i.number, i.internal_number, i.supplier_number,
           COALESCE(NULLIF(i.client_name, ''), i.supplier, '') AS nazev,
           i.total_amount, i.currency, i.issue_date::text AS vystaveno, i.due_date::text AS splatnost,
           i.paid_date::text AS den_uhrady,
           i.order_id, o.order_number, o.status AS stav_objednavky, o.payment_method,
           o.warehouse_sent_at IS NOT NULL AS ve_skladu,
           -- E-shop, který posílá objednávky do skladu (jako tikExpedice v src/expedice.js).
           COALESCE(s.active AND s.warehouse_email <> '', FALSE) AS ma_sklad,
           CASE WHEN i.type = 'proforma' AND o.id IS NOT NULL
                THEN COALESCE(${balikPoZaplaceniSql(sql)}, FALSE) ELSE FALSE END AS balik_po_zaplaceni,
           CASE WHEN i.type = 'proforma' AND o.id IS NOT NULL
                THEN COALESCE(${potvrzeniPlatbySql(sql)}, FALSE) ELSE FALSE END AS potvrzeni_platby,
           CASE WHEN i.type = 'proforma' AND o.id IS NOT NULL
                THEN ${dnyPrijmuSql(sql, 'i')}::text[] ELSE '{}'::text[] END AS dny_prijmu,
           EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id AND n.zaplaceno_at IS NULL) AS z_nabidky
      FROM accounting_invoices i
      LEFT JOIN shop_orders o ON o.id = i.order_id
      LEFT JOIN shops s ON s.id = o.shop_id
      LEFT JOIN podani_baliku b ON b.order_id = o.id
      LEFT JOIN potvrzeni_plateb e ON e.order_id = o.id
     WHERE i.status <> 'Storno' AND i.bank_transaction_id IS NULL
       AND i.type IN ('issued', 'proforma', 'received')
  `;

  // Rejstříky podle klíče: vydané a zálohovky podle čísla (bez dobírky),
  // zálohovky podle čísla objednávky, přijaté podle čísla od dodavatele.
  const podle = { cisla: new Map(), objednavky: new Map(), prijate: new Map() };
  const pridej = (mapa, klic, d) => { if (klic) (mapa.get(klic) ?? mapa.set(klic, []).get(klic)).push(d); };
  for (const d of doklady) {
    if (d.type === 'received') {
      pridej(podle.prijate, klicCisla(d.supplier_number || d.number), d);
      continue;
    }
    if (d.payment_method !== 'Dobírka') pridej(podle.cisla, klicCisla(d.number), d);
    if (d.type === 'proforma' && d.order_number) pridej(podle.objednavky, klicCisla(d.order_number), d);
  }

  const navrhy = [];
  const nejasne = [];
  for (const p of pohyby) {
    const klic = klicVs(p.variable_symbol);
    if (!klic) continue;
    // Vždy stejná měna. Zaplacenému dokladu se pohyb jen připojí, a to jen
    // se shodou částky.
    const vhodne = (seznam) => (seznam ?? []).filter(d => (d.currency || 'CZK') === (p.currency || 'CZK')
      && (d.status !== 'Zaplacena' || stejnaCastka(d.total_amount, p.amount)));
    let kandidati;
    if (p.type === 'credit') {
      kandidati = vhodne(podle.cisla.get(klic));
      if (!kandidati.length) kandidati = vhodne(podle.objednavky.get(klic));
    } else {
      kandidati = vhodne(podle.prijate.get(klic)).filter(d => stejnaCastka(d.total_amount, p.amount));
    }
    if (!kandidati.length) continue;
    if (kandidati.length > 1) {
      const presne = kandidati.filter(d => stejnaCastka(d.total_amount, p.amount));
      if (presne.length !== 1) {
        nejasne.push({ pohyb: p, kandidati, duvod: 'Variabilní symbol sedí na víc dokladů.' });
        continue;
      }
      kandidati = presne;
    }
    navrhy.push({ pohyb: p, doklad: kandidati[0] });
  }

  // Jeden doklad, víc pohybů: rozhodne přesná částka, jinak nic.
  const naDoklad = new Map();
  for (const n of navrhy) (naDoklad.get(n.doklad.id) ?? naDoklad.set(n.doklad.id, []).get(n.doklad.id)).push(n);
  const pary = [];
  for (const skupina of naDoklad.values()) {
    if (skupina.length === 1) { pary.push(skupina[0]); continue; }
    const presne = skupina.filter(n => stejnaCastka(n.doklad.total_amount, n.pohyb.amount));
    if (presne.length === 1) {
      pary.push(presne[0]);
      for (const n of skupina) if (n !== presne[0]) nejasne.push({ pohyb: n.pohyb, kandidati: [n.doklad], duvod: 'Doklad už sedí na jinou platbu se stejnou částkou.' });
      continue;
    }
    for (const n of skupina) nejasne.push({ pohyb: n.pohyb, kandidati: [n.doklad], duvod: 'Na tentýž doklad sedí víc plateb.' });
  }

  for (const par of pary) {
    const { pohyb: p, doklad: d } = par;
    par.akce = d.status === 'Zaplacena' ? 'pripoji' : 'zaplati';
    par.varovani = [];
    par.balik = false;
    par.potvrzeni = false;
    if (!stejnaCastka(d.total_amount, p.amount)) {
      par.varovani.push(`Částka platby se liší od dokladu (${Number(d.total_amount).toLocaleString('cs-CZ', { minimumFractionDigits: 2 })} ${d.currency}).`);
    }
    // Zrušení rozhodl člověk: znovu spárovat jen po jeho kontrole.
    if (p.zruseny_doklad) par.varovani.push('Interní doklad k této platbě někdo zrušil.');
    else if (p.zruseno_parovani) par.varovani.push('Párování této platby někdo ručně zrušil.');
    // Už zaplacená zálohovka objednávky: přiřazený pohyb automat po zaplacení
    // bere jako platbu zapsanou teď, den platby zůstává den úhrady dokladu
    // (kandidatAutomatuSql). Balík tak podá i k ruční úhradě, kterou dřív nebral.
    if (par.akce === 'pripoji' && d.type === 'proforma' && d.order_id) {
      par.balik = balikPoZaplaceniMozny(d.balik_po_zaplaceni, d.den_uhrady, now);
      if (par.balik) par.varovani.push(`Objednávka #${d.order_number} ještě nemá balík Zásilkovny: po přiřazení platby se může hned podat.`);
      // Táž podmínka jako odeslání potvrzení (src/potvrzeni-platby.js): den
      // úhrady dokladu zůstane a v okně musí být i den přiřazovaného pohybu.
      par.potvrzeni = potvrzeniPlatbyMozne(d.potvrzeni_platby, [d.den_uhrady, p.datum, ...d.dny_prijmu], now);
      if (par.potvrzeni) par.varovani.push(`Objednávka #${d.order_number}: po přiřazení platby může zákazníkovi hned odejít potvrzení přijaté platby.`);
    }
    if (par.akce === 'zaplati' && d.type === 'proforma' && d.order_id) {
      const balik = balikPoZaplaceniMozny(d.balik_po_zaplaceni, p.datum, now);
      par.balik = balik;
      if (d.stav_objednavky === 'Stornována') {
        par.varovani.push(`Objednávka #${d.order_number} je stornovaná.`);
      } else if (d.ma_sklad && !d.ve_skladu) {
        par.varovani.push(balik
          ? `Objednávka #${d.order_number} ještě neodešla do skladu: po zaplacení se může hned podat balík Zásilkovny a ranní expedice ji pak může poslat do skladu.`
          : `Objednávka #${d.order_number} ještě neodešla do skladu: po zaplacení ji může poslat ranní expedice.`);
      } else if (balik) {
        par.varovani.push(`Objednávka #${d.order_number} ještě nemá balík Zásilkovny: po zaplacení se může hned podat.`);
      }
      if (d.z_nabidky) par.varovani.push(`Objednávka #${d.order_number} je z nabídky: po zaplacení se vystaví a zákazníkovi odešle konečná faktura.`);
      // Den platby je den pohybu (zaplatDokladPohybem). Stornovanou ani z nabídky podmínka nebere.
      par.potvrzeni = potvrzeniPlatbyMozne(d.potvrzeni_platby, [p.datum, ...d.dny_prijmu], now);
      if (par.potvrzeni) par.varovani.push(`Objednávka #${d.order_number}: po zaplacení může zákazníkovi hned odejít potvrzení přijaté platby.`);
    }
    par.zaskrtnout = par.varovani.length === 0;
  }

  const poradi = (a, b) => a.datum.localeCompare(b.datum) || a.id - b.id;
  pary.sort((a, b) => poradi(a.pohyb, b.pohyb));
  nejasne.sort((a, b) => poradi(a.pohyb, b.pohyb));
  return { pary, nejasne };
}

/**
 * Hodnota zaškrtávátka v návrhu: id pohybu a dokladu. Id dokladu je text
 * (může obsahovat cokoli kromě dvojtečky na začátku), pohyb celé číslo.
 */
export const hodnotaParu = (par) => `${par.pohyb.id}:${par.doklad.id}`;

export function prectiPary(hodnoty) {
  const pary = [];
  for (const h of [].concat(hodnoty ?? [])) {
    const m = /^(\d+):(.+)$/.exec(String(h));
    if (m) pary.push({ txId: Number(m[1]), docId: m[2] });
  }
  return pary;
}

/**
 * Zlikviduje vybrané páry. Každý ve vlastní transakci a jen tehdy, když
 * pohyb i doklad jsou pořád volné a směr sedí (příjem k vydanému dokladu,
 * výdaj k přijatému): mezitím mohl párovat člověk nebo automat. Nezaplacený
 * doklad se zaplatí ke dni pohybu, zaplacenému se pohyb jen připojí.
 * Zálohovky objednávek pak projdou poZaplaceniBezChyby() jako po ručním
 * párování, i ty, kterým se pohyb jen připojil: z nabídky konečná faktura,
 * převod balík po zaplacení (jen platba za posledních OKNO_DNI dní,
 * u připojeného pohybu podle dne úhrady dokladu, src/balik-po-zaplaceni.js).
 * Připojený pohyb automat bere jako platbu zapsanou teď, takže by balík
 * podal i bez toho, nejpozději po dalším stažení z Fio; takhle hned
 * a návrh před tím varuje.
 *
 * `poZaplaceni` jde do poZaplaceniBezChyby. Routa posílá `baliky: 'na-pozadi'`
 * jako tlačítko Stáhnout z Fio: podání balíku čeká na web e-shopu až desítky
 * sekund na objednávku a Cloudflare by požadavek po 100 s utnul. Pohyby
 * a doklady jsou v tu chvíli zapsané, běh na pozadí je jen jeden naráz
 * a požadavky během něj slije do dalšího běhu přes všechny kandidáty
 * (podejBalikyNaPozadi), takže objednávka nevypadne. Co nestihne (dávka,
 * restart procesu), vezme automat při dalším stažení z Fio: kandidáta pozná
 * podle zapsané platby (matched_at), ne podle volání odsud.
 * Vrací { zaplaceno, pripojeno, preskoceno }.
 */
export async function provedLikvidaci(sql, { pary, userId = null, log, poZaplaceni = {} } = {}) {
  const vysledek = { zaplaceno: 0, pripojeno: 0, preskoceno: 0 };
  const objednavky = new Set();
  for (const { txId, docId } of pary) {
    const akce = await sql.begin(async tx => {
      const [t] = await tx`
        SELECT id, type FROM accounting_bank_transactions
         WHERE id = ${txId} AND matched_invoice_id IS NULL AND matched_receipt_id IS NULL AND matched_interni_doklad_id IS NULL
         FOR UPDATE
      `;
      const [d] = await tx`
        SELECT id, type, status, order_id FROM accounting_invoices
         WHERE id = ${docId} AND status <> 'Storno' AND bank_transaction_id IS NULL
         FOR UPDATE
      `;
      if (!t || !d) return null;
      const smerSedi = t.type === 'credit' ? d.type === 'issued' || d.type === 'proforma' : d.type === 'received';
      if (!smerSedi) return null;
      await tx`
        UPDATE accounting_bank_transactions
           SET matched_invoice_id = ${d.id}, matched_at = NOW(), matched_by = ${userId}
         WHERE id = ${t.id}
      `;
      const zaplacena = d.status === 'Zaplacena';
      await pripojPohybKZaplaceneFakture(tx, { docId: d.id, txId: t.id });
      await zaplatDokladPohybem(tx, { docId: d.id, txId: t.id });
      if (d.type === 'proforma' && d.order_id) objednavky.add(d.order_id);
      return zaplacena ? 'pripojeno' : 'zaplaceno';
    });
    vysledek[akce ?? 'preskoceno']++;
  }
  if (objednavky.size) {
    const { poZaplaceniBezChyby } = await import('./nabidky-po-zaplaceni.js');
    for (const orderId of objednavky) await poZaplaceniBezChyby(sql, log, { ...poZaplaceni, orderId, uzivatelId: userId });
  }
  return vysledek;
}

// ── Likvidace z detailu faktury ──────────────────────────────

/**
 * Nezlikvidované pohyby, kterými jde fakturu zlikvidovat z jejího detailu
 * (okno „Zlikvidovat bankou“): k vydané faktuře a zálohovce příjmy, k přijaté
 * výdaje, ze všech účtů. Nahoře pohyby, kterým sedí variabilní symbol (číslo
 * faktury, u přijaté i číslo od dodavatele, u zálohovky i číslo objednávky),
 * pak shoda částky a měny, pak nejnovější. `q` hledá v protistraně, zprávě,
 * VS a částce („2 420,50“ i „2420.5“).
 */
export async function pohybyKDokladu(sql, { doklad, q = '', limit = 30 }) {
  const smer = doklad.type === 'received' ? 'debit' : 'credit';
  const klice = [...new Set([
    klicCisla(doklad.number),
    doklad.type === 'received' ? klicCisla(doklad.supplier_number) : '',
    doklad.order_number ? klicCisla(doklad.order_number) : '',
  ].filter(Boolean))];
  const hledani = String(q ?? '').trim();
  const like = `%${hledani}%`;
  const castka = hledani.replace(/\s/g, '').replace(',', '.');
  const castkaLike = /^\d+(\.\d*)?$/.test(castka) ? `${castka}%` : null;
  const vsSedi = klice.length
    ? sql`LTRIM(RIGHT(REGEXP_REPLACE(t.variable_symbol, '[^0-9]', '', 'g'), 10), '0') = ANY(${klice})`
    : sql`FALSE`;
  const pohyby = await sql`
    SELECT t.id, t.amount, t.currency, t.transaction_date::text AS datum, t.variable_symbol,
           t.counterparty_name, t.counterparty_account, t.message, a.name AS ucet,
           ${vsSedi} AS vs_sedi,
           (t.amount = ${doklad.total_amount} AND t.currency = ${doklad.currency || 'CZK'}) AS castka_sedi
      FROM accounting_bank_transactions t
      JOIN accounting_bank_accounts a ON a.id = t.bank_account_id
     WHERE t.type = ${smer} AND t.matched_invoice_id IS NULL AND t.matched_receipt_id IS NULL AND t.matched_interni_doklad_id IS NULL
       AND (${hledani} = '' OR t.counterparty_name ILIKE ${like} OR t.message ILIKE ${like}
            OR t.variable_symbol ILIKE ${like} OR t.counterparty_account ILIKE ${like}
            OR (${castkaLike}::text IS NOT NULL AND t.amount::text LIKE ${castkaLike}))
     ORDER BY vs_sedi DESC, castka_sedi DESC, t.transaction_date DESC, t.id DESC
     LIMIT ${limit}
  `;
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM accounting_bank_accounts WHERE active = TRUE`;
  return pohyby.map(p => ({ ...p, vice_uctu: n > 1 }));
}
