/**
 * Import nákupních cen a skladu TOP Distribution do sortimentu Toneráčku
 * (P2 vypnutí Airtable, zadání majitele 17. 12. 2026: kód, sklad a cena se
 * stahují každý den a párují s produkty, které už máme). Do 31. 8. 2026 to
 * dělal scénář v Make do tabulky Dodavatelé v Airtable; od té doby tam ceny
 * ani sklad TOP nepřibývají.
 *
 * Zdroj je SQL databáze POHODY dodavatele u STORMWARE (MS SQL, pouští jen IP
 * z whitelistu: VPS a kancelář), jen čtení:
 *   - kód   = SKz.IDS, kód zásoby TOP (u produktu pole supplierCode, „ID Dodavatele“)
 *   - cena  = cenová hladina SEIL (SkCeny.IDS 'SEIL', SKzCn.ProdejC), bez DPH
 *   - sklad = StavZ − Rezer zásoby ve skladu „= TOPKA =“ (hlavní sklad TOP)
 * Bere jen zásoby skladu TOPKA s nenulovou cenou v hladině SEIL. 17. 12. 2026
 * jich bylo 2 080 a byly to přesně ty, které Make vedl v Airtable (cena
 * sedí u 2 079 z 2 080); zásoby skladů REKLAMACE a NEPOUŽÍVAT nejsou naše.
 * Účet vidí i hladiny jiných odběratelů TOP: čte se jen SEIL.
 *
 * Párování: produkt podle kódu (bez okrajů, velkými písmeny). Víc produktů
 * může sdílet kód (T0806 LM a T0796 LM → 20094), dostanou totéž. Produkt
 * s kódem, který mezi zásobami není (cena SEIL 0, kód TOP nezná), dostane
 * cenu 0 a sklad 0, takže ho web neprodává (stejně jako dosud z Airtable).
 * Produkt bez kódu (akční kupóny) zůstane, jak je. Nákupní cena a sklad
 * mají tvar vyhledávání z Airtable (pole s jedním číslem), z nich přepočet
 * (src/sortiment-vypocty.js) spočítá prodejní cenu, cenu za stránku
 * a multipacky; ruční cena má přednost.
 *
 * Pojistky: když by cenu ztratilo víc než max(20, 5 %) produktů s cenou,
 * import se nezapíše (nejspíš jiná databáze nebo hladina); skok nákupní
 * ceny o víc než 50 % se nezapíše (zůstane stará cena, sklad se zapíše)
 * a hlásí se. Obojí jde pro jeden běh povolit (cenyJdou, vyraditJde).
 *
 * Účetní jednotka: POHODA má databázi na rok (StwPh_<IČO>_<rok>), TOP
 * vede i rok 2026 v jednotce 2025. Bez TOP_DB_NAME import vezme nejnovější
 * databázi TOP, do které má účet přístup; když se v ní STARE_DNI dní nic
 * neuložilo, upozorní (TOP nejspíš založil nový rok a účet do něj nemá
 * přístup: o ten žádá TOP u STORMWARE).
 *
 * Zapisuje i do přepnutí webu na One SEIL: Airtable ceny TOP už nedostává
 * a katalog One SEIL čtou vydané objednávky. Import z Airtable (před
 * přepnutím) je přepíše hodnotami z Airtable; další import TOP je vrátí.
 */

import { limityTransakce } from './katalog.js';
import { ChybaImportu } from './sortiment-import-airtable.js';
import { SCHEMA_TONERACEK } from './sortiment-schema-toneracek.js';
import { sPrepoctem } from './sortiment-sprava.js';
import { ciste, stejneVypocty } from './sortiment-vypocty.js';

export const VYCHOZI_TOP = Object.freeze({ port: 1433, hladina: 'SEIL', sklad: '= TOPKA =', prefix: 'StwPh_01546449_' });
/** Skok nákupní ceny, který se bez povolení nezapíše (podíl staré ceny). */
export const SKOK_CENY = 0.5;
/** Kolik dní bez uložení v databázi TOP už znamená stará data. */
export const STARE_DNI = 3;

const VZOR_DATABAZE = /^[A-Za-z0-9_]{1,128}$/;

/** Kód zásoby jako klíč párování: bez okrajů, velkými písmeny. */
export const klicKodu = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().toUpperCase() : '');

/**
 * Přístup do databáze TOP z prostředí, nebo null (import se pak nespouští).
 * TOP_DB_HOST, TOP_DB_USER, TOP_DB_PASSWORD povinné; TOP_DB_PORT (výchozí
 * 1433, u TOP 2982), TOP_DB_NAME (bez ní nejnovější StwPh_01546449_<rok>),
 * TOP_DB_HLADINA a TOP_DB_SKLAD jen pro případ, že je TOP přejmenuje.
 * Heslo se nikam nevypisuje.
 */
export function nastaveniTop(env = process.env) {
  const server = String(env.TOP_DB_HOST ?? '').trim();
  const uzivatel = String(env.TOP_DB_USER ?? '').trim();
  const heslo = String(env.TOP_DB_PASSWORD ?? '');
  if (!server || !uzivatel || !heslo) return null;
  const port = Number.parseInt(String(env.TOP_DB_PORT ?? ''), 10);
  const databaze = String(env.TOP_DB_NAME ?? '').trim();
  if (databaze && !VZOR_DATABAZE.test(databaze)) return null;
  return {
    server,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : VYCHOZI_TOP.port,
    uzivatel,
    heslo,
    databaze: databaze || null,
    hladina: String(env.TOP_DB_HLADINA ?? '').trim() || VYCHOZI_TOP.hladina,
    sklad: String(env.TOP_DB_SKLAD ?? '').trim() || VYCHOZI_TOP.sklad,
    prefix: VYCHOZI_TOP.prefix,
  };
}

/** Nejnovější databáze TOP ze seznamu názvů (`<prefix><rok>`), nebo null. */
export function vyberDatabazi(nazvy, prefix = VYCHOZI_TOP.prefix) {
  const vzor = new RegExp(`^${prefix.replace(/[^A-Za-z0-9]/g, (z) => `\\${z}`)}(\\d{4})$`);
  const roky = nazvy.map((n) => [n, vzor.exec(String(n))?.[1]]).filter(([, rok]) => rok);
  roky.sort((a, b) => Number(b[1]) - Number(a[1]));
  return roky[0]?.[0] ?? null;
}

/**
 * Řádky z databáze TOP ({ kod, stav, rezervace, cena }) na zásoby:
 * { polozky: Map klíč kódu → { kod, cena, sklad }, duplicity: [kód] }.
 * Cena na haléře, sklad bez rezervací a nejméně 0. Kód dvakrát ve skladu
 * TOPKA (dnes se nestává): platí první, kód jde do duplicit.
 */
export function sestavZasoby(radky) {
  const polozky = new Map();
  const duplicity = [];
  for (const r of radky) {
    const kod = klicKodu(r.kod);
    const cena = ciste(Math.round(Number(r.cena) * 100) / 100);
    if (!kod || !(cena > 0)) continue;
    if (polozky.has(kod)) { duplicity.push(kod); continue; }
    const sklad = ciste(Number(r.stav ?? 0) - Number(r.rezervace ?? 0));
    polozky.set(kod, { kod, cena, sklad: Number.isFinite(sklad) && sklad > 0 ? sklad : 0 });
  }
  return { polozky, duplicity: [...new Set(duplicity)] };
}

const DOTAZ_DATABAZE = `
  SELECT name FROM sys.databases WHERE name LIKE @vzor AND HAS_DBACCESS(name) = 1`;
const DOTAZ_KONTROLY = `
  SELECT (SELECT count(*) FROM dbo.SkCeny WHERE RTRIM(IDS) = @hladina) AS hladin,
         (SELECT count(*) FROM dbo.sSklad WHERE RTRIM(IDS) = @sklad) AS skladu,
         (SELECT max(DatSave) FROM dbo.SKz) AS posledni`;
const DOTAZ_ZASOB = `
  SELECT s.IDS AS kod, s.StavZ AS stav, s.Rezer AS rezervace, c.ProdejC AS cena
    FROM dbo.SKz s
    JOIN dbo.sSklad k ON k.ID = s.RefSklad
    JOIN dbo.SKzCn c ON c.RefAg = s.ID
    JOIN dbo.SkCeny h ON h.ID = c.RefSkCeny
   WHERE RTRIM(k.IDS) = @sklad AND RTRIM(h.IDS) = @hladina AND c.ProdejC <> 0
   ORDER BY s.ID`;

/** Srozumitelná chyba spojení s TOP (bez hesla; tedious ho do zpráv nedává). */
function chybaSpojeni(err) {
  const kod = err?.code ?? '';
  if (kod === 'ELOGIN') return new ChybaImportu(`Databáze TOP odmítla přihlášení (${String(err.message).slice(0, 200)}).`);
  if (['ETIMEOUT', 'ESOCKET', 'ECONNREFUSED'].includes(kod)) {
    return new ChybaImportu(`Databáze TOP neodpovídá (${kod}): síť, whitelist IP u STORMWARE nebo port.`);
  }
  return new ChybaImportu(`Spojení s databází TOP selhalo (${kod || 'chyba'}): ${String(err?.message ?? '').slice(0, 200)}`);
}

/**
 * Spojení s databází TOP přes tedious: { dotaz(text, parametry), zavri() }.
 * Parametry jsou textové (@jmeno). Šifrované, certifikát serveru STORMWARE
 * je vlastní (trustServerCertificate).
 */
export async function pripojTop(n) {
  const { Connection, Request, TYPES } = await import('tedious');
  const conn = new Connection({
    server: n.server,
    authentication: { type: 'default', options: { userName: n.uzivatel, password: n.heslo } },
    options: {
      port: n.port, database: n.databaze ?? undefined, encrypt: true, trustServerCertificate: true,
      connectTimeout: 20_000, requestTimeout: 120_000, readOnlyIntent: true,
    },
  });
  conn.on('error', () => {});
  await new Promise((resolve, reject) => conn.connect((err) => (err ? reject(chybaSpojeni(err)) : resolve())));
  return {
    dotaz(text, parametry = {}) {
      return new Promise((resolve, reject) => {
        const radky = [];
        const r = new Request(text, (err) => (err ? reject(new ChybaImportu(`Dotaz do databáze TOP selhal: ${String(err.message).slice(0, 200)}`)) : resolve(radky)));
        for (const [k, v] of Object.entries(parametry)) r.addParameter(k, TYPES.NVarChar, v);
        r.on('row', (sloupce) => radky.push(Object.fromEntries(sloupce.map((s) => [s.metadata.colName, s.value]))));
        conn.execSql(r);
      });
    },
    zavri() { conn.close(); },
  };
}

/**
 * Načte zásoby z databáze TOP: { databaze, posledniZmena (Date|null),
 * polozky, duplicity }. `pripoj` jde v testech podstrčit.
 */
export async function nactiTop(n, { pripoj = pripojTop } = {}) {
  if (!n) throw new ChybaImportu('Chybí přístup do databáze TOP (proměnné TOP_DB_HOST, TOP_DB_USER, TOP_DB_PASSWORD).');
  const spojeni = await pripoj(n);
  try {
    let databaze = n.databaze;
    if (!databaze) {
      const vzor = `${n.prefix.replaceAll('_', '[_]')}%`;
      databaze = vyberDatabazi((await spojeni.dotaz(DOTAZ_DATABAZE, { vzor })).map((r) => r.name), n.prefix);
      if (!databaze || !VZOR_DATABAZE.test(databaze)) {
        throw new ChybaImportu(`Účet TOP nemá přístup k žádné databázi ${n.prefix}<rok>.`);
      }
      await spojeni.dotaz(`USE [${databaze}]`);
    }
    const [k] = await spojeni.dotaz(DOTAZ_KONTROLY, { hladina: n.hladina, sklad: n.sklad });
    if (Number(k?.hladin) !== 1) throw new ChybaImportu(`V databázi TOP ${databaze} není cenová hladina ${n.hladina}.`);
    if (Number(k?.skladu) !== 1) throw new ChybaImportu(`V databázi TOP ${databaze} není sklad ${n.sklad}.`);
    const radky = await spojeni.dotaz(DOTAZ_ZASOB, { hladina: n.hladina, sklad: n.sklad });
    const posledni = k.posledni instanceof Date && !Number.isNaN(k.posledni.getTime()) ? k.posledni : null;
    return { databaze, posledniZmena: posledni, ...sestavZasoby(radky) };
  } finally {
    spojeni.zavri();
  }
}

/** Dní od poslední změny v databázi TOP (null = neznámo). */
export function dniOdZmeny(posledniZmena, ted = new Date()) {
  if (!(posledniZmena instanceof Date)) return null;
  return Math.floor((ted - posledniZmena) / 86_400_000);
}

/** První číslo hodnoty ve tvaru vyhledávání ([463] nebo 463), jinak null. */
function cisloVyhledani(v) {
  const x = Array.isArray(v) ? v[0] : v;
  const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * Plán importu nad produkty Toneráčku (`tabulky.produkty`: [{ id, pole }])
 * a zásobami TOP (`top.polozky`). Vrací {
 *   upravy: Map id → { tabulka, pole, zmeny } (vstup pro sPrepoctem),
 *   sparovano, bezKodu, mimo: [{ sku, kod }], doNuly: [{ sku, kod, bylo }],
 *   velkeCeny: [{ sku, kod, bylo, bude, zapsano }], kodyBezProduktu: [kód],
 *   zmenCeny, zmenSkladu, blokujici: [text], upozorneni: [text] }.
 */
export function naplanujTop(tabulky, top, { cenyJdou = false, vyraditJde = false } = {}) {
  const upravy = new Map();
  const mimo = [];
  const doNuly = [];
  const velkeCeny = [];
  const pouzite = new Set();
  let sparovano = 0;
  let bezKodu = 0;
  let sCenou = 0;
  let zmenCeny = 0;
  let zmenSkladu = 0;

  for (const z of tabulky.produkty ?? []) {
    const kod = klicKodu(z.pole.supplierCode);
    if (!kod) { bezKodu += 1; continue; }
    const sku = typeof z.pole.sku === 'string' ? z.pole.sku : '';
    const t = top.polozky.get(kod);
    if (t) { sparovano += 1; pouzite.add(kod); } else mimo.push({ sku, kod });
    const cena = t ? t.cena : 0;
    const sklad = t ? t.sklad : 0;
    const bylo = cisloVyhledani(z.pole.costPrice);
    if (bylo > 0) sCenou += 1;

    const zmeny = [];
    if (!stejneVypocty(z.pole.costPrice, [cena])) {
      const skok = bylo > 0 && cena > 0 && Math.abs(cena - bylo) / bylo > SKOK_CENY;
      if (skok) velkeCeny.push({ sku, kod, bylo, bude: cena, zapsano: cenyJdou });
      if (!skok || cenyJdou) {
        zmeny.push({ pole: 'costPrice', bylo: z.pole.costPrice, bude: [cena] });
        zmenCeny += 1;
        if (bylo > 0 && cena === 0) doNuly.push({ sku, kod, bylo });
      }
    }
    if (!stejneVypocty(z.pole.stock, [sklad])) {
      zmeny.push({ pole: 'stock', bylo: z.pole.stock, bude: [sklad] });
      zmenSkladu += 1;
    }
    if (zmeny.length) {
      const pole = { ...z.pole };
      for (const x of zmeny) pole[x.pole] = x.bude;
      upravy.set(z.id, { tabulka: 'produkty', pole, zmeny });
    }
  }

  const blokujici = [];
  const upozorneni = [];
  if (!top.polozky.size) blokujici.push('TOP nevrátil žádnou zásobu s cenou v hladině SEIL.');
  const strop = Math.max(20, Math.ceil(sCenou * 0.05));
  if (doNuly.length > strop && !vyraditJde) {
    blokujici.push(`Cenu by ztratilo ${doNuly.length} produktů (pojistka nad ${strop}), např. ${doNuly.slice(0, 5).map((x) => `${x.sku} (${x.kod})`).join(', ')}.`);
  }
  if (velkeCeny.length && !cenyJdou) {
    upozorneni.push(`Nákupní cena se mění o víc než ${SKOK_CENY * 100} % u ${velkeCeny.length} produktů, nezapsáno: ${velkeCeny.slice(0, 5).map((x) => `${x.sku} ${x.bylo} → ${x.bude}`).join(', ')}.`);
  }
  if (top.duplicity?.length) upozorneni.push(`Kód je ve skladu TOP víckrát, platí první: ${top.duplicity.slice(0, 10).join(', ')}.`);
  const kodyBezProduktu = [...top.polozky.keys()].filter((k) => !pouzite.has(k));
  return { upravy, sparovano, bezKodu, mimo, doNuly, velkeCeny, kodyBezProduktu, zmenCeny, zmenSkladu, blokujici, upozorneni };
}

/** JSON se seřazenými klíči: jsonb v databázi pořadí klíčů nedrží. */
export function kanonicky(v) {
  if (Array.isArray(v)) return `[${v.map(kanonicky).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${kanonicky(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** Záznamy sortimentu Toneráčku po tabulkách: { <klíč>: [{ id, pole }] }. */
export async function sortimentToneracku(db, shopId) {
  const tabulky = Object.fromEntries(SCHEMA_TONERACEK.tabulky.map((t) => [t.klic, []]));
  const radky = await db`SELECT id, tabulka, pole FROM sortiment_zaznamy WHERE shop_id = ${shopId} ORDER BY tabulka, poradi, id`;
  for (const r of radky) tabulky[r.tabulka]?.push({ id: r.id, pole: r.pole });
  return tabulky;
}

/** Plán i se záznamy k zápisu po přepočtu (produkty a dotčené multipacky). */
export function planSPrepoctem(tabulky, top, volby = {}) {
  const plan = naplanujTop(tabulky, top, volby);
  const zaznamy = plan.blokujici.length ? [] : sPrepoctem(SCHEMA_TONERACEK, tabulky, plan.upravy);
  return { ...plan, zaznamy };
}

/** Text události importu: co se změnilo. */
export function textImportu(plan) {
  const prepocteno = plan.zaznamy.filter((z) => !z.primo).length;
  return `Import TOP: nákupní cena ${plan.zmenCeny}, sklad ${plan.zmenSkladu}, přepočteno navázaných ${prepocteno}`
    + (plan.velkeCeny.some((x) => !x.zapsano) ? `, nezapsaný skok ceny ${plan.velkeCeny.filter((x) => !x.zapsano).length}` : '');
}

/**
 * Zapíše import do sortimentu Toneráčku v transakci `tx` pod zámkem řádku
 * sortiment_eshopu (stejným jako úpravy a ostatní importy), ověří zápis
 * a přidá událost `import` (`detail.zdroj = 'top'`). Vrací plán se
 * záznamy. Blokující pojistka nebo nesrovnalost po zápisu vyhodí
 * ChybaImportu (transakce se vrátí).
 */
export async function zapisTop(tx, shopId, top, { cenyJdou = false, vyraditJde = false, kdo = null, rucne = false, ted = new Date() } = {}) {
  await limityTransakce(tx);
  await tx`SET LOCAL statement_timeout = '60s'`;
  const [s] = await tx`SELECT schema_webu, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId} FOR UPDATE`;
  if (!s || s.schema_webu !== 'toneracek') throw new ChybaImportu('E-shop nevede sortiment Toneráčku.');

  const plan = planSPrepoctem(await sortimentToneracku(tx, shopId), top, { cenyJdou, vyraditJde });
  if (plan.blokujici.length) throw new ChybaImportu(`Import nejde zapsat: ${plan.blokujici.join(' ')}`);

  if (plan.zaznamy.length) {
    await tx`
      UPDATE sortiment_zaznamy AS z SET pole = x.pole, zmeneno = NOW()
        FROM jsonb_to_recordset(${tx.json(plan.zaznamy.map((z) => ({ id: z.id, pole: z.pole })))}) AS x(id text, pole jsonb)
       WHERE z.shop_id = ${shopId} AND z.id = x.id`;
    await tx`UPDATE sortiment_eshopu SET verze = verze + 1, modified_at = NOW() WHERE shop_id = ${shopId}`;
  }

  const ulozene = new Map(Object.values(await sortimentToneracku(tx, shopId)).flat().map((z) => [z.id, z.pole]));
  const problemy = plan.zaznamy.filter((z) => kanonicky(ulozene.get(z.id)) !== kanonicky(z.pole)).map((z) => z.id);
  if (problemy.length) throw new ChybaImportu(`Ověření po zápisu našlo ${problemy.length} nesrovnalostí: ${problemy.slice(0, 5).join(', ')}.`);

  const dni = dniOdZmeny(top.posledniZmena, ted);
  const upozorneni = [...plan.upozorneni];
  if (dni !== null && dni >= STARE_DNI) {
    upozorneni.push(`V databázi TOP ${top.databaze} se ${dni} dní nic neuložilo: nezaložil TOP nový rok? Přístup do nové databáze zařídí TOP u STORMWARE.`);
  }
  await tx`
    INSERT INTO sortiment_udalosti (shop_id, druh, text, detail, created_by)
    VALUES (${shopId}, 'import', ${textImportu(plan).slice(0, 500)},
            ${tx.json({
              zdroj: 'top', ok: true, rucne, databaze: top.databaze,
              posledniZmenaTop: top.posledniZmena?.toISOString() ?? null,
              zasob: top.polozky.size, sparovano: plan.sparovano, bezKodu: plan.bezKodu,
              mimo: plan.mimo.length, kodyBezProduktu: plan.kodyBezProduktu.length,
              cen: plan.zmenCeny, skladu: plan.zmenSkladu, prepocteno: plan.zaznamy.filter((z) => !z.primo).length,
              doNuly: plan.doNuly.slice(0, 50), velkeCeny: plan.velkeCeny.slice(0, 50), upozorneni: upozorneni.slice(0, 20),
            })},
            ${kdo})`;
  return { ...plan, upozorneni, staraData: dni !== null && dni >= STARE_DNI ? dni : null, zdroj: s.zdroj };
}
