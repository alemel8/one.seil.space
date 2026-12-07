// Přijaté poptávky (Účetnictví → Poptávky → Přijaté poptávky): seznam, ruční
// založení, detail s úpravami, řádky nabídky a jejich odeslání e-mailem, převod
// na objednávku e-shopu, přílohy, vazba na kontakt v CRM a smazání.
//
// Jádro (stavy, založení, dotazy seznamu a detailu) je v src/poptavky.js:
// sdílí ho API e-shopů, veřejný formulář statických stránek i import
// z Airtable. Tady je jen to, co patří k obrazovkám administrace.
//
// Právo na sekci hlídá strážce matice podle cesty (ucetnictvi.poptavky).
// Které poptávky kdo vidí, hlídá tenhle plugin: seznam jen s rozsahem
// uživatele (rozsahPoptavek v src/poptavky.js) a každá routa s :id přes
// preHandler níž, poptávku mimo rozsah ohlásí jako nenalezenou. Navíc:
// hledání kontaktu v CRM (jména a e-maily kontaktů ukáže jen tomu, kdo smí
// do CRM) a převod na objednávku (jen s právem k Přijatým objednávkám).
//
// Karta Pletařky (etapa 2, jen e-shop s výrobními kroky) má routy pod
// /ucetnictvi/poptavky/:id/pletarky/…, takže na ně platí tentýž strážce
// i preHandler viditelnosti. Jádro je v src/pletarky-rozeslani.js
// (rozeslání, Poslat znovu) a src/pletarky-zakazky.js (odpověď za
// pletařku, výběr); tady jsou jen formuláře, hlášky a data karty.

import { randomBytes } from 'node:crypto';
import { getDb } from '../db.js';
import { addAttachment, removeAttachment, deleteAttachment, markMissingFiles } from '../attachments.js';
import { rezimUprav } from '../upravy.js';
import { jenDatum, prazskeDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { escapujLike } from '../hledani.js';
import {
  STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, KATEGORIE_PRILOH_POPTAVKY, LIMITY,
  stavyProEshop, jeStav, popisStavu, normalizujPoptavku, zalozPoptavku, zapisRadky, zapisUdalost, pushNovaPoptavka,
  poctyZalozek, poptavkyPrehled, souhrnyEshopu, poptavkaDetail, soucetRadku, kontaktPodleEmailu,
  radek, typSouboru,
  vidiVsechnyPoptavky, rozsahPoptavek, poptavkaViditelna, lideProPoptavky, jmenoVyrizujiciho,
} from '../poptavky.js';
import { PREKAZKY_NABIDKY, nahledNabidky, odeslatNabidku, odesilatelNabidky, prekazkaNabidky } from '../poptavky-nabidka.js';
import {
  CHYBY_ODPOVEDI, DUVODY_ZAKAZEK, ciselneId, maOtevreneOsloveni, odpovedZFormulare, poZruseniPoptavky, vybratPletarku,
  zapsatOdpoved, zrusitOsloveni,
} from '../pletarky-zakazky.js';
import {
  DUVODY_ROZESLANI, STARI_DNI, STAVY_OSLOVENI, kandidati, osloveniPoptavky, poslatZnovu, rozeslaniPoptavky, rozeslatNaPozadi,
  znackaProPletarky,
} from '../pletarky-rozeslani.js';
import { TYPY_PREDLOHY } from '../pletarky-zadani.js';
import {
  PLATBY_OBJEDNAVKY, PREKAZKY_OBJEDNAVKY, objednavkaZPoptavky, prekazkaObjednavky, udajeObjednavkyZFormulare,
  vychoziUdajeObjednavky,
} from '../poptavky-objednavka.js';

export const CESTA = '/ucetnictvi/poptavky';

/** Jazyky poptávky (texty nabídky). Jiný jazyk z API zůstane vybraný, pole.ejs ho drží. */
export const JAZYKY = [['cs', 'Čeština'], ['en', 'Angličtina']];

/** Poptávka bez e-shopu: značka SEIL se stejným vzhledem jako e-shop bez loga. */
const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });

const MAX_TEXT = 10_000;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  kontakt: 'Vyplňte e-mail nebo telefon, jinak zákazníkovi nejde odpovědět.',
  jmeno: 'Vyplňte jméno nebo firmu zákazníka.',
  email: 'E-mail nemá platný tvar.',
  ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí).',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  datum: 'Datum musí být skutečný kalendářní den.',
  budoucnost: 'Poptávka nemůže být přijatá v budoucnosti.',
  smazatPo: 'Vyplňte, do kdy se má poptávka smazat. Bez data by nikdy nepřišla na řadu.',
  eshop: 'Vybraný e-shop už neexistuje.',
  eshopCizi: 'Poptávku jde dát jen do systému, ke kterému jste přiřazení, nebo do SEIL bez e-shopu.',
  stav: 'Neznámý stav poptávky.',
  vyrizuje: 'Vybraný člověk poptávky vyřizovat nemůže: není aktivní nebo nemá přístup k Přijatým poptávkám.',
  polozky: 'Řádek nabídky musí mít počet 1 až 100 000 a cenu v celých korunách (nejvýš 10 000 000).',
  polozek: 'Nabídka může mít nejvýš 200 řádků.',
  soucet: 'Součet nabídky nesmí být záporný.',
  nabidkaZamcena: 'Z nabídky už vznikla objednávka. Změny dělejte v objednávce.',
  nabidkaEmail: PREKAZKY_NABIDKY.email,
  nabidkaRadky: PREKAZKY_NABIDKY.radky,
  nabidkaBrzy: 'Nabídka odešla před chvílí. Jestli ji chcete poslat znovu, zkuste to za minutu.',
  nabidkaOdeslani: 'Nabídka neodešla, důvod je v historii poptávky. Zkuste to znovu, nebo zákazníkovi napište sami.',
  soubor: 'Vyberte aspoň jeden soubor.',
  kontaktCrm: 'Vybraný kontakt v CRM už neexistuje.',
  // Převod na objednávku: kódy z udajeObjednavkyZFormulare() a překážky (src/poptavky-objednavka.js).
  ...Object.fromEntries(Object.entries({
    jmeno: 'Vyplňte jméno i příjmení zákazníka, Zásilkovna bez nich balík nepřijme.',
    email: 'Vyplňte platný e-mail zákazníka: přijde na něj zálohová faktura a e-shop podle něj podá balík.',
    ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí).',
    misto: 'Vyplňte výdejní místo Zásilkovny: číslo (ID) i název. Na detailu objednávky se už doplnit nedá.',
    platba: 'Vyberte platbu převodem, nebo dobírkou.',
    dlouhe: 'Některý údaj objednávky je příliš dlouhý.',
    ...PREKAZKY_OBJEDNAVKY,
  }).map(([kod, text]) => [`objednavka-${kod}`, text])),
  // Karta Pletařky: rozeslání a Poslat znovu (src/pletarky-rozeslani.js), výběr
  // a odpověď (src/pletarky-zakazky.js), chyby formuláře odpovědi podle pole.
  ...Object.fromEntries(Object.entries(DUVODY_ROZESLANI).map(([kod, text]) => [`pletarky-${kod}`, text])),
  ...Object.fromEntries(Object.entries(DUVODY_ZAKAZEK).map(([kod, text]) => [`pletarky-zakazka-${kod}`, text])),
  ...Object.fromEntries(Object.entries(CHYBY_ODPOVEDI).map(([kod, text]) => [`pletarky-odpoved-${kod}`, text])),
  'pletarky-nikdo': 'Není komu rozesílat: pletařky, které spolupracují a mají potvrzený e-mail, poptávku už dostaly.',
  'pletarky-znovu-chyba': 'E-mail pletařce znovu neodešel, důvod je u pletařky. Zkuste to později, nebo jí napište sami.',
  'pletarky-vyber-email': 'Pletařka je vybraná, ale některé e-maily pletařkám neodešly (počet je v historii). Napište jim sami.',
  'pletarky-nespolupracuje': 'Pletařka už nespolupracuje nebo zrušila registraci, odpověď ani výběr se jí nezapisují.',
};

/**
 * Hláška, ke které stránka skočí na kartu (#nabidka, #objednavka, #pletarky),
 * se ukáže v té kartě, ne nahoře: nahoře by ji po skoku nikdo neviděl.
 */
function kartaHlasky(query) {
  const kod = parametr(query.error) || parametr(query.saved);
  if (kod.startsWith('objednavka-')) return 'objednavka';
  if (kod.startsWith('pletarky-')) return 'pletarky';
  if (['nabidkaEmail', 'nabidkaRadky', 'nabidkaBrzy', 'nabidkaOdeslani', 'odeslano'].includes(kod)) return 'nabidka';
  return null;
}

// Pořadí, ve kterém se chyby z normalizujPoptavku() hlásí (ukáže se jedna).
const PORADI_CHYB = ['jmeno', 'kontakt', 'email', 'ico', 'dlouhe', 'polozky'];

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  zalozeno: 'Poptávka založena',
  nabidka: 'Nabídka uložena',
  odeslano: 'Nabídka odeslána zákazníkovi',
  prilohy: 'Přílohy nahrány',
  priloha: 'Příloha smazána',
  kontakt: 'Kontakt v CRM změněn',
  'pletarky-rozesila': 'Rozesílání pletařkám běží na pozadí. Výsledek uvidíte tady, až stránku obnovíte.',
  'pletarky-vyber': 'Pletařka vybrána, e-maily pletařkám odešly.',
  'pletarky-vyber-predloha': 'Pletařka vybrána, e-maily odešly. Předlohu ale nešlo přiložit celou, pošlete ji vybrané pletařce sami.',
  'pletarky-odpoved': 'Odpověď pletařky zapsána',
  'pletarky-odpoved-stejna': 'Odpověď je stejná jako uložená, nic se nezměnilo',
  'pletarky-znovu': 'E-mail pletařce odeslán znovu',
};

const PROC_NELZE_SMAZAT = {
  __proto__: null,
  objednavka: 'Z poptávky vznikla objednávka a poptávka se teď řídí jí. Smazat nejde.',
  pletarky: 'Poptávka byla rozeslána pletařkám a některá z nich na ni čeká nebo ji plete. Nejdřív ji zrušte (stav Zrušená), pletařky dostanou zprávu.',
};

/** Kód první chyby z normalizujPoptavku(), nebo null. */
function prvniChyba(chyby) {
  const kody = Object.values(chyby);
  return PORADI_CHYB.find(k => kody.includes(k)) ?? kody[0] ?? null;
}

/** Celé číslo z formuláře („1 234“ i „-50“), jinak null. */
function celeCislo(hodnota) {
  const s = parametr(hodnota).replace(/\s/g, '');
  return /^-?\d{1,9}$/.test(s) ? Number(s) : null;
}

/** Víceřádkový text formuláře: \r\n → \n, bez trim() (Uložit beze změny ho nesmí přepsat). */
function viceradkovy(hodnota) {
  return String(Array.isArray(hodnota) ? hodnota[0] : (hodnota ?? '')).replace(/\r\n?/g, '\n');
}

/**
 * Řádky nabídky z formuláře. Pole mají jedinečná jména podle pořadí
 * (polozka_0_nazev, polozka_0_pocet, …), vykresluje je server. Řádek bez
 * názvu se neukládá – tím se i maže.
 */
export function radkyNabidky(b) {
  const indexy = [...new Set(Object.keys(b)
    .map(k => /^polozka_(\d{1,4})_nazev$/.exec(k)?.[1])
    .filter(Boolean).map(Number))].sort((x, y) => x - y);
  const polozky = [];
  for (const i of indexy) {
    const nazev = radek(b[`polozka_${i}_nazev`]);
    if (!nazev) continue;
    const sku = radek(b[`polozka_${i}_sku`]);
    const poznamka = radek(b[`polozka_${i}_poznamka`]);
    const pocetText = parametr(b[`polozka_${i}_pocet`]);
    const cenaText = parametr(b[`polozka_${i}_cena`]);
    const pocet = pocetText === '' ? 1 : celeCislo(pocetText);
    const cena = cenaText === '' ? 0 : celeCislo(cenaText);
    if (pocet === null || pocet < 1 || pocet > LIMITY.pocet || cena === null || Math.abs(cena) > LIMITY.cena) {
      return { chyba: 'polozky' };
    }
    if (nazev.length > LIMITY.polozkaNazev || sku.length > LIMITY.sku || poznamka.length > LIMITY.polozkaPoznamka) {
      return { chyba: 'dlouhe' };
    }
    polozky.push({ sku, nazev, pocet, cenaZaKus: cena, poznamka });
  }
  if (polozky.length > LIMITY.polozek) return { chyba: 'polozek' };
  if (soucetRadku(polozky) < 0) return { chyba: 'soucet' };
  return { polozky };
}

/**
 * E-shop jde změnit jen u poptávky zapsané ručně nebo bez e-shopu a jen
 * dokud z ní nevznikla objednávka (ta patří e-shopu poptávky).
 */
export function eshopLzeMenit(p) {
  return !p.shop_order_id && (p.zdroj === 'rucne' || p.shop_id === null);
}

export default async function poptavkyRoutes(fastify) {
  const sql = getDb();

  /**
   * Všechny e-shopy se vzhledem a s tím, jestli poptávky přijímají, jestli
   * má uživatel nějakou z nich vidět (ma_poptavky jen v jeho rozsahu) a kdo
   * je k systému přiřazený (vyrizuje_systemu).
   */
  async function vsechnyEshopy(user) {
    const radky = await sql`
      SELECT s.id, s.slug, s.name, s.url, s.active, s.logo_mark_url, s.color_primary,
             (sp.shop_id IS NOT NULL) AS ma_nastaveni, sp.vyrizuje AS vyrizuje_systemu,
             EXISTS (SELECT 1 FROM poptavky p WHERE p.shop_id = s.id AND ${rozsahPoptavek(sql, user)}) AS ma_poptavky
        FROM shops s LEFT JOIN shop_poptavky sp ON sp.shop_id = s.id
       ORDER BY s.id
    `;
    return radky.map(sVzhledem);
  }

  /** Do kterých systémů smí uživatel poptávku zapsat nebo přesunout: všechny, nebo ty svoje. */
  const eshopyUzivatele = (user, vsechny) =>
    vidiVsechnyPoptavky(user) ? vsechny : vsechny.filter(e => e.vyrizuje_systemu === user.id);

  // Kdo může poptávku vyřizovat (src/poptavky.js, stejný výběr jako člověk systému v nastavení e-shopu).
  const lideKVyberu = (vyrizujeId = null) => lideProPoptavky(sql, vyrizujeId);

  async function nactiFormular(request) {
    if (!request.isMultipart()) return { fields: request.body || {}, soubory: [] };
    const fields = {};
    const soubory = [];
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const buf = await part.toBuffer();
        if (buf.length) soubory.push({ buf, mime: typSouboru(buf) || part.mimetype || 'application/octet-stream', originalName: part.filename });
      } else if (!(part.fieldname in fields)) {
        fields[part.fieldname] = part.value;
      }
    }
    return { fields, soubory };
  }

  /**
   * E-shop z formuláře: '' = bez e-shopu (SEIL). `povolene` jsou id systémů,
   * do kterých smí uživatel poptávku dát (null = všechny). Vrací { shopId }
   * nebo { chyba }.
   */
  async function eshopZFormulare(hodnota, povolene = null) {
    const v = parametr(hodnota);
    if (!v) return { shopId: null };
    if (!/^\d{1,9}$/.test(v)) return { chyba: 'eshop' };
    const [s] = await sql`SELECT id, name FROM shops WHERE id = ${Number(v)}`;
    if (!s) return { chyba: 'eshop' };
    if (povolene && !povolene.includes(s.id)) return { chyba: 'eshopCizi' };
    return { shopId: s.id, nazev: s.name };
  }

  // Poptávka mimo rozsah uživatele (cizí systém, vyřizuje ji někdo jiný) je
  // pro něj nenalezená, u každé routy s :id včetně akcí (uložit, nabídka,
  // objednávka, přílohy, smazat). Kdo vidí všechny systémy, dotaz nedělá.
  fastify.addHook('preHandler', async (request, reply) => {
    const id = request.params?.id;
    if (id === undefined || vidiVsechnyPoptavky(request.user)) return;
    if (!(await poptavkaViditelna(sql, request.user, id))) {
      return reply.code(404).send('Poptávka nenalezena');
    }
  });

  async function ulozPrilohy(request, id, soubory, kategorie) {
    let ulozeno = 0;
    for (const s of soubory) {
      try {
        await addAttachment(sql, 'poptavka', id, {
          ...s, category: kategorie,
          // Náhodná část jména: /media/ i /doklady/soubor/ servírují soubor podle
          // jména každému přihlášenému, osobní fotka zákazníka se nesmí dát uhodnout.
          baseName: `poptavka-${randomBytes(8).toString('hex')}`,
          uploadedBy: request.user.id, archive: false, log: request.log,
        });
        ulozeno++;
      } catch (err) {
        request.log.error({ err, poptavka: id }, 'přílohu poptávky se nepodařilo uložit');
      }
    }
    return ulozeno;
  }

  async function hledejKontakty(q) {
    const vzor = `%${escapujLike(q)}%`;
    return sql`
      SELECT c.id, c.first_name, c.last_name, c.email, c.phone, f.name AS firma
        FROM crm_contacts c LEFT JOIN crm_companies f ON f.id = c.company_id
       WHERE c.first_name ILIKE ${vzor} OR c.last_name ILIKE ${vzor}
          OR (c.first_name || ' ' || c.last_name) ILIKE ${vzor}
          OR c.email ILIKE ${vzor} OR c.phone ILIKE ${vzor} OR f.name ILIKE ${vzor}
       ORDER BY c.last_name, c.first_name, c.id
       LIMIT 20
    `;
  }

  const adresa = (id, dotaz = '') => `${CESTA}/${encodeURIComponent(id)}${dotaz ? '?' + dotaz : ''}`;
  const naKartuPletarek = (id, dotaz) => adresa(id, dotaz) + '#pletarky';

  /**
   * Data karty Pletařky (jen e-shop s výrobními kroky): řádek rozeslání, kolik
   * pletařek by tlačítko Rozeslat oslovilo, proč by e-maily neodešly (značka
   * e-shopu), jestli je zapnutá automatika a předloha poptávky. Kolik souborů
   * předlohy pletařka automaticky nedostane, se odhaduje podle typu: posílají
   * se jen obrázky JPEG, PNG a WebP (src/pletarky-zadani.js).
   */
  async function kartaPletarek(p, soubory) {
    const [rozeslani, kandidatu, znacka, [nastaveni]] = await Promise.all([
      rozeslaniPoptavky(sql, p.id),
      kandidati(sql, p.id, { vcetneZrusenych: true }),
      znackaProPletarky(p.shop_id),
      sql`SELECT pletarky_automaticky FROM shop_poptavky WHERE shop_id = ${p.shop_id}`,
    ]);
    const predlohy = soubory.filter(f => f.category === 'predloha');
    return {
      rozeslani,
      // Tlačítko Rozeslat pletařkám osloví i ty, jejichž oslovení je zrušené (poptávka vrácená do práce).
      kandidatu: kandidatu.length,
      kandidatuZrusenych: kandidatu.filter(k => k.znovu).length,
      znackaPletarek: znacka.duvod ? { chybi: znacka.chybi || [] } : null,
      automatikaPletarek: Boolean(nastaveni?.pletarky_automaticky),
      // rucne = automaticky nepůjde (jiný typ nebo soubor chybí na disku), chybi = z toho chybí na disku.
      predlohaPletarek: {
        pocet: predlohy.length,
        rucne: predlohy.filter(f => f.missing || !TYPY_PREDLOHY[f.mime]).length,
        chybi: predlohy.filter(f => f.missing).length,
      },
    };
  }

  /**
   * Jména pletařek k událostem historie: událost nese jen id (detail.pletarka_ids),
   * jméno se doplní při vykreslení. Vrací { id: jméno }; smazaný profil
   * (záznam po odvolání i smazaný řádek) v mapě není a šablona napíše
   * „pletařka zrušila registraci“.
   */
  async function jmenaPletarek(udalosti) {
    const ids = [...new Set(udalosti
      .filter(u => u.druh === 'pletarky' && Array.isArray(u.detail?.pletarka_ids))
      .flatMap(u => u.detail.pletarka_ids.map(String)))];
    if (!ids.length) return {};
    const radky = await sql`
      SELECT p.id,
             NULLIF(TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')), '') AS jmeno
        FROM pletarky p
        LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
        LEFT JOIN crm_contacts c       ON c.id = p.contact_id
       WHERE p.id = ANY(${ids}) AND p.profil_smazan_at IS NULL
    `;
    return Object.fromEntries(radky.map(r => [r.id, r.jmeno || '(bez jména)']));
  }

  // ── Seznam ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/poptavky', async (request, reply) => {
    const user = request.user;
    const vsechny = await vsechnyEshopy(user);
    const vseVidi = vidiVsechnyPoptavky(user);
    // Dlaždice: e-shopy, které poptávky mají nebo je přijímají (záložka Poptávky
    // v nastavení e-shopu). Toneráček bez poptávek tu nemá co dělat. Kdo nevidí
    // všechny systémy, má jen svoje a ty, odkud vyřizuje nějakou poptávku.
    const kDlazdicim = vsechny.filter(e => e.ma_poptavky || (vseVidi ? e.ma_nastaveni : e.vyrizuje_systemu === user.id));
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = slug ? (vseVidi ? vsechny : kDlazdicim).find(e => e.slug === slug) ?? null : null;
    if (slug && !shop) return reply.code(404).send('E-shop nenalezen');

    const zdroj = parametr(request.query.zdroj);
    const filtry = {
      uzivatel: user,
      q: parametr(request.query.q).slice(0, 200),
      shopId: shop?.id ?? null,
      zdroj: ZDROJE_POPTAVEK.some(z => z[0] === zdroj) ? zdroj : '',
      kontakt: parametr(request.query.kontakt).slice(0, 64),
      firma: parametr(request.query.firma).slice(0, 64),
    };
    const tab = zalozka(ZALOZKY_POPTAVEK, parametr(request.query.tab));
    const dnes = prazskeDatum(new Date());

    const pocty = await poctyZalozek(sql, filtry, dnes);
    const strany = strankovani({
      cesta: CESTA, query: request.query, celkem: pocty[tab],
      zachovat: ['q', 'zdroj', 'kontakt', 'firma', 'tab'],
      pevne: shop ? { eshop: shop.slug } : {},
    });
    const [poptavky, souhrny, typy, kontaktFiltr, firmaFiltr] = await Promise.all([
      poptavkyPrehled(sql, filtry, { zalozka: tab, dnes, limit: strany.naStranku, offset: strany.offset }),
      souhrnyEshopu(sql, user),
      sql`SELECT DISTINCT p.typ FROM poptavky p WHERE p.typ <> '' AND ${rozsahPoptavek(sql, user)} ORDER BY p.typ LIMIT 50`,
      filtry.kontakt ? sql`SELECT id, first_name, last_name, email FROM crm_contacts WHERE id = ${filtry.kontakt}` : [],
      filtry.firma ? sql`SELECT id, name FROM crm_companies WHERE id = ${filtry.firma}` : [],
    ]);

    const eshopy = shop && !kDlazdicim.includes(shop) ? [...kDlazdicim, shop] : kDlazdicim;

    return reply.view('pages/accounting/poptavky.ejs', {
      pageTitle: 'Přijaté poptávky', currentPath: CESTA,
      user: request.user, poptavky, total: pocty[tab], strany, filtry, tab, pocty,
      STAVY_POPISKY: STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, JAZYKY,
      shop, eshopy, vsechny, SEIL, souhrny,
      // Nová poptávka: jen systémy, kam ji uživatel smí dát (a SEIL bez e-shopu).
      eshopyKVyberu: eshopyUzivatele(user, vsechny), vseVidi,
      eshopPodleId: Object.fromEntries(vsechny.map(e => [e.id, e])),
      kontaktFiltr: kontaktFiltr[0] ?? null, firmaFiltr: firmaFiltr[0] ?? null,
      typy: typy.map(t => t.typ), dnes,
      smazano: request.query.smazano === '1',
      presunuto: request.query.presunuto === '1',
      error: CHYBY[request.query.error] || null,
      extraCss: '<link rel="stylesheet" href="/static/css/prehledy.css">',
      extraJs: '<script src="/static/js/prehledy.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Ruční založení ───────────────────────────────────────────
  // Poptávka z telefonu, e-mailu nebo osobně. Kanál jde do údajů poptávky.
  fastify.post('/ucetnictvi/poptavky/vytvorit', async (request, reply) => {
    const { fields, soubory } = await nactiFormular(request);
    const zpet = parametr(fields.zpet).startsWith(CESTA) ? parametr(fields.zpet) : CESTA;
    const chyba = (kod) => reply.redirect(`${zpet}${zpet.includes('?') ? '&' : '?'}error=${kod}`);

    const povolene = vidiVsechnyPoptavky(request.user) ? null
      : eshopyUzivatele(request.user, await vsechnyEshopy(request.user)).map(e => e.id);
    const eshop = await eshopZFormulare(fields.eshop, povolene);
    if (eshop.chyba) return chyba(eshop.chyba);

    const dnes = prazskeDatum(new Date());
    const den = parametr(fields.prijato) ? jenDatum(parametr(fields.prijato)) : dnes;
    if (!den) return chyba('datum');
    if (den > dnes) return chyba('budoucnost');

    const kanal = KANALY.find(k => k[0] === parametr(fields.kanal));
    const { data, chyby } = normalizujPoptavku({
      jmeno: fields.jmeno, email: fields.email, telefon: fields.telefon,
      firma: fields.firma, ico: fields.ico, typ: fields.typ, zprava: fields.zprava,
      jazyk: fields.jazyk,
      udaje: kanal ? [{ klic: 'kanal', popisek: 'Kanál', hodnota: kanal[1] }] : [],
    });
    const kod = prvniChyba(chyby);
    if (kod) return chyba(kod);

    const vysledek = await zalozPoptavku(sql, {
      ...data, shopId: eshop.shopId, zdroj: 'rucne',
      // Dnešní poptávka dostane čas zápisu, starší poledne svého dne (pořadí v seznamu).
      prijatoAt: den === dnes ? new Date() : new Date(`${den}T12:00:00Z`),
      udalost: kanal ? `Poptávka zapsána ručně (${kanal[1].toLowerCase()})` : 'Poptávka zapsána ručně',
    }, {
      prilohy: soubory.map(s => ({ ...s, category: 'predloha' })),
      // Poptávku systému dostane jeho člověk. SEIL (bez e-shopu): omezený autor ji dostane
      // jako Vyřizuje, jinak by ji hned po zápisu neviděl. Kdo vidí všechny systémy, ji
      // nechá nepřiřazenou: SEIL nemá člověka, takže zůstane nepřiřazená, dokud někdo
      // na detailu nevyplní Vyřizuje (převod v nastavení se týká jen poptávek systému).
      uzivatelId: request.user.id, log: request.log,
      nahradniVyrizujici: povolene ? request.user.id : null,
    });

    request.log.info({ poptavka: vysledek.id, cislo: vysledek.cislo, shopId: eshop.shopId, userId: request.user.id },
      'poptávka zapsána ručně');
    // Člověku systému, bez něj jednateli; kdo ji zapsal, o ní ví.
    pushNovaPoptavka(sql, vysledek, {
      shopId: eshop.shopId, eshop: eshop.nazev, kdo: data.jmeno || data.firma, typ: data.typ, krome: request.user.id, log: request.log,
    });
    return reply.redirect(adresa(vysledek.id, 'saved=zalozeno'));
  });

  // ── Detail ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/poptavky/:id', async (request, reply) => {
    const data = await poptavkaDetail(sql, request.params.id);
    if (!data) return reply.code(404).send('Poptávka nenalezena');
    const p = data.poptavka;

    const smiCrm = request.user.can('crm.kontakty');
    const hledatKontakt = smiCrm ? parametr(request.query.hledatKontakt).slice(0, 100) : '';
    const [lide, vsechny, nalezeneKontakty] = await Promise.all([
      lideKVyberu(p.vyrizuje),
      vsechnyEshopy(request.user),
      hledatKontakt.length >= 2 ? hledejKontakty(hledatKontakt) : [],
    ]);
    const eshop = vsechny.find(e => e.id === p.shop_id) ?? null;
    // Výběr e-shopu: kam smí uživatel poptávku přesunout, a ten její.
    const eshopyKVyberu = eshopyUzivatele(request.user, vsechny);
    if (eshop && !eshopyKVyberu.includes(eshop)) eshopyKVyberu.push(eshop);
    // Za koho nabídka odejde, ukazuje se u tlačítka (s objednávkou se už neposílá).
    const odesilatel = p.shop_order_id ? null : await odesilatelNabidky(sql, p);
    const smiObjednavku = request.user.can('ucetnictvi.objednavky');
    const soubory = markMissingFiles(data.soubory);

    // Oslovení pletařek i bez karty: s vybranou je Zhotovitel jen ke čtení,
    // i kdyby e-shop mezitím výrobní kroky vypnul. Karta jen s výrobními kroky.
    const [osloveni, jmenaVHistorii] = await Promise.all([
      p.shop_id ? osloveniPoptavky(sql, p.id) : [],
      jmenaPletarek(data.udalosti),
    ]);
    const karta = p.shop_id && p.vyrobni_kroky ? await kartaPletarek(p, soubory) : null;
    const hlaskaKarty = kartaHlasky(request.query);
    const otevritOsloveni = ciselneId(parametr(request.query.osloveni));

    return reply.view('pages/accounting/poptavka.ejs', {
      pageTitle: `Poptávka ${p.cislo}`, currentPath: CESTA,
      user: request.user, ...data, soubory,
      osloveni, vybranaPletarka: osloveni.find(o => o.stav === 'vybrana') ?? null, jmenaPletarek: jmenaVHistorii,
      ...karta, STAVY_OSLOVENI, STARI_DNI, otevritOsloveni,
      smiPletarky: request.user.can('crm.pletarky'), smiNastaveniEshopu: request.user.can('nastaveni.eshopy'),
      eshop, vsechny: eshopyKVyberu, SEIL, lide, JAZYKY, KATEGORIE_PRILOH_POPTAVKY, ZDROJE_POPTAVEK, STAVY_POPISKY: STAVY_POPTAVEK,
      stavy: stavyProEshop({ vyrobni_kroky: p.vyrobni_kroky }),
      soucet: soucetRadku(data.polozky),
      eshopLzeMenit: eshopLzeMenit(p),
      smiCrm, hledatKontakt, nalezeneKontakty,
      nelzeSmazat: p.shop_order_id ? PROC_NELZE_SMAZAT.objednavka
        : await maOtevreneOsloveni(sql, p.id) ? PROC_NELZE_SMAZAT.pletarky : null,
      chybaSmazani: PROC_NELZE_SMAZAT[request.query.smazatError] || null,
      ulozeno: ULOZENO[request.query.saved] || null,
      error: CHYBY[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
      rezimNabidky: request.query.upravit === 'nabidka' && !p.shop_order_id,
      odesilatel, prekazkaNabidky: prekazkaNabidky(p, data.polozky),
      // Hláška karty Pletařky bez karty (e-shop výrobní kroky vypnul) patří nahoru.
      kartaHlasky: hlaskaKarty === 'pletarky' && !karta ? null : hlaskaKarty,
      smiObjednavku, PREKAZKY_OBJEDNAVKY, PLATBY_OBJEDNAVKY,
      prekazkaObjednavky: smiObjednavku ? await prekazkaObjednavky(p, data.polozky, eshop) : null,
      objednavkaVychozi: vychoziUdajeObjednavky(p),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Uložení (karty Zákazník a Interní) ───────────────────────
  // Přepisuje všechny sloupce formuláře naráz (docs/moduly.md, režim úprav).
  // Text od zákazníka (zpráva, údaje, souhlas) se nemění; zprávu jde upravit
  // jen u ručně zapsané poptávky, kde ji psala obsluha.
  fastify.post('/ucetnictvi/poptavky/:id', async (request, reply) => {
    const id = request.params.id;
    const [puvodni] = await sql`
      SELECT id, cislo, shop_id, zdroj, email, stav, vyrizuje, shop_order_id, crm_contact_id
        FROM poptavky WHERE id = ${id}
    `;
    if (!puvodni) return reply.code(404).send('Poptávka nenalezena');
    const b = request.body || {};
    const chyba = (kod) => reply.redirect(adresa(id, `error=${kod}&upravit=1`));

    const { data, chyby } = normalizujPoptavku({
      jmeno: b.jmeno, email: b.email, telefon: b.telefon, firma: b.firma, ico: b.ico,
      typ: b.typ, nazev: b.nazev, jazyk: b.jazyk,
      zprava: puvodni.zdroj === 'rucne' ? b.zprava : '',
    });
    // Poptávka z webu nemusí mít jméno (formulář chce jen e-mail) a obsluha ho
    // nemusí znát; změnu stavu kvůli tomu neodmítáme. Povinné je jen u ručního zápisu.
    delete chyby.jmeno;
    const kod = prvniChyba(chyby);
    if (kod) return chyba(kod);

    const stav = parametr(b.stav);
    if (!jeStav(stav)) return chyba('stav');

    let shopId = puvodni.shop_id;
    if (eshopLzeMenit(puvodni)) {
      // Kdo nevidí všechny systémy, přesune poptávku jen do svého systému (nebo do SEIL);
      // e-shop, ve kterém už je, smí nechat.
      const povolene = vidiVsechnyPoptavky(request.user) ? null
        : [...eshopyUzivatele(request.user, await vsechnyEshopy(request.user)).map(e => e.id), puvodni.shop_id].filter(Boolean);
      const eshop = await eshopZFormulare(b.eshop, povolene);
      if (eshop.chyba) return chyba(eshop.chyba);
      shopId = eshop.shopId;
    }

    // Vyřizovat smí jen ten, koho výběr nabízí (aktivní s právem Přijaté poptávky),
    // nebo ten, kdo poptávku vyřizuje teď. Přidělení dává přístup k poptávce.
    //
    // Adresa formuláře nese, kdo vyřizoval při jeho vykreslení (?pred_vyrizuje=,
    // prázdné = nikdo). Kdo na výběr nesáhl, vyřizujícího nemění: mezitím ho mohlo
    // přepsat nastavení systému (prevedPoptavkySystemu) a výběr by ho vrátil.
    // Formulář bez parametru (otevřený před nasazením) se porovná s načtením nahoře.
    const kdo = parametr(b.vyrizuje);
    const pred = typeof request.query?.pred_vyrizuje === 'string' ? request.query.pred_vyrizuje : null;
    const nesahl = pred !== null && kdo === pred;
    const lide = await lideKVyberu(puvodni.vyrizuje);
    let vyrizuje = null;
    if (!nesahl && kdo) {
      const u = lide.find(x => x.public_id === kdo);
      if (!u) return chyba('vyrizuje');
      vyrizuje = u.id;
    }
    const chceZmenit = pred !== null ? !nesahl : vyrizuje !== puvodni.vyrizuje;

    // S vybranou pletařkou formulář Zhotovitele nemá (jméno zapsal výběr) a pole
    // chybí v těle; pak se zhotovitel nemění. Pod zámkem níž se znovu ověří,
    // že vybraná pořád není, jinak by starší formulář přepsal jméno.
    const zhotovitelVeFormulari = b.zhotovitel !== undefined;
    const zhotovitel = radek(b.zhotovitel);
    const poznamka = viceradkovy(b.poznamka_obsluhy);
    if (zhotovitel.length > LIMITY.jmeno || poznamka.length > MAX_TEXT) return chyba('dlouhe');

    const hodnoty = {
      shop_id: shopId, typ: data.typ, nazev: data.nazev, stav,
      jmeno: data.jmeno, email: data.email, telefon: data.telefon,
      firma: data.firma, ico: data.ico, jazyk: data.jazyk,
      vyrizuje, zhotovitel, poznamka_obsluhy: poznamka,
    };
    if (puvodni.zdroj === 'rucne') hodnoty.zprava = data.zprava;
    // S objednávkou se lhůta řídí objednávkou a pole ve formuláři není.
    if (!puvodni.shop_order_id) {
      const zadano = parametr(b.smazat_po);
      if (!zadano) return chyba('smazatPo');
      const smazatPo = jenDatum(zadano);
      if (!smazatPo) return chyba('datum');
      hodnoty.smazat_po = smazatPo;
    }

    // Nový e-mail: když k němu v CRM je kontakt, poptávka se k němu přiřadí.
    // Bez shody zůstává dosavadní vazba (mohla být přiřazená ručně).
    let novyKontakt = null;
    if (data.email && data.email.toLowerCase() !== (puvodni.email || '').toLowerCase()) {
      const k = await kontaktPodleEmailu(sql, data.email);
      if (k.contactId && k.contactId !== puvodni.crm_contact_id) {
        novyKontakt = k;
        hodnoty.crm_contact_id = k.contactId;
        hodnoty.crm_company_id = k.companyId;
      }
    }

    // Zápis porovnává se zamčeným řádkem, ne s načtením nahoře: mezitím mohla
    // proběhnout změna člověka systému (prevedPoptavkySystemu přepíše vyřizujícího
    // pod stejným zámkem) nebo převod na objednávku.
    const ZMIZELA = new Error('poptavka-zmizela');
    let zrusene = [];
    try {
      zrusene = await sql.begin(async tx => {
        const [ted] = await tx`
          SELECT stav, vyrizuje, shop_id, shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE
        `;
        if (!ted) throw ZMIZELA;
        const zapsat = { ...hodnoty };
        // Vyřizujícího zapíše jen ten, kdo ho ve formuláři změnil (chceZmenit výš),
        // a jen když se liší od uloženého; historie začíná u hodnoty, kterou přepíše.
        const meniVyrizujiciho = chceZmenit && vyrizuje !== ted.vyrizuje;
        if (!meniVyrizujiciho) delete zapsat.vyrizuje;
        // Mezitím z ní vznikla objednávka: e-shop a lhůta se už řídí objednávkou.
        if (ted.shop_order_id) {
          zapsat.shop_id = ted.shop_id;
          delete zapsat.smazat_po;
        }
        // Zhotovitele s vybranou pletařkou určuje výběr (src/pletarky-zakazky.js);
        // bez pole ve formuláři se nemění vůbec.
        const [vybrana] = zhotovitelVeFormulari
          ? await tx`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${id} AND stav = 'vybrana' LIMIT 1`
          : [];
        if (!zhotovitelVeFormulari || vybrana) delete zapsat.zhotovitel;
        await tx`
          UPDATE poptavky SET ${tx({ ...zapsat, modified_by: request.user.id })}, modified_at = NOW()
           WHERE id = ${id}
        `;
        if (stav !== ted.stav) {
          await zapisUdalost(tx, id, 'stav', `Stav: ${popisStavu(ted.stav)} → ${popisStavu(stav)}`,
            { z: ted.stav, na: stav }, request.user.id);
        }
        if (meniVyrizujiciho) {
          // Člověk, kterému ji mezitím předalo nastavení systému, ve výběru být nemusí.
          const jmeno = async (uid) => jmenoVyrizujiciho(lide.find(x => x.id === uid)
            ?? (uid ? (await tx`SELECT first_name, last_name, email FROM users WHERE id = ${uid}`)[0] : null));
          await zapisUdalost(tx, id, 'vyrizuje', `Vyřizuje: ${await jmeno(ted.vyrizuje)} → ${await jmeno(vyrizuje)}`,
            { z: ted.vyrizuje, na: vyrizuje }, request.user.id);
        }
        if (novyKontakt) {
          await zapisUdalost(tx, id, 'kontakt', 'Přiřazeno ke kontaktu v CRM podle nového e-mailu',
            { contact_id: novyKontakt.contactId }, request.user.id);
        }
        // Zrušení uzavře oslovení pletařek v téže transakci (src/pletarky-zakazky.js),
        // hotová bez vybrané pletařky taky (odmítnutá zůstanou); e-maily jim
        // odejdou až po commitu.
        if (stav !== ted.stav && (stav === 'zrusena' || stav === 'hotova')) {
          return zrusitOsloveni(tx, id, { uzivatelId: request.user.id, duvod: stav === 'hotova' ? 'hotova' : 'zruseni' });
        }
        return [];
      });
    } catch (err) {
      if (err === ZMIZELA) return reply.code(404).send('Poptávka nenalezena');
      throw err;
    }
    if (zrusene.length) await poZruseniPoptavky(sql, id, zrusene, { log: request.log, uzivatelId: request.user.id });
    // Předaná jinému člověku nebo přesunutá do cizího systému: uživatel ji
    // už nevidí, detail by mu ukázal „nenalezena“.
    if (!vidiVsechnyPoptavky(request.user) && !(await poptavkaViditelna(sql, request.user, id))) {
      request.log.info({ poptavka: id, userId: request.user.id }, 'poptávka předána mimo rozsah uživatele');
      return reply.redirect(`${CESTA}?presunuto=1`);
    }
    return reply.redirect(adresa(id, 'saved=1'));
  });

  // ── Nabídka (řádky, platnost, text) ──────────────────────────
  // Vlastní karta s vlastním formulářem: řádky vykresluje server (stávající
  // a tři prázdné), skript nic nepřidává, takže kontrola při Uložit funguje.
  fastify.post('/ucetnictvi/poptavky/:id/nabidka', async (request, reply) => {
    const id = request.params.id;
    const [p] = await sql`SELECT id, shop_order_id FROM poptavky WHERE id = ${id}`;
    if (!p) return reply.code(404).send('Poptávka nenalezena');
    const chyba = (kod) => reply.redirect(adresa(id, `error=${kod}&upravit=nabidka`));
    if (p.shop_order_id) return reply.redirect(adresa(id, 'error=nabidkaZamcena'));

    const b = request.body || {};
    const radky = radkyNabidky(b);
    if (radky.chyba) return chyba(radky.chyba);
    const zadano = parametr(b.nabidka_plati_do);
    const platiDo = zadano ? jenDatum(zadano) : null;
    if (zadano && !platiDo) return chyba('datum');
    const textNabidky = viceradkovy(b.nabidka_text);
    if (textNabidky.length > MAX_TEXT) return chyba('dlouhe');

    await sql.begin(async tx => {
      // Zámek řádku: souběžný převod na objednávku čeká, řádky se pod ním nemění.
      const [zamcena] = await tx`SELECT shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE`;
      if (zamcena?.shop_order_id) return;
      await zapisRadky(tx, id, radky.polozky);
      await tx`
        UPDATE poptavky SET nabidka_plati_do = ${platiDo}, nabidka_text = ${textNabidky},
                            modified_by = ${request.user.id}, modified_at = NOW()
         WHERE id = ${id}
      `;
    });
    return reply.redirect(adresa(id, 'saved=nabidka'));
  });

  // ── Nabídka e-mailem: náhled a odeslání ──────────────────────
  // Náhled ukáže přesně ten e-mail, který odejde (src/poptavky-nabidka.js),
  // v sandboxovaném iframe; tlačítko Odeslat je až na něm.
  fastify.get('/ucetnictvi/poptavky/:id/nabidka/nahled', async (request, reply) => {
    const nahled = await nahledNabidky(sql, request.params.id);
    if (!nahled) return reply.code(404).send('Poptávka nenalezena');
    return reply.view('pages/accounting/poptavka-nabidka.ejs', {
      pageTitle: `Nabídka ${nahled.poptavka.cislo}`, currentPath: CESTA,
      user: request.user, ...nahled, PREKAZKY_NABIDKY,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/poptavky/:id/nabidka/odeslat', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await odeslatNabidku(sql, id, { uzivatelId: request.user.id, log: request.log });
    if (vysledek.nenalezena) return reply.code(404).send('Poptávka nenalezena');
    if (vysledek.chyba) {
      const kod = {
        objednavka: 'nabidkaZamcena', email: 'nabidkaEmail', radky: 'nabidkaRadky',
        brzy: 'nabidkaBrzy', odeslani: 'nabidkaOdeslani',
      }[vysledek.chyba] || 'nabidkaOdeslani';
      return reply.redirect(adresa(id, `error=${kod}`) + '#nabidka');
    }
    return reply.redirect(adresa(id, 'saved=odeslano') + '#nabidka');
  });

  // ── Převod na objednávku e-shopu ─────────────────────────────
  // Po založení rovnou na detail objednávky. Dvojklik: druhý požadavek
  // počká na zámek poptávky, najde objednávku a přesměruje na ni taky.
  fastify.post('/ucetnictvi/poptavky/:id/objednavka', async (request, reply) => {
    const id = request.params.id;
    if (!request.user.can('ucetnictvi.objednavky')) {
      return reply.code(403).send('Objednávku z poptávky vytvoří jen ten, kdo má přístup k Přijatým objednávkám.');
    }
    const { udaje, chyba } = udajeObjednavkyZFormulare(request.body || {});
    if (chyba) return reply.redirect(adresa(id, `error=objednavka-${chyba}`) + '#objednavka');

    const vysledek = await objednavkaZPoptavky(sql, id, udaje, { uzivatelId: request.user.id, log: request.log });
    if (vysledek.nenalezena) return reply.code(404).send('Poptávka nenalezena');
    if (vysledek.chyba === 'objednavka') return reply.redirect(`/ucetnictvi/objednavky/${encodeURIComponent(vysledek.orderId)}`);
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=objednavka-${vysledek.chyba}`) + '#objednavka');
    const prevod = vysledek.upozorneni.length ? vysledek.upozorneni.join(',') : 'ok';
    return reply.redirect(`/ucetnictvi/objednavky/${encodeURIComponent(vysledek.orderId)}?prevod=${prevod}`);
  });

  // ── Karta Pletařky ───────────────────────────────────────────
  // Formuláře karty (docs/moduly.md → Poptávky → Pletařky): POST a zpět na
  // kartu s kódem hlášky. Stavy, zámky a e-maily hlídá jádro; tady se jen
  // předem odmítne, co jde ohlásit hned (e-shop bez výrobních kroků, uzavřená
  // poptávka, neúplná značka, nikdo k oslovení, pletařka, která už
  // nespolupracuje). Oslovení cizí poptávky jádro nenajde (poptavkaId musí
  // sedět) a routa vrátí 404.

  /** Poptávka pro akce karty: { id, stav, shop_id, vyrobni_kroky, ma_vybranou }, nebo null. */
  async function poptavkaKarty(id) {
    const [p] = await sql`
      SELECT p.id, p.stav, p.shop_id, COALESCE(sp.vyrobni_kroky, FALSE) AS vyrobni_kroky,
             EXISTS (SELECT 1 FROM poptavky_pletarky o WHERE o.poptavka_id = p.id AND o.stav = 'vybrana') AS ma_vybranou
        FROM poptavky p LEFT JOIN shop_poptavky sp ON sp.shop_id = p.shop_id
       WHERE p.id = ${id}
    `;
    return p ?? null;
  }

  /** Pletařka oslovení té poptávky: { stav, profil_smazan_at }, nebo null. */
  async function pletarkaOsloveni(poptavkaId, oid) {
    const [r] = await sql`
      SELECT p.stav, p.profil_smazan_at
        FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id
       WHERE o.id = ${oid} AND o.poptavka_id = ${poptavkaId}
    `;
    return r ?? null;
  }

  /**
   * Společný začátek akcí karty: 404 bez poptávky nebo s neplatným id oslovení,
   * jinak poptávka. S jenSpolupracujici (odpověď a výběr) navíc odmítne
   * pletařku, která už nespolupracuje nebo zrušila registraci: přechod na
   * Nespolupracuje jí otevřená oslovení uzavřel (src/pletarky.js) a změna
   * odmítnutí na zájem s výběrem by zakázku poslaly někomu, kdo už pletařkou není.
   */
  async function akceKarty(request, reply, { sOslovenim = true, jenSpolupracujici = false } = {}) {
    const { id, oid } = request.params;
    if (sOslovenim && !ciselneId(oid)) {
      reply.code(404).send('Oslovení nenalezeno');
      return null;
    }
    const p = await poptavkaKarty(id);
    if (!p) {
      reply.code(404).send('Poptávka nenalezena');
      return null;
    }
    if (!p.vyrobni_kroky) {
      reply.redirect(adresa(id, 'error=pletarky-bez-pletarek'));
      return null;
    }
    if (jenSpolupracujici) {
      const pletarka = await pletarkaOsloveni(p.id, ciselneId(oid));
      if (!pletarka) {
        reply.code(404).send('Oslovení nenalezeno');
        return null;
      }
      if (pletarka.profil_smazan_at || pletarka.stav !== 'spolupracuje') {
        reply.redirect(naKartuPletarek(p.id, 'error=pletarky-nespolupracuje'));
        return null;
      }
    }
    return p;
  }

  // Rozeslat pletařkám: všem, které poptávku ještě nedostaly, na pozadí
  // (src/pletarky-rozeslani.js, rucne: bez okna 8–20 h a přepínače automatiky).
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/rozeslat', async (request, reply) => {
    const p = await akceKarty(request, reply, { sOslovenim: false });
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    if (['hotova', 'zrusena'].includes(p.stav)) return zpet('error=pletarky-uzavrena');
    if (p.ma_vybranou) return zpet('error=pletarky-vybrana');
    if ((await znackaProPletarky(p.shop_id)).duvod) return zpet('error=pletarky-znacka');
    if (!(await kandidati(sql, p.id, { vcetneZrusenych: true })).length) return zpet('error=pletarky-nikdo');
    rozeslatNaPozadi(sql, p.id, { rucne: true, uzivatelId: request.user.id, log: request.log });
    request.log.info({ poptavka: p.id, userId: request.user.id }, 'rozeslání pletařkám spuštěno z karty');
    return zpet('saved=pletarky-rozesila');
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/vybrat', async (request, reply) => {
    const p = await akceKarty(request, reply, { jenSpolupracujici: true });
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    const v = await vybratPletarku(sql, {
      osloveniId: request.params.oid, poptavkaId: p.id, uzivatelId: request.user.id, log: request.log,
    });
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    if (v.chyba === 'znacka') return zpet('error=pletarky-zakazka-znacka');
    if (v.chyba) return zpet(`error=pletarky-zakazka-${v.duvod}`);
    if (v.emaily.chyby.length) return zpet('error=pletarky-vyber-email');
    // Vybraná, která předlohu ještě neměla, ji dostala jen celou, nebo ji pošle obsluha.
    if (v.predloha && v.predloha.prilozeno < v.predloha.pocet) return zpet('saved=pletarky-vyber-predloha');
    return zpet('saved=pletarky-vyber');
  });

  // Odpověď za pletařku (než bude administrace v e-shopu, hlavní cesta odpovědi).
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/odpoved', async (request, reply) => {
    const p = await akceKarty(request, reply, { jenSpolupracujici: true });
    if (!p) return reply;
    const oid = ciselneId(request.params.oid);
    const v = await zapsatOdpoved(sql, {
      ...odpovedZFormulare(request.body || {}),
      osloveniId: oid, poptavkaId: p.id, zapsal: request.user.id, log: request.log,
    });
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    if (v.chyba === 'neplatna-data') {
      // První chybné pole v pořadí formuláře; formulář toho oslovení zůstane otevřený.
      const pole = Object.keys(CHYBY_ODPOVEDI).find(k => v.chyby[k]) || 'zajem';
      return reply.redirect(naKartuPletarek(p.id, `error=pletarky-odpoved-${pole}&osloveni=${oid}`));
    }
    // Pletařka mezitím přešla na Nespolupracuje (kontrola v akceKarty proběhla bez zámku).
    if (v.duvod === 'nespolupracuje') return reply.redirect(naKartuPletarek(p.id, 'error=pletarky-nespolupracuje'));
    if (v.chyba) return reply.redirect(naKartuPletarek(p.id, `error=pletarky-zakazka-${v.duvod}`));
    return reply.redirect(naKartuPletarek(p.id, v.bezeZmeny ? 'saved=pletarky-odpoved-stejna' : 'saved=pletarky-odpoved'));
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/znovu', async (request, reply) => {
    const p = await akceKarty(request, reply);
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    const v = await poslatZnovu(sql, request.params.oid, { poptavkaId: p.id, uzivatelId: request.user.id, log: request.log });
    if (v.vysledek === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    if (v.vysledek === 'odeslano') return zpet('saved=pletarky-znovu');
    if (v.vysledek === 'chyba') return zpet('error=pletarky-znovu-chyba');
    return zpet(`error=pletarky-${v.duvod || 'neni-chyba'}`);
  });

  // ── Vazba na kontakt v CRM ───────────────────────────────────
  // Přiřadit jde jen existující kontakt; nový kontakt z poptávky nevzniká
  // (vznikne až objednávkou). Prázdná hodnota vazbu zruší.
  fastify.post('/ucetnictvi/poptavky/:id/kontakt', async (request, reply) => {
    const id = request.params.id;
    if (!request.user.can('crm.kontakty')) return reply.code(403).send('Přiřadit kontakt smí jen ten, kdo vidí kontakty v CRM.');
    const [p] = await sql`SELECT id, crm_contact_id FROM poptavky WHERE id = ${id}`;
    if (!p) return reply.code(404).send('Poptávka nenalezena');

    const kontaktId = parametr((request.body || {}).kontakt);
    let kontakt = null;
    if (kontaktId) {
      [kontakt] = await sql`SELECT id, company_id FROM crm_contacts WHERE id = ${kontaktId}`;
      if (!kontakt) return reply.redirect(adresa(id, 'error=kontaktCrm'));
    }
    if ((kontakt?.id ?? null) === p.crm_contact_id) return reply.redirect(adresa(id));

    await sql.begin(async tx => {
      await tx`
        UPDATE poptavky SET crm_contact_id = ${kontakt?.id ?? null}, crm_company_id = ${kontakt?.company_id ?? null},
                            modified_by = ${request.user.id}, modified_at = NOW()
         WHERE id = ${id}
      `;
      await zapisUdalost(tx, id, 'kontakt',
        kontakt ? 'Ručně přiřazeno ke kontaktu v CRM' : 'Vazba na kontakt v CRM zrušena',
        { contact_id: kontakt?.id ?? null, puvodni: p.crm_contact_id }, request.user.id);
    });
    return reply.redirect(adresa(id, 'saved=kontakt'));
  });

  // ── Přílohy ──────────────────────────────────────────────────
  fastify.post('/ucetnictvi/poptavky/:id/prilohy', async (request, reply) => {
    const id = request.params.id;
    const [p] = await sql`SELECT id FROM poptavky WHERE id = ${id}`;
    if (!p) return reply.code(404).send('Poptávka nenalezena');

    const { fields, soubory } = await nactiFormular(request);
    if (!soubory.length) return reply.redirect(adresa(id, 'error=soubor'));
    const kategorie = KATEGORIE_PRILOH_POPTAVKY[fields.category] ? fields.category : 'podklad';
    await ulozPrilohy(request, id, soubory, kategorie);
    return reply.redirect(adresa(id, 'saved=prilohy'));
  });

  fastify.post('/ucetnictvi/poptavky/:id/prilohy/:pid/smazat', async (request, reply) => {
    const id = request.params.id;
    const pid = Number(request.params.pid);
    if (!Number.isInteger(pid) || pid <= 0) return reply.code(400).send('Neplatné ID přílohy.');
    const [priloha] = await sql`SELECT id FROM attachments WHERE id = ${pid} AND poptavka_id = ${id}`;
    if (!priloha) return reply.code(404).send('Příloha nenalezena');
    await removeAttachment(sql, pid);
    request.log.info({ poptavka: id, prilohaId: pid, userId: request.user.id }, 'příloha poptávky smazána');
    return reply.redirect(adresa(id, 'saved=priloha'));
  });

  // ── Smazání ──────────────────────────────────────────────────
  // Kontrola a mazání pod zámkem řádku: souběžný převod na objednávku počká
  // a po smazání už nic nenajde. Soubory příloh až po úspěšném zápisu.
  fastify.post('/ucetnictvi/poptavky/:id/smazat', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await sql.begin(async tx => {
      const [p] = await tx`SELECT id, cislo, shop_id, shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE`;
      if (!p) return null;
      if (p.shop_order_id) return { prekazka: 'objednavka' };
      // Pletařka na poptávku čeká nebo ji plete: nejdřív zrušit (dostanou zprávu).
      if (await maOtevreneOsloveni(tx, id)) return { prekazka: 'pletarky' };
      const soubory = (await tx`SELECT path FROM attachments WHERE poptavka_id = ${id}`).map(x => x.path);
      // Přílohy, řádky nabídky a historie jdou s poptávkou (ON DELETE CASCADE).
      await tx`DELETE FROM poptavky WHERE id = ${id}`;
      // Soubor, na který ještě něco ukazuje, zůstane.
      const drzene = new Set((await tx`SELECT path FROM attachment_files WHERE path = ANY(${soubory})`).map(x => x.path));
      return { p, soubory: soubory.filter(c => !drzene.has(c)), priloh: soubory.length };
    });

    if (!vysledek) return reply.code(404).send('Poptávka nenalezena');
    if (vysledek.prekazka) return reply.redirect(adresa(id, `smazatError=${vysledek.prekazka}`));
    for (const cesta of vysledek.soubory) await deleteAttachment(cesta);
    // Do logu jen číslo a e-shop, žádné osobní údaje.
    request.log.info({ poptavka: id, cislo: vysledek.p.cislo, shopId: vysledek.p.shop_id,
      priloh: vysledek.priloh, userId: request.user.id }, 'poptávka smazána');
    return reply.redirect(`${CESTA}?smazano=1`);
  });
}
