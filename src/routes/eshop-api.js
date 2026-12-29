/**
 * API pro e-shopy napojené stejně jako Toneráček – /api/eshop/*.
 *
 * Stejných 11 endpointů, těla, stavové kódy i tvary odpovědí jako
 * /api/toneracek/*, takže kopie e-shopu Toneráčku (Dílna Vlněnka) mění jen
 * cestu a klíč. Rozdíly jsou dva a oba schválně:
 *
 *  1. **E-shop určuje klíč**, ne slug v kódu. Klíč je řádek v eshop_api_keys
 *     (migrace 040) a KAŽDÝ dotaz je omezený na jeho shop_id – včetně
 *     uživatelů a platebních údajů. Klíč Dílny tedy na objednávku, doklad ani
 *     účet Toneráčku nedosáhne a obráceně.
 *  2. **Účty jsou po e-shopech** v crm_contact_shops. Kontakt v CRM zůstává
 *     jeden na e-mail; registrace, heslo (záložní hash), souhlasy, profil
 *     a poslední přihlášení jsou zvlášť pro každý e-shop. Tenhle soubor proto
 *     NIKDY nezapisuje crm_contacts.is_registered, .notes, .marketing_consent
 *     ani .gdpr_consent_at – z nich čte své účty Toneráček (/api/toneracek
 *     i záložní přihlášení v e-shopu) – a kontakt, který je účtem Toneráčku
 *     (is_registered = TRUE), nemění vůbec. Sdílené jméno a telefon jinému
 *     kontaktu doplní jen objednávka, a to jen prázdné.
 *
 * /api/toneracek/* zůstává, jak je. Pomocné funkce (zálohovka, číslo
 * objednávky, CRM) jsou tu zkopírované, ne sdílené: routa Toneráčku je
 * v provozu a každá změna v ní je riziko pro e-shop, který jede. Až bude
 * Dílna stabilní, jde to sloučit – s regresními testy obou API.
 *
 * Navíc proti Toneráčku je POST /api/eshop/poptavky (Účetnictví →
 * Poptávky → Přijaté poptávky, src/poptavky.js) a /api/eshop/pletarky…
 * (CRM → Pletařky, src/pletarky.js): registrace pletařky, seznam pro slevu,
 * potvrzení e-mailu, profil a odvolání souhlasu, souhlas s podmínkami
 * spolupráce (src/pletarky-smlouva.js), a zakázky pro administraci
 * pletařky (src/pletarky-zakazky.js): seznam a detail oslovení, předloha,
 * odpověď cenou za práci a termínem a prodloužení nabídky, příchod příze,
 * fotky hotového kusu a Mám upleteno (src/pletarky-kus.js), její hotové práce
 * s fotkami (src/pletarky-reference.js) a Peněženka s odměnami a údaji k výplatě
 * (src/pletarky-penezenka.js). Pletařky má jen e-shop se zapnutými
 * výrobními kroky poptávek (shop_poptavky.vyrobni_kroky, Dílna), ostatní
 * dostanou 404. Toneráček poptávky ani pletařky neposílá.
 *
 * Navíc je tu GET /api/eshop/slevove-kody/:kod (Obchod → Slevové kódy,
 * src/slevove-kody.js): pokladna webu si ověří kód, který zákazník napsal.
 * Kód, který objednávka uplatnila, posílá web v POST /orders jako
 * `slevovyKod` a objednávka se zapíše do slevove_kody_objednavky (migrace 074).
 *
 * Číslo objednávky, CRM a zálohovku odsud bere i schválení vydané nabídky
 * (src/nabidky-objednavka.js), jediná objednávka e-shopu, která vzniká
 * v administraci. Proto jsou ty tři funkce exportované.
 */

import { getDb, generateId } from '../db.js';
import { BrandIncompleteError, brandForShopId } from '../brand.js';
import { sendPushToAll } from '../push.js';
import { renderSeriesNumber } from '../series-format.js';
import { okamzikPlatbySql } from '../danovy-doklad.js';
import { ceskeDatum } from '../prazsky-cas.js';
import { JEN_KATALOG, eshopPodleKlice, klicJenKatalog, zaznamenejPouziti } from '../eshop-klice.js';
import { atribuceZTela, nakupniCenaZPolozky } from '../atribuce-objednavky.js';
import { poptavkaZApi, zalozPoptavku, pushNovaPoptavka } from '../poptavky.js';
import { poPrijetiPoptavky, pushZrusenaRegistrace } from '../pletarky-rozeslani.js';
import {
  PROFIL_UCTU, UzRegistrovan, registrujUcetEshopu, maPletarky, registraceZApi, registrujPletarku,
  seznamProEshop, pletarkaProEshop, pletarkaProApi, poctyZakazek, potvrdEmail, ulozPletarku,
  smazatPletarku, sloupceZProfiluApi, polaApi, PRAVIDLA_API,
} from '../pletarky.js';
import {
  zakazkyProApi, zakazkaDetailProApi, predlohaZakazkyProApi, odpovedZApi, otazkaZApi, videnoZApi,
} from '../pletarky-zakazky.js';
import { podminkyProApi, stavPodminek } from '../pletarky-dohoda.js';
import { prodlouzitZApi, ulozSouhlas } from '../pletarky-smlouva.js';
import { MAX_NEZODPOVEZENYCH } from '../pletarky-otazky.js';
import { FOTKY_KUSU } from '../pletarky-postup.js';
import { fotkaKusuProApi, fotkaZApi, prizeZApi, smazatFotkuZApi, upletenoZApi } from '../pletarky-kus.js';
import {
  LIMITY_PRACE, praceProApi, fotkaPraceProApi, zalozPraci, upravitPraci, smazatPraci, pridatFotku, smazatFotkuPrace,
} from '../pletarky-reference.js';
import { maPlnyPristup } from '../pletarky-podminky.js';
import { dokladProApi, penezenkaProApi, ulozNesouhlasZApi, ulozUdajeZApi, ulozVyuctovaniZApi } from '../pletarky-penezenka.js';
import { posliSoubor } from './documents.js';
import { kodProApi, platnyKod, zapisPouziti } from '../slevove-kody.js';
import { odhlasitAdresu, odhlasitTokenem, stavTokenu } from '../rozesilky.js';
import { zalogujPrepisCislaZasilky } from '../balik-po-zaplaceni.js';

// Tytéž popisky, jaké ukládá Toneráček – admin, faktury (danovy-doklad.js),
// expedice i párování plateb podle nich rozhodují.
const PAYMENT_LABELS = {
  card: 'Platba kartou',
  transfer: 'Bankovní převod',
  cod: 'Dobírka',
};

// Bývalo kvůli veřejnému Swaggeru na /api/docs (zrušený 26. 10. 2026);
// Fastify klíč `hide` jinak ignoruje. Dokumentace je v docs/api.md.
const SKRYTO = { schema: { hide: true } };

/**
 * Objednávka tak, jak ji dostane e-shop: `invoice_number` je číslo vydané
 * faktury (`vydana_faktura` z dotazu), jinak prázdné. Kopie
 * objednavkaProEshop() z routes/toneracek.js – viz komentář tam.
 *
 * `prijemce` ({ jmeno, prijmeni, telefon, email }, `prijemce_nabidky`
 * z dotazu) má jen objednávka ze schválené nabídky s balíkem pro pletařku
 * (nabidky.doruceni = 'prijemce', src/nabidky-objednavka.js), jinak null.
 * Web podá balík na příjemce a e-mail zákazníka Zásilkovně nepošle; pozná
 * to jen podle tohoto pole, nikdy podle shipping_* (ty One SEIL plní
 * i u běžné objednávky). `na_miru: true` má jen zakázka na míru
 * (nabidky.na_miru, src/na-miru.js), u jiné objednávky pole chybí: web podle
 * něj nenabízí odstoupení bez udání důvodu. Kopie v routes/toneracek.js obě
 * pole nemá schválně: Toneráček balík jinému příjemci neumí a nabídky nemá.
 */
function objednavkaProEshop({ vydana_faktura, prijemce_nabidky, na_miru, ...objednavka }) {
  return {
    ...objednavka, invoice_number: vydana_faktura ?? '', prijemce: prijemce_nabidky ?? null,
    ...(na_miru ? { na_miru: true } : {}),
  };
}

// ── Účty po e-shopech ──────────────────────────────────────────

/**
 * Účet tak, jak ho zná /api/toneracek (mapContact), jen z řádku e-shopu
 * a navíc s `maOdmeny`: má v e-shopu aspoň jednu odměnu pletařky, i dávno vyplacenou.
 * Profil: hodnota e-shopu, jinak sdílená z kontaktu. Poznámka (záložní
 * hash hesla) jen na vyžádání – viz mapContact() v routes/toneracek.js.
 */
function mapUser(row, { includeNote = false } = {}) {
  const user = {
    id:               row.id,
    email:            row.email,
    jmeno:            row.first_name,
    prijmeni:         row.last_name,
    telefon:          row.phone || '',
    firma:            row.company_name || '',
    ulice:            row.address || '',
    mesto:            row.city || '',
    psc:              row.zip || '',
    // Den registrace v TOMHLE e-shopu, ne den, kdy kontakt vznikl v CRM
    // (zákazník Toneráčku z roku 2024 se na Dílně registruje dnes).
    datumRegistrace:  row.registered_at,
    souhlasMarketing: !!row.marketing_consent,
    souhlasNotifikace:!!row.notifications_consent,
    souhlasGdpr:      !!row.gdpr_consent_at,
    aktivni:          row.active !== false,
    // Doklady o odměnách najde v Peněžence, i když registraci pletařky zrušila.
    maOdmeny:         row.ma_odmeny,
  };
  if (includeNote) user.poznamka = row.password_backup || null;
  return user;
}

/** SELECT registrovaného účtu e-shopu; `kde` doplní podmínku na kontakt. */
function ucetSql(sql, shopId, kde) {
  return sql`
    SELECT c.id, c.email,
           COALESCE(cs.first_name,   c.first_name)   AS first_name,
           COALESCE(cs.last_name,    c.last_name)    AS last_name,
           COALESCE(cs.phone,        c.phone)        AS phone,
           COALESCE(cs.company_name, c.company_name) AS company_name,
           COALESCE(cs.address,      c.address)      AS address,
           COALESCE(cs.city,         c.city)         AS city,
           COALESCE(cs.zip,          c.zip)          AS zip,
           cs.registered_at, cs.marketing_consent, cs.notifications_consent,
           cs.gdpr_consent_at, cs.active, cs.password_backup,
           EXISTS (SELECT 1 FROM pletarky_odmeny odm
                    WHERE odm.contact_id = c.id AND odm.shop_id = cs.shop_id AND odm.stav = 'schvalena') AS ma_odmeny
    FROM crm_contacts c
    JOIN crm_contact_shops cs ON cs.contact_id = c.id AND cs.shop_id = ${shopId}
    WHERE cs.is_registered = TRUE AND ${kde}
    LIMIT 1
  `;
}

/** Pole profilu: klíč v API → sloupec. Sdílené s registrací pletařky (src/pletarky.js). */
const PROFIL = PROFIL_UCTU;

/**
 * Doplní prázdné sdílené údaje kontaktu z objednávky. Neprázdné se
 * nepřepisují: kontakt je společný všem e-shopům i obchodu SEILu.
 *
 * Kontakt, který je účtem Toneráčku (is_registered = TRUE), se nemění vůbec,
 * ani prázdné pole. Přesně tyhle sloupce vrací /api/toneracek jako účet
 * a pokladna Toneráčku z nich předvyplňuje firmu a adresu na objednávce
 * i faktuře. Objednávku na Dílně může s cizím e-mailem poslat kdokoli –
 * telefon nebo firma odsud by se jinak objevily v cizím účtu na Toneráčku.
 */
async function doplnPrazdneUdaje(sql, contactId, hodnoty) {
  const sets = Object.entries(hodnoty)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([sloupec, v]) => sql`${sql(sloupec)} = COALESCE(NULLIF(${sql(sloupec)}, ''), ${String(v)})`);
  if (!sets.length) return;
  await sql`
    UPDATE crm_contacts SET ${sets.reduce((a, b) => sql`${a}, ${b}`)}, modified_at = NOW()
    WHERE id = ${contactId} AND is_registered = FALSE
  `;
}

// ── CRM z objednávky ───────────────────────────────────────────

/**
 * Obdoba upsertCustomerToCRM() z routes/toneracek.js pro e-shop z klíče.
 * Rozdíly: zdroj je název e-shopu, jméno a telefon se jen doplňují (u účtu
 * Toneráčku vůbec – viz doplnPrazdneUdaje) a registrace se z objednávky
 * nikdy nezvedá – účet vzniká jen přes POST /users. Zákazník se k e-shopu
 * přihlásí řádkem v crm_contact_shops s výslovným is_registered = FALSE
 * (výchozí hodnota sloupce je TRUE).
 */
export async function upsertCustomerToCRM(sql, shop, { email, firstName, lastName, company, phone, city, country }) {
  if (!email) return { contactId: null, companyId: null };
  const source = shop.name;

  let companyId = null;
  if (company?.trim()) {
    const existing = await sql`SELECT id FROM crm_companies WHERE name = ${company.trim()} LIMIT 1`;
    if (existing[0]) {
      companyId = existing[0].id;
    } else {
      companyId = generateId();
      await sql`
        INSERT INTO crm_companies (id, name, company_type, city, country, source)
        VALUES (${companyId}, ${company.trim()}, 'Zákazník', ${city||''}, ${country||''}, ${source})
      `;
    }
  }

  const existing = await sql`SELECT id FROM crm_contacts WHERE LOWER(email) = LOWER(${email}) ORDER BY created_at LIMIT 1`;

  let contactId;
  if (existing[0]) {
    contactId = existing[0].id;
    // Účtu Toneráčku se nesahá ani na firmu a zdroj; objednávka na něj
    // i na firmu odkazuje sama (shop_orders.crm_contact_id, crm_company_id).
    await doplnPrazdneUdaje(sql, contactId, { first_name: firstName, last_name: lastName, phone });
    await sql`
      UPDATE crm_contacts SET
        company_id  = COALESCE(company_id, ${companyId}),
        source      = COALESCE(source, ${source}),
        modified_at = NOW()
      WHERE id = ${contactId} AND is_registered = FALSE
    `;
  } else {
    contactId = generateId();
    await sql`
      INSERT INTO crm_contacts
        (id, first_name, last_name, email, phone, company_id, is_registered, source)
      VALUES
        (${contactId}, ${firstName||''}, ${lastName||''}, ${email},
         ${phone||''}, ${companyId}, FALSE, ${source})
    `;
  }

  await sql`
    INSERT INTO crm_contact_shops
      (contact_id, shop_id, is_registered, marketing_consent, notifications_consent,
       active, registered_at, modified_at)
    VALUES (${contactId}, ${shop.id}, FALSE, FALSE, FALSE, TRUE, NOW(), NOW())
    ON CONFLICT (contact_id, shop_id) DO NOTHING
  `;

  return { contactId, companyId };
}

// ── Zálohová faktura (kopie z routes/toneracek.js) ─────────────

/** Vystaví zálohovou fakturu, pokud k objednávce ještě není. Nic neposílá. */
async function ensureProformaForOrder(sql, order) {
  const [existing] = await sql`
    SELECT * FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1
  `;
  if (existing) return existing;

  const { generateProformaForOrder } = await import('./invoices.js');
  return generateProformaForOrder(sql, order);
}

/** PDF zálohové faktury i s rozpisem DPH, se značkou e-shopu objednávky. */
async function renderProformaPdf(sql, proforma) {
  const { renderInvoicePdf } = await import('../pdf.js');
  const { paymentVs } = await import('../series-format.js');
  const { calcVatSummary } = await import('./invoices.js');
  const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${proforma.id}`;
  const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const [ord] = await sql`SELECT order_number FROM shop_orders WHERE id = ${proforma.order_id} LIMIT 1`;

  return renderInvoicePdf({
    invoice: proforma, items, issuer: issuer || {}, vatSummary: calcVatSummary(items),
    brand: await brandForShopId(proforma.shop_id),
    vs: paymentVs(proforma, ord?.order_number),
  });
}

/**
 * Vystaví zálohovou fakturu a – dokud SHOP_SENDS_PAYMENT_EMAIL není zapnuté –
 * ji i odešle. Přepínač je globální a platí pro všechny e-shopy stejně
 * (viz issueProformaForOrder v routes/toneracek.js). `poslatVzdy` ho obejde:
 * objednávku z poptávky zakládá administrace, e-shop o ní neví a platební
 * e-mail by jinak zákazníkovi nikdo neposlal.
 *
 * Chyba se jen zaloguje. Vrací { proforma, odeslano, chyba } pro volajícího,
 * který chce výsledek ukázat; API ho nečte.
 */
export async function issueProformaForOrder(sql, log, orderId, { poslatVzdy = false } = {}) {
  let proforma = null;
  const vysledek = (odeslano = false, chyba = null) => ({ proforma, odeslano, chyba });
  try {
    const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${orderId}`;
    if (!order) return vysledek();

    const alreadyIssued = await sql`
      SELECT id FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1
    `;
    proforma = await ensureProformaForOrder(sql, order);
    if (alreadyIssued.length) return vysledek();

    if (process.env.SHOP_SENDS_PAYMENT_EMAIL === '1' && !poslatVzdy) return vysledek();
    if (!order.email) return vysledek();

    const { sendInvoiceEmail } = await import('../email.js');
    const { paymentVs } = await import('../series-format.js');
    const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
    const brand = await brandForShopId(order.shop_id);
    const pdfBuffer = await renderProformaPdf(sql, proforma);

    await sendInvoiceEmail({
      invoice: proforma, issuer: issuer || {}, brand, email: order.email, pdfBuffer,
      subject: `Zálohová faktura ${proforma.number} k objednávce #${order.order_number}`,
      intro: `děkujeme za objednávku č. <strong>${order.order_number}</strong>. V příloze naleznete zálohovou fakturu. Po jejím uhrazení vám vystavíme a zašleme běžnou fakturu.`,
      paymentDetails: {
        bankAccount: issuer?.bank_account || '',
        iban: issuer?.iban || '',
        amount: Number(proforma.total_amount),
        variableSymbol: paymentVs(proforma, order.order_number),
        dueDate: ceskeDatum(proforma.due_date),
      },
    });
    return vysledek(true);
  } catch (err) {
    log.error({ err }, 'Chyba při vystavení/odeslání zálohové faktury');
    return vysledek(false, err);
  }
}

// ── Číslo objednávky (kopie z routes/toneracek.js) ─────────────

export async function prideleneCisloObjednavky(sql, shopId) {
  const [orderSeries] = await sql`
    SELECT * FROM invoice_number_series
    WHERE shop_id = ${shopId} AND entity_type = 'objednavka' AND active = TRUE
    ORDER BY id LIMIT 1
  `;
  if (orderSeries) {
    const [updated] = await sql`UPDATE invoice_number_series SET current_number = current_number + 1 WHERE id = ${orderSeries.id} RETURNING *`;
    // Formát s náhodnými číslicemi (X) nenese pořadí – při shodě se losuje
    // znovu, ať UNIQUE (shop_id, order_number) nespadne až u zákazníka.
    const random = /X/.test(updated.format || '');
    for (let attempt = 0; attempt < (random ? 10 : 1); attempt++) {
      const candidate = renderSeriesNumber(updated);
      const [clash] = await sql`
        SELECT 1 FROM shop_orders WHERE shop_id = ${shopId} AND order_number = ${candidate} LIMIT 1
      `;
      if (!clash) return candidate;
    }
    throw new Error(`Nepodařilo se vylosovat volné číslo objednávky v řadě "${updated.name}" (formát ${updated.format}); rozsah je nejspíš vyčerpaný`);
  }

  // Bez řady jako Toneráček: poslední + 1. Nový e-shop má mít řadu založenou
  // dřív, než přijde první objednávka (docs/druhy-eshop.md).
  const [last] = await sql`
    SELECT order_number FROM shop_orders WHERE shop_id = ${shopId}
    ORDER BY CAST(order_number AS INTEGER) DESC LIMIT 1
  `;
  return last ? String(parseInt(last.order_number, 10) + 1) : '10001';
}

// ── Poptávky ───────────────────────────────────────────────────

// Tři přílohy do 5 MB jsou v base64 asi 6,7 MB; zbytek je rezerva na text.
const POPTAVKA_BODY_LIMIT = 8 * 1024 * 1024;

/**
 * Chyby routy poptávek jako `{ error }`. Jen pro tuhle routu (volba
 * errorHandler): setErrorHandler na celý plugin by změnil odpovědi
 * ostatních endpointů, se kterými e-shopy počítají.
 */
function chybaPoptavkyApi(err, request, reply) {
  if (err.statusCode === 413) return reply.code(413).send({ error: 'Poptávka je příliš velká (nejvýš 8 MB i s přílohami v base64)' });
  if (err.statusCode === 415) return reply.code(415).send({ error: 'Poptávka musí být JSON (Content-Type: application/json)' });
  if (err.statusCode === 400) return reply.code(400).send({ error: 'Tělo požadavku není platný JSON' });
  request.log.error({ err, shop: request.eshop?.slug }, 'Poptávka z API e-shopu se neuložila');
  return reply.code(500).send({ error: 'Poptávku se nepodařilo uložit' });
}

// ── Pletařky ───────────────────────────────────────────────────

// Ukázka při registraci, fotka práce a hotového kusu do 5 MB je v base64 asi
// 6,7 MB; zbytek je rezerva na text.
const PLETARKA_BODY_LIMIT = 8 * 1024 * 1024;
// Odpověď na zakázku, dotaz k ní, údaje práce a zápisy Peněženky: text má nejvýš
// 2000 znaků a i celý poslaný jako \uXXXX dá tělo kolem 12 KB; 64 KB je rezerva.
const ODPOVED_BODY_LIMIT = 64 * 1024;

/** Texty chyb pletařek podle kódu (smlouva s e-shopem v docs/api.md). */
const CHYBY_PLETAREK = Object.freeze({
  'nepodporovano':       'E-shop pletařky nemá (shop_poptavky.vyrobni_kroky)',
  'ucet-existuje':       'Účet s tímto e-mailem v e-shopu už existuje',
  'uz-pletarka':         'Účet už profil pletařky má',
  'externi-id-obsazeno': 'Tohle externiId už je použité',
  'ucet-nenalezen':      'Registrovaný a aktivní účet e-shopu nenalezen',
  'pletarka-nenalezena': 'Pletařka nenalezena',
  'aktivni-zakazka':     'Pletařka má rozpracovanou zakázku nebo nevyplacenou odměnu',
  'zakazky-nedostupne':  'Zakázky vidí jen spolupracující pletařka s potvrzeným e-mailem',
  'zakazka-nenalezena':  'Zakázka nenalezena',
  'priloha-nenalezena':  'Příloha nenalezena',
  'zakazka-uzavrena':    'Na zakázku už nejde odpovědět (pletařka je vybraná nebo poptávka uzavřená)',
  'podminky':            'S tímhle zněním podmínek spolupráce pletařka nesouhlasila, nebo jí chybí platné prohlášení',
  'termin-uplynul':      'Termín z nabídky už uběhl, nabídka potřebuje nový',
  'mnoho-otazek':        `Na odpověď čeká už ${MAX_NEZODPOVEZENYCH} dotazů`,
  'reference-nenalezena': 'Práce nenalezena',
  'reference-zamcene':    'Práce přidává a mění jen spolupracující pletařka s potvrzeným e-mailem',
  'reference-plno':       `Pletařka už má ${LIMITY_PRACE.praci} prací, víc jich být nemůže`,
  'fotky-plno':           `Práce už má ${LIMITY_PRACE.fotek} fotek, víc jich být nemůže`,
  'zakazka-ma-referenci': 'K zakázce už práce uložená je',
  'nenalezeno':           'Fotka nenalezena',
  'fotky-chybi':          'K oznámení, že je upleteno, chybí fotka hotového kusu nebo přišitého štítku',
  'prilis-velke':         'Fotka je větší než 5 MB',
  'obrazek-nejde':        'Obrázek nejde přečíst (jen JPEG, PNG a WebP do 50 Mpx)',
  'obrazky-nedostupne':   'Obrázky teď nejde zpracovat',
  'odmena-nenalezena':    'Odměna nenalezena',
  'odmena-vyplacena':     'Odměna už je vyplacená',
  'ucet-neplatny':        'Číslo účtu nesedí',
});

/** Stav odpovědi podle kódu odmítnutého čtení nebo zápisu práce (src/pletarky-reference.js). */
const STAVY_PRACI = Object.freeze({
  'pletarka-nenalezena': 404, 'reference-nenalezena': 404, 'priloha-nenalezena': 404, 'zakazka-nenalezena': 404,
  'reference-zamcene': 409, 'reference-plno': 409, 'fotky-plno': 409, 'zakazka-ma-referenci': 409,
  'prilis-velke': 413, 'obrazek-nejde': 415, 'obrazky-nedostupne': 503,
});

/** Totéž u příze, fotek hotového kusu a Mám upleteno (src/pletarky-kus.js). */
const STAVY_KUSU = Object.freeze({
  'zakazka-nenalezena': 404, 'nenalezeno': 404,
  'zakazka-uzavrena': 409, 'fotky-plno': 409, 'fotky-chybi': 409,
  'prilis-velke': 413, 'obrazek-nejde': 415, 'obrazky-nedostupne': 503,
});

/** Totéž u Peněženky (src/pletarky-penezenka.js). */
const STAVY_PENEZENKY = Object.freeze({
  'ucet-nenalezen': 404, 'pletarka-nenalezena': 404, 'odmena-nenalezena': 404, 'odmena-vyplacena': 409, 'ucet-neplatny': 400,
});

/** Texty hotového kusu tam, kde by text z CHYBY_PLETAREK mluvil o něčem jiném. */
const CHYBY_KUSU = Object.freeze({
  'zakazka-uzavrena': 'U zakázky už to nejde (pletařka ji nemá, kus je upletený nebo je poptávka uzavřená)',
  'fotky-plno':       `K zakázce patří nejvýš ${FOTKY_KUSU.kus.nejvic} fotek hotového kusu a ${FOTKY_KUSU.stitek.nejvic} fotky přišitého štítku`,
});

/**
 * Chyby rout pletařek jako `{ error, kod }`. Jen pro tyhle routy (volba
 * errorHandler) jako chybaPoptavkyApi. Do logu jen název, kód a zpráva
 * chyby: `detail` chyby Postgresu nese hodnoty řádku, tedy osobní údaje.
 */
function chybaPletarkyApi(err, request, reply) {
  if (err.statusCode === 413) {
    // Limit té routy (registrace a fotky 8 MB, odpověď, dotaz, příze, práce a Peněženka 64 KB, jinak výchozí 1 MB Fastify).
    const limit = request.routeOptions?.bodyLimit ?? 0;
    const kolik = limit >= 1024 * 1024 ? `${Math.round(limit / (1024 * 1024))} MB` : `${Math.round(limit / 1024)} KB`;
    return reply.code(413).send({ error: `Požadavek je příliš velký (nejvýš ${kolik})`, kod: 'prilis-velke' });
  }
  if (err.statusCode === 415) return reply.code(415).send({ error: 'Tělo musí být JSON (Content-Type: application/json)', kod: 'nepodporovany-typ' });
  if (err.statusCode === 400) return reply.code(400).send({ error: 'Tělo požadavku není platný JSON', kod: 'neplatna-data' });
  request.log.error({
    chyba: { name: err.name, code: err.code, message: err.message, stack: err.stack },
    shop: request.eshop?.slug, routa: request.routeOptions?.url,
  }, 'Požadavek pletařky z API e-shopu selhal');
  return reply.code(500).send({ error: 'Požadavek se nepodařilo zpracovat', kod: 'chyba-serveru' });
}

const chybaPletarky = (reply, status, kod, text = CHYBY_PLETAREK[kod]) => reply.code(status).send({ error: text, kod });

// ── Routy ──────────────────────────────────────────────────────

export default async function eshopApiRoutes(fastify) {
  const sql = getDb();

  // Ověření dřív, než se čte tělo: cizí požadavek se ani neparsuje. Hook
  // platí jen pro routy tohoto pluginu (Fastify zapouzdřuje).
  fastify.addHook('onRequest', async (request, reply) => {
    const shop = await eshopPodleKlice(sql, request.headers['authorization']);
    if (!shop) return reply.code(401).send({ error: 'Unauthorized' });
    // Klíč Toneráčku otevře jen katalog (src/eshop-klice.js): účty, objednávky
    // a vše ostatní tady má Toneráček na /api/toneracek.
    if (klicJenKatalog(shop)) return reply.code(403).send(JEN_KATALOG);
    zaznamenejPouziti(sql, shop.api_key_id, request.log);
    request.eshop = shop;
  });

  // ── Uživatelé ────────────────────────────────────────────────

  fastify.get('/api/eshop/users', SKRYTO, async (request, reply) => {
    const shop = request.eshop;
    const email = (request.query.email || '').trim().toLowerCase();
    if (!email) return reply.code(400).send({ error: 'email required' });

    const [row] = await ucetSql(sql, shop.id, sql`LOWER(c.email) = ${email}`);
    if (!row) return reply.code(404).send({ error: 'Not found' });
    // Záložní hash hesla jen pro toho, kdo si o něj řekne (přihlášení).
    const includeNote = request.query.withNote === '1';
    return reply.send(mapUser(row, { includeNote }));
  });

  fastify.get('/api/eshop/users/:id', SKRYTO, async (request, reply) => {
    const [row] = await ucetSql(sql, request.eshop.id, sql`c.id = ${request.params.id}`);
    if (!row) return reply.code(404).send({ error: 'Not found' });
    return reply.send(mapUser(row));
  });

  fastify.post('/api/eshop/users', SKRYTO, async (request, reply) => {
    const shop = request.eshop;
    const b = request.body;
    if (!b?.email) return reply.code(400).send({ error: 'email required' });

    /*
     * Registrace v TOMHLE e-shopu: účet, ne kontakt. Transakce se zámkem
     * kontaktu je v registrujUcetEshopu() (src/pletarky.js), kterou sdílí
     * i registrace pletařky; tam je i popis, proč profil nejde do kontaktu.
     * 409 znamená jen „už má účet tady“.
     */
    const vysledek = await sql.begin((tx) => registrujUcetEshopu(tx, shop, b)).catch((err) => {
      if (err instanceof UzRegistrovan) return null;
      throw err;
    });

    if (!vysledek) return reply.code(409).send({ error: 'Účet s tímto e-mailem již existuje' });

    const [row] = await ucetSql(sql, shop.id, sql`c.id = ${vysledek.contactId}`);
    return reply.code(vysledek.novy ? 201 : 200).send(mapUser(row));
  });

  fastify.patch('/api/eshop/users/:id', SKRYTO, async (request, reply) => {
    const shop = request.eshop;
    const b = request.body || {};
    const id = request.params.id;

    // Profil se mění jen v účtu e-shopu – sdílený kontakt v CRM (a s ním
    // účet Toneráčku) zůstává, jak je. Viz POST /api/eshop/users.
    const sets = [];
    for (const [klic, sloupec] of PROFIL) {
      if (b[klic] === undefined) continue;
      sets.push(sql`${sql(sloupec)} = ${b[klic] ?? ''}`);
    }
    if (b.souhlasMarketing  !== undefined) sets.push(sql`marketing_consent = ${!!b.souhlasMarketing}`);
    if (b.souhlasNotifikace !== undefined) sets.push(sql`notifications_consent = ${!!b.souhlasNotifikace}`);
    if (b.posledniPrihlaseni !== undefined) sets.push(sql`last_login = ${b.posledniPrihlaseni}`);
    if (b.poznamka    !== undefined) sets.push(sql`password_backup = ${b.poznamka ?? ''}`);

    if (sets.length) {
      sets.push(sql`modified_at = NOW()`);
      const result = await sql`
        UPDATE crm_contact_shops SET ${sets.reduce((a, c) => sql`${a}, ${c}`)}
        WHERE contact_id = ${id} AND shop_id = ${shop.id} AND is_registered = TRUE
      `;
      if (result.count === 0) return reply.code(404).send({ error: 'Not found' });
    }

    const [row] = await ucetSql(sql, shop.id, sql`c.id = ${id}`);
    if (!row) return reply.code(404).send({ error: 'Not found' });
    return reply.send(mapUser(row));
  });

  // ── Objednávky: dotazy ───────────────────────────────────────

  const vydanaFakturaSql = () => sql`(
    SELECT number FROM accounting_invoices
    WHERE order_id = o.id AND type = 'issued'
    ORDER BY created_at LIMIT 1
  )`;

  // Příjemce balíku ze schválené nabídky (viz objednavkaProEshop).
  const prijemceSql = () => sql`(
    SELECT jsonb_build_object('jmeno', n.prijemce_jmeno, 'prijmeni', n.prijemce_prijmeni,
                              'telefon', n.prijemce_telefon, 'email', n.prijemce_email)
      FROM nabidky n
     WHERE n.shop_order_id = o.id AND n.stav = 'schvalena' AND n.doruceni = 'prijemce'
     LIMIT 1
  )`;

  // Zakázka na míru (viz objednavkaProEshop).
  const naMiruSql = () => sql`EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id AND n.na_miru)`;

  fastify.get('/api/eshop/orders', SKRYTO, async (request, reply) => {
    const email = (request.query.email || '').trim().toLowerCase();
    if (!email) return reply.code(400).send({ error: 'email required' });

    const orders = await sql`
      SELECT o.*, ${vydanaFakturaSql()} AS vydana_faktura, ${prijemceSql()} AS prijemce_nabidky, ${naMiruSql()} AS na_miru
      FROM shop_orders o
      WHERE o.shop_id = ${request.eshop.id} AND LOWER(o.email) = ${email}
      ORDER BY o.created_at DESC LIMIT 50
    `;
    const result = await Promise.all(orders.map(async row => {
      const items = await sql`SELECT name, quantity FROM shop_order_items WHERE order_id = ${row.id} ORDER BY id`;
      return { ...objednavkaProEshop(row), items };
    }));
    return reply.send({ orders: result });
  });

  fastify.get('/api/eshop/orders/by-number/:orderNumber', SKRYTO, async (request, reply) => {
    const orderNumber = request.params.orderNumber;
    const email = (request.query.email || '').trim().toLowerCase();

    const [row] = await sql`
      SELECT o.*, ${vydanaFakturaSql()} AS vydana_faktura, ${prijemceSql()} AS prijemce_nabidky, ${naMiruSql()} AS na_miru
      FROM shop_orders o
      WHERE o.shop_id = ${request.eshop.id} AND o.order_number = ${orderNumber} LIMIT 1
    `;
    if (!row) return reply.code(404).send({ error: 'Not found' });
    const order = objednavkaProEshop(row);
    if (email && order.email.toLowerCase() !== email) return reply.code(403).send({ error: 'Forbidden' });
    // Výslovné sloupce, ne SELECT *: nákupní cena položky (cost_price,
    // migrace 042) e-shopu nepatří a ven jít nesmí.
    const items = await sql`
      SELECT id, order_id, sku, name, quantity, price, product_id, multipack_id, supplier_code
      FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id
    `;
    return reply.send({ order: { ...order, items } });
  });

  fastify.patch('/api/eshop/orders/:id/payment-status', SKRYTO, async (request, reply) => {
    const { status } = request.body || {};
    if (!status) return reply.code(400).send({ error: 'status required' });

    // Okamžik platby jen při prvním potvrzení – viz okamzikPlatbySql().
    const result = await sql`
      UPDATE shop_orders
      SET status = ${status}, paid_at = ${okamzikPlatbySql(sql, status)}, modified_at = NOW()
      WHERE id = ${request.params.id} AND shop_id = ${request.eshop.id}
    `;
    if (result.count === 0) return reply.code(404).send({ error: 'Not found' });
    return reply.send({ ok: true });
  });

  // ── Objednávky: příjem nové ──────────────────────────────────

  fastify.post('/api/eshop/orders', SKRYTO, async (request, reply) => {
    const shop = request.eshop;
    const b = request.body;
    if (!b?.customer || !b?.items || !b?.totalPrice) {
      return reply.code(400).send({ error: 'Chybí povinná data objednávky' });
    }

    /*
     * Bez vyplněné identity e-shopu (Nastavení → Eshopy) by objednávka sice
     * vznikla, ale zálohovka by se nevyrenderovala (payment-details → 503,
     * potvrzení zákazníkovi bez variabilního symbolu), „Vyřízena“ by spadla
     * na 500 a ranní expedice by balíky jen držela. Lepší chyba v pokladně
     * hned teď. Toneráček má identitu od migrace 030, jeho se to netýká.
     */
    try {
      await brandForShopId(shop.id);
    } catch (err) {
      if (!(err instanceof BrandIncompleteError)) throw err;
      request.log.error({ err, shop: shop.slug }, 'Objednávka odmítnuta: e-shop nemá vyplněnou identitu');
      return reply.code(503).send({ error: 'E-shop nemá v One SEIL vyplněnou identitu (Nastavení → Eshopy)' });
    }

    const { customer, shipping, paymentMethod, ipAddress, status } = b;

    // Celé koruny po celé soustavě – viz POST /api/toneracek/orders.
    const totalPrice = Math.round(Number(b.totalPrice));
    const items = (b.items || []).map((i) => ({ ...i, price: Math.round(Number(i.price)) }));

    // Zdroj objednávky (UTM, click-id, referrer, vstupní stránka) a nákupní
    // cena položek – volitelné; bez nich dosadí výchozí hodnoty sloupců,
    // viz src/atribuce-objednavky.js a kontrakt v docs/api.md.
    const atribuce = atribuceZTela(b.marketing);

    const orderNumber = await prideleneCisloObjednavky(sql, shop.id);

    // Číslo faktury vzniká až při vyřízení – viz POST /api/toneracek/orders.
    const invoiceNumber = '';
    const orderId = generateId();
    const initialStatus = status || 'Přijata';
    const paidAt = initialStatus === 'Zaplaceno' ? new Date() : null;

    await sql`
      INSERT INTO shop_orders (
        id, shop_id, order_number, status, payment_method, shipping_method,
        first_name, last_name, company, ic, dic,
        email, phone, address, city, zip, country,
        shipping_first_name, shipping_last_name, shipping_company,
        shipping_phone, shipping_address, shipping_city, shipping_zip,
        pickup_point_id, pickup_point_name,
        total_price, invoice_number, ip_address, paid_at,
        utm_source_first, utm_medium_first, utm_campaign_first, utm_term_first, utm_content_first,
        click_id_kind_first, click_id_first, referrer_host_first, landing_page_first, touch_first_at,
        utm_source_last, utm_medium_last, utm_campaign_last, utm_term_last, utm_content_last,
        click_id_kind_last, click_id_last, referrer_host_last, landing_page_last, touch_last_at,
        attribution_consent
      ) VALUES (
        ${orderId}, ${shop.id}, ${orderNumber}, ${initialStatus},
        ${PAYMENT_LABELS[paymentMethod] ?? paymentMethod ?? ''},
        ${shipping?.method ?? 'Zásilkovna'},
        ${customer.firstName??''}, ${customer.lastName??''},
        ${customer.company??''}, ${customer.ic??''}, ${customer.dic??''},
        ${customer.email??''}, ${customer.phone??''},
        ${customer.address??''}, ${customer.city??''}, ${customer.zip??''},
        ${customer.stat??'Česká republika'},
        ${customer.shippingFirstName??customer.firstName??''},
        ${customer.shippingLastName ??customer.lastName ??''},
        ${customer.shippingCompany  ??customer.company  ??''},
        ${customer.shippingPhone    ??customer.phone    ??''},
        ${customer.shippingAddress  ??customer.address  ??''},
        ${customer.shippingCity     ??customer.city     ??''},
        ${customer.shippingZip      ??customer.zip      ??''},
        ${shipping?.pickupPointId   ??''},
        ${shipping?.pickupPointName ??''},
        ${totalPrice}, ${invoiceNumber}, ${ipAddress??''}, ${paidAt},
        ${atribuce.utm_source_first}, ${atribuce.utm_medium_first}, ${atribuce.utm_campaign_first},
        ${atribuce.utm_term_first}, ${atribuce.utm_content_first},
        ${atribuce.click_id_kind_first}, ${atribuce.click_id_first}, ${atribuce.referrer_host_first},
        ${atribuce.landing_page_first}, ${atribuce.touch_first_at},
        ${atribuce.utm_source_last}, ${atribuce.utm_medium_last}, ${atribuce.utm_campaign_last},
        ${atribuce.utm_term_last}, ${atribuce.utm_content_last},
        ${atribuce.click_id_kind_last}, ${atribuce.click_id_last}, ${atribuce.referrer_host_last},
        ${atribuce.landing_page_last}, ${atribuce.touch_last_at},
        ${atribuce.attribution_consent}
      )
    `;

    for (const item of items) {
      const nakup = nakupniCenaZPolozky(item);
      await sql`
        INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price, product_id,
                                      cost_price, cost_price_vat_included)
        VALUES (${orderId}, ${item.sku??''}, ${String(item.supplierCode ?? '').trim()},
                ${item.name}, ${item.quantity}, ${item.price}, ${item.productId??null},
                ${nakup.cost_price}, ${nakup.cost_price_vat_included})
      `;
    }

    try {
      const { contactId, companyId } = await upsertCustomerToCRM(sql, shop, {
        email: customer.email, firstName: customer.firstName, lastName: customer.lastName,
        company: customer.company, phone: customer.phone, city: customer.city,
        country: customer.stat || 'Česká republika',
      });
      if (contactId || companyId) {
        await sql`
          UPDATE shop_orders SET crm_contact_id = ${contactId}, crm_company_id = ${companyId}
          WHERE id = ${orderId}
        `;
      }
    } catch (err) {
      request.log.warn({ err }, 'CRM upsert selhal (nekritické)');
    }

    // Použití slevového kódu jen pro přehled v Obchod → Slevové kódy:
    // chyba objednávku nezastaví (vzor CRM výše).
    if (b.slevovyKod) {
      try {
        await zapisPouziti(sql, shop.id, orderId, b.slevovyKod);
      } catch (err) {
        request.log.warn({ chyba: { name: err.name, code: err.code, message: err.message }, orderId }, 'Použití slevového kódu se nezapsalo (nekritické)');
      }
    }

    // Zákazník v pokladně odmítl obchodní sdělení (e-mail po objednávce,
    // rozesílky, src/rozesilky.js). Chyba objednávku nezastaví, ale zaloguje
    // se: bez zápisu by e-mail po objednávce mohl odejít.
    if (b.odmitaObchodniSdeleni === true && customer.email) {
      try {
        await odhlasitAdresu(sql, shop.id, customer.email, 'pokladna');
      } catch (err) {
        request.log.error({ chyba: { name: err.name, code: err.code, message: err.message }, orderId }, 'Odmítnutí obchodních sdělení se nezapsalo');
      }
    }

    if (PAYMENT_LABELS[paymentMethod] === 'Bankovní převod') {
      await issueProformaForOrder(sql, request.log, orderId);
    }

    sendPushToAll({
      title: `Nová objednávka – ${shop.name}`,
      body: `#${orderNumber} · ${customer.firstName} ${customer.lastName} · ${totalPrice} CZK`,
      url: `/ucetnictvi/objednavky/${orderId}`,
    }, 'new_order', { shopId: shop.id })
      .then(({ odeslano, selhalo, duvod }) => {
        if (!odeslano) request.log.warn({ orderNumber, selhalo, duvod }, 'Push o nové objednávce neodešel');
      })
      .catch(err => request.log.error({ err, orderNumber }, 'Push o nové objednávce selhal'));

    return reply.send({ orderId, orderNumber, invoiceNumber });
  });

  // ── Odhlášení z marketingových e-mailů ───────────────────────
  //
  // Stránka e-shopu /odhlaseni?t=<token> se zeptá na stav (maskovaná adresa)
  // a tlačítkem odhlásí; jednoklikové odhlášení z poštovního klienta
  // (List-Unsubscribe-Post) jde přes routu e-shopu sem. Token cizího
  // e-shopu vypadá jako neznámý. Celá adresa ven nejde nikdy.

  fastify.get('/api/eshop/odhlaseni/:token', SKRYTO, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const stav = await stavTokenu(sql, request.eshop.id, String(request.params.token ?? ''));
    if (!stav) return reply.code(404).send({ error: 'Odkaz na odhlášení neplatí', kod: 'token-neplatny' });
    return reply.send(stav);
  });

  fastify.post('/api/eshop/odhlaseni', SKRYTO, async (request, reply) => {
    const token = request.body?.token;
    if (typeof token !== 'string' || !token) return reply.code(400).send({ error: 'Chybí token', kod: 'neplatna-data' });
    const v = await odhlasitTokenem(sql, request.eshop.id, token);
    if (!v) return reply.code(404).send({ error: 'Odkaz na odhlášení neplatí', kod: 'token-neplatny' });
    if (!v.uzOdhlaseno) request.log.info({ shop: request.eshop.slug }, 'Adresa se odhlásila z marketingových e-mailů');
    return reply.send({ ok: true, ...v });
  });

  // ── Slevové kódy ─────────────────────────────────────────────

  /*
   * Platí kód v e-shopu klíče dnes (pražský den)? 200 { slevovyKod, procent,
   * platnostDo }, jinak 404 { error, kod: 'kod-neplatny' } – neznámý,
   * ukončený, vypršelý i teprve budoucí kód vypadá stejně. Slevu počítá
   * web sám (jen ze zboží, se slevou účtu se nesčítá). docs/api.md.
   */
  fastify.get('/api/eshop/slevove-kody/:kod', SKRYTO, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const k = await platnyKod(sql, request.eshop.id, String(request.params.kod ?? '').slice(0, 64));
    if (!k) return reply.code(404).send({ error: 'Slevový kód neplatí', kod: 'kod-neplatny' });
    return reply.send(kodProApi(k));
  });

  // ── Poptávky ─────────────────────────────────────────────────

  /*
   * Poptávka z formuláře e-shopu (Dílna: Upleteme za vás). Nevyžaduje
   * vyplněnou identitu e-shopu jako objednávky: poptávka se nesmí ztratit
   * kvůli nastavení. Maličkosti ořízne a vrátí v `upozorneni`, odmítne jen
   * poptávku bez e-mailu i telefonu. Opakování se stejným externiId vrátí
   * tutéž poptávku (200) bez nového čísla, souborů, pushe a rozeslání
   * pletařkám. docs/api.md.
   */
  fastify.post('/api/eshop/poptavky', {
    ...SKRYTO,
    bodyLimit: POPTAVKA_BODY_LIMIT,
    errorHandler: chybaPoptavkyApi,
    // Až po ověření klíče (hook pluginu běží dřív) a dřív, než se čte tělo:
    // text/plain by Fastify přečetl jako řetězec, multipart by nečetl vůbec.
    onRequest: async (request, reply) => {
      const typ = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (typ !== 'application/json') {
        return reply.code(415).send({ error: 'Poptávka musí být JSON (Content-Type: application/json)' });
      }
    },
  }, async (request, reply) => {
    const shop = request.eshop;
    const vstup = poptavkaZApi(request.body);
    if (vstup.chyba) return reply.code(400).send(vstup.chyba);

    const { data, prilohy, upozorneni, externiId } = vstup;
    const p = await zalozPoptavku(sql, {
      ...data, shopId: shop.id, zdroj: 'eshop', externiId,
      udalost: `Poptávka přijata z e-shopu ${shop.name}`,
    }, { prilohy, upozorneni, log: request.log });

    // Do logu jen identifikátory, nikdy jméno ani e-mail zákazníka.
    request.log.info({ poptavka: p.id, cislo: p.cislo, shop: shop.slug, nova: p.nova }, 'Poptávka z API e-shopu');
    if (p.nova) pushNovaPoptavka(sql, p, { shopId: shop.id, eshop: shop.name, kdo: data.jmeno || data.firma || data.email || data.telefon, typ: data.typ, log: request.log });
    // Rozeslání pletařkám (src/pletarky-rozeslani.js): nová poptávka se zapnutou
    // automatikou e-shopu odejde v okně 8–20 h hned, na pozadí po odpovědi.
    // Nečeká se na ně a chyba odpověď e-shopu nezmění.
    poPrijetiPoptavky(sql, p, { log: request.log });

    return reply.code(p.nova ? 201 : 200).send({
      id: p.id, cislo: p.cislo, stav: p.stav, adresa: `/ucetnictvi/poptavky/${p.id}`, upozorneni,
    });
  });

  // ── Pletařky (jen e-shop s výrobními kroky, Dílna) ───────────
  //
  // Smlouva s e-shopem je v docs/api.md (výslovné seznamy polí, kódy chyb).
  // `:userId` = crm_contacts.id registrovaného a aktivního účtu TOHOTO
  // e-shopu s profilem (ne záznamem po odvolání), jinak 404. E-shop ho bere
  // jen z ověřené relace. Do logu jen id, nikdy jméno, e-mail ani telefon.

  // Brána až po ověření klíče (hook pluginu běží dřív) a dřív, než se čte tělo.
  const branaPletarek = async (request, reply) => {
    if (!(await maPletarky(sql, request.eshop.id))) return chybaPletarky(reply, 404, 'nepodporovano');
  };
  // E-shop posílá Content-Type: application/json u každého volání, i s tělem {}.
  const jenJson = async (request, reply) => {
    const typ = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (typ !== 'application/json') {
      return reply.code(415).send({ error: 'Tělo musí být JSON (Content-Type: application/json)', kod: 'nepodporovany-typ' });
    }
  };
  const PLETARKY_CTENI = { ...SKRYTO, errorHandler: chybaPletarkyApi, onRequest: [branaPletarek] };
  const PLETARKY_ZAPIS = { ...SKRYTO, errorHandler: chybaPletarkyApi, onRequest: [branaPletarek, jenJson] };

  /*
   * Registrace z formuláře /pro-pletarky. Účet (nebo povýšení hosta), hash
   * hesla, profil i ukázka vzniknou v jedné transakci; opakování se stejným
   * externiId vrátí 200 s týmž tělem. Pořadí kroků a zámek v registrujPletarku().
   */
  fastify.post('/api/eshop/pletarky', { ...PLETARKY_ZAPIS, bodyLimit: PLETARKA_BODY_LIMIT }, async (request, reply) => {
    const shop = request.eshop;
    const vstup = registraceZApi(request.body);
    if (vstup.chyba) return reply.code(vstup.chyba.status).send({ error: vstup.chyba.error, kod: vstup.chyba.kod });

    const vysledek = await registrujPletarku(sql, shop, vstup.data, { log: request.log });
    if (vysledek.kod) {
      request.log.info({ shop: shop.slug, kod: vysledek.kod }, 'Registrace pletařky z e-shopu odmítnuta');
      return chybaPletarky(reply, vysledek.status, vysledek.kod);
    }
    request.log.info({
      pletarka: vysledek.body.id, userId: vysledek.body.userId, shop: shop.slug,
      nova: vysledek.status === 201, novyUcet: vysledek.body.novyUcet,
    }, 'Registrace pletařky z e-shopu');
    return reply.code(vysledek.status).send(vysledek.body);
  });

  // Komu e-shop dá slevu pro pletařky: [{ email, sleva }]. Potvrzení e-mailu
  // kontroluje e-shop u sebe.
  fastify.get('/api/eshop/pletarky/seznam', PLETARKY_CTENI, async (request, reply) => {
    return reply.send({ pletarky: await seznamProEshop(sql, request.eshop.id) });
  });

  // Hlášení e-shopu: pletařka potvrdila adresu (odkaz z e-mailu, nastavení
  // hesla z pozvánky). Zapíše se jen poprvé. 200 { ok }, ne 204: e-shop
  // na úspěch volá res.json().
  fastify.post('/api/eshop/pletarky/:userId/overeno', PLETARKY_ZAPIS, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    if (await potvrdEmail(sql, p.id)) {
      request.log.info({ pletarka: p.id, shop: request.eshop.slug }, 'E-shop potvrdil e-mail pletařky');
    }
    return reply.send({ ok: true });
  });

  const profilProApi = async (p) =>
    pletarkaProApi(p, await poctyZakazek(sql, p.id), (await stavPodminek(sql, [p.id])).get(p.id));

  fastify.get('/api/eshop/pletarky/:userId', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    return reply.send(await profilProApi(p));
  });

  // Úprava profilu z administrace e-shopu: jen pole profilu (dovednosti,
  // kapacita, region, …) se stejnou kontrolou jako registrace. Stav, lhůtu,
  // poznámku obsluhy ani ukázky pletařka nemění; jiné klíče se ignorují.
  fastify.patch('/api/eshop/pletarky/:userId', PLETARKY_ZAPIS, async (request, reply) => {
    const shopId = request.eshop.id;
    const p = await pletarkaProEshop(sql, shopId, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');

    const zmeny = sloupceZProfiluApi(request.body?.profil, { castecne: true });
    if (!zmeny) return reply.code(400).send({ error: 'Neplatná data profilu: profil', kod: 'neplatna-data' });
    const vysledek = await ulozPletarku(sql, p.id, zmeny, PRAVIDLA_API);
    if (vysledek?.chyby) {
      return reply.code(400).send({ error: `Neplatná data profilu: ${polaApi(vysledek.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    const po = vysledek?.ok ? await pletarkaProEshop(sql, shopId, request.params.userId) : null;
    if (!po) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, zmeneno: vysledek.zmeneno }, 'Pletařka upravila profil v e-shopu');
    return reply.send(await profilProApi(po));
  });

  // Souhlas s Podmínkami spolupráce z účtu. Které znění zrovna platí, ví jen
  // e-shop, a jiné odmítne sám; tady platí poslední odsouhlasené. Závazná
  // potvrzení, která na souhlas čekala, odejdou na pozadí po odpovědi.
  fastify.post('/api/eshop/pletarky/:userId/podminky', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const { verze, podminky, vlastnictvi, prohlaseni } = request.body ?? {};
    const v = await ulozSouhlas(sql, p, { verze, podminky, vlastnictvi, prohlaseni }, { zdroj: 'ucet', log: request.log });
    if (v.chyba === 'neplatna-data') {
      return reply.code(400).send({ error: `Neplatný souhlas: ${Object.keys(v.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    if (v.chyba) {
      request.log.info({ pletarka: p.id, shop: request.eshop.slug, kod: v.chyba }, 'Souhlas pletařky z e-shopu odmítnut');
      return chybaPletarky(reply, 404, v.chyba);
    }
    return reply.send({ podminky: podminkyProApi(p, v.podminky) });
  });

  // Odvolání souhlasu („Zrušit registraci pletařky“). Zákaznický účet zůstává;
  // po stavu Nespolupracuje zůstane záznam bez osobních údajů profilu. Jestli se
  // její smlouvy a nabídky uložily do archivu, jí e-shop řekne podle `archivovano`.
  // POST s tělem {}, ne DELETE: e-shop posílá Content-Type: application/json
  // u každého volání a Fastify 5 u DELETE s JSON typem a prázdným tělem vrátí 400.
  fastify.post('/api/eshop/pletarky/:userId/odvolat', PLETARKY_ZAPIS, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const vysledek = await smazatPletarku(sql, p.id, { log: request.log });
    if (!vysledek) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    if (vysledek.chyba === 'aktivni-zakazka') return chybaPletarky(reply, 409, 'aktivni-zakazka');
    request.log.info({
      pletarka: p.id, shop: request.eshop.slug, zachovanZaznam: vysledek.zachovanZaznam, archivovano: vysledek.archivovano,
      priloh: vysledek.priloh, poptavek: vysledek.poptavky.length,
    }, 'Pletařka odvolala souhlas v e-shopu');
    // Obsluze tam, kde zmizela nabídka nebo dotaz bez odpovědi. Nečeká se na to a nevyhodí to.
    pushZrusenaRegistrace(sql, vysledek.poptavky, { log: request.log });
    return reply.send({ ok: true, archivovano: vysledek.archivovano });
  });

  // ── Zakázky pletařky (administrace v e-shopu) ────────────────
  //
  // Jádro je v src/pletarky-zakazky.js, dotazy v src/pletarky-otazky.js.
  // Všechno vidí jen pletařka ve stavu Spolupracuje s potvrzenou adresou;
  // jinak jen rozpracovanou vybranou zakázku (poptávka není hotová ani
  // zrušená), bez ní 404. `:rid` = id oslovení, `:aid` = id přílohy, obojí
  // jen v rámci `:userId` a e-shopu klíče, jinak 404. Nikdy údaje zákazníka,
  // poznámka obsluhy, historie ani ceny zboží (výslovné seznamy polí
  // v docs/api.md).

  fastify.get('/api/eshop/pletarky/:userId/poptavky', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const zakazky = await zakazkyProApi(sql, p, request.eshop.id);
    if (!zakazky) return chybaPletarky(reply, 404, 'zakazky-nedostupne');
    return reply.send({ zakazky });
  });

  fastify.get('/api/eshop/pletarky/:userId/poptavky/:rid', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const zakazka = await zakazkaDetailProApi(sql, p, request.eshop.id, request.params.rid);
    if (!zakazka) return chybaPletarky(reply, 404, 'zakazka-nenalezena');
    return reply.send(zakazka);
  });

  // Předloha stejně jako v e-mailu (přeuložený obrázek predloha-<n>.<ext>)
  // s hlavičkami jako /doklady (posliSoubor).
  fastify.get('/api/eshop/pletarky/:userId/poptavky/:rid/prilohy/:aid', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await predlohaZakazkyProApi(sql, p, request.eshop.id, request.params.rid, request.params.aid);
    if (v.chyba) return chybaPletarky(reply, 404, v.chyba);
    return posliSoubor(reply, { buf: v.soubor.buf, name: v.soubor.filename, mime: v.soubor.mime, download: false });
  });

  // Odpověď pletařky: zájem s cenou za práci a termínem, nebo nezájem.
  // Změnit ji jde, dokud obsluha nikoho nevybrala; pak 409 zakazka-uzavrena.
  // Se zněním podmínek, které pletařka neodsouhlasila, 409 podminky.
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/odpoved', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await odpovedZApi(sql, p, request.eshop.id, request.params.rid, request.body, { log: request.log });
    if (v.chyba === 'neplatna-data') {
      return reply.code(400).send({ error: `Neplatná odpověď: ${Object.keys(v.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    if (v.chyba) {
      request.log.info({ pletarka: p.id, shop: request.eshop.slug, kod: v.chyba, duvod: v.duvod }, 'Odpověď pletařky z e-shopu odmítnuta');
      if (v.chyba === 'podminky') return chybaPletarky(reply, 409, 'podminky');
      return v.chyba === 'konflikt' ? chybaPletarky(reply, 409, 'zakazka-uzavrena') : chybaPletarky(reply, 404, 'zakazka-nenalezena');
    }
    return reply.send(v.zakazka);
  });

  // „Nabídka platí dál“: ode dneška dalších 30 dnů (lzeProdlouzit v detailu).
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/prodlouzit', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await prodlouzitZApi(sql, p, request.eshop.id, request.params.rid, { log: request.log });
    if (v.chyba) {
      request.log.info({ pletarka: p.id, shop: request.eshop.slug, kod: v.chyba, duvod: v.duvod }, 'Prodloužení nabídky z e-shopu odmítnuto');
      if (v.chyba === 'termin-uplynul') return chybaPletarky(reply, 409, 'termin-uplynul');
      return v.chyba === 'konflikt' ? chybaPletarky(reply, 409, 'zakazka-uzavrena') : chybaPletarky(reply, 404, 'zakazka-nenalezena');
    }
    return reply.send(v.zakazka);
  });

  // Dotaz pletařky k zakázce, na kterou se ještě smí ptát (lzeSePtat v detailu).
  // `externiId` je ID odeslání z prohlížeče: opakování téhož nic nezdvojí (200).
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/otazky', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await otazkaZApi(sql, p, request.eshop.id, request.params.rid, request.body, { log: request.log });
    if (v.chyba === 'neplatna-data') {
      return reply.code(400).send({ error: `Neplatný dotaz: ${Object.keys(v.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    if (v.chyba) {
      request.log.info({ pletarka: p.id, shop: request.eshop.slug, kod: v.chyba, duvod: v.duvod }, 'Dotaz pletařky z e-shopu odmítnut');
      if (v.chyba === 'externi-id-obsazeno') return chybaPletarky(reply, 409, 'externi-id-obsazeno');
      if (v.chyba === 'konflikt') return chybaPletarky(reply, 409, v.duvod === 'mnoho' ? 'mnoho-otazek' : 'zakazka-uzavrena');
      return chybaPletarky(reply, 404, 'zakazka-nenalezena');
    }
    return reply.code(v.nova ? 201 : 200).send(v.zakazka);
  });

  // Pletařka si odpovědi zobrazila (do času `do`): v účtu zmizí štítek nové odpovědi.
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/otazky/videno', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await videnoZApi(sql, p, request.eshop.id, request.params.rid, request.body);
    if (v.chyba === 'neplatna-data') return reply.code(400).send({ error: 'Neplatný čas: do', kod: 'neplatna-data' });
    if (v.chyba) return chybaPletarky(reply, 404, 'zakazka-nenalezena');
    return reply.send({ ok: true });
  });

  // ── Hotový kus (administrace v e-shopu) ──────────────────────
  //
  // Jádro je v src/pletarky-kus.js. Zapisovat smí jen vybraná pletařka, dokud
  // kus neoznámí jako hotový a neodešle ho (lzePrize a lzeUpleteno v detailu),
  // i když mezitím přestala spolupracovat. Každý zápis vrací čerstvý detail
  // zakázky. `:fid` je veřejné ID fotky, jen v rámci zakázky, jinak 404.

  /** Odmítnutá příze, fotka nebo Mám upleteno: stav podle kódu, vadná pole jen v textu chyby. */
  const chybaKusu = (request, reply, p, v) => {
    if (v.chyba === 'neplatna-data') {
      return reply.code(400).send({ error: `Neplatná data zakázky: ${Object.keys(v.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, kod: v.chyba }, 'Hotový kus z e-shopu odmítnut');
    return chybaPletarky(reply, STAVY_KUSU[v.chyba], v.chyba, CHYBY_KUSU[v.chyba]);
  };

  // Den, kdy příze dorazila: podle něj se posune termín. { dne: null } zapsaný den zruší.
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/prize', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await prizeZApi(sql, p, request.eshop.id, request.params.rid, request.body, { log: request.log });
    return v.chyba ? chybaKusu(request, reply, p, v) : reply.send(v.zakazka);
  });

  // Fotka v base64, `druh` kus nebo stitek. Uloží se jako nový JPEG bez metadat;
  // táž fotka téhož druhu podruhé nepřibude (200).
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/fotky', { ...PLETARKY_ZAPIS, bodyLimit: PLETARKA_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await fotkaZApi(sql, p, request.eshop.id, request.params.rid, request.body, { log: request.log });
    return v.chyba ? chybaKusu(request, reply, p, v) : reply.code(v.nova ? 201 : 200).send(v.zakazka);
  });

  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/fotky/:fid/smazat', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await smazatFotkuZApi(sql, p, request.eshop.id, request.params.rid, request.params.fid, { log: request.log });
    return v.chyba ? chybaKusu(request, reply, p, v) : reply.send(v.zakazka);
  });

  // Fotka hotového kusu, s ?velikost=nahled zmenšená. Hlavičky jako předloha (posliSoubor).
  fastify.get('/api/eshop/pletarky/:userId/poptavky/:rid/fotky/:fid', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await fotkaKusuProApi(sql, p, request.eshop.id, request.params.rid, request.params.fid, { nahled: request.query.velikost === 'nahled' });
    return v.chyba ? chybaKusu(request, reply, p, v) : posliSoubor(reply, { ...v.soubor, download: false });
  });

  // Mám upleteno: obsluha dostane upozornění, ať fotky zkontroluje. Podruhé nic nezmění (200).
  fastify.post('/api/eshop/pletarky/:userId/poptavky/:rid/upleteno', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await upletenoZApi(sql, p, request.eshop.id, request.params.rid, { log: request.log });
    return v.chyba ? chybaKusu(request, reply, p, v) : reply.send(v.zakazka);
  });

  // ── Práce pletařky (administrace v e-shopu) ──────────────────
  //
  // Jádro je v src/pletarky-reference.js. Číst a mazat je smí každá pletařka
  // s profilem, přidávat a měnit jen ta, která spolupracuje a má potvrzenou
  // adresu (lzeMenit). `:ref` a `:fid` jsou veřejná ID práce a fotky, jen
  // v rámci `:userId` a e-shopu klíče, jinak 404. Do logu jen id a kódy, nikdy
  // název ani popis práce.

  /** Odmítnutá práce nebo fotka: stav podle kódu, vadná pole jen v textu chyby. */
  const chybaPrace = (request, reply, p, v) => {
    if (v.chyba === 'neplatna-data') {
      return reply.code(400).send({ error: `Neplatná data práce: ${Object.keys(v.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, kod: v.chyba }, 'Práce pletařky z e-shopu odmítnuta');
    return chybaPletarky(reply, STAVY_PRACI[v.chyba], v.chyba);
  };

  fastify.get('/api/eshop/pletarky/:userId/reference', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    return reply.send({ reference: await praceProApi(sql, p.id), lzeMenit: maPlnyPristup(p) });
  });

  // `externiId` je ID odeslání z prohlížeče: opakování práci nezdvojí (200),
  // jen přepíše text, když se mezitím změnil. `zakazka` = :rid upletené zakázky.
  fastify.post('/api/eshop/pletarky/:userId/reference', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await zalozPraci(sql, p, request.body);
    if (v.chyba) return chybaPrace(request, reply, p, v);
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, prace: v.prace.id, nova: v.nova }, 'Práce pletařky z e-shopu');
    return reply.code(v.nova ? 201 : 200).send({ reference: v.prace });
  });

  fastify.patch('/api/eshop/pletarky/:userId/reference/:ref', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await upravitPraci(sql, p, request.params.ref, request.body);
    if (v.chyba) return chybaPrace(request, reply, p, v);
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, prace: v.prace.id }, 'Pletařka upravila práci v e-shopu');
    return reply.send({ reference: v.prace });
  });

  // Smazání práce i s fotkami. POST s tělem {}, ne DELETE, jako odvolat.
  fastify.post('/api/eshop/pletarky/:userId/reference/:ref/smazat', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await smazatPraci(sql, p.id, request.params.ref);
    if (v.chyba) return chybaPrace(request, reply, p, v);
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, prace: request.params.ref, fotek: v.fotek }, 'Pletařka smazala práci v e-shopu');
    return reply.send({ ok: true });
  });

  // Fotka v base64. Uloží se vždycky jako nový JPEG bez metadat; táž fotka
  // u téže práce podruhé nepřibude (200).
  fastify.post('/api/eshop/pletarky/:userId/reference/:ref/fotky', { ...PLETARKY_ZAPIS, bodyLimit: PLETARKA_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await pridatFotku(sql, p, request.params.ref, request.body, { log: request.log });
    if (v.chyba) return chybaPrace(request, reply, p, v);
    request.log.info({
      pletarka: p.id, shop: request.eshop.slug, prace: v.prace.id, fotek: v.prace.fotky.length, nova: v.nova,
    }, 'Fotka práce pletařky z e-shopu');
    return reply.code(v.nova ? 201 : 200).send({ reference: v.prace });
  });

  fastify.post('/api/eshop/pletarky/:userId/reference/:ref/fotky/:fid/smazat', { ...PLETARKY_ZAPIS, bodyLimit: ODPOVED_BODY_LIMIT }, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await smazatFotkuPrace(sql, p, request.params.ref, request.params.fid);
    if (v.chyba) return chybaPrace(request, reply, p, v);
    request.log.info({ pletarka: p.id, shop: request.eshop.slug, prace: v.prace.id, fotek: v.prace.fotky.length }, 'Pletařka smazala fotku práce v e-shopu');
    return reply.send({ reference: v.prace });
  });

  // Fotka práce, s ?velikost=nahled zmenšená. Hlavičky jako předloha (posliSoubor).
  fastify.get('/api/eshop/pletarky/:userId/reference/:ref/fotky/:fid', PLETARKY_CTENI, async (request, reply) => {
    const p = await pletarkaProEshop(sql, request.eshop.id, request.params.userId);
    if (!p) return chybaPletarky(reply, 404, 'pletarka-nenalezena');
    const v = await fotkaPraceProApi(sql, p, request.params.ref, request.params.fid, { nahled: request.query.velikost === 'nahled' });
    if (v.chyba) return chybaPrace(request, reply, p, v);
    return posliSoubor(reply, { ...v.soubor, download: false });
  });

  // ── Peněženka (administrace v e-shopu) ───────────────────────
  //
  // Jádro je v src/pletarky-penezenka.js. `:userId` je tu registrovaný a aktivní
  // účet, profil pletařky mít nemusí: odměny vidí i ta, která registraci zrušila
  // nebo přestala spolupracovat. `:id` je veřejné ID odměny, jen v rámci účtu
  // a e-shopu klíče, jinak 404. Každý zápis vrací totéž co čtení. Do logu jen kódy,
  // nikdy číslo účtu, údaje, částka ani text pletařky.

  // Odpověď s penězi, datem narození a adresou si po cestě nesmí nikdo uložit.
  const neukladat = async (request, reply) => { reply.header('Cache-Control', 'no-store'); };
  const PENEZENKA_CTENI = { ...PLETARKY_CTENI, onRequest: [neukladat, ...PLETARKY_CTENI.onRequest] };
  const PENEZENKA_ZAPIS = { ...PLETARKY_ZAPIS, onRequest: [neukladat, ...PLETARKY_ZAPIS.onRequest], bodyLimit: ODPOVED_BODY_LIMIT };

  /** Odmítnuté čtení nebo zápis Peněženky: stav podle kódu, vadná pole jen v textu chyby. */
  const chybaPenezenky = (request, reply, v) => {
    if (v.chyba === 'neplatna-data') {
      return reply.code(400).send({ error: `Neplatná data Peněženky: ${Object.keys(v.chyby).join(', ')}`, kod: 'neplatna-data' });
    }
    request.log.info({ shop: request.eshop.slug, kod: v.chyba }, 'Požadavek na Peněženku z e-shopu odmítnut');
    return chybaPletarky(reply, STAVY_PENEZENKY[v.chyba], v.chyba);
  };
  const posliPenezenku = (request, reply, v) => (v.chyba ? chybaPenezenky(request, reply, v) : reply.send(v.penezenka));

  fastify.get('/api/eshop/pletarky/:userId/penezenka', PENEZENKA_CTENI, async (request, reply) => {
    const penezenka = await penezenkaProApi(sql, request.eshop, request.params.userId);
    return penezenka ? reply.send(penezenka) : chybaPenezenky(request, reply, { chyba: 'ucet-nenalezen' });
  });

  // Kam odměny posílat a co patří na doklad. Změna čísla účtu jí pošle e-mail, na ten se nečeká.
  fastify.post('/api/eshop/pletarky/:userId/penezenka/udaje', PENEZENKA_ZAPIS, async (request, reply) =>
    posliPenezenku(request, reply, await ulozUdajeZApi(sql, request.eshop, request.params.userId, request.body, { log: request.log })));

  // Souhlas, ať za ni SEIL vystavuje vyúčtování, nebo jeho zrušení. Znění drží e-shop.
  fastify.post('/api/eshop/pletarky/:userId/penezenka/vyuctovani', PENEZENKA_ZAPIS, async (request, reply) =>
    posliPenezenku(request, reply, await ulozVyuctovaniZApi(sql, request.eshop, request.params.userId, request.body, { log: request.log })));

  // „Nesedí to“ k nezaplacenému dokladu od nás. Obsluha dostane upozornění.
  fastify.post('/api/eshop/pletarky/:userId/penezenka/:id/nesouhlas', PENEZENKA_ZAPIS, async (request, reply) =>
    posliPenezenku(request, reply, await ulozNesouhlasZApi(sql, request.eshop, request.params.userId, request.params.id, request.body, { log: request.log })));

  fastify.get('/api/eshop/pletarky/:userId/penezenka/:id/pdf', PENEZENKA_CTENI, async (request, reply) => {
    const v = await dokladProApi(sql, request.eshop, request.params.userId, request.params.id);
    return v.chyba ? chybaPenezenky(request, reply, v) : posliSoubor(reply, { ...v.soubor, download: false, cache: 'private, no-store' });
  });

  // ── Objednávky: změny ────────────────────────────────────────

  fastify.patch('/api/eshop/orders/:id/payment-method', SKRYTO, async (request, reply) => {
    const shopId = request.eshop.id;
    const { paymentMethod, status } = request.body || {};
    const totalPrice =
      request.body?.totalPrice == null ? null : Math.round(Number(request.body.totalPrice));
    const label = PAYMENT_LABELS[paymentMethod];
    if (!label) return reply.code(400).send({ error: 'paymentMethod musí být card, transfer nebo cod' });

    const [order] = await sql`
      SELECT * FROM shop_orders WHERE id = ${request.params.id} AND shop_id = ${shopId}
    `;
    if (!order) return reply.code(404).send({ error: 'Not found' });

    await sql`
      UPDATE shop_orders SET
        payment_method = ${label},
        total_price    = ${totalPrice ?? order.total_price},
        status         = ${status || order.status},
        paid_at        = ${okamzikPlatbySql(sql, status)},
        modified_at    = NOW()
      WHERE id = ${order.id} AND shop_id = ${shopId}
    `;

    if (label === 'Bankovní převod' && order.payment_method !== label) {
      await issueProformaForOrder(sql, request.log, order.id);
    }

    return reply.send({ ok: true });
  });

  fastify.patch('/api/eshop/orders/:id/tracking', SKRYTO, async (request, reply) => {
    const { trackingNumber, labelUrl } = request.body ?? {};
    // Původní číslo jen kvůli logu (přepis jiného čísla zásilky), chování se nemění.
    const [puvodni] = await sql`SELECT tracking_number FROM shop_orders WHERE id = ${request.params.id} AND shop_id = ${request.eshop.id}`;
    const result = await sql`
      UPDATE shop_orders
      SET tracking_number = ${trackingNumber??''}, label_url = ${labelUrl??''}, modified_at = NOW()
      WHERE id = ${request.params.id} AND shop_id = ${request.eshop.id}
    `;
    if (result.count === 0) return reply.code(404).send({ error: 'Objednávka nenalezena' });
    zalogujPrepisCislaZasilky(request.log, {
      orderId: request.params.id, puvodni: puvodni?.tracking_number, nove: trackingNumber ?? '', zdroj: `api-eshop:${request.eshop.slug ?? request.eshop.id}`,
    });
    return reply.send({ ok: true });
  });

  // ── Platební údaje ───────────────────────────────────────────
  //
  // Omezené na e-shop klíče: jinak by klíč jednoho e-shopu přečetl jméno
  // a adresu z cizí zálohovky a ještě ji nechal vystavit.

  fastify.get('/api/eshop/orders/:id/payment-details', SKRYTO, async (request, reply) => {
    const [order] = await sql`
      SELECT * FROM shop_orders WHERE id = ${request.params.id} AND shop_id = ${request.eshop.id} LIMIT 1
    `;
    if (!order) return reply.code(404).send({ error: 'Objednávka nenalezena' });
    if (order.payment_method !== 'Bankovní převod') {
      return reply.code(409).send({ error: 'not-transfer' });
    }

    try {
      const { paymentVs } = await import('../series-format.js');
      const proforma = await ensureProformaForOrder(sql, order);
      const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;

      let pdf = null;
      if (request.query.pdf === '1') {
        const buffer = await renderProformaPdf(sql, proforma);
        pdf = {
          filename: `zalohova-faktura-${proforma.number}.pdf`,
          contentBase64: Buffer.from(buffer).toString('base64'),
        };
      }

      return reply.send({
        variableSymbol: paymentVs(proforma, order.order_number),
        amount: Number(proforma.total_amount),
        currency: proforma.currency || 'CZK',
        dueDate: proforma.due_date,
        bankAccount: issuer?.bank_account || '',
        iban: issuer?.iban || '',
        swift: issuer?.swift || '',
        bankName: issuer?.bank_name || '',
        proformaNumber: proforma.number,
        pdf,
      });
    } catch (err) {
      request.log.error({ err }, 'Platební údaje k objednávce se nepodařilo sestavit');
      return reply.code(503).send({ error: 'Platební údaje nejsou k dispozici' });
    }
  });
}
