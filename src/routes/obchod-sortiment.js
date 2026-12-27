// Obchod → Katalog pro e-shopy se sortimentem v One SEIL (Dílna Vlněnka,
// Toneráček; migrace 075): seznam záznamů po tabulkách s hledáním, filtry,
// stránkováním a náhledem obrázku, detail záznamu se záložkami v režimu
// úprav („tužka → Uložit“), založení záznamu, hromadné zobrazení a skrytí
// na webu a pro správce napojení webu (stav API, klíče a skladu, importy
// TOP a Vlna-Hep). Co jde upravit a jak se zapisuje, řeší
// src/sortiment-sprava.js.
//
// Adresa detailu nese veřejné ID záznamu (public_id, migrace 081), ne ID
// rec…: /obchod/katalog/sortiment/<32 hex>. Stará adresa
// …/rec…?eshop= GET přesměruje, POST ze staré stránky projde.
//
// Strážce rout (src/server.js) pustí /obchod/katalog* jen s právem
// obchod.katalog. Rozsah e-shopů hlídá strážce rozsahu (záznam podle :zid,
// parametr eshop) a seznam sám přes vidiEshop. Žádná routa tu není pod /api
// a cesty jsou zapsané doslova: strážce i test katalogu přístupů je hledají
// v registracích.

import { getDb } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { jeVerejneId, dotazAdresy } from '../verejne-id.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { vidiEshop } from '../rozsah-eshopu.js';
import { VZOR_ID, schemaWebu, tabulkaSchematu } from '../sortiment.js';
import { skladSortimentu } from '../sortiment-sklad.js';
import { adresaFeedu, spustImportVlnaHep } from '../sortiment-vlnahep-denne.js';
import { nastaveniTop } from '../sortiment-top.js';
import { spustImportTop } from '../sortiment-top-denne.js';
import { PODIL_MIMO, cenoveSloupce, cenySeznamu, filtryCen, razeniCen, seradCeny, splnujeFiltrCen, textRozsahu } from '../sortiment-ceny.js';
import { MAX_KONKURENTU, konkurentiEshopu, odeberKonkurenta, pridejKonkurenta } from '../konkurence.js';
import {
  MAX_VOLEB_VAZBY, MAX_ZASKRTNUTI_VAZBY, eshopySortimentu, filtryTabulky, hromadneZobrazeni, klicTitulku,
  maObrazky, maZobrazeni, moznostiVazby, napojeniWebu, navrhyZaznamu, obrazkyZaznamu, poctyTabulek, procNeupravit,
  protejsekVazby, seznamZaznamu, sloupceTabulky, textHodnoty, titulekZaznamu, titulkyZaznamu, ulozZaznam, zalozZaznam, zpetneVazby,
} from '../sortiment-sprava.js';

const CESTA = '/obchod/katalog/sortiment';
const KATALOG = '/obchod/katalog';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';
const OBCHOD_JS = '<script src="/static/js/obchod.js" defer></script>';
const NA_STRANKU = 50;

/** Pole, která na detailu nejsou mezi údaji, ale na záložce Vypočtené. */
const SYSTEMOVE = Object.freeze(['vytvoreno', 'zmeneno']);

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = Object.freeze({
  __proto__: null,
  eshop: 'E-shop nemá sortiment v One SEIL.',
  nenalezeno: 'Záznam v sortimentu není.',
  'konkurent-domena': 'Zadejte doménu cizího e-shopu, například klubkovlny.cz.',
  'konkurent-uz-je': 'Tenhle konkurent už v seznamu je.',
  'konkurent-strop': `Konkurentů může být nejvýš ${MAX_KONKURENTU}. Nejdřív některého odeberte.`,
  'konkurent-neni': 'Konkurent v seznamu není.',
  soubeh: 'Záznam mezitím změnil někdo jiný nebo import. Úpravu jsme neuložili: zkontrolujte hodnoty a zopakujte ji.',
  vyber: 'Vyberte aspoň jeden záznam (nejvýš 500).',
  tabulka: 'Tahle tabulka nemá pole Zobrazeno na webu.',
  akce: 'Neznámá akce.',
  'bez-nazvu': 'Nový záznam potřebuje název (u tiskárny ho složí značka a model).',
  spravce: 'Import může pustit jen správce.',
  'import-bez-feedu': 'Chybí adresa feedu Vlna-Hep (proměnná VLNAHEP_FEED_URL v Coolify).',
  'import-bezi': 'Import Vlna-Hep už běží, počkejte na jeho výsledek v historii.',
  'import-top-bez-pristupu': 'Chybí přístup do databáze TOP (proměnné TOP_DB_HOST, TOP_DB_PORT, TOP_DB_USER a TOP_DB_PASSWORD v Coolify).',
  'import-top-bezi': 'Import TOP už běží, počkejte na jeho výsledek v historii.',
  'jedno-z': 'Položka balíčku musí mít vyplněnou Variantu (pevná položka), nebo Produkt (zákazník si vybere odstín).',
});

/** Chyba hodnoty pole: „Pole „Název“ je povinné.“ */
const CHYBY_POLE = Object.freeze({
  __proto__: null,
  povinne: 'je povinné.',
  dlouhe: 'je příliš dlouhé.',
  cislo: 'musí být číslo (desetinná čárka i tečka); cena nesmí být záporná.',
  url: 'musí být adresa začínající http:// nebo https://.',
  volba: 'obsahuje volbu, která v nabídce není.',
  datum: 'musí být platné datum.',
  vazba: 'odkazuje na záznam, který v sortimentu není, nebo jich má víc, než smí.',
  typ: 'One SEIL zatím neumí uložit.',
  'vazba-nenalezena': 'nemá záznam s takovým SKU, názvem ani ID. Vyberte ho z nabídky při psaní.',
  'vazba-nejednoznacna': 'má víc záznamů s takovým názvem. Vyberte ten správný z nabídky při psaní.',
  'sku-tvar': 'smí mít jen písmena bez diakritiky, číslice, tečku, podtržítko a pomlčku (nejvýš 40 znaků).',
  'sku-obsazene': 'už má jiný záznam sortimentu.',
  'slug-tvar': 'smí mít jen malá písmena bez diakritiky, číslice a pomlčky (drops-daisy).',
  'slug-obsazene': 'už má jiný záznam téže tabulky.',
});

const tvar = (n, t) => (n === 1 ? t[0] : n >= 2 && n <= 4 ? t[1] : t[2]);

/**
 * Interní sklad, jak ho vidí web: u Dílny spočítaný skladem One SEIL
 * (src/sortiment-sklad.js) místo uložené hodnoty. Vrací záznamy
 * s dosazenou hodnotou (beze změny, když e-shop sklad One SEIL nevydává).
 */
async function sDosazenymSkladem(sql, shop, schema, tabulka, zaznamy) {
  const sklad = await skladSortimentu(sql, shop.id, schema);
  if (!sklad || sklad.tabulka !== tabulka.klic) return zaznamy;
  return zaznamy.map((z) => ({
    ...z,
    pole: { ...z.pole, [sklad.pole]: sklad.kusy.get(String(z.pole.sku ?? '').trim().toUpperCase()) ?? 0 },
  }));
}
const ZAZNAMU = ['záznam', 'záznamy', 'záznamů'];

function hlaskaUlozeni(query) {
  const kod = parametr(query.saved);
  const n = Number.parseInt(parametr(query.n), 10) || 0;
  const prepocteno = Number.parseInt(parametr(query.prepocteno), 10) || 0;
  const protejsku = Number.parseInt(parametr(query.protejsku), 10) || 0;
  const dovetek = (protejsku ? ` Vazba upravena i na druhé straně: ${protejsku} ${tvar(protejsku, ZAZNAMU)}.` : '')
    + (prepocteno ? ` Přepočteno navázaných záznamů: ${prepocteno}.` : '');
  if (kod === 'ulozeno') return `Uloženo.${dovetek}`;
  if (kod === 'zalozeno') return `Založeno.${dovetek}`;
  if (kod === 'konkurent-pridan') return 'Konkurent je přidaný. Ceny se začnou číst do deseti minut, celý obchod projde za jeden až tři dny.';
  if (kod === 'konkurent-odebran') return 'Konkurent je odebraný i s cenami.';
  if (kod === 'beze-zmen') return 'Beze změny, nic se neuložilo.';
  if (kod === 'import-top-spusten') return 'Import TOP běží na pozadí (databáze TOP odpovídá do půl minuty). Výsledek bude v historii importů na kartě Napojení webu, obnovte stránku.';
  if (kod === 'import-spusten') return 'Import Vlna-Hep běží na pozadí (feed se stahuje až 2 minuty). Výsledek bude v historii importů na kartě Napojení webu, obnovte stránku.';
  if (kod === 'zobrazeno') return `Zobrazeno na webu: ${n} ${tvar(n, ZAZNAMU)}.${dovetek}`;
  if (kod === 'skryto') return `Skryto na webu: ${n} ${tvar(n, ZAZNAMU)}.${dovetek}`;
  return null;
}

/** Parametry hlášky po uložení: počty přepočtených záznamů a protějšků. */
function parametryPoctu(vysledek) {
  const dotaz = {};
  if (vysledek.prepocteno) dotaz.prepocteno = String(vysledek.prepocteno);
  if (vysledek.protejsku) dotaz.protejsku = String(vysledek.protejsku);
  return dotaz;
}

/** Výchozí tabulka seznamu: produkty, když je schéma má. */
const vychoziTabulka = (schema) => tabulkaSchematu(schema, 'produkty') ?? schema.tabulky[0];

export default async function obchodSortimentRoutes(fastify) {
  const sql = getDb();

  /** E-shopy se sortimentem v rozsahu člověka. */
  const eshopy = async (user) => (await eshopySortimentu(sql)).map(sVzhledem).filter((e) => vidiEshop(user, e.id));

  /** E-shopy s katalogem One SEIL (migrace 070) pro společný přepínač na stránce. */
  const eshopyKatalogu = async (user) => (await sql`
    SELECT s.id, s.slug, s.name, s.url, s.active, s.logo_mark_url, s.color_primary
      FROM shop_katalog k JOIN shops s ON s.id = k.shop_id
     ORDER BY s.name, s.id`).map(sVzhledem).filter((e) => vidiEshop(user, e.id));

  /** Adresa detailu záznamu podle veřejného ID, s dotazem (bez „?“). */
  const adresaZaznamu = (publicId, dotaz = '') => `${CESTA}/${publicId}${dotaz ? `?${dotaz}` : ''}`;

  /**
   * Záznam z adresy v rozsahu člověka: podle veřejného ID, nebo ze staré
   * adresy podle ID rec… (při shodě ID ve dvou e-shopech podle ?eshop).
   * `stara` = adresa s rec…, GET ji přesměruje.
   */
  async function zaznamZAdresy(request, slug) {
    const zid = String(request.params.zid ?? '');
    const verejne = jeVerejneId(zid);
    if (!verejne && !VZOR_ID.test(zid)) return null;
    const radky = await sql`
      SELECT z.shop_id, z.id, z.public_id, z.tabulka, z.pole, z.zmeneno::text AS verze, z.vytvoreno, z.zmeneno
        FROM sortiment_zaznamy z WHERE ${verejne ? sql`z.public_id = ${zid}` : sql`z.id = ${zid}`}`;
    const vidi = radky.filter((r) => vidiEshop(request.user, r.shop_id));
    if (!vidi.length) return null;
    const seznamEshopu = await eshopy(request.user);
    const podleSlugu = !verejne && slug ? seznamEshopu.find((e) => e.slug === slug) : null;
    const z = podleSlugu ? vidi.find((r) => r.shop_id === podleSlugu.id) : vidi.length === 1 ? vidi[0] : null;
    if (!z) return null;
    const shop = seznamEshopu.find((e) => e.id === z.shop_id);
    return shop ? { z, shop, stara: !verejne } : null;
  }

  /**
   * Pole záznamu pro šablonu: definice, hodnota, důvod zámku a u vazby, jak
   * se vybírá. Jednoduchá vazba nabídkou s hledáním (vyber.js) do
   * MAX_VOLEB_VAZBY záznamů, vazba na víc záznamů zaškrtávátky do
   * MAX_ZASKRTNUTI_VAZBY; jinak výběrem psaním (dnešní vazby zaškrtnuté,
   * další záznam podle SKU, názvu nebo ID, návrhy z /hledat).
   */
  async function poleProSablonu(shop, schema, tabulka, hodnoty, { novy = false } = {}) {
    const pocet = await poctyTabulek(sql, shop.id);
    const pole = tabulka.pole.map((p) => ({ def: p, hodnota: hodnoty[p.klic], proc: procNeupravit(schema, tabulka, p, { novy }) }));
    for (const p of pole) {
      if (p.def.typ !== 'odkaz' || p.proc) continue;
      const cil = pocet[p.def.tabulka] ?? 0;
      if (p.def.jeden ? cil <= MAX_VOLEB_VAZBY : cil <= MAX_ZASKRTNUTI_VAZBY) p.moznosti = await moznostiVazby(sql, shop.id, schema, p.def.tabulka);
      if (!p.moznosti) p.hledani = true;
      const prot = protejsekVazby(schema, tabulka, p.def);
      if (prot && !prot.nejasny) p.protejsek = `${prot.tabulka.nazev} → ${prot.pole.nazev}`;
    }
    return pole;
  }

  // ── Seznam záznamů jedné tabulky ─────────────────────────────
  fastify.get('/obchod/katalog/sortiment', async (request, reply) => {
    const [seznamEshopu, katalogy] = await Promise.all([eshopy(request.user), eshopyKatalogu(request.user)]);
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = seznamEshopu.find((e) => e.slug === slug) ?? (slug ? null : seznamEshopu[0] ?? null);
    if (slug && !shop) return reply.code(404).send('E-shop nemá sortiment v One SEIL');
    const prepinac = [
      ...katalogy.map((e) => ({ ...e, href: `${KATALOG}?eshop=${encodeURIComponent(e.slug)}` })),
      ...seznamEshopu.map((e) => ({ ...e, href: `${CESTA}?eshop=${encodeURIComponent(e.slug)}` })),
    ].sort((a, b) => a.name.localeCompare(b.name, 'cs'));

    let data = null;
    if (shop) {
      const schema = schemaWebu(shop.schema_webu);
      const tabulka = tabulkaSchematu(schema, parametr(request.query.t)) ?? vychoziTabulka(schema);
      const q = parametr(request.query.q).slice(0, 100);
      // Filtr vazby „pole:rec…“ (odkaz z detailu: všechny varianty produktu).
      const [vazbaPole, vazbaId] = parametr(request.query.vazba).split(':');
      const poleVazby = tabulka.pole.find((p) => p.klic === vazbaPole && p.typ === 'odkaz');
      const vazba = poleVazby && VZOR_ID.test(vazbaId ?? '') ? { pole: poleVazby.klic, id: vazbaId } : null;

      // Bez volby v adrese jen to, co je na webu; odkaz z detailu (všechny
      // varianty produktu) ukáže i skryté.
      const vychoziZobrazeno = !maZobrazeni(tabulka) ? '' : vazba ? 'vse' : 'ano';
      const zobrazeno = vychoziZobrazeno && ['ano', 'ne', 'vse'].includes(parametr(request.query.zobrazeno))
        ? parametr(request.query.zobrazeno) : vychoziZobrazeno;

      const filtry = await filtryTabulky(sql, shop.id, schema, tabulka);
      filtry.pole = filtry.pole.filter((f) => f.pole.klic !== vazba?.pole);
      const hodnoty = {};
      for (const f of filtry.pole) {
        const h = parametr(request.query[`f_${f.pole.klic}`]);
        if (f.volby.some(([v]) => v === h)) hodnoty[f.pole.klic] = h;
      }
      const sklad = filtry.sklad && ['ano', 'ne'].includes(parametr(request.query.sklad)) ? parametr(request.query.sklad) : '';
      const cenove = cenoveSloupce(schema, tabulka);
      filtry.ceny = filtryCen(cenove);
      const filtrCen = filtry.ceny.some(([k]) => k === parametr(request.query.ceny)) ? parametr(request.query.ceny) : '';
      const razeni = razeniCen(cenove, parametr(request.query.razeni));

      const vyber = { q, vazba, hodnoty, sklad: sklad ? { pole: filtry.sklad[0], je: sklad === 'ano' } : null };
      const dotaz = seznamZaznamu(sql, shop.id, tabulka, { ...vyber, zobrazeno });
      // Ceny se počítají mimo databázi: filtr a řazení podle nich potřebují celý výběr.
      let vsechny = null;
      if (filtrCen || razeni) {
        vsechny = await dotaz.vsechny();
        const cenyVsech = filtrCen || razeni.klic !== 'nazev' ? await cenySeznamu(sql, shop.id, schema, tabulka, vsechny) : new Map();
        vsechny = vsechny.map((z) => ({ zaznam: z, titulek: titulekZaznamu(tabulka, z), ceny: cenyVsech.get(z.id) }));
        if (filtrCen) vsechny = vsechny.filter((z) => splnujeFiltrCen(filtrCen, z.ceny));
        if (razeni) vsechny = seradCeny(vsechny, razeni);
      }
      const [celkem, skrytych, pocty, vazbaNazev] = await Promise.all([
        vsechny ? vsechny.length : dotaz.pocet(),
        // Hledaný kus může být skrytý: seznam na to upozorní.
        q && zobrazeno === 'ano' && !filtrCen ? seznamZaznamu(sql, shop.id, tabulka, { ...vyber, zobrazeno: 'ne' }).pocet() : 0,
        poctyTabulek(sql, shop.id),
        vazba ? titulkyZaznamu(sql, shop.id, schema, [vazba.id]) : null,
      ]);
      const strany = strankovani({
        cesta: CESTA, query: request.query, celkem, naStranku: NA_STRANKU,
        zachovat: ['q', 'zobrazeno', 'vazba', ...filtry.pole.map((f) => `f_${f.pole.klic}`), 'sklad', 'ceny', 'razeni'], pevne: { eshop: shop.slug, t: tabulka.klic },
      });
      const zaznamy = await sDosazenymSkladem(sql, shop, schema, tabulka, vsechny
        ? vsechny.slice(strany.offset, strany.offset + strany.naStranku).map((z) => z.zaznam)
        : await dotaz.zaznamy(strany.offset, strany.naStranku));
      const ceny = await cenySeznamu(sql, shop.id, schema, tabulka, zaznamy);
      const sloupce = sloupceTabulky(schema, tabulka).filter((p) => p.klic !== cenove?.pole && p.klic !== 'sku');
      const odkazy = sloupce.filter((p) => p.typ === 'odkaz').flatMap((p) => zaznamy.flatMap((z) => z.pole[p.klic] ?? []));
      const tituly = await titulkyZaznamu(sql, shop.id, schema, odkazy);
      data = {
        schema, tabulka, q, zobrazeno, vychoziZobrazeno, vazba, filtry, hodnoty, sklad, filtrCen, razeni, skrytych, strany, pocty, sloupce, tituly, cenove, ceny,
        obrazky: maObrazky(tabulka),
        novy: `${CESTA}/novy?eshop=${encodeURIComponent(shop.slug)}&t=${encodeURIComponent(tabulka.klic)}`,
        vazbaPopis: vazba ? `${poleVazby.nazev}: ${vazbaNazev.get(vazba.id)?.titulek ?? vazba.id}` : null,
        zaznamy: zaznamy.map((z) => ({ ...z, titulek: titulekZaznamu(tabulka, z), obrazek: obrazkyZaznamu(tabulka, z.pole, shop.url)[0] ?? null })),
        klicTitulku: klicTitulku(tabulka),
        hromadne: maZobrazeni(tabulka),
      };
    }

    // Napojení webu vidí jen správce.
    const napojeni = shop && request.user.is_admin
      ? {
        ...(await napojeniWebu(sql, shop)),
        feedVlnaHep: shop.schema_webu === 'dilna' ? Boolean(adresaFeedu()) : null,
        pristupTop: shop.schema_webu === 'toneracek' ? Boolean(nastaveniTop()) : null,
      }
      : null;

    const konkurenti = shop && request.user.is_admin ? await konkurentiEshopu(sql, shop.id) : null;

    return reply.view('pages/obchod/sortiment.ejs', {
      pageTitle: 'Katalog', currentPath: KATALOG, user: request.user,
      shop, prepinac, data, textHodnoty, textRozsahu, PODIL_MIMO, napojeni, konkurenti, MAX_KONKURENTU,
      ulozeno: hlaskaUlozeni(request.query),
      error: CHYBY[parametr(request.query.error)] || null,
      extraCss: OBCHOD_CSS, extraJs: OBCHOD_JS,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Hromadné zobrazení a skrytí ──────────────────────────────
  fastify.post('/obchod/katalog/sortiment/hromadne', async (request, reply) => {
    const b = request.body ?? {};
    const slug = parametr(b.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop) return reply.code(404).send('E-shop nemá sortiment v One SEIL');
    // Návrat jen na seznam téhož e-shopu, nikam jinam.
    const zpetZTela = parametr(b.zpet);
    const zpet = zpetZTela.startsWith(`${CESTA}?`) ? zpetZTela : `${CESTA}?eshop=${encodeURIComponent(shop.slug)}`;
    const sDotazem = (dotaz) => {
      const u = new URL(zpet, 'http://x');
      for (const k of ['saved', 'error', 'n', 'prepocteno']) u.searchParams.delete(k);
      for (const [k, v] of Object.entries(dotaz)) u.searchParams.set(k, String(v));
      return `${u.pathname}?${u.searchParams}`;
    };
    const akce = parametr(b.akce);
    if (!['zobrazit', 'skryt'].includes(akce)) return reply.redirect(sDotazem({ error: 'akce' }));
    const ids = b.ids === undefined ? [] : [].concat(b.ids);
    const vysledek = await sql.begin((tx) => hromadneZobrazeni(tx, shop.id, parametr(b.t), ids, akce === 'zobrazit', { kdo: request.user.id }));
    if (vysledek.chyba) return reply.redirect(sDotazem({ error: vysledek.chyba }));
    return reply.redirect(sDotazem({ saved: akce === 'zobrazit' ? 'zobrazeno' : 'skryto', n: vysledek.zmeneno, prepocteno: vysledek.prepocteno }));
  });

  // ── Konkurenti pro cenu na trhu (jen správce) ────────────────
  fastify.post('/obchod/katalog/sortiment/konkurence', async (request, reply) => {
    if (!request.user.is_admin) return reply.code(403).send('Konkurenty mění jen správce.');
    const b = request.body ?? {};
    const slug = parametr(b.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop) return reply.code(404).send('E-shop nemá sortiment v One SEIL');
    const zpet = (dotaz) => reply.redirect(`${CESTA}?${new URLSearchParams({ eshop: shop.slug, ...dotaz })}`);
    const akce = parametr(b.akce);
    if (!['pridat', 'odebrat'].includes(akce)) return zpet({ error: 'akce' });
    const vysledek = akce === 'pridat'
      ? await sql.begin((tx) => pridejKonkurenta(tx, shop, parametr(b.domena), { kdo: request.user.id }))
      : await odeberKonkurenta(sql, shop.id, parametr(b.konkurent));
    if (vysledek.chyba) return zpet({ error: vysledek.chyba });
    return zpet({ saved: akce === 'pridat' ? 'konkurent-pridan' : 'konkurent-odebran' });
  });

  // ── Ruční import Vlna-Hep (jen správce, jen Dílna) ───────────
  // Běží na pozadí: feed se stahuje až 2 minuty. Pojistky (zmizelé položky,
  // velká změna ceny) jde povolit zaškrtnutím, jen pro tenhle běh.
  const bezicimporty = new Set();
  fastify.post('/obchod/katalog/sortiment/import-vlnahep', async (request, reply) => {
    if (!request.user.is_admin) return reply.code(403).send(CHYBY.spravce);
    const b = request.body ?? {};
    const slug = parametr(b.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop || shop.schema_webu !== 'dilna') return reply.code(404).send('E-shop nemá sortiment Dílny');
    const zpet = (dotaz) => reply.redirect(`${CESTA}?${new URLSearchParams({ eshop: shop.slug, ...dotaz })}`);
    const adresa = adresaFeedu();
    if (!adresa) return zpet({ error: 'import-bez-feedu' });
    if (bezicimporty.has(shop.id)) return zpet({ error: 'import-bezi' });
    bezicimporty.add(shop.id);
    const zaskrtnuto = (v) => ['1', 'on', 'true'].includes(parametr(v));
    void spustImportVlnaHep(sql, shop.id, {
      adresa, kdo: request.user.id, rucne: true, log: request.log,
      cenyJdou: zaskrtnuto(b.ceny), vyraditJde: zaskrtnuto(b.vyradit),
    }).finally(() => bezicimporty.delete(shop.id));
    return zpet({ saved: 'import-spusten' });
  });

  // ── Ruční import TOP (jen správce, jen Toneráček) ─────────────
  // Běží na pozadí jako import Vlna-Hep (src/sortiment-top.js). Pojistky
  // jde povolit zaškrtnutím pro tenhle běh.
  const beziciTop = new Set();
  fastify.post('/obchod/katalog/sortiment/import-top', async (request, reply) => {
    if (!request.user.is_admin) return reply.code(403).send(CHYBY.spravce);
    const b = request.body ?? {};
    const slug = parametr(b.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop || shop.schema_webu !== 'toneracek') return reply.code(404).send('E-shop nemá sortiment Toneráčku');
    const zpet = (dotaz) => reply.redirect(`${CESTA}?${new URLSearchParams({ eshop: shop.slug, ...dotaz })}`);
    const nastaveni = nastaveniTop();
    if (!nastaveni) return zpet({ error: 'import-top-bez-pristupu' });
    if (beziciTop.has(shop.id)) return zpet({ error: 'import-top-bezi' });
    beziciTop.add(shop.id);
    const zaskrtnuto = (v) => ['1', 'on', 'true'].includes(parametr(v));
    void spustImportTop(sql, shop.id, {
      nastaveni, kdo: request.user.id, rucne: true, log: request.log,
      cenyJdou: zaskrtnuto(b.ceny), vyraditJde: zaskrtnuto(b.vyradit),
    }).finally(() => beziciTop.delete(shop.id));
    return zpet({ saved: 'import-top-spusten' });
  });

  // ── Návrhy záznamů pro výběr vazby psaním ────────────────────
  fastify.get('/obchod/katalog/sortiment/hledat', async (request, reply) => {
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop) return reply.code(404).send({ zaznamy: [] });
    const tabulka = tabulkaSchematu(schemaWebu(shop.schema_webu), parametr(request.query.t));
    const q = parametr(request.query.q).trim().slice(0, 100);
    reply.header('Cache-Control', 'no-store');
    if (!tabulka || q.length < 2) return { zaznamy: [] };
    return { zaznamy: await navrhyZaznamu(sql, shop.id, tabulka, q) };
  });

  // ── Nový záznam ──────────────────────────────────────────────
  /** Stránka nového záznamu; po chybě s hodnotami, které člověk vyplnil (`telo`). */
  async function stranaNoveho(request, reply, shop, tabulka, { telo = null, error = null } = {}) {
    const schema = schemaWebu(shop.schema_webu);
    // Hodnoty z odeslaného formuláře zpátky do polí (vazby jen platná ID, čísla jako text).
    const hodnoty = {};
    const pridat = {};
    if (telo) {
      for (const p of tabulka.pole) {
        const v = telo[`p_${p.klic}`];
        if (v === undefined) continue;
        if (p.typ === 'odkaz' || p.typ === 'viceVoleb') hodnoty[p.klic] = [].concat(v).map(String).filter((x) => p.typ !== 'odkaz' || VZOR_ID.test(x));
        else if (p.typ === 'zaskrtavaci') hodnoty[p.klic] = ['1', 'on', 'true'].includes(String([].concat(v).pop()));
        else hodnoty[p.klic] = String([].concat(v).pop());
        if (p.typ === 'odkaz') pridat[p.klic] = parametr(telo[`pridat_${p.klic}`]).slice(0, 300);
      }
    }
    const pole = (await poleProSablonu(shop, schema, tabulka, hodnoty, { novy: true })).filter((p) => !p.proc);
    const tituly = await titulkyZaznamu(sql, shop.id, schema, pole.filter((p) => p.def.typ === 'odkaz').flatMap((p) => p.hodnota ?? []));
    return reply.code(error ? 422 : 200).view('pages/obchod/sortiment-novy.ejs', {
      pageTitle: `Nový záznam: ${tabulka.nazev}`, currentPath: KATALOG, user: request.user,
      shop, schema, tabulka, pole, tituly, pridat, textHodnoty, error,
      seznam: `${CESTA}?eshop=${encodeURIComponent(shop.slug)}&t=${encodeURIComponent(tabulka.klic)}`,
      extraCss: OBCHOD_CSS,
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/obchod/katalog/sortiment/novy', async (request, reply) => {
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop) return reply.code(404).send('E-shop nemá sortiment v One SEIL');
    const tabulka = tabulkaSchematu(schemaWebu(shop.schema_webu), parametr(request.query.t));
    if (!tabulka) return reply.code(404).send('Tabulka v sortimentu není');
    return stranaNoveho(request, reply, shop, tabulka);
  });

  fastify.post('/obchod/katalog/sortiment/novy', async (request, reply) => {
    const b = request.body ?? {};
    const slug = parametr(b.eshop).toLowerCase();
    const shop = (await eshopy(request.user)).find((e) => e.slug === slug);
    if (!shop) return reply.code(404).send('E-shop nemá sortiment v One SEIL');
    const schema = schemaWebu(shop.schema_webu);
    const tabulka = tabulkaSchematu(schema, parametr(b.t));
    if (!tabulka) return reply.code(404).send('Tabulka v sortimentu není');
    const vysledek = await sql.begin((tx) => zalozZaznam(tx, shop.id, tabulka.klic, b, { kdo: request.user.id }));
    if (vysledek.chyba) {
      const chybnePole = tabulka.pole.find((p) => p.klic === vysledek.pole);
      const error = CHYBY_POLE[vysledek.chyba] && chybnePole ? `Pole „${chybnePole.nazev}“ ${CHYBY_POLE[vysledek.chyba]}` : CHYBY[vysledek.chyba] || 'Záznam se nepodařilo založit.';
      return stranaNoveho(request, reply, shop, tabulka, { telo: b, error });
    }
    return reply.redirect(adresaZaznamu(vysledek.publicId, new URLSearchParams({ saved: 'zalozeno', ...parametryPoctu(vysledek) }).toString()));
  });

  // ── Detail záznamu ───────────────────────────────────────────
  // Záložky: Údaje (formulář režimu úprav, jediná s tužkou), Fotky (jen
  // tabulka s obrázkem), Vazby (zpětné vazby, jen když nějaké jsou),
  // Vypočtené a systémové, Historie. Údaje jsou první, takže chyba i hláška
  // po uložení otevřou formulář bez ?tab.
  fastify.get('/obchod/katalog/sortiment/:zid', async (request, reply) => {
    const nalez = await zaznamZAdresy(request, parametr(request.query.eshop).toLowerCase());
    if (!nalez) return reply.code(404).send('Záznam nenalezen');
    if (nalez.stara) {
      const dotaz = new URLSearchParams(dotazAdresy(request.url).slice(1));
      dotaz.delete('eshop');
      return reply.redirect(adresaZaznamu(nalez.z.public_id, dotaz.toString()));
    }
    const { shop } = nalez;
    const schema = schemaWebu(shop.schema_webu);
    const tabulka = tabulkaSchematu(schema, nalez.z.tabulka);
    if (!tabulka) return reply.code(404).send('Záznam nenalezen');
    const [z] = await sDosazenymSkladem(sql, shop, schema, tabulka, [nalez.z]);

    const pole = await poleProSablonu(shop, schema, tabulka, z.pole);
    const odkazy = pole.filter((p) => p.def.typ === 'odkaz').flatMap((p) => p.hodnota ?? []);
    const [tituly, zpetne, historie] = await Promise.all([
      titulkyZaznamu(sql, shop.id, schema, odkazy),
      zpetneVazby(sql, shop.id, schema, z),
      sql`
        SELECT u.druh, u.text, u.detail, u.created_at, us.first_name, us.last_name
          FROM sortiment_udalosti u LEFT JOIN users us ON us.id = u.created_by
         WHERE u.shop_id = ${shop.id} AND u.zaznam_id = ${z.id}
         ORDER BY u.created_at DESC, u.id DESC LIMIT 30`,
    ]);
    // Vypočtené pole, které nejde přepsat, a systémová pole patří na vlastní záložku.
    const jeVypoctene = (p) => SYSTEMOVE.includes(p.def.typ) || (p.def.typ === 'vypocet' && p.proc);
    const udaje = pole.filter((p) => !jeVypoctene(p));
    const vypoctene = pole.filter(jeVypoctene);
    const obrazky = obrazkyZaznamu(tabulka, z.pole, shop.url);

    const zalozky = [['udaje', 'Údaje', null]];
    if (maObrazky(tabulka)) zalozky.push(['obrazky', 'Fotky', obrazky.length]);
    if (zpetne.length) zalozky.push(['vazby', 'Vazby', zpetne.reduce((n, v) => n + v.celkem, 0)]);
    zalozky.push(['vypoctene', 'Vypočtené', null], ['historie', 'Historie', null]);
    const tab = zalozka(zalozky, parametr(request.query.tab));

    const kodChyby = parametr(request.query.error);
    const chybnePole = tabulka.pole.find((p) => p.klic === parametr(request.query.pole));
    const error = CHYBY_POLE[kodChyby] && chybnePole ? `Pole „${chybnePole.nazev}“ ${CHYBY_POLE[kodChyby]}` : CHYBY[kodChyby] || null;

    return reply.view('pages/obchod/sortiment-zaznam.ejs', {
      pageTitle: titulekZaznamu(tabulka, z), currentPath: KATALOG, user: request.user,
      shop, schema, tabulka, z, pole, udaje, vypoctene, obrazky, tituly, zpetne, historie, textHodnoty,
      zalozky, tab,
      titulek: titulekZaznamu(tabulka, z),
      url: adresaZaznamu(z.public_id),
      seznam: `${CESTA}?eshop=${encodeURIComponent(shop.slug)}&t=${encodeURIComponent(tabulka.klic)}`,
      rezimUprav: tab === 'udaje' && rezimUprav(request.query),
      ulozeno: hlaskaUlozeni(request.query),
      error,
      extraCss: OBCHOD_CSS, extraJs: OBCHOD_JS,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Uložení záznamu ──────────────────────────────────────────
  fastify.post('/obchod/katalog/sortiment/:zid', async (request, reply) => {
    const b = request.body ?? {};
    const nalez = await zaznamZAdresy(request, parametr(b.eshop).toLowerCase());
    if (!nalez) return reply.code(404).send('Záznam nenalezen');
    const { z, shop } = nalez;
    const vysledek = await sql.begin((tx) => ulozZaznam(tx, shop.id, z.id, b, { kdo: request.user.id }));
    if (vysledek.chyba) {
      const dotaz = new URLSearchParams({ error: vysledek.chyba });
      if (vysledek.pole) dotaz.set('pole', vysledek.pole);
      if (vysledek.chyba !== 'soubeh') dotaz.set('upravit', '1');
      return reply.redirect(adresaZaznamu(z.public_id, dotaz.toString()));
    }
    const dotaz = new URLSearchParams({ saved: vysledek.zmeny.length ? 'ulozeno' : 'beze-zmen', ...parametryPoctu(vysledek) });
    return reply.redirect(adresaZaznamu(z.public_id, dotaz.toString()));
  });
}
