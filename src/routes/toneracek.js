import { getDb, generateId } from '../db.js';
import { sendOrderCancelledEmail } from '../email.js';
import { brandForShopId } from '../brand.js';
import { sendPushToAll } from '../push.js';
import { renderSeriesNumber } from '../series-format.js';
import { fetchPacketLabelPdf, fetchPacketsLabelsPdf, jePrevzataDopravcem, popisStavuZasilky } from '../packeta.js';
import { SLEDOVAT_DNI } from '../sledovani-zasilek.js';
import { popisPripominky } from '../pripominka-platby.js';
import {
  DUVODY_POZASTAVENI, ExpediceBeziError, duvodZadrzeni, duvodyNaDetailu, kadenceEshopu, najdiObjednavkyKExpedici, normalizujCisloZasilky,
  objednavkySeStavemSkladu, objednavkyVsechEshopuSeStavemSkladu, popisKadence, posledniZalohova, prazskyCas, pristiExpedice,
  spustExpedici, stavSkladuPoZmene, zalozBeh,
} from '../expedice.js';
import { bezpecnyNavrat } from '../navrat.js';
import { okamzikPlatbySql } from '../danovy-doklad.js';
import { VYRIZENA, vyridObjednavku } from '../vyrizeni-objednavky.js';
import {
  UPOZORNENI_NEJISTE, ZDROJE_BALIKU, hlaskaBaliku, kodProAdresu, podejBalik, stavBalikuProDetail, zalogujPrepisCislaZasilky,
} from '../balik-po-zaplaceni.js';
import { ceskeDatum } from '../prazsky-cas.js';
import { atribuceZTela, nakupniCenaZPolozky } from '../atribuce-objednavky.js';
import { parametr, strankovani } from '../strankovani.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { retezKObjednavce } from '../navazane-doklady.js';
import { vidiEshop, vRozsahu, eshopyVRozsahu } from '../rozsah-eshopu.js';
import { DRUHY_NAKUPU, desetinneCislo, smiNakup, nakupyKObjednavce } from '../nakupni-doklady.js';
import {
  CHYBY_OBJEDNANI, DUVODY_VYNECHANI, cenyZKatalogu, dodavateleKVyberu, objednatUDodavatele, overDodavatele, uzObjednane,
} from '../objednat-u-dodavatele.js';
import { chybejiciKObjednavce } from '../dodavka-nakupu.js';
import * as stavSkladu from '../stav-skladu.js';
import { odhlasitAdresu, odhlasitTokenem, stavTokenu } from '../rozesilky.js';
import { isAllowed } from '../access.js';
import { PRAVO_POPTAVKY, poptavkaViditelna } from '../poptavky.js';
import { nactiEkonomikuObjednavky } from '../ekonomika-objednavky.js';
import { nactiPotvrzeniPlatby, popisPotvrzeniPlatby } from '../potvrzeni-platby.js';
import { adresaObjednavky, potrebyZalozky, zalozkaObjednavky, zalozkyObjednavky } from '../detail-objednavky.js';
import { volbyStavu } from '../stav-objednavky.js';
import { K_VYRIZENI, STAVY_PREHLEDU, stavPrehleduSql } from '../stav-prehledu.js';
import { rezimUprav } from '../upravy.js';
import { sklademKObjednavce } from '../skladem-objednavky.js';
import { escapujLike } from '../hledani.js';
import { katalogProVyber, maKatalogObjednavky } from '../katalog-objednavky.js';
import { shodaEtagu } from '../katalog.js';
import {
  CHYBY_UPRAVY, ChybaUpravy, MAX_KUSU_RADKU, NOVYCH_RADKU, PREKAZKY_UPRAVY, automatickaSleva, historieUprav, jePomocny, otiskObjednavky,
  popisZmen, prekazkaUpravy, radkyFormulare, stavUpravy, upravPolozky,
} from '../uprava-objednavky.js';

const PRAZSKY_CAS = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/**
 * Co o objednávce ví sledování zásilek (src/sledovani-zasilek.js), řečí
 * detailu. `ceka` = automat ji vyřídí sám, až Zásilkovna převezme balík.
 * Stejné pravidlo jako najdiSledovaneZasilky(): faktura u nevyřízené
 * objednávky automat zastaví, kromě objednávky z nabídky, která fakturu
 * dostává už po zaplacení zálohovky.
 */
function sledovaniZasilky(order, { maFakturu, zNabidky = false, now = new Date() }) {
  const sledovanaDo = order.warehouse_sent_at
    ? new Date(order.warehouse_sent_at).getTime() + SLEDOVAT_DNI * 86_400_000
    : 0;
  return {
    stav: order.packet_status ? popisStavuZasilky(order.packet_status, order.packet_status_text) : '',
    kdy: order.packet_status_at ? PRAZSKY_CAS.format(new Date(order.packet_status_at)) : '',
    prevzato: jePrevzataDopravcem({ codeText: order.packet_status }),
    ceka: Boolean(order.warehouse_sent_at && order.tracking_number) && (!maFakturu || zNabidky) && !order.auto_fulfilled_at
      && !['Vyřízena', 'Stornována'].includes(order.status) && now.getTime() < sledovanaDo,
    vyrizenoAutomaticky: order.auto_fulfilled_at ? PRAZSKY_CAS.format(new Date(order.auto_fulfilled_at)) : '',
    chyba: order.auto_fulfill_error || '',
  };
}

/** Hodnoty sloupce „Sklad" v seznamu objednávek – filtr bere jen tyhle (src/stav-skladu.js). */
const SKLAD_STAVY = stavSkladu.STAVY_SKLADU;

const ORDER_STATUSES = ['Přijata', 'Vyřízena', 'Stornována'];

/**
 * Zdroj kontaktu a firmy pro CRM. Až přibude druhý e-shop, dostane vlastní
 * hodnotu – filtr v `/crm/kontakty` a `/crm/firmy` je na ni postavený.
 *
 * Dřív se zdroj psal do `notes` jako „Zákazník Toneráček.cz". Nešlo se na to
 * spolehnout: do téhož sloupce si e-shop ukládá záložní hash hesla
 * (`PWDHASH:…`), takže u registrovaného zákazníka poznámka o zdroji zanikla.
 */
const SOURCE = 'Toneráček.cz';

const PAYMENT_LABELS = {
  card: 'Platba kartou',
  transfer: 'Bankovní převod',
  cod: 'Dobírka',
};

// Výsledek schválení nabídky: ?prevod= po přesměrování z POST
// /ucetnictvi/vydane-nabidky/:id/schvalit (jen s právem Přijaté objednávky,
// bez něj se vrací na nabídku). V adrese jen kódy, texty jsou tady.
const VYSLEDKY_PREVODU = Object.freeze({
  __proto__: null,
  ok: ['ok', 'Objednávka vytvořena ze schválené nabídky.'],
  crm: ['varovani', 'Objednávka je vytvořená, ale zápis zákazníka do CRM se nepovedl. Kontakt přiřaďte ručně.'],
  zalohovka: ['chyba', 'Objednávka je vytvořená, ale zálohovou fakturu se nepodařilo vystavit. Vystavte ji tlačítkem v kartě Navázané doklady, odejde i zákazníkovi.'],
  zalohovkaEmail: ['varovani', 'Zálohová faktura je vystavená, ale e-mail zákazníkovi neodešel. Pošlete ji z detailu faktury.'],
});

// ── CRM upsert zákazníka ──────────────────────────────────────

async function upsertCustomerToCRM(sql, { email, firstName, lastName, company, phone, city, country, isRegistered, source = SOURCE }) {
  if (!email) return { contactId: null, companyId: null };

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

  const isReg = isRegistered ? true : false;
  const existing = await sql`SELECT id, is_registered FROM crm_contacts WHERE LOWER(email) = LOWER(${email}) LIMIT 1`;

  let contactId;
  if (existing[0]) {
    const newIsReg = existing[0].is_registered || isReg;
    await sql`
      UPDATE crm_contacts SET
        first_name   = ${firstName || ''},
        last_name    = ${lastName  || ''},
        phone        = ${phone     || ''},
        company_id   = COALESCE(company_id, ${companyId}),
        is_registered = ${newIsReg},
        source       = COALESCE(source, ${source}),
        modified_at  = NOW()
      WHERE id = ${existing[0].id}
    `;
    contactId = existing[0].id;
  } else {
    contactId = generateId();
    await sql`
      INSERT INTO crm_contacts
        (id, first_name, last_name, email, phone, company_id, is_registered, source)
      VALUES
        (${contactId}, ${firstName||''}, ${lastName||''}, ${email},
         ${phone||''}, ${companyId}, ${isReg}, ${source})
    `;
  }

  return { contactId, companyId };
}

// ── Ověření API klíče (Toneráček – env var Bearer) ───────────

function verifyApiKey(request) {
  const auth = request.headers['authorization'] || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const expected = process.env.TONERACEK_API_KEY;
  return expected && key === expected;
}

// ── Helper: toneráček shop ────────────────────────────────────
//
// Podání balíku u Zásilkovny se přestěhovalo do src/expedice.js – potřebuje ho
// i ranní expedice, protože u převodu vzniká zásilka až přepnutím na
// „Vyřízena", takže zaplacená objednávka ráno štítek nemá. Volá ho odtamtud
// i vyřízení objednávky (src/vyrizeni-objednavky.js).

async function getToneracekShopId(sql) {
  const rows = await sql`SELECT id FROM shops WHERE slug = 'toneracek' LIMIT 1`;
  return rows[0]?.id ?? null;
}

// ── Admin: který e-shop ───────────────────────────────────────
//
// Seznam objednávek bez ?eshop= je celkový přehled všech e-shopů (logo
// e-shopu v prvním sloupci), ?eshop=<slug> ukáže jeden e-shop. Detail
// a akce nad objednávkou berou e-shop z objednávky samé: všechny odkazy
// (push o nové objednávce, detail faktury, upozornění na chybějící doklad,
// CRM) míří na /ucetnictvi/objednavky/:id bez e-shopu a musí fungovat pro
// Toneráček i pro Dílnu.

/** E-shop, který bere ruční expedice bez shop_id (starší formuláře). */
const VYCHOZI_ESHOP = 'toneracek';

/** Celý řádek e-shopu – nastavení expedice i stav skladu ho potřebují. */
async function shopPodleSlugu(sql, slug) {
  const [shop] = await sql`SELECT * FROM shops WHERE slug = ${slug} LIMIT 1`;
  return shop ?? null;
}

/**
 * Ekonomika objednávky (záložka detailu, POST …/ekonomika): nákupní ceny,
 * marže a čistý zisk vidí a nákup dopravy zapisuje, kdo vidí vydané
 * objednávky zboží (ceny dodavatelů vidí, kdo vidí jejich faktury).
 */
function smiEkonomiku(user) {
  return smiNakup(user, 'vydana_objednavka');
}

/**
 * Záložka detailu z adresy nebo formuláře (?tab=, skryté pole `tab`): jen
 * ta, kterou člověk vidí (src/detail-objednavky.js), jinak Základní informace.
 */
function zalozkaProUzivatele(tab, user) {
  return zalozkaObjednavky(tab, zalozkyObjednavky({ ekonomika: smiEkonomiku(user) }));
}

/**
 * Detail objednávky po podání balíku ikonou: ?balik=<kód> a záložka, ze
 * které obsluha klikla (výchozí Základní informace do adresy nejde).
 */
function adresaPoPodaniBaliku(orderId, tab, kod, user) {
  return adresaObjednavky(orderId, zalozkaProUzivatele(tab, user), `balik=${encodeURIComponent(kod)}`);
}

/** E-shop, kterému objednávka patří; null, když objednávka neexistuje. */
async function shopObjednavky(sql, orderId) {
  const [shop] = await sql`
    SELECT s.* FROM shop_orders o JOIN shops s ON s.id = o.shop_id
    WHERE o.id = ${orderId} LIMIT 1
  `;
  return shop ?? null;
}

/**
 * Parametr e-shopu do odkazů seznamu. Jde do adresy vždy, i u Toneráčku:
 * seznam bez parametru je celkový přehled všech e-shopů.
 */
function eshopParam(shop) {
  return shop ? `eshop=${encodeURIComponent(shop.slug)}` : '';
}

/** Adresa seznamu objednávek e-shopu s dalšími parametry. */
function seznamObjednavek(shop, ...parametry) {
  const p = [...parametry, eshopParam(shop)].filter(Boolean);
  return '/ucetnictvi/objednavky' + (p.length ? '?' + p.join('&') : '');
}

/**
 * Kadence automatické expedice řečí obsluhy, pro tooltipy seznamu i detailu:
 * „ve středu a v neděli v 19:00“ a nejbližší termín „st 3. 12. v 19:00“.
 * Neaktivní e-shop automat neobchází (tikExpedice bere jen aktivní), do
 * skladu z něj jde poslat jen ručně: „jen ručně, automat neposílá“, bez termínu.
 */
function kadenceProUi(shop, now = new Date()) {
  const kadence = shop?.active === false ? { ...kadenceEshopu(shop), dny: [] } : kadenceEshopu(shop);
  return { popis: popisKadence(kadence), pristi: pristiExpedice(kadence, now) };
}

/** Kolik objednávek jde najednou do hromadné akce – víc než stránka seznamu neukáže. */
const MAX_VYBER = 100;

/** Id vybraných objednávek z formuláře (`ids` jednou i vícekrát), bez duplicit. */
function vybraneObjednavky(body) {
  return [...new Set([].concat(body?.ids ?? []).map(v => String(v).trim()).filter(Boolean))].slice(0, MAX_VYBER);
}

/**
 * Návrat do seznamu po hromadné akci: tentýž filtr i stránka, bez hlášek
 * minulé akce. Jinam než na seznam objednávek nevede.
 */
function navratDoSeznamu(zpet, parametry) {
  const SEZNAM = '/ucetnictvi/objednavky';
  const url = new URL(bezpecnyNavrat(zpet, SEZNAM), 'http://seil.invalid');
  if (url.pathname !== SEZNAM) return SEZNAM + '?' + new URLSearchParams(parametry);
  for (const klic of ['expedice', 'preskoceno', 'error', 'objednano', 'vynechano', 'skladem', 'chyba']) url.searchParams.delete(klic);
  for (const [klic, hodnota] of Object.entries(parametry)) {
    if (hodnota !== '' && hodnota != null) url.searchParams.set(klic, String(hodnota));
  }
  return url.pathname + url.search;
}

/**
 * Objednávka tak, jak ji dostane e-shop: `invoice_number` je číslo vydané
 * faktury (`vydana_faktura` z dotazu), jinak prázdné.
 *
 * `shop_orders.invoice_number` se zákazníkovi neposílá. Objednávky z doby
 * před migrací 039 v něm nesou vymyšlené „FV-<rok>-<objednávka>“ – i ty, ke
 * kterým mezitím vznikla faktura s číslem z řady (2026NNNN), takže e-shop
 * ukazoval jiné číslo, než nese PDF. Data se kvůli tomu nepřepisují.
 *
 * Pole `prijemce` (balík pletařce z nabídky) má jen kopie v
 * routes/eshop-api.js: Toneráček balík jinému příjemci neumí a nabídky nemá.
 */
export function objednavkaProEshop({ vydana_faktura, ...objednavka }) {
  return { ...objednavka, invoice_number: vydana_faktura ?? '' };
}

/**
 * Volby načtení ekonomiky objednávky (nactiEkonomikuObjednavky,
 * src/ekonomika-objednavky.js) pro uživatele: katalog Dílny, odkazy na
 * vydané objednávky zboží a cena práce vybrané pletařky jen tomu, kdo vidí
 * její poptávku – právo Přijaté poptávky a poptávka v jeho rozsahu
 * (rozsahPoptavek, rozhodnutí majitele 5. 12. 2026), stejně jako karta
 * Navázané doklady a oslovení v CRM pletařky. Ostatním „skryto“.
 */
export function volbyEkonomiky(sql, user) {
  return {
    cenyZKatalogu,
    smiPrace: (poptavkaId) => isAllowed(user, PRAVO_POPTAVKY) && poptavkaViditelna(sql, user, poptavkaId),
    cestaVo: DRUHY_NAKUPU.vydana_objednavka.cesta,
  };
}

export default async function toneracekRoutes(fastify) {
  const sql = getDb();

  // ── Helpers ────────────────────────────────────────────────

  /**
   * Poznámka zákazníka se **nevydává**, dokud si o ni volající neřekne.
   *
   * E-shop si do ní ukládá záložní kopii bcrypt hashe hesla (`PWDHASH:…`,
   * zapisuje ji registrace a reset hesla). Dokud ji mapContact() vracel
   * plošně, chodila v každé odpovědi o uživateli, e-shop celý objekt posílal
   * klientovi a hash hesla každého zákazníka pak trvale ležel v localStorage
   * jeho prohlížeče.
   *
   * Potřebuje ji jedině přihlášení, a to si ji vyžádá přes `?withNote=1`.
   */
  function mapContact(row, { includeNote = false } = {}) {
    const contact = {
      id:               row.id,
      email:            row.email,
      jmeno:            row.first_name,
      prijmeni:         row.last_name,
      telefon:          row.phone || '',
      firma:            row.company_name || '',
      ulice:            row.address || '',
      mesto:            row.city || '',
      psc:              row.zip || '',
      datumRegistrace:  row.created_at,
      souhlasMarketing: !!row.marketing_consent,
      souhlasNotifikace:!!row.notifications_consent,
      souhlasGdpr:      !!row.gdpr_consent_at,
      aktivni:          row.active !== false,
    };
    if (includeNote) contact.poznamka = row.notes || null;
    return contact;
  }

  // ── API: Uživatelé (zákazníci Toneráček) ───────────────────

  fastify.get('/api/toneracek/users', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const email = (request.query.email || '').trim().toLowerCase();
    if (!email) return reply.code(400).send({ error: 'email required' });

    const rows = await sql`
      SELECT * FROM crm_contacts
      WHERE LOWER(email) = ${email} AND is_registered = TRUE
      LIMIT 1
    `;
    if (!rows[0]) return reply.code(404).send({ error: 'Not found' });
    // Poznámku se záložním hashem hesla dostane jen ten, kdo si o ni řekne –
    // v praxi přihlášení v e-shopu, které si jinak hash nemá kde vzít.
    const includeNote = request.query.withNote === '1';
    return reply.send(mapContact(rows[0], { includeNote }));
  });

  fastify.get('/api/toneracek/users/:id', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const rows = await sql`
      SELECT * FROM crm_contacts WHERE id = ${request.params.id} AND is_registered = TRUE LIMIT 1
    `;
    if (!rows[0]) return reply.code(404).send({ error: 'Not found' });
    return reply.send(mapContact(rows[0]));
  });

  fastify.post('/api/toneracek/users', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const b = request.body;
    if (!b?.email) return reply.code(400).send({ error: 'email required' });

    const email = b.email.toLowerCase();

    /*
     * Kontakt se stejným e-mailem už v CRM být může, aniž by měl účet –
     * objednávka hosta ho založí s `is_registered = FALSE`.
     *
     * Dřív to tady skončilo tvrdým 409 pro obojí. GET výš přitom filtruje na
     * `is_registered = TRUE`, takže e-shop hosta neviděl, usoudil „účet
     * neexistuje" a poslal POST – a 409 neuměl odlišit od chyby, takže
     * zákazník dostal „Chyba serveru". Kdo si u nás jednou objednal jako
     * host, se pak nemohl zaregistrovat.
     *
     * Existující host se proto povyšuje na registrovaného. Historie
     * objednávek mu tím zůstane navázaná na tentýž kontakt.
     */
    const [existing] = await sql`
      SELECT id, is_registered FROM crm_contacts WHERE LOWER(email) = ${email} LIMIT 1
    `;

    if (existing?.is_registered) {
      return reply.code(409).send({ error: 'Účet s tímto e-mailem již existuje' });
    }

    if (existing) {
      await sql`
        UPDATE crm_contacts SET
          first_name = ${b.jmeno||''}, last_name = ${b.prijmeni||''},
          phone = ${b.telefon||''}, company_name = ${b.firma||''},
          address = ${b.ulice||''}, city = ${b.mesto||''}, zip = ${b.psc||''},
          marketing_consent = ${b.souhlasMarketing ? true : false},
          is_registered = TRUE, active = TRUE,
          source = COALESCE(source, ${SOURCE}),
          gdpr_consent_at = ${b.souhlasGdpr ? sql`COALESCE(gdpr_consent_at, NOW())` : sql`gdpr_consent_at`},
          modified_at = NOW()
        WHERE id = ${existing.id}
      `;
      const [row] = await sql`SELECT * FROM crm_contacts WHERE id = ${existing.id}`;
      return reply.code(200).send(mapContact(row));
    }

    const id = generateId();
    await sql`
      INSERT INTO crm_contacts
        (id, first_name, last_name, email, phone, company_name, address, city, zip,
         marketing_consent, is_registered, active, source, gdpr_consent_at)
      VALUES (${id}, ${b.jmeno||''}, ${b.prijmeni||''}, ${email}, ${b.telefon||''},
              ${b.firma||''}, ${b.ulice||''}, ${b.mesto||''}, ${b.psc||''},
              ${b.souhlasMarketing ? true : false}, TRUE, TRUE, ${SOURCE},
              ${b.souhlasGdpr ? new Date() : null})
    `;
    const [row] = await sql`SELECT * FROM crm_contacts WHERE id = ${id}`;
    return reply.code(201).send(mapContact(row));
  });

  fastify.patch('/api/toneracek/users/:id', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const b = request.body || {};

    const sets = [];
    if (b.jmeno       !== undefined) sets.push(sql`first_name = ${b.jmeno}`);
    if (b.prijmeni    !== undefined) sets.push(sql`last_name = ${b.prijmeni}`);
    if (b.telefon     !== undefined) sets.push(sql`phone = ${b.telefon}`);
    if (b.firma       !== undefined) sets.push(sql`company_name = ${b.firma}`);
    if (b.ulice       !== undefined) sets.push(sql`address = ${b.ulice}`);
    if (b.mesto       !== undefined) sets.push(sql`city = ${b.mesto}`);
    if (b.psc         !== undefined) sets.push(sql`zip = ${b.psc}`);
    if (b.souhlasMarketing  !== undefined) sets.push(sql`marketing_consent = ${!!b.souhlasMarketing}`);
    if (b.souhlasNotifikace !== undefined) sets.push(sql`notifications_consent = ${!!b.souhlasNotifikace}`);
    if (b.posledniPrihlaseni !== undefined) sets.push(sql`last_login = ${b.posledniPrihlaseni}`);
    if (b.poznamka    !== undefined) sets.push(sql`notes = ${b.poznamka}`);

    if (sets.length === 0) {
      // Jen registrovaný účet, stejně jako GET /users/:id a úprava s poli
      // níž. Bez podmínky vracel kterýkoli kontakt v CRM podle id – i
      // zákazníka jen jiného e-shopu (Dílny) nebo obchodního partnera SEILu –
      // a na neexistující id padal na 500. E-shop Toneráčku sem posílá jen
      // přihlášené, tedy registrované zákazníky; těm se nic nemění.
      const [row] = await sql`
        SELECT * FROM crm_contacts WHERE id = ${request.params.id} AND is_registered = TRUE
      `;
      if (!row) return reply.code(404).send({ error: 'Not found' });
      return reply.send(mapContact(row));
    }

    sets.push(sql`modified_at = NOW()`);
    const setClause = sets.reduce((a, b) => sql`${a}, ${b}`);
    const result = await sql`
      UPDATE crm_contacts SET ${setClause}
      WHERE id = ${request.params.id} AND is_registered = TRUE
    `;
    if (result.count === 0) return reply.code(404).send({ error: 'Not found' });
    const [row] = await sql`SELECT * FROM crm_contacts WHERE id = ${request.params.id}`;
    return reply.send(mapContact(row));
  });

  // ── API: Dotazy na objednávky ──────────────────────────────

  // Číslo vydané faktury k objednávce `o`. E-shop ho ukazuje zákazníkovi,
  // proto jde z faktury, ne z `o.invoice_number` – viz objednavkaProEshop().
  const vydanaFakturaSql = () => sql`(
    SELECT number FROM accounting_invoices
    WHERE order_id = o.id AND type = 'issued'
    ORDER BY created_at LIMIT 1
  )`;

  fastify.get('/api/toneracek/orders', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const email = (request.query.email || '').trim().toLowerCase();
    if (!email) return reply.code(400).send({ error: 'email required' });

    const shopId = await getToneracekShopId(sql);
    const orders = await sql`
      SELECT o.*, ${vydanaFakturaSql()} AS vydana_faktura
      FROM shop_orders o
      WHERE o.shop_id = ${shopId} AND LOWER(o.email) = ${email}
      ORDER BY o.created_at DESC LIMIT 50
    `;
    const result = await Promise.all(orders.map(async row => {
      const items = await sql`SELECT name, quantity FROM shop_order_items WHERE order_id = ${row.id} ORDER BY id`;
      return { ...objednavkaProEshop(row), items };
    }));
    return reply.send({ orders: result });
  });

  fastify.get('/api/toneracek/orders/by-number/:orderNumber', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const orderNumber = request.params.orderNumber;
    const email = (request.query.email || '').trim().toLowerCase();

    const shopId = await getToneracekShopId(sql);
    const [row] = await sql`
      SELECT o.*, ${vydanaFakturaSql()} AS vydana_faktura
      FROM shop_orders o
      WHERE o.shop_id = ${shopId} AND o.order_number = ${orderNumber} LIMIT 1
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

  fastify.patch('/api/toneracek/orders/:id/payment-status', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    const { status } = request.body || {};
    if (!status) return reply.code(400).send({ error: 'status required' });

    const shopId = await getToneracekShopId(sql);
    // Okamžik platby si Seil musí uložit sám: faktura vzniká až při vyřízení
    // a den přijetí úplaty se z ní tiskne jako DUZP. Jen první potvrzení –
    // viz okamzikPlatbySql().
    const result = await sql`
      UPDATE shop_orders
      SET status = ${status}, paid_at = ${okamzikPlatbySql(sql, status)}, modified_at = NOW()
      WHERE id = ${request.params.id} AND shop_id = ${shopId}
    `;
    if (result.count === 0) return reply.code(404).send({ error: 'Not found' });
    return reply.send({ ok: true });
  });

  // ── Zálohová faktura k objednávce placené převodem ─────────
  //
  // Rozdělené na „vystav" a „odešli" schválně: platební údaje si od migrace
  // na jeden variabilní symbol tahá e-shop přes /payment-details a posílá je
  // zákazníkovi v jednom e-mailu spolu s potvrzením objednávky. Vystavení
  // proformy ale musí proběhnout tak jako tak – účetnictví na ni čeká.

  /** Vystaví zálohovou fakturu, pokud k objednávce ještě není. Nic neposílá. */
  async function ensureProformaForOrder(order) {
    const [existing] = await sql`
      SELECT * FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1
    `;
    if (existing) return existing;

    const { generateProformaForOrder } = await import('./invoices.js');
    return generateProformaForOrder(sql, order);
  }

  /** Vyrenderuje PDF zálohové faktury i s rozpisem DPH. */
  async function renderProformaPdf(proforma) {
    const { renderInvoicePdf } = await import('../pdf.js');
    const { paymentVs } = await import('../series-format.js');
    const { calcVatSummary } = await import('./invoices.js');
    const items = await sql`SELECT * FROM accounting_invoice_items WHERE invoice_id = ${proforma.id}`;
    const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
    const [ord] = await sql`SELECT order_number FROM shop_orders WHERE id = ${proforma.order_id} LIMIT 1`;

    // Dřív se tu rekapitulace DPH skládala ručně a chyběl jí klíč `total`,
    // takže šablona tiskla "NaN Kč" – na každém dokladu, který odešel
    // zákazníkovi. Kopie otevřená adminem šla jinudy a byla v pořádku, proto
    // si toho nikdo nevšiml. calcVatSummary() ten klíč má.
    // Zálohovka je pořád k úhradě, takže platební instrukce zůstávají –
    // mění se jen značka v záhlaví, aby doklad zákazník poznal.
    return renderInvoicePdf({
      invoice: proforma, items, issuer: issuer || {}, vatSummary: calcVatSummary(items),
      brand: await brandForShopId(proforma.shop_id),
      vs: paymentVs(proforma, ord?.order_number),
    });
  }

  /**
   * Vystaví zálohovou fakturu a – dokud SHOP_SENDS_PAYMENT_EMAIL není zapnuté –
   * ji i odešle.
   *
   * Přepínač existuje kvůli pořadí nasazení. Kdyby Seil přestal posílat dřív,
   * než e-shop umí platební údaje vykreslit, dostal by zákazník u převodu jen
   * starý e-mail s variabilním symbolem = číslem objednávky a bez faktury –
   * tedy platbu, kterou banka nespáruje. Opačné pořadí znamená jen jednu
   * duplicitu navíc, což je výrazně levnější. Po nasazení obou stran se
   * přepínač i tahle větev smažou.
   */
  async function issueProformaForOrder(orderId) {
    try {
      const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${orderId}`;
      if (!order) return;

      const alreadyIssued = await sql`
        SELECT id FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1
      `;
      const proforma = await ensureProformaForOrder(order);
      if (alreadyIssued.length) return;

      if (process.env.SHOP_SENDS_PAYMENT_EMAIL === '1') return;
      if (!order.email) return;

      const { sendInvoiceEmail } = await import('../email.js');
      const { paymentVs } = await import('../series-format.js');
      const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
      const brand = await brandForShopId(order.shop_id);
      const pdfBuffer = await renderProformaPdf(proforma);

      await sendInvoiceEmail({
        invoice: proforma, issuer: issuer || {}, brand, email: order.email, pdfBuffer,
        subject: `Zálohová faktura ${proforma.number} k objednávce #${order.order_number}`,
        intro: `děkujeme za objednávku č. <strong>${order.order_number}</strong>. V příloze naleznete zálohovou fakturu. Po jejím uhrazení vám vystavíme a zašleme běžnou fakturu.`,
        paymentDetails: {
          bankAccount: issuer?.bank_account || '',
          iban: issuer?.iban || '',
          // Číslo objednávky, ne číslo faktury: zákazník ho zná z děkovné
          // stránky i z potvrzení. Tentýž symbol tiskne PDF v příloze a nese
          // QR kód, a podle něj se platba páruje s výpisem.
          amount: Number(proforma.total_amount),
          variableSymbol: paymentVs(proforma, order.order_number),
          // Tentýž den jako PDF v příloze, nezávisle na pásmu procesu
          dueDate: ceskeDatum(proforma.due_date),
        },
      });
    } catch (err) {
      fastify.log.error({ err }, 'Chyba při vystavení/odeslání zálohové faktury');
    }
  }

  // ── API: Příjem nové objednávky z e-shopu ──────────────────

  fastify.post('/api/toneracek/orders', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });

    const b = request.body;
    if (!b?.customer || !b?.items || !b?.totalPrice) {
      return reply.code(400).send({ error: 'Chybí povinná data objednávky' });
    }

    const shopId = await getToneracekShopId(sql);
    if (!shopId) return reply.code(500).send({ error: 'Toneráček shop není nakonfigurován' });

    const { customer, shipping, paymentMethod, ipAddress, status } = b;

    // Ceny se drží v celých korunách po celé soustavě: co e-shop ukáže
    // zákazníkovi, to strhne Stripe a to je i na dokladu. E-shop od té doby
    // zaokrouhluje sám hned při čtení katalogu; tohle je pojistka, aby se
    // haléře nedostaly dovnitř jinou cestou a doklad pak neukazoval jiné
    // číslo než web.
    const totalPrice = Math.round(Number(b.totalPrice));
    const items = (b.items || []).map((i) => ({ ...i, price: Math.round(Number(i.price)) }));

    // Zdroj objednávky (UTM, click-id, referrer, vstupní stránka) a nákupní
    // cena položek – volitelné; bez nich dosadí výchozí hodnoty sloupců,
    // viz src/atribuce-objednavky.js a kontrakt v docs/api.md.
    const atribuce = atribuceZTela(b.marketing);

    // Číslo objednávky – výchozí číselná řada eshopu (pokud nastavena), jinak per-shop sekvence
    const [orderSeries] = await sql`
      SELECT * FROM invoice_number_series
      WHERE shop_id = ${shopId} AND entity_type = 'objednavka' AND active = TRUE
      ORDER BY id LIMIT 1
    `;
    let orderNumber;
    if (orderSeries) {
      const [updated] = await sql`UPDATE invoice_number_series SET current_number = current_number + 1 WHERE id = ${orderSeries.id} RETURNING *`;
      // Formát s náhodnými číslicemi (token X, např. YYMMXXXX) nenese pořadí,
      // takže si dvě objednávky ve stejném měsíci mohou vylosovat totéž číslo.
      // UNIQUE (shop_id, order_number) by to zachytil až výjimkou v INSERTu,
      // tedy chybou u zákazníka v pokladně – levnější je přelosovat.
      const random = /X/.test(updated.format || '');
      for (let attempt = 0; attempt < (random ? 10 : 1); attempt++) {
        const candidate = renderSeriesNumber(updated);
        const [clash] = await sql`
          SELECT 1 FROM shop_orders WHERE shop_id = ${shopId} AND order_number = ${candidate} LIMIT 1
        `;
        if (!clash) { orderNumber = candidate; break; }
      }
      if (!orderNumber) {
        throw new Error(`Nepodařilo se vylosovat volné číslo objednávky v řadě "${updated.name}" (formát ${updated.format}); rozsah je nejspíš vyčerpaný`);
      }
    } else {
      const [last] = await sql`
        SELECT order_number FROM shop_orders WHERE shop_id = ${shopId}
        ORDER BY CAST(order_number AS INTEGER) DESC LIMIT 1
      `;
      orderNumber = last ? String(parseInt(last.order_number, 10) + 1) : '10001';
    }

    // Číslo faktury tu ještě neexistuje – faktura vzniká až při vyřízení
    // objednávky a číslo dostane z řady. Dřív se sem skládalo „FV-<rok>-<číslo
    // objednávky>“ a e-shop ho zákazníkovi ukazoval jako „Faktura: …“, ačkoli
    // žádný takový doklad nikdy nevznikl. Skutečné číslo do objednávky zapíše
    // generateInvoiceForOrder().
    const invoiceNumber = '';
    const orderId = generateId();
    const initialStatus = status || 'Přijata';
    // Objednávka, která přijde rovnou zaplacená, nese okamžik platby od
    // založení; ostatním ho zapíše až PATCH payment-status.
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
        ${orderId}, ${shopId}, ${orderNumber}, ${initialStatus},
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
      const { contactId, companyId } = await upsertCustomerToCRM(sql, {
        email: customer.email, firstName: customer.firstName, lastName: customer.lastName,
        company: customer.company, phone: customer.phone, city: customer.city,
        country: customer.stat || 'Česká republika', isRegistered: b.isRegistered ?? false,
      });
      if (contactId || companyId) {
        await sql`
          UPDATE shop_orders SET crm_contact_id = ${contactId}, crm_company_id = ${companyId}
          WHERE id = ${orderId}
        `;
      }
    } catch (err) {
      fastify.log.warn({ err }, 'CRM upsert selhal (nekritické)');
    }

    // Zákazník v pokladně odmítl obchodní sdělení (Emailing: e-mail po
    // objednávce, rozesílky; stejně jako POST /api/eshop/orders). Chyba
    // objednávku nezastaví, ale zaloguje se: bez zápisu by marketingový
    // e-mail mohl odejít.
    if (b.odmitaObchodniSdeleni === true && customer.email) {
      try {
        await odhlasitAdresu(sql, shopId, customer.email, 'pokladna');
      } catch (err) {
        fastify.log.error({ chyba: { name: err.name, code: err.code, message: err.message }, orderId }, 'Odmítnutí obchodních sdělení se nezapsalo');
      }
    }

    // Platba převodem: rovnou vystavit a odeslat zálohovou fakturu s platebními údaji
    if (PAYMENT_LABELS[paymentMethod] === 'Bankovní převod') {
      await issueProformaForOrder(orderId);
    }

    // Objednávku push nesmí shodit, ale mlčet taky nesmí: „notifikace nepřišla"
    // se jinak nedá odlišit od „notifikace se ani nepokusila odejít".
    sendPushToAll({
      title: 'Nová objednávka – Toneráček',
      body: `#${orderNumber} · ${customer.firstName} ${customer.lastName} · ${totalPrice} CZK`,
      url: `/ucetnictvi/objednavky/${orderId}`,
    }, 'new_order', { shopId })
      .then(({ odeslano, selhalo, duvod }) => {
        if (!odeslano) fastify.log.warn({ orderNumber, selhalo, duvod }, 'Push o nové objednávce neodešel');
      })
      .catch(err => fastify.log.error({ err, orderNumber }, 'Push o nové objednávce selhal'));

    return reply.send({ orderId, orderNumber, invoiceNumber });
  });

  // ── API: Odhlášení z marketingových e-mailů ─────────────────
  //
  // Totéž jako /api/eshop/odhlaseni pro e-shopy s klíčem (docs/api.md):
  // stránka webu /odhlaseni?t=<token> se zeptá na stav (maskovaná adresa)
  // a tlačítkem odhlásí, jednoklikové odhlášení z poštovního klienta
  // (List-Unsubscribe-Post) jde přes routu webu sem. Token jiného e-shopu
  // vypadá jako neznámý, celá adresa ven nejde nikdy.

  fastify.get('/api/toneracek/odhlaseni/:token', { schema: { hide: true } }, async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    reply.header('Cache-Control', 'private, no-store');
    const shopId = await getToneracekShopId(sql);
    const stav = shopId ? await stavTokenu(sql, shopId, String(request.params.token ?? '')) : null;
    if (!stav) return reply.code(404).send({ error: 'Odkaz na odhlášení neplatí', kod: 'token-neplatny' });
    return reply.send(stav);
  });

  fastify.post('/api/toneracek/odhlaseni', { schema: { hide: true } }, async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });
    reply.header('Cache-Control', 'private, no-store');
    const token = request.body?.token;
    if (typeof token !== 'string' || !token) return reply.code(400).send({ error: 'Chybí token', kod: 'neplatna-data' });
    const shopId = await getToneracekShopId(sql);
    const v = shopId ? await odhlasitTokenem(sql, shopId, token) : null;
    if (!v) return reply.code(404).send({ error: 'Odkaz na odhlášení neplatí', kod: 'token-neplatny' });
    if (!v.uzOdhlaseno) request.log.info({ shop: 'toneracek' }, 'Adresa se odhlásila z marketingových e-mailů');
    return reply.send({ ok: true, ...v });
  });

  // ── API: Změna způsobu platby ──────────────────────────────
  //
  // Volá e-shop, když zákazník po neúspěšné platbě kartou přepne na QR /
  // převod / dobírku. Mění stávající objednávku schválně: každá nová
  // objednávka spotřebuje číslo v účetní řadě a DELETE endpoint neexistuje,
  // takže „objednej znovu jinou platbou“ by po každé odmítnuté kartě nechalo
  // v účetnictví mrtvou duplicitu.
  fastify.patch('/api/toneracek/orders/:id/payment-method', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });

    const { paymentMethod, status } = request.body || {};
    // Přepočet po změně způsobu platby (dobírka +40 Kč) musí zůstat v celých
    // korunách stejně jako původní objednávka.
    const totalPrice =
      request.body?.totalPrice == null ? null : Math.round(Number(request.body.totalPrice));
    const label = PAYMENT_LABELS[paymentMethod];
    if (!label) return reply.code(400).send({ error: 'paymentMethod musí být card, transfer nebo cod' });

    const shopId = await getToneracekShopId(sql);
    const [order] = await sql`
      SELECT * FROM shop_orders WHERE id = ${request.params.id} AND shop_id = ${shopId}
    `;
    if (!order) return reply.code(404).send({ error: 'Not found' });

    // Stav sem může přijít i jako „Zaplaceno“ (přepnutí na kartu, která rovnou
    // projde) – pak se okamžik platby zapíše stejně jako v payment-status,
    // jinak by faktura dostala DUZP až v den vyřízení.
    await sql`
      UPDATE shop_orders SET
        payment_method = ${label},
        total_price    = ${totalPrice ?? order.total_price},
        status         = ${status || order.status},
        paid_at        = ${okamzikPlatbySql(sql, status)},
        modified_at    = NOW()
      WHERE id = ${order.id} AND shop_id = ${shopId}
    `;

    // Převod má nárok na zálohovou fakturu stejně jako objednávka, která
    // s převodem přišla rovnou z pokladny.
    if (label === 'Bankovní převod' && order.payment_method !== label) {
      await issueProformaForOrder(order.id);
    }

    return reply.send({ ok: true });
  });

  // ── API: Aktualizace trackingu ─────────────────────────────

  fastify.patch('/api/toneracek/orders/:id/tracking', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });

    const { trackingNumber, labelUrl } = request.body ?? {};
    const shopId = await getToneracekShopId(sql);
    // Původní číslo jen kvůli logu: přepis jiného čísla zásilky je podezřelý
    // (dvě zásilky k jedné objednávce), chování se nemění.
    const [puvodni] = await sql`SELECT tracking_number FROM shop_orders WHERE id = ${request.params.id} AND shop_id = ${shopId}`;
    const result = await sql`
      UPDATE shop_orders
      SET tracking_number = ${trackingNumber??''}, label_url = ${labelUrl??''}, modified_at = NOW()
      WHERE id = ${request.params.id} AND shop_id = ${shopId}
    `;
    if (result.count === 0) return reply.code(404).send({ error: 'Objednávka nenalezena' });
    zalogujPrepisCislaZasilky(request.log, {
      orderId: request.params.id, puvodni: puvodni?.tracking_number, nove: trackingNumber ?? '', zdroj: 'api-toneracek',
    });
    return reply.send({ ok: true });
  });

  // ── API: Platební údaje k objednávce ───────────────────────
  //
  // Jediný zdroj pravdy o tom, jak má zákazník zaplatit. Dřív si e-shop
  // variabilní symbol i číslo účtu držel sám (číslo objednávky + env
  // proměnná), zatímco Seil posílal zálohovou fakturu s jiným VS a účtem
  // z company_settings – takže k jedné platbě chodily dva různé symboly
  // a platba se nespárovala. Teď oboje odsud.

  fastify.get('/api/toneracek/orders/:id/payment-details', async (request, reply) => {
    if (!verifyApiKey(request)) return reply.code(401).send({ error: 'Unauthorized' });

    // Jen objednávky Toneráčku, stejně jako ostatní endpointy tady. Bez toho
    // by klíč Toneráčku přečetl jméno a adresu ze zálohovky jiného e-shopu
    // (Dílna) a ještě mu ji nechal vystavit. Toneráčku samotnému se nic nemění.
    const shopId = await getToneracekShopId(sql);
    const [order] = await sql`
      SELECT * FROM shop_orders WHERE id = ${request.params.id} AND shop_id = ${shopId} LIMIT 1
    `;
    if (!order) return reply.code(404).send({ error: 'Objednávka nenalezena' });
    if (order.payment_method !== 'Bankovní převod') {
      return reply.code(409).send({ error: 'not-transfer' });
    }

    try {
      const { paymentVs } = await import('../series-format.js');
      // ensure, ne fetch: když eager vystavení při přijetí objednávky spolkl
      // catch, endpoint se zhojí sám místo aby vrátil prázdno.
      const proforma = await ensureProformaForOrder(order);
      const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;

      // PDF jen na vyžádání – děkovná stránka ho nepotřebuje a puppeteer
      // render při každém načtení stránky by byl zbytečně drahý.
      let pdf = null;
      if (request.query.pdf === '1') {
        const buffer = await renderProformaPdf(proforma);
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
      fastify.log.error({ err }, 'Platební údaje k objednávce se nepodařilo sestavit');
      return reply.code(503).send({ error: 'Platební údaje nejsou k dispozici' });
    }
  });

  // ── Admin: Seznam objednávek ───────────────────────────────

  fastify.get('/ucetnictvi/objednavky', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');

    const q            = parametr(request.query.q);
    // Produkt (požadavek majitele 21. 12. 2026): název, SKU nebo kód
    // dodavatele kterékoli položky objednávky, bez ohledu na velikost písmen.
    const produkt      = parametr(request.query.produkt).slice(0, 200);
    const statusFilter = parametr(request.query.status);
    const skladZadany  = parametr(request.query.sklad);
    const skladFilter  = SKLAD_STAVY.includes(skladZadany) ? skladZadany : '';

    // Bez ?eshop= celkový přehled (shop = null), jinak jeden e-shop.
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = slug ? await shopPodleSlugu(sql, slug) : null;
    // E-shop mimo rozsah člověka (src/rozsah-eshopu.js) jako neexistující.
    if (slug && (!shop || !vidiEshop(request.user, shop.id))) return reply.code(404).send('E-shop nenalezen');

    // Všechny e-shopy kvůli logu u objednávky; dlaždice jen aktivní a zvolený.
    // Omezený člověk jen e-shopy svého rozsahu: dlaždice i celkové součty.
    const ted = new Date();
    const vsechnyEshopy = eshopyVRozsahu(request.user, await sql`
      SELECT id, slug, name, url, active, logo_mark_url, color_primary, warehouse_dispatch_since,
             warehouse_email, warehouse_dispatch_days, warehouse_dispatch_time
      FROM shops ORDER BY (slug = ${VYCHOZI_ESHOP}) DESC, id
    `).map(e => ({ ...sVzhledem(e), kadence: kadenceProUi(e, ted) }));
    const eshopPodleId = Object.fromEntries(vsechnyEshopy.map(e => [e.id, e]));
    const eshopy = vsechnyEshopy.filter(e => e.active || e.id === shop?.id);
    // Toneráček si nechává dosavadní nadpis („Objednávky Toneráček“, ne
    // název e-shopu „Toneráček.cz“), ostatní e-shopy se jmenují podle sebe.
    const nadpis = !shop ? 'Přijaté objednávky'
      : shop.slug === VYCHOZI_ESHOP ? 'Objednávky Toneráček' : `Objednávky ${shop.name}`;

    const conditions = [vRozsahu(sql, request.user, sql`o.shop_id`)];
    if (shop) conditions.push(sql`o.shop_id = ${shop.id}`);
    if (q) conditions.push(sql`(
      o.order_number ILIKE ${'%'+q+'%'} OR
      o.first_name ILIKE ${'%'+q+'%'} OR o.last_name ILIKE ${'%'+q+'%'} OR
      o.email ILIKE ${'%'+q+'%'} OR o.phone ILIKE ${'%'+q+'%'} OR
      o.invoice_number ILIKE ${'%'+q+'%'} OR o.company ILIKE ${'%'+q+'%'}
    )`);
    if (produkt) {
      const vzor = '%' + escapujLike(produkt) + '%';
      conditions.push(sql`EXISTS (
        SELECT 1 FROM shop_order_items i
         WHERE i.order_id = o.id
           AND (i.name ILIKE ${vzor} OR i.sku ILIKE ${vzor} OR i.supplier_code ILIKE ${vzor})
      )`);
    }
    // Stav přehledu (src/stav-prehledu.js): převod podle zaplacené zálohovky.
    if (statusFilter === K_VYRIZENI) conditions.push(sql`o.status = 'Přijata'`);
    else if (statusFilter) conditions.push(sql`${stavPrehleduSql(sql)} = ${statusFilter}`);

    const where  = conditions.length ? sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}` : sql``;
    // Stav skladu podle e-shopu každé objednávky – stejná podmínka jako ranní expedice.
    const zaklad = objednavkyVsechEshopuSeStavemSkladu(sql, where);
    const skladWhere = skladFilter
      ? sql`WHERE x.sklad_stav = ${skladFilter}`
      : sql``;

    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM (${zaklad}) x ${skladWhere}`;
    const strany = strankovani({
      cesta: '/ucetnictvi/objednavky',
      query: { ...request.query, sklad: skladFilter },
      celkem: count,
      zachovat: ['q', 'produkt', 'status', 'sklad'],
      pevne: shop ? { eshop: shop.slug } : {},
    });
    // Druh běhu kvůli tooltipu ve sloupci Sklad: ranní, nebo ruční.
    const orders = await sql`
      SELECT x.*, d.kind AS sklad_beh
      FROM (${zaklad}) x
      LEFT JOIN warehouse_dispatches d ON d.id = x.warehouse_dispatch_id
      ${skladWhere}
      ORDER BY x.created_at DESC, x.id DESC
      LIMIT ${strany.naStranku} OFFSET ${strany.offset}
    `;
    // Kód posledního podání balíku u objednávek bez čísla zásilky, které
    // nepodaný balík zadržel nebo čekají na expedici. Po nejistém výsledku
    // jiný text důvodu zadržení (duvodZadrzeni) a čekající nesmí slibovat,
    // že balík podá expedice (zadrží je, podejBalik), jako na detailu:
    // tooltip to řekne (balik_nejisty, popisSkladuSeznam v src/stav-skladu.js).
    const bezCisla = orders
      .filter(o => (o.warehouse_hold_reason === 'balik-nepodan' || o.sklad_stav === 'ceka') && !normalizujCisloZasilky(o.tracking_number))
      .map(o => o.id);
    const kodyBaliku = new Map(bezCisla.length
      ? (await sql`SELECT order_id, kod FROM podani_baliku WHERE order_id = ANY(${bezCisla})`).map(b => [b.order_id, b.kod])
      : []);
    for (const o of orders) {
      const kod = kodyBaliku.get(o.id) ?? '';
      o.duvod_skladu = duvodZadrzeni(o.warehouse_hold_reason, kod);
      o.balik_nejisty = kod === 'nejiste';
    }

    // Počty pro chipy i dlaždice jedním průchodem po e-shopech. Chipy se
    // počítají nad celým výběrem (e-shop, nebo všechny), ne nad vyfiltrovaným –
    // jinak by po kliknutí na „nešlo do skladu" ostatní chipy zmizely.
    const [poStavu, poSkladu] = await Promise.all([
      sql`
        SELECT o.shop_id, ${stavPrehleduSql(sql)} AS status, COUNT(*)::int AS n,
               COUNT(*) FILTER (
                 WHERE o.created_at >= (date_trunc('day', now() AT TIME ZONE 'Europe/Prague') AT TIME ZONE 'Europe/Prague')
               )::int AS dnes
        FROM shop_orders o ${posledniZalohova(sql)} GROUP BY 1, 2`,
      sql`
        SELECT x.shop_id, x.sklad_stav, COUNT(*)::int AS n
        FROM (${objednavkyVsechEshopuSeStavemSkladu(sql, sql``)}) x
        GROUP BY x.shop_id, x.sklad_stav`,
    ]);
    const vVyberu = (r) => vidiEshop(request.user, r.shop_id) && (!shop || r.shop_id === shop.id);
    const statusMapa = new Map();
    for (const r of poStavu.filter(vVyberu)) statusMapa.set(r.status, (statusMapa.get(r.status) ?? 0) + r.n);
    const poradi = (s) => { const i = STAVY_PREHLEDU.indexOf(s); return i < 0 ? STAVY_PREHLEDU.length : i; };
    const statusCounts = [...statusMapa].map(([status, n]) => ({ status, n }))
      .sort((a, b) => poradi(a.status) - poradi(b.status) || a.status.localeCompare(b.status));
    const skladCounts = {};
    for (const r of poSkladu.filter(vVyberu)) skladCounts[r.sklad_stav] = (skladCounts[r.sklad_stav] ?? 0) + r.n;

    // Dlaždice: počet objednávek, dnešní a stavy skladu s čipem po e-shopech
    // (k objednání, objednáno, připraveno, čeká na sklad, nešlo do skladu).
    const vRozsahuRadek = (r) => vidiEshop(request.user, r.shop_id);
    const souhrnEshopu = (id) => {
      const jeho = (r) => vRozsahuRadek(r) && (id == null || r.shop_id === id);
      return {
        celkem: poStavu.filter(jeho).reduce((s, r) => s + r.n, 0),
        dnes: poStavu.filter(jeho).reduce((s, r) => s + r.dnes, 0),
        ...Object.fromEntries(stavSkladu.STAVY_S_CIPEM.map(stav => [stav,
          poSkladu.filter(r => jeho(r) && r.sklad_stav === stav).reduce((s, r) => s + r.n, 0)])),
      };
    };
    const souhrny = { celkem: souhrnEshopu(null), ...Object.fromEntries(eshopy.map(e => [e.id, souhrnEshopu(e.id)])) };

    // Výsledek ručního běhu se čte z databáze, ne z query parametru – takhle
    // banner sedí, i když požadavek spadl uprostřed expedice. Hromadné
    // odeslání vybraných objednávek nese běh za každý e-shop („?expedice=12,13“).
    const idBehu = [...new Set(parametr(request.query.expedice).split(',')
      .map(v => parseInt(v, 10)).filter(n => n > 0))].slice(0, 10);
    // Vydaná objednávka dodavateli k běhu (migrace 082, src/expedice.js).
    const expedice = idBehu.length
      ? await sql`
          SELECT d.*, s.name AS shop_name, s.slug AS shop_slug, n.id AS objednavka_id, n.cislo AS objednavka_cislo
          FROM warehouse_dispatches d JOIN shops s ON s.id = d.shop_id
          LEFT JOIN nakupni_doklady n ON n.warehouse_dispatch_id = d.id
          WHERE d.id = ANY(${idBehu}::int[]) ${shop ? sql`AND d.shop_id = ${shop.id}` : sql``}
            AND ${vRozsahu(sql, request.user, sql`d.shop_id`)}
          ORDER BY d.id`
      : [];
    const preskoceno = parseInt(parametr(request.query.preskoceno), 10) || 0;

    // Objednat u dodavatele (src/objednat-u-dodavatele.js): číslo vydané
    // objednávky u každé objednávky stránky a výsledek hromadné akce
    // („?objednano=<id VO>&vynechano=uz:2,nic:1&skladem=<id objednávek>&chyba=<e-shop>:<kód>“).
    const uDodavatele = Object.fromEntries(await uzObjednane(sql, orders.map(o => o.id)));
    const objednanoIds = [...new Set(parametr(request.query.objednano).split(',').map(v => v.trim()).filter(Boolean))].slice(0, 10);
    const objednano = objednanoIds.length
      ? await sql`
          SELECT d.id, d.cislo, s.name AS shop_name,
                 (SELECT COUNT(*)::int FROM nakupni_doklady_objednavky v WHERE v.doklad_id = d.id) AS objednavek
            FROM nakupni_doklady d LEFT JOIN shops s ON s.id = d.shop_id
           WHERE d.id = ANY(${objednanoIds}::text[]) AND d.druh = 'vydana_objednavka'
             AND ${vRozsahu(sql, request.user, sql`d.shop_id`)}
           ORDER BY d.cislo`
      : [];
    const vynechano = parametr(request.query.vynechano).split(',').map(x => x.split(':'))
      .filter(([k, n]) => Object.hasOwn(DUVODY_VYNECHANI, k) && parseInt(n, 10) > 0)
      .map(([k, n]) => ({ duvod: DUVODY_VYNECHANI[k], n: parseInt(n, 10) }));
    // Označené Připraveno k odeslání (značka „skladem“): čísla jen těch, které ji pořád mají.
    const sklademIds = [...new Set(parametr(request.query.skladem).split(',').map(v => v.trim()).filter(Boolean))].slice(0, MAX_VYBER);
    const skladem = sklademIds.length
      ? await sql`
          SELECT o.order_number, s.name AS shop_name
            FROM shop_orders o
            JOIN objednavky_vykryte_skladem z ON z.order_id = o.id
            LEFT JOIN shops s ON s.id = o.shop_id
           WHERE o.id = ANY(${sklademIds}::text[]) AND ${vRozsahu(sql, request.user, sql`o.shop_id`)}
           ORDER BY s.name, o.created_at, o.id`
      : [];
    const chybyObjednani = parametr(request.query.chyba).split(',').map(x => x.split(':'))
      .filter(([id, k]) => Object.hasOwn(CHYBY_OBJEDNANI, k) && eshopPodleId[parseInt(id, 10)])
      .map(([id, k]) => ({ eshop: eshopPodleId[parseInt(id, 10)].name, text: CHYBY_OBJEDNANI[k] }));

    // E-shop bez skladu (Dílna: bez adresy skladu, přepínač Objednávka
    // u dodavatele vypnutý, bezSkladuSql v src/expedice.js) do skladu nic
    // neposílá: jeho seznam hromadné Odeslat do skladu nenabízí ani zakázané.
    // Celkový přehled ho má, výběr tam smí obsahovat objednávky se skladem.
    const hromadneDoSkladu = !shop || Boolean(String(shop.warehouse_email ?? '').trim()) || shop.expedice_objednavka !== false;

    return reply.view('pages/toneracek/orders.ejs', {
      pageTitle: nadpis, currentPath: '/ucetnictvi/objednavky',
      user: request.user, orders, total: count, shop: shop ? sVzhledem(shop) : null, eshopy, nadpis, hromadneDoSkladu,
      eshopPodleId, souhrny,
      eshopQs: eshopParam(shop), strany,
      q, produkt, statusFilter, skladFilter, statusCounts, stavyFiltru: [K_VYRIZENI, ...STAVY_PREHLEDU], skladCounts, stavSkladu,
      duvody: DUVODY_POZASTAVENI,
      expedice, preskoceno, error: request.query.error || null, normalizujCisloZasilky,
      uDodavatele, objednano, vynechano, skladem, chybyObjednani,
      cestaObjednavekZbozi: smiNakup(request.user, 'vydana_objednavka') ? DRUHY_NAKUPU.vydana_objednavka.cesta : null,
      // Výběr dodavatele z CRM na liště Objednat u dodavatele (src/objednat-u-dodavatele.js).
      dodavatele: smiNakup(request.user, 'vydana_objednavka') ? await dodavateleKVyberu(sql, request.user, shop) : null,
      kadence: shop ? kadenceProUi(shop, ted) : null,
      aktualniAdresa: request.url,
      extraCss: '<link rel="stylesheet" href="/static/css/prehledy.css">',
      extraJs: '<script src="/static/js/prehledy.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Admin: Detail objednávky ───────────────────────────────

  fastify.get('/ucetnictvi/objednavky/:id', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send('Objednávka nenalezena');

    const [order] = await sql`
      SELECT * FROM (${objednavkySeStavemSkladu(sql, shop,
        sql`WHERE o.id = ${request.params.id} AND o.shop_id = ${shop.id}`)}) x
    `;
    if (!order) return reply.code(404).send('Objednávka nenalezena');

    // Záložky (požadavek majitele 16. 12. 2026, src/detail-objednavky.js):
    // Ekonomika jen s právem k vydaným objednávkám zboží; neznámá nebo
    // nedostupná záložka = Základní informace. Karty jedné záložky se načítají
    // jen na ní (potrebyZalozky), záhlaví a hlášky na každé.
    const zalozky      = zalozkyObjednavky({ ekonomika: smiEkonomiku(request.user) });
    const tab          = zalozkaObjednavky(request.query.tab, zalozky);
    const potreba      = potrebyZalozky(tab, { prevod: request.query.prevod });

    const items        = await sql`SELECT * FROM shop_order_items WHERE order_id = ${order.id} ORDER BY id`;
    // Skladem u položek a odznak Objednávka kompletní v záhlaví (požadavek
    // majitele 21. 12. 2026, src/skladem-objednavky.js): jen e-shop se
    // skladem One SEIL a otevřená objednávka, jinak null. Odznak je na každé
    // záložce, proto se počítá vždy. Selhání stránku nezastaví.
    let skladem        = null;
    try {
      skladem = await sklademKObjednavce(sql, { shop, order, items });
    } catch (err) {
      request.log.error({ err, orderId: order.id }, 'Skladem u položek objednávky se nepodařilo spočítat');
    }
    const [invoice]    = await sql`SELECT id, number, type, status, total_amount, currency FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued' LIMIT 1`;
    // Storno objednávky s fakturou nabídne dobropis na to, co z faktury zbývá
    // (rozhodnutí majitele 17. 12. 2026, src/dobropisy.js). Bez faktury nic.
    const { dobropisovatelnaFaktura } = await import('./invoices.js');
    const oprava       = await dobropisovatelnaFaktura(sql, invoice);
    const [proforma]   = await sql`SELECT id, number, status, issue_date FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'proforma' LIMIT 1`;
    // Objednávka ze schválené nabídky: konečná faktura vzniká po zaplacení
    // zálohovky, ne po vyřízení (src/nabidky-po-zaplaceni.js). Jen příznak,
    // číslo nabídky a odkaz ukazuje karta řetězu podle práv.
    const [zNabidky]   = await sql`SELECT zaplaceno_at, doruceni FROM nabidky WHERE shop_order_id = ${order.id} LIMIT 1`;
    // Připomínka platby převodem (src/pripominka-platby.js, karta Faktura na
    // Dokladech): poslední pokus z historie zálohovky, jinak den, kdy odejde sama.
    const [pripominka] = potreba.pripominka && proforma
      ? await sql`SELECT status, email, sent_at, error FROM invoice_emails
                   WHERE invoice_id = ${proforma.id} AND kind = 'upominka' ORDER BY sent_at DESC LIMIT 1`
      : [];
    // Řádek Sklad (Základní informace). Běh, který objednávku skladu poslal:
    // ranní, nebo ruční (tlačítko na detailu, „Odeslat expedici teď“). Kdo ji
    // poslal ručně, je u běhu; `warehouse_sent_by` nesou jen staré značky bez odeslání.
    const [beh]        = potreba.sklad && order.warehouse_dispatch_id
      ? await sql`SELECT kind, started_by FROM warehouse_dispatches WHERE id = ${order.warehouse_dispatch_id}`
      : [];
    const sentById     = order.warehouse_sent_by ?? (beh?.kind === 'rucni' ? beh.started_by : null);
    const [sentBy]     = potreba.sklad && sentById
      ? await sql`SELECT first_name, last_name FROM users WHERE id = ${sentById}`
      : [];
    // Výsledek odeslání z detailu se čte z databáze, ne z URL, stejně jako
    // banner v seznamu – sedí, i když požadavek spadl uprostřed běhu.
    const [expedice]   = request.query.expedice
      ? await sql`
          SELECT d.*, n.id AS objednavka_id, n.cislo AS objednavka_cislo
            FROM warehouse_dispatches d
            LEFT JOIN nakupni_doklady n ON n.warehouse_dispatch_id = d.id
           WHERE d.id = ${parseInt(request.query.expedice, 10) || 0} AND d.order_id = ${order.id}`
      : [];
    // Vydané objednávky zboží, které objednávku pokrývají (řádky Sklad
    // a U dodavatele, otázka storna v záhlaví).
    const nakupy       = await nakupyKObjednavce(sql, request.user, order.id);
    // Kusy, které při Dorazilo chyběly (stav Připraveno k odeslání, src/stav-skladu.js).
    const chybejici    = potreba.sklad && order.sklad_stav === 'naskladneno' ? await chybejiciKObjednavce(sql, order.id) : [];
    // Řetěz poptávka → nabídka → objednávka → zálohová → faktura (karta
    // Navázané doklady, src/navazane-doklady.js), jen u objednávky, na kterou
    // ukazuje nabídka nebo poptávka. Poptávku mimo rozsah ukáže jen druhem
    // a stavem. Výsledek schválení (?prevod=) patří jen k takové objednávce.
    const retez        = potreba.retez ? await retezKObjednavce(sql, request.user, { orderId: order.id }, request.log) : null;
    const prevod       = retez
      ? String(request.query.prevod || '').split(',').filter(k => VYSLEDKY_PREVODU[k]).slice(0, 4)
      : [];
    // Ikona balíku v záhlaví (src/balik-po-zaplaceni.js): štítek, podání
    // balíku, nebo proč nejde. Výsledek podání (?balik=<kód>) jen jako kód,
    // číslo zásilky a text chyby z databáze. S číslem zásilky už chybová
    // hláška neplatí (souběh: číslo dorazilo PATCHem webu po chybě).
    const balik        = await stavBalikuProDetail(sql, order);
    let balikHlaska    = request.query.balik
      ? hlaskaBaliku(String(request.query.balik), { cislo: order.tracking_number, chyba: balik.posledni?.chyba, order })
      : null;
    if (balikHlaska && balik.stav === 'stitek' && balikHlaska.ton !== 'ok') balikHlaska = null;
    // Text důvodu zadržení (řádek Sklad a hláška expedice, textDuvoduSkladu
    // v src/stav-skladu.js) jako v seznamu: po nejistém výsledku balíku jiný
    // než u ostatních nepodaných (duvodZadrzeni; s číslem zásilky kód '').
    // Po nejistém výsledku řádek Sklad nic neslibuje a tlačítko Odeslat do
    // skladu chybí: expedice balík nepodá a objednávku zadrží.
    order.duvod_skladu = duvodZadrzeni(order.warehouse_hold_reason, balik.posledni?.kod ?? '');
    order.balik_nejisty = balik.posledni?.kod === 'nejiste';

    // Ekonomika se počítá jen na své záložce, potvrzení platby jen na
    // Základních informacích (src/potvrzeni-platby.js, migrace 094).
    // Režim úprav jen na Ekonomice (nákup dopravy).
    const ekonomika    = potreba.ekonomika ? await ekonomikaObjednavky(request.user, { order, items, shop }) : null;
    // Po zrušeném spárování je zálohová zase Nezaplacená: řádek pak neříká,
    // že je zaplaceno (`zaplaceno`).
    const potvrzeniPlatby = potreba.potvrzeniPlatby
      ? popisPotvrzeniPlatby({
        order, potvrzeni: await nactiPotvrzeniPlatby(sql, order.id), zNabidky: Boolean(zNabidky),
        zaplaceno: proforma?.status === 'Zaplacena',
      })
      : null;
    const kadence      = kadenceProUi(shop);
    const sledovani    = sledovaniZasilky(order, { maFakturu: Boolean(invoice), zNabidky: Boolean(zNabidky) });
    // Výběr stavu v záhlaví s otázkou ke každé volbě (src/stav-objednavky.js).
    // Dopad na expedici jen u e-shopu s adresou skladu: stav skladu po
    // přepnutí počítá táž podmínka jako sloupec Sklad. Selhání okno nezastaví
    // (otázky jen bez vět o skladu), v logu ale musí být vidět jako chyba.
    const maSklad      = Boolean(String(shop.warehouse_email ?? '').trim());
    let skladPo        = {};
    if (maSklad) {
      try {
        skladPo = await stavSkladuPoZmene(sql, shop, order.id, ORDER_STATUSES);
      } catch (err) {
        request.log.error({ err, orderId: order.id }, 'Stav skladu po změně stavu objednávky se nepodařilo spočítat');
      }
    }
    const volby        = volbyStavu(order, {
      stavy: ORDER_STATUSES, invoice: invoice || null, proforma: proforma || null, balik,
      bezZbozi: Boolean(order.bez_zbozi), maSklad, skladPo, kadence, sledovani, nakupy,
      dobropis: oprava && oprava.zbyva > 0 ? oprava : null,
    });

    // Úprava položek (src/uprava-objednavky.js, migrace 104): editor jen na
    // Základních informacích, výsledek poslední úpravy je hláška nad záložkami.
    let uprava         = null;
    const historie     = tab === 'zakladni' ? await historieUprav(sql, order.id) : [];
    if (tab === 'zakladni') {
      const stav = await stavUpravy(sql, order);
      const prekazka = prekazkaUpravy(order, stav);
      uprava = {
        prekazka: PREKAZKY_UPRAVY[prekazka] ?? '',
        // U uzavřené objednávky se úprava ani důvod nenabízí.
        uzavrena: ['stornovana', 'vyrizena'].includes(prekazka),
        lze: !prekazka, zaplaceno: stav.zaplaceno, dobirka: stav.dobirka, zalohova: stav.zalohova,
        katalog: await maKatalogObjednavky(sql, shop.id), otisk: otiskObjednavky(order, items),
        radky: items.map((p) => ({ ...p, pomocny: jePomocny(p), sleva: automatickaSleva(p, items) })),
        novych: NOVYCH_RADKU, maxKusu: MAX_KUSU_RADKU,
      };
    }
    const chybaUpravy  = String(request.query.error ?? '').startsWith('polozky-')
      ? CHYBY_UPRAVY[String(request.query.error).slice('polozky-'.length)] || 'Položky se nepodařilo upravit.' : '';

    return reply.view('pages/toneracek/order-detail.ejs', {
      pageTitle: `Objednávka #${order.order_number}`,
      currentPath: '/ucetnictvi/objednavky', user: request.user,
      order, items, invoice: invoice || null, proforma: proforma || null, skladem,
      // Storno s fakturou nabídne v okně storna dobropis na zbytek faktury
      // (src/dobropisy.js, rozhodnutí majitele 17. 12. 2026).
      dobropisPriStornu: oprava && oprava.zbyva > 0 ? { zbyva: oprava.zbyva, currency: invoice.currency } : null,
      chybaDobropisu: request.query.dobropis ? (await import('../dobropisy.js')).CHYBY_DOBROPISU[String(request.query.dobropis)] || '' : '',
      pripominka: potreba.pripominka ? popisPripominky({ order, proforma, pripominka }) : null,
      // Potvrzení přijaté platby zákazníkovi (src/potvrzeni-platby.js, migrace 094).
      potvrzeniPlatby,
      shop, eshopQs: eshopParam(shop), vychoziEshop: VYCHOZI_ESHOP,
      error: request.query.error || null, saved: request.query.saved === '1',
      // Ikona balíku je na detailu v záhlaví; radu po nejistém výsledku už
      // nese řádek Balík, řádek Sklad ji neopakuje (duvodyNaDetailu).
      duvody: duvodyNaDetailu({ radaVBaliku: balik.upozorneni === UPOZORNENI_NEJISTE }),
      sentBy: sentBy ? `${sentBy.first_name} ${sentBy.last_name}`.trim() : null,
      rucneOdeslano: Boolean(order.warehouse_sent_by) || beh?.kind === 'rucni',
      expedice: expedice || null, kadence, nakupy,
      // Řádek Sklad (src/stav-skladu.js): odkaz na Dorazilo jen s právem obchod.sklad.
      stavSkladu, chybejici, smiSklad: request.user.can('obchod.sklad'),
      cestaObjednavekZbozi: smiNakup(request.user, 'vydana_objednavka') ? DRUHY_NAKUPU.vydana_objednavka.cesta : null,
      sledovani,
      zNabidky: zNabidky || null,
      // Z nabídky bez řádku zboží (jen práce a doprava): do skladu nejde,
      // Vyřízenou ji označí obsluha. Táž podmínka jako expedice a seznam
      // (bezZboziSql v src/expedice.js).
      bezZbozi: Boolean(order.bez_zbozi),
      retez, prevod, VYSLEDKY_PREVODU,
      balik, balikHlaska, ZDROJE_BALIKU,
      zalozky, tab, adresaObjednavky, ekonomika, volbyStavu: volby, maSklad,
      uprava, historieUprav: historie, popisZmen, chybaUpravy, upraveno: request.query.upraveno === '1' ? historie[0] ?? null : null,
      rezim: (tab === 'ekonomika' || uprava?.lze) && rezimUprav(request.query) ? 'upravy' : 'zobrazeni',
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Admin: Stažení PDF štítku přímo z Packeta API ──────────

  fastify.get('/ucetnictvi/objednavky/:id/stitek', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    // E-shop z objednávky samé – štítek stahuje jedno heslo Packety pro
    // všechny e-shopy (Dílna je druhý odesílatel na témž účtu).
    const [order] = await sql`
      SELECT tracking_number FROM shop_orders WHERE id = ${request.params.id}
    `;
    if (!String(order?.tracking_number ?? '').trim()) return reply.code(404).send('Zásilka nenalezena');
    // Jen platné číslo Zásilkovny (volný text z Airtable ne); název souboru
    // z normalizovaného tvaru, ať v hlavičce není mezera ani uvozovka.
    const cislo = normalizujCisloZasilky(order.tracking_number);
    if (!cislo) {
      return reply.code(404).send(`Číslo zásilky „${String(order.tracking_number).trim()}“ není číslo Zásilkovny, štítek nejde stáhnout.`);
    }

    try {
      const pdf = await fetchPacketLabelPdf(cislo);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `inline; filename="stitek-${cislo}.pdf"`);
      return reply.send(pdf);
    } catch (err) {
      fastify.log.error({ err }, 'Chyba při stažení štítku z Packeta API');
      return reply.code(502).send(`Nepodařilo se stáhnout štítek: ${err.message}`);
    }
  });

  // ── Admin: Podání balíku ikonou na detailu ─────────────────
  //
  // Ikona balíku na detailu objednávky, když číslo zásilky chybí (starší
  // zaplacené objednávky, chyba automatu po zaplacení): web e-shopu založí
  // zásilku jako u automatu (podejBalik v src/balik-po-zaplaceni.js, zámek
  // objednávky, záznam pokusu). Nezaplacené objednávce se balík nepodá,
  // kontrola pokrytí zálohovky platbami tu není (rozhoduje obsluha).
  // Výsledek jde do ?balik=<kód> (HLASKY_BALIKU), otevřená záložka se drží.

  fastify.post('/ucetnictvi/objednavky/:id/podat-balik', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send('Objednávka nenalezena');

    // Po nejistém výsledku jen s pořadím pokusu, před kterým okno varovalo
    // (skryté pole formuláře, stavBalikuProDetail.nejistyPokus).
    const v = await podejBalik(sql, request.log, request.params.id, {
      zdroj: 'rucne', uzivatelId: request.user.id, cekat: true, potvrzenyNejisty: request.body?.nejisty_pokus,
    });
    return reply.redirect(adresaPoPodaniBaliku(request.params.id, request.body?.tab, kodProAdresu(v), request.user));
  });

  // ── Admin: Změna stavu ─────────────────────────────────────
  //
  // Výběr stavu v záhlaví detailu (potvrzení oknem One SEIL, otázky
  // v src/stav-objednavky.js). Zpět na záložku, ze které obsluha stav
  // změnila (skryté pole `tab`); výchozí Základní informace do adresy nejde.

  fastify.post('/ucetnictvi/objednavky/:id/stav', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const { status, send_email } = request.body ?? {};
    const tab = zalozkaProUzivatele(request.body?.tab, request.user);
    // Bez JavaScriptu (tlačítko Změnit stav) odejde formulář i beze stavu:
    // stav z e-shopu mimo nabídku (Zaplaceno, Čeká na platbu) je vybraná
    // vypnutá volba. To je „beze změny“, zpět na detail; neznámý stav je chyba.
    if (status === undefined || status === '') return reply.redirect(adresaObjednavky(request.params.id, tab));
    if (!ORDER_STATUSES.includes(status)) return reply.code(400).send('Neplatný stav');

    // E-shop z objednávky: řada faktury, značka e-mailu i podání balíku se
    // dál řídí podle order.shop_id, takže pro Toneráček se nic nemění.
    const [order] = await sql`
      SELECT o.*, s.name AS shop_name
      FROM shop_orders o
      LEFT JOIN shops s ON o.shop_id = s.id
      WHERE o.id = ${request.params.id}
    `;
    if (!order) return reply.code(404).send('Objednávka nenalezena');

    // ── Vyřízení: faktura, e-mail s ní zákazníkovi a stav ──
    //
    // Totéž dělá sledování zásilek, když Zásilkovna převezme balík
    // (src/sledovani-zasilek.js). Společný kód i zámek proti dvojí faktuře
    // jsou v src/vyrizeni-objednavky.js.
    if (status === VYRIZENA) {
      const { vysledek, balik } = await vyridObjednavku(sql, fastify.log, order.id);
      if (vysledek === 'proforma-nezaplacena') {
        return reply.redirect(adresaObjednavky(order.id, tab, 'error=proforma-nezaplacena'));
      }
      // Po nejistém výsledku balíku vyřízení balík nežádalo (podá ho jen
      // ikona): hláška řekne, proč e-mail s fakturou odešel bez čísla zásilky.
      if (vysledek === 'vyrizena' && balik?.kod === 'nejiste') {
        return reply.redirect(adresaObjednavky(order.id, tab, 'balik=vyrizena-nejiste'));
      }
    } else {
      await sql`UPDATE shop_orders SET status = ${status}, modified_at = NOW() WHERE id = ${order.id}`;
    }

    // Zákazníka o stavu vyrozumí e-mail jen u storna.
    //
    // "Vyřízena" hlásí e-mail s fakturou a sledovacím číslem výš. "Přijata"
    // by duplikovala děkovný e-mail z e-shopu – a přišla by z druhé identity
    // o pár minut později, což byla ta nejviditelnější stopa "dva systémy".
    if ((send_email === 'on' || send_email === '1') && status === 'Stornována' && order.email) {
      try {
        const [company] = await sql`SELECT * FROM company_settings LIMIT 1`;
        await sendOrderCancelledEmail({
          brand: await brandForShopId(order.shop_id),
          issuer: company || {},
          orderNumber: order.order_number,
          email: order.email,
          customerName: `${order.first_name} ${order.last_name}`.trim(),
        });
      } catch (err) {
        fastify.log.error({ err }, 'Chyba při odesílání e-mailu o stornu objednávky');
      }
    }

    // Storno s fakturou: dobropis na celý zbytek faktury, když ho obsluha
    // v okně storna v záhlaví nechala zaškrtnutý. E-mailem jde se zaškrtnutým odesláním,
    // pak rovnou detail dobropisu s postupem vrácení peněz.
    if (status === 'Stornována' && order.status !== 'Stornována' && ['on', '1'].includes(String(request.body?.dobropis ?? ''))) {
      const { dobropisovatelnaFaktura, vystavAOdesliDobropis } = await import('./invoices.js');
      const { ChybaDobropisu } = await import('../dobropisy.js');
      const [faktura] = await sql`SELECT * FROM accounting_invoices WHERE order_id = ${order.id} AND type = 'issued' LIMIT 1`;
      const oprava = await dobropisovatelnaFaktura(sql, faktura);
      if (oprava && oprava.zbyva > 0) {
        try {
          const poslat = send_email === 'on' || send_email === '1';
          const { dobropis, odeslani } = await vystavAOdesliDobropis(sql, {
            invoiceId: faktura.id, duvod: 'storno', email: poslat ? null : '', uzivatelId: request.user.id, log: fastify.log,
          });
          fastify.log.info({ id: dobropis.id, number: dobropis.number, orderId: order.id }, 'Dobropis při stornu objednávky');
          const q = new URLSearchParams({ vystaven: '1' });
          if (odeslani) q.set(odeslani.ok ? 'emailSent' : 'emailError', '1');
          return reply.redirect(`/ucetnictvi/vydane-faktury/${dobropis.id}?${q}`);
        } catch (err) {
          if (!(err instanceof ChybaDobropisu)) throw err;
          return reply.redirect(adresaObjednavky(order.id, tab, `dobropis=${encodeURIComponent(err.kod)}`));
        }
      }
    }

    return reply.redirect(adresaObjednavky(order.id, tab));
  });

  // ── Admin: Ruční odeslání expedice do skladu ───────────────
  //
  // Automat jede ráno sám. Tohle je cesta zpátky: ranní běh selhal, nebo se
  // objednávka zaplatila přes den a sklad na ni nemá čekat do zítřka.

  fastify.post('/ucetnictvi/objednavky/expedice', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');

    // E-shop z formuláře (skryté shop_id u ostatních e-shopů); bez něj
    // Toneráček jako dřív.
    const shopId = parseInt(request.body?.shop_id, 10) || null;
    const [shop] = shopId
      ? await sql`SELECT * FROM shops WHERE id = ${shopId} LIMIT 1`
      : [await shopPodleSlugu(sql, VYCHOZI_ESHOP)];
    if (!shop) {
      return shopId
        ? reply.code(404).send('E-shop nenalezen')
        : reply.code(500).send('Toneráček shop není nakonfigurován');
    }
    // E-shop mimo rozsah člověka jako neexistující (src/rozsah-eshopu.js).
    if (!vidiEshop(request.user, shop.id)) return reply.code(404).send('E-shop nenalezen');
    if (!shop.warehouse_email) return reply.redirect(seznamObjednavek(shop, 'error=sklad-email'));

    let beh;
    try {
      beh = await zalozBeh(sql, {
        shop, kind: 'rucni', runDate: prazskyCas().datum, userId: request.user.id,
      });
    } catch (err) {
      // Zámek drží automat nebo druhý operátor – ať se sklad nedozví totéž dvakrát.
      if (err instanceof ExpediceBeziError) {
        return reply.redirect(seznamObjednavek(shop, 'error=expedice-bezi'));
      }
      throw err;
    }

    await spustExpedici(sql, fastify.log, { shop, dispatch: beh });
    return reply.redirect(seznamObjednavek(shop, `expedice=${beh.id}`));
  });

  // ── Admin: Odeslání jedné objednávky do skladu ─────────────
  //
  // Tlačítko na detailu. Stejný běh jako ranní expedice (podání balíku,
  // štítek, razítko před odesláním, e-mail skladu se skrytou kopií z e-shopu),
  // jen s jedinou objednávkou. Nahradilo dřívější „Označit jako odeslané do
  // skladu“, které jen zapsalo značku a skladu nic neposlalo.

  fastify.post('/ucetnictvi/objednavky/:id/expedice', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const detail = `/ucetnictvi/objednavky/${encodeURIComponent(request.params.id)}`;

    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send('Objednávka nenalezena');
    if (!shop.warehouse_email) return reply.redirect(`${detail}?error=sklad-email`);

    // Předběžná kontrola, ať po kliknutí na už odeslanou nebo nezaplacenou
    // objednávku nevzniká v historii prázdný běh. Rozhoduje stejně běh sám.
    const [lze] = await najdiObjednavkyKExpedici(sql, shop, { orderId: request.params.id });
    if (!lze) return reply.redirect(`${detail}?error=sklad-nelze`);

    let beh;
    try {
      beh = await zalozBeh(sql, {
        shop, kind: 'rucni', runDate: prazskyCas().datum, userId: request.user.id,
        orderId: request.params.id,
      });
    } catch (err) {
      if (err instanceof ExpediceBeziError) return reply.redirect(`${detail}?error=expedice-bezi`);
      throw err;
    }

    await spustExpedici(sql, fastify.log, { shop, dispatch: beh });
    return reply.redirect(`${detail}?expedice=${beh.id}`);
  });

  // ── Admin: Odeslání vybraných objednávek do skladu ─────────
  //
  // Hromadná akce v seznamu. Stejný běh jako tlačítko na detailu, jen
  // s několika objednávkami: jeden e-mail skladu na e-shop (každý má vlastní
  // sklad a kopii), pořadí Toneráček první jako u automatu. Odejde jen to, co
  // by šlo i automaticky – nezaplacené a už odeslané se přeskočí a obsluha se
  // dozví kolik.

  fastify.post('/ucetnictvi/objednavky/vybrane/expedice', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const zpet = request.body?.zpet;
    const ids = vybraneObjednavky(request.body);
    if (!ids.length) return reply.redirect(navratDoSeznamu(zpet, { error: 'vyber-prazdny' }));

    // Objednávky cizích e-shopů se přeskočí jako neexistující (src/rozsah-eshopu.js).
    const radky = await sql`SELECT id, shop_id FROM shop_orders
                             WHERE id = ANY(${ids}::text[]) AND ${vRozsahu(sql, request.user, sql`shop_id`)}`;
    const shopIds = [...new Set(radky.map(r => r.shop_id))];
    const shopy = shopIds.length
      ? await sql`SELECT * FROM shops WHERE id = ANY(${shopIds}::int[]) ORDER BY (slug = ${VYCHOZI_ESHOP}) DESC, id`
      : [];

    // Přeskočené = vybrané minus to, co šlo do běhu: nezaplacené, už ve
    // skladu, neexistující, bez e-shopu i e-shop bez adresy skladu.
    const behy = [];
    let doBehu = 0;
    let chyba = '';
    for (const shop of shopy) {
      const jehoIds = radky.filter(r => r.shop_id === shop.id).map(r => r.id);
      if (!shop.warehouse_email) {
        chyba ||= 'sklad-email';
        continue;
      }
      const lze = (await najdiObjednavkyKExpedici(sql, shop, { orderIds: jehoIds })).map(o => o.id);
      if (!lze.length) continue;

      let beh;
      try {
        beh = await zalozBeh(sql, {
          shop, kind: 'rucni', runDate: prazskyCas().datum, userId: request.user.id, orderIds: lze,
        });
      } catch (err) {
        // Zámek drží automat nebo druhý operátor; ostatní e-shopy jdou dál.
        if (err instanceof ExpediceBeziError) {
          chyba = 'expedice-bezi';
          continue;
        }
        throw err;
      }
      await spustExpedici(sql, fastify.log, { shop, dispatch: beh });
      behy.push(beh.id);
      doBehu += lze.length;
    }
    const preskoceno = ids.length - doBehu;

    return reply.redirect(navratDoSeznamu(zpet, {
      expedice: behy.join(','),
      preskoceno: preskoceno || '',
      error: chyba || (!behy.length ? 'vyber-nelze' : ''),
    }));
  });

  // ── Admin: Objednat u dodavatele (etapa E2) ────────────────
  //
  // Hromadná akce v seznamu: z vybraných objednávek vznikne za každý e-shop
  // rozpracovaná vydaná objednávka zboží (src/objednat-u-dodavatele.js).
  // Jedna objednávka bez chyb otevře rovnou její detail k úpravě počtů,
  // jinak se vrací do seznamu s hláškou. Potřebuje i právo na objednávky
  // zboží (Přijaté objednávky hlídá pravidlo adresy).

  fastify.post('/ucetnictvi/objednavky/vybrane/objednat', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    if (!smiNakup(request.user, 'vydana_objednavka')) return reply.code(403).send('Nemáte oprávnění k vydaným objednávkám zboží');
    const zpet = request.body?.zpet;
    const ids = vybraneObjednavky(request.body);
    if (!ids.length) return reply.redirect(navratDoSeznamu(zpet, { error: 'vyber-prazdny' }));

    // Dodavatel z CRM pro všechny VO kliknutí, prázdný = dodavatel zboží e-shopu.
    const firmaId = await overDodavatele(sql, request.user, parametr(request.body?.dodavatel));
    if (firmaId === null) return reply.redirect(navratDoSeznamu(zpet, { error: 'objednat-dodavatel' }));
    const v = await objednatUDodavatele(sql, { user: request.user, ids, firmaId: firmaId || null, log: fastify.log });
    // S označenými „skladem“ zpět do seznamu: hláška je vyjmenuje.
    if (v.zalozene.length === 1 && !v.chyby.length && !v.skladem.length) {
      return reply.redirect(`${DRUHY_NAKUPU.vydana_objednavka.cesta}/${encodeURIComponent(v.zalozene[0].id)}?saved=zObjednavek`);
    }
    const pocty = {};
    for (const x of v.vynechane) pocty[x.duvod] = (pocty[x.duvod] ?? 0) + 1;
    return reply.redirect(navratDoSeznamu(zpet, {
      objednano: v.zalozene.map(z => z.id).join(','),
      vynechano: Object.entries(pocty).map(([k, n]) => `${k}:${n}`).join(','),
      skladem: v.skladem.map(x => x.id).join(','),
      chyba: v.chyby.map(c => `${c.shopId}:${c.kod}`).join(','),
      error: !v.zalozene.length && !v.chyby.length && !v.skladem.length ? 'objednat-nic' : '',
    }));
  });

  // ── Admin: Štítky vybraných objednávek v jednom PDF ────────
  //
  // Volá se fetchem z lišty hromadných akcí: soubor se stáhne a lišta ukáže,
  // ke kterým objednávkám štítek chybí (hlavička X-Bez-Stitku). Štítky jsou
  // v pořadí výběru, zásilka sdílená víc objednávkami jen jednou. Nic se tu
  // nepodává ani neodesílá – objednávka bez zásilky se jen vynechá.

  fastify.post('/ucetnictvi/objednavky/vybrane/stitky', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Přihlášení vypršelo, načtěte stránku znovu.' });
    const ids = vybraneObjednavky(request.body);
    if (!ids.length) return reply.code(400).send({ error: 'Nejsou vybrané žádné objednávky.' });

    const poradi = new Map(ids.map((id, i) => [id, i]));
    const radky = (await sql`
      SELECT id, order_number, tracking_number FROM shop_orders
       WHERE id = ANY(${ids}::text[]) AND ${vRozsahu(sql, request.user, sql`shop_id`)}
    `).sort((a, b) => poradi.get(a.id) - poradi.get(b.id));

    const zasilky = new Map();   // číslo zásilky (jen číslice) → čísla objednávek
    const bezStitku = [];
    for (const r of radky) {
      const norm = normalizujCisloZasilky(r.tracking_number);
      if (!norm) { bezStitku.push(r.order_number); continue; }
      const klic = norm.replace(/\D/g, '');
      zasilky.set(klic, [...(zasilky.get(klic) ?? []), r.order_number]);
    }
    if (!zasilky.size) {
      return reply.code(422).send({ error: 'Žádná z vybraných objednávek nemá zásilku Zásilkovny, štítek není z čeho stáhnout.' });
    }

    try {
      const { pdf, vynechane } = await fetchPacketsLabelsPdf([...zasilky.keys()]);
      for (const id of vynechane) bezStitku.push(...(zasilky.get(id) ?? []));
      if (vynechane.length) {
        fastify.log.warn({ vynechane }, 'Zásilkovna odmítla štítky některých zásilek, stáhly se ostatní');
      }
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `attachment; filename="stitky-zasilkovna-${prazskyCas().datum}.pdf"`);
      reply.header('Cache-Control', 'no-store');
      reply.header('X-Stitku', String(zasilky.size - vynechane.length));
      reply.header('X-Bez-Stitku', encodeURIComponent(bezStitku.join(',')));
      return reply.send(pdf);
    } catch (err) {
      fastify.log.error({ err }, 'Štítky vybraných objednávek se nepodařilo stáhnout');
      return reply.code(502).send({ error: `Štítky se nepodařilo stáhnout ze Zásilkovny: ${err.message}` });
    }
  });

  // ── Admin: Zrušení značky „sklad to má" ────────────────────
  //
  // Objednávka se znovu zařadí do příští ranní expedice. Ruční značku bez
  // odeslání (warehouse_sent_by) už UI nezakládá, staré objednávky ji nesou dál.
  // Jen u e-shopu s adresou skladu (tlačítko na detailu taky): bez skladu
  // (Dílna Vlněnka) značku nic znovu nenastaví, sledování zásilky by skončilo
  // a objednávka by se nabídla k objednání u dodavatele podruhé.

  fastify.post('/ucetnictvi/objednavky/:id/sklad', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    if ((request.body?.akce ?? '') !== 'zrusit') return reply.code(400).send('Neznámá akce');
    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send('Objednávka nenalezena');
    if (!String(shop.warehouse_email ?? '').trim()) {
      return reply.code(400).send('E-shop do skladu neposílá, značku odeslání nejde zrušit.');
    }
    await sql`
      UPDATE shop_orders
      SET warehouse_sent_at = NULL, warehouse_sent_by = NULL, warehouse_dispatch_id = NULL,
          modified_at = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(adresaObjednavky(request.params.id, 'zakladni', 'saved=1'));
  });

  // ── Admin: Uložení poznámky ────────────────────────────────
  //
  // Karta Interní poznámka na záložce Poznámka: zpět na ni s hláškou.

  fastify.post('/ucetnictvi/objednavky/:id/poznamka', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const { notes } = request.body ?? {};
    await sql`
      UPDATE shop_orders SET notes = ${notes??''}, modified_at = NOW()
      WHERE id = ${request.params.id}
    `;
    return reply.redirect(adresaObjednavky(request.params.id, 'poznamka', 'saved=1'));
  });

  // ── Admin: Ekonomika objednávky ────────────────────────────
  //
  // Záložka Ekonomika na detailu (src/ekonomika-objednavky.js, migrace 096):
  // nákupní ceny, marže a čistý zisk vidí a nákup dopravy zapisuje, kdo
  // smí ekonomiku (smiEkonomiku). Detail ji počítá jen na její záložce
  // a vykreslí views/includes/ekonomika-objednavky.ejs.

  /** Ekonomika objednávky pro záložku; cenu práce pletařky vidí jen ten, kdo vidí poptávku (volbyEkonomiky). */
  function ekonomikaObjednavky(user, { order, items, shop }) {
    return nactiEkonomikuObjednavky(sql, { order, items, shop, user }, volbyEkonomiky(sql, user));
  }

  // Ruční nákup dopravy v Kč bez DPH; prázdné pole = stejně jako prodej
  // (NULL). Uložit beze změny nepřepíše, kdo a kdy upravil (IS DISTINCT
  // FROM), a bez ručního zápisu řádek nevzniká.
  fastify.post('/ucetnictvi/objednavky/:id/ekonomika', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    if (!smiEkonomiku(request.user)) return reply.code(403).send('Nemáte oprávnění k ekonomice objednávky');
    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send('Objednávka nenalezena');

    const adresa = (...parametry) => adresaObjednavky(request.params.id, 'ekonomika', ...parametry);
    const telo = request.body ?? {};
    // Chybějící pole (vypnutý vstup, cizí formulář) nesmí ruční cenu potichu smazat.
    const s = Object.hasOwn(telo, 'doprava_nakup') ? desetinneCislo(telo.doprava_nakup, { mist: 2, cele: 6 }) : null;
    if (s === null || s.startsWith('-')) return reply.redirect(adresa('error=doprava-nakup', 'upravit=1'));

    if (s === '') {
      await sql`
        UPDATE ekonomika_objednavek SET doprava_nakup = NULL, upravil = ${request.user.id}, upraveno_at = NOW()
         WHERE order_id = ${request.params.id} AND doprava_nakup IS NOT NULL
      `;
    } else {
      await sql`
        INSERT INTO ekonomika_objednavek (order_id, doprava_nakup, upravil, upraveno_at)
        VALUES (${request.params.id}, ${s}, ${request.user.id}, NOW())
        ON CONFLICT (order_id) DO UPDATE
           SET doprava_nakup = EXCLUDED.doprava_nakup, upravil = EXCLUDED.upravil, upraveno_at = NOW()
         WHERE ekonomika_objednavek.doprava_nakup IS DISTINCT FROM EXCLUDED.doprava_nakup
      `;
    }
    return reply.redirect(adresa('saved=1'));
  });

  // ── Admin: Úprava položek objednávky ───────────────────────
  //
  // Výměna, přidání a odebrání produktu, počet a cena (src/uprava-objednavky.js).
  // Katalog je vždy jen e-shopu objednávky; načítá ho skript editoru
  // (views/includes/polozky-objednavky.ejs) a prohlížeč ho drží podle ETagu.

  fastify.get('/ucetnictvi/objednavky/:id/katalog', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Nepřihlášeno' });
    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send({ error: 'Objednávka nenalezena' });
    const { polozky, etag } = await katalogProVyber(sql, shop.id);
    reply.header('Cache-Control', 'private, no-cache').header('ETag', etag);
    if (shodaEtagu(request.headers['if-none-match'], etag)) return reply.code(304).send();
    return { polozky };
  });

  fastify.post('/ucetnictvi/objednavky/:id/polozky', async (request, reply) => {
    if (!request.user) return reply.redirect('/prihlasit');
    const shop = await shopObjednavky(sql, request.params.id);
    if (!shop) return reply.code(404).send('Objednávka nenalezena');
    const adresa = (...parametry) => adresaObjednavky(request.params.id, 'zakladni', ...parametry);
    try {
      const v = await upravPolozky(sql, request.log, {
        orderId: request.params.id, shopId: shop.id, radky: radkyFormulare(request.body ?? {}),
        otisk: String(request.body?.otisk ?? ''), uzivatelId: request.user.id,
      });
      if (!v.zmeneno) return reply.redirect(adresa('saved=1'));
      request.log.info({ orderId: request.params.id, userId: request.user.id, pred: v.celkemPred, po: v.celkem, dobirka: v.dobirka }, 'Položky objednávky upraveny');
      return reply.redirect(adresa('upraveno=1', ...(v.dobirka === 'nova-zasilka' && v.balik ? [`balik=${kodProAdresu(v.balik)}`] : [])));
    } catch (err) {
      if (!(err instanceof ChybaUpravy)) throw err;
      // Po cizí změně a překážce se rozepsané řádky neotevřou, patří k jiné podobě objednávky.
      const znovu = err.kod !== 'zmena' && !PREKAZKY_UPRAVY[err.kod];
      return reply.redirect(adresa(`error=polozky-${err.kod}`, ...(znovu ? ['upravit=1'] : [])));
    }
  });

  // ── Admin: Migrace z Airtable ──────────────────────────────

  fastify.get('/ucetnictvi/migrace', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');
    return reply.view('pages/toneracek/migrace.ejs', {
      pageTitle: 'Migrace z Airtable', currentPath: '/ucetnictvi/objednavky',
      user: request.user, result: null,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/migrace', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Pouze admin');

    const AIRTABLE_API_KEY = process.env.AIRTABLE_API_KEY;
    const AIRTABLE_BASE_ID = process.env.AIRTABLE_BASE_ID;
    if (!AIRTABLE_API_KEY || !AIRTABLE_BASE_ID) {
      return reply.view('pages/toneracek/migrace.ejs', {
        pageTitle: 'Migrace z Airtable', currentPath: '/ucetnictvi/objednavky',
        user: request.user,
        result: { error: 'Chybí AIRTABLE_API_KEY nebo AIRTABLE_BASE_ID v prostředí.' },
      }, { layout: 'layouts/base.ejs' });
    }

    const shopId = await getToneracekShopId(sql);
    if (!shopId) {
      return reply.view('pages/toneracek/migrace.ejs', {
        pageTitle: 'Migrace z Airtable', currentPath: '/ucetnictvi/objednavky',
        user: request.user,
        result: { error: 'Toneráček shop není nakonfigurován v databázi.' },
      }, { layout: 'layouts/base.ejs' });
    }

    const AT_ORDERS    = 'tblhP8tvVl0KdJQeR';
    const AT_ITEMS     = 'tblqjU6x9KTGEH7YW';
    const AT_CUSTOMERS = 'tblk6MpLpLpe7wTq7';
    const FC = {
      email: 'fldalJniBJAO6SSFB', orderLinks: 'fldiTbjYcUsE0e5d2',
      isRegistered: 'fldRegistrace', firstName: 'fldJmeno',
      lastName: 'fldPrijmeni', phone: 'fldTelefon', company: 'fldFirma',
    };
    const F = {
      orderNumber: 'fldrpOS8rh4zFuQhf', createdAt: 'fldBoq3y26qLLmFmf',
      status: 'fldqYJ0WgbNktvodr', firstName: 'fldSXFWeGZWP5p78m',
      lastName: 'fldHWnihHavgvzd7C', company: 'fld0baVKNA2s8Ew30',
      phone: 'fldM1HKgq9JG7z1Qv', address: 'fldRPHZNBLGIYctDq',
      city: 'fldz9ziSCPL4nhyRN', zip: 'fldNgmNrv1cwC2j4A',
      ipAddress: 'fldFT6kBX0IFpKf7F', shippingMethod: 'fld8Q8OjYH7vtGmK6',
      paymentMethod: 'fldfS6nqK4WallV4P', shippingFirstName: 'fld4IdoOPmcyrhp5L',
      shippingLastName: 'fld2sRyKXxE72cHM8', shippingCompany: 'fldeUtp0EUC74ycKf',
      shippingPhone: 'fldsWCHPNEkxI185x', shippingAddress: 'fldDi1E3Zc8PTyRnu',
      shippingCity: 'fldGluke3JodUfPc6', shippingZip: 'fldBBzDOdot41I90S',
      totalPrice: 'flds7bIEsbE2cEWWj', pickupPointName: 'fldcrzmuNe6XcYURH',
      pickupPointId: 'fldniFThX5tVAh1aB', trackingNumber: 'fldCZ1TBBTGgBMfVg',
      labelUrl: 'fldIMKECXvDhNCUct',
    };
    const FI = {
      orderLink: 'fldY2RggE06sKFJ8y', name: 'fldvB5z3lFM8JLTQT', quantity: 'fld8hRuAjAkk1VnSL',
    };

    async function fetchAll(table, fieldIds) {
      const records = [];
      let offset;
      do {
        const url = new URL(`https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${table}`);
        url.searchParams.set('returnFieldsByFieldId', 'true');
        url.searchParams.set('pageSize', '100');
        if (offset) url.searchParams.set('offset', offset);
        fieldIds.forEach(f => url.searchParams.append('fields[]', f));
        const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${AIRTABLE_API_KEY}` } });
        if (!res.ok) throw new Error(`Airtable ${res.status}: ${await res.text()}`);
        const data = await res.json();
        records.push(...data.records);
        offset = data.offset;
      } while (offset);
      return records;
    }

    const s = v => { if (!v && v !== 0) return ''; if (Array.isArray(v)) return v.filter(x => typeof x === 'string').join(', '); return String(v); };
    const n = v => { if (typeof v === 'number') return v; if (Array.isArray(v) && typeof v[0] === 'number') return v[0]; return 0; };

    try {
      const [orderRecords, itemRecords] = await Promise.all([
        fetchAll(AT_ORDERS, Object.values(F)),
        fetchAll(AT_ITEMS, Object.values(FI)),
      ]);

      const customerByOrder = {};
      let emailsNote = null;
      try {
        const customerRecords = await fetchAll(AT_CUSTOMERS, Object.values(FC));
        for (const rec of customerRecords) {
          const email = s(rec.fields[FC.email]);
          const links = rec.fields[FC.orderLinks];
          if (!email || !Array.isArray(links)) continue;
          const cust = {
            email, isRegistered: s(rec.fields[FC.isRegistered]) === 'Registrovaný',
            firstName: s(rec.fields[FC.firstName]), lastName: s(rec.fields[FC.lastName]),
            phone: s(rec.fields[FC.phone]), company: s(rec.fields[FC.company]),
          };
          for (const orderId of links) customerByOrder[orderId] = cust;
        }
      } catch (err) {
        emailsNote = `Emaily zákazníků nebyly načteny (${err.message}).`;
        fastify.log.warn(emailsNote);
      }

      const itemsByOrder = {};
      for (const rec of itemRecords) {
        const links = rec.fields[FI.orderLink];
        const orderId = Array.isArray(links) ? links[0] : links;
        if (!orderId) continue;
        if (!itemsByOrder[orderId]) itemsByOrder[orderId] = [];
        itemsByOrder[orderId].push({ name: s(rec.fields[FI.name]), quantity: n(rec.fields[FI.quantity]) || 1 });
      }

      const stats = { imported: 0, skipped: 0, items: 0, contacts: 0 };

      for (const rec of orderRecords) {
        const f = rec.fields;
        const atId = rec.id;
        const orderNum = n(f[F.orderNumber]);
        if (!orderNum) { stats.skipped++; continue; }

        const existing = await sql`
          SELECT id FROM shop_orders WHERE id = ${atId} OR (shop_id = ${shopId} AND order_number = ${String(orderNum)})
          LIMIT 1
        `;
        if (existing[0]) { stats.skipped++; continue; }

        const cust = customerByOrder[atId] || null;
        const email = cust?.email || '';
        const createdAt = s(f[F.createdAt]) || new Date().toISOString();
        const year = new Date(createdAt).getFullYear();

        await sql`
          INSERT INTO shop_orders (
            id, shop_id, order_number, status, payment_method, shipping_method,
            first_name, last_name, company, email, phone, address, city, zip,
            shipping_first_name, shipping_last_name, shipping_company,
            shipping_phone, shipping_address, shipping_city, shipping_zip,
            pickup_point_id, pickup_point_name, total_price, invoice_number,
            tracking_number, label_url, ip_address, created_at, modified_at
          ) VALUES (
            ${atId}, ${shopId}, ${String(orderNum)},
            ${s(f[F.status])||'Přijata'}, ${s(f[F.paymentMethod])}, ${s(f[F.shippingMethod])||'Zásilkovna'},
            ${s(f[F.firstName])}, ${s(f[F.lastName])}, ${s(f[F.company])},
            ${email}, ${s(f[F.phone])},
            ${s(f[F.address])}, ${s(f[F.city])}, ${s(f[F.zip])},
            ${s(f[F.shippingFirstName])||s(f[F.firstName])},
            ${s(f[F.shippingLastName]) ||s(f[F.lastName])},
            ${s(f[F.shippingCompany]) ||s(f[F.company])},
            ${s(f[F.shippingPhone])   ||s(f[F.phone])},
            ${s(f[F.shippingAddress]) ||s(f[F.address])},
            ${s(f[F.shippingCity])    ||s(f[F.city])},
            ${s(f[F.shippingZip])     ||s(f[F.zip])},
            ${s(f[F.pickupPointId])}, ${s(f[F.pickupPointName])},
            ${n(f[F.totalPrice])}, ${`FV-${year}-${orderNum}`},
            ${s(f[F.trackingNumber])}, ${s(f[F.labelUrl])}, ${s(f[F.ipAddress])},
            ${createdAt}, ${createdAt}
          )
        `;

        for (const item of (itemsByOrder[atId] || [])) {
          await sql`INSERT INTO shop_order_items (order_id, name, quantity) VALUES (${atId}, ${item.name}, ${item.quantity})`;
          stats.items++;
        }

        if (email) {
          try {
            const { contactId, companyId } = await upsertCustomerToCRM(sql, {
              email, firstName: cust?.firstName||s(f[F.firstName]),
              lastName: cust?.lastName||s(f[F.lastName]),
              company: cust?.company||s(f[F.company]),
              phone: cust?.phone||s(f[F.phone]),
              city: s(f[F.city]), country: 'Česká republika',
              isRegistered: cust?.isRegistered ?? false,
            });
            if (contactId || companyId) {
              await sql`
                UPDATE shop_orders SET crm_contact_id = ${contactId}, crm_company_id = ${companyId}
                WHERE id = ${atId}
              `;
            }
            stats.contacts++;
          } catch {}
        }

        stats.imported++;
      }

      fastify.log.info(stats, 'Airtable migrace dokončena');
      return reply.view('pages/toneracek/migrace.ejs', {
        pageTitle: 'Migrace z Airtable', currentPath: '/ucetnictvi/objednavky',
        user: request.user,
        result: { ...stats, total: orderRecords.length, totalItems: itemRecords.length, emailsNote },
      }, { layout: 'layouts/base.ejs' });

    } catch (err) {
      fastify.log.error({ err }, 'Airtable migrace selhala');
      return reply.view('pages/toneracek/migrace.ejs', {
        pageTitle: 'Migrace z Airtable', currentPath: '/ucetnictvi/objednavky',
        user: request.user, result: { error: err.message },
      }, { layout: 'layouts/base.ejs' });
    }
  });
}
