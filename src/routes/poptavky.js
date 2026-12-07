// Přijaté poptávky (Účetnictví → Poptávky → Přijaté poptávky): seznam, ruční
// založení, detail s úpravami, přílohy, vazba na kontakt v CRM, založení
// vydané nabídky a smazání. Nabídky (řádky, odeslání, schválení zákazníkem
// a objednávka) mají vlastní sekci, src/routes/vydane-nabidky.js.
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
// do CRM) a založení nabídky (jen s právem Vydané nabídky).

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
  stavyProEshop, jeStav, popisStavu, normalizujPoptavku, zalozPoptavku, zapisUdalost, pushNovaPoptavka,
  poctyZalozek, poptavkyPrehled, souhrnyEshopu, poptavkaDetail, soucetRadku, kontaktPodleEmailu,
  radek, typSouboru,
  vidiVsechnyPoptavky, rozsahPoptavek, poptavkaViditelna, lideProPoptavky, jmenoVyrizujiciho,
} from '../poptavky.js';
import {
  CESTA_NABIDEK, PREKAZKY_ZALOZENI, maNabidkuPostaru, nabidkyPoptavky, odesilaSe, prekazkaZalozeni, smiNabidky,
  zalozNabidku,
} from '../nabidky.js';
import { retezDokladu } from '../navazane-doklady.js';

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
  eshopNabidka: 'E-shop poptávky jde změnit jen bez odeslané nebo schválené nabídky: zákazník dostal nabídku za dosavadní e-shop.',
  soubor: 'Vyberte aspoň jeden soubor.',
  kontaktCrm: 'Vybraný kontakt v CRM už neexistuje.',
  // Stará karta Nabídka a Objednávka (formulář otevřený přes nasazení): nic se nezapsalo.
  presunuto: 'Nabídky se teď dělají ve Vydaných nabídkách. Nic se neuložilo: vytvořte nabídku tlačítkem v kartě Navázané doklady.',
  // Založení nabídky: překážky z src/nabidky.js.
  ...Object.fromEntries(Object.entries(PREKAZKY_ZALOZENI).map(([kod, text]) => [`nabidka-${kod}`, text])),
};

/**
 * Hláška, ke které stránka skočí na kartu Navázané doklady, se ukáže v té
 * kartě, ne nahoře: nahoře by ji po skoku nikdo neviděl.
 */
function kartaHlasky(query) {
  const kod = parametr(query.error) || parametr(query.saved);
  if (kod.startsWith('nabidka-') || kod === 'presunuto') return 'navazane';
  return null;
}

// Pořadí, ve kterém se chyby z normalizujPoptavku() hlásí (ukáže se jedna).
const PORADI_CHYB = ['jmeno', 'kontakt', 'email', 'ico', 'dlouhe'];

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  zalozeno: 'Poptávka založena',
  prilohy: 'Přílohy nahrány',
  priloha: 'Příloha smazána',
  kontakt: 'Kontakt v CRM změněn',
};

const PROC_NELZE_SMAZAT = {
  __proto__: null,
  objednavka: 'Z poptávky vznikla objednávka a poptávka se teď řídí jí. Smazat nejde.',
  nabidkaSchvalena: 'Zákazník schválil nabídku k této poptávce a poptávka se teď řídí jí. Smazat nejde.',
  nabidkaOdeslana: 'Poptávka má odeslanou nabídku. Nejdřív ji uzavřete: zrušte ji, nebo zapište, že ji zákazník odmítl.',
  nabidkaOdesilaSe: 'Nabídka k poptávce se právě odesílá zákazníkovi. Zkuste to za chvíli.',
};

/**
 * Proč poptávku nejde smazat (kód z PROC_NELZE_SMAZAT), nebo null. Schválená
 * nabídka bez e-shopu je jediný záznam dohodnuté ceny pro ruční fakturu,
 * kaskáda by ji smazala; odeslanou má zákazník v poště.
 */
export function prekazkaSmazani(p, nabidky = []) {
  if (p.shop_order_id) return 'objednavka';
  if (nabidky.some(n => n.stav === 'schvalena')) return 'nabidkaSchvalena';
  if (nabidky.some(n => n.stav === 'odeslana')) return 'nabidkaOdeslana';
  if (nabidky.some(n => odesilaSe(n))) return 'nabidkaOdesilaSe';
  return null;
}

/** Poptávka se schválenou nabídkou se řídí jí jako objednávkou: bez lhůty mazání. */
export function ridiSeNabidkou(p, nabidky = []) {
  return Boolean(p.shop_order_id) || nabidky.some(n => n.stav === 'schvalena');
}

/** Kód první chyby z normalizujPoptavku(), nebo null. */
function prvniChyba(chyby) {
  const kody = Object.values(chyby);
  return PORADI_CHYB.find(k => kody.includes(k)) ?? kody[0] ?? null;
}

/** Víceřádkový text formuláře: \r\n → \n, bez trim() (Uložit beze změny ho nesmí přepsat). */
function viceradkovy(hodnota) {
  return String(Array.isArray(hodnota) ? hodnota[0] : (hodnota ?? '')).replace(/\r\n?/g, '\n');
}

/**
 * E-shop jde změnit jen u poptávky zapsané ručně nebo bez e-shopu a jen
 * dokud z ní nevznikla objednávka (ta patří e-shopu poptávky) a nemá
 * odeslanou nebo schválenou nabídku (zákazník ji dostal za dosavadní e-shop).
 * Rozpracované nabídky jdou s poptávkou, e-shop berou vždy z ní.
 */
export function eshopLzeMenit(p, nabidky = []) {
  return !p.shop_order_id && (p.zdroj === 'rucne' || p.shop_id === null)
    && !nabidky.some(n => n.stav === 'odeslana' || n.stav === 'schvalena' || odesilaSe(n));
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
    const [lide, vsechny, nalezeneKontakty, nabidky, retez] = await Promise.all([
      lideKVyberu(p.vyrizuje),
      vsechnyEshopy(request.user),
      hledatKontakt.length >= 2 ? hledejKontakty(hledatKontakt) : [],
      nabidkyPoptavky(sql, p.id),
      retezDokladu(sql, request.user, { poptavkaId: p.id }),
    ]);
    const eshop = vsechny.find(e => e.id === p.shop_id) ?? null;
    // Výběr e-shopu: kam smí uživatel poptávku přesunout, a ten její.
    const eshopyKVyberu = eshopyUzivatele(request.user, vsechny);
    if (eshop && !eshopyKVyberu.includes(eshop)) eshopyKVyberu.push(eshop);
    const proc = prekazkaSmazani(p, nabidky);

    return reply.view('pages/accounting/poptavka.ejs', {
      pageTitle: `Poptávka ${p.cislo}`, currentPath: CESTA,
      user: request.user, ...data, soubory: markMissingFiles(data.soubory),
      eshop, vsechny: eshopyKVyberu, SEIL, lide, JAZYKY, KATEGORIE_PRILOH_POPTAVKY, ZDROJE_POPTAVEK, STAVY_POPISKY: STAVY_POPTAVEK,
      stavy: stavyProEshop({ vyrobni_kroky: p.vyrobni_kroky }),
      soucet: soucetRadku(data.polozky),
      eshopLzeMenit: eshopLzeMenit(p, nabidky),
      smiCrm, hledatKontakt, nalezeneKontakty,
      nelzeSmazat: proc ? PROC_NELZE_SMAZAT[proc] : null,
      chybaSmazani: PROC_NELZE_SMAZAT[request.query.smazatError] || null,
      ulozeno: ULOZENO[request.query.saved] || null,
      error: CHYBY[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
      kartaHlasky: kartaHlasky(request.query),
      // Nabídky k poptávce, řetěz dokladů (karta Navázané doklady) a nabídka odeslaná postaru.
      nabidky, retez,
      ridiSeNabidkou: ridiSeNabidkou(p, nabidky),
      smiNabidky: smiNabidky(request.user),
      prekazkaNabidky: prekazkaZalozeni(p, nabidky), PREKAZKY_ZALOZENI,
      nabidkaPostaru: maNabidkuPostaru(p, nabidky),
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
    const nabidkyPred = await sql`SELECT stav, odesila_od FROM nabidky WHERE poptavka_id = ${id}`;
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
    if (eshopLzeMenit(puvodni, nabidkyPred)) {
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
    // S objednávkou (a se schválenou nabídkou) se lhůta řídí objednávkou
    // a pole ve formuláři není.
    if (!ridiSeNabidkou(puvodni, nabidkyPred)) {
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
    const ESHOP_NABIDKA = new Error('eshop-nabidka');
    try {
      await sql.begin(async tx => {
        const [ted] = await tx`
          SELECT stav, vyrizuje, shop_id, shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE
        `;
        if (!ted) throw ZMIZELA;
        // Nabídky čte až pod zámkem poptávky: zápisy nabídek ho berou první taky
        // (zamkniNabidky v src/nabidky.js), takže se mezitím nezmění.
        const nabidkyTed = await tx`SELECT stav, odesila_od FROM nabidky WHERE poptavka_id = ${id}`;
        const zapsat = { ...hodnoty };
        // Vyřizujícího zapíše jen ten, kdo ho ve formuláři změnil (chceZmenit výš),
        // a jen když se liší od uloženého; historie začíná u hodnoty, kterou přepíše.
        const meniVyrizujiciho = chceZmenit && vyrizuje !== ted.vyrizuje;
        if (!meniVyrizujiciho) delete zapsat.vyrizuje;
        // Mezitím z ní vznikla objednávka nebo nabídku schválil zákazník:
        // e-shop a lhůta se už řídí objednávkou či nabídkou.
        if (ridiSeNabidkou(ted, nabidkyTed)) {
          zapsat.shop_id = ted.shop_id;
          delete zapsat.smazat_po;
        } else if (zapsat.shop_id !== ted.shop_id && nabidkyTed.some(n => n.stav === 'odeslana' || odesilaSe(n))) {
          // Mezitím odešla (nebo se právě odesílá) nabídka: zákazník ji dostal za dosavadní e-shop.
          throw ESHOP_NABIDKA;
        }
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
      });
    } catch (err) {
      if (err === ZMIZELA) return reply.code(404).send('Poptávka nenalezena');
      if (err === ESHOP_NABIDKA) return chyba('eshopNabidka');
      throw err;
    }
    // Předaná jinému člověku nebo přesunutá do cizího systému: uživatel ji
    // už nevidí, detail by mu ukázal „nenalezena“.
    if (!vidiVsechnyPoptavky(request.user) && !(await poptavkaViditelna(sql, request.user, id))) {
      request.log.info({ poptavka: id, userId: request.user.id }, 'poptávka předána mimo rozsah uživatele');
      return reply.redirect(`${CESTA}?presunuto=1`);
    }
    return reply.redirect(adresa(id, 'saved=1'));
  });

  // ── Vytvořit nabídku ─────────────────────────────────────────
  // Rozsah poptávky hlídá preHandler výš, k tomu je potřeba právo Vydané
  // nabídky. Pod zámkem poptávky odmítne zrušenou poptávku a poptávku
  // s objednávkou (src/nabidky.js, zalozNabidku). Dvojklik založí dvě
  // rozpracované nabídky; druhou jde zrušit.
  fastify.post('/ucetnictvi/poptavky/:id/vytvorit-nabidku', async (request, reply) => {
    const id = request.params.id;
    if (!smiNabidky(request.user)) {
      return reply.code(403).send('Nabídku vytvoří jen ten, kdo má přístup k Vydaným nabídkám.');
    }
    const vysledek = await zalozNabidku(sql, id, { uzivatelId: request.user.id, log: request.log });
    if (vysledek.nenalezena) return reply.code(404).send('Poptávka nenalezena');
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=nabidka-${vysledek.chyba}`) + '#navazane');
    return reply.redirect(`${CESTA_NABIDEK}/${encodeURIComponent(vysledek.id)}?upravit=1&saved=zalozena`, 303);
  });

  // ── Staré adresy karty Nabídka a Objednávka ──────────────────
  // Záložky a formuláře otevřené přes nasazení: nic nezapíšou, jen vrátí na
  // poptávku s hláškou. Náhled vede na náhled nejnovější nabídky.
  fastify.get('/ucetnictvi/poptavky/:id/nabidka/nahled', async (request, reply) => {
    const id = request.params.id;
    const [n] = await sql`
      SELECT id FROM nabidky WHERE poptavka_id = ${id} ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    return reply.redirect(n ? `${CESTA_NABIDEK}/${encodeURIComponent(n.id)}/nahled` : adresa(id), 302);
  });

  for (const stara of ['nabidka', 'nabidka/odeslat', 'objednavka']) {
    fastify.post(`/ucetnictvi/poptavky/:id/${stara}`, async (request, reply) => {
      request.log.info({ poptavka: request.params.id, adresa: stara, userId: request.user.id }, 'stará adresa nabídky na poptávce, nic se nezapsalo');
      return reply.redirect(adresa(request.params.id, 'error=presunuto') + '#navazane', 303);
    });
  }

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
  // Kontrola a mazání pod zámkem poptávky a jejích nabídek (zamkniNabidky
  // pořadí): souběžné schválení nebo odeslání počká a po smazání už nic
  // nenajde. Soubory příloh až po úspěšném zápisu.
  fastify.post('/ucetnictvi/poptavky/:id/smazat', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await sql.begin(async tx => {
      const [p] = await tx`SELECT id, cislo, shop_id, shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE`;
      if (!p) return null;
      const nabidky = await tx`SELECT id, stav, odesila_od FROM nabidky WHERE poptavka_id = ${id} ORDER BY id FOR UPDATE`;
      const prekazka = prekazkaSmazani(p, nabidky);
      if (prekazka) return { prekazka };
      const soubory = (await tx`SELECT path FROM attachments WHERE poptavka_id = ${id}`).map(x => x.path);
      // Přílohy, řádky košíku, rozpracované a uzavřené nabídky i historie jdou
      // s poptávkou (ON DELETE CASCADE).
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
