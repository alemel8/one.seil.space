// Kolo formuláře záznamu v opravdovém prohlížeči: řádek s jinou hodnotou v každém sloupci, otevřít ?upravit=1, kliknout
// Uložit bez změny a porovnat řádek v databázi. Routy přepisují celý řádek, takže špatně navázaná nebo prázdná hodnota
// by potichu smazala data. Tenhle test hlídá vazbu pole na sloupec na všech převedených stránkách.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/rezim-uprav-kolo.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { unlink } from 'node:fs/promises';
import postgres from 'postgres';
import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { MEDIA_DIR } from '../src/attachments.js';
import { priraditFakturu, uzVyplaceno, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { ICO, NOW, S_VYUCTOVANIM, den, odmenyKTestu } from './pomocnici/odmeny.js';
import { odpovidatNaPotvrzeni } from './pomocnici/potvrzeni.js';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas } from './pomocnici/server.js';

const IGNORUJ = new Set(['modified_at', 'updated_at', 'modified_by']);
// Prohlížeč posílá konce řádků textarea vždycky jako CRLF, to ztráta dat není.
const norm = (v) => (v instanceof Date ? v.toISOString()
  : typeof v === 'string' ? v.replace(/\r\n/g, '\n')
    : v !== null && typeof v === 'object' ? JSON.stringify(v) : v);

const FIRMA_SLOUPCE = ['name', 'ico', 'dic', 'address', 'city', 'zip', 'country', 'phone', 'email', 'bank_account', 'bank_name', 'iban', 'swift',
  'vat_payer', 'invoice_note', 'pohoda_cash_account', 'pohoda_predkontace', 'pohoda_predkontace_prijate',
  'pohoda_predkontace_uctenek', 'pohoda_vymereni_dph', 'gdrive_root_folder_id'];

describe('kolo: Uložit beze změny nechá řádek být', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  let sql, browser, page, session, nastaveni;
  const f = {};

  const radek = (tabulka, id) => async () => (await sql`SELECT * FROM ${sql(tabulka)} WHERE id = ${id}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [f.admin] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin) VALUES (${`kolo-admin-${r}@example.invalid`}, 'x', 'Kolo', ${`Správce ${r}`}, TRUE) RETURNING id`;
    // Všechny systémy jako současní správci při nasazení (migrace 061).
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${f.admin.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    session = await prihlas(sql, f.admin.id);
    [f.clen] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, title, phone, position, bio, address, city, zip, country, bank_account, bank_name, iban, is_admin, is_active)
      VALUES (${`kolo-clen-${r}@example.invalid`}, 'x', 'Jmeno', 'Prijmeni', 'Ing.', '+420 777 000 111', 'Pozice', ${'Bio 1\nBio 2'}, 'Ulice 1', 'Mesto', '602 00', 'Slovensko', '111/0100', 'Banka', 'CZ65', FALSE, TRUE) RETURNING id, public_id`;
    [f.clen2] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, country, is_admin, is_active)
      VALUES (${`kolo-clen2-${r}@example.invalid`}, 'x', 'Spravce', 'Neaktivni', '', TRUE, FALSE) RETURNING id, public_id`;
    [f.shop] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, support_email, support_phone, support_phone_link, tagline, claim, logo_mark_url, logo_wordmark_url, color_primary, color_primary_dark, color_primary_light, color_on_primary_soft, warehouse_email, warehouse_email_bcc, warehouse_dispatch_since, marketing_margin_pct, marketing_pno_alert_pct)
      VALUES (${`kolo-${r}`}, ${`Kolo ${r}`}, 'https://kolo.example.invalid', TRUE, 'Od', 'od@kolo.example.invalid', 'rep@kolo.example.invalid', 'sup@kolo.example.invalid', '+420 1', 'tel:1', 'Tag', 'Claim', 'https://kolo.example.invalid/m.png', 'https://kolo.example.invalid/w.png', '#111111', '#222222', '#333333', '#444444', 'sklad@kolo.example.invalid', 'kopie@kolo.example.invalid', '2026-03-05', 33.33, 12.5) RETURNING id`;
    // Člověk systému je neaktivní správce: výběr ho musí nabídnout, jinak by ho Uložit beze změny vymazal.
    // Automatické rozesílání pletařkám i zakázky z nabídky zapnuté: Uložit beze změny je nesmí vypnout. Odkazy, čísla k práci
    // pletařek, vypnutý štítek v e-mailu a nastavení odměn taky zůstanou.
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky, zakazky_z_nabidky, pletarky_odkaz, prirazka_prace, zakazek_bez_ico, podminky_odkaz, nabidka_priloha, stitek_v_emailu, penezenka_odkaz, faktury_email, odmeny_predkontace, odmeny_cleneni_dph, uchovani_mesicu, formular_aktivni, formular_klic, povolene_domeny, email_upozorneni, vyrizuje)
      VALUES (${f.shop.id}, TRUE, TRUE, TRUE, 'https://kolo.example.invalid/muj-ucet/zakazky', 35, 4, 'https://kolo.example.invalid/podminky-spoluprace', 'https://kolo.example.invalid/podminky.pdf', FALSE, 'https://kolo.example.invalid/muj-ucet/penezenka', 'faktury@kolo.example.invalid', '5Od', 'UN', 18, TRUE, ${`kolo-klic-${r}-0000000000`}, ${['https://kolo.example.invalid', 'http://kolo.example.invalid']}, 'pop@kolo.example.invalid', ${f.clen2.id})`;
    [f.shop2] = await sql`INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address) VALUES (${`kolo2-${r}`}, ${`Kolo2 ${r}`}, 'https://kolo2.example.invalid', FALSE, 'Od', 'od2@kolo.example.invalid') RETURNING id`;
    f.firma = `kolof${r}`; f.firma2 = `kolog${r}`; f.kontakt = `kolok${r}`; f.projekt = `kolop${r}`; f.item = `koloi${r}`; f.fak = `kolofak${r}`; f.fak2 = `kolofag${r}`;
    await sql`INSERT INTO crm_companies (id, name, company_type, ico, dic, country, city, zip, address, email, phone, website, notes, legal_form, founded_date, registration_info, company_status)
      VALUES (${f.firma}, ${`Firma ${r}`}, 'Jiný druh', '11111111', 'CZ11111111', 'Polsko', 'Mesto', '1', 'Adresa', 'a@kolo.example.invalid', '+420 2', 'https://w.example.invalid', ${'Pozn 1\nPozn 2'}, 'a.s.', '2020-01-15', 'C 1', 'Zaniklá')`;
    await sql`INSERT INTO crm_companies (id, name, company_type, country) VALUES (${f.firma2}, ${`Firma2 ${r}`}, 'Zákazník', '')`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, company_id) VALUES (${f.kontakt}, 'Cizi', 'Kontakt', ${f.firma2})`;
    await sql`INSERT INTO projects (id, company_id, name, status, primary_contact_id, start_date, brand_primary_color, brand_secondary_color, brand_fonts, brand_assets_url, brand_notes, billing_payment_terms_days, billing_currency, billing_hourly_rate, billing_notes, notes)
      VALUES (${f.projekt}, ${f.firma}, ${`Projekt ${r}`}, 'Legacy', ${f.kontakt}, '2026-01-10', '#14E6E6', 'modra', 'Inter', 'https://b.example.invalid', 'BN', 0, 'GBP', 1500.55, 'FN', 'PN')`;
    [f.hc] = await sql`INSERT INTO healthchecks (name, url) VALUES (${`hc ${r}`}, 'https://h.example.invalid') RETURNING id`;
    await sql`INSERT INTO project_items (id, project_id, type, name, status, description, hosting_provider, production_url, staging_url, repo_url, tech_stack, shop_id, healthcheck_id, go_live_date, notes)
      VALUES (${f.item}, ${f.projekt}, 'web', ${`Item ${r}`}, 'Legacy', 'D', 'H', 'https://p.example.invalid', 'https://s.example.invalid', 'https://r.example.invalid', 'T', ${f.shop.id}, ${f.hc.id}, '2026-02-02', 'N')`;
    [f.uct] = await sql`INSERT INTO receipts (number, vendor, vendor_ico, amount, vat_amount, total_amount, currency, receipt_date, category, status, payment_method, vat_deductible, notes, account_debit, account_credit)
      VALUES ('U-1', ${`Prodejce ${r}`}, '22222222', 100.10, 21.02, 121.99, 'GBP', '2026-02-02', 'Stará kategorie', 'Zaúčtována', 'Karta', FALSE, 'N', '518', '211') RETURNING id`;
    [f.uct2] = await sql`INSERT INTO receipts (vendor, amount, vat_amount, total_amount, currency, receipt_date, category, status, payment_method)
      VALUES (${`Prodejce2 ${r}`}, 0, 0, 0, 'CZK', '2026-02-02', 'Reprezentace', 'Nezaúčtována', 'Šek') RETURNING id`;
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, supplier_ico, supplier_dic, supplier_address, supplier_city, supplier_zip, supplier_country, amount, vat_amount, total_amount, currency, issue_date, due_date, paid_date, status, notes, account_debit, account_credit, vat_deductible)
      VALUES (${f.fak}, 'received', ${`PF-${r}`}, ${`Dod ${r}`}, '33333333', 'CZ33', 'A', 'B', 'C', 'Rakousko', 1000.55, 210.11, 1210.99, 'GBP', '2026-02-02', '2026-02-16', '2026-02-20', 'Zaplacena', 'N', '518', '321', FALSE)`;
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, amount, vat_amount, total_amount, currency, issue_date, status, supplier_country)
      VALUES (${f.fak2}, 'received', ${`PG-${r}`}, ${`Dod2 ${r}`}, 0, 0, 0, 'CZK', '2026-02-02', 'Nezaplacena', '')`;
    // Smlouva: plná (projekt, kontakt cizí firmy, SLA, typ a stav mimo nabídku) a prázdná.
    f.smlouva = `kolosm${r}`; f.smlouva2 = `kolosn${r}`;
    await sql`INSERT INTO crm_contracts (id, company_id, project_id, contact_id, title, type, status, signed_date, start_date, end_date, notice_days, auto_renew, renew_months,
                                         amount, currency, sla_uptime, sla_response_hours, sla_resolution_hours, sla_support_hours, notes)
      VALUES (${f.smlouva}, ${f.firma}, ${f.projekt}, ${f.kontakt}, ${`Smlouva ${r}`}, 'Starý typ', 'Legacy', '2025-12-01', '2026-01-01', '2026-12-31', 30, TRUE, 12,
              4200.5, 'GBP', 99.95, 4, 24, 'Po–Pá 9–17', ${'Pozn 1\nPozn 2'})`;
    await sql`INSERT INTO crm_contracts (id, company_id, title, status) VALUES (${f.smlouva2}, ${f.firma}, ${`Smlouva2 ${r}`}, 'Aktivní')`;
    // Vydané objednávky: neznámé číslo faktury bez vazby a vazba, jejíž faktura má jiné číslo než uložené.
    f.vo = `kolovo${r}`; f.vo2 = `kolovp${r}`;
    await sql`INSERT INTO hr_work_reports (id, user_id, report_date, title, breakdown, total_amount, currency, status, invoice_number, notes, crm_company_id)
      VALUES (${f.vo}, ${f.clen2.id}, '2026-02-03', 'Ozn', ${'Rozpis 1\nRozpis 2\n'}, 1234.5, 'EUR', 'odeslano', ${`NENI-${r}`}, ${'Pozn 1\nPozn 2'}, ${f.firma})`;
    await sql`INSERT INTO hr_work_report_projects (report_id, project_code) VALUES (${f.vo}, 'K-1'), (${f.vo}, 'K-2')`;
    await sql`INSERT INTO hr_work_report_locations (report_id, city, country) VALUES (${f.vo}, 'Hamburg', 'Německo'), (${f.vo}, 'Brno', '')`;
    await sql`INSERT INTO hr_work_reports (id, user_id, report_date, total_amount, status, invoice_id, invoice_number)
      VALUES (${f.vo2}, ${f.clen.id}, '2026-02-04', 0, 'storno', ${f.fak}, 'STARE-CISLO')`;
    // Poptávky: ruční se vším vyplněným (výrobní stav u e-shopu bez výroby, jazyk mimo nabídku, vyřizuje
    // neaktivní správce, kontakt cizí firmy, nabídka se slevou a dopravou) a z webu jen s e-mailem, bez e-shopu.
    f.pop = `kolopop${r}`; f.pop2 = `kolopoq${r}`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id, zdroj, typ, nazev, stav, jmeno, email, telefon, firma, ico, jazyk, zprava, udaje, zdroj_url,
                                    souhlas_text, souhlas_at, crm_contact_id, crm_company_id, vyrizuje, zhotovitel, nabidka_text, nabidka_plati_do,
                                    nabidka_odeslana_at, poznamka_obsluhy, smazat_po, prijato_at)
      VALUES (${f.pop}, ${`KOLO-${r}`}, ${f.shop.id}, 'rucne', 'Typ', 'Nazev', 'prize_odeslana', 'Jmeno Prijmeni', 'Pop@Kolo.example.invalid', '+420 777 000 333',
              'Firma', '12345679', 'de', ${'Zprava 1\nZprava 2'}, ${sql.json([{ klic: 'kanal', popisek: 'Kanál', hodnota: 'Telefon' }])}, 'https://kolo.example.invalid/f',
              'Souhlas', '2026-02-01T10:00:00Z', ${f.kontakt}, ${f.firma2}, ${f.clen2.id}, 'Pletarka', ${'Text 1\nText 2'}, '2026-03-31', '2026-02-02T09:00:00Z',
              ${'Pozn 1\nPozn 2'}, '2027-02-01', '2026-02-01T09:00:00Z')`;
    await sql`INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus, poznamka)
      VALUES (${f.pop}, 0, 'SKU-1', 'Polozka', 3, 1250, 'P'), (${f.pop}, 1, 'DOPRAVA', 'Doprava', 1, 89, ''), (${f.pop}, 2, '', 'Sleva', 1, -100, 'S')`;
    await sql`INSERT INTO poptavky (id, cislo, zdroj, email, udaje, prijato_at, smazat_po)
      VALUES (${f.pop2}, ${`KOLP-${r}`}, 'formular', 'web@kolo.example.invalid', ${sql.json([{ klic: 'model', popisek: 'Model', hodnota: 'X' }])}, '2026-02-01T09:00:00Z', '2027-02-01')`;
    // Pletařky na e-shopu s výrobními kroky: plná (vyřazená, dovednosti v pořadí číselníku, všechny sloupce
    // včetně těch jen ke čtení) a prázdná (bez dovedností a kapacity). Údaje smyšlené.
    f.pk = `kolopk${r}`; f.pk2 = `kolopl${r}`; f.plet = `koloplet${r}`; f.plet2 = `kolopleu${r}`;
    await sql`INSERT INTO crm_contacts (id, email, first_name, last_name)
      VALUES (${f.pk}, ${`kolo-pletarka-${r}@pletarky-test.cz`}, 'Testovací', 'Pletařka'), (${f.pk2}, ${`kolo-pletarka2-${r}@pletarky-test.cz`}, 'Testovací', 'Prázdná')`;
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, password_backup)
      VALUES (${f.pk}, ${f.shop.id}, TRUE, 'PWDHASH:x'), (${f.pk2}, ${f.shop.id}, TRUE, '')`;
    await sql`INSERT INTO pletarky (id, contact_id, shop_id, stav, email_overen_at, dovednosti, kapacita, region, zkusenost, o_sobe, ico, firma_ares, platce_dph,
                                    vydejni_misto_id, vydejni_misto, souhlas_text, souhlas_at, registrovana_at, smazat_po, poznamka_obsluhy,
                                    pozvanka_odeslana_at, zdroj, externi_id, airtable_ids, novy_ucet)
      VALUES (${f.plet}, ${f.pk}, ${f.shop.id}, 'nespolupracuje', '2026-02-03T08:00:00Z', ${['svetry', 'cepice', 'amigurumi']}, '4+', 'Vysočina', 'Pletu 10 let',
              ${'O mně 1\nO mně 2'}, '12345679', 'Testovací Pletařka s.r.o.', TRUE, '1234', 'Z-BOX Testov', 'Souhlas z formuláře', '2026-02-01T10:00:00Z',
              '2026-02-01T10:00:00Z', '2028-02-29', ${'Pozn 1\nPozn 2'}, '2026-02-04T09:00:00Z', 'import', ${`ext-${r}`}, ${['recKolo1', 'recKolo2']}, TRUE)`;
    await sql`INSERT INTO pletarky (id, contact_id, shop_id, zdroj, smazat_po) VALUES (${f.plet2}, ${f.pk2}, ${f.shop.id}, 'formular-novy', '2027-02-01')`;
    // Plná má i ukázku práce a práci z účtu s fotkou. Soubory na disku jsou, ať jejich formuláře na stránce opravdu leží.
    const [prace] = await sql`INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh, rok, popis)
      VALUES (${f.plet}, ${`prace-${r}`}, 'Testovací svetr', 'svetry', 2025, ${'Popis 1\nPopis 2'}) RETURNING id`;
    f.soubory = [`kolo-ukazka-${r}.jpg`, `kolo-fotka-${r}.jpg`];
    for (const [i, soubor] of f.soubory.entries()) {
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#b45309' } }).jpeg().toFile(path.join(MEDIA_DIR, soubor));
      await sql`INSERT INTO attachments (path, original_name, mime, size, category, sort_order, pletarka_id, pletarka_reference_id)
        VALUES (${soubor}, 'fotka.jpg', 'image/jpeg', 700, ${i ? 'reference' : 'ukazka'}, ${i}, ${f.plet}, ${i ? prace.id : null})`;
    }
    // Vydané nabídky: odeslaná se vším vyplněným (jazyk mimo nabídku, kontakt cizí firmy, sleva
    // a doprava) a prázdná rozpracovaná jen s e-mailem. Jdou s poptávkou (ON DELETE CASCADE).
    f.nab = `kolonab${r}`; f.nab2 = `kolonac${r}`;
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, nazev, jmeno, email, telefon, firma, ico, jazyk, crm_contact_id, crm_company_id,
                                   text, plati_do, dodani_do, odeslana_at, poznamka_obsluhy)
      VALUES (${f.nab}, ${`KQ-${r}`}, ${f.pop}, 'odeslana', 'Nazev', 'Jmeno Prijmeni', 'Pop@Kolo.example.invalid', '+420 777 000 333', 'Firma', '12345679', 'de',
              ${f.kontakt}, ${f.firma2}, ${'Text 1\nText 2'}, '2026-03-31', '2026-04-15', '2026-02-02T09:00:00Z', ${'Pozn 1\nPozn 2'})`;
    await sql`INSERT INTO nabidky_polozky (nabidka_id, poradi, sku, nazev, pocet, cena_za_kus, poznamka)
      VALUES (${f.nab}, 0, 'SKU-1', 'Polozka', 3, 1250, 'P'), (${f.nab}, 1, 'DOPRAVA', 'Doprava', 1, 89, ''), (${f.nab}, 2, '', 'Sleva', 1, -100, 'S')`;
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id, email) VALUES (${f.nab2}, ${`KR-${r}`}, ${f.pop2}, 'web@kolo.example.invalid')`;
    // Nákup: vydaná poptávka Zodpovězená (stav zamčený nabídkou), s kontaktem cizí firmy, neaktivním systémem
    // a měnou mimo nabídku; přijatá nabídka k ní schválená s cenami s DPH a desetinnými řádky; prázdná nabídka.
    f.vp = `kolovp${r}`; f.pn = `kolopn${r}`; f.pn2 = `kolopo${r}`;
    await sql`INSERT INTO nakupni_doklady (id, druh, cislo, stav, nazev, datum, odpoved_do, shop_id, crm_company_id, crm_contact_id, mena, text, poznamka)
      VALUES (${f.vp}, 'vydana_poptavka', ${`KVP-${r}`}, 'zodpovezena', 'Poptavka', '2026-02-05', '2026-02-20', ${f.shop2.id}, ${f.firma}, ${f.kontakt}, 'GBP',
              ${'Text 1\nText 2'}, ${'Pozn 1\nPozn 2'})`;
    await sql`INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka)
      VALUES (${f.vp}, 0, 'Merino', 'M-1', 2.5, 'kg', NULL, 'P'), (${f.vp}, 1, 'Alpaka', '', 1, '', NULL, '')`;
    await sql`INSERT INTO nakupni_doklady (id, druh, cislo, predchozi_id, stav, nazev, datum, plati_do, shop_id, crm_company_id, mena, ceny_s_dph, cislo_dodavatele, text, poznamka)
      VALUES (${f.pn}, 'prijata_nabidka', ${`KPN-${r}`}, ${f.vp}, 'schvalena', 'Nabidka', '2026-02-06', '2026-01-31', ${f.shop.id}, ${f.firma2}, 'EUR', TRUE, 'NAB-1',
              ${'Podminky 1\nPodminky 2'}, 'Pozn')`;
    await sql`INSERT INTO nakupni_doklady_polozky (doklad_id, poradi, nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka)
      VALUES (${f.pn}, 0, 'Merino', 'M-1', 2.5, 'kg', 1234.5, 'P'), (${f.pn}, 1, 'Vzorek', '', 0.125, 'g', 0.1, ''), (${f.pn}, 2, 'Doprava', '', 1, '', NULL, 'zdarma')`;
    await sql`INSERT INTO nakupni_doklady (id, druh, cislo, stav) VALUES (${f.pn2}, 'prijata_nabidka', ${`KPO-${r}`}, 'nova')`;
    // Přijaté objednávky se záložkou Ekonomika: bez ručního nákupu dopravy (NULL = stejně jako prodej) a s ním.
    f.obj = `koloobj${r}`; f.obj2 = `koloobk${r}`;
    for (const id of [f.obj, f.obj2]) {
      await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name, total_price, shipping_method)
        VALUES (${id}, ${f.shop.id}, ${`K${id.slice(-8)}`}, 'Přijata', 'Bankovní převod', 'obj@kolo.example.invalid', 'Jana', 'Kolová', 321, 'Zásilkovna')`;
      await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, cost_price, cost_price_vat_included)
        VALUES (${id}, 'K-1', '11208', 'Toner', 2, 121, 60, FALSE), (${id}, 'DOPRAVA', '', 'Doprava', 1, 79, NULL, NULL)`;
    }
    await sql`INSERT INTO ekonomika_objednavek (order_id, doprava_nakup, upravil, upraveno_at) VALUES (${f.obj2}, 65.29, ${f.clen.id}, '2026-12-16T08:00:00Z')`;
    [nastaveni] = await sql`SELECT * FROM company_settings ORDER BY id LIMIT 1`;
    if (!nastaveni) [f.novaNastaveni] = await sql`INSERT INTO company_settings (name) VALUES ('kolo') RETURNING id`;
    f.nastaveniId = nastaveni?.id ?? f.novaNastaveni.id;

    browser = await puppeteer.launch({ headless: true });
    page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    await page.setCookie({ name: 'sessionId', value: session.cookie.slice('sessionId='.length), domain: new URL(BASE).hostname, path: '/' });
    page.on('dialog', d => d.accept());
    await odpovidatNaPotvrzeni(page, () => 'accept');
  });

  after(async () => {
    await browser?.close();
    for (const soubor of f.soubory ?? []) await unlink(path.join(MEDIA_DIR, soubor)).catch(() => {});
    if (!sql) return;
    if (nastaveni) await sql`UPDATE company_settings SET ${sql(nastaveni, ...FIRMA_SLOUPCE, 'updated_at')} WHERE id = ${nastaveni.id}`;
    else if (f.novaNastaveni) await sql`DELETE FROM company_settings WHERE id = ${f.novaNastaveni.id}`;
    await sql`DELETE FROM session WHERE sid = ${session?.sid ?? ''}`;
    // Řádky a ekonomika objednávky jdou kaskádou s objednávkou.
    await sql`DELETE FROM shop_orders WHERE id = ANY(${[f.obj ?? '', f.obj2 ?? '']})`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${[f.pn ?? '', f.pn2 ?? '']})`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ${f.vp ?? ''}`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${[f.pop ?? '', f.pop2 ?? '']})`;
    await sql`DELETE FROM hr_work_reports WHERE id = ANY(${[f.vo ?? '', f.vo2 ?? '']})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${[f.fak ?? '', f.fak2 ?? '']})`;
    await sql`DELETE FROM receipts WHERE id = ANY(${[f.uct?.id ?? 0, f.uct2?.id ?? 0]})`;
    await sql`DELETE FROM crm_contracts WHERE id = ANY(${[f.smlouva ?? '', f.smlouva2 ?? '']})`;
    await sql`DELETE FROM project_items WHERE id = ${f.item ?? ''}`;
    await sql`DELETE FROM projects WHERE id = ${f.projekt ?? ''}`;
    await sql`DELETE FROM healthchecks WHERE id = ${f.hc?.id ?? 0}`;
    await sql`DELETE FROM crm_contacts WHERE id = ${f.kontakt ?? ''}`;
    await sql`DELETE FROM crm_companies WHERE id = ANY(${[f.firma ?? '', f.firma2 ?? '']})`;
    // Účty a profily pletařek jdou kaskádou s kontaktem.
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${[f.pk ?? '', f.pk2 ?? '']})`;
    await sql`DELETE FROM shops WHERE id = ANY(${[f.shop?.id ?? 0, f.shop2?.id ?? 0]})`;
    await sql`DELETE FROM users WHERE id = ANY(${[f.admin?.id ?? 0, f.clen?.id ?? 0, f.clen2?.id ?? 0]})`;
    await sql.end();
  });

  /** Otevře úpravy, klikne Uložit bez změny a porovná řádek; `ocekavane` = sloupce, které se změnit smějí (záměrné výchozí hodnoty). */
  async function kolo(url, nacti, { ocekavane = {}, tlacitko = '.page-header-akce .upravit-ulozit', pripravit, ulozeno = 'saved=1' } = {}) {
    if (pripravit) await pripravit();
    const pred = await nacti();
    await page.goto(BASE + url, { waitUntil: 'networkidle0' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'load', timeout: 5000 }), page.click(tlacitko)]);
    assert.ok(page.url().includes(ulozeno), `uložení se povedlo, ${page.url()}`);
    const po = await nacti();
    const rozdily = {};
    for (const k of Object.keys(pred)) if (!IGNORUJ.has(k) && norm(pred[k]) !== norm(po[k])) rozdily[k] = norm(po[k]);
    assert.deepEqual(rozdily, ocekavane);
  }

  test('člen, detail', () => kolo(`/lide/tym/${f.clen.public_id}?tab=detail&upravit=1`, radek('users', f.clen.id)));
  test('člen, banka', () => kolo(`/lide/tym/${f.clen.public_id}?tab=banka&upravit=1`, radek('users', f.clen.id)));
  test('člen správce a neaktivní, detail: prázdný stát dostane výchozí', () => kolo(`/lide/tym/${f.clen2.public_id}?tab=detail&upravit=1`, radek('users', f.clen2.id), { ocekavane: { country: 'Česká republika' } }));
  test('člen správce a neaktivní, banka', () => kolo(`/lide/tym/${f.clen2.public_id}?tab=banka&upravit=1`, radek('users', f.clen2.id)));
  for (const tab of ['zakladni', 'identita', 'expedice', 'marketing']) {
    test(`e-shop, ${tab}`, () => kolo(`/nastaveni/eshopy/${f.shop.id}?tab=${tab}&upravit=1`, radek('shops', f.shop.id)));
  }
  // shop_poptavky nemá sloupec id, řádek patří e-shopu (shop_id je primární klíč).
  test('e-shop, poptavky', () => kolo(`/nastaveni/eshopy/${f.shop.id}?tab=poptavky&upravit=1`,
    async () => (await sql`SELECT * FROM shop_poptavky WHERE shop_id = ${f.shop.id}`)[0]));
  test('e-shop vypnutý, zakladni', () => kolo(`/nastaveni/eshopy/${f.shop2.id}?tab=zakladni&upravit=1`, radek('shops', f.shop2.id)));
  test('firma, základní informace', () => kolo(`/crm/firmy/${f.firma}?tab=zakladni&upravit=1`, radek('crm_companies', f.firma)));
  test('firma, poznámky', () => kolo(`/crm/firmy/${f.firma}?tab=poznamky&upravit=1`, radek('crm_companies', f.firma)));
  test('firma s prázdným státem', () => kolo(`/crm/firmy/${f.firma2}?tab=zakladni&upravit=1`, radek('crm_companies', f.firma2), { ocekavane: { country: 'Česká republika' } }));
  test('projekt', () => kolo(`/projekty/${f.projekt}?tab=prehled&upravit=1`, radek('projects', f.projekt)));
  test('projekt, fakturace (měna mimo nabídku zůstane)', () => kolo(`/projekty/${f.projekt}?tab=fakturace&upravit=1`, radek('projects', f.projekt)));
  test('podprojekt', () => kolo(`/projekty/podprojekty/${f.item}?upravit=1`, radek('project_items', f.item)));
  test('smlouva plná (typ, stav a kontakt mimo nabídku zůstanou)', () => kolo(`/crm/smlouvy/${f.smlouva}?upravit=1`, radek('crm_contracts', f.smlouva)));
  test('smlouva prázdná', () => kolo(`/crm/smlouvy/${f.smlouva2}?upravit=1`, radek('crm_contracts', f.smlouva2)));
  test('účtenka', () => kolo(`/ucetnictvi/uctenky/${f.uct.id}?upravit=1`, radek('receipts', f.uct.id)));
  test('účtenka, Reprezentace a forma mimo nabídku: route přepíše formu i odpočet', () => kolo(`/ucetnictvi/uctenky/${f.uct2.id}?upravit=1`, radek('receipts', f.uct2.id), { ocekavane: { payment_method: 'Hotovost', vat_deductible: false } }));
  test('přijatá faktura', () => kolo(`/ucetnictvi/prijate-faktury/${f.fak}?upravit=1`, radek('accounting_invoices', f.fak)));
  test('přijatá faktura s prázdným státem', () => kolo(`/ucetnictvi/prijate-faktury/${f.fak2}?upravit=1`, radek('accounting_invoices', f.fak2), { ocekavane: { supplier_country: 'Česká republika' } }));

  // Zamčená pole formulář jen ukáže a neposílá (src/doklad-odmeny.js), uložení je nesmí vymazat.
  describe('doklad k odměně pletařky', () => {
    let od;
    const ids = {};
    before(async () => {
      od = odmenyKTestu(sql);
      const shop = await od.eshop({ odmeny_predkontace: '518100', odmeny_cleneni_dph: 'UN' });
      const odmena = async (v) => { assert.equal(v.ok, true, JSON.stringify(v)); return od.odmena(v.id); };
      ids.doklad = (await odmena(await od.schval(await od.zakazka(shop)))).receipt_id;
      const zrusena = await odmena(await od.schval(await od.zakazka(shop)));
      await odmena(await zrusitOdmenu(sql, { id: zrusena.id, duvod: 'Omyl', now: NOW }));
      ids.zruseny = zrusena.receipt_id;
      ids.vyuctovani = (await odmena(await od.schval(await od.zakazka(shop, S_VYUCTOVANIM)))).invoice_id;
      const faktura = await od.faktura({ amount: 661.16, vat_amount: 138.84, notes: 'Poznámka', supplier_country: 'Česká republika' });
      ids.vlastni = (await odmena(await priraditFakturu(sql, { osloveniId: (await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } })).o, invoiceId: faktura.id, now: NOW }))).invoice_id;
      const uctenka = await od.uctenka({ vat_amount: 0, notes: 'Poznámka', vendor_ico: '87654321' });
      ids.driv = (await odmena(await uzVyplaceno(sql, { osloveniId: (await od.zakazka(shop)).o, receiptId: uctenka.id, castka: 800, kVyplate: 800, vyplacenoDne: den(-3), now: NOW }))).receipt_id;
    });
    after(() => od?.uklid());
    test('Doklad o odměně', () => kolo(`/ucetnictvi/uctenky/${ids.doklad}?upravit=1`, radek('receipts', ids.doklad)));
    test('zrušený Doklad o odměně', () => kolo(`/ucetnictvi/uctenky/${ids.zruseny}?upravit=1`, radek('receipts', ids.zruseny)));
    test('vyúčtování', () => kolo(`/ucetnictvi/prijate-faktury/${ids.vyuctovani}?upravit=1`, radek('accounting_invoices', ids.vyuctovani)));
    test('vlastní faktura pletařky', () => kolo(`/ucetnictvi/prijate-faktury/${ids.vlastni}?upravit=1`, radek('accounting_invoices', ids.vlastni)));
    test('účtenka z Už vyplaceno', () => kolo(`/ucetnictvi/uctenky/${ids.driv}?upravit=1`, radek('receipts', ids.driv)));
  });
  const objednavka = (id) => async () => ({
    ...(await radek('hr_work_reports', id)()),
    kody: (await sql`SELECT project_code FROM hr_work_report_projects WHERE report_id = ${id} ORDER BY project_code`).map(x => x.project_code),
    lokality: (await sql`SELECT city || '|' || country AS l FROM hr_work_report_locations WHERE report_id = ${id} ORDER BY city`).map(x => x.l),
  });
  test('vydaná objednávka, neaktivní člověk a víc zakázek i lokalit', () => kolo(`/ucetnictvi/vydane-objednavky/${f.vo}?upravit=1`, objednavka(f.vo)));
  test('vydaná objednávka navázaná na fakturu jiného čísla', () => kolo(`/ucetnictvi/vydane-objednavky/${f.vo2}?upravit=1`, objednavka(f.vo2)));
  // Poptávka i řádky košíku: Uložit záznamu na řádky nesahá.
  const poptavka = (id) => async () => ({
    ...(await radek('poptavky', id)()),
    radky: (await sql`SELECT poradi, sku, nazev, pocet, cena_za_kus, poznamka FROM poptavky_polozky WHERE poptavka_id = ${id} ORDER BY poradi, id`)
      .map(x => [x.poradi, x.sku, x.nazev, x.pocet, x.cena_za_kus, x.poznamka].join('|')),
  });
  // Nabídka má jeden formulář pro hlavičku i řádky; čtou se spolu.
  const nabidka = (id) => async () => ({
    ...(await radek('nabidky', id)()),
    radky: (await sql`SELECT poradi, sku, nazev, pocet, cena_za_kus, poznamka FROM nabidky_polozky WHERE nabidka_id = ${id} ORDER BY poradi, id`)
      .map(x => [x.poradi, x.sku, x.nazev, x.pocet, x.cena_za_kus, x.poznamka].join('|')),
    udalosti: (await sql`SELECT COUNT(*)::int AS n FROM nabidky_udalosti WHERE nabidka_id = ${id}`)[0].n,
  });
  test('poptávka ruční: výrobní stav a jazyk mimo nabídku, neaktivní vyřizující', () => kolo(`/ucetnictvi/poptavky/${f.pop}?upravit=1`, poptavka(f.pop)));
  test('poptávka z webu bez jména a bez e-shopu: prázdný název dostane výchozí', () => kolo(`/ucetnictvi/poptavky/${f.pop2}?upravit=1`, poptavka(f.pop2),
    { ocekavane: { nazev: 'Poptávka: web@kolo.example.invalid' } }));
  test('vydaná nabídka odeslaná, se slevou, dopravou a jazykem mimo nabídku (bez záznamu úpravy)', () => kolo(`/ucetnictvi/vydane-nabidky/${f.nab}?upravit=1`, nabidka(f.nab)));
  test('vydaná nabídka prázdná', () => kolo(`/ucetnictvi/vydane-nabidky/${f.nab2}?upravit=1`, nabidka(f.nab2)));
  // Nákupní doklad: hlavička i řádky v jednom formuláři, události se Uložit beze změny nepřidají.
  const nakup = (id) => async () => ({
    ...(await radek('nakupni_doklady', id)()),
    radky: (await sql`SELECT poradi, nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${id} ORDER BY poradi, id`)
      .map(x => [x.poradi, x.nazev, x.kod, x.pocet, x.jednotka, x.cena_za_jednotku, x.poznamka].join('|')),
    udalosti: (await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady_udalosti WHERE doklad_id = ${id}`)[0].n,
  });
  test('vydaná poptávka Zodpovězená: kontakt cizí firmy, neaktivní systém a měna mimo nabídku zůstanou', () => kolo(`/ucetnictvi/vydane-poptavky/${f.vp}?upravit=1`, nakup(f.vp)));
  test('přijatá nabídka schválená: ceny s DPH, desetinné počty a ceny, řádek bez ceny', () => kolo(`/ucetnictvi/prijate-nabidky/${f.pn}?upravit=1`, nakup(f.pn)));
  test('přijatá nabídka prázdná', () => kolo(`/ucetnictvi/prijate-nabidky/${f.pn2}?upravit=1`, nakup(f.pn2)));
  // Pletařka: formulář zapisuje jen sloupce SLOUPCE_FORMULARE, ostatní jsou jen ke čtení a musí zůstat.
  // Ukázky a práce z účtu mají na stránce svoje formuláře mezi poli, Uložit záznamu na ně nesahá.
  const pletarka = (id) => async () => ({
    ...(await radek('pletarky', id)()),
    prace: [...await sql`SELECT * FROM pletarky_reference WHERE pletarka_id = ${id} ORDER BY id`],
    prilohy: [...await sql`SELECT * FROM attachments WHERE pletarka_id = ${id} ORDER BY sort_order, id`],
  });
  test('pletařka plná: vyřazená, dovednosti, kapacita, všechny sloupce profilu, ukázka i práce z účtu', async () => {
    await kolo(`/crm/pletarky/${f.plet}?upravit=1`, pletarka(f.plet));
    assert.equal(await page.$$eval('#prace form', (formulare) => formulare.length), 2, 'smazání práce a fotky na stránce je');
  });
  test('pletařka prázdná: bez dovedností a kapacity', () => kolo(`/crm/pletarky/${f.plet2}?upravit=1`, radek('pletarky', f.plet2)));
  test('Můj profil', () => kolo('/profil?upravit=1', radek('users', f.admin.id), { tlacitko: '.card-header-akce .upravit-ulozit' }));
  // Detail přijaté objednávky, záložka Ekonomika: Uložit beze změny nechá nákup dopravy NULL (řádek nevznikne)
  // a ruční nákup i s autorem a časem úpravy beze změny.
  const ekonomika = (id) => async () => ({
    ...(await radek('shop_orders', id)()),
    ekonomika: (await sql`SELECT doprava_nakup, upravil, upraveno_at FROM ekonomika_objednavek WHERE order_id = ${id}`)[0] ?? null,
  });
  test('přijatá objednávka, Ekonomika bez ručního nákupu dopravy', () => kolo(`/ucetnictvi/objednavky/${f.obj}?tab=ekonomika&upravit=1`, ekonomika(f.obj),
    { tlacitko: '#ekonomika-doprava .upravit-ulozit' }));
  test('přijatá objednávka, Ekonomika s ručním nákupem dopravy', () => kolo(`/ucetnictvi/objednavky/${f.obj2}?tab=ekonomika&upravit=1`, ekonomika(f.obj2),
    { tlacitko: '#ekonomika-doprava .upravit-ulozit' }));
  // Nastavení firmy po záložkách: každá má vlastní POST, výchozí hodnoty se zapíšou jen na své záložce.
  const firmaPlna = () => sql`UPDATE company_settings SET ${sql({ name: `Fi ${r}`, ico: '01', dic: 'CZ02', address: 'A3', city: 'C4', zip: 'Z5', country: 'Polsko', phone: '+6', email: 'e7@example.invalid', bank_account: 'B8', bank_name: 'N9', iban: 'I10', swift: 'S11', vat_payer: true, invoice_note: 'P12\nP13', pohoda_cash_account: 'K14', pohoda_predkontace: 'Q15', pohoda_predkontace_prijate: 'Q16', pohoda_predkontace_uctenek: { PHM: { zavazek: 'PHM', pokladna: '10Pv' }, 'IT & Software': { zavazek: 'Q17' } }, pohoda_vymereni_dph: true, gdrive_root_folder_id: 'G18' }, ...FIRMA_SLOUPCE)} WHERE id = ${f.nastaveniId}`;
  const firmaPrazdna = () => sql`UPDATE company_settings SET ${sql({ name: `Fi2 ${r}`, ico: '', dic: '', address: '', city: '', zip: '', country: '', phone: '', email: '', bank_account: '', bank_name: '', iban: '', swift: '', vat_payer: false, invoice_note: '', pohoda_cash_account: '', pohoda_predkontace: '', pohoda_predkontace_prijate: '', pohoda_predkontace_uctenek: {}, pohoda_vymereni_dph: false, gdrive_root_folder_id: '' }, ...FIRMA_SLOUPCE)} WHERE id = ${f.nastaveniId}`;
  for (const tab of ['zakladni', 'fakturace', 'pohoda', 'disk']) {
    test(`Nastavení firmy, ${tab}: plátce a všechny sloupce vyplněné`, () => kolo(`/nastaveni/firma?tab=${tab}&upravit=1`, radek('company_settings', f.nastaveniId), { pripravit: firmaPlna }));
    const ocekavane = tab === 'zakladni' ? { country: 'Česká republika' } : tab === 'pohoda' ? { pohoda_cash_account: 'Pokladna' } : {};
    test(`Nastavení firmy, ${tab}: neplátce, prázdný stát a pokladna dostanou výchozí jen na své záložce`, () => kolo(`/nastaveni/firma?tab=${tab}&upravit=1`, radek('company_settings', f.nastaveniId), { pripravit: firmaPrazdna, ocekavane }));
  }
});
