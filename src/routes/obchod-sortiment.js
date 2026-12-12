// Obchod → Katalog pro e-shopy se sortimentem v One SEIL (Dílna Vlněnka,
// Toneráček; migrace 075, etapa P3 vypnutí Airtable): seznam záznamů po
// tabulkách s hledáním, filtry a stránkováním, detail záznamu v režimu úprav
// („tužka → Uložit“) a hromadné zobrazení a skrytí na webu. Co jde upravit
// a jak se zapisuje, řeší src/sortiment-sprava.js.
//
// Strážce rout (src/server.js) pustí /obchod/katalog* jen s právem
// obchod.katalog. Rozsah e-shopů hlídá strážce rozsahu (záznam podle :zid,
// parametr eshop) a seznam sám přes vidiEshop. Žádná routa tu není pod /api
// a cesty jsou zapsané doslova: strážce i test katalogu přístupů je hledají
// v registracích.

import { getDb } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { parametr, strankovani } from '../strankovani.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { vidiEshop } from '../rozsah-eshopu.js';
import { VZOR_ID, schemaWebu, tabulkaSchematu } from '../sortiment.js';
import {
  MAX_ZASKRTNUTI_VAZBY, PROC_AIRTABLE, eshopySortimentu, hromadneZobrazeni, klicTitulku, maZobrazeni, moznostiVazby,
  poctyTabulek, procNeupravit, seznamZaznamu, sloupceTabulky, textHodnoty, titulekZaznamu, titulkyZaznamu,
  ulozZaznam, zpetneVazby,
} from '../sortiment-sprava.js';

const CESTA = '/obchod/katalog/sortiment';
const KATALOG = '/obchod/katalog';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';
const NA_STRANKU = 50;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = Object.freeze({
  __proto__: null,
  eshop: 'E-shop nemá sortiment v One SEIL.',
  nenalezeno: 'Záznam v sortimentu není.',
  soubeh: 'Záznam mezitím změnil někdo jiný nebo import. Úpravu jsme neuložili: zkontrolujte hodnoty a zopakujte ji.',
  vyber: 'Vyberte aspoň jeden záznam (nejvýš 500).',
  airtable: 'Hromadně zobrazit a skrýt jde až po přepnutí sortimentu na One SEIL. Do té doby by změnu vrátil import z Airtable.',
  tabulka: 'Tahle tabulka nemá pole Zobrazeno na webu.',
  akce: 'Neznámá hromadná akce.',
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
});

const tvar = (n, t) => (n === 1 ? t[0] : n >= 2 && n <= 4 ? t[1] : t[2]);
const ZAZNAMU = ['záznam', 'záznamy', 'záznamů'];

function hlaskaUlozeni(query) {
  const kod = parametr(query.saved);
  const n = Number.parseInt(parametr(query.n), 10) || 0;
  const prepocteno = Number.parseInt(parametr(query.prepocteno), 10) || 0;
  const dovetek = prepocteno ? ` Přepočteno navázaných záznamů: ${prepocteno}.` : '';
  if (kod === 'ulozeno') return `Uloženo.${dovetek}`;
  if (kod === 'beze-zmen') return 'Beze změny, nic se neuložilo.';
  if (kod === 'zobrazeno') return `Zobrazeno na webu: ${n} ${tvar(n, ZAZNAMU)}.${dovetek}`;
  if (kod === 'skryto') return `Skryto na webu: ${n} ${tvar(n, ZAZNAMU)}.${dovetek}`;
  return null;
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

  const adresaZaznamu = (slug, id, dotaz = '') => `${CESTA}/${id}?eshop=${encodeURIComponent(slug)}${dotaz ? `&${dotaz}` : ''}`;

  /** Záznam z adresy: podle ID v rozsahu člověka, při shodě ID ve dvou e-shopech podle ?eshop. */
  async function zaznamZAdresy(request, slug) {
    const zid = String(request.params.zid ?? '');
    if (!VZOR_ID.test(zid)) return null;
    const radky = await sql`
      SELECT z.shop_id, z.id, z.tabulka, z.pole, z.zmeneno::text AS verze, z.vytvoreno, z.zmeneno
        FROM sortiment_zaznamy z WHERE z.id = ${zid}`;
    const vidi = radky.filter((r) => vidiEshop(request.user, r.shop_id));
    if (!vidi.length) return null;
    const seznamEshopu = await eshopy(request.user);
    const podleSlugu = slug ? seznamEshopu.find((e) => e.slug === slug) : null;
    const z = podleSlugu ? vidi.find((r) => r.shop_id === podleSlugu.id) : vidi.length === 1 ? vidi[0] : null;
    if (!z) return null;
    const shop = seznamEshopu.find((e) => e.id === z.shop_id);
    return shop ? { z, shop } : null;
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
      const zobrazeno = maZobrazeni(tabulka) && ['ano', 'ne'].includes(parametr(request.query.zobrazeno)) ? parametr(request.query.zobrazeno) : '';
      // Filtr vazby „pole:rec…“ (odkaz z detailu: všechny varianty produktu).
      const [vazbaPole, vazbaId] = parametr(request.query.vazba).split(':');
      const poleVazby = tabulka.pole.find((p) => p.klic === vazbaPole && p.typ === 'odkaz');
      const vazba = poleVazby && VZOR_ID.test(vazbaId ?? '') ? { pole: poleVazby.klic, id: vazbaId } : null;

      const dotaz = seznamZaznamu(sql, shop.id, tabulka, { q, zobrazeno, vazba });
      const [celkem, pocty, vazbaNazev] = await Promise.all([
        dotaz.pocet(),
        poctyTabulek(sql, shop.id),
        vazba ? titulkyZaznamu(sql, shop.id, schema, [vazba.id]) : null,
      ]);
      const strany = strankovani({
        cesta: CESTA, query: request.query, celkem, naStranku: NA_STRANKU,
        zachovat: ['q', 'zobrazeno', 'vazba'], pevne: { eshop: shop.slug, t: tabulka.klic },
      });
      const zaznamy = await dotaz.zaznamy(strany.offset, strany.naStranku);
      const sloupce = sloupceTabulky(schema, tabulka);
      const odkazy = sloupce.filter((p) => p.typ === 'odkaz').flatMap((p) => zaznamy.flatMap((z) => z.pole[p.klic] ?? []));
      const tituly = await titulkyZaznamu(sql, shop.id, schema, odkazy);
      data = {
        schema, tabulka, q, zobrazeno, vazba, strany, pocty, sloupce, tituly,
        vazbaPopis: vazba ? `${poleVazby.nazev}: ${vazbaNazev.get(vazba.id)?.titulek ?? vazba.id}` : null,
        zaznamy: zaznamy.map((z) => ({ ...z, titulek: titulekZaznamu(tabulka, z) })),
        klicTitulku: klicTitulku(tabulka),
        hromadne: maZobrazeni(tabulka),
        hromadneJde: maZobrazeni(tabulka) && shop.zdroj === 'one-seil',
      };
    }

    return reply.view('pages/obchod/sortiment.ejs', {
      pageTitle: 'Katalog', currentPath: KATALOG, user: request.user,
      shop, prepinac, data, textHodnoty,
      ulozeno: hlaskaUlozeni(request.query),
      error: CHYBY[parametr(request.query.error)] || null,
      extraCss: OBCHOD_CSS,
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

  // ── Detail záznamu ───────────────────────────────────────────
  fastify.get('/obchod/katalog/sortiment/:zid', async (request, reply) => {
    const nalez = await zaznamZAdresy(request, parametr(request.query.eshop).toLowerCase());
    if (!nalez) return reply.code(404).send('Záznam nenalezen');
    const { z, shop } = nalez;
    const schema = schemaWebu(shop.schema_webu);
    const tabulka = tabulkaSchematu(schema, z.tabulka);
    if (!tabulka) return reply.code(404).send('Záznam nenalezen');

    const pole = tabulka.pole.map((p) => ({ def: p, hodnota: z.pole[p.klic], proc: procNeupravit(schema, tabulka, p, shop.zdroj) }));
    // Možnosti vazeb, které jdou upravit; nad MAX_VOLEB_VAZBY zůstane vazba jen ke čtení.
    for (const p of pole) {
      if (p.def.typ !== 'odkaz' || p.proc) continue;
      p.moznosti = await moznostiVazby(sql, shop.id, schema, p.def.tabulka);
      if (!p.moznosti) p.proc = 'Cílová tabulka má příliš mnoho záznamů na výběr.';
      else if (!p.def.jeden && p.moznosti.length > MAX_ZASKRTNUTI_VAZBY) p.vyberVice = true;
    }
    // Důvod u pole jen tam, kde se liší od hlášky nahoře (do přepnutí platí pro skoro všechna).
    for (const p of pole) p.hint = p.proc && p.proc !== PROC_AIRTABLE ? p.proc : null;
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

    const kodChyby = parametr(request.query.error);
    const chybnePole = tabulka.pole.find((p) => p.klic === parametr(request.query.pole));
    const error = CHYBY_POLE[kodChyby] && chybnePole ? `Pole „${chybnePole.nazev}“ ${CHYBY_POLE[kodChyby]}` : CHYBY[kodChyby] || null;

    return reply.view('pages/obchod/sortiment-zaznam.ejs', {
      pageTitle: titulekZaznamu(tabulka, z), currentPath: KATALOG, user: request.user,
      shop, schema, tabulka, z, pole, tituly, zpetne, historie, textHodnoty,
      titulek: titulekZaznamu(tabulka, z),
      url: adresaZaznamu(shop.slug, z.id),
      seznam: `${CESTA}?eshop=${encodeURIComponent(shop.slug)}&t=${encodeURIComponent(tabulka.klic)}`,
      rezimUprav: rezimUprav(request.query),
      ulozeno: hlaskaUlozeni(request.query),
      error,
      extraCss: OBCHOD_CSS,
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
      return reply.redirect(adresaZaznamu(shop.slug, z.id, dotaz.toString()));
    }
    const dotaz = new URLSearchParams({ saved: vysledek.zmeny.length ? 'ulozeno' : 'beze-zmen' });
    if (vysledek.prepocteno) dotaz.set('prepocteno', String(vysledek.prepocteno));
    return reply.redirect(adresaZaznamu(shop.slug, z.id, dotaz.toString()));
  });
}
