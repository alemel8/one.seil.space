// Zákazník schválil vydanou nabídku: Přijatá objednávka e-shopu a zálohová
// faktura (karta Rozhodnutí zákazníka na detailu nabídky). Jediná objednávka
// e-shopu, která vzniká v administraci; jinak přicházejí z API e-shopu
// a z importu Toneráčku.
//
// Schvaluje ten, kdo nabídku vyřizuje: právo Vydané nabídky a rozsah její
// poptávky stačí, Přijaté objednávky nepotřebuje (rozhodnutí majitele
// z 6. 12. 2026). Nabídka bez e-shopu (SEIL) a nabídka neaktivního e-shopu
// se jen zaznamená jako Schválená, fakturu obsluha vystaví ručně.
//
// Dál je to běžná objednávka: u převodu zálohová faktura s platebními údaji
// za e-shop (odejde i se SHOP_SENDS_PAYMENT_EMAIL, e-shop o objednávce neví).
// Po zaplacení zálohovky vznikne hned konečná faktura (src/nabidky-po-zaplaceni.js,
// DUZP = den platby) a objednávku vezme expedice podle kadence e-shopu,
// u dobírky hned. Balík podá e-shop (podat-balik si objednávku načte
// z One SEIL). E-shop u ní neodepíše sklad a nepošle potvrzení.
//
// Balík podává e-shop na jméno, e-mail a telefon z fakturace (Dílna:
// src/lib/orderFulfilment.ts), proto formulář nemá jiného příjemce a jméno
// i příjmení jsou povinné (Zásilkovna bez příjmení balík nepřijme).
// Výdejní místo je povinné: na detailu objednávky se doplnit nedá
// a expedice by objednávku bez něj jen držela.
//
// Souběh: vše se zapisuje pod zamkniNabidky (poptávka, pak její nabídky),
// stejně jako odeslání, uložení, odmítnutí a zrušení. Dvojí schválení,
// schválení dvou sourozenců ani schválení během odesílání tak nevytvoří
// dvě objednávky. Zálohovka vzniká pod zámkem objednávky (podZamkemObjednavky).

import { generateId } from './db.js';
import { BrandIncompleteError, brandForShopId } from './brand.js';
import { normalizujIco } from './ares.js';
import { issueProformaForOrder, prideleneCisloObjednavky, upsertCustomerToCRM } from './routes/eshop-api.js';
import { platnyEmail, popisStavu, posunStavu, radek, soucetRadku, zapisUdalost } from './poptavky.js';
import { prazskeDatum } from './prazsky-cas.js';
import {
  OTEVRENE_STAVY, jePoPlatnosti, odesilaSe, popisStavuNabidky, smiAkci, zamkniNabidky, zapisUdalostNabidky,
  zmenaOdOdeslani,
} from './nabidky.js';
import { podZamkemObjednavky } from './vyrizeni-objednavky.js';

/** Platby, které schválení nabízí. Kartou ne: platí se v pokladně e-shopu. Popisky jako API e-shopu. */
export const PLATBY_OBJEDNAVKY = Object.freeze({ transfer: 'Bankovní převod', cod: 'Dobírka' });

/** Proč nabídku teď nejde schválit; texty pro kartu Rozhodnutí zákazníka. */
export const PREKAZKY_SCHVALENI = Object.freeze({
  stav: 'Nabídka je uzavřená (schválená, odmítnutá nebo zrušená).',
  odesilaSe: 'Nabídka se právě odesílá, zkuste to za chvíli.',
  objednavka: 'K poptávce už objednávka vznikla.',
  schvalena: 'Zákazník už k poptávce schválil jinou nabídku.',
  radky: 'Nabídka nemá žádný řádek. Objednávka vzniká z řádků nabídky.',
  identita: 'E-shop nemá vyplněnou identitu e-mailů (Nastavení → Eshopy), bez ní nejde vystavit zálohová faktura ani faktura.',
  rezim: 'U nabídky se teď schvaluje jinak (e-shop se mezitím změnil). Načtěte stránku znovu.',
});

/** Délky polí formuláře (sloupce shop_orders jsou TEXT, tohle jsou rozumné meze). */
const DELKY = Object.freeze({
  jmeno: 100, prijmeni: 100, firma: 200, ico: 20, dic: 20, email: 254, telefon: 50,
  ulice: 200, mesto: 100, psc: 20, stat: 100, vydejni_misto_id: 20, vydejni_misto_nazev: 300,
});

const kc = (n) => `${Number(n || 0).toLocaleString('cs-CZ')} Kč`;

/**
 * Jak se nabídka schvaluje: 'objednavka' (aktivní e-shop poptávky: objednávka
 * a u převodu zálohovka), nebo 'zaznamenat' (bez e-shopu nebo neaktivní
 * e-shop: jen stav Schválená). `eshop` je řádek shops (id, active) nebo nic.
 */
export function rezimSchvaleni(eshop) {
  return eshop?.active ? 'objednavka' : 'zaznamenat';
}

/**
 * Upozornění před schválením (karta je ukáže, server je ověří znovu):
 * { neodeslana, poPlatnosti, zmena }. `zmena` (řádky nebo součet jiné
 * než při posledním odeslání) chce zaškrtnout souhlas zákazníka
 * s aktuálními položkami a cenou.
 */
export function upozorneniSchvaleni(n, polozky, posledniOdeslani, dnes = prazskeDatum(new Date())) {
  return {
    neodeslana: n.stav === 'rozpracovana',
    poPlatnosti: n.stav === 'odeslana' && jePoPlatnosti(n, dnes),
    zmena: n.stav === 'odeslana' && zmenaOdOdeslani(polozky, posledniOdeslani),
  };
}

/**
 * Překážka schválení, nebo null. Identitu e-shopu ověřuje jako POST
 * /api/eshop/orders. `nabidky` jsou všechny nabídky poptávky (id, stav):
 * schválená nabídka bez e-shopu objednávku nemá, druhá by vedla k druhé faktuře.
 */
export async function prekazkaSchvaleni(n, p, polozky, eshop, nabidky = []) {
  if (!smiAkci(n.stav, 'schvalit')) return 'stav';
  if (odesilaSe(n)) return 'odesilaSe';
  if (p.shop_order_id) return 'objednavka';
  if (nabidky.some(x => x.stav === 'schvalena' && x.id !== n.id)) return 'schvalena';
  if (rezimSchvaleni(eshop) === 'zaznamenat') return null;
  if (!polozky?.length) return 'radky';
  try {
    await brandForShopId(eshop.id);
  } catch (err) {
    if (err instanceof BrandIncompleteError) return 'identita';
    throw err;
  }
  return null;
}

/** Předvyplnění formuláře ze snímku zákazníka na nabídce. Jméno se dělí na první slovo a zbytek. */
export function vychoziUdajeObjednavky(n) {
  const jmeno = String(n.jmeno || '').includes('@') ? '' : String(n.jmeno || '').trim();
  const [krestni = '', ...zbytek] = jmeno.split(/\s+/).filter(Boolean);
  return {
    jmeno: krestni, prijmeni: zbytek.join(' '), firma: n.firma || '', ico: n.ico || '', dic: '',
    email: n.email || '', telefon: n.telefon || '',
    ulice: '', mesto: '', psc: '', stat: 'Česká republika',
    vydejni_misto_id: '', vydejni_misto_nazev: '', platba: 'transfer',
  };
}

/**
 * Údaje objednávky z formuláře: { udaje } nebo { chyba: kód }.
 * Kódy: dlouhe, jmeno, email, ico, misto, platba.
 */
export function udajeObjednavkyZFormulare(b = {}) {
  const u = Object.fromEntries(Object.keys(DELKY).map((k) => [k, radek(b[k])]));
  if (Object.entries(DELKY).some(([k, max]) => u[k].length > max)) return { chyba: 'dlouhe' };
  if (!u.jmeno || !u.prijmeni) return { chyba: 'jmeno' };
  if (!u.email || !platnyEmail(u.email)) return { chyba: 'email' };
  if (u.ico) {
    const ico = normalizujIco(u.ico);
    if (!ico) return { chyba: 'ico' };
    u.ico = ico;
  }
  u.dic = u.dic.replace(/\s+/g, '').toUpperCase();
  if (!/^\d{1,10}$/.test(u.vydejni_misto_id) || !u.vydejni_misto_nazev) return { chyba: 'misto' };
  if (!u.stat) u.stat = 'Česká republika';
  const platba = radek(b.platba);
  if (!Object.hasOwn(PLATBY_OBJEDNAVKY, platba)) return { chyba: 'platba' };
  return { udaje: { ...u, platba } };
}

/**
 * Kód dodavatele k řádkům podle poslední objednávky téhož e-shopu se stejným
 * SKU (bez ohledu na velikost písmen). Jinak by vychystávací seznam u každé
 * příze psal „chybí kód dodavatele“. Vrací Map(sku malými → kód).
 */
async function kodyDodavatele(tx, shopId, polozky) {
  const skus = [...new Set(polozky.map((r) => String(r.sku || '').trim().toLowerCase()).filter(Boolean))];
  if (!skus.length) return new Map();
  const radky = await tx`
    SELECT DISTINCT ON (lower(i.sku)) lower(i.sku) AS sku, i.supplier_code
      FROM shop_order_items i
      JOIN shop_orders o ON o.id = i.order_id
     WHERE o.shop_id = ${shopId} AND lower(i.sku) = ANY(${skus}) AND i.supplier_code <> ''
     ORDER BY lower(i.sku), o.created_at DESC, i.id DESC
  `;
  return new Map(radky.map((r) => [r.sku, r.supplier_code]));
}

/** Ostatní otevřené nabídky téže poptávky po schválení zruší (pod týmž zámkem). */
async function zrusSourozence(tx, zamceno, n, uzivatelId) {
  for (const s of zamceno.nabidky) {
    if (s.id === n.id || !OTEVRENE_STAVY.includes(s.stav)) continue;
    await tx`
      UPDATE nabidky SET stav = 'zrusena', rozhodnuto_at = NOW(), modified_by = ${uzivatelId}, modified_at = NOW()
       WHERE id = ${s.id}
    `;
    await zapisUdalostNabidky(tx, s.id, 'rozhodnuti',
      `${popisStavuNabidky(s.stav)} → ${popisStavuNabidky('zrusena')}. Zákazník schválil jinou nabídku (${n.cislo}).`,
      { z: s.stav, na: 'zrusena', schvalena: n.id }, uzivatelId);
  }
}

/** Poptávka po schválení: Objednaná (jen dopředu), lhůta mazání pryč, události. */
async function poptavkaPoSchvaleni(tx, p, { orderId = null, text, detail }, uzivatelId) {
  const stav = posunStavu(p.stav, 'objednana');
  await tx`
    UPDATE poptavky SET shop_order_id = COALESCE(${orderId}, shop_order_id), smazat_po = NULL, stav = ${stav},
           modified_by = ${uzivatelId}, modified_at = NOW()
     WHERE id = ${p.id}
  `;
  await zapisUdalost(tx, p.id, orderId ? 'objednavka' : 'nabidka', text, detail, uzivatelId);
  if (stav !== p.stav) {
    await zapisUdalost(tx, p.id, 'stav', `Stav: ${popisStavu(p.stav)} → ${popisStavu(stav)} (${detail.cislo ? `schválená nabídka ${detail.cislo}` : 'objednávka'})`,
      { z: p.stav, na: stav, automaticky: true }, uzivatelId);
  }
}

/** Společné kontroly pod zámkem. Vrací { n, p, eshop, polozky, upozorneni } nebo { chyba } / { nenalezena }. */
async function kontrolaPodZamkem(tx, zamceno, { potvrzeno, rezim }) {
  const n = zamceno.nabidka;
  const p = zamceno.poptavka;
  const [eshop] = p.shop_id ? await tx`SELECT id, name, slug, active FROM shops WHERE id = ${p.shop_id}` : [];
  const polozky = await tx`
    SELECT sku, nazev, pocet, cena_za_kus, poznamka FROM nabidky_polozky WHERE nabidka_id = ${n.id} ORDER BY poradi, id
  `;
  const prekazka = await prekazkaSchvaleni(n, p, polozky, eshop, zamceno.nabidky);
  if (prekazka) return prekazka === 'objednavka' ? { chyba: prekazka, orderId: p.shop_order_id } : { chyba: prekazka };
  if (rezimSchvaleni(eshop) !== rezim) return { chyba: 'rezim' };
  const [posledni] = await tx`
    SELECT detail FROM nabidky_udalosti WHERE nabidka_id = ${n.id} AND druh = 'odeslana'
     ORDER BY created_at DESC, id DESC LIMIT 1
  `;
  const upozorneni = upozorneniSchvaleni(n, polozky, posledni?.detail ?? null);
  if (upozorneni.zmena && !potvrzeno) return { chyba: 'potvrzeni' };
  return { n, p, eshop, polozky, upozorneni };
}

/** Věta do historie o tom, s jakým upozorněním se schvalovalo. */
function vetaUpozorneni(u) {
  const casti = [];
  if (u.neodeslana) casti.push('nabídka zákazníkovi neodešla');
  if (u.poPlatnosti) casti.push('nabídka byla po platnosti');
  if (u.zmena) casti.push('obsluha potvrdila, že zákazník souhlasí s aktuálními položkami a cenou');
  return casti.length ? ` (${casti.join('; ')})` : '';
}

/**
 * Zákazník schválil nabídku aktivního e-shopu: objednávka z řádků nabídky.
 * Vrací { ok, orderId, orderNumber, upozorneni }, { nenalezena: true }, nebo
 * { chyba: kód } (PREKAZKY_SCHVALENI, 'potvrzeni'; u 'objednavka' i orderId).
 *
 * Číslo z řady e-shopu se při chybě vrátí s celou transakcí. CRM a zálohovka
 * jdou až po commitu: jejich chyba objednávku nezruší, jen skončí
 * v `upozorneni` (crm, zalohovka, zalohovkaEmail) a v historii nabídky.
 */
export async function schvalitNabidku(sql, id, udaje, { uzivatelId = null, potvrzeno = false, log = null } = {}) {
  const platba = PLATBY_OBJEDNAVKY[udaje.platba];
  const zalozena = await sql.begin(async (tx) => {
    const zamceno = await zamkniNabidky(tx, { nabidkaId: id });
    if (!zamceno) return { nenalezena: true };
    const k = await kontrolaPodZamkem(tx, zamceno, { potvrzeno, rezim: 'objednavka' });
    if (!k.n) return k;
    const { n, p, eshop, polozky, upozorneni } = k;

    const orderNumber = await prideleneCisloObjednavky(tx, eshop.id);
    const orderId = generateId();
    const celkem = soucetRadku(polozky);
    const kody = await kodyDodavatele(tx, eshop.id, polozky);
    // Doručení = fakturace: balík jde na zákazníka (viz hlavička souboru).
    await tx`
      INSERT INTO shop_orders (
        id, shop_id, order_number, status, payment_method, shipping_method,
        first_name, last_name, company, ic, dic, email, phone, address, city, zip, country,
        shipping_first_name, shipping_last_name, shipping_company, shipping_phone,
        shipping_address, shipping_city, shipping_zip,
        pickup_point_id, pickup_point_name, total_price, invoice_number, notes, created_by, modified_by
      ) VALUES (
        ${orderId}, ${eshop.id}, ${orderNumber}, 'Přijata', ${platba}, 'Zásilkovna',
        ${udaje.jmeno}, ${udaje.prijmeni}, ${udaje.firma}, ${udaje.ico}, ${udaje.dic}, ${udaje.email},
        ${udaje.telefon}, ${udaje.ulice}, ${udaje.mesto}, ${udaje.psc}, ${udaje.stat},
        ${udaje.jmeno}, ${udaje.prijmeni}, ${udaje.firma}, ${udaje.telefon},
        ${udaje.ulice}, ${udaje.mesto}, ${udaje.psc},
        ${udaje.vydejni_misto_id}, ${udaje.vydejni_misto_nazev}, ${celkem}, '',
        ${`Z nabídky ${n.cislo} (poptávka ${p.cislo}).`}, ${uzivatelId}, ${uzivatelId}
      )
    `;
    for (const r of polozky) {
      const sku = String(r.sku || '');
      await tx`
        INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price)
        VALUES (${orderId}, ${sku}, ${kody.get(sku.trim().toLowerCase()) ?? ''}, ${r.nazev}, ${r.pocet}, ${r.cena_za_kus})
      `;
    }

    await tx`
      UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), shop_order_id = ${orderId}, odesila_od = NULL,
             modified_by = ${uzivatelId}, modified_at = NOW()
       WHERE id = ${n.id}
    `;
    await zapisUdalostNabidky(tx, n.id, 'rozhodnuti',
      `${popisStavuNabidky(n.stav)} → ${popisStavuNabidky('schvalena')}. Zákazník schválil, vytvořena objednávka #${orderNumber} (${platba}, ${kc(celkem)})${vetaUpozorneni(upozorneni)}`,
      { z: n.stav, na: 'schvalena', orderId, orderNumber, platba, celkem, upozorneni }, uzivatelId);
    await zrusSourozence(tx, zamceno, n, uzivatelId);
    await poptavkaPoSchvaleni(tx, p, {
      orderId,
      text: `Zákazník schválil nabídku ${n.cislo}, vytvořena objednávka #${orderNumber} (${platba}, ${kc(celkem)})`,
      detail: { nabidkaId: n.id, cislo: n.cislo, orderId, orderNumber, platba, celkem, radku: polozky.length },
    }, uzivatelId);
    return { ok: true, n, p, eshop, orderId, orderNumber };
  });
  if (!zalozena.ok) return zalozena;

  const { n, p, eshop, orderId, orderNumber } = zalozena;
  const upozorneni = [];
  // Do logu jen identifikátory, ne údaje zákazníka.
  log?.info({ nabidka: id, cislo: n.cislo, poptavka: p.id, shopId: eshop.id, orderId, orderNumber, userId: uzivatelId },
    'Nabídka schválena, objednávka vytvořena');

  // CRM jako u každé objednávky; kontakt přiřazený k nabídce (převzatý
  // z poptávky) má přednost před hledáním podle e-mailu objednávky.
  try {
    let contactId = n.crm_contact_id ?? p.crm_contact_id;
    let companyId = n.crm_company_id ?? p.crm_company_id;
    if (contactId) {
      if (!companyId) {
        const [kontakt] = await sql`SELECT company_id FROM crm_contacts WHERE id = ${contactId}`;
        companyId = kontakt?.company_id ?? null;
      }
      await sql`
        INSERT INTO crm_contact_shops
          (contact_id, shop_id, is_registered, marketing_consent, notifications_consent, active, registered_at, modified_at)
        VALUES (${contactId}, ${eshop.id}, FALSE, FALSE, FALSE, TRUE, NOW(), NOW())
        ON CONFLICT (contact_id, shop_id) DO NOTHING
      `;
    } else {
      ({ contactId, companyId } = await upsertCustomerToCRM(sql, eshop, {
        email: udaje.email, firstName: udaje.jmeno, lastName: udaje.prijmeni, company: udaje.firma,
        phone: udaje.telefon, city: udaje.mesto, country: udaje.stat,
      }));
      if (contactId) {
        await sql`
          UPDATE nabidky SET crm_contact_id = ${contactId}, crm_company_id = COALESCE(crm_company_id, ${companyId})
           WHERE id = ${id} AND crm_contact_id IS NULL
        `;
        const prirazeno = await sql`
          UPDATE poptavky SET crm_contact_id = ${contactId}, crm_company_id = COALESCE(crm_company_id, ${companyId})
           WHERE id = ${p.id} AND crm_contact_id IS NULL
        `;
        if (prirazeno.count) await zapisUdalost(sql, p.id, 'kontakt', 'Kontakt v CRM přiřazen podle objednávky', { contactId }, uzivatelId);
      }
    }
    if (contactId || companyId) {
      await sql`UPDATE shop_orders SET crm_contact_id = ${contactId}, crm_company_id = ${companyId} WHERE id = ${orderId}`;
    }
  } catch (err) {
    log?.warn({ err, nabidka: id, orderId }, 'CRM u objednávky z nabídky selhalo (nekritické)');
    upozorneni.push('crm');
    await zapisUdalostNabidky(sql, id, 'upozorneni', 'Zápis zákazníka do CRM se nepovedl. Kontakt přiřaďte ručně.', {}, uzivatelId)
      .catch(() => {});
  }

  if (udaje.platba === 'transfer') {
    const z = await vystavZalohovou(sql, log, { nabidkaId: id, orderId, orderNumber, email: udaje.email, uzivatelId });
    if (z !== 'ok') upozorneni.push(z);
  }

  return { ok: true, orderId, orderNumber, upozorneni };
}

/**
 * Zálohová faktura k objednávce z nabídky, s QR a e-mailem za e-shop.
 * Pod zámkem objednávky (týž jako vyřízení): souběh se schválením
 * a s tlačítkem na kartě řetězu vystaví jedinou. Výsledek jde do historie
 * nabídky. Vrací 'ok', 'uz' (už existovala), 'zalohovka' nebo 'zalohovkaEmail'.
 */
export async function vystavZalohovou(sql, log, { nabidkaId, orderId, orderNumber, email, uzivatelId = null }) {
  const z = await podZamkemObjednavky(sql, orderId, () =>
    issueProformaForOrder(sql, log ?? { error() {} }, orderId, { poslatVzdy: true }));
  if (!z.proforma) {
    await zapisUdalostNabidky(sql, nabidkaId, 'upozorneni',
      `Zálohovou fakturu k objednávce #${orderNumber} se nepodařilo vystavit: ${z.chyba?.message || 'neznámá chyba'}. Vystavte ji v kartě Navázané doklady.`,
      {}, uzivatelId);
    return 'zalohovka';
  }
  if (z.chyba) {
    await zapisUdalostNabidky(sql, nabidkaId, 'upozorneni',
      `Zálohová faktura ${z.proforma.number} je vystavená, ale e-mail na ${email} neodešel: ${z.chyba.message || 'neznámá chyba'}. Pošlete ji z detailu faktury.`,
      { proformaId: z.proforma.id }, uzivatelId);
    return 'zalohovkaEmail';
  }
  if (!z.odeslano) return 'uz';
  await zapisUdalostNabidky(sql, nabidkaId, 'objednavka', `Zálohová faktura ${z.proforma.number} odeslána na ${email}`,
    { orderId, proformaId: z.proforma.id }, uzivatelId);
  return 'ok';
}

/**
 * Schválení nabídky bez e-shopu (SEIL) nebo neaktivního e-shopu: jen stav
 * Schválená, ostatní otevřené nabídky Zrušené a poptávka bez lhůty mazání.
 * Fakturu obsluha vystaví ručně ve Vydaných fakturách. Vrací { ok },
 * { nenalezena }, nebo { chyba }.
 */
export async function zaznamenatSchvaleni(sql, id, { uzivatelId = null, potvrzeno = false, log = null } = {}) {
  const vysledek = await sql.begin(async (tx) => {
    const zamceno = await zamkniNabidky(tx, { nabidkaId: id });
    if (!zamceno) return { nenalezena: true };
    const k = await kontrolaPodZamkem(tx, zamceno, { potvrzeno, rezim: 'zaznamenat' });
    if (!k.n) return k;
    const { n, p, polozky, upozorneni } = k;
    const celkem = soucetRadku(polozky);
    await tx`
      UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), odesila_od = NULL,
             modified_by = ${uzivatelId}, modified_at = NOW()
       WHERE id = ${n.id}
    `;
    await zapisUdalostNabidky(tx, n.id, 'rozhodnuti',
      `${popisStavuNabidky(n.stav)} → ${popisStavuNabidky('schvalena')}. Zákazník schválil za ${kc(celkem)}, fakturu je potřeba vystavit ručně ve Vydaných fakturách${vetaUpozorneni(upozorneni)}`,
      { z: n.stav, na: 'schvalena', celkem, upozorneni }, uzivatelId);
    await zrusSourozence(tx, zamceno, n, uzivatelId);
    await poptavkaPoSchvaleni(tx, p, {
      text: `Zákazník schválil nabídku ${n.cislo} (${kc(celkem)}). Fakturu je potřeba vystavit ručně.`,
      detail: { nabidkaId: n.id, cislo: n.cislo, celkem },
    }, uzivatelId);
    return { ok: true, n, p };
  });
  if (vysledek.ok) {
    log?.info({ nabidka: id, cislo: vysledek.n.cislo, poptavka: vysledek.p.id, userId: uzivatelId }, 'Schválení nabídky zaznamenáno');
    return { ok: true };
  }
  return vysledek;
}
