// Zakázky na míru pro testy: e-shop s nastavením poptávek, pletařka, poptávka
// s oslovením a nabídka. Jen smyšlené údaje na doméně na-miru-test.cz (e-mail
// z procesu testu bez RESEND_API_KEY skončí v [DEV EMAIL]), po sobě uklidí.
//
//   const z = zakazkyKTestu(sql);
//   const shop = await z.eshop({ vyrobni_kroky: true });
//   const { p, pl, o, n } = await z.nabidka(shop, { osloveni: { cena_prace: 800 } });
//   after(() => z.uklid());

import crypto from 'node:crypto';
import { registrujUcetEshopu, zalozPletarku } from '../../src/pletarky.js';
import { zalozNabidku } from '../../src/nabidky.js';
import { zalozPoptavku } from '../../src/poptavky.js';

export const PRIZE = Object.freeze({ sku: 'Prize-1', nazev: 'Příze Merino', pocet: 3, cenaZaKus: 300, poznamka: '' });
export const PRACE = Object.freeze({ sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1, cenaZaKus: 2500, poznamka: '' });

export function zakazkyKTestu(sql) {
  const r = crypto.randomBytes(4).toString('hex');
  const shopIds = [];
  let poradi = 0;

  /** E-shop s identitou e-mailů. `nastaveni` = sloupce shop_poptavky (null = žádné), `sloupce` = sloupce shops. */
  async function eshop(nastaveni = null, sloupce = {}) {
    const klic = `nm${++poradi}-${r}`;
    const [s] = await sql`
      INSERT INTO shops ${sql({
        slug: klic, name: `Dílna ${klic}`, url: 'https://www.na-miru-test.cz', active: true,
        email_from_name: `Dílna ${klic}`, email_from_address: 'noreply@na-miru-test.cz', email_reply_to: `obchod-${klic}@na-miru-test.cz`,
        ...sloupce,
      })} RETURNING *`;
    shopIds.push(s.id);
    if (nastaveni) await sql`INSERT INTO shop_poptavky ${sql({ shop_id: s.id, ...nastaveni })}`;
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${klic}, '', ${s.id}, 'objednavka', ${`${r}${poradi}xNNNN`}, 0, 4, TRUE)`;
    return s;
  }

  /** Spolupracující pletařka e-shopu: { id, email }. */
  async function pletarka(shop, profil = {}) {
    const email = `pletarka-${++poradi}-${r}@na-miru-test.cz`;
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, shop, { email, jmeno: 'Marie', prijmeni: 'Smyšlená', telefon: '+420 608 000 111' });
      return zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', emailOverenAt: new Date(),
        profil: { vydejni_misto_id: '4321', vydejni_misto: 'Jihlava (trafika)', ...profil },
      });
    });
    return { id: p.id, email };
  }

  /**
   * Poptávka: { p, pl, o }. `osloveni` = sloupce oslovení jedné pletařky, výchozí
   * vybraná bez ceny a termínu; null = nikdo. Zbytek jsou údaje pro zalozPoptavku().
   */
  async function poptavka(shop, { polozky = [PRIZE], osloveni = null, ...pole } = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Svetr ${r}`, jmeno: 'Jana Zákaznice',
      email: `zakaznice-${++poradi}-${r}@na-miru-test.cz`, telefon: '777 000 111', firma: '', ico: '', jazyk: 'cs', zprava: '',
      udaje: [], polozky, ...pole,
    });
    if (!osloveni) return { p, pl: null, o: null };
    const pl = await pletarka(shop);
    return { p, pl, o: await oslov(p, pl, osloveni) };
  }

  /** Oslovení pletařky u poptávky, výchozí vybraná. Vrací id. */
  async function oslov(p, pl, sloupce = {}) {
    const [o] = await sql`INSERT INTO poptavky_pletarky ${sql({ poptavka_id: p.id, pletarka_id: pl.id, stav: 'vybrana', ...sloupce })} RETURNING id`;
    return o.id;
  }

  /** Poptávka a k ní první nabídka: { p, pl, o, n }. */
  async function nabidka(shop, data = {}) {
    const zaklad = await poptavka(shop, data);
    return { ...zaklad, n: await zalozNabidku(sql, zaklad.p.id) };
  }

  async function uklid() {
    if (!shopIds.length) return;
    const objednavky = (await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${shopIds})`).map((o) => o.id);
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    if (objednavky.length) {
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${objednavky})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    }
    await sql`DELETE FROM pletarky WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@na-miru-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
  }

  return { r, eshop, pletarka, poptavka, oslov, nabidka, uklid };
}
