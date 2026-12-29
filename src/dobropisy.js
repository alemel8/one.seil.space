// Dobropisy: opravné daňové doklady k vydaným fakturám (migrace 100,
// schváleno majitelem 17. 12. 2026, návrh .claude/plany/dobropisy.md).
//
// Dobropis vzniká jen k vystavené faktuře. Objednávka zrušená před fakturou
// dobropis nedostane, peníze se jen vrátí. Dobropis je řádek accounting_invoices
// s type = 'dobropis', vazbou opravuje_invoice_id a zápornými částkami (o kolik
// se faktura snižuje). Položky dobropisu odkazují na položky faktury
// (opravuje_item_id), takže dobropisy po částech nevrátí víc kusů, než faktura
// měla, a součet všech platných dobropisů nepřesáhne fakturu.
//
// Stav: Nezaplacena = peníze ještě nejsou vrácené (K vrácení), Zaplacena =
// vráceno, Storno = dobropis vystavený omylem (už se nepočítá).
//
// Vracení peněz (rozhodnutí majitele 17. 12. 2026): platba kartou přes Stripe
// (Refund na kartu, ručně v Dashboardu), převod nebo QR platba převodem z účtu
// firmy. Způsob ukazuje detail i PDF podle způsobu platby objednávky.
//
// Řada: jedna pro SEIL i e-shopy, RR04NNNNN jako opravné doklady v POHODĚ
// (invoice_number_series.entity_type = 'dobropis').

import { zapoctiDobropis } from './interni-doklady.js';
import { generateId } from './db.js';
import { dalsiCisloRady } from './series-format.js';
import { jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';

/** Důvody opravy: klíč se ukládá do duvod_opravy, text jde na doklad. */
export const DUVODY_OPRAVY = Object.freeze({
  odstoupeni: 'Odstoupení od smlouvy',
  storno: 'Storno objednávky',
  reklamace: 'Reklamace',
  sleva: 'Dodatečná sleva',
  jine: 'Jiný důvod',
});

/** Text důvodu na dokladu (neznámý klíč, třeba z dřívějška, jak je). */
export const popisDuvodu = (klic) => DUVODY_OPRAVY[klic] ?? (klic || '');

/** Hlášky formuláře podle kódu ChybaDobropisu. Text nikdy nejde z adresy. */
export const CHYBY_DOBROPISU = Object.freeze({
  __proto__: null,
  faktura: 'Dobropis jde vystavit jen k platné vydané faktuře s kladnou částkou.',
  polozky: 'Vyberte aspoň jednu položku a počet kusů, který se vrací.',
  pocet: 'Počet kusů je vyšší, než kolik z položky ještě zbývá vrátit.',
  castka: 'Dobropis nesmí přesáhnout částku, která z faktury ještě zbývá.',
  duvod: 'Vyberte důvod opravy.',
  datum: 'Vyplňte platné datum opravy.',
  rada: 'Řada dobropisů není aktivní. Zapněte ji v Nastavení firmy, záložka Číselné řady.',
  'rada-obsazena': 'Příští číslo z řady dobropisů už má jiný doklad. Upravte příští pořadí v Nastavení firmy, záložka Číselné řady.',
});

export class ChybaDobropisu extends Error {
  constructor(kod) {
    super(CHYBY_DOBROPISU[kod] ?? kod);
    this.kod = kod;
  }
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const halere = (n) => Math.round(Number(n) * 100);

/**
 * Jak se peníze vrátí, podle způsobu platby objednávky (rozhodnutí majitele
 * 17. 12. 2026). Faktura mimo e-shop se vrací převodem.
 */
export function zpusobVraceni(paymentMethod, { vraceno = false, zapocet = false } = {}) {
  // Faktura nebyla zaplacená: dobropis se s ní započetl (src/interni-doklady.js).
  if (zapocet) {
    return { kod: 'zapocet', text: 'Nevrací se, započteno s nezaplacenou fakturou', pdf: 'Faktura nebyla uhrazena, částka dobropisu se s ní započítává.' };
  }
  if (paymentMethod === 'Platba kartou') {
    return {
      kod: 'karta', text: 'Na platební kartu, kterou zákazník platil',
      pdf: vraceno ? 'Částku jsme vrátili na platební kartu, kterou jste platili.' : 'Částku vrátíme na platební kartu, kterou jste platili.',
    };
  }
  return {
    kod: 'ucet', text: 'Převodem na bankovní účet zákazníka',
    pdf: vraceno ? 'Částku jsme vrátili převodem na Váš bankovní účet.' : 'Částku vrátíme převodem na Váš bankovní účet.',
  };
}

/**
 * Položky faktury s tím, kolik z nich už vrátily platné dobropisy (kusy,
 * základ, celkem) a kolik kusů zbývá.
 */
export async function polozkyKOprave(sql, invoiceId) {
  const radky = await sql`
    SELECT i.*,
           COALESCE(v.kusy, 0)::float8 AS vraceno_kusu,
           COALESCE(v.zaklad, 0)::float8 AS vraceno_zaklad,
           COALESCE(v.celkem, 0)::float8 AS vraceno_celkem
      FROM accounting_invoice_items i
      LEFT JOIN LATERAL (
        SELECT SUM(d.quantity) AS kusy, -SUM(d.amount) AS zaklad, -SUM(d.total) AS celkem
          FROM accounting_invoice_items d
          JOIN accounting_invoices x ON x.id = d.invoice_id
         WHERE d.opravuje_item_id = i.id AND x.type = 'dobropis' AND x.status <> 'Storno'
      ) v ON TRUE
     WHERE i.invoice_id = ${invoiceId}
     ORDER BY i.id`;
  return radky.map((r) => ({ ...r, zbyva_kusu: round2(Number(r.quantity) - r.vraceno_kusu) }));
}

/** Platné i stornované dobropisy faktury, nejstarší první. */
export async function dobropisyFaktury(sql, invoiceId) {
  return sql`
    SELECT id, public_id, number, status, issue_date, taxable_date, total_amount, currency, duvod_opravy, paid_date
      FROM accounting_invoices
     WHERE opravuje_invoice_id = ${invoiceId} AND type = 'dobropis'
     ORDER BY issue_date, created_at, id`;
}

/** Kolik z faktury ještě zbývá opravit (kladně, v měně faktury). */
export function zbyvaZFaktury(faktura, dobropisy) {
  const opraveno = dobropisy.filter((d) => d.status !== 'Storno').reduce((s, d) => s - Number(d.total_amount), 0);
  return round2(Number(faktura.total_amount) - opraveno);
}

/**
 * Řádky dobropisu z položek faktury. `vyber` je null (celá faktura, co zbývá)
 * nebo [{ itemId, kusy }]. Poslední zbytek položky se počítá odečtem toho,
 * co už vrátily dřívější dobropisy, ať součet dobropisů vyjde na haléř.
 * Vrací kladné částky, znaménko dá vystavDobropis().
 */
export function radkyDobropisu(polozky, vyber) {
  const radky = [];
  const pozadavky = vyber
    ? vyber.map((v) => ({ polozka: polozky.find((p) => String(p.id) === String(v.itemId)), kusy: round2(v.kusy) }))
    : polozky.filter((p) => p.zbyva_kusu > 0).map((p) => ({ polozka: p, kusy: p.zbyva_kusu }));
  for (const { polozka: p, kusy } of pozadavky) {
    if (!p) throw new ChybaDobropisu('polozky');
    if (!(kusy > 0)) continue;
    if (kusy > p.zbyva_kusu + 1e-9) throw new ChybaDobropisu('pocet');
    const mnozstvi = Number(p.quantity);
    let celkem; let zaklad;
    if (Math.abs(kusy - p.zbyva_kusu) < 1e-9) {
      celkem = round2(Number(p.total) - p.vraceno_celkem);
      zaklad = round2(Number(p.amount) - p.vraceno_zaklad);
    } else {
      celkem = round2(Number(p.total) * kusy / mnozstvi);
      zaklad = round2(Number(p.amount) * kusy / mnozstvi);
    }
    radky.push({
      itemId: p.id, name: p.name, quantity: kusy, unit: p.unit || 'ks', vatRate: Number(p.vat_rate),
      pricePerUnit: Number(p.price_per_unit), amount: zaklad, vatAmount: round2(celkem - zaklad), total: celkem,
    });
  }
  return radky;
}

/**
 * Vystaví dobropis k vydané faktuře a vrátí jeho řádek. Celá faktura
 * (`vyber` null), nebo vybrané položky a kusy. Faktura bez položek (import
 * z POHODY) jde jen celá, jedním řádkem. Chyby jako ChybaDobropisu (kód
 * v CHYBY_DOBROPISU), celé v jedné transakci: nepovedený pokus číslo řady
 * nespotřebuje.
 */
export async function vystavDobropis(sql, {
  invoiceId, vyber = null, duvod, poznamka = '', datumOpravy = null, uzivatelId = null, now = new Date(),
}) {
  if (!DUVODY_OPRAVY[duvod]) throw new ChybaDobropisu('duvod');
  const dnes = prazskeDatum(now);
  const denOpravy = datumOpravy ? jenDatum(datumOpravy) : dnes;
  if (!denOpravy) throw new ChybaDobropisu('datum');

  return sql.begin(async (tx) => {
    const [faktura] = await tx`
      SELECT * FROM accounting_invoices
       WHERE id = ${invoiceId} AND type = 'issued' AND status <> 'Storno' AND total_amount > 0
       FOR UPDATE`;
    if (!faktura) throw new ChybaDobropisu('faktura');

    const polozky = await polozkyKOprave(tx, faktura.id);
    const zbyva = zbyvaZFaktury(faktura, await dobropisyFaktury(tx, faktura.id));
    let radky;
    if (polozky.length) {
      radky = radkyDobropisu(polozky, vyber);
    } else {
      // Faktura bez rozpisu: jeden řádek se vším, co zbývá, sazba z hlavičky.
      if (vyber) throw new ChybaDobropisu('polozky');
      const podil = zbyva / Number(faktura.total_amount);
      const zaklad = round2(Number(faktura.amount) * podil);
      const sazba = Number(faktura.amount) ? Math.round(Number(faktura.vat_amount) / Number(faktura.amount) * 100) : 0;
      radky = zbyva > 0 ? [{
        itemId: null, name: faktura.notes ? `Oprava faktury ${faktura.number}: ${faktura.notes}`.slice(0, 200) : `Oprava faktury ${faktura.number}`,
        quantity: 1, unit: 'ks', vatRate: sazba, pricePerUnit: zbyva, amount: zaklad, vatAmount: round2(zbyva - zaklad), total: zbyva,
      }] : [];
    }
    if (!radky.length) throw new ChybaDobropisu('polozky');
    const celkem = round2(radky.reduce((s, r) => s + r.total, 0));
    const zaklad = round2(radky.reduce((s, r) => s + r.amount, 0));
    if (!(celkem > 0) || halere(celkem) > halere(zbyva)) throw new ChybaDobropisu('castka');

    const [rada] = await tx`
      SELECT id FROM invoice_number_series WHERE entity_type = 'dobropis' AND active = TRUE ORDER BY id LIMIT 1`;
    if (!rada) throw new ChybaDobropisu('rada');
    const cislo = await dalsiCisloRady(tx, rada.id, now);
    // Opravné doklady převzaté z POHODY jsou vydané faktury s číslem z téže
    // řady: unikátní index (type, number) by srážku s nimi nepoznal.
    const [obsazeno] = await tx`SELECT 1 FROM accounting_invoices WHERE number = ${cislo} AND type <> 'received' LIMIT 1`;
    if (obsazeno) throw new ChybaDobropisu('rada-obsazena');

    const id = generateId();
    const [dobropis] = await tx`
      INSERT INTO accounting_invoices ${tx({
        id, type: 'dobropis', series_id: rada.id, number: cislo, status: 'Nezaplacena',
        shop_id: faktura.shop_id, order_id: faktura.order_id, project_id: faktura.project_id,
        crm_company_id: faktura.crm_company_id, crm_contact_id: faktura.crm_contact_id,
        client_name: faktura.client_name, client_ico: faktura.client_ico, client_dic: faktura.client_dic,
        client_address: faktura.client_address, client_email: faktura.client_email,
        amount: -zaklad, vat_amount: -round2(celkem - zaklad), total_amount: -celkem, currency: faktura.currency,
        issue_date: dnes, taxable_date: denOpravy, due_date: pridejDny(dnes, 14),
        notes: String(poznamka ?? '').trim().slice(0, 500),
        opravuje_invoice_id: faktura.id, duvod_opravy: duvod,
        account_debit: faktura.account_debit, account_credit: faktura.account_credit,
        pohoda_predkontace: faktura.pohoda_predkontace, pohoda_cleneni_dph: faktura.pohoda_cleneni_dph,
        vat_deductible: faktura.vat_deductible, source: 'rucne', created_by: uzivatelId,
      })}
      RETURNING *`;
    for (const r of radky) {
      await tx`
        INSERT INTO accounting_invoice_items
          (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total, opravuje_item_id)
        VALUES (${id}, ${r.name}, ${r.quantity}, ${r.unit}, ${-r.pricePerUnit}, ${r.vatRate},
                ${-r.amount}, ${-r.vatAmount}, ${-r.total}, ${r.itemId})`;
    }
    // Nezaplacená faktura se s dobropisem rovnou vyrovná, nic se nevrací.
    const zapocet = await zapoctiDobropis(tx, { faktura, dobropis, uzivatelId });
    if (!zapocet) return dobropis;
    const [zapocteny] = await tx`SELECT * FROM accounting_invoices WHERE id = ${dobropis.id}`;
    return zapocteny;
  });
}

/**
 * Výběr položek z formuláře: pole `kusy_<id položky>` (počet kusů), prázdné
 * a nuly se vynechají. Vrací [{ itemId, kusy }].
 */
export function vyberZFormulare(body) {
  const vyber = [];
  for (const [klic, hodnota] of Object.entries(body ?? {})) {
    const m = /^kusy_(\d+)$/.exec(klic);
    if (!m) continue;
    const kusy = Number(String(hodnota ?? '').replace(',', '.').trim());
    if (Number.isFinite(kusy) && kusy > 0) vyber.push({ itemId: Number(m[1]), kusy });
  }
  return vyber;
}
