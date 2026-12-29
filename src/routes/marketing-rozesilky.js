/**
 * Marketing → Emailing (migrace 088 a 089): rozesílky e-shopu, automatický
 * e-mail po objednávce, publikum (nahrané kontakty) a odhlášené adresy.
 * Logika je v src/rozesilky.js, src/email-po-objednavce.js
 * a src/emailing-publikum.js, tady jsou formuláře a vykreslení. Adresy
 * zůstaly pod /marketing/rozesilky (právo marketing.rozesilky), změnil se
 * jen název záložky.
 *
 * Přístup hlídá matice (`marketing.rozesilky`, všechny adresy jsou pod
 * /marketing/rozesilky). E-shop se volí `?eshop=<slug>`; kdo vidí jen vybrané
 * e-shopy, nedostane cizí rozesílku ani podle id (404).
 */

import { getDb } from '../db.js';
import { BrandIncompleteError, shopBrand } from '../brand.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { vidiEshop } from '../rozsah-eshopu.js';
import { parametr, strankovani } from '../strankovani.js';
import { jeVerejneId } from '../verejne-id.js';
import {
  ChybaRozesilky, LIMITY, SEGMENTY, chybyObsahu, dorucCekajici, dostupneSegmenty, nahledEmailu, normalizujEmail, obsahZFormulare,
  kampanRozesilky, odhlasitAdresu, podkladNahledu, poctyPrijemcu, posliTest, prehledPrijemcu, prihlasitAdresu, spustRozeslani, testAktualni, zkusitZnovu,
} from '../rozesilky.js';
import {
  DO_HODINY, OD_HODINY, OKNO_DNI, ROZESTUP_DNI, nastaveniPoObjednavce, prehledPoObjednavce, procPoObjednavce, ulozNastaveni, vychoziPro,
} from '../email-po-objednavce.js';
import { OKNO_DNI as OKNO_VYSLEDKU_DNI, vysledekRozesilky, vysledkyRozesilek } from '../rozesilky-vysledky.js';
import { MAX_ZDROJ, kontaktyZCsv, nahrajKontakty, normalizujZdroj, prehledPublika, smazNahrani } from '../emailing-publikum.js';

const ZAKLAD = '/marketing/rozesilky';
const VYCHOZI_ESHOP = 'dilnavlnenka';
const EXTRA_JS = '<script src="/static/js/rozesilky.js"></script>';

/** Text chyby pro hlášku na stránce (?error=…). Map, ať ?error=__proto__ nenajde nic. */
export const CHYBY = new Map([
  ['obsah', 'Rozesílka není úplná: vyplňte předmět, nadpis a text.'],
  ['adresa', 'Adresa pro test není platná.'],
  ['test', 'Testovací e-mail neodešel. Podrobnosti jsou v logu.'],
  ['znacka', 'E-shop nemá v Nastavení → Eshopy vyplněnou identitu e-mailů (odesílatel, web).'],
  ['uz-spustena', 'Rozesílka už byla spuštěna, upravit ani spustit znovu nejde.'],
  ['bez-prijemcu', 'Segment nemá žádného příjemce (nebo jsou všichni odhlášení).'],
  ['potvrzeni', 'Pro rozeslání zaškrtněte potvrzení s počtem příjemců.'],
  ['dni', 'Počet dní musí být od 7 do 120.'],
  ['zapnout', 'Zapnout jde jen s vyplněným předmětem, nadpisem a textem.'],
  ['email', 'Zadejte platnou e-mailovou adresu.'],
  ['bez-testu', 'Nejdřív si pošlete test uložené verze. Po každém uložení je potřeba nový test.'],
  ['soubor', 'Vyberte soubor CSV s kontakty.'],
  ['velky-soubor', 'Soubor je větší než 5 MB.'],
  ['sloupec-email', 'Soubor nemá sloupec email (první řádka musí obsahovat názvy sloupců).'],
  ['prazdny', 'V souboru není žádná platná e-mailová adresa.'],
  ['zdroj', 'Vyplňte popisek nahrání, třeba „Starý obchod 2016–2023“.'],
  ['bez-odhlaseni', 'Web e-shopu zatím nemá stránku pro odhlášení z e-mailů (/odhlaseni), takže rozesílka ani e-mail po objednávce odejít nesmí. Až ji web mít bude, zapněte to v Nastavení → Eshopy → Identita e-mailů.'],
]);

/** Největší CSV s kontakty (20 000 řádků se vejde i s dlouhými jmény). */
const MAX_BAJTU_CSV = 5 * 1024 * 1024;

export default async function rozesilkyRoutes(fastify) {
  const sql = getDb();

  /** Aktivní e-shopy, které uživatel vidí, a ten z `?eshop=` (výchozí Dílna, jinak první). */
  async function eshopZDotazu(slugZDotazu, user) {
    const eshopy = (await sql`
      SELECT id, slug, name, url, active, logo_mark_url, color_primary, odhlaseni_na_webu
        FROM shops WHERE active = TRUE
       ORDER BY (slug = ${VYCHOZI_ESHOP}) DESC, name`).map(sVzhledem).filter((e) => vidiEshop(user, e.id));
    const slug = parametr(slugZDotazu).toLowerCase();
    const shop = eshopy.find((e) => e.slug === slug) ?? eshopy[0] ?? null;
    return { eshopy, shop };
  }

  const dotaz = (shop, dalsi = {}) => {
    const q = new URLSearchParams();
    if (shop) q.set('eshop', shop.slug);
    for (const [k, v] of Object.entries(dalsi)) if (v != null && v !== '') q.set(k, String(v));
    return `?${q.toString()}`;
  };

  /**
   * Rozesílka podle veřejného ID z adresy (public_id, migrace 081), jen
   * z e-shopu, který uživatel vidí; jinak null. Pořadové číslo v adrese
   * není: modul vznikl až po migraci 081, starých adres není.
   */
  async function nactiRozesilku(request) {
    const id = String(request.params.id ?? '');
    if (!jeVerejneId(id)) return null;
    const [r] = await sql`
      SELECT r.*, s.slug AS shop_slug, s.name AS shop_name, s.odhlaseni_na_webu,
             TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS rozeslal_jmeno
        FROM rozesilky r
        JOIN shops s ON s.id = r.shop_id
        LEFT JOIN users u ON u.id = r.rozeslal
       WHERE r.public_id = ${id}`;
    if (!r || !vidiEshop(request.user, r.shop_id)) return null;
    return r;
  }

  /** Značka e-shopu, nebo null s kódem chyby, když není úplná. */
  async function znacka(shopId) {
    try {
      return await shopBrand(shopId);
    } catch (err) {
      if (err instanceof BrandIncompleteError) return null;
      throw err;
    }
  }

  async function vystavovatel() {
    const [issuer] = await sql`SELECT name, ico, address, city, zip FROM company_settings LIMIT 1`;
    return issuer || {};
  }

  const vychoziAdresaTestu = (brand, user) => brand?.email_reply_to || brand?.support_email || user?.email || '';

  const spolecne = (request, shop, eshopy) => ({
    user: request.user, currentPath: ZAKLAD, eshopy, shop, vychoziEshop: VYCHOZI_ESHOP,
    saved: request.query.saved === '1', error: CHYBY.get(parametr(request.query.error)) ?? null,
    extraJs: EXTRA_JS, dotaz, limity: LIMITY,
  });

  /** Segmenty k výběru: { klic: segment } jen těch, které e-shop může použít (dostupneSegmenty). */
  const nabidkaSegmentu = async (shopId, aktualni = null) => Object.fromEntries(
    (await dostupneSegmenty(sql, shopId, aktualni)).map((k) => [k, SEGMENTY[k]]),
  );

  // ── Seznam ──────────────────────────────────────────────────

  fastify.get('/marketing/rozesilky', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query.eshop, request.user);
    let rozesilky = [];
    let strany = null;
    let poObjednavce = null;
    let odhlaseno = 0;
    let nabidka = {};
    let publikum = null;
    let vysledky = new Map();
    if (shop) {
      nabidka = await nabidkaSegmentu(shop.id);
      publikum = await prehledPublika(sql, shop.id);
      const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM rozesilky WHERE shop_id = ${shop.id}`;
      strany = strankovani({ cesta: ZAKLAD, query: request.query, celkem: count, pevne: { eshop: shop.slug } });
      rozesilky = await sql`
        SELECT r.id, r.public_id, r.segment, r.predmet, r.stav, r.created_at, r.rozeslano_at, r.dokonceno_at,
               COUNT(p.id)::int AS prijemcu,
               COUNT(p.id) FILTER (WHERE p.stav = 'odeslano')::int AS odeslano,
               COUNT(p.id) FILTER (WHERE p.stav = 'chyba')::int AS chyb
          FROM rozesilky r
          LEFT JOIN rozesilky_prijemci p ON p.rozesilka_id = r.id
         WHERE r.shop_id = ${shop.id}
         GROUP BY r.id
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
      vysledky = await vysledkyRozesilek(sql, shop.id);
      poObjednavce = await nastaveniPoObjednavce(sql, shop.id);
      [{ odhlaseno }] = await sql`
        SELECT COUNT(*)::int AS odhlaseno FROM rozesilky_adresy WHERE shop_id = ${shop.id} AND odhlaseno_at IS NOT NULL`;
    }
    return reply.view('pages/marketing/rozesilky.ejs', {
      pageTitle: 'Emailing', ...spolecne(request, shop, eshopy),
      rozesilky, vysledky, oknoVysledku: OKNO_VYSLEDKU_DNI, strany, poObjednavce, odhlaseno, segmenty: SEGMENTY, nabidka, publikum, smazano: request.query.smazano === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/marketing/rozesilky/vytvorit', async (request, reply) => {
    const { shop } = await eshopZDotazu(request.body?.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const dostupne = await dostupneSegmenty(sql, shop.id);
    const segment = dostupne.includes(String(request.body?.segment)) ? String(request.body.segment) : dostupne[0];
    const [r] = await sql`
      INSERT INTO rozesilky (shop_id, segment, vytvoril) VALUES (${shop.id}, ${segment}, ${request.user.id}) RETURNING public_id`;
    return reply.redirect(`${ZAKLAD}/${r.public_id}`);
  });

  // ── Náhled (fetch z editoru, vrací HTML do iframe srcdoc) ─────

  fastify.post('/marketing/rozesilky/nahled', async (request, reply) => {
    const b = request.body || {};
    const { shop } = await eshopZDotazu(b.eshop, request.user);
    if (!shop) return reply.code(404).send('Neznámý e-shop');
    const brand = await znacka(shop.id);
    if (!brand) return reply.code(409).send(CHYBY.get('znacka'));
    const obsah = obsahZFormulare(b);
    const proc = b.druh === 'po_objednavce' ? procPoObjednavce(brand) : (Object.hasOwn(SEGMENTY, String(b.segment)) ? SEGMENTY[b.segment] : SEGMENTY.zakaznici).proc(brand);
    reply.header('Content-Type', 'text/html; charset=utf-8');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Security-Policy', "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; sandbox");
    return reply.send(nahledEmailu({ brand, issuer: await vystavovatel(), obsah, proc }));
  });

  // ── Automatický e-mail po objednávce ────────────────────────

  fastify.get('/marketing/rozesilky/po-objednavce', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query.eshop, request.user);
    let nastaveni = null;
    let prehled = null;
    let brand = null;
    if (shop) {
      [nastaveni, prehled, brand] = await Promise.all([nastaveniPoObjednavce(sql, shop.id), prehledPoObjednavce(sql, shop.id), znacka(shop.id)]);
    }
    const nahledHtml = brand && nastaveni
      ? nahledEmailu({ brand, issuer: await vystavovatel(), obsah: nastaveni, proc: procPoObjednavce(brand) })
      : '';
    return reply.view('pages/marketing/po-objednavce.ejs', {
      pageTitle: 'E-mail po objednávce', ...spolecne(request, shop, eshopy),
      nastaveni, prehled, vychozi: vychoziPro(shop?.slug), maZnacku: Boolean(brand), nahledHtml, podklad: podkladNahledu(brand ?? shop),
      adresaTestu: vychoziAdresaTestu(brand, request.user),
      okno: { od: OD_HODINY, do: DO_HODINY, dni: OKNO_DNI, rozestup: ROZESTUP_DNI },
      testOdeslan: parametr(request.query.test),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/marketing/rozesilky/po-objednavce', async (request, reply) => {
    const b = request.body || {};
    const { shop } = await eshopZDotazu(b.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const zpet = (dalsi) => reply.redirect(`${ZAKLAD}/po-objednavce${dotaz(shop, dalsi)}`);
    const obsah = obsahZFormulare(b);
    const dni = Number(b.dni);
    if (!Number.isInteger(dni) || dni < 7 || dni > 120) return zpet({ error: 'dni' });
    const zapnuto = b.zapnuto === '1' || b.zapnuto === 'on';
    if (zapnuto && chybyObsahu(obsah).length) return zpet({ error: 'zapnout' });
    if (zapnuto && !shop.odhlaseni_na_webu) return zpet({ error: 'bez-odhlaseni' });
    await ulozNastaveni(sql, shop.id, { zapnuto, dni, obsah }, { userId: request.user.id });
    return zpet({ saved: 1 });
  });

  fastify.post('/marketing/rozesilky/po-objednavce/test', async (request, reply) => {
    const b = request.body || {};
    const { shop } = await eshopZDotazu(b.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const zpet = (dalsi) => reply.redirect(`${ZAKLAD}/po-objednavce${dotaz(shop, dalsi)}`);
    const brand = await znacka(shop.id);
    if (!brand) return zpet({ error: 'znacka' });
    // Test posílá uložený text: co je v testu, to půjde zákazníkům.
    const nastaveni = await nastaveniPoObjednavce(sql, shop.id);
    try {
      await posliTest(sql, { shopId: shop.id, obsah: nastaveni, proc: procPoObjednavce(brand), adresa: b.adresa });
    } catch (err) {
      if (err instanceof ChybaRozesilky) return zpet({ error: err.kod });
      request.log.error({ err, shop: shop.slug }, 'Test e-mailu po objednávce neodešel');
      return zpet({ error: 'test' });
    }
    return zpet({ test: normalizujEmail(b.adresa) });
  });

  // ── Publikum: nahrané kontakty ──────────────────────────────

  fastify.get('/marketing/rozesilky/publikum', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query.eshop, request.user);
    let publikum = null;
    let segmenty = [];
    if (shop) {
      publikum = await prehledPublika(sql, shop.id);
      segmenty = await Promise.all((await dostupneSegmenty(sql, shop.id)).map(async (klic) => ({
        klic, ...SEGMENTY[klic], pocty: await prehledPrijemcu(sql, shop.id, klic),
      })));
    }
    const q = request.query;
    return reply.view('pages/marketing/publikum.ejs', {
      pageTitle: 'Publikum', ...spolecne(request, shop, eshopy), publikum, segmenty, maxZdroj: MAX_ZDROJ,
      nahrano: q.nahrano != null ? { zapsano: Number(q.nahrano) || 0, odhlaseno: Number(q.odhlaseno) || 0, preskoceno: Number(q.preskoceno) || 0, zdroj: parametr(q.zdroj) } : null,
      smazanoRadku: q.smazano != null ? Number(q.smazano) || 0 : null,
    }, { layout: 'layouts/base.ejs' });
  });

  // Nahrání CSV: pole formuláře (eshop, zdroj) jdou před souborem.
  fastify.post('/marketing/rozesilky/publikum/nahrat', async (request, reply) => {
    const pole = {};
    let soubor = null;
    let prilisVelky = false;
    if (request.isMultipart()) {
      for await (const part of request.parts({ limits: { files: 1, fileSize: MAX_BAJTU_CSV } })) {
        if (part.type === 'file') {
          try {
            soubor = await part.toBuffer();
          } catch (err) {
            if (err.code !== 'FST_REQ_FILE_TOO_LARGE') throw err;
            prilisVelky = true;
          }
        } else pole[part.fieldname] = String(part.value ?? '');
      }
    }
    const { shop } = await eshopZDotazu(pole.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const zpet = (dalsi) => reply.redirect(`${ZAKLAD}/publikum${dotaz(shop, dalsi)}`);
    if (prilisVelky) return zpet({ error: 'velky-soubor' });
    if (!soubor?.length) return zpet({ error: 'soubor' });
    const zdroj = normalizujZdroj(pole.zdroj);
    if (!zdroj) return zpet({ error: 'zdroj' });
    const { kontakty, preskoceno, chybiSloupec } = kontaktyZCsv(soubor.toString('utf8'));
    if (chybiSloupec) return zpet({ error: 'sloupec-email' });
    if (!kontakty.length) return zpet({ error: 'prazdny' });
    const { zapsano, odhlaseno } = await nahrajKontakty(sql, shop.id, kontakty, { zdroj, userId: request.user.id });
    request.log.info({ shop: shop.slug, zdroj, zapsano, odhlaseno, preskoceno, userId: request.user.id }, 'Emailing: kontakty nahrány');
    return zpet({ nahrano: zapsano, odhlaseno, preskoceno, zdroj });
  });

  fastify.post('/marketing/rozesilky/publikum/smazat', async (request, reply) => {
    const { shop } = await eshopZDotazu(request.body?.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const pocet = await smazNahrani(sql, shop.id, request.body?.zdroj);
    request.log.info({ shop: shop.slug, zdroj: normalizujZdroj(request.body?.zdroj), pocet, userId: request.user.id }, 'Emailing: nahrání smazáno');
    return reply.redirect(`${ZAKLAD}/publikum${dotaz(shop, { smazano: pocet })}`);
  });

  // ── Odhlášené adresy ────────────────────────────────────────

  fastify.get('/marketing/rozesilky/odhlasene', async (request, reply) => {
    const { eshopy, shop } = await eshopZDotazu(request.query.eshop, request.user);
    let adresy = [];
    let strany = null;
    const hledat = parametr(request.query.hledat).trim().toLowerCase().slice(0, 100);
    if (shop) {
      const filtr = hledat ? sql`AND email LIKE ${'%' + hledat.replace(/[\\%_]/g, (z) => '\\' + z) + '%'}` : sql``;
      const [{ count }] = await sql`
        SELECT COUNT(*)::int AS count FROM rozesilky_adresy WHERE shop_id = ${shop.id} AND odhlaseno_at IS NOT NULL ${filtr}`;
      strany = strankovani({ cesta: `${ZAKLAD}/odhlasene`, query: request.query, celkem: count, naStranku: 50, zachovat: ['hledat'], pevne: { eshop: shop.slug } });
      adresy = await sql`
        SELECT email, odhlaseno_at, zdroj FROM rozesilky_adresy
         WHERE shop_id = ${shop.id} AND odhlaseno_at IS NOT NULL ${filtr}
         ORDER BY odhlaseno_at DESC, email
         LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
    }
    return reply.view('pages/marketing/odhlasene.ejs', {
      pageTitle: 'Odhlášené adresy', ...spolecne(request, shop, eshopy),
      adresy, strany, hledat, prihlaseno: request.query.prihlaseno === '1',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/marketing/rozesilky/odhlasene/pridat', async (request, reply) => {
    const { shop } = await eshopZDotazu(request.body?.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    const ok = await odhlasitAdresu(sql, shop.id, request.body?.email, 'rucne');
    return reply.redirect(`${ZAKLAD}/odhlasene${dotaz(shop, ok ? { saved: 1 } : { error: 'email' })}`);
  });

  fastify.post('/marketing/rozesilky/odhlasene/odebrat', async (request, reply) => {
    const { shop } = await eshopZDotazu(request.body?.eshop, request.user);
    if (!shop) return reply.code(400).send('Neznámý e-shop');
    await prihlasitAdresu(sql, shop.id, request.body?.email);
    return reply.redirect(`${ZAKLAD}/odhlasene${dotaz(shop, { prihlaseno: 1 })}`);
  });

  // ── Detail rozesílky ────────────────────────────────────────

  fastify.get('/marketing/rozesilky/:id', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    const { eshopy, shop } = await eshopZDotazu(r.shop_slug, request.user);
    const brand = await znacka(r.shop_id);
    const koncept = r.stav === 'koncept';
    const [prehled, pocty, nabidka, vysledek] = await Promise.all([
      koncept ? prehledPrijemcu(sql, r.shop_id, r.segment) : null,
      koncept ? null : poctyPrijemcu(sql, r.id),
      koncept ? nabidkaSegmentu(r.shop_id, r.segment) : {},
      koncept ? null : vysledekRozesilky(sql, { id: r.id, shopId: r.shop_id }),
    ]);
    let prijemci = [];
    let strany = null;
    if (!koncept) {
      strany = strankovani({ cesta: `${ZAKLAD}/${r.public_id}`, query: request.query, celkem: pocty.celkem, naStranku: 100 });
      prijemci = await sql`
        SELECT email, stav, chyba, odeslano_at FROM rozesilky_prijemci
         WHERE rozesilka_id = ${r.id}
         ORDER BY (stav = 'chyba') DESC, id
         LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
    }
    const nahledHtml = brand ? nahledEmailu({ brand, issuer: await vystavovatel(), obsah: r, proc: SEGMENTY[r.segment].proc(brand) }) : '';
    return reply.view('pages/marketing/rozesilka.ejs', {
      pageTitle: r.predmet || 'Nová rozesílka', ...spolecne(request, shop, eshopy),
      r, koncept, prehled, pocty, vysledek, oknoVysledku: OKNO_VYSLEDKU_DNI, prijemci, strany, segmenty: SEGMENTY, nabidka, maZnacku: Boolean(brand), nahledHtml, testAktualni: testAktualni(r),
      podklad: podkladNahledu(brand ?? { slug: r.shop_slug }),
      adresaTestu: vychoziAdresaTestu(brand, request.user),
      testOdeslan: parametr(request.query.test), spusteno: parametr(request.query.spusteno),
      znovu: parametr(request.query.znovu),
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post('/marketing/rozesilky/:id', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    if (r.stav !== 'koncept') return reply.redirect(`${ZAKLAD}/${r.public_id}?error=uz-spustena`);
    const b = request.body || {};
    const obsah = obsahZFormulare(b);
    const segment = Object.hasOwn(SEGMENTY, String(b.segment)) ? String(b.segment) : r.segment;
    await sql`
      UPDATE rozesilky SET predmet = ${obsah.predmet}, nadtitulek = ${obsah.nadtitulek}, nadpis = ${obsah.nadpis},
             text = ${obsah.text}, segment = ${segment}, upraveno_at = NOW()
       WHERE id = ${r.id} AND stav = 'koncept'`;
    return reply.redirect(`${ZAKLAD}/${r.public_id}?saved=1`);
  });

  fastify.post('/marketing/rozesilky/:id/test', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    const zpet = (dalsi) => reply.redirect(`${ZAKLAD}/${r.public_id}?${new URLSearchParams(dalsi)}`);
    const brand = await znacka(r.shop_id);
    if (!brand) return zpet({ error: 'znacka' });
    try {
      await posliTest(sql, { shopId: r.shop_id, obsah: r, proc: SEGMENTY[r.segment].proc(brand), adresa: request.body?.adresa, kampan: kampanRozesilky(r, { test: true }) });
    } catch (err) {
      if (err instanceof ChybaRozesilky) return zpet({ error: err.kod });
      request.log.error({ err, rozesilka: r.id }, 'Testovací rozesílka neodešla');
      return zpet({ error: 'test' });
    }
    const adresa = normalizujEmail(request.body?.adresa);
    await sql`UPDATE rozesilky SET posledni_test_at = NOW(), posledni_test_na = ${adresa} WHERE id = ${r.id}`;
    return zpet({ test: adresa });
  });

  fastify.post('/marketing/rozesilky/:id/rozeslat', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    const zpet = (dalsi) => reply.redirect(`${ZAKLAD}/${r.public_id}?${new URLSearchParams(dalsi)}`);
    // Zaškrtnuté potvrzení s počtem příjemců, ať hromadný e-mail neodejde omylem.
    if (request.body?.potvrzeno !== '1') return zpet({ error: 'potvrzeni' });
    // Hromadný e-mail až po testu přesně téhle verze: uložení po testu chce
    // nový test (spustRozeslani to hlídá pod zámkem řádku).
    let pocet;
    try {
      ({ pocet } = await spustRozeslani(sql, r.id, { userId: request.user.id, jenPoTestu: true }));
    } catch (err) {
      if (err instanceof BrandIncompleteError) return zpet({ error: 'znacka' });
      if (err instanceof ChybaRozesilky) return zpet({ error: err.kod });
      throw err;
    }
    request.log.info({ rozesilka: r.id, shop: r.shop_slug, pocet }, 'Rozesílka spuštěna');
    void dorucCekajici(request.log, { rozesilkaId: r.id }).catch((err) => request.log.error({ err }, 'Rozesílka: odeslání selhalo'));
    return zpet({ spusteno: pocet });
  });

  fastify.post('/marketing/rozesilky/:id/znovu', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    const pocet = await zkusitZnovu(sql, r.id);
    if (pocet) void dorucCekajici(request.log, { rozesilkaId: r.id }).catch((err) => request.log.error({ err }, 'Rozesílka: odeslání selhalo'));
    return reply.redirect(`${ZAKLAD}/${r.public_id}?znovu=${pocet}`);
  });

  fastify.post('/marketing/rozesilky/:id/kopie', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    const [k] = await sql`
      INSERT INTO rozesilky (shop_id, segment, predmet, nadtitulek, nadpis, text, vytvoril)
      VALUES (${r.shop_id}, ${r.segment}, ${r.predmet}, ${r.nadtitulek}, ${r.nadpis}, ${r.text}, ${request.user.id})
      RETURNING public_id`;
    return reply.redirect(`${ZAKLAD}/${k.public_id}`);
  });

  fastify.post('/marketing/rozesilky/:id/smazat', async (request, reply) => {
    const r = await nactiRozesilku(request);
    if (!r) return reply.code(404).send('Rozesílka nenalezena');
    const { count } = await sql`DELETE FROM rozesilky WHERE id = ${r.id} AND stav = 'koncept'`;
    if (!count) return reply.redirect(`${ZAKLAD}/${r.public_id}?error=uz-spustena`);
    return reply.redirect(`${ZAKLAD}?eshop=${encodeURIComponent(r.shop_slug)}&smazano=1`);
  });
}
