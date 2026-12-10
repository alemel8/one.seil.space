// Obchod → Nastavení (jen správce, položka obchod.nastaveni s adminOnly):
// pro e-shop s katalogem v One SEILu zapnutí katalogu, mantinely pokladny,
// nouzové „Zastavit prodej“ a režim skladu (Vypnuto / Souběh / Ostrý)
// s lhůtami držení. Toneráček katalog nemá, takže se tu neobjeví.
//
// Každý zápis je jedna transakce pod zámkem nastavení e-shopu
// (pg_advisory_xact_lock(52007, shop_id)), zvýší verzi katalogu a zapíše
// událost `nastaveni`. Kontroly identity e-shopu (brandForShopId sahá do
// databáze vlastním spojením) běží před transakcí.
//
// Sklad v 1. verzi jen pro e-shop s katalogem: Dílna se tu omylem nezapne.
// Ostrý režim chce vazby u všech zveřejněných produktů, doklad u každé
// karty (příjem nebo inventura, i s nulou), řady čísel, identitu, napsané
// OSTRÝ a potvrzení, že web už zakládá objednávky přes pokladnu. Vypnutí po
// prvním zapnutí chce napsané VYPNOUT; `sledovat_od` se nikdy neposouvá.

import { getDb } from '../db.js';
import { BrandIncompleteError, brandForShopId } from '../brand.js';
import { parametr } from '../strankovani.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { limityTransakce, zvysVerziKatalogu } from '../katalog.js';
import { ZAMEK_NASTAVENI } from '../sklad.js';

const CESTA = '/obchod/nastaveni';
/** Toneráček má vlastní API (routy toneracek.js), katalog ani sklad se mu tu nenastavují. */
const ESHOP_S_VLASTNIM_API = 'toneracek';
const OBCHOD_CSS = '<link rel="stylesheet" href="/static/css/obchod.css">';

export const REZIMY_SKLADU = Object.freeze({ vypnuto: 'Vypnuto', soubeh: 'Souběh', ostry: 'Ostrý' });

const CHYBY = Object.freeze({
  __proto__: null,
  eshop: 'Vyberte e-shop, který má katalog.',
  mantinely: 'Mantinely musí být celá čísla: doprava a dobírka 0 až 10 000 Kč, sleva 0 až 100 %, kusů 1 až 99 a jedné sady nejvýš tolik, kolik celé objednávky.',
  identita: 'E-shop nemá vyplněnou identitu (Nastavení → Eshopy). Bez ní by objednávka neměla doklady.',
  'rada-objednavka': 'E-shop nemá aktivní číselnou řadu objednávek (Nastavení → Číselné řady).',
  rady: 'Pro ostrý sklad musí mít e-shop aktivní řady objednávek, zálohových faktur i faktur.',
  'sklad-jen-s-katalogem': 'Sklad jde zatím zapnout jen e-shopu s katalogem v One SEILu.',
  'sklad-lhuty': 'Lhůta karty 90 až 1440 minut a nejvýš strop držení, strop 2 až 72 hodin, lhůta převodu 3 až 60 dní nebo prázdná.',
  'sklad-rezim': 'Vyberte režim skladu.',
  'sklad-bez-vazeb': 'Žádný produkt e-shopu se nevede skladem. Nejdřív u produktů zapněte „Vést skladem“.',
  'sklad-zverejnene-bez-vazby': 'Některé zveřejněné produkty se nevedou skladem. Zapněte u nich „Vést skladem“, nebo je skryjte.',
  'sklad-bez-dokladu': 'Některé karty skladu ještě nemají příjem ani inventuru. Zaúčtujte příjem, nebo inventuru (i s nulou).',
  'sklad-potvrzeni-ostry': 'Pro ostrý provoz napište do potvrzení OSTRÝ.',
  'sklad-web': 'Potvrďte, že web už zakládá objednávky přes pokladnu One SEILu.',
  'sklad-potvrzeni-vypnout': 'Pro vypnutí skladu napište do potvrzení VYPNOUT.',
});

const ULOZENO = Object.freeze({
  __proto__: null,
  'katalog-zapnut': 'Katalog je zapnutý. Web si ho načte do pěti minut.',
  'katalog-vypnut': 'Katalog je vypnutý. Pokladna webu objednávky nepřijme.',
  mantinely: 'Mantinely pokladny uloženy.',
  'prodej-zastaven': 'Prodej je zastavený. Pokladna webu odmítá nové objednávky, dokud ho neobnovíte.',
  'prodej-obnoven': 'Prodej je obnovený.',
  sklad: 'Nastavení skladu uloženo.',
});

/** Mantinely pokladny z formuláře; { chyba } při chybě. */
export function formularMantinelu(b = {}) {
  const cele = (k, min, max) => {
    const s = parametr(b[k]).replace(/\s/g, '');
    return /^\d{1,5}$/.test(s) && Number(s) >= min && Number(s) <= max ? Number(s) : null;
  };
  const m = {
    doprava_max_kc: cele('doprava_max_kc', 0, 10000),
    dobirka_max_kc: cele('dobirka_max_kc', 0, 10000),
    sleva_max_pct: cele('sleva_max_pct', 0, 100),
    max_kusu_polozky: cele('max_kusu_polozky', 1, 99),
    max_kusu_objednavky: cele('max_kusu_objednavky', 1, 99),
  };
  if (Object.values(m).some((x) => x === null) || m.max_kusu_polozky > m.max_kusu_objednavky) return { chyba: 'mantinely' };
  return m;
}

/** Režim a lhůty skladu z formuláře; { chyba } při chybě. */
export function formularSkladu(b = {}) {
  const rezim = parametr(b.rezim);
  if (!Object.hasOwn(REZIMY_SKLADU, rezim)) return { chyba: 'sklad-rezim' };
  const cele = (k) => {
    const s = parametr(b[k]).replace(/\s/g, '');
    return /^\d{1,5}$/.test(s) ? Number(s) : NaN;
  };
  const lhutaKarty = cele('lhuta_karty_min');
  const strop = cele('max_drzeni_karty_h');
  const prevod = parametr(b.lhuta_prevodu_dni) === '' ? null : cele('lhuta_prevodu_dni');
  if (!(lhutaKarty >= 90 && lhutaKarty <= 1440) || !(strop >= 2 && strop <= 72) || lhutaKarty > strop * 60
      || (prevod !== null && !(prevod >= 3 && prevod <= 60))) {
    return { chyba: 'sklad-lhuty' };
  }
  return {
    rezim, lhuta_karty_min: lhutaKarty, max_drzeni_karty_h: strop, lhuta_prevodu_dni: prevod,
    potvrzeni: parametr(b.potvrzeni).toUpperCase(), webPotvrzen: parametr(b.web) === '1',
  };
}

export default async function obchodNastaveniRoutes(fastify) {
  const sql = getDb();

  // Strážce matice pustí jen správce (adminOnly); tohle je druhá pojistka.
  fastify.addHook('preHandler', async (request, reply) => {
    if (!request.routeOptions?.url?.startsWith(CESTA)) return;
    if (!request.user?.is_admin) return reply.code(403).send('Jen pro správce');
  });

  const eshopyKatalogu = async () => (await sql`
    SELECT s.id, s.slug, s.name, s.url, s.active, s.logo_mark_url, s.color_primary
      FROM shop_katalog k JOIN shops s ON s.id = k.shop_id
     WHERE s.slug <> ${ESHOP_S_VLASTNIM_API}
     ORDER BY s.name, s.id`).map(sVzhledem);

  const adresa = (slug, dotaz) => `${CESTA}?eshop=${encodeURIComponent(slug)}${dotaz ? '&' + dotaz : ''}`;

  /** E-shop z formuláře (jen s katalogem), nebo null. */
  const eshopZFormulare = async (b) => {
    const id = /^\d{1,9}$/.test(parametr(b?.eshop)) ? Number(parametr(b.eshop)) : null;
    if (!id) return null;
    const [s] = await sql`
      SELECT s.id, s.slug, s.name FROM shop_katalog k JOIN shops s ON s.id = k.shop_id
       WHERE s.id = ${id} AND s.slug <> ${ESHOP_S_VLASTNIM_API}`;
    return s ?? null;
  };

  const udalost = (tx, shopId, text, detail, uid) => tx`
    INSERT INTO katalog_udalosti (shop_id, produkt_id, druh, text, detail, created_by)
    VALUES (${shopId}, NULL, 'nastaveni', ${text}, ${tx.json(detail)}, ${uid})`;

  const maIdentitu = async (shopId) => {
    try {
      await brandForShopId(shopId);
      return true;
    } catch (err) {
      if (err instanceof BrandIncompleteError) return false;
      throw err;
    }
  };

  // ── Stránka ──────────────────────────────────────────────────
  fastify.get('/obchod/nastaveni', async (request, reply) => {
    const eshopy = await eshopyKatalogu();
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = eshopy.find((e) => e.slug === slug) ?? eshopy[0] ?? null;
    let katalog = null;
    let sklad = null;
    let prehled = null;
    if (shop) {
      [[katalog], [sklad], [prehled]] = await Promise.all([
        sql`SELECT * FROM shop_katalog WHERE shop_id = ${shop.id}`,
        sql`SELECT * FROM shop_sklad WHERE shop_id = ${shop.id}`,
        sql`
          SELECT (SELECT count(*)::int FROM sklad_vazby WHERE shop_id = ${shop.id}) AS vazeb,
                 (SELECT count(*)::int FROM katalog_produkty p WHERE p.shop_id = ${shop.id} AND p.zverejneno
                    AND NOT EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.shop_id = p.shop_id AND v.sku = p.sku)) AS zverejnenych_bez_vazby,
                 (SELECT count(*)::int FROM pokladna_objednavky WHERE shop_id = ${shop.id} AND order_id IS NOT NULL) AS z_pokladny`,
      ]);
    }
    return reply.view('pages/obchod/nastaveni.ejs', {
      pageTitle: 'Nastavení obchodu', currentPath: CESTA, user: request.user, extraCss: OBCHOD_CSS,
      eshopy, shop, katalog: katalog ?? null, sklad: sklad ?? null, prehled, REZIMY_SKLADU,
      ulozeno: ULOZENO[parametr(request.query.saved)] || null,
      error: CHYBY[parametr(request.query.error)] || null,
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Katalog: zapnout a vypnout ───────────────────────────────
  fastify.post('/obchod/nastaveni/katalog', async (request, reply) => {
    const shop = await eshopZFormulare(request.body);
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    const zapnout = parametr(request.body?.akce) === 'zapnout';
    if (zapnout && !(await maIdentitu(shop.id))) return reply.redirect(adresa(shop.slug, 'error=identita'));
    const uid = request.user.id;
    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_NASTAVENI}::int, ${shop.id}::int)`;
      if (zapnout) {
        const [rada] = await tx`
          SELECT 1 FROM invoice_number_series WHERE shop_id = ${shop.id} AND entity_type = 'objednavka' AND active = TRUE LIMIT 1`;
        if (!rada) return { chyba: 'rada-objednavka' };
      }
      const [k] = await tx`
        UPDATE shop_katalog
           SET aktivni = ${zapnout}, aktivni_od = CASE WHEN ${zapnout}::boolean THEN COALESCE(aktivni_od, now()) ELSE aktivni_od END,
               modified_by = ${uid}, modified_at = now()
         WHERE shop_id = ${shop.id} AND aktivni IS DISTINCT FROM ${zapnout}::boolean
        RETURNING shop_id`;
      if (k) {
        await udalost(tx, shop.id, zapnout ? 'Katalog zapnut' : 'Katalog vypnut', { aktivni: zapnout }, uid);
        await zvysVerziKatalogu(tx, shop.id);
      }
      return { ok: true };
    });
    if (v.chyba) return reply.redirect(adresa(shop.slug, `error=${v.chyba}`));
    request.log.info({ shopId: shop.id, zapnout, userId: uid }, 'obchod: katalog e-shopu přepnut');
    return reply.redirect(adresa(shop.slug, `saved=${zapnout ? 'katalog-zapnut' : 'katalog-vypnut'}`));
  });

  // ── Mantinely pokladny ───────────────────────────────────────
  fastify.post('/obchod/nastaveni/mantinely', async (request, reply) => {
    const shop = await eshopZFormulare(request.body);
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    const m = formularMantinelu(request.body);
    if (m.chyba) return reply.redirect(adresa(shop.slug, `error=${m.chyba}`));
    const uid = request.user.id;
    await sql.begin(async (tx) => {
      await limityTransakce(tx);
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_NASTAVENI}::int, ${shop.id}::int)`;
      await tx`
        UPDATE shop_katalog
           SET doprava_max_kc = ${m.doprava_max_kc}, dobirka_max_kc = ${m.dobirka_max_kc}, sleva_max_pct = ${m.sleva_max_pct},
               max_kusu_polozky = ${m.max_kusu_polozky}, max_kusu_objednavky = ${m.max_kusu_objednavky},
               modified_by = ${uid}, modified_at = now()
         WHERE shop_id = ${shop.id}`;
      await udalost(tx, shop.id, 'Mantinely pokladny změněny', m, uid);
      await zvysVerziKatalogu(tx, shop.id);
    });
    return reply.redirect(adresa(shop.slug, 'saved=mantinely'));
  });

  // ── Zastavit a obnovit prodej ────────────────────────────────
  fastify.post('/obchod/nastaveni/prodej', async (request, reply) => {
    const shop = await eshopZFormulare(request.body);
    if (!shop) return reply.redirect(`${CESTA}?error=eshop`);
    const zastavit = parametr(request.body?.akce) === 'zastavit';
    const uid = request.user.id;
    await sql.begin(async (tx) => {
      await limityTransakce(tx);
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_NASTAVENI}::int, ${shop.id}::int)`;
      const [k] = await tx`
        UPDATE shop_katalog SET prodej_zastaven = ${zastavit}, modified_by = ${uid}, modified_at = now()
         WHERE shop_id = ${shop.id} AND prodej_zastaven IS DISTINCT FROM ${zastavit}::boolean RETURNING shop_id`;
      if (k) {
        await udalost(tx, shop.id, zastavit ? 'Prodej zastaven' : 'Prodej obnoven', { prodejZastaven: zastavit }, uid);
        await zvysVerziKatalogu(tx, shop.id);
      }
    });
    request.log.warn({ shopId: shop.id, zastavit, userId: uid }, 'obchod: prodej e-shopu přepnut');
    return reply.redirect(adresa(shop.slug, `saved=${zastavit ? 'prodej-zastaven' : 'prodej-obnoven'}`));
  });

  // ── Sklad: režim a lhůty ─────────────────────────────────────
  fastify.post('/obchod/nastaveni/sklad', async (request, reply) => {
    const id = /^\d{1,9}$/.test(parametr(request.body?.eshop)) ? Number(parametr(request.body.eshop)) : null;
    const shop = await eshopZFormulare(request.body);
    if (!shop) return reply.redirect(`${CESTA}?error=${id ? 'sklad-jen-s-katalogem' : 'eshop'}`);
    const f = formularSkladu(request.body);
    if (f.chyba) return reply.redirect(adresa(shop.slug, `error=${f.chyba}#sklad`));
    if (f.rezim === 'ostry' && !(await maIdentitu(shop.id))) return reply.redirect(adresa(shop.slug, 'error=identita#sklad'));
    const uid = request.user.id;

    const v = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_NASTAVENI}::int, ${shop.id}::int)`;
      const [s0] = await tx`SELECT * FROM shop_sklad WHERE shop_id = ${shop.id}`;
      const puvodni = s0?.rezim ?? 'vypnuto';

      if (f.rezim !== 'vypnuto') {
        const [x] = await tx`
          SELECT (SELECT count(*)::int FROM sklad_vazby WHERE shop_id = ${shop.id}) AS vazeb,
                 (SELECT count(*)::int FROM katalog_produkty p WHERE p.shop_id = ${shop.id} AND p.zverejneno
                    AND NOT EXISTS (SELECT 1 FROM sklad_vazby v WHERE v.shop_id = p.shop_id AND v.sku = p.sku)) AS bez_vazby`;
        if (!x.vazeb) return { chyba: 'sklad-bez-vazeb' };
        if (x.bez_vazby) return { chyba: 'sklad-zverejnene-bez-vazby' };
      }
      if (f.rezim === 'ostry' && puvodni !== 'ostry') {
        const rady = await tx`
          SELECT DISTINCT entity_type FROM invoice_number_series
           WHERE shop_id = ${shop.id} AND active = TRUE AND entity_type IN ('objednavka','zalohova_faktura','faktura')`;
        if (rady.length < 3) return { chyba: 'rady' };
        const [bez] = await tx`
          SELECT count(*)::int AS n FROM (SELECT DISTINCT sklad_polozka_id AS id FROM sklad_vazby WHERE shop_id = ${shop.id}) k
           WHERE NOT EXISTS (SELECT 1 FROM sklad_pohyby h WHERE h.sklad_polozka_id = k.id)
             AND NOT EXISTS (SELECT 1 FROM sklad_inventury_radky r WHERE r.sklad_polozka_id = k.id)`;
        if (bez.n) return { chyba: 'sklad-bez-dokladu' };
        if (f.potvrzeni !== 'OSTRÝ') return { chyba: 'sklad-potvrzeni-ostry' };
        const [pokladna] = await tx`SELECT 1 FROM pokladna_objednavky WHERE shop_id = ${shop.id} AND order_id IS NOT NULL LIMIT 1`;
        if (!pokladna && !f.webPotvrzen) return { chyba: 'sklad-web' };
      }
      if (f.rezim === 'vypnuto' && puvodni !== 'vypnuto' && f.potvrzeni !== 'VYPNOUT') return { chyba: 'sklad-potvrzeni-vypnout' };

      await tx`
        INSERT INTO shop_sklad (shop_id, rezim, sledovat_od, vypnuto_od, lhuta_karty_min, max_drzeni_karty_h, lhuta_prevodu_dni, modified_by, modified_at)
        VALUES (${shop.id}, ${f.rezim}, CASE WHEN ${f.rezim} <> 'vypnuto' THEN now() END, NULL,
                ${f.lhuta_karty_min}, ${f.max_drzeni_karty_h}, ${f.lhuta_prevodu_dni}, ${uid}, now())
        ON CONFLICT (shop_id) DO UPDATE SET
          rezim = EXCLUDED.rezim,
          sledovat_od = COALESCE(shop_sklad.sledovat_od, EXCLUDED.sledovat_od),
          vypnuto_od = CASE WHEN EXCLUDED.rezim = 'vypnuto' AND shop_sklad.rezim <> 'vypnuto' THEN now() ELSE shop_sklad.vypnuto_od END,
          lhuta_karty_min = EXCLUDED.lhuta_karty_min,
          max_drzeni_karty_h = EXCLUDED.max_drzeni_karty_h,
          lhuta_prevodu_dni = EXCLUDED.lhuta_prevodu_dni,
          modified_by = EXCLUDED.modified_by, modified_at = now()`;
      const text = puvodni === f.rezim
        ? `Lhůty skladu změněny (${REZIMY_SKLADU[f.rezim]})`
        : `Sklad: ${REZIMY_SKLADU[puvodni]} → ${REZIMY_SKLADU[f.rezim]}`;
      await udalost(tx, shop.id, text, {
        rezim: f.rezim, puvodni, lhutaKartyMin: f.lhuta_karty_min, maxDrzeniKartyH: f.max_drzeni_karty_h, lhutaPrevoduDni: f.lhuta_prevodu_dni,
      }, uid);
      await zvysVerziKatalogu(tx, shop.id);
      return { ok: true, puvodni };
    });
    if (v.chyba) return reply.redirect(adresa(shop.slug, `error=${v.chyba}#sklad`));
    request.log.warn({ shopId: shop.id, rezim: f.rezim, puvodni: v.puvodni, userId: uid }, 'obchod: nastavení skladu e-shopu');
    return reply.redirect(adresa(shop.slug, 'saved=sklad#sklad'));
  });
}
