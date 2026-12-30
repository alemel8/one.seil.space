import crypto from 'node:crypto';
import { getDb, generateId } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { jenDatum } from '../prazsky-cas.js';
import { dalsiCisloRady, nahledRady, renderSeriesNumber, rokVPraze } from '../series-format.js';
import { invalidateBrandCache, shopBrand } from '../brand.js';
import { ESHOP_S_VLASTNIM_API, hashKlice, otiskKlice, vygenerujKlic } from '../eshop-klice.js';
import { behySyncu, nactiZdroje, nastavMarketingEshopu, tajemstviZdroje, ulozZdroj, ZdrojError } from '../marketing/zdroje.js';
import { maKlic } from '../marketing/tajemstvi.js';
import { FeedNastaveniError, nactiFeedy, ulozFeed } from '../marketing/feedy.js';
import { isConfigured as maGoogleServiceAccount, serviceAccountEmail } from '../google-auth.js';
import { citelnaChyba, idSlozky } from '../gdrive.js';
import { adresaNavratu, adresaPrihlaseni, maKlienta, novyStav, odvolej, vymenKod, zahodToken } from '../gdrive-zapis.js';
import { nahratBrzy } from '../gdrive-nahravani.js';
import { isConfigured as maSchranku, nastaveni as nastaveniSchranky } from '../schranka-dokladu.js';
import { zalozka } from '../zalozky.js';
import { DNY_EXPEDICE, kadenceEshopu, kadenceZFormulare, popisKadence, pristiExpedice, zalozObjednavkuZExpedice } from '../expedice.js';
import { DRUHY_NAKUPU, smiNakup } from '../nakupni-doklady.js';
import {
  lideProPoptavky, nastaveniPoptavek, normalizujDomeny, normalizujOdkazPletarek, platnyEmail, prevedPoptavkySystemu,
  ZAMEK_SYSTEMU_POPTAVEK,
} from '../poptavky.js';
import { adresaAplikace } from '../email.js';
import { maEmail } from '../pletarky-otazky.js';
import { zkratkaPohody } from './invoices.js';
import { CATEGORIES as KATEGORIE_UCTENEK } from './receipts.js';

// Toneráček (ESHOP_S_VLASTNIM_API) jede přes /api/toneracek a jeho klíč pro
// /api/eshop otevře jen katalog pro web (src/eshop-klice.js).

/**
 * Záložky detailu e-shopu (?tab=). Jediný seznam klíčů i popisků – šablona
 * dostává totéž pole, aby se nerozešly. Neznámý klíč (i pole z ?tab=a&tab=b)
 * padá na první záložku.
 */
// Klíč, popisek a id upravitelného formuláře – tužka v hlavičce se ukáže
// jen u záložek, které formulář záznamu mají (src/upravy.js).
const ZALOZKY_ESHOPU = [
  ['zakladni',     'Základní informace', 'formZakladni'],
  ['identita',     'Identita e-mailů',   'formIdentita'],
  ['rady',         'Číselné řady',       'formRady'],
  ['napojeni',     'Napojení e-shopu',   null],
  ['expedice',     'Expedice do skladu', 'formExpedice'],
  ['poptavky',     'Poptávky',           'formPoptavky'],
  ['marketing',    'Marketing',          'formMarketing'],
  ['healthchecky', 'Healthchecky',       null],
];

/** Záložky Nastavení firmy: klíč, popisek, id formuláře. Každá má vlastní POST, který píše jen své sloupce. */
const ZALOZKY_FIRMY = [
  ['zakladni',  'Základní údaje',    'formFirmaZakladni'],
  ['fakturace', 'Banka a fakturace', 'formFirmaFakturace'],
  ['rady',      'Číselné řady',      'formRady'],
  ['pohoda',    'Export do POHODY',  'formFirmaPohoda'],
  ['disk',      'Google Disk',       'formFirmaDisk'],
];
const CHYBY_RAD = {
  __proto__: null,
  'rada-nazev': 'Řada se neuložila: vyplňte název.',
  'rada-format': 'Řada se neuložila: formát musí obsahovat pořadí (N), například 21YYNNNN. Povolená jsou písmena, číslice a znaky - / . _, nejvýš 30 znaků.',
  'rada-poradi': 'Řada se neuložila: příští pořadí musí být celé číslo od 1 výš.',
  'rada-obsazena': 'Řada se neuložila: příští číslo už má existující doklad. Zadejte vyšší pořadí.',
};
const CHYBY_FIRMY = {
  __proto__: null,
  nazev: 'Název firmy je povinný.',
  ...CHYBY_RAD,
  'google-klient': 'Chybí klient OAuth: nastavte GOOGLE_OAUTH_CLIENT_ID a GOOGLE_OAUTH_CLIENT_SECRET (postup v docs/todo-google-disk.md).',
  'google-klic': 'Chybí MARKETING_SECRETS_KEY, bez něj se přihlášení Googlu nedá bezpečně uložit.',
  'google-stav': 'Přihlášení Googlu se nedá ověřit (vypršelo nebo bylo otevřené v jiném okně). Zkuste Připojit Google účet znovu.',
  'google-zamitnuto': 'Přihlášení Googlu bylo zrušeno, účet se nepřipojil.',
  'google-chyba': 'Google účet se nepodařilo připojit. Podrobnosti jsou v logu serveru, zkuste to znovu.',
  'google-disk': 'Google nepovolil přístup k Disku. Při přihlášení nechte zaškrtnutý přístup ke Google Disku.',
  'google-token': 'Google nevrátil obnovovací token. Odeberte One SEIL na myaccount.google.com/permissions a připojte účet znovu.',
};
const textFirmy = (hodnota) => String(hodnota ?? '').trim();

const zapnuto = (v) => v === '1' || v === 'on';
const cisloDo = (nejvys) => (v) => (/^\d{1,3}$/.test(String(v).trim()) && Number(v) <= nejvys ? Number(v) : null);
/** Jedna e-mailová adresa malými písmeny, nebo '' (nevyplněná); neplatná dá null. */
const emailNeboNic = (v) => {
  const email = String(v ?? '').trim().toLowerCase();
  return !email || maEmail(email) ? email : null;
};
/** Práce pletařek v záložce Poptávky: [pole i sloupec, převod hodnoty z formuláře (null = neplatná), kód chyby]. */
const POLE_PLETAREK = [
  ['pletarky_odkaz',  normalizujOdkazPletarek,        'poptavky-odkaz'],
  ['prirazka_prace',  cisloDo(500),                   'poptavky-prirazka'],
  ['zakazek_bez_ico', cisloDo(50),                    'poptavky-bez-ico'],
  ['podminky_odkaz',  normalizujOdkazPletarek,        'poptavky-podminky'],
  ['nabidka_priloha', normalizujOdkazPletarek,        'poptavky-priloha'],
  ['stitek_v_emailu', (v) => [v].flat().some(zapnuto), null],
  // Odměny pletařkám (migrace 117). Zkratky pro POHODU neplatnou hodnotu nemají, jen se zkrátí.
  ['penezenka_odkaz',    normalizujOdkazPletarek,     'poptavky-penezenka'],
  ['faktury_email',      emailNeboNic,                'poptavky-faktury'],
  ['odmeny_predkontace', zkratkaPohody,               null],
  ['odmeny_cleneni_dph', zkratkaPohody,               null],
];

/** Předkontace účtenek (migrace 122): pole formuláře pro kategorii a agendu POHODY. */
const AGENDY_UCTENEK = ['zavazek', 'pokladna'];
const poleUctenek = (kategorie, agenda) => `uctenky_${agenda}_${kategorie}`;

/**
 * Doklady, jejichž čísla řada přiděluje. Objednávky se nekontrolují, čísla mají
 * v shop_orders. Řada dobropisů (migrace 100) se hlídá i proti opravným dokladům
 * převzatým z POHODY, které jsou vydanými fakturami s číslem RR04….
 */
const DOKLAD_RADY = { __proto__: null, faktura: ['issued'], zalohova_faktura: ['proforma'], dobropis: ['dobropis', 'issued'] };
const DRUHY_RAD = ['faktura', 'zalohova_faktura', 'objednavka'];
const ZNAKY_FORMATU = /^[A-Za-z0-9/._-]{1,30}$/;
// Objednávka smí mít jen náhodné číslo (YYMMXXXX), doklad musí mít pořadí, ať řada nemá díry.
const platnyFormat = (format, druh) => ZNAKY_FORMATU.test(format) && (druh === 'objednavka' ? /[NX]/ : /N/).test(format);
const cislePoradi = (hodnota) => {
  const text = String(hodnota ?? '').trim();
  return /^[0-9]{1,9}$/.test(text) && Number(text) >= 1 ? Number(text) : null;
};

export default async function settingsRoutes(fastify) {
  const sql = getDb();

  // Pouze admin
  fastify.addHook('preHandler', async (request, reply) => {
    if (!request.user?.is_admin) return reply.code(403).send('Přístup odepřen – pouze administrátor');
  });

  // ── Nastavení firmy ──────────────────────────────────────────

  fastify.get('/nastaveni/firma', async (request, reply) => {
    const [company] = await sql`SELECT * FROM company_settings LIMIT 1`;
    const firma = company || {};
    const tab = zalozka(ZALOZKY_FIRMY, request.query.tab);
    return reply.view('pages/settings/company.ejs', {
      pageTitle: 'Nastavení firmy', currentPath: '/nastaveni/firma',
      user: request.user, company: firma,
      KATEGORIE_UCTENEK, poleUctenek,
      tab, zalozky: ZALOZKY_FIRMY, rady: tab === 'rady' ? await nactiRady(null) : [],
      saved: request.query.saved === '1',
      error: CHYBY_FIRMY[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
      // Jen z databáze: kontrola při Uložit načítá tuhle adresu s limitem 5 s, živé volání Disku sem nepatří.
      serviceAccount: serviceAccountEmail(),
      chybaKontroly: citelnaChyba(firma.gdrive_posledni_chyba),
      zapisNaDisk: {
        klient: maKlienta(),
        klic: maKlic(),
        pripojeno: Boolean(firma.gdrive_oauth_token_enc),
        email: firma.gdrive_oauth_email || '',
        od: firma.gdrive_nahravat_od || null,
        chyba: firma.gdrive_zapis_chyba || '',
        navrat: adresaNavratu(),
      },
      schranka: {
        nastavena: maSchranku(),
        ucet: nastaveniSchranky().user,
        kontrola: firma.schranka_posledni_kontrola || null,
        chyba: firma.schranka_posledni_chyba || '',
      },
    }, { layout: 'layouts/base.ejs' });
  });

  /**
   * Zapíše sloupce jedné záložky, ostatních se nedotkne. Prázdná tabulka dostane
   * řádek s prázdnou poznámkou na faktuře: výchozí hodnota sloupce je věta
   * „Nejsme plátci DPH.“, která by se bez vědomí správce tiskla na faktury.
   */
  async function ulozFirmu(hodnoty) {
    const [radek] = await sql`SELECT id FROM company_settings LIMIT 1`;
    const id = radek?.id ?? (await sql`INSERT INTO company_settings (invoice_note) VALUES ('') RETURNING id`)[0].id;
    await sql`UPDATE company_settings SET ${sql(hodnoty)}, updated_at = NOW() WHERE id = ${id}`;
  }

  /** Text z formuláře; chybějící pole nesmí sloupec tiše vyprázdnit (zkrácené tělo, cizí formulář). */
  const neuplne = (b, pole) => pole.some(k => b[k] === undefined);

  fastify.post('/nastaveni/firma/zakladni', async (request, reply) => {
    const b = request.body || {};
    const pole = ['name', 'ico', 'dic', 'address', 'city', 'zip', 'country', 'phone', 'email'];
    if (neuplne(b, pole)) return reply.code(400).send('Neúplný formulář');
    if (!textFirmy(b.name)) return reply.redirect('/nastaveni/firma?tab=zakladni&error=nazev&upravit=1');
    await ulozFirmu(Object.fromEntries(pole.map(k => [k, textFirmy(b[k])])));
    return reply.redirect('/nastaveni/firma?tab=zakladni&saved=1');
  });

  fastify.post('/nastaveni/firma/fakturace', async (request, reply) => {
    const b = request.body || {};
    const pole = ['bank_account', 'bank_name', 'iban', 'swift', 'invoice_note'];
    if (neuplne(b, pole)) return reply.code(400).send('Neúplný formulář');
    await ulozFirmu({
      ...Object.fromEntries(pole.map(k => [k, textFirmy(b[k])])),
      vat_payer: b.vat_payer === 'on' || b.vat_payer === '1',
    });
    return reply.redirect('/nastaveni/firma?tab=fakturace&saved=1');
  });

  fastify.post('/nastaveni/firma/pohoda', async (request, reply) => {
    const b = request.body || {};
    const pole = ['pohoda_cash_account', 'pohoda_predkontace', 'pohoda_predkontace_prijate', 'pohoda_predkontace_vydane', 'pohoda_predkontace_zalohy'];
    if (neuplne(b, [...pole, ...KATEGORIE_UCTENEK.flatMap(k => AGENDY_UCTENEK.map(a => poleUctenek(k, a)))])) return reply.code(400).send('Neúplný formulář');
    // Jen vyplněné zkratky: { PHM: { zavazek, pokladna } }, prázdná kategorie se neuloží.
    const uctenky = KATEGORIE_UCTENEK
      .map(k => [k, Object.fromEntries(AGENDY_UCTENEK.map(a => [a, textFirmy(b[poleUctenek(k, a)])]).filter(([, zkratka]) => zkratka))])
      .filter(([, agendy]) => Object.keys(agendy).length);
    await ulozFirmu({
      ...Object.fromEntries(pole.map(k => [k, textFirmy(b[k])])),
      pohoda_cash_account: textFirmy(b.pohoda_cash_account) || 'Pokladna',
      pohoda_predkontace_uctenek: sql.json(Object.fromEntries(uctenky)),
      pohoda_vymereni_dph: b.pohoda_vymereni_dph === '1',
    });
    return reply.redirect('/nastaveni/firma?tab=pohoda&saved=1');
  });

  fastify.post('/nastaveni/firma/disk', async (request, reply) => {
    const b = request.body || {};
    if (neuplne(b, ['gdrive_root_folder_id'])) return reply.code(400).send('Neúplný formulář');
    const id = idSlozky(b.gdrive_root_folder_id);
    const [firma] = await sql`SELECT gdrive_root_folder_id FROM company_settings LIMIT 1`;
    // Chyba poslední kontroly patří k předchozí složce, k nové by jen mátla.
    await ulozFirmu({ gdrive_root_folder_id: id, ...(firma?.gdrive_root_folder_id === id ? {} : { gdrive_posledni_chyba: '' }) });
    return reply.redirect('/nastaveni/firma?tab=disk&saved=1');
  });

  // ── Zápis na Google Disk: připojení Google účtu (src/gdrive-zapis.js) ──

  const chybaDisku = (klic) => `/nastaveni/firma?tab=disk&error=${klic}`;

  fastify.get('/nastaveni/firma/disk/google/pripojit', async (request, reply) => {
    if (!maKlienta()) return reply.redirect(chybaDisku('google-klient'));
    if (!maKlic()) return reply.redirect(chybaDisku('google-klic'));
    const stav = novyStav();
    request.session.googleDiskStav = stav;
    // Uložit výslovně: za proxy je spojení http a kvůli COOKIE_SECURE se relace na
    // konci požadavku sama neuloží, návrat by pak vždy skončil chybou google-stav.
    await request.session.save();
    return reply.redirect(adresaPrihlaseni(stav));
  });

  fastify.get('/nastaveni/firma/disk/google/navrat', async (request, reply) => {
    const { code, state, error } = request.query || {};
    const ocekavany = request.session.googleDiskStav;
    request.session.googleDiskStav = undefined;
    await request.session.save(); // stav platí jen na jedno použití
    const shodaStavu = typeof state === 'string' && typeof ocekavany === 'string' && state.length === ocekavany.length
      && crypto.timingSafeEqual(Buffer.from(state), Buffer.from(ocekavany));
    if (!shodaStavu) return reply.redirect(chybaDisku('google-stav'));
    if (error) return reply.redirect(chybaDisku(error === 'access_denied' ? 'google-zamitnuto' : 'google-chyba'));
    if (!code) return reply.redirect(chybaDisku('google-chyba'));

    let pripojeni;
    try {
      pripojeni = await vymenKod(code);
    } catch (err) {
      fastify.log.warn({ err }, 'Připojení Google účtu pro zápis na Disk selhalo');
      const klic = /přístup k Disku/.test(err.message) ? 'google-disk' : /obnovovací token/.test(err.message) ? 'google-token' : 'google-chyba';
      return reply.redirect(chybaDisku(klic));
    }
    const [firma] = await sql`SELECT gdrive_nahravat_od FROM company_settings LIMIT 1`;
    await ulozFirmu({
      gdrive_oauth_token_enc: pripojeni.tokenEnc,
      gdrive_oauth_email: pripojeni.email,
      gdrive_zapis_chyba: '',
      // Po znovupřipojení se nahrají i faktury z doby, kdy přihlášení neplatilo.
      ...(firma?.gdrive_nahravat_od ? {} : { gdrive_nahravat_od: new Date() }),
    });
    nahratBrzy(fastify.log);
    return reply.redirect('/nastaveni/firma?tab=disk&saved=1');
  });

  fastify.post('/nastaveni/firma/disk/google/odpojit', async (request, reply) => {
    const [firma] = await sql`SELECT gdrive_oauth_token_enc FROM company_settings LIMIT 1`;
    if (firma?.gdrive_oauth_token_enc) await odvolej(firma.gdrive_oauth_token_enc);
    zahodToken();
    await ulozFirmu({ gdrive_oauth_token_enc: '', gdrive_oauth_email: '', gdrive_zapis_chyba: '' });
    return reply.redirect('/nastaveni/firma?tab=disk&saved=1');
  });

  // ── Číselné řady ─────────────────────────────────────────────

  //
  // Řady SEIL (shop_id IS NULL) se nastavují v Nastavení firmy, řady e-shopu v jeho
  // detailu. Oba okruhy sdílejí routy níž: adresa určuje, kterých řad se POST smí
  // dotknout, a přístupy z matice platí stejně jako pro zbytek té stránky.

  /** Řady jednoho okruhu s náhledem příštího čísla. */
  async function nactiRady(shopId) {
    const rady = await sql`
      SELECT * FROM invoice_number_series
      WHERE ${shopId === null ? sql`shop_id IS NULL` : sql`shop_id = ${shopId}`}
      ORDER BY active DESC, entity_type, name, id
    `;
    return rady.map(r => ({ ...r, ...nahledRady(r) }));
  }

  fastify.get('/nastaveni/ciselne-rady', async (request, reply) => reply.redirect('/nastaveni/firma?tab=rady'));

  for (const zaklad of ['/nastaveni/firma/rady', '/nastaveni/eshopy/:id/rady']) {
    const okruh = (request) => {
      // Nesmyslné id je 0, žádná řada: adresa e-shopu nesmí spadnout do okruhu SEIL.
      const shopId = request.params.id === undefined ? null : parseInt(request.params.id, 10) || 0;
      return { shopId, adresa: shopId === null ? '/nastaveni/firma?tab=rady' : `/nastaveni/eshopy/${shopId}?tab=rady` };
    };

    fastify.post(`${zaklad}/vytvorit`, async (request, reply) => {
      const { shopId, adresa } = okruh(request);
      if (shopId !== null) {
        const [shop] = await sql`SELECT id FROM shops WHERE id = ${shopId}`;
        if (!shop) return reply.code(404).send('Eshop nenalezen');
      }
      const b = request.body || {};
      const nazev = textFirmy(b.name);
      const format = textFirmy(b.format);
      // SEIL fakturuje mimo objednávky, zálohové faktury a objednávky vznikají jen v e-shopu.
      const druh = shopId !== null && DRUHY_RAD.includes(b.entity_type) ? b.entity_type : 'faktura';
      const poradi = cislePoradi(b.dalsi);
      if (!nazev) return reply.redirect(`${adresa}&error=rada-nazev`);
      if (!platnyFormat(format, druh)) return reply.redirect(`${adresa}&error=rada-format`);
      if (!poradi) return reply.redirect(`${adresa}&error=rada-poradi`);
      await sql`
        INSERT INTO invoice_number_series
          (name, prefix, format, current_number, start_number, padding, shop_id, entity_type, active, rok_citace)
        VALUES (${nazev}, '', ${format}, ${poradi - 1}, 1, 4, ${shopId}, ${druh}, TRUE, ${rokVPraze()})
      `;
      return reply.redirect(`${adresa}&saved=1`);
    });

    // Řady z formuláře v jedné transakci: buď se uloží všechny, nebo žádná.
    fastify.post(`${zaklad}/ulozit`, async (request, reply) => {
      const { shopId, adresa } = okruh(request);
      const b = request.body || {};
      const chyba = (kod) => reply.redirect(`${adresa}&error=${kod}&upravit=1`);
      const zmeny = [];
      for (const rada of await nactiRady(shopId)) {
        // Řada založená až po otevření formuláře v těle není, ta se nemění.
        if (b[`name_${rada.id}`] === undefined) continue;
        const nazev = textFirmy(b[`name_${rada.id}`]);
        const format = textFirmy(b[`format_${rada.id}`]);
        if (!nazev) return chyba('rada-nazev');
        // Starší řada bez formátu (prefix, rok, počet číslic) ho mít nemusí.
        if ((format || rada.format) && !platnyFormat(format, rada.entity_type)) return chyba('rada-format');

        // Řada bez pořadí v čísle (YYMMXXXX) pole nemá, čítač se u ní nemění.
        const zadane = b[`dalsi_${rada.id}`];
        const poradi = zadane === undefined ? rada.poradi : cislePoradi(zadane);
        if (!poradi) return chyba('rada-poradi');
        const noveCislo = poradi !== rada.poradi;
        const novyFormat = format !== (rada.format || '');

        // Otevřený formulář nesmí vrátit čítač, který mezitím posunula nová faktura,
        // proto se kontroluje i tichý návrat k dřívějšímu pořadí.
        const typDokladu = DOKLAD_RADY[rada.entity_type];
        if ((noveCislo || novyFormat) && typDokladu) {
          const cislo = renderSeriesNumber({ ...rada, format: format || null, current_number: poradi });
          const [obsazeno] = await sql`SELECT id FROM accounting_invoices WHERE type = ANY(${typDokladu}) AND number = ${cislo} LIMIT 1`;
          if (obsazeno) return chyba('rada-obsazena');
        }
        zmeny.push({
          id: rada.id,
          hodnoty: {
            name: nazev, format: format || null,
            ...(noveCislo ? { current_number: poradi - 1, rok_citace: rokVPraze() } : {}),
          },
        });
      }
      await sql.begin(async tx => {
        for (const { id, hodnoty } of zmeny) await tx`UPDATE invoice_number_series SET ${tx(hodnoty)} WHERE id = ${id}`;
      });
      return reply.redirect(`${adresa}&saved=1`);
    });

    fastify.post(`${zaklad}/:radaId/aktivni`, async (request, reply) => {
      const { shopId, adresa } = okruh(request);
      await sql`
        UPDATE invoice_number_series SET active = ${request.body?.aktivni === '1'}
        WHERE id = ${parseInt(request.params.radaId, 10) || 0}
          AND ${shopId === null ? sql`shop_id IS NULL` : sql`shop_id = ${shopId}`}
      `;
      return reply.redirect(`${adresa}&saved=1`);
    });
  }

  // ── Eshopy ────────────────────────────────────────────────────
  //
  // Klíče se vydávají jen v detailu e-shopu (záložka „Napojení e-shopu“, tabulka
  // eshop_api_keys). Starší klíče z api_keys otevíraly /api/v1 a s ním všechny
  // kontakty v CRM; nikdo to API nepoužíval, 26. 10. 2026 zmizelo i s nimi.
  // Tabulka api_keys v databázi zůstala (nic se nemaže), kód ji už nečte.

  fastify.get('/nastaveni/eshopy', async (request, reply) => {
    const shops = await sql`
      SELECT s.*, COUNT(k.id) FILTER (WHERE k.active)::int AS key_count
      FROM shops s
      LEFT JOIN eshop_api_keys k ON k.shop_id = s.id
      GROUP BY s.id ORDER BY s.name
    `;
    return reply.view('pages/settings/shops.ejs', {
      pageTitle: 'Eshopy', currentPath: '/nastaveni/eshopy',
      user: request.user, shops, eshopSVlastnimApi: ESHOP_S_VLASTNIM_API,
      saved: request.query.saved === '1', error: request.query.error || null,
    }, { layout: 'layouts/base.ejs' });
  });

  // Slug je identifikátor v adresách (?eshop=) i v API a vypisuje se do
  // šablon – hlídá se serverově stejně jako klientský pattern v shops.ejs
  // (ten jde obejít): malá písmena, číslice, pomlčky.
  const SLUG_ESHOPU = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Jen http(s) a bez znaků, které by rozbily HTML: hodnota jde do odkazů i do e-mailů.
const URL_ESHOPU = /^https?:\/\/[^\s<>"']+$/;
const BARVA_ESHOPU = /^#[0-9a-fA-F]{3,8}$/;

  fastify.post('/nastaveni/eshopy/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const name = String(b.name || '').trim();
    const slug = String(b.slug || '').trim().toLowerCase();
    if (!name || !SLUG_ESHOPU.test(slug)) return reply.redirect('/nastaveni/eshopy?error=missing');
    const url = String(b.url || '').trim();
    if (url && !URL_ESHOPU.test(url)) return reply.redirect('/nastaveni/eshopy?error=url');
    await sql`
      INSERT INTO shops (slug, name, url, active)
      VALUES (${slug}, ${name}, ${url}, TRUE)
      ON CONFLICT (slug) DO NOTHING
    `;
    return reply.redirect('/nastaveni/eshopy?saved=1');
  });


  // ── Detail eshopu (healthcheck + alerty) ──────────────────────

  /**
   * Detail e-shopu. Vykresluje ho i POST, který vydává klíč nebo tajemství –
   * ty se ukážou jednou přímo v odpovědi. Přesměrování s klíčem v URL
   * (?newKey=…) by ho zapsalo do logu požadavků i do historie prohlížeče.
   */
  async function vykresliDetail(request, reply, shopId, extra = {}) {
    const [shop] = await sql`SELECT * FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');

    // Načítá se jen otevřená záložka (vzor detailu člena v people.js);
    // ostatní klíče dostane šablona prázdné, aby EJS nepadalo na
    // nedefinované proměnné. `extra.tab` dávají přímo renderující POSTy
    // (nový klíč, tajemství, ověření), které nemají query string.
    const tab = zalozka(ZALOZKY_ESHOPU, extra.tab ?? request.query.tab);
    const data = { checks: [], channels: [], rules: [], eshopKlice: [], expedice: [], kadence: null, marketingZdroje: [], marketingBehy: [], marketingFeedy: [], rady: [],
      poptavkyNastaveni: null, adresaFormulare: '', firmyDodavatele: [], dodavatelZbozi: null, cestaObjednavekZbozi: null, vyrobniKroky: false };

    // Dodavatel zboží (migrace 080): firma z CRM pro vydané objednávky zboží.
    if (tab === 'zakladni') data.firmyDodavatele = await sql`SELECT id, name, ico FROM crm_companies ORDER BY name, id`;

    if (tab === 'healthchecky') {
      [data.checks, data.channels, data.rules] = await Promise.all([
        sql`
          SELECT h.*, r.ok, r.status_code, r.latency_ms, r.checked_at, r.error
          FROM healthchecks h
          LEFT JOIN LATERAL (
            SELECT ok, status_code, latency_ms, checked_at, error
            FROM healthcheck_results WHERE check_id = h.id ORDER BY checked_at DESC LIMIT 1
          ) r ON TRUE
          WHERE h.shop_id = ${shop.id} ORDER BY h.name
        `,
        sql`SELECT * FROM notification_channels ORDER BY name`,
        sql`
          SELECT r.*, c.name AS channel_name FROM notification_rules r
          LEFT JOIN notification_channels c ON r.channel_id = c.id
          WHERE r.event_type = 'app_down' ORDER BY r.id
        `,
      ]);
    }
    if (tab === 'rady') data.rady = await nactiRady(shop.id);
    if (tab === 'napojeni') {
      data.eshopKlice = (await sql`
        SELECT k.id, k.label, k.active, k.created_at, k.last_used_at, k.revoked_at, k.key_hash,
               TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS vytvoril
        FROM eshop_api_keys k LEFT JOIN users u ON u.id = k.created_by
        WHERE k.shop_id = ${shop.id}
        ORDER BY k.active DESC, k.created_at DESC
      `).map(({ key_hash, ...k }) => ({ ...k, otisk: otiskKlice(key_hash) }));
    }
    if (tab === 'expedice') {
      // Vydaná objednávka dodavateli k běhu (migrace 082, src/expedice.js).
      data.expedice = await sql`
        SELECT w.*, n.id AS objednavka_id, n.cislo AS objednavka_cislo
          FROM warehouse_dispatches w
          LEFT JOIN nakupni_doklady n ON n.warehouse_dispatch_id = w.id
         WHERE w.shop_id = ${shop.id}
         ORDER BY w.started_at DESC LIMIT 5
      `;
      const [dodavatel] = shop.dodavatel_crm_company_id
        ? await sql`SELECT name FROM crm_companies WHERE id = ${shop.dodavatel_crm_company_id}`
        : [];
      data.dodavatelZbozi = dodavatel?.name ?? null;
      data.cestaObjednavekZbozi = smiNakup(request.user, 'vydana_objednavka') ? DRUHY_NAKUPU.vydana_objednavka.cesta : null;
      const kadence = kadenceEshopu(shop);
      data.kadence = { ...kadence, popis: popisKadence(kadence), pristi: pristiExpedice(kadence), DNY: DNY_EXPEDICE };
      // E-shop se zakázkami na míru má u balíku po zaplacení výjimku (src/na-miru.js).
      data.vyrobniKroky = (await nastaveniPoptavek(sql, shop.id)).vyrobni_kroky;
    }
    if (tab === 'poptavky') {
      // Bez řádku v shop_poptavky platí výchozí hodnoty; klíč formuláře je
      // veřejný (stojí v action na webu), proto se ukazuje celý.
      data.poptavkyNastaveni = await nastaveniPoptavek(sql, shop.id);
      const klic = data.poptavkyNastaveni.formular_klic;
      data.adresaFormulare = klic ? `${adresaAplikace()}/api/formular/${klic}` : '';
      // Kdo poptávky systému vyřizuje: stejný výběr jako u poptávky (src/poptavky.js).
      data.lidePoptavek = await lideProPoptavky(sql, data.poptavkyNastaveni.vyrizuje);
      data.prevedenoPoptavek = /^\d{1,6}$/.test(String(request.query.prevedeno ?? '')) ? Number(request.query.prevedeno) : null;
    }
    if (tab === 'marketing') {
      // Napojení platforem a poslední běhy nočního stahování
      // (src/marketing/zdroje.js). Tokeny se neukazují, jen otisk.
      [data.marketingZdroje, data.marketingBehy, data.marketingFeedy] = await Promise.all([
        nactiZdroje(sql, shop.id), behySyncu(sql, shop.id, 5), nactiFeedy(sql, shop),
      ]);
    }

    if (extra.novyEshopKlic || extra.novyWebhookSecret) {
      reply.header('Cache-Control', 'no-store');
    }

    const toneracek = shop.slug === ESHOP_S_VLASTNIM_API;

    return reply.view('pages/settings/shop-detail.ejs', {
      pageTitle: shop.name, currentPath: '/nastaveni/eshopy',
      user: request.user, shop, tab, zalozky: ZALOZKY_ESHOPU, ...data,
      // Bez těchhle tajemství expedice objednávky jen zadrží – ať to admin
      // vidí tady, a ne až v pushi o zadržených objednávkách. Tajemství pro
      // podání balíku bere Toneráček jen z prostředí a ostatní e-shopy jen
      // vlastní (webhookSecretEshopu v expedice.js).
      maPacketaHeslo: Boolean(process.env.PACKETA_API_PASSWORD),
      maWebhookSecret: toneracek ? Boolean(process.env.SHOP_WEBHOOK_SECRET) : Boolean(shop.webhook_secret),
      tajemstviZProstredi: toneracek,
      otiskWebhookSecret: !toneracek && shop.webhook_secret ? otiskKlice(hashKlice(shop.webhook_secret)) : '',
      klicJenKatalog: toneracek,
      novyEshopKlic: extra.novyEshopKlic || null,
      novyWebhookSecret: extra.novyWebhookSecret || null,
      serviceAccountEmail: serviceAccountEmail(),
      maGoogleSa: maGoogleServiceAccount(),
      maSecretsKey: maKlic(),
      overeni: extra.overeni || null,
      saved: request.query.saved === '1',
      novyKlicFormulare: request.query.klic === 'novy',
      error: extra.error || request.query.error || null,
      chybaRad: CHYBY_RAD[request.query.error] || null,
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/nastaveni/eshopy/:id', async (request, reply) => {
    return vykresliDetail(request, reply, request.params.id);
  });

  // ── Základní informace e-shopu ────────────────────────────────
  //
  // Název, URL a stav. Slug se nemění: je to identifikátor v adresách
  // (?eshop=<slug>) i v API – pod jiným slugem by vznikl jiný e-shop, proto
  // se z těla ani nečte. Toneráček se vypnout nedá: jeho API klíč z prostředí
  // stav nečte, ale expedice a noční stahování ano – vypnutí by ho rozpůlilo.

  fastify.post('/nastaveni/eshopy/:id/zakladni', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const b = request.body || {};

    const name = String(b.name || '').trim();
    if (!name) return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=zakladni&error=zakladni-nazev&upravit=1`);

    // Dodavatel zboží (migrace 080). Formulář bez pole (stará stránka) ho nechá.
    const dodavatelPoslan = Object.hasOwn(b, 'dodavatel');
    const dodavatel = String(b.dodavatel ?? '').trim();
    if (dodavatel) {
      const [f] = /^[\w-]{1,64}$/.test(dodavatel) ? await sql`SELECT 1 FROM crm_companies WHERE id = ${dodavatel}` : [];
      if (!f) return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=zakladni&error=zakladni-dodavatel&upravit=1`);
    }

    const url = String(b.url || '').trim();
    if (url && !URL_ESHOPU.test(url)) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=zakladni&error=zakladni-url&upravit=1`);
    }

    const [shop] = await sql`SELECT id, slug, active FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');
    const active = shop.slug === ESHOP_S_VLASTNIM_API
      ? shop.active
      : (b.active === '1' || b.active === 'on');

    await sql`
      UPDATE shops SET name = ${name}, url = ${url}, active = ${active},
             dodavatel_crm_company_id = ${dodavatelPoslan ? (dodavatel || null) : sql`dodavatel_crm_company_id`}
       WHERE id = ${shopId}`;
    invalidateBrandCache(shopId); // brand.js drží name i url 60 s
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=zakladni&saved=1`);
  });

  // ── Klíče pro /api/eshop ─────────────────────────────────────
  //
  // Jediné místo, kde se klíče vydávají (starší api_keys a /api/v1 jsou pryč,
  // viz přehled eshopů výš). V databázi zůstane jen otisk, klíč se ukáže
  // jednou v odpovědi na tenhle POST.

  fastify.post('/nastaveni/eshopy/:id/eshop-klic/vytvorit', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const [shop] = await sql`SELECT id, slug FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');
    const label = String(request.body?.label || '').trim().slice(0, 100);
    const { klic, hash, otisk } = vygenerujKlic();
    await sql`
      INSERT INTO eshop_api_keys (shop_id, key_hash, label, active, created_by)
      VALUES (${shopId}, ${hash}, ${label}, TRUE, ${request.user.id})
    `;
    request.log.info({ shopId, otisk }, 'Vydán klíč pro /api/eshop');
    return vykresliDetail(request, reply, shopId, { novyEshopKlic: { klic, otisk, label }, tab: 'napojeni' });
  });

  fastify.post('/nastaveni/eshopy/:id/eshop-klic/:keyId/zrusit', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    // Zneplatní se hned: API klíč ověřuje při každém požadavku, nic necachuje.
    await sql`
      UPDATE eshop_api_keys SET active = FALSE, revoked_at = COALESCE(revoked_at, NOW())
      WHERE id = ${parseInt(request.params.keyId, 10) || 0} AND shop_id = ${shopId}
    `;
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=napojeni&saved=1`);
  });

  // ── Tajemství pro podání balíku (One SEIL → e-shop) ───────────
  //
  // Hlavička x-webhook-secret u POST {url e-shopu}/api/orders/podat-balik.
  // Každý e-shop kromě Toneráčku má vlastní; bez něj se jeho balík nepodá –
  // globální SHOP_WEBHOOK_SECRET je tajemství Toneráčku a jinam se neposílá.
  // Hodnota se v administraci neukazuje, jen otisk – ať jde porovnat
  // s WEBHOOK_SECRET v e-shopu, aniž by ležela v HTML.

  fastify.post('/nastaveni/eshopy/:id/webhook-secret', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const [shop] = await sql`SELECT id, slug FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');

    // Toneráček jede jen na SHOP_WEBHOOK_SECRET z prostředí, stejně jako jeho
    // API klíč. Dřív tu šlo jedním kliknutím nastavit mu vlastní tajemství,
    // které e-shop Toneráčku nezná – podání balíku by pak vracelo 401
    // a převody by se vyřizovaly bez zásilky.
    if (shop.slug === ESHOP_S_VLASTNIM_API) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=napojeni&error=webhook-secret-toneracek`);
    }

    const akce = String(request.body?.akce || '');
    if (akce === 'vymazat') {
      await sql`UPDATE shops SET webhook_secret = '' WHERE id = ${shopId}`;
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=napojeni&saved=1`);
    }
    if (akce === 'vygenerovat') {
      const secret = crypto.randomBytes(32).toString('hex');
      await sql`UPDATE shops SET webhook_secret = ${secret} WHERE id = ${shopId}`;
      return vykresliDetail(request, reply, shopId, { novyWebhookSecret: secret, tab: 'napojeni' });
    }

    const secret = String(request.body?.webhook_secret || '').trim();
    // Krátké nebo s mezerou je skoro jistě chyba při kopírování; tajemství
    // se navíc posílá v hlavičce, kde mezera nemá co dělat.
    if (secret.length < 32 || /\s/.test(secret)) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=napojeni&error=webhook-secret`);
    }
    await sql`UPDATE shops SET webhook_secret = ${secret} WHERE id = ${shopId}`;
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=napojeni&saved=1`);
  });

  // ── Identita e-mailů e-shopu ─────────────────────────────────
  //
  // Odesílatel, barvy a kontakty pro zákaznické e-maily. Do migrace 030 to
  // byly konstanty v kódu, takže druhý e-shop by posílal svá storna jako
  // Toneráček.

  fastify.post('/nastaveni/eshopy/:id/identita', async (request, reply) => {
    const b = request.body || {};
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');

    const from = (b.email_from_address || '').trim().toLowerCase();
    // Stejná podmínka hlídá i CHECK constraint v migraci 030 – tohle jen
    // vrátí srozumitelnou chybu místo pádu na databázi.
    if (from.endsWith('@seil.cz')) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=identita&error=firemni-adresa&upravit=1`);
    }
    // Barvy jdou do style= zákaznických e-mailů neescapované (src/email-templates.js).
    const barvy = [b.color_primary, b.color_primary_dark, b.color_primary_light, b.color_on_primary_soft];
    if (barvy.some(v => (v || '').trim() && !BARVA_ESHOPU.test((v || '').trim()))) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=identita&error=identita-barva&upravit=1`);
    }

    // Potvrzení přijaté platby (migrace 094, src/potvrzeni-platby.js): okamžik
    // zapnutí se zapíše jen při přepnutí z vypnuto na zapnuto, potvrzení pak
    // jde jen k platbám zapsaným potom. Uložení beze změny ho neposune.
    // Nezaškrtnutý přepínač se neposílá: formulář bez skrytého
    // ma_potvrzeni_platby (otevřený před nasazením) přepínač nechá.
    const potvrzeniPlatby = b.ma_potvrzeni_platby === '1'
      ? b.potvrzeni_platby === '1' || b.potvrzeni_platby === 'on'
      : null;

    await sql`
      UPDATE shops SET
        email_from_name       = ${(b.email_from_name       ||'').trim()},
        email_from_address    = ${from},
        email_reply_to        = ${(b.email_reply_to        ||'').trim()},
        support_email         = ${(b.support_email         ||'').trim()},
        support_phone         = ${(b.support_phone         ||'').trim()},
        support_phone_link    = ${(b.support_phone_link    ||'').trim()},
        tagline               = ${(b.tagline               ||'').trim()},
        claim                 = ${(b.claim                 ||'').trim()},
        logo_mark_url         = ${(b.logo_mark_url         ||'').trim()},
        logo_wordmark_url     = ${(b.logo_wordmark_url     ||'').trim()},
        color_primary         = ${(b.color_primary         ||'').trim()},
        color_primary_dark    = ${(b.color_primary_dark    ||'').trim()},
        color_primary_light   = ${(b.color_primary_light   ||'').trim()},
        color_on_primary_soft = ${(b.color_on_primary_soft ||'').trim()},
        -- Stránka /odhlaseni na webu (migrace 089): bez ní marketingové e-maily neodejdou.
        odhlaseni_na_webu     = ${b.odhlaseni_na_webu === '1' || b.odhlaseni_na_webu === 'on'},
        potvrzeni_platby      = COALESCE(${potvrzeniPlatby}::boolean, potvrzeni_platby),
        potvrzeni_platby_od   = CASE WHEN ${potvrzeniPlatby}::boolean AND NOT potvrzeni_platby THEN NOW() ELSE potvrzeni_platby_od END
      WHERE id = ${shopId}
    `;
    invalidateBrandCache(shopId);
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=identita&saved=1`);
  });

  // ── Expedice do skladu ───────────────────────────────────────
  //
  // Prázdná adresa znamená vypnuto – po nasazení tedy automat mlčí, dokud si
  // ho někdo vědomě nezapne. `warehouse_dispatch_since` chrání první ráno:
  // starší objednávky vyřídil sklad ručně a nemá je dostat znovu.
  //
  // Kadence (dny a čas, migrace 056): žádný zaškrtnutý den = automat neposílá,
  // expedice jen ručně. Skryté `kadence=1` odliší „nic nezaškrtnuto“ od
  // formuláře, který dny vůbec neposlal – ten kadenci nechá, jak byla.

  fastify.post('/nastaveni/eshopy/:id/expedice', async (request, reply) => {
    const b = request.body || {};
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');

    const email = (b.warehouse_email || '').trim().toLowerCase();
    if (email && !email.includes('@')) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&error=sklad-email&upravit=1`);
    }

    const bcc = (b.warehouse_email_bcc || '').trim().toLowerCase();
    if (bcc && !bcc.includes('@')) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&error=sklad-kopie&upravit=1`);
    }

    const since = (b.warehouse_dispatch_since || '').trim();
    if (since && !jenDatum(since)) { // jenDatum odmítne i 30. 2., postgres.js by ho přetočil na březen
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&error=sklad-datum&upravit=1`);
    }

    const kadence = b.kadence === '1'
      ? kadenceZFormulare({ dny: b.warehouse_dispatch_days, cas: b.warehouse_dispatch_time })
      : undefined;
    if (kadence === null) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&error=sklad-cas&upravit=1`);
    }

    // Objednávka u dodavatele (migrace 082) jen z formuláře s kadencí:
    // nezaškrtnutý přepínač se neposílá, starý formulář ho nechá.
    const objednavka = b.kadence === '1' ? ['1', 'on'].includes(b.expedice_objednavka) : null;
    // Balík po zaplacení převodem (migrace 095, src/balik-po-zaplaceni.js)
    // stejně; nezávisí na e-mailu skladu (e-shop bez skladu balí sám).
    // Zapnutí zapíše okamžik: automat bere jen platby přijaté od té chvíle.
    const balik = b.kadence === '1' ? ['1', 'on'].includes(b.balik_po_zaplaceni) : null;

    await sql`
      UPDATE shops SET
        expedice_objednavka = COALESCE(${objednavka}::boolean, expedice_objednavka),
        balik_po_zaplaceni_od = CASE WHEN ${balik}::boolean AND (NOT balik_po_zaplaceni OR balik_po_zaplaceni_od IS NULL)
                                     THEN NOW() ELSE balik_po_zaplaceni_od END,
        balik_po_zaplaceni = COALESCE(${balik}::boolean, balik_po_zaplaceni),
        warehouse_email = ${email},
        warehouse_email_bcc = ${bcc},
        warehouse_dispatch_since = COALESCE(${since || null}::date, warehouse_dispatch_since),
        warehouse_dispatch_days = COALESCE(${kadence ? sql`${kadence.dny}::smallint[]` : null}, warehouse_dispatch_days),
        warehouse_dispatch_time = COALESCE(${kadence?.cas ?? null}::time, warehouse_dispatch_time)
      WHERE id = ${shopId}
    `;
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&saved=1`);
  });

  // Záložní založení vydané objednávky k odeslanému běhu, když po odeslání
  // nevznikla (zalozObjednavkuZExpedice chybu jen zaloguje a pošle push).
  // Jedna na běh, takže opakovaný klik vrátí tutéž. Chce i právo na
  // objednávky zboží: zakládá doklad s cenami dodavatele.
  fastify.post('/nastaveni/eshopy/:id/expedice/:beh/objednavka', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    const behId = parseInt(request.params.beh, 10);
    if (!shopId || !behId) return reply.code(400).send('Neplatný běh');
    if (!smiNakup(request.user, 'vydana_objednavka')) {
      return reply.code(403).send(`Nemáte přístup k agendě ${DRUHY_NAKUPU.vydana_objednavka.seznam}.`);
    }
    const [beh] = await sql`SELECT id FROM warehouse_dispatches WHERE id = ${behId} AND shop_id = ${shopId}`;
    if (!beh) return reply.code(404).send('Běh expedice nenalezen');
    const v = await zalozObjednavkuZExpedice(sql, request.log, beh.id, { push: false });
    if (!['zalozena', 'existuje'].includes(v.stav)) {
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&error=objednavka-nevznikla`);
    }
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=expedice&saved=1`);
  });

  // ── Poptávky: kdo je vyřizuje, výrobní kroky, uchování a veřejný formulář ─
  //
  // Řádek shop_poptavky (migrace 058) vzniká prvním uložením, do té doby
  // platí výchozí hodnoty (src/poptavky.js). Formulář záznamu klíč nikdy
  // nepíše: vydává ho samostatný POST níž, nebo se vygeneruje sám při
  // zapnutí formuláře, když ještě není. Zapnout jde jen s aspoň jednou
  // povolenou doménou a e-mailem, kam One SEIL poptávku pošle.
  //
  // Člověk systému (migrace 061) dostává nové poptávky systému jako
  // Vyřizuje a vidí všechny poptávky systému. Při výměně převezme nový jeho
  // poptávky systému i ty, které nikdo nevyřizuje (prevedPoptavkySystemu),
  // v téže transakci jako uložení.

  fastify.post('/nastaveni/eshopy/:id/poptavky', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const b = request.body || {};
    const chyba = (kod) => reply.redirect(`/nastaveni/eshopy/${shopId}?tab=poptavky&error=${kod}&upravit=1`);

    const [shop] = await sql`SELECT id, url FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');

    const mesicu = Number(String(b.uchovani_mesicu ?? '').trim());
    if (!Number.isInteger(mesicu) || mesicu < 1 || mesicu > 120) return chyba('poptavky-uchovani');

    const domeny = normalizujDomeny(b.povolene_domeny);
    if (domeny === null) return chyba('poptavky-domeny');

    const email = String(b.email_upozorneni ?? '').trim().toLowerCase();
    if (email && !platnyEmail(email)) return chyba('poptavky-email');

    const aktivni = zapnuto(b.formular_aktivni);
    if (aktivni && (!domeny.length || !email)) return chyba('poptavky-formular');
    // Automatické rozesílání pletařkám jen s výrobními kroky: jejich vypnutí
    // vypne i poptávky pletařek (src/pletarky-rozeslani.js).
    const vyrobniKroky = zapnuto(b.vyrobni_kroky);
    const pletarkyAutomaticky = vyrobniKroky && zapnuto(b.pletarky_automaticky);
    // Balík pletařce a odpis skladu taky jen s výrobními kroky (pletařky má
    // jen e-shop s nimi); vypnutím se doručení pletařce přestane nabízet.
    const zakazkyZNabidky = vyrobniKroky && zapnuto(b.zakazky_z_nabidky);
    // Pole k práci pletařek má formulář jen s výrobními kroky. Když některé v těle
    // chybí (bez nich nebo stránka otevřená přes nasazení), uložené zůstane.
    const prace = {};
    for (const [pole, prevod, kod] of POLE_PLETAREK) {
      if (!Object.hasOwn(b, pole)) continue;
      prace[pole] = prevod(b[pole], { web: shop.url });
      if (prace[pole] === null) return chyba(kod);
    }

    const novyKlic = crypto.randomBytes(18).toString('base64url');
    const neplatnyClovek = new Error('poptavky-vyrizuje');
    let prevedeno;
    try {
      prevedeno = await sql.begin(async tx => {
        // Výhradní zámek systému: dvě souběžná uložení by převáděla poptávky každé
        // od jiného „původního“ člověka a založení poptávky (sdílený zámek
        // v vyrizujiciSystemu, src/poptavky.js) by se s výměnou minulo. Zámek
        // nestojí na řádku, takže drží i při prvním uložení, kdy řádek ještě není.
        await tx`SELECT pg_advisory_xact_lock(${ZAMEK_SYSTEMU_POPTAVEK}::int, ${shopId}::int)`;
        const [puvodni] = await tx`SELECT vyrizuje FROM shop_poptavky WHERE shop_id = ${shopId} FOR UPDATE`;
        const z = puvodni?.vyrizuje ?? null;
        // Vybrat jde jen z nabídky výběru (aktivní s právem Přijaté poptávky), nebo nechat toho, kdo je tu teď.
        const kdo = String(b.vyrizuje ?? '').trim();
        let na = null;
        if (kdo) {
          const u = (await lideProPoptavky(tx, z)).find(x => x.public_id === kdo);
          if (!u) throw neplatnyClovek;
          na = u.id;
        }

        await tx`
          INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky, zakazky_z_nabidky, uchovani_mesicu,
                                     formular_aktivni, formular_klic, povolene_domeny, email_upozorneni, vyrizuje, modified_at)
          VALUES (${shopId}, ${vyrobniKroky}, ${pletarkyAutomaticky}, ${zakazkyZNabidky}, ${mesicu},
                  ${aktivni}, ${aktivni ? novyKlic : null}, ${domeny}, ${email}, ${na}, NOW())
          ON CONFLICT (shop_id) DO UPDATE SET
            vyrobni_kroky    = EXCLUDED.vyrobni_kroky,
            pletarky_automaticky = EXCLUDED.pletarky_automaticky,
            zakazky_z_nabidky = EXCLUDED.zakazky_z_nabidky,
            uchovani_mesicu  = EXCLUDED.uchovani_mesicu,
            formular_aktivni = EXCLUDED.formular_aktivni,
            formular_klic    = COALESCE(shop_poptavky.formular_klic, EXCLUDED.formular_klic),
            povolene_domeny  = EXCLUDED.povolene_domeny,
            email_upozorneni = EXCLUDED.email_upozorneni,
            vyrizuje         = EXCLUDED.vyrizuje,
            modified_at      = NOW()
        `;
        if (Object.keys(prace).length) await tx`UPDATE shop_poptavky SET ${tx(prace)} WHERE shop_id = ${shopId}`;
        const pocet = await prevedPoptavkySystemu(tx, { shopId, z, na, uzivatelId: request.user?.id ?? null });
        return { pocet, zmena: z !== na };
      });
    } catch (err) {
      if (err === neplatnyClovek) return chyba('poptavky-vyrizuje');
      throw err;
    }
    if (prevedeno.zmena) {
      request.log.info({ shop: shopId, prevedeno: prevedeno.pocet, userId: request.user?.id }, 'Poptávky systému: změna člověka, který je vyřizuje');
      return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=poptavky&saved=1&prevedeno=${prevedeno.pocet}`);
    }
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=poptavky&saved=1`);
  });

  // Nový klíč veřejného formuláře. Starý tím přestane platit: stránka s ním
  // dostane 404, dokud se v ní action nezmění.
  fastify.post('/nastaveni/eshopy/:id/poptavky/klic', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const [shop] = await sql`SELECT id FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');

    const klic = crypto.randomBytes(18).toString('base64url');
    await sql`
      INSERT INTO shop_poptavky (shop_id, formular_klic, modified_at) VALUES (${shopId}, ${klic}, NOW())
      ON CONFLICT (shop_id) DO UPDATE SET formular_klic = EXCLUDED.formular_klic, modified_at = NOW()
    `;
    request.log.info({ shop: shopId, userId: request.user?.id }, 'Nový klíč veřejného formuláře poptávek');
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=poptavky&klic=novy`);
  });

  // ── Marketing: marže, práh PNO a napojení platforem ──────────
  //
  // Odkud sekce Marketing bere náklady a návštěvnost. Google platformy jedou
  // přes firemní service account (jen ID), Sklik, Heureka a Meta mají token,
  // který se ukládá šifrovaný (src/marketing/tajemstvi.js) a ukazuje jen otiskem.

  fastify.post('/nastaveni/eshopy/:id/marketing', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const b = request.body || {};
    try {
      await nastavMarketingEshopu(sql, shopId, {
        marzePct: b.marketing_margin_pct, pnoAlertPct: b.marketing_pno_alert_pct,
        cilPnoPct: b.marketing_target_pno_pct, mesicniStrop: b.marketing_monthly_budget,
      });
    } catch (err) {
      if (err instanceof ZdrojError) return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=marketing&error=${err.kod}&upravit=1`);
      throw err;
    }
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=marketing&saved=1`);
  });

  fastify.post('/nastaveni/eshopy/:id/marketing/zdroj', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const [shop] = await sql`SELECT id FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');
    const b = request.body || {};
    try {
      await ulozZdroj(sql, {
        shopId, platform: String(b.platform || ''), active: b.active,
        externalId: b.external_id, parentExternalId: b.parent_external_id, since: b.since,
        secret: b.secret, akce: String(b.akce || 'ulozit'),
      });
    } catch (err) {
      if (err instanceof ZdrojError) return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=marketing&error=${err.kod}`);
      throw err;
    }
    request.log.info({ shopId, platform: b.platform }, 'Uloženo napojení marketingové platformy');
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=marketing&saved=1`);
  });

  // Produktový feed: zapnutí kontroly a vlastní adresa (prázdná = podle
  // konvence {url e-shopu}/api/feed/{kanál}). Kontrolu dělá src/marketing/feedy.js.
  fastify.post('/nastaveni/eshopy/:id/marketing/feed', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const [shop] = await sql`SELECT id FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');
    const b = request.body || {};
    try {
      await ulozFeed(sql, { shopId, kanal: String(b.kanal || ''), active: b.active, url: b.url });
    } catch (err) {
      if (err instanceof FeedNastaveniError) return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=marketing&error=${err.kod}`);
      throw err;
    }
    request.log.info({ shopId, kanal: b.kanal, active: Boolean(b.active) }, 'Uloženo nastavení produktového feedu');
    return reply.redirect(`/nastaveni/eshopy/${shopId}?tab=marketing&saved=1`);
  });

  // Zkusí platformu zavolat (adaptér overit()) a výsledek vykreslí rovnou
  // v detailu – bez uložení, bez redirectu (zpráva by se do URL nevešla).
  fastify.post('/nastaveni/eshopy/:id/marketing/zdroj/:platform/overit', async (request, reply) => {
    const shopId = parseInt(request.params.id, 10);
    if (!shopId) return reply.code(400).send('Neplatný eshop');
    const platform = String(request.params.platform || '');
    const [shop] = await sql`SELECT * FROM shops WHERE id = ${shopId}`;
    if (!shop) return reply.code(404).send('Eshop nenalezen');
    const [zdroj] = await sql`SELECT * FROM marketing_sources WHERE shop_id = ${shopId} AND platform = ${platform}`;

    let overeni;
    if (!zdroj) {
      overeni = { platform, ok: false, zprava: 'Napojení není uložené – nejdřív ho uložte.' };
    } else {
      try {
        const { ADAPTERS } = await import('../marketing/adapters/index.js');
        const adapter = ADAPTERS?.[platform];
        if (!adapter?.overit) {
          overeni = { platform, ok: false, zprava: 'Adaptér pro tuhle platformu není k dispozici.' };
        } else {
          overeni = { platform, ...(await adapter.overit({ shop, source: zdroj, tajemstvi: tajemstviZdroje(zdroj, shop) })) };
        }
      } catch (err) {
        request.log.warn({ err, shopId, platform }, 'Ověření napojení marketingové platformy selhalo');
        overeni = {
          platform, ok: false,
          zprava: err?.code === 'ERR_MODULE_NOT_FOUND'
            ? 'Adaptéry platforem ještě nejsou nasazené.'
            : `Ověření selhalo: ${String(err?.message || err).slice(0, 200)}`,
        };
      }
    }
    // Úspěšné ověření aktivního zdroje rovnou spustí stažení dat na pozadí:
    // obsluha právě opravila přístup a čeká na čísla. Bez toho by trvalá chyba
    // dnešního automatického běhu (sync-pravidla.js) čekala na ruční spuštění
    // v /marketing/sync a červený text u zdroje by visel dál.
    if (overeni.ok && zdroj?.active) {
      try {
        const sync = await import('../marketing/sync.js');
        sync.spustSyncRucne({ sql, log: request.log, shopId, platform, userId: request.user?.id ?? null })
          .then(behy => request.log.info({ shopId, platform, stavy: behy.map(b => b.status) }, 'Marketing: stažení po ověření doběhlo'))
          .catch(err => {
            if (err instanceof sync.SyncBeziError) return;
            request.log.error({ err, shopId, platform }, 'Marketing: stažení po ověření selhalo');
          });
        overeni.zprava = `${overeni.zprava} Stahování dat běží na pozadí – průběh v Marketing › Synchronizace.`;
      } catch (err) {
        request.log.warn({ err, shopId, platform }, 'Marketing sync není k dispozici');
      }
    }
    return vykresliDetail(request, reply, shopId, { overeni, tab: 'marketing' });
  });

  // Náhled bez odesílání – ať se barvy a loga dají zkontrolovat v prohlížeči
  // dřív, než odejdou zákazníkovi.
  fastify.get('/nastaveni/eshopy/:id/nahled-emailu', async (request, reply) => {
    const { emailShell, banner, infoBlock, infoRow } = await import('../email-templates.js');
    const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;

    let brand;
    try {
      brand = await shopBrand(parseInt(request.params.id, 10));
    } catch (err) {
      return reply.code(400).type('text/plain; charset=utf-8').send(err.message);
    }

    const html = emailShell({
      brand, issuer: issuer || {},
      title: 'Náhled e-mailu',
      bannerHtml: banner({
        tone: 'green', icon: '✅',
        title: 'Objednávka #10001 vyřízena', subtitle: 'Zásilka je na cestě',
      }),
      body: `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">
          takhle vypadá e-mail, který zákazníkovi odešle One SEIL jménem e-shopu
          <strong>${String(brand.name).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}</strong>.
        </p>
        ${infoBlock('Faktura', infoRow('Číslo faktury', 'FV-2026-10001') + infoRow('Celkem k úhradě', '<strong>1 085,00 Kč</strong>'))}`,
    });

    return reply.type('text/html; charset=utf-8').send(html);
  });

  // ── Účetní osnova (číselník účtů MD/D) ───────────────────────

  fastify.get('/nastaveni/ucetni-osnova', async (request, reply) => {
    const accounts = await sql`SELECT * FROM accounting_chart ORDER BY code`;
    return reply.view('pages/settings/accounts.ejs', {
      pageTitle: 'Účetní osnova', currentPath: '/nastaveni/ucetni-osnova',
      user: request.user, accounts, saved: request.query.saved === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/nastaveni/ucetni-osnova/vytvorit', async (request, reply) => {
    const b = request.body || {};
    if (!b.code || !b.name) return reply.redirect('/nastaveni/ucetni-osnova');
    await sql`
      INSERT INTO accounting_chart (code, name, active)
      VALUES (${b.code.trim()}, ${b.name.trim()}, TRUE)
      ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, active = TRUE
    `;
    return reply.redirect('/nastaveni/ucetni-osnova?saved=1');
  });

  fastify.post('/nastaveni/ucetni-osnova/:id/smazat', async (request, reply) => {
    await sql`DELETE FROM accounting_chart WHERE id = ${request.params.id}`;
    return reply.redirect('/nastaveni/ucetni-osnova');
  });

  fastify.post('/nastaveni/ucetni-osnova/:id/toggle', async (request, reply) => {
    await sql`UPDATE accounting_chart SET active = NOT active WHERE id = ${request.params.id}`;
    return reply.redirect('/nastaveni/ucetni-osnova');
  });

  // ── API: Číselník účtů (pro autocomplete) ────────────────────

  fastify.get('/api/accounting-chart', async (request, reply) => {
    const accounts = await sql`SELECT code, name FROM accounting_chart WHERE active = TRUE ORDER BY code`;
    return reply.send(accounts);
  });

  // ── API: Vygenerování čísla faktury (interní helper) ─────────

  fastify.post('/api/invoice-series/:id/next', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'Unauthorized' });
    try {
      const number = await dalsiCisloRady(sql, request.params.id);
      return reply.send({ number, seriesId: Number(request.params.id) });
    } catch {
      return reply.code(404).send({ error: 'Číselná řada nenalezena' });
    }
  });
}
