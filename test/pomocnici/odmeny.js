// Odměny pletařkám v testech: zakázka s nárokem na odměnu, její doklady
// a pohyby v bance. Staví na test/pomocnici/na-miru.js, všechno je smyšlené
// a po sobě uklidí.
//
//   const od = odmenyKTestu(sql);
//   const shop = await od.eshop();
//   const x = await od.zakazka(shop);                       // předaná a převzatá, bez IČO
//   const { id, cislo } = await od.schval(x);               // Doklad o odměně
//   after(() => od.uklid());

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { MEDIA_DIR } from '../../src/attachments.js';
import { pridejDny } from '../../src/prazsky-cas.js';
import { bezOdmeny, odpojPlatbuOdFaktury, podkladySchvaleni, schvalitOdmenu, udajeKVyplate } from '../../src/pletarky-odmeny.js';
import { zakazkyKTestu } from './na-miru.js';
import { pozadavky, prihlas } from './server.js';

export const NOW = new Date('2027-03-10T10:00:00Z');
export const DNES = '2027-03-10';
/** Den o `n` dnů vedle dneška testu a okamžik v ten den dopoledne. */
export const den = (n) => pridejDny(DNES, n);
export const kdy = (n) => new Date(`${den(n)}T10:00:00Z`);

export const ICO = '27082440';
export const UCET = '19-2000145399/0800';
export const IBAN = 'CZ6508000000192000145399';
export const JINY_UCET = '2000145399/0800';
export const JINY_IBAN = 'CZ7908000000002000145399';
export const UDAJE = Object.freeze({
  jmeno: 'Drahomíra Smyšlená', ulice: 'Vymyšlená 12', mesto: 'Tajnov', psc: '19876', narozeni: '1979-11-23', ucet: UCET, iban: IBAN,
});
/** Pletařka, za kterou vystavujeme vyúčtování. */
export const S_VYUCTOVANIM = Object.freeze({
  profil: { ico: ICO }, udaje: { narozeni: null, vyuctovani_at: kdy(-50), vyuctovani_zneni: '2026-12-28' },
});
/** Závazné potvrzení na 800 Kč. */
export const smlouva = (data = {}) => ({
  potvrzeno_at: kdy(-40), potvrzeni: { cena: 800, termin: den(-10), prizeDo: den(-35), pletarkaPlatceDph: false, ...data },
});

/**
 * ARES naoko pro src/ares.js: { dotazy, fetchImpl }. `stav` = 'plati' | 'zanikla'
 * | 'neni' | 'nezjisteno' (neodpovídá), `platce` = plátce DPH. Odpověď si modul
 * pamatuje den, jiná po ní chce zapomenOvereni().
 */
export function aresNaoko({ stav = 'plati', platce = false } = {}) {
  const dotazy = [];
  const odpoved = (status, telo) => ({ ok: status === 200, status, json: async () => telo });
  const fetchImpl = async (url) => {
    dotazy.push(String(url));
    if (stav === 'nezjisteno') throw new Error('ARES neodpovídá');
    if (!String(url).includes('ekonomicke-subjekty-rzp/')) return odpoved(200, { seznamRegistraci: { stavZdrojeDph: platce ? 'AKTIVNI' : 'NEEXISTUJICI' } });
    if (stav === 'neni') return odpoved(404, {});
    return odpoved(200, { zaznamy: [{ zivnosti: [{ druhZivnosti: 'L', ...(stav === 'zanikla' ? { datumZaniku: '2020-01-01' } : {}) }] }] });
  };
  return { dotazy, fetchImpl };
}

/**
 * U zakázek pletařky, o jejichž odměně ještě nikdo nerozhodl, zapíše, že za ně
 * nic nedostane. Do té doby jí profil ani poptávku smazat nejde. Kdo to použije,
 * uklidí po sobě i pletarky_odmeny.
 */
export async function bezOdmen(sql, pletarkaId) {
  const osloveni = await sql`
    SELECT id FROM poptavky_pletarky o WHERE pletarka_id = ${pletarkaId} AND stav IN ('vybrana', 'zrusena')
       AND NOT EXISTS (SELECT 1 FROM pletarky_odmeny odm WHERE odm.osloveni_id = o.id AND odm.stav <> 'storno') ORDER BY id`;
  for (const { id } of osloveni) {
    const v = await bezOdmeny(sql, { osloveniId: id, duvod: 'Zkouška' });
    assert.ok(v.ok || v.duvod === 'narok', JSON.stringify(v));
  }
}

export function odmenyKTestu(sql) {
  const z = zakazkyKTestu(sql);
  const { r } = z;
  const uzivatele = [];
  const sezeni = [];
  const faktury = [];
  const uctenky = [];
  const shopIds = [];
  /** Začátek čísel přijatých faktur, ať se nepotkají s těmi z jiného souboru testů. */
  const zacatek = `27${crypto.randomInt(1e4, 1e5)}`;
  let poradi = 0;
  let ucetBanky = null;

  /** E-shop s výrobními kroky. `nastaveni` = další sloupce shop_poptavky. */
  async function eshop(nastaveni = {}) {
    const shop = await z.eshop({ vyrobni_kroky: true, ...nastaveni });
    shopIds.push(shop.id);
    return shop;
  }

  /** Člověk z obsluhy, bez práv. Vrací id. */
  async function uzivatel(sloupce = {}) {
    const [u] = await sql`INSERT INTO users ${sql({
      email: `odmeny-${++poradi}-${r}@example.invalid`, password_hash: 'x', first_name: 'Olga', last_name: 'Obsluhová', is_admin: false, is_active: true, ...sloupce,
    })} RETURNING id`;
    uzivatele.push(u.id);
    return u.id;
  }

  /** Přihlášený člověk z obsluhy: { id, cookie, get, post }. `prava` = { klíč: ano/ne } z katalogu v src/access.js. */
  async function clovek(sloupce = {}, prava = {}) {
    const id = await uzivatel(sloupce);
    for (const [klic, ma] of Object.entries(prava)) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${id}, ${klic}, ${ma})`;
    const { sid, cookie } = await prihlas(sql, id);
    sezeni.push(sid);
    return { id, cookie, ...pozadavky(cookie) };
  }

  /** Spolupracující pletařka: { id, email, contact_id }. `udaje` = údaje k výplatě přes UDAJE, null = nic nevyplnila. */
  async function pletarka(shop, { profil: { platce_dph: platceDph = false, ...profil } = {}, udaje = {} } = {}) {
    const pl = await z.pletarka(shop, profil);
    const [p] = await sql`UPDATE pletarky SET platce_dph = ${platceDph} WHERE id = ${pl.id} RETURNING contact_id`;
    if (udaje) await sql`INSERT INTO pletarky_vyplatni_udaje ${sql({ pletarka_id: pl.id, ...UDAJE, ...udaje })}`;
    return { ...pl, contact_id: p.contact_id };
  }

  /**
   * Zakázka na čepici za 800 Kč: { shop, p, pl, o (id oslovení) }. Výchozí je
   * závazně potvrzená, předaná před 20 dny a převzatá před 16. `osloveni`
   * přepíše sloupce oslovení, `stav` poptávku, `pl` použije hotovou pletařku.
   */
  async function zakazka(shop, { stav = 'odeslana_zakaznikovi', osloveni = {}, co = 'Čepice', pl = null, profil, udaje, poptavka = {} } = {}) {
    const { p } = await z.poptavka(shop, { udaje: co ? [{ klic: 'druh', popisek: 'Co uplést', hodnota: co }] : [], polozky: [], ...poptavka });
    await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
    const kdo = pl ?? await pletarka(shop, { profil, udaje });
    const o = await z.oslov(p, kdo, {
      cena_prace: 800, termin: den(-10), odeslano_at: kdy(-46), odpoved_at: kdy(-45), rozhodnuto_at: kdy(-44), ...smlouva(),
      predano_at: kdy(-20), doruceno_at: kdy(-16), ...osloveni,
    });
    return { shop, p, pl: kdo, o: Number(o) };
  }

  /** Další pletařka u poptávky zakázky `x`, výchozí vybraná (po výměně ta nová). Vrací novou zakázku. */
  async function dalsi(x, { osloveni = {}, profil, udaje } = {}) {
    const pl = await pletarka(x.shop, { profil, udaje });
    return { shop: x.shop, p: x.p, pl, o: Number(await z.oslov(x.p, pl, { cena_prace: 800, termin: den(5), rozhodnuto_at: kdy(-2), ...osloveni })) };
  }

  /** Schválí tak, jak to udělá stránka: s dnešním druhem a verzí údajů. `volby` přepíší cokoli, `db` = jiné spojení. */
  async function schval(x, volby = {}, db = sql) {
    const { doklad, zmeneno } = await stranka(x);
    return schvalitOdmenu(db, { osloveniId: x.o, castka: 800, druh: doklad, zmeneno, now: NOW, ares: aresNaoko(), ...volby });
  }
  /** Co stránka schválení pošle zpátky: { doklad, zmeneno }. */
  async function stranka(x) {
    const podklady = await podkladySchvaleni(sql, x.o, { now: NOW, ares: aresNaoko() });
    return { doklad: podklady?.doklad, zmeneno: (await udajeKVyplate(sql, x.pl.id)).zmeneno };
  }

  const odmena = async (id) => (await sql`
    SELECT *, predano::text AS predano, vystaveno::text AS vystaveno, splatnost::text AS splatnost, vyplaceno_dne::text AS vyplaceno_dne
      FROM pletarky_odmeny WHERE id = ${id}`)[0];
  /** Všechny odměny zakázky, i zrušené, jak vznikaly. */
  const odmeny = async (x) => [...await sql`SELECT id, stav, druh, cislo FROM pletarky_odmeny WHERE osloveni_id = ${x.o} ORDER BY id`];
  const uctenkaPodleId = async (id) => (await sql`SELECT *, receipt_date::text AS receipt_date FROM receipts WHERE id = ${id}`)[0];
  const fakturaPodleId = async (id) => (await sql`
    SELECT *, issue_date::text AS issue_date, due_date::text AS due_date, paid_date::text AS paid_date FROM accounting_invoices WHERE id = ${id}`)[0];
  /** Události odměny v historii poptávky: { text, detail, created_by }. */
  const udalosti = async (x) => [...await sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${x.p.id} AND detail->>'akce' = 'odmena' ORDER BY id`];

  /**
   * Kolik je u e-shopů tohohle testu odměn, dokladů, událostí a přidělených čísel.
   * Porovnání před zápisem a po něm: vedle běží jiné testy, celé tabulky se měnit smějí.
   * Řada Dokladů o odměně je společná, hlídá se v roce, který nikdo jiný nepoužívá.
   */
  const pocty = async () => (await sql`
    WITH zakazky AS (SELECT id, cislo FROM poptavky WHERE shop_id = ANY(${shopIds})),
         rady AS (SELECT v.rada FROM pletarky_vyplatni_udaje v JOIN pletarky p ON p.id = v.pletarka_id WHERE p.shop_id = ANY(${shopIds}) AND v.rada IS NOT NULL)
    SELECT (SELECT COUNT(*)::int FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})) AS odmeny,
           (SELECT COUNT(*)::int FROM receipts WHERE notes IN (SELECT 'Odměna za zakázku ' || cislo FROM zakazky)) AS uctenky,
           (SELECT COUNT(*)::int FROM accounting_invoices WHERE shop_id = ANY(${shopIds})) AS faktury,
           (SELECT COUNT(*)::int FROM poptavky_udalosti WHERE poptavka_id IN (SELECT id FROM zakazky)) AS udalosti,
           (SELECT COUNT(*)::int FROM rady) AS rady,
           (SELECT COALESCE(SUM(posledni), 0)::int FROM interni_rady WHERE druh IN (SELECT 'VU' || rada FROM rady)) AS cisla`)[0];

  /** Účtenka, která s odměnou nemá nic společného. */
  async function uctenka(sloupce = {}) {
    const [u] = await sql`INSERT INTO receipts ${sql({
      number: `UCT-${r}-${++poradi}`, vendor: 'Obchod', receipt_date: den(-5), amount: 800, total_amount: 800, payment_method: 'Převodem', ...sloupce,
    })} RETURNING id, public_id, number`;
    uctenky.push(u.id);
    return u;
  }

  /** Přijatá faktura od pletařky s IČO na 800 Kč. */
  async function faktura(sloupce = {}) {
    const id = `ODM-${r}-${++poradi}`;
    const [f] = await sql`INSERT INTO accounting_invoices ${sql({
      id, type: 'received', number: `F${poradi}-${r}`, supplier_number: `${zacatek}${String(poradi).padStart(3, '0')}`, supplier: 'Drahomíra Smyšlená', supplier_ico: ICO,
      issue_date: den(-10), due_date: den(4), amount: 800, vat_amount: 0, total_amount: 800, currency: 'CZK', status: 'Nezaplacena', ...sloupce,
    })} RETURNING id, public_id, number, supplier_number`;
    faktury.push(id);
    return f;
  }

  /** Účet v bance pro pohyby tohohle testu: { id, account_number }. */
  async function ucetVBance() {
    ucetBanky ??= (await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Odměny ${r}`}, 'Fio banka', ${`8${crypto.randomInt(1e8, 9e8)}/2010`}, 'CZK') RETURNING id, account_number`)[0];
    return ucetBanky;
  }

  /** Pohyb v bance, jak ho uloží stahování z Fio: ničemu ještě nepatří. Výchozí je odchozí platba 800 Kč. Vrací id. */
  async function pohyb(sloupce = {}) {
    const [t] = await sql`INSERT INTO accounting_bank_transactions ${sql({
      bank_account_id: (await ucetVBance()).id, external_id: `odm-${r}-${++poradi}`, type: 'debit', amount: 800, currency: 'CZK', transaction_date: DNES, ...sloupce,
    })} RETURNING id`;
    return t.id;
  }

  /** Odchozí pohyb v bance spárovaný s dokladem ({ receipt_id } nebo { invoice_id }), jako to dělá párování. Vrací id pohybu. */
  async function zaplat({ receipt_id: uctenkaId = null, invoice_id: fakturaId = null }, { dne = DNES, castka = 800, db = sql } = {}) {
    const { id: ucet } = await ucetVBance();
    const [t] = await db`
      INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date, matched_receipt_id, matched_invoice_id)
      VALUES (${ucet}, 'debit', ${castka}, 'CZK', ${dne}, ${uctenkaId}, ${fakturaId}) RETURNING id`;
    if (uctenkaId) await db`UPDATE receipts SET bank_tx_id = ${t.id} WHERE id = ${uctenkaId}`;
    if (fakturaId) await db`UPDATE accounting_invoices SET bank_transaction_id = ${t.id}, status = 'Zaplacena', paid_date = ${dne} WHERE id = ${fakturaId}`;
    return t.id;
  }

  /** Schválená odměna je vyřízená: doklad má PDF (jen cestu k němu) a je zaplacený. Vrací id pohybu v bance. */
  async function vyrid(id) {
    const { receipt_id: uctenkaId, invoice_id: fakturaId, k_vyplate: castka } = await odmena(id);
    const pdf = `odmena-${r}-${++poradi}.pdf`;
    if (uctenkaId) await sql`UPDATE receipts SET attachment_path = ${pdf} WHERE id = ${uctenkaId}`;
    if (fakturaId) await sql`UPDATE accounting_invoices SET attachment_path = ${pdf} WHERE id = ${fakturaId}`;
    return zaplat({ receipt_id: uctenkaId, invoice_id: fakturaId }, { castka });
  }

  /** Zruší párování pohybu s dokladem jako stránka Banka: odměna je zase nezaplacená. */
  const odpojPlatbu = (pohybId) => sql.begin(async (tx) => {
    const [t] = await tx`SELECT matched_receipt_id, matched_invoice_id FROM accounting_bank_transactions WHERE id = ${pohybId} FOR UPDATE`;
    if (t.matched_invoice_id) await odpojPlatbuOdFaktury(tx, t.matched_invoice_id, pohybId);
    if (t.matched_receipt_id) await tx`UPDATE receipts SET bank_tx_id = NULL WHERE id = ${t.matched_receipt_id}`;
    await tx`UPDATE accounting_bank_transactions SET matched_receipt_id = NULL, matched_invoice_id = NULL WHERE id = ${pohybId}`;
  });

  async function uklid() {
    const vlastni = await sql`SELECT receipt_id, invoice_id FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})`;
    uctenky.push(...vlastni.map((o) => o.receipt_id).filter(Boolean));
    faktury.push(...vlastni.map((o) => o.invoice_id).filter(Boolean));
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})`;
    const soubory = [
      ...await sql`DELETE FROM receipts WHERE id = ANY(${uctenky}) RETURNING attachment_path`,
      ...await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury}) RETURNING attachment_path`,
    ].map((d) => d.attachment_path).filter(Boolean);
    if (ucetBanky) {
      await sql`DELETE FROM interni_doklady WHERE bank_transaction_id IN (SELECT id FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky.id})`;
      await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetBanky.id}`;
      await sql`DELETE FROM accounting_bank_imports WHERE bank_account_id = ${ucetBanky.id}`;
      await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetBanky.id}`;
    }
    await z.uklid();
    if (sezeni.length) await sql`DELETE FROM session WHERE sid = ANY(${sezeni})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    // Jen jméno, stejně jako přílohu čte aplikace: cesta v databázi nesmí smazat nic mimo složku s doklady.
    for (const soubor of soubory) await unlink(path.join(MEDIA_DIR, path.basename(soubor))).catch(() => {});
  }

  return {
    r, eshop, uzivatel, clovek, pletarka, zakazka, dalsi, schval, stranka, odmena, odmeny, udalosti, pocty, uctenka, faktura, uctenkaPodleId, fakturaPodleId,
    ucetVBance, pohyb, zaplat, vyrid, odpojPlatbu, uklid,
  };
}
