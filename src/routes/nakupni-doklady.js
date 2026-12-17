// Nákupní doklady: Vydané poptávky (Účetnictví → Poptávky → Vydané poptávky),
// Přijaté nabídky (Účetnictví → Nabídky → Přijaté nabídky) a vydané
// objednávky zboží (Účetnictví → Objednávky → Vydané objednávky, záložka
// Zboží, /ucetnictvi/vydane-objednavky/zbozi). Seznam se záložkami, založení
// z modálu, detail s úpravami tužkou, přílohy, smazání, „Vytvořit přijatou
// nabídku“ z vydané poptávky a „Vytvořit vydanou objednávku“ z přijaté
// nabídky.
//
// Jádro (druhy, parser řádků, dotazy, zámky) je v src/nakupni-doklady.js.
// Obě agendy sdílejí obsluhu, cesty jsou ale zapsané doslova (strážce i test
// katalogu je hledají v registracích).
//
// Právo na agendu hlídá strážce matice podle cesty. Každá routa s :id nese
// v config druh dokladu, který id označuje; preHandler ověří, že doklad
// toho druhu existuje, jinak 404. Id přijaté nabídky pod adresou vydaných
// poptávek je tak nenalezené, ne doklad z jiné agendy.

import { randomBytes } from 'node:crypto';
import { getDb } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { prazskeDatum, jenDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { radek, typSouboru } from '../poptavky.js';
import { addAttachment, removeAttachment, deleteAttachment } from '../attachments.js';
import { firmaVRozsahu, jeOmezeny, vidiEshop, vRozsahu } from '../rozsah-eshopu.js';
import { isAllowed } from '../access.js';
import { CESTA_NABIDEK, smiNabidky, nabidkaViditelna, nabidkaPodleCisla } from '../nabidky.js';
import {
  DRUHY_NAKUPU, MENY, LIMITY_NAKUPU, PREKAZKY_NABIDKY_Z_POPTAVKY, PREKAZKY_OBJEDNAVKY_Z_NABIDKY, PROC_NELZE_SMAZAT_NAKUP,
  konfiguraceNakupu, smiNakup, popisStavuNakupu, jePoPlatnostiNakupu, penize, mnozstvi,
  radkyNakupu, zapisRadkyNakupu, zapisUdalostNakupu, hlavickaNakupu,
  poctyZalozekNakupu, nakupPrehled, nakupDetail, nakupExistuje, zalozNakup, retezNakupu, objednavkyKNakupu,
  vytvorPrijatouNabidku, vytvorVydanouObjednavku, prekazkaSmazaniNakupu, smazNakup,
  PRAVO_PRIJATYCH_FAKTUR, PREKAZKY_FAKTURY_K_NAKUPU, fakturyKNakupu, fakturyKPrirazeni, srovnaniNakupuAFaktur,
  priradFakturuKNakupum, odeberFakturuZNakupu,
} from '../nakupni-doklady.js';
import { doplnCenyZKatalogu } from '../objednat-u-dodavatele.js';
import { prepocitejRozpad, prepocitejZbytek, rozpadNakupu } from '../rozpad-nakupu.js';
import { objednanoASkladem } from '../radky-vo.js';
import { katalogVo, maKatalogVo, radekMimoKatalog } from '../katalog-vo.js';
import { etagSortimentu, nastaveniSortimentu } from '../sortiment.js';
import { shodaEtagu } from '../katalog.js';
import { sVzhledem } from '../eshop-vzhled.js';

const VP = 'vydana_poptavka';
const PN = 'prijata_nabidka';
const VO = 'vydana_objednavka';

/** Záložka Práce stejné stránky (src/routes/vydane-objednavky.js), jen správce. */
const PRAVO_PRACE = 'ucetnictvi.vydane-objednavky';

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  nazev: 'Vyplňte předmět.',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  datum: 'Datum musí být skutečný kalendářní den.',
  mena: 'Vyberte měnu ze seznamu.',
  vyber: 'Výběr firmy, kontaktu nebo systému nemá platný tvar.',
  firma: 'Vybraná firma v CRM už není. Vyberte jinou, nebo nechte bez dodavatele.',
  system: 'Vybraný systém už neexistuje. Vyberte jiný, nebo SEIL.',
  stav: 'Tento stav nejde nastavit ručně.',
  polozky: 'Řádek musí mít kladný počet (nejvýš tři desetinná místa) a cenu nejvýš se dvěma desetinnými místy.',
  polozek: `Doklad může mít nejvýš ${LIMITY_NAKUPU.polozek} řádků.`,
  soubor: 'Vyberte aspoň jeden soubor.',
  pravoPoptavky: 'Přijatou nabídku z poptávky smí vytvořit jen ten, kdo má přístup k Vydaným poptávkám.',
  nabidka: 'Vydanou nabídku s tímto číslem nenacházíme, nebo k ní nemáte přístup. Číslo má tvar Q26-0001.',
  ...PREKAZKY_NABIDKY_Z_POPTAVKY,
  ...PREKAZKY_OBJEDNAVKY_Z_NABIDKY,
  ...PREKAZKY_FAKTURY_K_NAKUPU,
  cenyNic: 'V katalogu e-shopu jsme pro řádky bez ceny nákupní cenu nenašli (hledá se podle kódu řádku: SKU nebo kódu dodavatele).',
  bezKatalogu: 'E-shop objednávky nemá katalog v One SEIL, ceny z něj doplnit nejde.',
  zrusena: 'Zrušenou objednávku už měnit nejde.',
  mimoKatalog: 'Novou položku vyberte z katalogu e-shopu: řádek s kódem, který v katalogu není, uložit nejde. Řádky, které objednávka už měla, zůstávají.',
  dodavka: 'K objednávce už něco dorazilo (příjemka), rozpad se znovu nepřepočítává.',
};

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  zalozen: 'Založeno. Doplňte dodavatele, řádky a termín a uložte.',
  nabidka: 'Přijatá nabídka založena z poptávky. Doplňte ceny, platnost a číslo nabídky dodavatele.',
  nabidkaUz: 'K poptávce už přijatá nabídka je, otevřeli jsme ji.',
  objednavka: 'Vydaná objednávka založena z nabídky. Zkontrolujte počty a ceny, objednejte u dodavatele a přepněte stav na Objednaná.',
  objednavkaUz: 'K nabídce už vydaná objednávka je, otevřeli jsme ji.',
  zObjednavek: 'Vydaná objednávka založena z vybraných přijatých objednávek. Zkontrolujte počty a poznámku, objednejte u dodavatele a přepněte stav na Objednaná.',
  prilohy: 'Přílohy nahrány',
  priloha: 'Příloha smazána',
  faktura: 'Přijatá faktura přiřazena.',
  fakturaUz: 'Faktura už u objednávky je.',
  fakturaOdebrana: 'Přijatá faktura odebrána.',
  ceny: 'Nákupní ceny doplněny z katalogu e-shopu. Zkontrolujte je.',
  rozpad: 'Rozpad do objednávek a skladu přepočítán z navázaných přijatých objednávek.',
};

/** Fakturu k objednávce přiřadí a odebere jen ten, kdo vidí i Přijaté faktury. */
const BEZ_PRAVA_FAKTUR = 'Fakturu přiřadí jen ten, kdo má přístup k Přijatým fakturám.';
/** Id přijaté faktury z formuláře nebo adresy (generateId, starší importy). */
const VZOR_ID_FAKTURY = /^[A-Za-z0-9_.:-]{1,100}$/;

/** Druh a cesta podle adresy routy (config.druh), pro preHandler. */
function druhRouty(request) {
  return request.routeOptions?.config?.druh ?? null;
}

export default async function nakupniDokladyRoutes(fastify) {
  const sql = getDb();

  // Každá routa s :id musí v config říct, jakého druhu je doklad v :id.
  // Chybějící druh je chyba v kódu, ne v adrese: raději 500 než doklad bez
  // kontroly druhu.
  fastify.addHook('preHandler', async (request, reply) => {
    const id = request.params?.id;
    if (id === undefined) return;
    const druh = druhRouty(request);
    if (!druh) throw new Error(`Routa ${request.routeOptions?.url} nemá v config druh nákupního dokladu`);
    // Právo druhu dřív než existence: kdo agendu nevidí, nesmí z 404 a 403
    // poznat, které id existuje (z-poptavky leží pod adresou druhé agendy).
    if (!smiNakup(request.user, druh)) {
      return reply.code(403).send(`Nemáte přístup k agendě ${konfiguraceNakupu(druh).seznam}.`);
    }
    if (!(await nakupExistuje(sql, druh, id))) {
      return reply.code(404).send(`${konfiguraceNakupu(druh).nazev} nenalezena`);
    }
  });

  const adresa = (druh, id, dotaz = '') =>
    `${konfiguraceNakupu(druh).cesta}/${encodeURIComponent(id)}${dotaz ? '?' + dotaz : ''}`;

  // Omezený na e-shopy (src/rozsah-eshopu.js) vybírá jen ze svých e-shopů
  // a firem, které k nim patří; doklad bez e-shopu nezaloží.
  const systemy = (user) => sql`SELECT id, name, active FROM shops WHERE ${vRozsahu(sql, user, sql`id`)} ORDER BY id`;
  const firmyKVyberu = (user) => sql`SELECT co.id, co.name, co.ico FROM crm_companies co WHERE ${firmaVRozsahu(sql, user)} ORDER BY co.name, co.id`;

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

  /** Firma a systém z formuláře existují? Vrací null, nebo kód chyby. */
  async function overVyber(firmaId, systemId, user) {
    if (firmaId) {
      const [f] = await sql`SELECT 1 FROM crm_companies co WHERE co.id = ${firmaId} AND ${firmaVRozsahu(sql, user)}`;
      if (!f) return 'firma';
    }
    if (systemId) {
      const [s] = await sql`SELECT 1 FROM shops WHERE id = ${systemId}`;
      if (!s || !vidiEshop(user, systemId)) return 'system';
    } else if (jeOmezeny(user)) {
      return 'system';
    }
    return null;
  }

  // ── Seznam ───────────────────────────────────────────────────
  async function seznam(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const vychozi = cfg.zalozky[0][0];
    const vsechnySystemy = await systemy(request.user);
    const systemText = parametr(request.query.system);
    const system = systemText === 'seil' || vsechnySystemy.some(s => String(s.id) === systemText) ? systemText : '';
    const filtry = { q: parametr(request.query.q).slice(0, 200), system, uzivatel: request.user };
    const tab = zalozka(cfg.zalozky, parametr(request.query.tab));
    const pocty = await poctyZalozekNakupu(sql, druh, filtry);
    const strany = strankovani({
      cesta: cfg.cesta, query: request.query, celkem: pocty[tab], zachovat: ['q', 'system', 'tab'],
    });
    const [doklady, firmy, shopy] = await Promise.all([
      nakupPrehled(sql, druh, filtry, { zalozka: tab, limit: strany.naStranku, offset: strany.offset }),
      firmyKVyberu(request.user),
      // Logo e-shopu na začátku řádku vydané objednávky (doklad-logo).
      druh === VO ? sql`SELECT id, slug, name, logo_mark_url, color_primary FROM shops` : [],
    ]);
    const kodChyby = parametr(request.query.error);
    return reply.view('pages/accounting/nakup.ejs', {
      pageTitle: cfg.seznam, currentPath: cfg.cesta,
      user: request.user, cfg, doklady, filtry, tab, pocty, strany, vychozi,
      systemy: vsechnySystemy, firmy, MENY, dnes: prazskeDatum(new Date()),
      smazano: parametr(request.query.smazano) === '1',
      error: CHYBY[kodChyby] || null,
      // Přepínač Práce / Zboží nad seznamem zboží, jen kdo vidí obojí.
      pravoPrace: druh === VO && isAllowed(request.user, PRAVO_PRACE),
      eshopPodleId: druh === VO ? Object.fromEntries(shopy.map(s => [s.id, sVzhledem(s)])) : null,
      popisStavuNakupu, penize, jePoPlatnostiNakupu, konfiguraceNakupu,
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/ucetnictvi/vydane-poptavky', (request, reply) => seznam(VP, request, reply));
  fastify.get('/ucetnictvi/prijate-nabidky', (request, reply) => seznam(PN, request, reply));
  fastify.get('/ucetnictvi/vydane-objednavky/zbozi', (request, reply) => seznam(VO, request, reply));

  // ── Založení z modálu seznamu ────────────────────────────────
  // Předmět je povinný, ostatní se doplní na detailu (otevře se v úpravách).
  async function vytvorit(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const b = request.body || {};
    const chyba = kod => reply.redirect(`${cfg.cesta}?error=${kod}`);
    const nazev = radek(b.nazev);
    if (!nazev) return chyba('nazev');
    if (nazev.length > LIMITY_NAKUPU.nazev) return chyba('dlouhe');
    const firmaId = parametr(b.firma);
    const systemText = parametr(b.system);
    if ((firmaId && !/^[\w-]{1,64}$/.test(firmaId)) || (systemText && !/^\d{1,9}$/.test(systemText))) return chyba('vyber');
    const shopId = systemText ? Number(systemText) : null;
    const terminText = parametr(b.termin);
    const termin = terminText ? jenDatum(terminText) : null;
    if (terminText && !termin) return chyba('datum');
    const mena = parametr(b.mena).toUpperCase() || 'CZK';
    if (!MENY.includes(mena)) return chyba('mena');
    const kodVyberu = await overVyber(firmaId, shopId, request.user);
    if (kodVyberu) return chyba(kodVyberu);
    // Objednávka zboží pro e-shop bez vybrané firmy převezme dodavatele
    // zboží e-shopu (Nastavení → Eshopy, migrace 080), i mimo firmy
    // k výběru omezeného člověka: je to dodavatel jeho e-shopu.
    let dodavatel = firmaId || null;
    if (druh === VO && !dodavatel && shopId) {
      const [s] = await sql`SELECT dodavatel_crm_company_id FROM shops WHERE id = ${shopId}`;
      dodavatel = s?.dodavatel_crm_company_id ?? null;
    }

    const { id, cislo } = await zalozNakup(sql, druh, { nazev, firmaId: dodavatel, shopId, termin, mena }, { uzivatelId: request.user.id });
    request.log.info({ nakup: id, cislo, druh, userId: request.user.id }, 'nákupní doklad založen');
    return reply.redirect(adresa(druh, id, 'upravit=1&saved=zalozen'));
  }

  fastify.post('/ucetnictvi/vydane-poptavky/vytvorit', (request, reply) => vytvorit(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/vytvorit', (request, reply) => vytvorit(PN, request, reply));
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/vytvorit', (request, reply) => vytvorit(VO, request, reply));

  // ── Detail ───────────────────────────────────────────────────

  /**
   * Další krok řetězu za posledním dokladem (karta Navázané doklady): tlačítko
   * jen s právem cílové agendy, jinak důvod. Objednávka zatím další krok
   * nemá (přijatá faktura přijde v další etapě).
   */
  function dalsiKrok(druh, d, user, { faktur = 0 } = {}) {
    if (d.naslednik_id) return null;
    if (druh === VP) {
      const zaklad = { krok: PN, druh: DRUHY_NAKUPU[PN].nazev };
      if (!smiNakup(user, PN)) return { ...zaklad, duvod: 'Dodavatel zatím neodpověděl. Nabídku zapíše ten, kdo má přístup k Přijatým nabídkám.' };
      if (d.stav === 'zrusena') return { ...zaklad, duvod: PREKAZKY_NABIDKY_Z_POPTAVKY.zrusena };
      return {
        ...zaklad,
        duvod: 'Až dodavatel odpoví, zapište jeho nabídku. Převezme se dodavatel, systém, měna a řádky bez cen, poptávka se přepne na Zodpovězená.',
        akce: { metoda: 'post', url: `/ucetnictvi/prijate-nabidky/z-poptavky/${encodeURIComponent(d.id)}`, klic: 'vytvorit-nabidku', text: 'Vytvořit přijatou nabídku' },
      };
    }
    if (druh === PN) {
      const zaklad = { krok: VO, druh: DRUHY_NAKUPU[VO].nazev };
      if (!smiNakup(user, VO)) return { ...zaklad, duvod: 'Objednávku vystaví ten, kdo má přístup k Vydaným objednávkám zboží.' };
      if (d.stav === 'odmitnuta') return { ...zaklad, duvod: PREKAZKY_OBJEDNAVKY_Z_NABIDKY.odmitnuta };
      return {
        ...zaklad,
        duvod: 'Až nabídku přijmete, vystavte objednávku. Převezme se dodavatel, systém, měna a řádky i s cenami, nabídka Nová se přepne na Schválená.',
        akce: { metoda: 'post', url: `/ucetnictvi/vydane-objednavky/zbozi/z-nabidky/${encodeURIComponent(d.id)}`, klic: 'vytvorit-objednavku', text: 'Vytvořit vydanou objednávku' },
      };
    }
    // Objednávka: další krok je přijatá faktura dodavatele (migrace 083).
    if (druh === VO && !faktur && d.stav !== 'zrusena' && d.stav !== 'rozpracovana') {
      const zaklad = { krok: 'faktura', druh: 'Přijatá faktura' };
      if (!isAllowed(user, PRAVO_PRIJATYCH_FAKTUR)) return { ...zaklad, duvod: 'Fakturu dodavatele přiřadí ten, kdo má přístup k Přijatým fakturám.' };
      return {
        ...zaklad,
        duvod: 'Až dodavatel pošle fakturu, přiřaďte ji. Faktura tím dostane řádky objednávky a příjemka se z nich předvyplní.',
        akce: { metoda: 'get', url: '?tab=faktury#prijate-faktury', klic: 'priradit-fakturu', text: 'Přiřadit fakturu' },
      };
    }
    return null;
  }

  async function detail(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const data = await nakupDetail(sql, druh, request.params.id);
    if (!data) return reply.code(404).send(`${cfg.nazev} nenalezena`);
    const d = data.doklad;
    const [vsechnySystemy, firmy, kontakty, retez, nabidkaVidi, objednavky] = await Promise.all([
      systemy(request.user),
      firmyKVyberu(request.user),
      d.crm_company_id
        ? sql`SELECT id, first_name, last_name, email FROM crm_contacts WHERE company_id = ${d.crm_company_id} ORDER BY last_name, first_name, id`
        : [],
      retezNakupu(sql, request.user, d.id),
      d.nabidka_id && smiNabidky(request.user) ? nabidkaViditelna(sql, request.user, d.nabidka_id) : false,
      // Přijaté objednávky e-shopu, které objednávka pokrývá (expedice do skladu, migrace 082).
      druh === VO ? objednavkyKNakupu(sql, request.user, d.id) : [],
    ]);
    // Přijaté faktury k objednávce (migrace 083): přiřazené, srovnání a výběr dalších.
    const faktury = druh === VO ? await fakturyKNakupu(sql, request.user, d.id) : [];

    // Záložky (rozhodnutí majitele 16. 12. 2026): objednávka zboží pět, poptávka
    // a nabídka tři. Úpravy tužkou jen na první, ?upravit=1 ji otevře vždy.
    const zalozky = [
      { klic: 'doklad', popisek: druh === VO ? 'Objednávka' : druh === VP ? 'Poptávka' : 'Nabídka' },
      ...(druh === VO ? [
        { klic: 'objednavky', popisek: 'Přijaté objednávky', pocet: objednavky.length || null },
        { klic: 'faktury', popisek: 'Faktury', pocet: faktury.length || null },
      ] : []),
      { klic: 'prilohy', popisek: 'Přílohy', pocet: data.prilohy.length || null },
      { klic: 'historie', popisek: 'Historie' },
    ];
    const tab = rezimUprav(request.query) ? 'doklad' : zalozka(zalozky.map(z => [z.klic]), parametr(request.query.tab));

    // Rozpad řádků na přijaté objednávky a sklad (migrace 093), jen objednávka e-shopu.
    const rozpad = druh === VO && d.shop_id && tab === 'objednavky' ? await rozpadNakupu(sql, d.id) : null;
    // Objednáno a Skladem u řádků (src/radky-vo.js), jen objednávka e-shopu.
    const prehledRadku = druh === VO && tab === 'doklad' ? await objednanoASkladem(sql, d, data.polozky) : null;
    // Řádky z katalogu e-shopu (src/katalog-vo.js): editor dostane výběr místo volného textu.
    const katalogRadku = druh === VO && tab === 'doklad' && await maKatalogVo(sql, d.shop_id);
    const smiFaktury = druh === VO && isAllowed(request.user, PRAVO_PRIJATYCH_FAKTUR);
    const kandidatiFaktur = smiFaktury && d.stav !== 'zrusena' ? await fakturyKPrirazeni(sql, request.user, d) : [];
    const srovnaniFaktur = srovnaniNakupuAFaktur({
      objednavky: [{
        vidi: true, soucet: data.soucet ?? 0, mena: d.mena, cenySDph: d.ceny_s_dph,
        bezCeny: data.polozky.filter(r => r.cena_za_jednotku === null).length,
        sdilena: false,
      }],
      faktury,
    });
    retez.dalsi = dalsiKrok(druh, d, request.user, { faktur: faktury.length });
    // Tlačítko Doplnit ceny z katalogu: objednávka e-shopu s katalogem v One SEIL a řádek s kódem bez ceny.
    const [katalog] = druh === VO && d.shop_id && d.stav !== 'zrusena'
      && data.polozky.some(r => r.cena_za_jednotku === null && String(r.kod ?? '').trim())
      ? await sql`SELECT 1 FROM sortiment_eshopu WHERE shop_id = ${d.shop_id}` : [];
    // Poptávka s nabídkou je Zodpovězená, dokud nabídka existuje: stav se
    // ručně nemění. Jinak stavy z cfg.rucne a ten současný.
    const stavZamceny = druh === VP && Boolean(d.naslednik_id);
    const stavyKVyberu = cfg.stavy.filter(([k]) => cfg.rucne.includes(k) || k === d.stav);
    const kodChyby = parametr(request.query.error);
    const kodSmazani = parametr(request.query.smazatError);
    const prekazkaSmazani = prekazkaSmazaniNakupu(d, { maNaslednika: Boolean(d.naslednik_id), maFakturu: faktury.length > 0 });
    // Vydaná nabídka zákazníkovi u objednávky: odkaz jen s právem a v rozsahu poptávek.
    const nabidka = d.nabidka_id ? {
      cislo: d.nabidka_cislo, url: nabidkaVidi ? `${CESTA_NABIDEK}/${encodeURIComponent(d.nabidka_id)}` : null,
    } : null;

    return reply.view('pages/accounting/nakup-detail.ejs', {
      pageTitle: `${cfg.nazev} ${d.cislo}`, currentPath: cfg.cesta,
      user: request.user, cfg, ...data, systemy: vsechnySystemy, firmy, kontakty, MENY,
      stavZamceny, stavyKVyberu, retez, nabidka, objednavky, faktury, smiFaktury, kandidatiFaktur, srovnaniFaktur,
      cenyZKatalogu: Boolean(katalog), rozpad, prehledRadku, katalogRadku, zalozky, tab,
      // Dorazilo k faktuře (src/dodavka-nakupu.js): zboží e-shopu, právo skladu.
      smiDodavku: druh === VO && Boolean(d.shop_id) && d.stav !== 'zrusena' && request.user.can('obchod.sklad'),
      predchozi: d.predchozi_id ? { cislo: d.predchozi_cislo, stav: d.predchozi_stav, druh: d.predchozi_druh } : null,
      prekazkaSmazani: prekazkaSmazani ? PROC_NELZE_SMAZAT_NAKUP[prekazkaSmazani] : null,
      chybaSmazani: PROC_NELZE_SMAZAT_NAKUP[kodSmazani] || null,
      poPlatnosti: jePoPlatnostiNakupu(d),
      popisStavuNakupu, penize, mnozstvi,
      ulozeno: ULOZENO[parametr(request.query.saved)] || null,
      error: CHYBY[kodChyby] || null,
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/ucetnictvi/vydane-poptavky/:id', { config: { druh: VP } }, (request, reply) => detail(VP, request, reply));
  fastify.get('/ucetnictvi/prijate-nabidky/:id', { config: { druh: PN } }, (request, reply) => detail(PN, request, reply));
  fastify.get('/ucetnictvi/vydane-objednavky/zbozi/:id', { config: { druh: VO } }, (request, reply) => detail(VO, request, reply));

  // Katalog e-shopu objednávky pro výběr řádků v editoru (src/katalog-vo.js).
  // Strážce hlídá právo zboží a rozsah objednávky (:id). Načítá ho skript
  // editoru (views/includes/radky-nakupu.ejs), prohlížeč ho drží podle ETagu
  // verze sortimentu. Položka je [kód, název, SKU], SKU jen když se liší.
  fastify.get('/ucetnictvi/vydane-objednavky/zbozi/:id/katalog', { config: { druh: VO } }, async (request, reply) => {
    const [d] = await sql`SELECT shop_id FROM nakupni_doklady WHERE id = ${request.params.id}`;
    const s = d?.shop_id ? await nastaveniSortimentu(sql, d.shop_id) : null;
    const nenalezen = () => reply.code(404).send({ error: 'E-shop objednávky nemá katalog v One SEIL.' });
    if (!s) return nenalezen();
    const etag = etagSortimentu(d.shop_id, s.verze, 'vo');
    reply.header('Cache-Control', 'private, no-cache').header('ETag', etag);
    if (shodaEtagu(request.headers['if-none-match'], etag)) return reply.code(304).send();
    const k = await katalogVo(sql, d.shop_id);
    if (!k) return nenalezen();
    return { polozky: k.polozky.map((p) => (p.sku ? [p.kod, p.nazev, p.sku] : [p.kod, p.nazev])) };
  });

  // ── Uložení (hlavička a řádky naráz) ─────────────────────────
  // Jeden režim úprav pro celý doklad. Doklad jde upravit v každém stavu
  // (evidence, nic se z něj neposílá). Stav: poptávka s nabídkou zůstává
  // Zodpovězená, jinak jen ruční stavy druhu nebo ten současný.
  async function ulozit(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const id = request.params.id;
    const b = request.body || {};
    const chyba = kod => reply.redirect(adresa(druh, id, `error=${kod}&upravit=1`));

    const radky = radkyNakupu(b, { sCenami: cfg.sCenami });
    if (radky.chyba) return chyba(radky.chyba);

    const vysledek = await sql.begin(async tx => {
      const [d] = await tx`SELECT * FROM nakupni_doklady WHERE id = ${id} AND druh = ${druh} FOR UPDATE`;
      if (!d) return { nenalezen: true };
      const hlavicka = hlavickaNakupu(b, druh, { puvodniMena: d.mena });
      if (hlavicka.chyba) return { chyba: hlavicka.chyba };
      const h = hlavicka.data;

      // Poptávka zamčená výš: nabídka k ní vzniká jen pod jejím zámkem.
      const [nabidka] = druh === VP ? await tx`SELECT 1 FROM nakupni_doklady WHERE predchozi_id = ${d.id}` : [null];
      let stav = h.stav || d.stav;
      if (nabidka) stav = d.stav;
      else if (stav !== d.stav && !cfg.rucne.includes(stav)) return { chyba: 'stav' };

      if (h.firma && h.firma !== d.crm_company_id) {
        const [f] = await tx`SELECT 1 FROM crm_companies co WHERE co.id = ${h.firma} AND ${firmaVRozsahu(tx, request.user)}`;
        if (!f) return { chyba: 'firma' };
      }
      if (h.system !== null && h.system !== d.shop_id) {
        const [s] = await tx`SELECT 1 FROM shops WHERE id = ${h.system}`;
        if (!s || !vidiEshop(request.user, h.system)) return { chyba: 'system' };
      }
      // Omezený doklad nepřesune mimo svůj rozsah ani do SEIL bez e-shopu.
      if (!vidiEshop(request.user, h.system)) return { chyba: 'system' };
      // Objednávka zboží e-shopu s katalogem: nový řádek jen z katalogu (src/katalog-vo.js),
      // řádky, které doklad už měl, projdou i mimo něj. Před zápisem: chyba nic nezmění.
      if (druh === VO) {
        const katalog = await katalogVo(tx, h.system);
        if (katalog) {
          const puvodni = await tx`SELECT nazev, kod FROM nakupni_doklady_polozky WHERE doklad_id = ${d.id}`;
          if (radekMimoKatalog(radky.polozky, { katalog, puvodni })) return { chyba: 'mimoKatalog' };
        }
      }
      // Kontakt beze změny zůstane i z jiné firmy (starší vazba), pokud se
      // nezměnila firma. Nový kontakt musí patřit vybrané firmě. Bez firmy
      // není ani kontakt.
      let kontakt = h.kontakt;
      if (!h.firma) kontakt = null;
      else if (kontakt && !(kontakt === d.crm_contact_id && h.firma === d.crm_company_id)) {
        const [k] = await tx`SELECT 1 FROM crm_contacts WHERE id = ${kontakt} AND company_id = ${h.firma}`;
        if (!k) kontakt = null;
      }

      // Vydaná nabídka zákazníkovi (jen objednávka): pole nese číslo. Beze
      // změny zůstane vazba i na nabídku, kterou uživatel nevidí; nové číslo
      // musí patřit nabídce, kterou vidí.
      let nabidkaId;
      if (druh === VO) {
        const [puvodni] = d.nabidka_id ? await tx`SELECT cislo FROM nabidky WHERE id = ${d.nabidka_id}` : [null];
        if (!h.nabidka) nabidkaId = null;
        else if (puvodni && h.nabidka === puvodni.cislo.toUpperCase()) nabidkaId = d.nabidka_id;
        else {
          nabidkaId = await nabidkaPodleCisla(tx, request.user, h.nabidka);
          if (!nabidkaId) return { chyba: 'nabidka' };
        }
      }

      await tx`
        UPDATE nakupni_doklady SET ${tx({
          nazev: h.nazev, datum: h.datum, [cfg.termin]: h[cfg.termin], mena: h.mena, text: h.text, poznamka: h.poznamka,
          ...(cfg.sCenami ? { cislo_dodavatele: h.cislo_dodavatele, ceny_s_dph: h.ceny_s_dph } : {}),
          ...(druh === VO ? { nabidka_id: nabidkaId } : {}),
          crm_company_id: h.firma, crm_contact_id: kontakt, shop_id: h.system, stav,
          modified_by: request.user.id,
        })}, modified_at = NOW()
         WHERE id = ${d.id}
      `;
      await zapisRadkyNakupu(tx, d.id, radky.polozky);
      // Rozpad visí na kódu řádku: zmizelý řádek ho ztratí, změněný počet přepočítá zbytek do skladu.
      if (druh === VO) await prepocitejZbytek(tx, d.id);
      if (stav !== d.stav) {
        await zapisUdalostNakupu(tx, d.id, 'stav', `${popisStavuNakupu(druh, d.stav)} → ${popisStavuNakupu(druh, stav)}`,
          { z: d.stav, na: stav }, request.user.id);
      }
      if (druh === VO && nabidkaId !== d.nabidka_id) {
        await zapisUdalostNakupu(tx, d.id, 'navazani', nabidkaId ? `Vydaná nabídka ${h.nabidka}` : 'Vazba na vydanou nabídku zrušena',
          { nabidkaId, z: d.nabidka_id }, request.user.id);
      }
      return { ok: true };
    });
    if (vysledek.nenalezen) return reply.code(404).send(`${cfg.nazev} nenalezena`);
    if (vysledek.chyba) return chyba(vysledek.chyba);
    return reply.redirect(adresa(druh, id, 'saved=1'));
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id', { config: { druh: VP } }, (request, reply) => ulozit(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id', { config: { druh: PN } }, (request, reply) => ulozit(PN, request, reply));
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id', { config: { druh: VO } }, (request, reply) => ulozit(VO, request, reply));

  // ── Přílohy ──────────────────────────────────────────────────
  // Soubor pod náhodným jménem: ceník dodavatele se nesmí dát uhodnout,
  // i když ho vydává jen /doklady/priloha s kontrolou práva.
  async function nahratPrilohy(druh, request, reply) {
    const id = request.params.id;
    const { soubory } = await nactiFormular(request);
    if (!soubory.length) return reply.redirect(adresa(druh, id, 'tab=prilohy&error=soubor'));
    let ulozeno = 0;
    for (const s of soubory) {
      try {
        await addAttachment(sql, 'nakupni_doklad', id, {
          ...s, baseName: `nakup-${randomBytes(8).toString('hex')}`,
          uploadedBy: request.user.id, archive: false, log: request.log,
        });
        ulozeno++;
      } catch (err) {
        request.log.error({ err, nakup: id }, 'přílohu nákupního dokladu se nepodařilo uložit');
      }
    }
    if (ulozeno) {
      await zapisUdalostNakupu(sql, id, 'priloha', ulozeno === 1 ? 'Nahrána příloha' : `Nahráno příloh: ${ulozeno}`,
        { pocet: ulozeno }, request.user.id);
    }
    return reply.redirect(adresa(druh, id, 'tab=prilohy&saved=prilohy'));
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id/prilohy', { config: { druh: VP } }, (request, reply) => nahratPrilohy(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id/prilohy', { config: { druh: PN } }, (request, reply) => nahratPrilohy(PN, request, reply));
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/prilohy', { config: { druh: VO } }, (request, reply) => nahratPrilohy(VO, request, reply));

  async function smazatPrilohu(druh, request, reply) {
    const id = request.params.id;
    const pid = Number(request.params.pid);
    if (!Number.isInteger(pid) || pid <= 0) return reply.code(400).send('Neplatné ID přílohy.');
    const [priloha] = await sql`SELECT id, original_name FROM attachments WHERE id = ${pid} AND nakupni_doklad_id = ${id}`;
    if (!priloha) return reply.code(404).send('Příloha nenalezena');
    await removeAttachment(sql, pid);
    await zapisUdalostNakupu(sql, id, 'priloha', `Smazána příloha ${priloha.original_name}`, { prilohaId: pid }, request.user.id);
    request.log.info({ nakup: id, prilohaId: pid, userId: request.user.id }, 'příloha nákupního dokladu smazána');
    return reply.redirect(adresa(druh, id, 'tab=prilohy&saved=priloha'));
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id/prilohy/:pid/smazat', { config: { druh: VP } }, (request, reply) => smazatPrilohu(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id/prilohy/:pid/smazat', { config: { druh: PN } }, (request, reply) => smazatPrilohu(PN, request, reply));
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/prilohy/:pid/smazat', { config: { druh: VO } }, (request, reply) => smazatPrilohu(VO, request, reply));

  // ── Smazání ──────────────────────────────────────────────────
  // Poptávka jen bez nabídky, nabídka jen ve stavu Nová (poptávka se pak
  // vrátí na Odeslanou). Soubory příloh až po úspěšném zápisu.
  async function smazat(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const id = request.params.id;
    const v = await smazNakup(sql, druh, id, { uzivatelId: request.user.id });
    if (!v) return reply.code(404).send(`${cfg.nazev} nenalezena`);
    if (v.prekazka) return reply.redirect(adresa(druh, id, `tab=historie&smazatError=${v.prekazka}`) + '#smazani');
    for (const cesta of v.soubory) await deleteAttachment(cesta);
    request.log.info({ nakup: id, cislo: v.d.cislo, druh, priloh: v.priloh, userId: request.user.id }, 'nákupní doklad smazán');
    return reply.redirect(`${cfg.cesta}?smazano=1`);
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id/smazat', { config: { druh: VP } }, (request, reply) => smazat(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id/smazat', { config: { druh: PN } }, (request, reply) => smazat(PN, request, reply));
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/smazat', { config: { druh: VO } }, (request, reply) => smazat(VO, request, reply));

  // ── Přijaté faktury k objednávce (migrace 083) ───────────────
  // Strážce hlídá právo zboží a rozsah objednávky (:id). Fakturu routa
  // ověří sama: právo na Přijaté faktury a její e-shop v rozsahu.
  async function fakturaKPrirazeni(request, hodnota) {
    const fid = parametr(hodnota);
    if (!VZOR_ID_FAKTURY.test(fid)) return null;
    const [i] = await sql`SELECT id, shop_id FROM accounting_invoices WHERE id = ${fid} AND type = 'received'`;
    return i && vidiEshop(request.user, i.shop_id) ? i : null;
  }

  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/faktury', { config: { druh: VO } }, async (request, reply) => {
    const id = request.params.id;
    if (!isAllowed(request.user, PRAVO_PRIJATYCH_FAKTUR)) return reply.code(403).send(BEZ_PRAVA_FAKTUR);
    if (!parametr(request.body?.faktura)) return reply.redirect(adresa(VO, id, 'tab=faktury&error=vyberFaktury'));
    const faktura = await fakturaKPrirazeni(request, request.body?.faktura);
    if (!faktura) return reply.redirect(adresa(VO, id, 'tab=faktury&error=fakturaNenalezena'));
    const v = await priradFakturuKNakupum(sql, { invoiceId: faktura.id, dokladIds: [id], uzivatelId: request.user.id });
    if (v.chyba) return reply.redirect(adresa(VO, id, `tab=faktury&error=${v.chyba}`));
    if (v.prirazeno) request.log.info({ nakup: id, faktura: faktura.id, userId: request.user.id }, 'přijatá faktura přiřazena k vydané objednávce');
    return reply.redirect(adresa(VO, id, v.prirazeno ? 'tab=faktury&saved=faktura' : 'tab=faktury&saved=fakturaUz'));
  });

  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/faktury/:fid/odebrat', { config: { druh: VO } }, async (request, reply) => {
    const id = request.params.id;
    if (!isAllowed(request.user, PRAVO_PRIJATYCH_FAKTUR)) return reply.code(403).send(BEZ_PRAVA_FAKTUR);
    const faktura = await fakturaKPrirazeni(request, request.params.fid);
    if (!faktura) return reply.code(404).send('Přijatá faktura nenalezena');
    const v = await odeberFakturuZNakupu(sql, { invoiceId: faktura.id, dokladId: id, uzivatelId: request.user.id });
    if (!v) return reply.code(404).send(`${DRUHY_NAKUPU[VO].nazev} nenalezena`);
    if (v.odebrano) request.log.info({ nakup: id, faktura: faktura.id, userId: request.user.id }, 'přijatá faktura odebrána z vydané objednávky');
    return reply.redirect(adresa(VO, id, 'tab=faktury&saved=fakturaOdebrana'));
  });

  // ── Nákupní ceny z katalogu e-shopu (src/objednat-u-dodavatele.js) ──
  // Řádkům bez ceny doplní nákupní cenu varianty se stejným kódem (SKU nebo
  // kód dodavatele). Strážce hlídá právo zboží a rozsah objednávky (:id).
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/ceny-z-katalogu', { config: { druh: VO } }, async (request, reply) => {
    const id = request.params.id;
    const v = await doplnCenyZKatalogu(sql, { dokladId: id, uzivatelId: request.user.id });
    if (!v) return reply.code(404).send(`${DRUHY_NAKUPU[VO].nazev} nenalezena`);
    if (v.chyba) return reply.redirect(adresa(VO, id, `error=${v.chyba}`));
    if (!v.doplneno) return reply.redirect(adresa(VO, id, 'error=cenyNic'));
    request.log.info({ nakup: id, doplneno: v.doplneno, userId: request.user.id }, 'nákupní ceny doplněny z katalogu');
    return reply.redirect(adresa(VO, id, 'saved=ceny'));
  });

  // Rozpad řádků na přijaté objednávky a zbytek do skladu znovu z navázaných
  // objednávek (src/rozpad-nakupu.js), dokud k objednávce nic nedorazilo.
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/:id/rozpad', { config: { druh: VO } }, async (request, reply) => {
    const id = request.params.id;
    const v = await prepocitejRozpad(sql, { dokladId: id, uzivatelId: request.user.id });
    if (!v) return reply.code(404).send(`${DRUHY_NAKUPU[VO].nazev} nenalezena`);
    if (v.chyba) return reply.redirect(adresa(VO, id, `tab=objednavky&error=${v.chyba}`) + '#rozpad');
    request.log.info({ nakup: id, radku: v.radku, userId: request.user.id }, 'rozpad vydané objednávky přepočítán');
    return reply.redirect(adresa(VO, id, 'tab=objednavky&saved=rozpad') + '#rozpad');
  });

  // ── Vytvořit přijatou nabídku z vydané poptávky ──────────────
  // Pod adresou přijatých nabídek: strážce hlídá právo Přijaté nabídky. Routa
  // poptávku čte a zamyká, proto navíc chce právo Vydané poptávky. :id je
  // id poptávky (config druh), preHandler ji ověří.
  fastify.post('/ucetnictvi/prijate-nabidky/z-poptavky/:id', { config: { druh: VP } }, async (request, reply) => {
    const poptavkaId = request.params.id;
    if (!smiNakup(request.user, VP)) return reply.code(403).send(CHYBY.pravoPoptavky);
    const v = await vytvorPrijatouNabidku(sql, poptavkaId, { uzivatelId: request.user.id });
    if (v.nenalezena) return reply.code(404).send(`${DRUHY_NAKUPU[VP].nazev} nenalezena`);
    if (v.chyba) return reply.redirect(adresa(VP, poptavkaId, `error=${v.chyba}`) + '#navazane');
    if (!v.existovala) request.log.info({ nakup: v.id, cislo: v.cislo, poptavka: poptavkaId, userId: request.user.id }, 'přijatá nabídka z poptávky');
    return reply.redirect(adresa(PN, v.id, v.existovala ? 'saved=nabidkaUz' : 'upravit=1&saved=nabidka'));
  });

  // ── Vytvořit vydanou objednávku z přijaté nabídky ────────────
  // Pod adresou objednávek zboží: strážce hlídá právo zboží. Routa nabídku
  // čte a zamyká, proto navíc chce právo Přijaté nabídky. :id je id
  // nabídky (config druh), preHandler ji ověří.
  fastify.post('/ucetnictvi/vydane-objednavky/zbozi/z-nabidky/:id', { config: { druh: PN } }, async (request, reply) => {
    const nabidkaId = request.params.id;
    if (!smiNakup(request.user, VO)) return reply.code(403).send(`Nemáte přístup k agendě ${DRUHY_NAKUPU[VO].seznam}.`);
    const v = await vytvorVydanouObjednavku(sql, nabidkaId, { uzivatelId: request.user.id });
    if (v.nenalezena) return reply.code(404).send(`${DRUHY_NAKUPU[PN].nazev} nenalezena`);
    if (v.chyba) return reply.redirect(adresa(PN, nabidkaId, `error=${v.chyba}`) + '#navazane');
    if (!v.existovala) request.log.info({ nakup: v.id, cislo: v.cislo, nabidka: nabidkaId, userId: request.user.id }, 'vydaná objednávka z nabídky');
    return reply.redirect(adresa(VO, v.id, v.existovala ? 'saved=objednavkaUz' : 'upravit=1&saved=objednavka'));
  });
}
