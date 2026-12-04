// Převod poptávky na Přijatou objednávku e-shopu (karta Objednávka na detailu
// poptávky). Jediná objednávka e-shopu, která vzniká v administraci; jinak
// přicházejí z API e-shopu a z importu Toneráčku.
//
// Dál je to běžná objednávka: u převodu zálohová faktura s platebními údaji
// za e-shop (odejde i se SHOP_SENDS_PAYMENT_EMAIL, e-shop o objednávce neví),
// po zaplacení, u dobírky hned, ji vezme expedice podle kadence e-shopu,
// balík podá e-shop (podat-balik si objednávku načte z One SEIL) a stav
// Vyřízena vystaví fakturu (DPH 21 % shora, součet sedí s nabídkou).
// E-shop u ní neodepíše sklad a nepošle potvrzení.
//
// Balík podává e-shop na jméno, e-mail a telefon z fakturace (Dílna:
// src/lib/orderFulfilment.ts), proto formulář nemá jiného příjemce a jméno
// i příjmení jsou povinné (Zásilkovna bez příjmení balík nepřijme).
// Výdejní místo je povinné: na detailu objednávky se doplnit nedá
// a expedice by objednávku bez něj jen držela.

import { generateId } from './db.js';
import { BrandIncompleteError, brandForShopId } from './brand.js';
import { normalizujIco } from './ares.js';
import { issueProformaForOrder, prideleneCisloObjednavky, upsertCustomerToCRM } from './routes/eshop-api.js';
import { platnyEmail, popisStavu, posunStavu, radek, soucetRadku, zapisUdalost } from './poptavky.js';

/** Platby, které převod nabízí. Kartou ne: platí se v pokladně e-shopu. Popisky jako API e-shopu. */
export const PLATBY_OBJEDNAVKY = Object.freeze({ transfer: 'Bankovní převod', cod: 'Dobírka' });

/** Proč objednávka vzniknout nemůže; texty pro kartu Objednávka. */
export const PREKAZKY_OBJEDNAVKY = Object.freeze({
  objednavka: 'Z poptávky už objednávka vznikla.',
  eshop: 'Poptávka nemá e-shop. Objednávka vždy patří pod e-shop: doplňte ho tužkou v kartě Vyřízení.',
  zrusena: 'Poptávka je zrušená. Pokud zákazník přece jen objednává, změňte nejdřív stav tužkou.',
  radky: 'Nabídka nemá žádný řádek. Objednávka vzniká z řádků nabídky.',
  neaktivni: 'E-shop není aktivní, objednávky z něj expedice nebere.',
  identita: 'E-shop nemá vyplněnou identitu e-mailů (Nastavení → Eshopy), bez ní nejde vystavit zálohová faktura ani faktura.',
});

/** Délky polí formuláře (sloupce shop_orders jsou TEXT, tohle jsou rozumné meze). */
const DELKY = Object.freeze({
  jmeno: 100, prijmeni: 100, firma: 200, ico: 20, dic: 20, email: 254, telefon: 50,
  ulice: 200, mesto: 100, psc: 20, stat: 100, vydejni_misto_id: 20, vydejni_misto_nazev: 300,
});

const kc = (n) => `${Number(n || 0).toLocaleString('cs-CZ')} Kč`;

/**
 * Překážka převodu, nebo null. `eshop` je řádek shops (id, active) nebo nic.
 * Identitu e-shopu ověřuje stejně jako POST /api/eshop/orders (503 bez ní).
 */
export async function prekazkaObjednavky(p, polozky, eshop) {
  if (p.shop_order_id) return 'objednavka';
  if (!p.shop_id || !eshop) return 'eshop';
  if (p.stav === 'zrusena') return 'zrusena';
  if (!polozky?.length) return 'radky';
  if (!eshop.active) return 'neaktivni';
  try {
    await brandForShopId(eshop.id);
  } catch (err) {
    if (err instanceof BrandIncompleteError) return 'identita';
    throw err;
  }
  return null;
}

/** Předvyplnění formuláře z poptávky. Jméno se dělí na první slovo a zbytek. */
export function vychoziUdajeObjednavky(p) {
  const jmeno = String(p.jmeno || '').includes('@') ? '' : String(p.jmeno || '').trim();
  const [krestni = '', ...zbytek] = jmeno.split(/\s+/).filter(Boolean);
  return {
    jmeno: krestni, prijmeni: zbytek.join(' '), firma: p.firma || '', ico: p.ico || '', dic: '',
    email: p.email || '', telefon: p.telefon || '',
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
 * Založí objednávku z poptávky. Vrací { ok, orderId, orderNumber, upozorneni },
 * { nenalezena: true }, nebo { chyba: kód z PREKAZKY_OBJEDNAVKY } (u kódu
 * 'objednavka' i orderId té, která už existuje).
 *
 * Poptávka je v transakci zamčená FOR UPDATE: dvojklik ani druhé okno druhou
 * objednávku nezaloží, druhý požadavek počká a najde ji. Číslo z řady
 * e-shopu se při chybě vrátí s celou transakcí. CRM a zálohovka jdou až po
 * commitu: jejich chyba objednávku nezruší, jen skončí v `upozorneni`
 * (crm, zalohovka, zalohovkaEmail) a v historii poptávky.
 */
export async function objednavkaZPoptavky(sql, id, udaje, { uzivatelId = null, log = null } = {}) {
  const platba = PLATBY_OBJEDNAVKY[udaje.platba];
  const zalozena = await sql.begin(async (tx) => {
    const [p] = await tx`SELECT * FROM poptavky WHERE id = ${id} FOR UPDATE`;
    if (!p) return { nenalezena: true };
    if (p.shop_order_id) return { chyba: 'objednavka', orderId: p.shop_order_id };
    const [eshop] = p.shop_id ? await tx`SELECT id, name, slug, active FROM shops WHERE id = ${p.shop_id}` : [];
    const polozky = await tx`
      SELECT sku, nazev, pocet, cena_za_kus FROM poptavky_polozky WHERE poptavka_id = ${id} ORDER BY poradi, id
    `;
    const prekazka = await prekazkaObjednavky(p, polozky, eshop);
    if (prekazka) return { chyba: prekazka };

    const orderNumber = await prideleneCisloObjednavky(tx, eshop.id);
    const orderId = generateId();
    const celkem = soucetRadku(polozky);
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
        ${`Z poptávky ${p.cislo}.`}, ${uzivatelId}, ${uzivatelId}
      )
    `;
    for (const r of polozky) {
      await tx`
        INSERT INTO shop_order_items (order_id, sku, name, quantity, price)
        VALUES (${orderId}, ${r.sku || ''}, ${r.nazev}, ${r.pocet}, ${r.cena_za_kus})
      `;
    }

    const stav = posunStavu(p.stav, 'objednana');
    await tx`
      UPDATE poptavky SET shop_order_id = ${orderId}, smazat_po = NULL, stav = ${stav},
             modified_by = ${uzivatelId}, modified_at = NOW()
       WHERE id = ${id}
    `;
    await zapisUdalost(tx, id, 'objednavka', `Vytvořena objednávka #${orderNumber} (${platba}, ${kc(celkem)})`,
      { orderId, orderNumber, platba, celkem, radku: polozky.length }, uzivatelId);
    if (stav !== p.stav) {
      await zapisUdalost(tx, id, 'stav', `Stav: ${popisStavu(p.stav)} → ${popisStavu(stav)} (objednávka)`,
        { z: p.stav, na: stav, automaticky: true }, uzivatelId);
    }
    return { ok: true, p, eshop, orderId, orderNumber };
  });
  if (!zalozena.ok) return zalozena;

  const { p, eshop, orderId, orderNumber } = zalozena;
  const upozorneni = [];
  // Do logu jen identifikátory, ne údaje zákazníka.
  log?.info({ poptavka: id, cislo: p.cislo, shopId: eshop.id, orderId, orderNumber, userId: uzivatelId }, 'Objednávka z poptávky vytvořena');

  // CRM jako u každé objednávky; kontakt přiřazený k poptávce má přednost
  // před hledáním podle e-mailu objednávky.
  try {
    let contactId = p.crm_contact_id;
    let companyId = p.crm_company_id;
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
        const prirazeno = await sql`
          UPDATE poptavky SET crm_contact_id = ${contactId}, crm_company_id = COALESCE(crm_company_id, ${companyId})
           WHERE id = ${id} AND crm_contact_id IS NULL
        `;
        if (prirazeno.count) await zapisUdalost(sql, id, 'kontakt', 'Kontakt v CRM přiřazen podle objednávky', { contactId }, uzivatelId);
      }
    }
    if (contactId || companyId) {
      await sql`UPDATE shop_orders SET crm_contact_id = ${contactId}, crm_company_id = ${companyId} WHERE id = ${orderId}`;
    }
  } catch (err) {
    log?.warn({ err, poptavka: id, orderId }, 'CRM u objednávky z poptávky selhalo (nekritické)');
    upozorneni.push('crm');
  }

  if (udaje.platba === 'transfer') {
    const z = await issueProformaForOrder(sql, log ?? { error() {} }, orderId, { poslatVzdy: true });
    if (!z.proforma) {
      upozorneni.push('zalohovka');
      await zapisUdalost(sql, id, 'upozorneni',
        `Zálohovou fakturu k objednávce #${orderNumber} se nepodařilo vystavit: ${z.chyba?.message || 'neznámá chyba'}. Vystavte ji na detailu objednávky.`, {}, uzivatelId);
    } else if (!z.odeslano) {
      upozorneni.push('zalohovkaEmail');
      await zapisUdalost(sql, id, 'upozorneni',
        `Zálohová faktura ${z.proforma.number} je vystavená, ale e-mail na ${udaje.email} neodešel: ${z.chyba?.message || 'neznámá chyba'}. Pošlete ji z detailu faktury.`, {}, uzivatelId);
    } else {
      await zapisUdalost(sql, id, 'objednavka', `Zálohová faktura ${z.proforma.number} odeslána na ${udaje.email}`,
        { orderId, proformaId: z.proforma.id }, uzivatelId);
    }
  }

  return { ok: true, orderId, orderNumber, upozorneni };
}
