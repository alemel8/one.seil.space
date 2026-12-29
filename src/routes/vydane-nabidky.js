// Vydané nabídky (Účetnictví → Nabídky → Vydané nabídky): seznam, detail
// s úpravami tužkou, náhled a odeslání e-mailem (src/nabidky-odeslani.js),
// rozhodnutí zákazníka: schválení (src/nabidky-objednavka.js), odmítnutí
// a zrušení.
//
// Jádro (stavy, akce, zámky, založení, dotazy) je v src/nabidky.js. Nabídka
// vzniká na detailu poptávky (POST /ucetnictvi/poptavky/:id/vytvorit-nabidku
// v src/routes/poptavky.js).
//
// Právo na sekci hlídá strážce matice podle cesty (ucetnictvi.vydane-nabidky).
// Které nabídky kdo vidí, hlídá tenhle plugin: seznam jen s rozsahem
// uživatele a každá routa s :id přes preHandler níž, nabídku mimo rozsah
// ohlásí jako nenalezenou. Vlastní plugin, ne plugin poptávek: jeho
// preHandler by id nabídky hledal mezi poptávkami.

import { getDb } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { ceskeDatum, jenDatum, prazskeDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { vidiEshop } from '../rozsah-eshopu.js';
import {
  LIMITY, PRAVO_POPTAVKY, nastaveniPoptavek, normalizujPoptavku, radek, smazatPoPoZprave, soucetRadku, vidiVsechnyPoptavky,
  zapisUdalost,
} from '../poptavky.js';
import { PREKAZKY_ODESLANI, nahledNabidky, odesilatelNabidky, odeslatNabidku, prekazkaOdeslani } from '../nabidky-odeslani.js';
import { retezDokladu } from '../navazane-doklady.js';
import { adresaObjednavky } from '../detail-objednavky.js';
import {
  DORUCENI, PLATBY_OBJEDNAVKY, PREKAZKY_DORUCENI, PREKAZKY_SCHVALENI, doruceniKFormulari, jeRadekZbozi, prekazkaSchvaleni,
  rezimSchvaleni, schvalitNabidku, udajeObjednavkyZFormulare, upozorneniSchvaleni, vychoziUdajeObjednavky, vystavZalohovou,
  zaznamenatSchvaleni,
} from '../nabidky-objednavka.js';
import {
  CESTA_NABIDEK as CESTA, STAVY_NABIDEK, ZALOZKY_NABIDEK, KONECNE_STAVY,
  nabidkaDetail, nabidkaViditelna, nabidkyPrehled, odesilaSe, poctyZalozekNabidek, popisStavuNabidky,
  radkyNabidky, smiAkci, souhrnyEshopuNabidek, vetyKPraci, zakazkaNabidky, zamkniNabidky, zapisRadkyNabidky,
  zapisUdalostNabidky, zmenaOdOdeslani, zobrazenyStav, jePoPlatnosti,
} from '../nabidky.js';
import { vetaNaMiru } from '../na-miru.js';

export { CESTA };

/** Jazyky nabídky (text e-mailu). Jiný jazyk z poptávky zůstane vybraný, pole.ejs ho drží. */
const JAZYKY = [['cs', 'Čeština'], ['en', 'Angličtina']];

/** Nabídka k poptávce bez e-shopu: značka SEIL se stejným vzhledem jako e-shop bez loga. */
const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });

const MAX_TEXT = 10_000;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  kontakt: 'Vyplňte e-mail nebo telefon zákazníka.',
  email: 'E-mail nemá platný tvar.',
  ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí).',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  datum: 'Datum musí být skutečný kalendářní den.',
  polozky: 'Řádek nabídky musí mít počet 1 až 100 000 a cenu v celých korunách (nejvýš 10 000 000).',
  polozek: 'Nabídka může mít nejvýš 200 řádků.',
  soucet: 'Součet nabídky nesmí být záporný.',
  uzavrena: 'Nabídka je uzavřená (schválená, odmítnutá nebo zrušená) a měnit ji nejde.',
  odesilaSe: 'Nabídka se právě odesílá, zkuste to za chvíli.',
  akce: 'Tohle s nabídkou v jejím stavu udělat nejde.',
  duvod: 'Důvod odmítnutí je příliš dlouhý.',
  // Odeslání e-mailem (kódy z odeslatNabidku).
  stav: 'Nabídka je uzavřená (schválená, odmítnutá nebo zrušená), znovu se neposílá.',
  radky: PREKAZKY_ODESLANI.radky,
  brzy: 'Nabídka se právě odesílá nebo odešla před chvílí. Zkontrolujte historii, než ji pošlete znovu.',
  odeslani: 'E-mail se nepodařilo odeslat. Důvod je v historii nabídky, zkuste to znovu.',
  bezEmailu: PREKAZKY_ODESLANI.email,
  priloha: PREKAZKY_ODESLANI.priloha,
  nizsi: 'Fakturu z nižší platby teď vystavit nejde: zálohová faktura není zaplacená, nebo faktura už existuje.',
  nizsiPravo: 'Přijmout nižší platbu smí jen ten, kdo má přístup k Vydaným fakturám.',
  // Zálohová faktura z karty Navázané doklady.
  zalohova: 'Zálohovou fakturu tu vystavit nejde: nabídka není schválená, objednávka se neplatí převodem, nebo je stornovaná.',
  zalohovaUz: 'Zálohová faktura k objednávce už existuje.',
  zalohovaChyba: 'Zálohovou fakturu se nepodařilo vystavit. Důvod je v historii nabídky.',
};

/** Hlášky akcí z karty Navázané doklady: ukáže je ta karta (stránka na ni skočí), ne hlavička. */
const KODY_NAVAZANE = new Set(['nizsi', 'nizsiPravo', 'zalohova', 'zalohovaUz', 'zalohovaChyba', 'faktura', 'fakturaBezEmailu', 'zalohovaOdeslana', 'zalohovaBezEmailu']);

// Chyby schválení (?error=schvaleni-<kód>): ukáže je karta Rozhodnutí
// zákazníka s otevřeným formulářem, ne hlavička stránky.
const CHYBY_SCHVALENI = {
  __proto__: null,
  ...PREKAZKY_SCHVALENI,
  ...PREKAZKY_DORUCENI,
  jmeno: 'Vyplňte jméno i příjmení (Zásilkovna bez příjmení balík nepřijme).',
  email: 'Vyplňte platný e-mail zákazníka, přijde mu na něj zálohová faktura.',
  ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí).',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  misto: 'Vyplňte číslo výdejního místa (jen číslice) a jeho název.',
  platba: 'Vyberte platbu převodem, nebo dobírkou.',
  potvrzeni: 'Řádky nebo cena se od odeslání změnily. Zaškrtněte, že zákazník souhlasí s aktuálními položkami a cenou.',
  'potvrzeni-termin': 'Řádky, cena nebo termín dodání se od odeslání změnily. Zaškrtněte, že zákazník souhlasí s aktuálními položkami, cenou a termínem dodání.',
};

/** Výsledek schválení na nabídce (?saved=schvalena&vysledek=…), texty jako u objednávky. */
const VYSLEDKY_SCHVALENI = {
  __proto__: null,
  crm: 'Zápis zákazníka do CRM se nepovedl. Kontakt přiřaďte ručně.',
  zalohovka: 'Zálohovou fakturu se nepodařilo vystavit. Důvod je v historii.',
  zalohovkaEmail: 'Zálohová faktura je vystavená, ale e-mail zákazníkovi neodešel. Pošlete ji z detailu faktury.',
};

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  zalozena: 'Nabídka založena. Zkontrolujte řádky, text a platnost a pak ji pošlete zákazníkovi.',
  odmitnuta: 'Zapsáno: zákazník nabídku odmítl. Poptávka zůstává otevřená, můžete udělat další nabídku.',
  zrusena: 'Nabídka zrušena.',
  odeslana: 'Nabídka odeslána zákazníkovi.',
  schvalena: 'Zákazník schválil, objednávka je vytvořená.',
  faktura: 'Nižší platba přijata, faktura je vystavená a odeslaná zákazníkovi.',
  fakturaBezEmailu: 'Nižší platba přijata a faktura je vystavená, ale e-mail zákazníkovi neodešel. Důvod je v historii, fakturu pošlete z jejího detailu.',
  zalohovaOdeslana: 'Zálohová faktura je vystavená a odeslaná zákazníkovi.',
  zalohovaBezEmailu: 'Zálohová faktura je vystavená, ale e-mail zákazníkovi neodešel. Pošlete ji z detailu faktury.',
  zaznamenana: 'Schválení zapsáno. Fakturu vystavte ručně ve Vydaných fakturách.',
  poUzavreni: 'E-mail odešel, ale nabídka se mezitím uzavřela, stav zůstal. Podrobnosti jsou v historii.',
};

const PORADI_CHYB = ['kontakt', 'email', 'ico', 'dlouhe'];

/** Víceřádkový text formuláře: \r\n → \n, bez trim() (Uložit beze změny ho nesmí přepsat). */
function viceradkovy(hodnota) {
  return String(Array.isArray(hodnota) ? hodnota[0] : (hodnota ?? '')).replace(/\r\n?/g, '\n');
}

export default async function vydaneNabidkyRoutes(fastify) {
  const sql = getDb();

  /** E-shopy se vzhledem (dlaždice, logo v řádku). */
  async function vsechnyEshopy() {
    const radky = await sql`SELECT id, slug, name, url, active, logo_mark_url, color_primary FROM shops ORDER BY id`;
    return radky.map(sVzhledem);
  }

  // Nabídka mimo rozsah uživatele je pro něj nenalezená, u každé routy s :id
  // včetně akcí. Kdo vidí všechny systémy, dotaz dělá taky (nabídka nemusí existovat),
  // ale bez podmínky rozsahu.
  fastify.addHook('preHandler', async (request, reply) => {
    const id = request.params?.id;
    if (id === undefined) return;
    if (!(await nabidkaViditelna(sql, request.user, id))) {
      return reply.code(404).send('Nabídka nenalezena');
    }
  });

  const adresa = (id, dotaz = '') => `${CESTA}/${encodeURIComponent(id)}${dotaz ? '?' + dotaz : ''}`;

  // ── Seznam ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/vydane-nabidky', async (request, reply) => {
    const user = request.user;
    const dnes = prazskeDatum(new Date());
    // Omezený na e-shopy jen e-shopy svého rozsahu (src/rozsah-eshopu.js).
    const vsechny = (await vsechnyEshopy()).filter(e => vidiEshop(user, e.id));
    const souhrny = await souhrnyEshopuNabidek(sql, user, dnes);
    // Dlaždice: e-shopy, ve kterých má uživatel nějakou nabídku.
    const kDlazdicim = vsechny.filter(e => souhrny[e.id]);
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = slug ? (vidiVsechnyPoptavky(user) ? vsechny : kDlazdicim).find(e => e.slug === slug) ?? null : null;
    if (slug && !shop) return reply.code(404).send('E-shop nenalezen');

    const filtry = { uzivatel: user, q: parametr(request.query.q).slice(0, 200), shopId: shop?.id ?? null };
    const tab = zalozka(ZALOZKY_NABIDEK, parametr(request.query.tab));
    const pocty = await poctyZalozekNabidek(sql, filtry, dnes);
    const strany = strankovani({
      cesta: CESTA, query: request.query, celkem: pocty[tab],
      zachovat: ['q', 'tab'], pevne: shop ? { eshop: shop.slug } : {},
    });
    const nabidky = await nabidkyPrehled(sql, filtry, { zalozka: tab, dnes, limit: strany.naStranku, offset: strany.offset });
    const eshopy = shop && !kDlazdicim.includes(shop) ? [...kDlazdicim, shop] : kDlazdicim;

    return reply.view('pages/accounting/vydane-nabidky.ejs', {
      pageTitle: 'Vydané nabídky', currentPath: CESTA,
      user, nabidky, total: pocty[tab], strany, filtry, tab, pocty, ZALOZKY_NABIDEK,
      shop, eshopy, SEIL, souhrny, dnes, vseVidi: vidiVsechnyPoptavky(user),
      eshopPodleId: Object.fromEntries(vsechny.map(e => [e.id, e])),
      popisStavuNabidky, zobrazenyStav,
      extraCss: '<link rel="stylesheet" href="/static/css/prehledy.css">',
      extraJs: '<script src="/static/js/prehledy.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Detail ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/vydane-nabidky/:id', async (request, reply) => {
    const data = await nabidkaDetail(sql, request.params.id);
    if (!data) return reply.code(404).send('Nabídka nenalezena');
    const n = data.nabidka;
    const dnes = prazskeDatum(new Date());
    const vsechny = await vsechnyEshopy();
    const eshop = vsechny.find(e => e.id === n.shop_id) ?? null;
    const lzeUpravit = smiAkci(n.stav, 'upravit');
    // Za koho nabídka odejde, jen dokud ji jde poslat.
    const odesilatel = smiAkci(n.stav, 'odeslat') ? await odesilatelNabidky(sql, n) : null;
    const prekazka = prekazkaOdeslani(n, data.polozky);
    const zakazka = await zakazkaNabidky(sql, { nabidka: n, shopId: n.shop_id, polozky: data.polozky });
    const cenaPrace = await vetyKPraci(sql, {
      nabidka: n, polozky: data.polozky, zakazka, smiCastky: request.user.can(PRAVO_POPTAVKY),
    });
    const kodChyby = parametr(request.query.error);
    const kodUlozeni = parametr(request.query.saved);
    const chybaSchvaleni = kodChyby.startsWith('schvaleni-') ? CHYBY_SCHVALENI[kodChyby.slice('schvaleni-'.length)] || null : null;
    // Karta Rozhodnutí zákazníka: formulář schválení podle e-shopu poptávky.
    const eshopRadek = n.shop_id ? { id: n.shop_id, active: n.eshop_aktivni } : null;
    const schvaleni = smiAkci(n.stav, 'schvalit') ? {
      rezim: rezimSchvaleni(eshopRadek),
      prekazka: await prekazkaSchvaleni(n, { shop_order_id: n.poptavka_objednavka_id }, data.polozky, eshopRadek,
        await sql`SELECT id, stav FROM nabidky WHERE poptavka_id = ${n.poptavka_id}`),
      upozorneni: upozorneniSchvaleni(n, data.polozky, data.posledniOdeslani, dnes),
      bezPletarky: zakazka.naMiru && !zakazka.vybrana,
      naMiru: zakazka.naMiru,
      vetaNaMiru: n.stav === 'odeslana' ? vetaNaMiru(zakazka.naMiru, data.posledniOdeslani) : '',
      varovaniPrace: cenaPrace?.varovani ?? [],
      udaje: vychoziUdajeObjednavky(n),
      otevrit: Boolean(chybaSchvaleni),
    } : null;
    // Doručení: zákazníkovi, nebo pletařce vybrané k poptávce (jen e-shop
    // s přepínačem Zakázky z nabídky). Kontakty pletařky jen s crm.pletarky.
    if (schvaleni?.rezim === 'objednavka' && !schvaleni.prekazka) {
      const smiPletarky = request.user.can('crm.pletarky');
      schvaleni.doruceni = { ...await doruceniKFormulari(sql, n, { smiPletarky, polozky: data.polozky }), smiPletarky };
      schvaleni.maZbozi = data.polozky.some(jeRadekZbozi);
      schvaleni.bezSku = data.polozky.some(r => !String(r.sku ?? '').trim());
    }
    const vysledky = parametr(request.query.vysledek).split(',').filter(k => VYSLEDKY_SCHVALENI[k]).slice(0, 3)
      .map(k => VYSLEDKY_SCHVALENI[k]);
    const retez = await retezDokladu(sql, request.user, { nabidkaId: n.id }, { dnes });

    return reply.view('pages/accounting/nabidka.ejs', {
      pageTitle: `Nabídka ${n.cislo}`, currentPath: CESTA,
      user: request.user, ...data, eshop, SEIL, JAZYKY, dnes,
      STAVY_NABIDEK, popisStavuNabidky, zobrazenyStav,
      poPlatnosti: jePoPlatnosti(n, dnes),
      lzeUpravit, smiAkci, odesilaSe: odesilaSe(n),
      zmenenaPoOdeslani: zmenaOdOdeslani(data.polozky, data.posledniOdeslani, n.dodani_do), cenaPrace,
      odesilatel, prekazkaOdeslani: prekazka ? PREKAZKY_ODESLANI[prekazka] : null,
      schvaleni, chybaSchvaleni, vysledkySchvaleni: vysledky, PLATBY_OBJEDNAVKY, PREKAZKY_SCHVALENI, PREKAZKY_DORUCENI, DORUCENI, retez,
      ulozeno: KODY_NAVAZANE.has(kodUlozeni) ? null : ULOZENO[kodUlozeni] || null,
      error: KODY_NAVAZANE.has(kodChyby) ? null : CHYBY[kodChyby] || null,
      navazaneUlozeno: KODY_NAVAZANE.has(kodUlozeni) ? ULOZENO[kodUlozeni] : null,
      navazaneChyba: KODY_NAVAZANE.has(kodChyby) ? CHYBY[kodChyby] : null,
      rezimUprav: lzeUpravit && rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Náhled a odeslání e-mailem ───────────────────────────────
  // Náhled je přesně ten e-mail, který odejde; Odeslat jde až z něj.
  fastify.get('/ucetnictvi/vydane-nabidky/:id/nahled', async (request, reply) => {
    const data = await nahledNabidky(sql, request.params.id, { smiCastky: request.user.can(PRAVO_POPTAVKY), log: request.log });
    if (!data) return reply.code(404).send('Nabídka nenalezena');
    return reply.view('pages/accounting/nabidka-nahled.ejs', {
      pageTitle: `Náhled nabídky ${data.nabidka.cislo}`, currentPath: CESTA,
      user: request.user, ...data, PREKAZKY_ODESLANI,
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/ucetnictvi/vydane-nabidky/:id/odeslat', async (request, reply) => {
    const id = request.params.id;
    const v = await odeslatNabidku(sql, id, { uzivatelId: request.user.id, log: request.log });
    if (v.nenalezena) return reply.code(404).send('Nabídka nenalezena');
    // Chybějící e-mail má jiný text než neplatný e-mail při uložení.
    if (v.chyba) return reply.redirect(adresa(id, `error=${v.chyba === 'email' ? 'bezEmailu' : v.chyba}`) + '#odeslani');
    return reply.redirect(adresa(id, `saved=${v.poUzavreni ? 'poUzavreni' : 'odeslana'}`) + '#odeslani');
  });

  // ── Uložení (hlavička, zákazník a řádky naráz) ───────────────
  // Jeden režim úprav pro celou nabídku (docs/moduly.md). Odeslanou nabídku
  // jde upravit taky: schválení pak chce potvrzení, že zákazník souhlasí
  // s aktuálními řádky, cenou a termínem dodání, a úprava se zapíše do historie.
  fastify.post('/ucetnictvi/vydane-nabidky/:id', async (request, reply) => {
    const id = request.params.id;
    const b = request.body || {};
    const chyba = (kod) => reply.redirect(adresa(id, `error=${kod}&upravit=1`));

    const { data, chyby } = normalizujPoptavku({
      jmeno: b.jmeno, email: b.email, telefon: b.telefon, firma: b.firma, ico: b.ico,
      nazev: b.nazev, jazyk: b.jazyk,
    });
    // Jméno nabídka nevyžaduje (poptávka z webu ho mít nemusí), název se nedoplňuje.
    delete chyby.jmeno;
    const kod = PORADI_CHYB.find(k => Object.values(chyby).includes(k)) ?? Object.values(chyby)[0];
    if (kod) return chyba(kod);
    const nazev = radek(b.nazev);
    if (nazev.length > LIMITY.nazev) return chyba('dlouhe');

    const radky = radkyNabidky(b);
    if (radky.chyba) return chyba(radky.chyba);
    const zadano = parametr(b.plati_do);
    const platiDo = zadano ? jenDatum(zadano) : null;
    if (zadano && !platiDo) return chyba('datum');
    // Termín dodání má jen formulář e-shopu s výrobními kroky; bez pole se nemění.
    const zadanoDodani = parametr(b.dodani_do);
    const dodaniDo = zadanoDodani ? jenDatum(zadanoDodani) : null;
    if (zadanoDodani && !dodaniDo) return chyba('datum');
    const textNabidky = viceradkovy(b.text);
    const poznamka = viceradkovy(b.poznamka_obsluhy);
    if (textNabidky.length > MAX_TEXT || poznamka.length > MAX_TEXT) return chyba('dlouhe');

    const vysledek = await sql.begin(async tx => {
      const zamceno = await zamkniNabidky(tx, { nabidkaId: id });
      if (!zamceno) return { nenalezena: true };
      const n = zamceno.nabidka;
      if (!smiAkci(n.stav, 'upravit')) return { chyba: 'uzavrena' };
      if (odesilaSe(n)) return { chyba: 'odesilaSe' };

      const predtim = await tx`SELECT sku, nazev, pocet, cena_za_kus FROM nabidky_polozky WHERE nabidka_id = ${id} ORDER BY poradi, id`;
      const dodaniPred = jenDatum(n.dodani_do);
      const { vyrobni_kroky: vyrobniKroky } = await nastaveniPoptavek(tx, zamceno.poptavka.shop_id);
      const dodaniPo = vyrobniKroky && Object.hasOwn(b, 'dodani_do') ? dodaniDo : dodaniPred;
      await tx`
        UPDATE nabidky SET ${tx({
          nazev, jmeno: data.jmeno, email: data.email, telefon: data.telefon, firma: data.firma, ico: data.ico,
          jazyk: data.jazyk, plati_do: platiDo, dodani_do: dodaniPo, text: textNabidky, poznamka_obsluhy: poznamka,
          modified_by: request.user.id,
        })}, modified_at = NOW()
         WHERE id = ${id}
      `;
      await zapisRadkyNabidky(tx, id, radky.polozky);
      // Úprava odeslané nabídky jde do historie: zákazník má v poště jinou verzi.
      if (n.stav === 'odeslana') {
        const pred = soucetRadku(predtim);
        const po = soucetRadku(radky.polozky);
        const zmenaRadku = JSON.stringify(predtim.map(r => [r.sku, r.nazev, Number(r.pocet), Number(r.cena_za_kus)]))
          !== JSON.stringify(radky.polozky.map(r => [r.sku, r.nazev, r.pocet, r.cenaZaKus]));
        const zmenaTerminu = dodaniPo !== dodaniPred;
        if (zmenaRadku || zmenaTerminu) {
          const den = (d) => ceskeDatum(d) || 'bez termínu';
          const zmeny = [
            zmenaRadku && pred !== po && `součet ${pred.toLocaleString('cs-CZ')} → ${po.toLocaleString('cs-CZ')} Kč`,
            zmenaTerminu && `dodání ${den(dodaniPred)} → ${den(dodaniPo)}`,
          ].filter(Boolean);
          const co = !zmenaTerminu ? 'Řádky upravené' : zmenaRadku ? 'Řádky i termín dodání upravené' : 'Termín dodání upravený';
          await zapisUdalostNabidky(tx, id, 'uprava',
            `${co} po odeslání${zmeny.length ? ` (${zmeny.join(', ')})` : ''}. Zákazník má v poště předchozí verzi.`,
            { soucetPred: pred, soucetPo: po, ...(zmenaTerminu ? { dodaniPred, dodaniPo } : {}) }, request.user.id);
        }
      }
      return { ok: true };
    });
    if (vysledek.nenalezena) return reply.code(404).send('Nabídka nenalezena');
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=${vysledek.chyba}`));
    return reply.redirect(adresa(id, 'saved=1'));
  });

  // ── Zákazník schválil ────────────────────────────────────────
  // Schvaluje ten, kdo nabídku vidí (právo Vydané nabídky a rozsah poptávky
  // hlídá strážce a preHandler), Přijaté objednávky nepotřebuje. S nimi
  // vede na novou objednávku jako dřív převod z poptávky, jinak zpět na
  // nabídku s výsledkem. Bez e-shopu a u neaktivního e-shopu se schválení
  // jen zaznamená.
  fastify.post('/ucetnictvi/vydane-nabidky/:id/schvalit', async (request, reply) => {
    const id = request.params.id;
    const b = request.body || {};
    const potvrzeno = parametr(b.souhlas) === '1';
    const opts = { uzivatelId: request.user.id, potvrzeno, log: request.log };
    const chyba = (kod) => reply.redirect(adresa(id, `error=schvaleni-${kod}`) + '#rozhodnuti');

    // Režim podle e-shopu poptávky (formulář ho nese jen jako nápovědu).
    const [zdroj] = await sql`
      SELECT s.id, s.active FROM nabidky n JOIN poptavky p ON p.id = n.poptavka_id
        LEFT JOIN shops s ON s.id = p.shop_id WHERE n.id = ${id}`;
    if (!zdroj) return reply.code(404).send('Nabídka nenalezena');

    if (rezimSchvaleni(zdroj.id ? zdroj : null) === 'zaznamenat') {
      const v = await zaznamenatSchvaleni(sql, id, opts);
      if (v.nenalezena) return reply.code(404).send('Nabídka nenalezena');
      if (v.chyba) return chyba(v.chyba);
      return reply.redirect(adresa(id, 'saved=zaznamenana') + '#rozhodnuti');
    }

    const { udaje, chyba: chybaFormulare } = udajeObjednavkyZFormulare(b, { smiPletarky: request.user.can('crm.pletarky') });
    if (chybaFormulare) return chyba(chybaFormulare);
    const v = await schvalitNabidku(sql, id, udaje, opts);
    if (v.nenalezena) return reply.code(404).send('Nabídka nenalezena');
    if (v.chyba) return chyba(v.chyba);
    // S právem Přijaté objednávky na detail objednávky, záložku Doklady
    // (karta Navázané doklady, na kterou odkazují hlášky převodu).
    if (request.user.can('ucetnictvi.objednavky')) {
      const prevod = v.upozorneni.length ? v.upozorneni.join(',') : 'ok';
      return reply.redirect(adresaObjednavky(v.orderId, 'doklady', `prevod=${prevod}`));
    }
    const vysledek = v.upozorneni.length ? `&vysledek=${v.upozorneni.join(',')}` : '';
    return reply.redirect(adresa(id, `saved=schvalena${vysledek}`) + '#rozhodnuti');
  });

  // ── Přijmout nižší platbu a vystavit fakturu ─────────────────
  // Když platby nepokryly zálohovku, konečná faktura sama nevznikne
  // (src/nabidky-po-zaplaceni.js). Obsluha s právem Vydané faktury ji tu
  // vystaví z toho, co přišlo; jinak by ji vystavila sama doplatkem.
  fastify.post('/ucetnictvi/vydane-nabidky/:id/prijmout-nizsi', async (request, reply) => {
    const id = request.params.id;
    if (!request.user.can('ucetnictvi.vydane-faktury')) return reply.redirect(adresa(id, 'error=nizsiPravo') + '#navazane');
    const [n] = await sql`SELECT shop_order_id FROM nabidky WHERE id = ${id} AND stav = 'schvalena'`;
    if (!n?.shop_order_id) return reply.redirect(adresa(id, 'error=nizsi') + '#navazane');
    const { zpracujZaplaceneNabidky } = await import('../nabidky-po-zaplaceni.js');
    const [v] = await zpracujZaplaceneNabidky(sql, request.log, { orderId: n.shop_order_id, prijmoutNizsi: true, uzivatelId: request.user.id });
    if (v?.vysledek !== 'vystavena') return reply.redirect(adresa(id, 'error=nizsi') + '#navazane');
    request.log.info({ nabidka: id, orderId: n.shop_order_id, userId: request.user.id }, 'nižší platba přijata, faktura vystavena');
    // Přijatá nižší platba pouští balík Zásilkovny po zaplacení (zaplaceno_at).
    try {
      const { podejBalikyPoZaplaceni } = await import('../balik-po-zaplaceni.js');
      await podejBalikyPoZaplaceni(sql, request.log, { orderId: n.shop_order_id });
    } catch (err) {
      request.log.error({ err, orderId: n.shop_order_id }, 'Balík po přijetí nižší platby selhal');
    }
    // A závazné potvrzení pletařce. Nikdy nevyhodí.
    const { zpracujZakazky } = await import('../pletarky-postup.js');
    await zpracujZakazky(sql, { orderId: n.shop_order_id, log: request.log });
    return reply.redirect(adresa(id, `saved=${v.email === 'odeslan' ? 'faktura' : 'fakturaBezEmailu'}`) + '#navazane');
  });

  // ── Zálohová faktura z karty Navázané doklady ───────────────
  // Když zálohovka po schválení nevznikla (chyba PDF, e-mailu), vystaví ji
  // tu ten, kdo nabídku vyřizuje, a pošle zákazníkovi. Dnešní tlačítko pod
  // objednávkou chce Přijaté objednávky a e-mail neposílá. Pod zámkem
  // objednávky (vystavZalohovou), takže se nesrazí se schválením.
  fastify.post('/ucetnictvi/vydane-nabidky/:id/zalohova', async (request, reply) => {
    const id = request.params.id;
    const [n] = await sql`
      SELECT n.id, n.shop_order_id, o.order_number, o.email, o.payment_method, o.status
        FROM nabidky n JOIN shop_orders o ON o.id = n.shop_order_id
       WHERE n.id = ${id} AND n.stav = 'schvalena'`;
    if (!n || n.payment_method !== 'Bankovní převod' || n.status === 'Stornována') {
      return reply.redirect(adresa(id, 'error=zalohova') + '#navazane');
    }
    const v = await vystavZalohovou(sql, request.log, {
      nabidkaId: n.id, orderId: n.shop_order_id, orderNumber: n.order_number, email: n.email, uzivatelId: request.user.id,
    });
    const kod = { ok: 'saved=zalohovaOdeslana', zalohovkaEmail: 'saved=zalohovaBezEmailu', uz: 'error=zalohovaUz' }[v] ?? 'error=zalohovaChyba';
    return reply.redirect(adresa(id, kod) + '#navazane');
  });

  // ── Zákazník odmítl / Zrušit ─────────────────────────────────
  // Změní stav nabídky. Poptávka zůstává otevřená a jde udělat další nabídku;
  // odmítnutí jen prodlouží její lhůtu uchování (zákazník odpověděl, jako
  // u odeslání nikdy nezkrátí, u poptávky bez lhůty nic).
  async function uzavri(request, reply, akce) {
    const id = request.params.id;
    const duvod = akce === 'odmitnout' ? radek((request.body || {}).duvod) : '';
    if (duvod.length > 1000) return reply.redirect(adresa(id, 'error=duvod') + '#rozhodnuti');
    const stav = akce === 'odmitnout' ? 'odmitnuta' : 'zrusena';

    const vysledek = await sql.begin(async tx => {
      const zamceno = await zamkniNabidky(tx, { nabidkaId: id });
      if (!zamceno) return { nenalezena: true };
      const n = zamceno.nabidka;
      if (!smiAkci(n.stav, akce)) return { chyba: KONECNE_STAVY.has(n.stav) ? 'uzavrena' : 'akce' };
      if (odesilaSe(n)) return { chyba: 'odesilaSe' };
      await tx`
        UPDATE nabidky SET stav = ${stav}, rozhodnuto_at = NOW(), duvod_odmitnuti = ${duvod},
               modified_by = ${request.user.id}, modified_at = NOW()
         WHERE id = ${id}
      `;
      const text = akce === 'odmitnout'
        ? `Zákazník nabídku odmítl${duvod ? `: ${duvod}` : ''}`
        : 'Nabídka zrušena';
      await zapisUdalostNabidky(tx, id, 'rozhodnuti', `${popisStavuNabidky(n.stav)} → ${popisStavuNabidky(stav)}. ${text}`,
        { z: n.stav, na: stav, duvod }, request.user.id);
      if (akce === 'odmitnout') {
        const p = zamceno.poptavka;
        const [{ mesicu }] = await tx`
          SELECT COALESCE((SELECT uchovani_mesicu FROM shop_poptavky WHERE shop_id = ${p.shop_id}), 12) AS mesicu`;
        const smazatPo = smazatPoPoZprave(p.smazat_po, prazskeDatum(new Date()), mesicu);
        if (smazatPo !== null && smazatPo !== jenDatum(p.smazat_po)) {
          await tx`UPDATE poptavky SET smazat_po = ${smazatPo}, modified_by = ${request.user.id}, modified_at = NOW() WHERE id = ${p.id}`;
        }
        await zapisUdalost(tx, p.id, 'nabidka', `Zákazník odmítl nabídku ${n.cislo}${duvod ? `: ${duvod}` : ''}`,
          { nabidkaId: id, cislo: n.cislo, duvod }, request.user.id);
      }
      return { ok: true };
    });
    if (vysledek.nenalezena) return reply.code(404).send('Nabídka nenalezena');
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=${vysledek.chyba}`) + '#rozhodnuti');
    request.log.info({ nabidka: id, stav, userId: request.user.id }, 'nabídka uzavřena');
    return reply.redirect(adresa(id, `saved=${stav}`));
  }

  fastify.post('/ucetnictvi/vydane-nabidky/:id/odmitnout', (request, reply) => uzavri(request, reply, 'odmitnout'));
  fastify.post('/ucetnictvi/vydane-nabidky/:id/zrusit', (request, reply) => uzavri(request, reply, 'zrusit'));
}
