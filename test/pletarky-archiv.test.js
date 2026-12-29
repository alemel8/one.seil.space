// Archiv smluv s pletařkami (src/pletarky-archiv.js) a mazání, před kterým se do
// něj ukládá: profil pletařky (smazatPletarku v src/pletarky.js) a poptávka
// (src/routes/poptavky.js).
//
// Nad databází:
//   • smazání profilu, u kterého je všechno, co být může, celé i se zachovaným
//     záznamem: co je v archivu, kde všude po ní něco zůstalo, soubory na disku
//     a že se druhé pletařky u týchž poptávek nic netýká; druhé mazání;
//   • kdo do archivu patří, do kdy se co drží a kdy už se neuloží;
//   • co obsluha u zakázky zapíše až po smazání profilu, i ve chvíli, kdy se maže;
//   • naše příze, kterou má pletařka po zrušené registraci ještě u sebe;
//   • závazné potvrzení, které zrovna odchází, a zpráva po smazaném profilu.
//
// Proti serveru:
//   • smazání poptávky: smlouva mu brání u oslovení i z archivu, odpovědi se uloží
//     jednou, souhlasy až s profilem;
//   • smazání poptávky × smazání profilu na skutečných spojeních, v obou pořadích;
//   • lhůta profilu po Hotové z obou míst, kde se zapíše;
//   • smazání profilu v CRM: co řekne otázka a co hláška;
//   • obrazovka Archiv smluv: hledání, údaje, smazání po lhůtě, práva a rozsah.
//
// Odesílatel, push i ARES jsou podstrčené, nic neodchází. Plánovač testovacího
// serveru drží zarážka jako v test/pletarky-postup.test.js. Jen smyšlené údaje na
// doméně archiv-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-archiv.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { drzet, frontaZa, soubeh } from './pomocnici/soubeh.js';
import { dekoduj, formular } from './pomocnici/karta-pletarek.js';
import { fotkyKTestu } from './pomocnici/fotky-kusu.js';
import { bezOdmen } from './pomocnici/odmeny.js';
import { hodnotyFormulare } from './pomocnici/render.js';
import { verejna } from './pomocnici/verejne.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { DRUHY_ARCHIVU, smazatZArchivu, smlouvaPoptavkyDo, zustaneVArchivu } from '../src/pletarky-archiv.js';
import { nastavStav, registrujUcetEshopu, smazatPletarku, zalozPletarku } from '../src/pletarky.js';
import { zalozNabidku } from '../src/nabidky.js';
import { schvalitNabidku, udajeObjednavkyZFormulare } from '../src/nabidky-objednavka.js';
import { platnaDohoda } from '../src/pletarky-dohoda.js';
import { zapsatDohodu } from '../src/pletarky-smlouva.js';
import { zapsatPredani, zapsatPrevzeti } from '../src/pletarky-kus.js';
import { zpracujZakazky } from '../src/pletarky-postup.js';
import { bezOdmeny } from '../src/pletarky-odmeny.js';
import { pushZrusenaRegistrace } from '../src/pletarky-rozeslani.js';
import { prizeJeZpatky, vymenitPletarku } from '../src/pletarky-vraceni.js';
import { poDokonceniPoptavky, vybratPletarku, zrusitOsloveni } from '../src/pletarky-zakazky.js';
import { vytvorStitek } from '../src/stitky-pletarek.js';
import { zapomenOvereni } from '../src/ares.js';
import { pridejMesice, zalozPoptavku } from '../src/poptavky.js';
import { MEDIA_DIR, deleteAttachment, saveAttachment } from '../src/attachments.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;

const NOW = new Date();
const DNES = prazskeDatum(NOW);
const ROK = Number(DNES.slice(0, 4));
const den = (n) => pridejDny(DNES, n);
const kdy = (n) => new Date(NOW.getTime() + n * 86_400_000);
/** Dny pevné zakázky: všechno v roce 2026, zákazník ji převzal až v lednu 2027. */
const D = (s) => new Date(s);
const PO_ZAKAZCE = D('2027-03-01T10:00:00Z');

const PODMINKY = 'https://www.archiv-test.cz/podminky-spoluprace';
const CESTA = '/crm/pletarky/archiv';
const POPTAVKY = '/ucetnictvi/poptavky';

test('druhy archivu mají český název', () => {
  assert.deepEqual(DRUHY_ARCHIVU, { smlouva: 'Smlouva', nabidka: 'Nabídka', odmitnuti: 'Odmítnutí', souhlas: 'Souhlas s podmínkami' });
});

describe('archiv nad databází a proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  // Každý text je na světě jen jednou, takže jde najít, kde všude zůstal.
  const ZAKAZNICE = Object.freeze({ jmeno: `Jana Zákaznická${r}`, email: `zakaznice-${r}@archiv-test.cz`, telefon: '+420 777 123 456' });
  const shopIds = [];
  const uzivatele = [];
  const sids = [];
  const soubory = [];
  /** Poptávky a oslovení, i ta mezitím smazaná: podle nich se uklidí záznamy o připomínkách. */
  const zakazky = [];
  const u = {};
  const shop = {};
  let sql;
  let fotky;
  let zarazka;
  let poradi = 0;

  // ── Stavba ───────────────────────────────────────────────────

  async function eshop(klic) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`archiv-${klic}-${r}`}, ${`Archiv ${klic} ${r}`}, 'https://www.archiv-test.cz', TRUE,
              ${`Dílna ${r}`}, ${`dilna-${r}@archiv-test.cz`}, ${`obchod-${r}@archiv-test.cz`})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_odkaz, podminky_odkaz)
              VALUES (${s.id}, TRUE, 'https://www.archiv-test.cz/muj-ucet/zakazky', ${PODMINKY})`;
    await sql`INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
              VALUES (${`Archiv ${klic} ${r}`}, '', ${s.id}, 'objednavka', ${`a${r}NNNN`}, 0, 4, TRUE)`;
    shop[klic] = s;
  }

  async function uzivatel(klic, { admin = false, povolit = [], zakazat = [], eshopy = null } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`archiv-${klic}-${r}@archiv-test.cz`}, 'x', 'Olga', ${`Obsluhová ${klic}`}, ${admin}, TRUE, ${eshopy !== null}) RETURNING id`;
    uzivatele.push(x.id);
    for (const k of [...povolit, ...zakazat]) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, ${povolit.includes(k)})`;
    if (eshopy) await dejPodprojekty(sql, x.id, eshopy);
    const { sid, cookie } = await prihlas(sql, x.id);
    sids.push(sid);
    u[klic] = { id: x.id, ...pozadavky(cookie) };
  }

  /** IČO s platnou kontrolní číslicí, které nikdo jiný nemá. */
  const noveIco = () => {
    const c = String(crypto.randomInt(1_000_000, 9_999_999));
    return c + ((11 - ([...c].reduce((s, x, i) => s + x * (8 - i), 0) % 11)) % 10);
  };

  /** Spolupracující pletařka, výchozí se souhlasem před 20 dny: { id, contactId, shopId, email, prijmeni, telefon }. */
  async function pletarka({ s = shop.a, souhlas = true, prijmeni = `Smyšlená${++poradi}`, stav = 'spolupracuje', smazatPo = den(30), telefon = '+420 608 000 111', ...profil } = {}) {
    const email = `pletarka-${r}-${++poradi}@archiv-test.cz`;
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno: 'Drahomíra', prijmeni, telefon });
      const zalozena = await zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', stav, emailOverenAt: kdy(-60), registrovanaAt: kdy(-60), smazatPo, profil,
      });
      return { id: zalozena.id, contactId: ucet.contactId };
    });
    const pl = { ...p, shopId: s.id, email, prijmeni, telefon };
    if (souhlas) await odsouhlas(pl);
    return pl;
  }

  /** Souhlas s podmínkami rovnou v tabulce. */
  const odsouhlas = (pl, sloupce = {}) => sql`
    INSERT INTO pletarky_podminky ${sql({
      pletarka_id: pl.id, verze: '2026-01-05', potvrzeno_at: kdy(-20), zdroj: 'ucet', vlastnictvi: true, prohlaseni: true,
      jmeno: `Drahomíra ${pl.prijmeni}`, email: pl.email, ...sloupce,
    })}`;

  async function poptavka({ s = shop.a, zprava = '', polozky = [], ...sloupce } = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: s.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: kdy(-7), predlohaPletarkam: false,
      typ: 'Upletení', nazev: `Svetr: ${ZAKAZNICE.jmeno}`, ...ZAKAZNICE, firma: '', ico: '', zprava,
      udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }], polozky,
    }, { prilohy: [] });
    if (Object.keys(sloupce).length) await sql`UPDATE poptavky SET ${sql(sloupce)} WHERE id = ${p.id}`;
    zakazky.push(p.id);
    return { ...p, s };
  }

  /** Oslovení rovnou v tabulce, výchozí nabídka 1 500 Kč na termín za 40 dnů. Vrací id. */
  async function osloveni(p, pl, sloupce = {}) {
    const [o] = await sql`
      INSERT INTO poptavky_pletarky ${sql({
        poptavka_id: p.id, pletarka_id: pl.id, stav: 'nabidla', cena_prace: 1500, termin: den(40),
        odeslano_at: kdy(-6), odpoved_at: kdy(-5), ...sloupce,
      })} RETURNING id`;
    zakazky.push(o.id);
    return Number(o.id);
  }
  const ODMITNUTI = Object.freeze({ stav: 'odmitla', cena_prace: null, termin: null });

  /** Zaplacená objednávka z nabídky na míru k poptávce. `prijemce` = balík s přízí jde pletařce. */
  async function zaplacena(p, { prijemce = null, objednavka = {} } = {}) {
    const c = `${r}-${++poradi}`;
    const [order, n] = [`archiv-o-${c}`, `archiv-n-${c}`];
    await sql`INSERT INTO shop_orders ${sql({
      id: order, shop_id: p.s.id, order_number: `V${c}`, status: 'Přijata', payment_method: 'Bankovní převod', email: ZAKAZNICE.email, total_price: 4600, ...objednavka,
    })}`;
    await sql`INSERT INTO nabidky ${sql({
      id: n, cislo: `N${c}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: order, na_miru: true, rozhodnuto_at: kdy(-2), zaplaceno_at: kdy(-1),
      ...(prijemce && {
        doruceni: 'prijemce', prijemce_pletarka_id: prijemce.id, prijemce_jmeno: 'Drahomíra', prijemce_prijmeni: prijemce.prijmeni,
        prijemce_telefon: prijemce.telefon, prijemce_email: prijemce.email,
      }),
    })}`;
    await sql`INSERT INTO nabidky_polozky ${sql([
      { nabidka_id: n, poradi: 0, sku: 'VL-MERINO', nazev: 'Merino šedá 100 g', pocet: 6 },
      { nabidka_id: n, poradi: 1, sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1 },
    ])}`;
    await sql`UPDATE poptavky SET stav = 'objednana', shop_order_id = ${order} WHERE id = ${p.id}`;
    return { n, order, cislo: `V${c}` };
  }

  /**
   * Nabídka s přízí pro vybranou pletařku, kterou zákaznice opravdu schválila a zaplatila:
   * schválení píše příjemce balíku do objednávky, nabídky i historie. Bez e-mailu se
   * zálohová faktura jen vystaví, PDF k ní by pouštělo prohlížeč.
   */
  async function schvalenaSPrizi(p) {
    const n = await zalozNabidku(sql, p.id);
    const { udaje } = udajeObjednavkyZFormulare({
      jmeno: 'Jana', prijmeni: 'Zákaznická', telefon: ZAKAZNICE.telefon, email: ZAKAZNICE.email, ulice: 'Dlouhá 1', mesto: 'Brno', psc: '602 00',
      platba: 'transfer', doruceni: 'prijemce',
    });
    await sql`UPDATE shop_poptavky SET zakazky_z_nabidky = TRUE WHERE shop_id = ${p.s.id}`;
    try {
      const v = await schvalitNabidku(sql, n.id, { ...udaje, email: '' }, { uzivatelId: u.spravce.id });
      assert.equal(v.ok, true, JSON.stringify(v));
      await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${DNES} WHERE order_id = ${v.orderId} AND type = 'proforma'`;
      await sql`UPDATE nabidky SET zaplaceno_at = ${NOW} WHERE id = ${n.id}`;
      return { n: n.id, order: v.orderId, cislo: v.orderNumber };
    } finally {
      await sql`UPDATE shop_poptavky SET zakazky_z_nabidky = FALSE WHERE shop_id = ${p.s.id}`;
    }
  }

  /** Snímek smlouvy pro testy, které si skládají zakázku rovnou v tabulce. */
  const snimek = (data = {}) => sql.json({
    cislo: 'POP26-0042', objednavka: '2600123', cena: 1500, termin: '2026-12-01', prize: 'Merino šedá 100 g × 6', prizeDo: '2026-10-20',
    zadani: { cislo: 'POP26-0042', coUplest: 'Svetr', velikost: 'M', poznamka: '' }, doplneni: [], predlohy: { pocet: 0, otisky: [] },
    verze: '2026-01-05', podminkyOdkaz: `${PODMINKY}/2026-01-05`, pletarkaPlatceDph: false, kdo: null, ...data,
  });
  /** Sloupce oslovení se smlouvou. */
  const smlouva = (sloupce = {}) => ({ stav: 'vybrana', potvrzeni: snimek(), potvrzeno_at: kdy(-3), rozhodnuto_at: kdy(-4), ...sloupce });

  /** Příloha pletařky s opravdovým souborem: ukázka, nebo fotka práce. */
  async function priloha(sloupce) {
    const buf = Buffer.from(crypto.randomUUID());
    const ulozena = await saveAttachment(buf, 'image/jpeg', `pletarka-${crypto.randomBytes(8).toString('hex')}`, { archive: true });
    soubory.push(ulozena.filename);
    const [f] = await sql`INSERT INTO attachments ${sql({ path: ulozena.filename, original_name: 'fotka.jpg', mime: ulozena.mime, size: ulozena.size, ...sloupce })} RETURNING id, path`;
    return f;
  }
  const naDisku = (f) => existsSync(path.join(MEDIA_DIR, f.path));
  /** Ukázka z registrace a práce z účtu s fotkou, uložená k zakázce. Vrací obě přílohy. */
  async function ukazkaAPrace(pl, o, { nazev, popis }) {
    const [prace] = await sql`
      INSERT INTO pletarky_reference (pletarka_id, osloveni_id, externi_id, nazev, druh, popis)
      VALUES (${pl.id}, ${o}, ${crypto.randomUUID()}, ${nazev}, 'svetry', ${popis}) RETURNING id`;
    return [
      await priloha({ pletarka_id: pl.id, category: 'ukazka' }),
      await priloha({ pletarka_id: pl.id, pletarka_reference_id: prace.id, category: 'reference' }),
    ];
  }
  /** Štítek Zásilkovny na balík s přízí. */
  const stitek = (p, pl, misto) => sql`
    INSERT INTO pletarky_stitky ${sql({
      pletarka_id: pl.id, shop_id: p.s.id, poptavka_id: p.id, klic: crypto.randomUUID(), stav: 'vytvorena', packet_id: `${r}${++poradi}`,
      jmeno: 'Drahomíra', prijmeni: pl.prijmeni, email: pl.email, telefon: pl.telefon, misto_id: '4321', misto_nazev: misto, hodnota: 900, hmotnost: 1,
    })}`;

  /** Podstrčený odesílatel, push, ARES a log pro výběr, výměnu a zpracování zakázek. */
  const volby = (odeslane = []) => ({
    now: NOW, uzivatelId: u.spravce.id, push: async () => {}, cekej: async () => {},
    posli: async (z) => { odeslane.push(z); return { id: 'test' }; },
    fetchImpl: async () => Response.json({ zaznamy: [{ zivnosti: [{ druhZivnosti: 'L', predmetPodnikani: 'Výroba, obchod a služby', datumVzniku: '2020-01-01' }] }] }),
  });

  const archiv = (pl) => sql`
    SELECT druh, shop_id, pletarka_id, contact_id, jmeno, email, ico, poptavka_cislo, kdy, data, uchovat_do::text AS uchovat_do
      FROM pletarky_archiv WHERE pletarka_id = ${pl.id} ORDER BY kdy, id`;
  /** Stručně: [druh, číslo poptávky, do kdy]. */
  const strucne = async (pl) => (await archiv(pl)).map((x) => [x.druh, x.poptavka_cislo, x.uchovat_do]);

  /** Tabulky, ve kterých je někde (v kterémkoli sloupci) daný text. */
  async function kdeJe(text) {
    const tabulky = await sql`
      SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname`;
    assert.ok(tabulky.length > 100, 'prochází se celé schéma');
    const kde = [];
    for (const { t } of tabulky) {
      const [{ je }] = await sql`SELECT EXISTS (SELECT 1 FROM ${sql(t)} x WHERE strpos(to_jsonb(x)::text, ${text}) > 0) AS je`;
      if (je) kde.push(t);
    }
    return kde;
  }

  /** Všechno, co patří pletařce: profil, souhlasy, práce, přílohy, štítky, oslovení a co na nich visí. */
  const vseJeji = async (pl) => [...await sql`
    WITH o AS (SELECT * FROM poptavky_pletarky WHERE pletarka_id = ${pl.id})
    SELECT * FROM (
      SELECT 'pletarky' AS t, to_jsonb(x) AS radek FROM pletarky x WHERE id = ${pl.id}
      UNION ALL SELECT 'souhlasy', to_jsonb(x) FROM pletarky_podminky x WHERE pletarka_id = ${pl.id}
      UNION ALL SELECT 'práce', to_jsonb(x) FROM pletarky_reference x WHERE pletarka_id = ${pl.id}
      UNION ALL SELECT 'štítky', to_jsonb(x) FROM pletarky_stitky x WHERE pletarka_id = ${pl.id}
      UNION ALL SELECT 'archiv', to_jsonb(x) FROM pletarky_archiv x WHERE pletarka_id = ${pl.id}
      UNION ALL SELECT 'oslovení', to_jsonb(o) FROM o
      UNION ALL SELECT 'přílohy', to_jsonb(x) FROM attachments x WHERE pletarka_id = ${pl.id} OR osloveni_id IN (SELECT id FROM o)
      UNION ALL SELECT 'dotazy', to_jsonb(x) FROM poptavky_otazky x WHERE osloveni_id IN (SELECT id FROM o)
      UNION ALL SELECT 'zprávy', to_jsonb(x) FROM pletarky_zpravy x WHERE osloveni_id IN (SELECT id FROM o)
    ) v ORDER BY t, radek->>'id'`];

  before(async () => {
    await serverBezi();
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    fotky = fotkyKTestu(sql);
    zapomenOvereni();
    await eshop('a');
    await eshop('b');
    const { podprojekt } = await projektSEshopy(sql, { firmaId: `archiv-firma-${r}`, nazev: `Archiv ${r}`, eshopy: [shop.a.id, shop.b.id] });
    await uzivatel('spravce', { admin: true, povolit: ['ucetnictvi.poptavky-vse', 'ucetnictvi.odmeny-pletarek'] });
    await uzivatel('omezeny', { eshopy: [podprojekt.get(shop.a.id)] });
    await uzivatel('bezPrava', { zakazat: ['crm.pletarky'] });
    const nejstarsi = await poptavka({ created_at: new Date(0) });
    await osloveni(nejstarsi, await pletarka(), { stav: 'vybrana' });
    await zaplacena(nejstarsi);
    zarazka = await drzet((tx) => tx`SELECT id FROM poptavky WHERE id = ${nejstarsi.id} FOR UPDATE`);
  });

  after(async () => {
    if (!sql) return;
    await zarazka?.konec();
    await fotky.uklid();
    for (const f of soubory) await deleteAttachment(f);
    await sql`DELETE FROM notification_log WHERE event_type = 'pletarky_zakazka' AND split_part(event_key, ':', 2) = ANY(${zakazky.map(String)})`;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM pletarky_archiv WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM pletarky_stitky WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM accounting_invoices WHERE order_id IN (SELECT id FROM shop_orders WHERE shop_id = ANY(${shopIds}))`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`pletarka-${r}-%@archiv-test.cz`}`;
    await sql`DELETE FROM crm_companies WHERE id = ${`archiv-firma-${r}`}`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
    if (sids.length) await sql`DELETE FROM session WHERE sid = ANY(${sids})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
    await closeAll();
  });

  // ── Smazání profilu se vším ──────────────────────────────────

  /**
   * Pletařka se vším, co o ní One SEIL může mít, a u týchž poptávek druhá, které se
   * nic stát nesmí. Smlouvy vznikly opravdovým výběrem a potvrzením:
   *   hotova    – zaplacená, po potvrzení jiná cena, příze o pět dní později, dodaná;
   *   vymenena  – se smlouvou a s naší přízí, balík s ní šel přímo z objednávky; zakázku
   *               potom dostala druhá;
   *   nabidka, odmitnuti – odpovědi se zprávou; bezOdpovedi – jen oslovená.
   */
  async function vsechno(znacka) {
    const T = Object.fromEntries(['zprava', 'dotaz', 'prace', 'popis', 'oSobe', 'region', 'zkusenost', 'souhlas', 'poznamka', 'misto', 'doplnit', 'firma']
      .map((k) => [k, `${k}-${znacka}-${r}`]));
    const telefon = `+420 6${String(crypto.randomInt(10_000_000, 99_999_999))}`;
    const pl = await pletarka({
      souhlas: false, prijmeni: `Archivní${znacka}${r}`, telefon, region: T.region, zkusenost: T.zkusenost, o_sobe: T.oSobe, ico: noveIco(), firma_ares: T.firma,
      vydejni_misto_id: '4321', vydejni_misto: T.misto,
    });
    const { ico } = (await sql`
      UPDATE pletarky SET souhlas_text = ${T.souhlas}, poznamka_obsluhy = ${T.poznamka} WHERE id = ${pl.id} RETURNING ico`)[0];
    await odsouhlas(pl, { zdroj: 'email', zapsal: u.spravce.id, potvrzeno_at: D('2026-01-10T11:00:00Z') });
    await odsouhlas(pl, { verze: '2026-08-20', prohlaseni: false, ico, jmeno: `Drahomíra Dřívější${r}`, potvrzeno_at: D('2026-09-01T08:00:00Z') });
    const druha = await pletarka({ prijmeni: `Druhá${znacka}${r}` });

    const zakazka = async ({ balikSPrizi = false } = {}) => {
      const p = await poptavka({
        stav: 'domlouva_se', zprava: `Prosím hřejivý svetr. ${ZAKAZNICE.jmeno}, ${ZAKAZNICE.telefon}, ${ZAKAZNICE.email}`,
        polozky: [{ sku: 'VL-MERINO', nazev: 'Merino šedá 100 g', pocet: 6, cenaZaKus: 100, poznamka: '' }],
      });
      const x = { p, o: await osloveni(p, pl, { zprava: T.zprava }), od: await osloveni(p, druha), ...(!balikSPrizi && await zaplacena(p)) };
      // Dotaz pletařky a z něj společné upřesnění pro všechny: to je součást smlouvy.
      const [spolecna] = await sql`
        INSERT INTO poptavky_otazky (poptavka_id, text, odpoved, odpoved_at, odpovedel) VALUES (${p.id}, 'Jaký výstřih?', 'Do véčka.', ${kdy(-5)}, ${u.spravce.id}) RETURNING id`;
      await sql`
        INSERT INTO poptavky_otazky (poptavka_id, osloveni_id, externi_id, text, z_uctu, odpoved, odpoved_at, odpovedel, spolecna_id)
        VALUES (${p.id}, ${x.o}, ${crypto.randomUUID()}, ${T.dotaz}, TRUE, 'Do véčka.', ${kdy(-5)}, ${u.spravce.id}, ${spolecna.id})`;
      assert.equal((await vybratPletarku(sql, { poptavkaId: p.id, osloveniId: x.o, ...volby() })).ok, true);
      if (balikSPrizi) {
        Object.assign(x, await schvalenaSPrizi(p));
        await zpracujZakazky(sql, { osloveniIds: [x.o], ...volby() });
      }
      const [po] = await sql`SELECT potvrzeno_at FROM poptavky_pletarky WHERE id = ${x.o}`;
      assert.ok(po.potvrzeno_at, 'závazné potvrzení odešlo');
      x.fotky = [await fotky.pridej(x.o, 'kus'), await fotky.pridej(x.o, 'stitek')];
      return x;
    };

    const hotova = await zakazka();
    assert.equal((await zapsatDohodu(sql, { poptavkaId: hotova.p.id, osloveniId: hotova.o, cena: 1650, termin: den(45), ...volby() })).ok, true);
    await sql`
      UPDATE poptavky_pletarky SET potvrzeno_at = ${D('2026-10-05T09:00:00Z')}, prize_prijata_dne = '2026-10-12', doplnit_text = ${T.doplnit},
             upleteno_at = ${D('2026-11-20T18:30:00Z')}, predano_at = ${D('2026-12-29T07:15:00Z')}, doruceno_at = ${D('2027-01-02T12:00:00Z')}
       WHERE id = ${hotova.o}`;
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${hotova.p.id}`;

    const vymenena = await zakazka({ balikSPrizi: true });
    await sql`UPDATE poptavky_pletarky SET potvrzeno_at = ${D('2026-10-06T09:00:00Z')}, prize_prijata_dne = '2026-10-14' WHERE id = ${vymenena.o}`;
    await stitek(vymenena.p, pl, T.misto);
    assert.equal((await vymenitPletarku(sql, { poptavkaId: vymenena.p.id, osloveniId: vymenena.o, duvod: 'dohoda', ...volby() })).ok, true);
    await sql`UPDATE poptavky_pletarky SET rozhodnuto_at = ${D('2026-11-02T09:00:00Z')} WHERE id = ${vymenena.o}`;
    assert.equal((await vybratPletarku(sql, { poptavkaId: vymenena.p.id, osloveniId: vymenena.od, ...volby() })).ok, true);
    // Balík objednávky vezl kus druhé, k původní nepatří.
    await sql`UPDATE shop_orders SET doruceno_at = ${D('2028-01-05T12:00:00Z')} WHERE id = ${vymenena.order}`;

    const odpoved = async (sloupce) => {
      const p = await poptavka();
      return { p, o: await osloveni(p, pl, sloupce), od: await osloveni(p, druha) };
    };
    const nabidka = await odpoved({ zprava: T.zprava, cena_prace: 2200, termin: '2026-08-15', odpoved_at: D('2026-06-01T09:00:00Z') });
    const odmitnuti = await odpoved({ ...ODMITNUTI, zprava: T.zprava, odpoved_at: D('2026-07-01T09:00:00Z') });
    const bezOdpovedi = await odpoved({ stav: 'odeslano', cena_prace: null, termin: null, odpoved_at: null });

    const jeji = await ukazkaAPrace(pl, hotova.o, { nazev: T.prace, popis: T.popis });
    // Druhá má taky ode všeho něco.
    await ukazkaAPrace(druha, vymenena.od, { nazev: 'Svetr', popis: '' });
    await stitek(vymenena.p, druha, 'Jihlava');
    await fotky.pridej(vymenena.od, 'kus');
    await sql`INSERT INTO poptavky_otazky (poptavka_id, osloveni_id, text) VALUES (${nabidka.p.id}, ${nabidka.od}, 'Kdy to má být?')`;
    await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data) VALUES (${vymenena.od}, 'zbyva', 'x', '{}')`;
    return { pl, druha, ico, T, hotova, vymenena, nabidka, odmitnuti, bezOdpovedi, jeji };
  }

  /** Co má o zakázce říct smlouva v archivu, ze stavu před smazáním. */
  async function smlouvaPredem(x) {
    const [o] = await sql`SELECT potvrzeni, zmeny, zivnost FROM poptavky_pletarky WHERE id = ${x.o}`;
    const [v] = await sql`
      SELECT MAX(created_at) AS kdy FROM poptavky_udalosti WHERE poptavka_id = ${x.p.id} AND detail->>'akce' = 'vyber' AND detail->'pletarka_ids' ? ${x.pl.id}`;
    return { potvrzeni: o.potvrzeni, zmeny: o.zmeny, vybrana: v.kdy.toISOString(), zivnost: o.zivnost, objednavka: x.cislo };
  }

  for (const zachovat of [false, true]) {
    test(`smazání profilu se vším${zachovat ? ', po kterém zůstane záznam vyřazené' : ''}: v archivu je, co bylo domluvené, jinde nezbude nic navíc`, async () => {
      const x = await vsechno(zachovat ? 'B' : 'A');
      const { pl, druha, T } = x;
      if (zachovat) await nastavStav(sql, pl.id, 'nespolupracuje', { uzivatelId: u.spravce.id });
      const [hotova, vymenena] = [await smlouvaPredem({ ...x.hotova, pl }), await smlouvaPredem({ ...x.vymenena, pl })];
      const druhaPredtim = await vseJeji(druha);
      assert.deepEqual([...new Set(druhaPredtim.map((v) => v.t))].sort(), ['dotazy', 'oslovení', 'pletarky', 'práce', 'přílohy', 'souhlasy', 'štítky', 'zprávy'].sort());
      assert.ok([...x.jeji, ...x.hotova.fotky, ...x.vymenena.fotky].every(naDisku));
      // Telefon bez předvolby, ať se najde i zapsaný bez mezer.
      const jejiUdaje = { ...T, jmeno: pl.prijmeni, email: pl.email, telefon: pl.telefon.replace('+420 ', ''), ico: x.ico, id: pl.id };
      for (const [co, text] of Object.entries(jejiUdaje)) assert.notDeepEqual(await kdeJe(text), [], `${co}: před smazáním tam je`);
      assert.equal(await zustaneVArchivu(sql, pl.id), true);

      await bezOdmen(sql, pl.id);
      const v = await smazatPletarku(sql, pl.id, { uzivatelId: u.spravce.id, now: PO_ZAKAZCE });
      assert.deepEqual([v.ok, v.zachovanZaznam, v.archivovano, v.priloh], [true, zachovat, true, 2]);

      // Jeden řádek na skutečnost, s údaji z profilu a u souhlasu z chvíle, kdy ho dala.
      const kdo = { shop_id: shop.a.id, pletarka_id: pl.id, contact_id: pl.contactId, jmeno: `Drahomíra ${pl.prijmeni}`, email: pl.email, ico: x.ico };
      assert.deepEqual([...await archiv(pl)], [
        {
          ...kdo, druh: 'souhlas', ico: '', poptavka_cislo: '', kdy: D('2026-01-10T11:00:00Z'), uchovat_do: '2037-12-31',
          data: { verze: '2026-01-05', vlastnictvi: true, prohlaseni: true, zdroj: 'email', zapsal: u.spravce.id },
        },
        { ...kdo, druh: 'nabidka', poptavka_cislo: x.nabidka.p.cislo, kdy: D('2026-06-01T09:00:00Z'), uchovat_do: '2031-12-31', data: { cena: 2200, termin: '2026-08-15' } },
        { ...kdo, druh: 'odmitnuti', poptavka_cislo: x.odmitnuti.p.cislo, kdy: D('2026-07-01T09:00:00Z'), uchovat_do: '2031-12-31', data: {} },
        {
          ...kdo, druh: 'souhlas', jmeno: `Drahomíra Dřívější${r}`, poptavka_cislo: '', kdy: D('2026-09-01T08:00:00Z'), uchovat_do: '2037-12-31',
          data: { verze: '2026-08-20', vlastnictvi: true, prohlaseni: false, zdroj: 'ucet', zapsal: null },
        },
        {
          // Zákazník převzal až v lednu 2027, deset let běží od konce toho roku.
          ...kdo, druh: 'smlouva', poptavka_cislo: x.hotova.p.cislo, kdy: D('2026-10-05T09:00:00Z'), uchovat_do: '2037-12-31',
          data: {
            ...hotova, dohoda: { cena: 1650, termin: den(45) }, prizePrijata: '2026-10-12', upleteno: '2026-11-20T18:30:00.000Z',
            predano: '2026-12-29T07:15:00.000Z', prevzato: '2027-01-02T12:00:00.000Z', zruseno: null, duvod: '', prizeZpet: null, cekaSeNaPrizi: false,
          },
        },
        {
          ...kdo, druh: 'smlouva', poptavka_cislo: x.vymenena.p.cislo, kdy: D('2026-10-06T09:00:00Z'), uchovat_do: '2036-12-31',
          data: {
            ...vymenena, dohoda: { cena: 1500, termin: den(40) }, prizePrijata: '2026-10-14', upleteno: null,
            predano: null, prevzato: null, zruseno: '2026-11-02T09:00:00.000Z', duvod: 'dohoda', prizeZpet: null, cekaSeNaPrizi: true,
          },
        },
      ]);
      // Smlouva je opravdu to, co jí přišlo v závazném potvrzení, i s upřesněním zadání.
      assert.deepEqual([hotova.potvrzeni.cena, hotova.potvrzeni.termin, hotova.potvrzeni.objednavka, hotova.potvrzeni.verze, hotova.potvrzeni.doplneni],
        [1500, den(40), x.hotova.cislo, '2026-08-20', [{ dotaz: T.dotaz, odpoved: 'Do véčka.' }]]);
      assert.deepEqual([hotova.zivnost.ico, hotova.zivnost.stav, hotova.zmeny.length], [x.ico, 'plati', 1]);

      // Kde všude po ní něco zůstalo: účet v e-shopu, archiv, odměny a u zakázky, ke které
      // byla vybraná, doklad o tom, kdo ji pletl a komu šel balík s přízí (objednávka, nabídka
      // a věta o schválení v historii).
      const zaznam = zachovat ? ['pletarky', 'poptavky_pletarky'] : [];
      const kde = {};
      for (const [co, text] of Object.entries(jejiUdaje)) kde[co] = await kdeJe(text);
      const ucet = ['crm_contact_shops', 'crm_contacts'];
      const historie = ['nabidky_udalosti', 'poptavky_udalosti'];
      assert.deepEqual(kde, {
        ...Object.fromEntries(Object.keys(T).map((k) => [k, []])),
        dotaz: ['pletarky_archiv'],
        misto: ['shop_orders'],
        jmeno: [...ucet, 'nabidky', ...historie, 'pletarky_archiv', 'pletarky_odmeny', 'poptavky', 'shop_orders'].sort(),
        email: ['crm_contacts', 'nabidky', 'pletarky_archiv'],
        telefon: [...ucet, 'nabidky', 'shop_orders'],
        ico: ['pletarky_archiv'],
        id: [...(zachovat ? ['nabidky'] : []), ...historie, 'pletarky_archiv', 'pletarky_odmeny', ...zaznam].sort(),
      });

      // O zákaznici v archivu není nic a u poptávky se nic nezměnilo.
      for (const udaj of [ZAKAZNICE.jmeno, ZAKAZNICE.email, ZAKAZNICE.telefon]) {
        const t = await kdeJe(udaj);
        assert.ok(!t.includes('pletarky_archiv') && t.includes('poptavky'), udaj);
      }

      // Ukázka a práce zmizely i z disku, fotky kusu patří k poptávce.
      assert.deepEqual(x.jeji.map(naDisku), [false, false]);
      for (const f of [...x.hotova.fotky, ...x.vymenena.fotky]) assert.deepEqual([naDisku(f), await fotky.vDatabazi(f)], [true, true]);
      assert.deepEqual(await vseJeji(druha), druhaPredtim, 'druhá pletařka má všechno, jak to bylo');

      // Podruhé: záznam vyřazené po lhůtě zmizí celý, do archivu už není co dát.
      const vArchivu = [...await archiv(pl)];
      const znovu = await smazatPletarku(sql, pl.id, { uplne: true, uzivatelId: u.spravce.id, now: PO_ZAKAZCE });
      if (!zachovat) return assert.equal(znovu, null);
      assert.deepEqual([znovu.ok, znovu.zachovanZaznam, znovu.archivovano], [true, false, false]);
      assert.deepEqual([...await archiv(pl)], vArchivu);
      assert.deepEqual(await kdeJe(pl.id), ['nabidky_udalosti', 'pletarky_archiv', 'pletarky_odmeny', 'poptavky_udalosti']);
    });
  }

  test('u záznamu vyřazené zůstane u zakázky cena a termín, jak platily naposled, i když snímek smlouvy zmizí', async () => {
    const PRIPADY = {
      // Příze dorazila o pět dní později, termín se posunul s ní.
      'jen potvrzení': [[], { cena: 1500, termin: '2026-12-06' }],
      'jiná cena před přízí': [[{ kdy: '2026-10-08T10:00:00Z', kdo: null, cena: 1650, termin: '2026-12-01' }], { cena: 1650, termin: '2026-12-06' }],
      'cena i termín': [[{ kdy: '2026-11-08T10:00:00Z', kdo: null, cena: 1700, termin: '2026-12-20' }], { cena: 1700, termin: '2026-12-20' }],
    };
    for (const [popis, [zmeny, dohoda]] of Object.entries(PRIPADY)) {
      const [pl, p] = [await pletarka({ stav: 'nespolupracuje' }), await poptavka({ stav: 'hotova' })];
      const o = await osloveni(p, pl, smlouva({ termin: '2026-12-01', potvrzeno_at: D('2026-10-05T09:00:00Z'), prize_prijata_dne: '2026-10-25', zmeny: sql.json(zmeny) }));
      const plati = async () => {
        const [x] = await sql`SELECT cena_prace, termin, potvrzeni, zmeny, prize_prijata_dne FROM poptavky_pletarky WHERE id = ${o}`;
        const { cena, termin } = platnaDohoda(x);
        return { cena, termin };
      };
      assert.deepEqual(await plati(), dohoda, popis);
      await bezOdmen(sql, pl.id);
      assert.equal((await smazatPletarku(sql, pl.id)).zachovanZaznam, true);
      assert.deepEqual(await plati(), dohoda, `${popis}: po smazání profilu`);
      const [x] = await sql`SELECT cena_prace, termin, potvrzeni, zmeny FROM poptavky_pletarky WHERE id = ${o}`;
      assert.deepEqual([x.cena_prace, jenDatum(x.termin), x.potvrzeni, x.zmeny], [dohoda.cena, dohoda.termin, null, []], popis);
      const { data } = (await archiv(pl)).find((z) => z.druh === 'smlouva');
      assert.deepEqual([data.dohoda, data.zmeny, data.potvrzeni.termin], [dohoda, zmeny, '2026-12-01'], `${popis}: archiv má smlouvu celou`);
    }
  });

  test('poptávka i objednávka se po smazání profilu dál otevřou, i když u smlouvy zůstal jen záznam nebo poptávku někdo znovu otevřel', async () => {
    const otevre = async (cesta, popis) => assert.equal((await u.spravce.get(await verejna(sql, cesta))).status, 200, popis);
    for (const [stav, vybrana] of [['nespolupracuje', true], ['nespolupracuje', false], ['spolupracuje', true]]) {
      const [pl, druha, p] = [await pletarka({ stav }), await pletarka(), await poptavka()];
      const o = await osloveni(p, pl, smlouva({ ...(!vybrana && { stav: 'zrusena', duvod_zruseni: 'dohoda' }), prize_prijata_dne: '2026-10-25', upleteno_at: kdy(-2) }));
      await osloveni(p, druha, { stav: vybrana ? 'nevybrana' : 'vybrana' });
      const { order } = await zaplacena(p);
      await fotky.pridej(o);
      await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
      await bezOdmen(sql, pl.id);
      assert.equal((await smazatPletarku(sql, pl.id)).ok, true);
      for (const kde of ['hotova', 'objednana', 'prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi', 'zrusena']) {
        await sql`UPDATE poptavky SET stav = ${kde} WHERE id = ${p.id}`;
        const popis = `${stav}, ${vybrana ? 'vybraná' : 'vyměněná'}, ${kde}`;
        await otevre(`${POPTAVKY}/${p.id}`, popis);
        await otevre(`/ucetnictvi/objednavky/${order}`, `objednávka: ${popis}`);
        await zpracujZakazky(sql, { osloveniIds: [o], ...volby() });
      }
      await otevre(`${POPTAVKY}?tab=vse`, 'seznam');
      if (stav === 'nespolupracuje') await otevre(`/crm/pletarky/${pl.id}`, 'záznam v CRM');
    }
  });

  // ── Kdo tam patří a do kdy ───────────────────────────────────

  /** Smaže profil po zakázce, za kterou už odměnu nečeká, a vrátí, jestli se něco uložilo a co. */
  const smaz = async (pl, data = {}) => {
    await bezOdmen(sql, pl.id);
    const v = await smazatPletarku(sql, pl.id, { now: PO_ZAKAZCE, ...data });
    assert.equal(v.ok, true);
    return [v.archivovano, await strucne(pl)];
  };

  test('do archivu jde jen ta, která odsouhlasila podmínky a na něco odpověděla', async () => {
    const odpoved = { odpoved_at: D('2026-06-01T09:00:00Z') };
    // Bez souhlasu zásady slíbily, že s profilem zmizí všechno.
    const bez = await pletarka({ souhlas: false });
    const p = await poptavka();
    await osloveni(p, bez, odpoved);
    assert.equal(await zustaneVArchivu(sql, bez.id), false);
    assert.deepEqual(await smaz(bez), [false, []]);

    // Souhlas sám nemá co dokládat, a když na oslovení neodpověděla, taky ne.
    const mlci = await pletarka();
    await osloveni(await poptavka(), mlci, { stav: 'odeslano', cena_prace: null, termin: null, odpoved_at: null });
    assert.equal(await zustaneVArchivu(sql, mlci.id), false);
    assert.deepEqual(await smaz(mlci), [false, []]);
    const vyrazena = await pletarka({ stav: 'nespolupracuje' });
    assert.deepEqual(await smaz(vyrazena), [false, []]);

    // Smlouva stačí sama, i když záznam o souhlasu chybí, a s ní její ostatní odpovědi.
    const seSmlouvou = await pletarka({ souhlas: false });
    const [p1, p2] = [await poptavka({ stav: 'hotova' }), await poptavka()];
    await osloveni(p1, seSmlouvou, smlouva({ potvrzeno_at: D('2026-10-05T09:00:00Z') }));
    await osloveni(p2, seSmlouvou, { ...ODMITNUTI, ...odpoved });
    assert.deepEqual(await smaz(seSmlouvou), [true, [['odmitnuti', p2.cislo, '2031-12-31'], ['smlouva', p1.cislo, '2036-12-31']]]);

    // Lhůta profilu na tom nic nemění: kvůli staré kartě může být dřívější.
    const poLhute = await pletarka({ smazatPo: den(-1) });
    await osloveni(p, poLhute, odpoved);
    assert.deepEqual(await smaz(poLhute, { uplne: true }), [true, [['nabidka', p.cislo, '2031-12-31'], ['souhlas', '', '2031-12-31']]]);

    // Záznam vyřazené už údaje nemá: podruhé se neuloží nic, ani kdyby u něj souhlas zůstal.
    const zaznam = await pletarka({ stav: 'nespolupracuje' });
    await osloveni(p, zaznam, odpoved);
    const [ulozeno, radky] = await smaz(zaznam);
    assert.deepEqual([ulozeno, radky.length], [true, 2]);
    await odsouhlas(zaznam);
    assert.deepEqual(await smaz(zaznam, { uplne: true }), [false, radky]);

    // Smlouva platí, i když e-shop výrobní kroky mezitím vypnul.
    const vypnuty = await pletarka({ s: shop.b });
    const p3 = await poptavka({ s: shop.b, stav: 'hotova' });
    await osloveni(p3, vypnuty, smlouva({ potvrzeno_at: D('2026-10-05T09:00:00Z') }));
    await bezOdmen(sql, vypnuty.id);
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${shop.b.id}`;
    try {
      assert.equal(await smlouvaPoptavkyDo(sql, { ...p3, shop_id: shop.b.id }), '2036-12-31');
      assert.deepEqual((await smaz(vypnuty))[1].find(([druh]) => druh === 'smlouva'), ['smlouva', p3.cislo, '2036-12-31']);
    } finally {
      await sql`UPDATE shop_poptavky SET vyrobni_kroky = TRUE WHERE shop_id = ${shop.b.id}`;
    }
  });

  // Poslední vteřiny roku 2026 a první roku 2027 v Praze; ve světovém čase je to pořád 2026.
  const PRED = D('2026-12-31T22:30:00Z');
  const PO = D('2026-12-31T23:30:00Z');

  test('smlouva se drží deset let od konce roku, ve kterém zakázka skončila, nabídka a odmítnutí pět let od roku odpovědi, souhlas jako nejdelší z nich', async () => {
    // `balik`: co vezl balík objednávky, který dopravce ohlásil jako doručený až po Novém roce.
    const doKdy = async (sloupce, balik = null) => {
      const [pl, p] = [await pletarka(), await poptavka()];
      if (balik) await zaplacena(p, { prijemce: balik === 'příze pro ni' ? pl : null, objednavka: { doruceno_at: PO, tracking_number: 'Z1234567890' } });
      await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
      await osloveni(p, pl, sloupce);
      const [, radky] = await smaz(pl);
      const [jeji, souhlas] = [radky.find(([druh]) => druh !== 'souhlas'), radky.find(([druh]) => druh === 'souhlas')];
      assert.equal(souhlas[2], jeji[2], 'souhlas tak dlouho jako to, co dokládá');
      return `${jeji[0]} ${jeji[2]}`;
    };
    const RIJEN = D('2026-10-05T09:00:00Z');
    const pripady = {
      'potvrzení 31. 12. v 23:30': [smlouva({ potvrzeno_at: PRED }), 'smlouva 2036-12-31'],
      'potvrzení 1. 1. v 0:30': [smlouva({ potvrzeno_at: PO }), 'smlouva 2037-12-31'],
      'upletení po Novém roce, předání nikdo nezapsal': [smlouva({ potvrzeno_at: RIJEN, upleteno_at: PO }), 'smlouva 2037-12-31'],
      'předání po Novém roce': [smlouva({ potvrzeno_at: RIJEN, predano_at: PO }), 'smlouva 2037-12-31'],
      'převzetí po Novém roce': [smlouva({ potvrzeno_at: RIJEN, predano_at: PRED, doruceno_at: PO }), 'smlouva 2037-12-31'],
      'převzetí, které dopravce ohlásil až po Hotové': [smlouva({ potvrzeno_at: RIJEN }), 'smlouva 2037-12-31', 'kus'],
      'doručená příze není převzatý kus': [smlouva({ potvrzeno_at: RIJEN }), 'smlouva 2036-12-31', 'příze pro ni'],
      'zrušení po Novém roce': [smlouva({ potvrzeno_at: RIJEN, stav: 'zrusena', rozhodnuto_at: PO }), 'smlouva 2037-12-31'],
      'zrušená, balík vezl kus jiné': [smlouva({ potvrzeno_at: RIJEN, stav: 'zrusena', rozhodnuto_at: PRED }), 'smlouva 2036-12-31', 'kus'],
      'výběr není konec zakázky': [smlouva({ potvrzeno_at: RIJEN, rozhodnuto_at: PO }), 'smlouva 2036-12-31'],
      'smlouva bez zapsané odpovědi': [smlouva({ potvrzeno_at: RIJEN, odpoved_at: null }), 'smlouva 2036-12-31'],
      'nabídka 31. 12. v 23:30, rozhodnutá později': [{ odpoved_at: PRED, stav: 'nevybrana', rozhodnuto_at: PO }, 'nabidka 2031-12-31'],
      'nabídka 1. 1. v 0:30': [{ odpoved_at: PO }, 'nabidka 2032-12-31'],
      'odmítnutí 1. 1. v 0:30': [{ ...ODMITNUTI, odpoved_at: PO }, 'odmitnuti 2032-12-31'],
      'vybraná bez smlouvy je nabídka': [{ stav: 'zrusena', odpoved_at: PRED, rozhodnuto_at: PO }, 'nabidka 2031-12-31'],
    };
    const vyslo = {};
    for (const [popis, [sloupce, , balik]] of Object.entries(pripady)) vyslo[popis] = await doKdy(sloupce, balik);
    assert.deepEqual(vyslo, Object.fromEntries(Object.entries(pripady).map(([popis, [, ceka]]) => [popis, ceka])));
  });

  test('smlouva v archivu řekne, jestli nám pletařka po zrušení zakázky vrátila přízi', async () => {
    const osud = async (sloupce) => {
      const [pl, p] = [await pletarka(), await poptavka({ stav: 'zrusena' })];
      await osloveni(p, pl, smlouva({ stav: 'zrusena', prize_prijata_dne: '2026-10-14', ...sloupce }));
      await bezOdmen(sql, pl.id);
      assert.equal((await smazatPletarku(sql, pl.id)).archivovano, true);
      const { data } = (await archiv(pl)).find((z) => z.druh === 'smlouva');
      return [data.cekaSeNaPrizi, data.prizeZpet];
    };
    assert.deepEqual(await osud({}), [true, null]);
    assert.deepEqual(await osud({ prize_zpet_at: D('2026-12-01T10:00:00Z') }), [false, '2026-12-01T10:00:00.000Z']);
  });

  test('co obsluha zapíše u záznamu vyřazené až po smazání profilu, řekne i smlouva v archivu, a podle toho se drží ona i souhlas', async () => {
    const pl = await pletarka({ stav: 'nespolupracuje' });
    const [hotova, zrusena, jina] = [await poptavka({ stav: 'hotova' }), await poptavka({ stav: 'zrusena' }), await poptavka()];
    const RIJEN = { potvrzeno_at: D('2026-10-05T09:00:00Z'), rozhodnuto_at: D('2026-10-04T09:00:00Z') };
    const o = await osloveni(hotova, pl, smlouva({ ...RIJEN, predano_at: D('2026-12-29T07:15:00Z') }));
    const oz = await osloveni(zrusena, pl, smlouva({ ...RIJEN, stav: 'zrusena', rozhodnuto_at: D('2026-11-02T09:00:00Z'), prize_prijata_dne: '2026-10-14' }));
    await osloveni(jina, pl, { odpoved_at: D('2026-06-01T09:00:00Z') });
    await bezOdmen(sql, pl.id);
    assert.equal((await smazatPletarku(sql, pl.id, { now: PO_ZAKAZCE })).zachovanZaznam, true);

    // Smlouvy podle čísla poptávky, ostatní řádky podle druhu.
    const vArchivu = async () => Object.fromEntries((await archiv(pl)).map(({ druh, poptavka_cislo: cislo, ...x }) => [druh === 'smlouva' ? cislo : druh, x]));
    const pred = await vArchivu();
    const dny = ({ data: d, uchovat_do: doKdy }) => [d.predano, d.prevzato, d.cekaSeNaPrizi, d.prizeZpet, doKdy];
    const PREDANO = '2026-12-29T07:15:00.000Z';
    assert.deepEqual([dny(pred[hotova.cislo]), dny(pred[zrusena.cislo])], [[PREDANO, null, false, null, '2036-12-31'], [null, null, true, null, '2036-12-31']]);

    const kus = { osloveniId: o, uzivatelId: u.spravce.id, now: PO_ZAKAZCE, zpracuj: async () => {} };
    const zapis = async (jak, dne, ceka, souhlasDo) => {
      assert.deepEqual(await jak(sql, hotova.id, { ...kus, dne }), { ok: true, bezeZmeny: false });
      const po = await vArchivu();
      assert.deepEqual([dny(po[hotova.cislo]), po.souhlas.uchovat_do], [ceka, souhlasDo], String(dne));
      // Nic jiného se nepřepsalo: snímek smlouvy, druhá smlouva ani nabídka.
      const beze = ({ data: { predano, prevzato, ...data }, uchovat_do: _, ...x }) => ({ ...x, data });
      assert.deepEqual([beze(po[hotova.cislo]), po[zrusena.cislo], po.nabidka], [beze(pred[hotova.cislo]), pred[zrusena.cislo], pred.nabidka]);
    };
    await zapis(zapsatPrevzeti, '2027-01-02', [PREDANO, '2027-01-02T12:00:00.000Z', false, null, '2037-12-31'], '2037-12-31');
    await zapis(zapsatPrevzeti, null, [PREDANO, null, false, null, '2036-12-31'], '2036-12-31');
    await zapis(zapsatPredani, null, [null, null, false, null, '2036-12-31'], '2036-12-31');

    assert.deepEqual(await prizeJeZpatky(sql, { poptavkaId: zrusena.id, osloveniId: oz, uzivatelId: u.spravce.id }), { ok: true, bezeZmeny: false });
    const [{ prize_zpet_at: zpet }] = await sql`SELECT prize_zpet_at FROM poptavky_pletarky WHERE id = ${oz}`;
    const po = await vArchivu();
    assert.deepEqual(dny(po[zrusena.cislo]), [null, null, false, zpet.toISOString(), '2036-12-31']);
    assert.deepEqual(po[zrusena.cislo].data, { ...pred[zrusena.cislo].data, cekaSeNaPrizi: false, prizeZpet: zpet.toISOString() });
  });

  test('den předání ve chvíli, kdy se profil maže: smlouva ho má, nebo se obsluha dozví, že se zakázka změnila', async () => {
    for (const vyrazena of [false, true]) for (const driv of ['den', 'profil']) {
      const popis = `${vyrazena ? 'záznam zůstane' : 'celý profil'}, dřív ${driv}`;
      const pl = await pletarka({ stav: vyrazena ? 'nespolupracuje' : 'spolupracuje' });
      const p = await poptavka({ stav: 'hotova' });
      const o = await osloveni(p, pl, smlouva({ rozhodnuto_at: kdy(-10), potvrzeno_at: kdy(-9) }));
      await bezOdmen(sql, pl.id);
      const prace = {
        den: (db) => zapsatPredani(db, p.id, { osloveniId: o, dne: den(-2), uzivatelId: u.spravce.id, now: NOW, zpracuj: async () => {} }),
        profil: (db) => smazatPletarku(db, pl.id),
      };
      const fronta = driv === 'den' ? ['den', 'profil'] : ['profil', 'den'];
      const v = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${o} FOR UPDATE`, fronta.map((x) => prace[x]));
      const [zapis, mazani] = fronta[0] === 'den' ? v : [v[1], v[0]];
      assert.equal(mazani.ok, true, popis);
      const zmizela = driv === 'profil' && !vyrazena;
      assert.deepEqual(zapis, zmizela ? { chyba: 'zmenila-se' } : { ok: true, bezeZmeny: false }, popis);
      const { data } = (await archiv(pl)).find((z) => z.druh === 'smlouva');
      assert.equal(prazskeDatum(data.predano), zmizela ? null : den(-2), popis);
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND detail->>'akce' = 'predano'`;
      assert.equal(n, zmizela ? 0 : 1, `${popis}: v historii jen to, co se zapsalo`);
    }
  });

  test('naše příze u pletařky, která zruší registraci: řekne to historie poptávky i push, u zrušené poptávky taky', async () => {
    const zeStavu = (p, na) => sql`UPDATE poptavky SET stav = ${na} WHERE id = ${p.id}`;
    for (const stav of ['spolupracuje', 'nespolupracuje']) {
      const pl = await pletarka({ stav });
      const [vymenena, zrusena, vracena, jina] = [await poptavka(), await poptavka(), await poptavka(), await poptavka({ stav: 'zrusena' })];
      const konec = smlouva({ stav: 'zrusena', prize_prijata_dne: DNES });
      for (const p of [vymenena, zrusena]) await osloveni(p, pl, konec);
      await osloveni(vracena, pl, { ...konec, prize_zpet_at: kdy(-1) });
      await osloveni(jina, pl, { stav: 'zrusena' });
      await zeStavu(zrusena, 'zrusena');
      await bezOdmen(sql, pl.id);
      const v = await smazatPletarku(sql, pl.id);
      assert.deepEqual(v.poptavky.map((p) => [p.cislo, p.prize]), [[vymenena.cislo, true], [zrusena.cislo, true], [vracena.cislo, false]], stav);
      const historie = async (p) => (await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND detail->>'akce' = 'smazani-profilu'`).map((x) => x.text);
      const veta = 'Pletařka zrušila registraci, její oslovení už neplatí';
      assert.deepEqual([await historie(vymenena), await historie(zrusena), await historie(vracena), await historie(jina)],
        [[`${veta}. Naši přízi má ještě u sebe`], [`${veta}. Naši přízi má ještě u sebe`], [veta], []], stav);
      const pushe = [];
      assert.equal(await pushZrusenaRegistrace(sql, v.poptavky, { push: async (_, p, { body }) => pushe.push([p.cislo, body]) }), 2);
      assert.deepEqual(pushe, [vymenena, zrusena].map((p) => [p.cislo, 'Pletařka zrušila registraci a naši přízi má ještě u sebe.']), stav);
    }
  });

  test('štítek pro pletařku, která zrovna maže profil, nevznikne a její údaje se nevrátí', async () => {
    for (const stav of ['spolupracuje', 'nespolupracuje']) {
      const pl = await pletarka({ stav });
      const o = await osloveni(await poptavka(), pl);
      const udaje = {
        klic: crypto.randomUUID(), poptavka_id: null, jmeno: 'Drahomíra', prijmeni: pl.prijmeni, email: pl.email, telefon: pl.telefon,
        misto_id: '4321', misto_nazev: 'Jihlava', hodnota: 900, hmotnost: 1,
      };
      let volano = 0;
      const [smazano, vysledek] = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${o} FOR UPDATE`, [
        (db) => smazatPletarku(db, pl.id),
        (db) => vytvorStitek(db, { pletarkaId: pl.id, udaje, user: { id: u.spravce.id }, env: { PACKETA_API_PASSWORD: 'x' }, fetchImpl: async () => { volano++; throw new Error('nemá se volat'); } }),
      ]);
      assert.deepEqual([smazano.ok, vysledek, volano], [true, { chyba: 'profil-smazan' }, 0], stav);
      assert.equal((await sql`SELECT 1 FROM pletarky_stitky WHERE pletarka_id = ${pl.id}`).length, 0, stav);
    }
  });

  test('co má lhůtu za sebou, se už neuloží', async () => {
    const smazVe = async (now) => {
      const pl = await pletarka();
      await osloveni(await poptavka(), pl, { odpoved_at: PRED });
      await osloveni(await poptavka({ stav: 'hotova' }), pl, smlouva({ potvrzeno_at: PRED }));
      const [archivovano, radky] = await smaz(pl, { now });
      return [archivovano, radky.map(([druh]) => druh).sort()];
    };
    assert.deepEqual(await smazVe(D('2031-12-31T22:30:00Z')), [true, ['nabidka', 'smlouva', 'souhlas']], 'poslední den');
    assert.deepEqual(await smazVe(D('2031-12-31T23:30:00Z')), [true, ['smlouva', 'souhlas']], 'v Praze už další rok');
    assert.deepEqual(await smazVe(D('2036-12-31T22:30:00Z')), [true, ['smlouva', 'souhlas']]);
    assert.deepEqual(await smazVe(D('2036-12-31T23:30:00Z')), [false, []]);

    // Po smazané poptávce může v archivu být řádek po lhůtě, který obsluha ještě nesmazala: souhlas k němu už nepřibude.
    const zbyla = { druh: 'nabidka', poptavka_cislo: 'POP26-0042', uchovat_do: '2026-12-31' };
    for (const [now, souhlasy] of [[PRED, [['souhlas', '', '2026-12-31']]], [PO, []]]) {
      const pl = await pletarka();
      await radekArchivu({ pletarka_id: pl.id, ...zbyla });
      assert.deepEqual(await smaz(pl, { now }), [souhlasy.length > 0, [Object.values(zbyla), ...souhlasy]]);
    }
  });

  // ── Zprávy, které zrovna odcházejí ───────────────────────────

  /** Zrušení poptávky jako v uložení záznamu. */
  const zrusPoptavku = (p) => sql.begin(async (tx) => {
    await tx`SELECT id FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
    await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
    return zrusitOsloveni(tx, p.id, { uzivatelId: u.spravce.id });
  });

  test('dokud závazné potvrzení odchází, profil smazat nejde, i když poptávku mezitím někdo zrušil; smlouva pak v archivu je', async () => {
    const [pl, p] = [await pletarka(), await poptavka({ stav: 'domlouva_se' })];
    const o = await osloveni(p, pl);
    await zaplacena(p);
    let mezitim = null;
    await vybratPletarku(sql, {
      poptavkaId: p.id, osloveniId: o, ...volby(),
      posli: async (z) => {
        if (z.subject.startsWith('Závazné potvrzení')) {
          await zrusPoptavku(p);
          mezitim = await smazatPletarku(sql, pl.id);
        }
        return { id: 'test' };
      },
    });
    assert.deepEqual(mezitim, { chyba: 'aktivni-zakazka' });
    const [x] = await sql`SELECT stav, potvrzeno_at IS NOT NULL AS smlouva FROM poptavky_pletarky WHERE id = ${o}`;
    assert.deepEqual([x.stav, x.smlouva], ['zrusena', true]);
    const [archivovano, radky] = await smaz(pl, { now: NOW });
    assert.deepEqual([archivovano, radky.map(([druh]) => druh).sort()], [true, ['smlouva', 'souhlas']]);
    assert.equal((await archiv(pl)).find((z) => z.druh === 'smlouva').data.potvrzeni.cena, 1500);
  });

  test('zpráva, která odchází ve chvíli, kdy pletařka zruší registraci, už jí nepřijde', async () => {
    for (const stav of ['spolupracuje', 'nespolupracuje']) {
      const pl = await pletarka({ souhlas: false });
      const p = await poptavka();
      const o = await osloveni(p, pl, { stav: 'vybrana', rozhodnuto_at: kdy(-2) });
      await zaplacena(p);
      const odeslane = [];
      let smazano = null;
      await zpracujZakazky(sql, {
        osloveniIds: [o], ...volby(odeslane),
        znacka: async (shopId) => {
          await zrusPoptavku(p);
          await nastavStav(sql, pl.id, stav);
          smazano = await smazatPletarku(sql, pl.id);
          const { znackaProPletarky } = await import('../src/pletarky-rozeslani.js');
          return znackaProPletarky(shopId);
        },
      });
      assert.deepEqual([smazano?.ok, smazano?.zachovanZaznam], [true, stav === 'nespolupracuje'], stav);
      assert.deepEqual(odeslane, [], stav);
    }
  });

  // ── Smazání poptávky ─────────────────────────────────────────

  const text = async (odpoved) => (await odpoved).text();
  const smazPoptavku = (p) => u.spravce.post(`${POPTAVKY}/${p.id}/smazat`);
  const detail = async (p, dotaz = '') => text(u.spravce.get(await verejna(sql, `${POPTAVKY}/${p.id}${dotaz}`)));
  const jePoptavka = async (p) => (await sql`SELECT 1 FROM poptavky WHERE id = ${p.id}`).length === 1;
  /** Smazání neprošlo: kód v adrese, věta v hlášce, místo tlačítka důvod v kartě Pletařky a poptávka zůstala. */
  async function nejdeSmazat(p, kod, veta) {
    assert.equal((await smazPoptavku(p)).headers.get('location'), await verejna(sql, `${POPTAVKY}/${p.id}?smazatError=${kod}`));
    assert.ok((await detail(p, `?smazatError=${kod}`)).includes(`Poptávka se nesmazala: ${veta}`), veta);
    const html = await detail(p);
    assert.ok(!html.includes(`action="${await verejna(sql, `${POPTAVKY}/${p.id}/smazat`)}"`), 'tlačítko Smazat stránka nemá');
    // Objednávku má stránka nahoře, důvod se u ní neopakuje.
    assert.equal(html.includes(`Smazat teď nejde. ${veta}`), kod !== 'objednavka', veta);
    assert.ok(await jePoptavka(p));
  }
  async function jdeSmazat(p) {
    assert.equal((await smazPoptavku(p)).headers.get('location'), `${POPTAVKY}?smazano=1`);
    assert.equal(await jePoptavka(p), false);
  }
  const konecRoku = (let_) => `${ROK + let_}-12-31`;
  const drzime = (d) => `K poptávce patří smlouva s pletařkou, držíme ji do ${ceskeDatum(d)}.`;

  test('poptávku se smlouvou smazat nejde, dokud ji držíme: u oslovení, a po smazání profilu i podle archivu', async () => {
    const letos = D(`${ROK}-06-15T10:00:00Z`);
    const pl = await pletarka();
    const p = await poptavka({ stav: 'zrusena' });
    await osloveni(p, pl, smlouva({ stav: 'zrusena', potvrzeno_at: letos, rozhodnuto_at: letos }));
    await nejdeSmazat(p, 'smlouva', drzime(konecRoku(10)));

    await bezOdmen(sql, pl.id);
    assert.equal((await smazatPletarku(sql, pl.id)).archivovano, true);
    assert.equal((await sql`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${p.id}`).length, 0, 'oslovení zmizelo s profilem');
    await nejdeSmazat(p, 'smlouva', drzime(konecRoku(10)));
    // Poslední den lhůty ještě ne, další den už ano. Řádek v archivu zůstane.
    await sql`UPDATE pletarky_archiv SET uchovat_do = ${DNES} WHERE poptavka_cislo = ${p.cislo} AND druh = 'smlouva'`;
    await nejdeSmazat(p, 'smlouva', drzime(DNES));

    // Brání jen smlouva téže poptávky v témže e-shopu, jiný řádek archivu ne.
    const jeji = { id: p.id, shop_id: shop.a.id, cislo: p.cislo };
    assert.equal(await smlouvaPoptavkyDo(sql, jeji), DNES);
    for (const jina of [{ shop_id: shop.b.id }, { shop_id: null }, { cislo: `${p.cislo}0` }]) assert.equal(await smlouvaPoptavkyDo(sql, { ...jeji, ...jina }), null);
    await sql`UPDATE pletarky_archiv SET druh = 'nabidka' WHERE poptavka_cislo = ${p.cislo} AND druh = 'smlouva'`;
    assert.equal(await smlouvaPoptavkyDo(sql, jeji), null);
    await sql`UPDATE pletarky_archiv SET druh = 'smlouva', uchovat_do = ${den(-1)} WHERE poptavka_cislo = ${p.cislo} AND druh = 'nabidka'`;
    await jdeSmazat(p);
    assert.equal((await strucne(pl)).filter(([druh]) => druh === 'smlouva').length, 1);

    // Po výměně pletařky má poptávka smlouvy dvě: drží ji pozdější z nich, ať už je v archivu kterákoli.
    const smlouvaZRoku = (rok) => smlouva({ stav: 'zrusena', potvrzeno_at: D(`${rok}-06-15T10:00:00Z`), rozhodnuto_at: D(`${rok}-06-15T10:00:00Z`) });
    for (const [vArchivu, uOsloveni] of [[ROK - 1, ROK], [ROK, ROK - 1]]) {
      const [prvni, druha, q] = [await pletarka(), await pletarka(), await poptavka({ stav: 'zrusena' })];
      await osloveni(q, prvni, smlouvaZRoku(vArchivu));
      await osloveni(q, druha, smlouvaZRoku(uOsloveni));
      await bezOdmen(sql, prvni.id);
      assert.equal((await smazatPletarku(sql, prvni.id)).archivovano, true);
      assert.equal(await smlouvaPoptavkyDo(sql, { id: q.id, shop_id: shop.a.id, cislo: q.cislo }), konecRoku(10));
    }

    // Smlouva u oslovení po lhůtě smazání nebrání a do archivu už nejde.
    const stara = await poptavka({ stav: 'zrusena' });
    const davno = D(`${ROK - 11}-06-15T10:00:00Z`);
    const drive = await pletarka();
    await osloveni(stara, drive, smlouva({ stav: 'zrusena', potvrzeno_at: davno, rozhodnuto_at: davno }));
    await bezOdmen(sql, drive.id);
    await jdeSmazat(stara);
    assert.deepEqual(await strucne(drive), []);
  });

  test('objednávka nebo schválená nabídka má u smazání přednost, smlouva brání dřív než odeslaná nabídka a pletařky', async () => {
    const pl = await pletarka();
    const p = await poptavka({ stav: 'hotova' });
    await osloveni(p, pl, smlouva());
    const { order } = await zaplacena(p);
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
    await nejdeSmazat(p, 'objednavka', 'Z poptávky vznikla objednávka a poptávka se teď řídí jí.');
    await sql`UPDATE poptavky SET shop_order_id = NULL WHERE id = ${p.id}`;
    await nejdeSmazat(p, 'nabidkaSchvalena', 'Zákazník schválil nabídku k této poptávce a poptávka se teď řídí jí.');
    await sql`DELETE FROM nabidky WHERE poptavka_id = ${p.id}`;
    await sql`DELETE FROM shop_orders WHERE id = ${order}`;
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${p.id}`;
    await sql`INSERT INTO nabidky ${sql({ id: `archiv-odeslana-${r}`, cislo: `NO${r}`, poptavka_id: p.id, stav: 'odeslana' })}`;
    const smlouvaDo = await smlouvaPoptavkyDo(sql, { ...p, shop_id: shop.a.id });
    assert.match(smlouvaDo, /^\d{4}-12-31$/);
    await nejdeSmazat(p, 'smlouva', drzime(smlouvaDo));
  });

  test('odpovědi pletařek, které odsouhlasily podmínky, přejdou při smazání poptávky do archivu; souhlas až s profilem a nic dvakrát', async () => {
    const letos = D(`${ROK}-06-15T10:00:00Z`);
    const [nabidla, odmitla, bez, mlci, zrusila] = [await pletarka(), await pletarka(), await pletarka({ souhlas: false }), await pletarka(), await pletarka({ stav: 'nespolupracuje' })];
    const p = await poptavka({ stav: 'zrusena' });
    await osloveni(p, nabidla, { stav: 'zrusena', odpoved_at: letos, zprava: 'Zpráva jen pro obchod' });
    await osloveni(p, odmitla, { ...ODMITNUTI, odpoved_at: letos });
    await osloveni(p, bez, { stav: 'zrusena', odpoved_at: letos });
    await osloveni(p, mlci, { stav: 'zrusena', cena_prace: null, termin: null, odpoved_at: null });
    // Jméno je z jejího účtu v e-shopu, kontakt v CRM smí mít jiné. Účet bez jména ho přebírá z kontaktu.
    await sql`UPDATE crm_contacts SET first_name = 'Jiná', last_name = 'Přejmenovaná' WHERE id = ${nabidla.contactId}`;
    await sql`UPDATE crm_contact_shops SET first_name = NULL, last_name = NULL WHERE contact_id = ${odmitla.contactId}`;
    // Ta, po které zůstal záznam vyřazené, už v archivu je.
    await osloveni(p, zrusila, { stav: 'zrusena', odpoved_at: letos });
    assert.equal((await smazatPletarku(sql, zrusila.id)).archivovano, true);
    const jeji = await archiv(zrusila);

    await jdeSmazat(p);
    const kdo = (pl) => ({ shop_id: shop.a.id, pletarka_id: pl.id, contact_id: pl.contactId, jmeno: `Drahomíra ${pl.prijmeni}`, email: pl.email, ico: '' });
    assert.deepEqual([...await archiv(nabidla)], [
      { ...kdo(nabidla), druh: 'nabidka', poptavka_cislo: p.cislo, kdy: letos, uchovat_do: konecRoku(5), data: { cena: 1500, termin: den(40) } },
    ]);
    assert.deepEqual([...await archiv(odmitla)], [{ ...kdo(odmitla), druh: 'odmitnuti', poptavka_cislo: p.cislo, kdy: letos, uchovat_do: konecRoku(5), data: {} }]);
    for (const pl of [bez, mlci]) assert.deepEqual([...await archiv(pl)], []);
    assert.deepEqual([...await archiv(zrusila)], [...jeji]);

    // Profil odchází až potom: z odpovědí už nezbylo nic, souhlas k uloženým ano.
    assert.equal(await zustaneVArchivu(sql, nabidla.id), true);
    assert.equal((await smazatPletarku(sql, nabidla.id)).archivovano, true);
    assert.deepEqual((await strucne(nabidla)).map(([druh, , d]) => [druh, d]).sort(), [['nabidka', konecRoku(5)], ['souhlas', konecRoku(5)]]);
  });

  // ── Souběhy ──────────────────────────────────────────────────

  test('smazání poptávky a profilu naráz: projde obojí v obou pořadích, odpověď je v archivu jednou a fotky kusu zmizí s poptávkou', async () => {
    for (const vyrazena of [false, true]) for (const driv of ['poptavka', 'profil']) {
      const popis = `${vyrazena ? 'záznam zůstane' : 'celý profil'}, dřív ${driv}`;
      const pl = await pletarka({ stav: vyrazena ? 'nespolupracuje' : 'spolupracuje' });
      const [p, jina] = [await poptavka({ stav: 'zrusena' }), await poptavka({ stav: 'zrusena' })];
      const odpoved = { stav: 'zrusena', odpoved_at: D(`${ROK}-06-15T10:00:00Z`) };
      const o = await osloveni(p, pl, odpoved);
      await osloveni(jina, pl, odpoved);
      const f = await fotky.pridej(o);
      const drzitel = await drzet((tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${o} FOR UPDATE`);
      const vlastni = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
      try {
        const prace = { poptavka: () => smazPoptavku(p), profil: () => smazatPletarku(vlastni, pl.id) };
        const druha = driv === 'poptavka' ? 'profil' : 'poptavka';
        const behy = { [driv]: prace[driv]() };
        assert.ok(await frontaZa(sql, drzitel.pid, 1), `${popis}: první čeká`);
        behy[druha] = prace[druha]();
        assert.ok(await frontaZa(sql, drzitel.pid, 2), `${popis}: druhá čeká za ní`);
        await drzitel.pustit();
        assert.equal((await behy.poptavka).headers.get('location'), `${POPTAVKY}?smazano=1`, popis);
        const v = await behy.profil;
        assert.deepEqual([v.ok, v.zachovanZaznam, v.archivovano], [true, vyrazena, true], popis);
      } finally {
        await drzitel.konec();
        await vlastni.end({ timeout: 5 });
      }
      assert.deepEqual((await strucne(pl)).map(([druh, cislo]) => [druh, cislo]).sort(),
        [['nabidka', p.cislo], ['nabidka', jina.cislo], ['souhlas', '']].sort(), popis);
      assert.deepEqual([await jePoptavka(p), await fotky.vDatabazi(f), fotky.naDisku(f)], [false, false, false], popis);
    }
  });

  test('poptávku se smlouvou nebo se schválenou nabídkou s balíkem pro pletařku mazání odmítne hned a na smazání profilu nečeká', async () => {
    const letos = D(`${ROK}-06-15T10:00:00Z`);
    for (const kod of ['nabidkaSchvalena', 'smlouva']) {
      const pl = await pletarka();
      const p = await poptavka({ stav: 'zrusena' });
      const o = await osloveni(p, pl, kod === 'smlouva' ? smlouva({ stav: 'zrusena', potvrzeno_at: letos, rozhodnuto_at: letos }) : { stav: 'zrusena', odpoved_at: letos });
      if (kod === 'nabidkaSchvalena') {
        await zaplacena(p, { prijemce: pl });
        await sql`UPDATE poptavky SET stav = 'zrusena', shop_order_id = NULL WHERE id = ${p.id}`;
      }
      await bezOdmen(sql, pl.id);
      const drzitel = await drzet((tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${o} FOR UPDATE`);
      const vlastni = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
      let cas;
      try {
        const profil = smazatPletarku(vlastni, pl.id);
        assert.ok(await frontaZa(sql, drzitel.pid, 1), kod);
        const odpoved = await Promise.race([smazPoptavku(p), new Promise((res) => { cas = setTimeout(res, 5000, null); })]);
        assert.equal(odpoved?.headers.get('location'), await verejna(sql, `${POPTAVKY}/${p.id}?smazatError=${kod}`));
        await drzitel.pustit();
        const v = await profil;
        assert.deepEqual([v.ok, v.archivovano], [true, true], kod);
      } finally {
        clearTimeout(cas);
        await drzitel.konec();
        await vlastni.end({ timeout: 5 });
      }
      // Smlouva se smazáním profilu přesunula do archivu a brání dál, příjemce balíku u nabídky zmizel.
      assert.equal((await smazPoptavku(p)).headers.get('location'), await verejna(sql, `${POPTAVKY}/${p.id}?smazatError=${kod}`));
      assert.deepEqual([...await sql`SELECT prijemce_pletarka_id FROM nabidky WHERE poptavka_id = ${p.id}`], kod === 'smlouva' ? [] : [{ prijemce_pletarka_id: null }]);
    }
  });

  test('dvě smazání téhož profilu naráz uloží do archivu všechno jednou', async () => {
    const pl = await pletarka({ stav: 'nespolupracuje' });
    const o = await osloveni(await poptavka(), pl, { stav: 'zrusena' });
    const [a, b] = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${o} FOR UPDATE`,
      [(db) => smazatPletarku(db, pl.id), (db) => smazatPletarku(db, pl.id, { uplne: true })]);
    assert.deepEqual([a.archivovano, a.zachovanZaznam, b.archivovano, b.zachovanZaznam], [true, true, false, false]);
    assert.deepEqual((await strucne(pl)).map(([druh]) => druh).sort(), ['nabidka', 'souhlas']);
  });

  // ── Lhůta profilu po dokončení zakázky ───────────────────────

  test('Hotová posune lhůtu profilu vybrané na dva roky ode dneška, z karty i ze záznamu; jen se souhlasem a jen, když se stav opravdu změnil', async () => {
    const lhuta = async (pl) => jenDatum((await sql`SELECT smazat_po FROM pletarky WHERE id = ${pl.id}`)[0].smazat_po);
    const zakazka = async (data) => {
      const [pl, jina] = [await pletarka(data), await pletarka()];
      const p = await poptavka();
      const o = await osloveni(p, pl, smlouva({ potvrzeni: null, potvrzeno_at: null, predano_at: kdy(-20), doruceno_at: kdy(-18) }));
      await osloveni(p, jina, { stav: 'nevybrana' });
      await zaplacena(p);
      await sql`UPDATE poptavky SET stav = 'odeslana_zakaznikovi' WHERE id = ${p.id}`;
      return { p, pl, jina, o };
    };
    const uloz = async (p, zmeny) => {
      const pole = hodnotyFormulare(await detail(p, '?upravit=1'), 'formPoptavka');
      assert.equal((await u.spravce.post(`${POPTAVKY}/${p.id}`, { ...pole, ...zmeny })).headers.get('location'), await verejna(sql, `${POPTAVKY}/${p.id}?saved=1`));
    };
    const zpusoby = {
      // Karta ji nabídne, až když je o odměně rozhodnuto.
      'z karty': async ({ p, o }) => {
        assert.equal((await bezOdmeny(sql, { osloveniId: o, duvod: 'Zkouška' })).ok, true);
        assert.match((await u.spravce.post(`${POPTAVKY}/${p.id}/pletarky/hotova`)).headers.get('location'), /saved=pletarky-hotova/);
      },
      'ze záznamu': ({ p }) => uloz(p, { stav: 'hotova' }),
    };
    for (const [popis, dokonci] of Object.entries(zpusoby)) {
      const x = await zakazka();
      await dokonci(x);
      assert.equal((await sql`SELECT stav FROM poptavky WHERE id = ${x.p.id}`)[0].stav, 'hotova', popis);
      assert.deepEqual([await lhuta(x.pl), await lhuta(x.jina)], [pridejMesice(DNES, 24), den(30)], `${popis}: jen vybrané`);
      const bez = await zakazka({ souhlas: false });
      await dokonci(bez);
      assert.equal(await lhuta(bez.pl), den(30), `${popis}: bez souhlasu platí dva roky od registrace`);

      // Uložit hotovou znovu lhůtu neposouvá, ani jiný stav.
      await sql`UPDATE pletarky SET smazat_po = ${den(30)} WHERE id = ${x.pl.id}`;
      await uloz(x.p, {});
      assert.equal(await lhuta(x.pl), den(30), popis);
      const zrusena = await zakazka();
      await uloz(zrusena.p, { stav: 'zrusena' });
      assert.equal(await lhuta(zrusena.pl), den(30), 'zrušená poptávka není dokončená zakázka');
    }

    // Jiný posun z karty zakázku nedokončí.
    const [pl, p] = [await pletarka(), await poptavka()];
    await osloveni(p, pl, smlouva());
    await zaplacena(p);
    await stitek(p, pl, 'Jihlava');
    assert.match((await u.spravce.post(`${POPTAVKY}/${p.id}/pletarky/prize-odeslana`)).headers.get('location'), /saved=pletarky-prize-odeslana/);
    assert.equal(await lhuta(pl), den(30));
  });

  test('když se lhůta po Hotové neposune, poptávka hotová zůstane; do logu jde jen kód', async () => {
    const hlasky = [];
    const spadla = () => Promise.reject(Object.assign(new Error(`spojení ${ZAKAZNICE.email}`), { code: 'CONNECTION_CLOSED' }));
    await poDokonceniPoptavky(spadla, 'p1', { log: { error: (o) => hlasky.push(o) } });
    assert.deepEqual(hlasky, [{ poptavka: 'p1', chyba: 'CONNECTION_CLOSED' }]);
  });

  // ── Smazání profilu v CRM ────────────────────────────────────

  test('smazání profilu v CRM: otázka i hláška řeknou, že smlouvy a nabídky zůstanou v archivu, a jen když tam opravdu zůstanou', async () => {
    const CRM = '/crm/pletarky';
    const adresa = (pl) => verejna(sql, `${CRM}/${pl.id}`);
    const otazka = async (pl) => dekoduj(formular(await text(u.spravce.get(await adresa(pl))), '/smazat').html.match(/data-potvrdit="([^"]*)"/)[1]);
    const smazVCrm = async (pl) => {
      const cil = (await u.spravce.post(`${CRM}/${pl.id}/smazat`)).headers.get('location');
      return [cil.replace(/^.*\?/, ''), dekoduj((await text(u.spravce.get(cil))).match(/<div class="hlaska hlaska-ok\b[^>]*>(?:✓ )?([\s\S]*?)<\/div>/)[1])];
    };
    const sOdpovedi = async (data) => {
      const pl = await pletarka(data);
      await osloveni(await poptavka(), pl);
      return pl;
    };
    const UCET = 'Zákaznický účet v e-shopu zůstane. Akce nejde vrátit.';
    const ZUSTANE = 'Smlouvy a nabídky zůstanou v Archivu smluv.';
    const JSOU = 'Smlouvy a nabídky jsou v Archivu smluv.';
    const SMAZANO = 'Profil pletařky byl smazán i s ukázkami práce a pracemi z účtu.';
    const ZAZNAM = 'Profil smazán. Zůstal jen záznam vyřazené pletařky (stav a lhůta, bez osobních údajů profilu), který brání nové registraci se slevou.';

    const spolupracuje = await sOdpovedi();
    assert.equal(await otazka(spolupracuje), `Smazat profil pletařky? Jestli má u sebe naši přízi, počkejte, až ji vrátí. ${ZUSTANE} ${UCET}`);
    assert.deepEqual(await smazVCrm(spolupracuje), ['smazano=archiv', `${SMAZANO} ${JSOU} Zákaznický účet v e-shopu zůstal.`]);
    assert.equal((await strucne(spolupracuje)).length, 2);

    const bez = await sOdpovedi({ souhlas: false });
    assert.equal(await otazka(bez), `Smazat profil pletařky? Jestli má u sebe naši přízi, počkejte, až ji vrátí: s profilem zmizí i záznam o ní. ${UCET}`);
    assert.deepEqual(await smazVCrm(bez), ['smazano=1', `${SMAZANO} Zákaznický účet v e-shopu zůstal.`]);

    const VYRAZENA = 'Smazat profil? Pletařka je vyřazená, proto po ní zůstane záznam se stavem a lhůtou, bez osobních údajů profilu, a novou registraci se slevou nedostane.';
    const vyrazena = await sOdpovedi({ stav: 'nespolupracuje' });
    assert.equal(await otazka(vyrazena), `${VYRAZENA} ${ZUSTANE} ${UCET}`);
    assert.deepEqual(await smazVCrm(vyrazena), ['saved=zaznam-archiv', `${ZAZNAM} ${JSOU}`]);
    assert.equal((await strucne(vyrazena)).length, 2);
    // Záznam po lhůtě už do archivu nic nedá.
    await sql`UPDATE pletarky SET smazat_po = ${DNES} WHERE id = ${vyrazena.id}`;
    assert.equal(await otazka(vyrazena), `Smazat záznam vyřazené pletařky? Pak se může z účtu znovu registrovat. ${UCET}`);
    assert.equal((await smazVCrm(vyrazena))[0], 'smazano=1');
    assert.equal((await strucne(vyrazena)).length, 2);

    const vyrazenaBez = await sOdpovedi({ stav: 'nespolupracuje', souhlas: false });
    assert.equal(await otazka(vyrazenaBez), `${VYRAZENA} ${UCET}`);
    assert.deepEqual(await smazVCrm(vyrazenaBez), ['saved=zaznam', ZAZNAM]);

    const poLhute = await sOdpovedi({ smazatPo: DNES });
    assert.equal(await otazka(poLhute), `Lhůta uchování uplynula. Smazat profil celý, bez záznamu? ${ZUSTANE} Pletařka se pak může z účtu registrovat znovu. ${UCET}`);
    assert.equal((await smazVCrm(poLhute))[0], 'smazano=archiv');
    assert.equal((await strucne(poLhute)).length, 2);
  });

  // ── Obrazovka Archiv smluv ───────────────────────────────────

  /** Řádek archivu rovnou v tabulce, výchozí nabídka z prvního e-shopu. Vrací jeho veřejné id. */
  async function radekArchivu(sloupce = {}) {
    const [z] = await sql`
      INSERT INTO pletarky_archiv ${sql({
        druh: 'nabidka', shop_id: shop.a.id, pletarka_id: 'smazana', contact_id: 'smazany', jmeno: `Řádková${r}`, email: `radkova-${r}@archiv-test.cz`,
        poptavka_cislo: 'POP26-0042', kdy: D('2026-06-01T09:00:00Z'), data: sql.json({ cena: 1500, termin: '2026-08-15' }), uchovat_do: '2031-12-31', ...sloupce,
      })} RETURNING public_id`;
    return z.public_id;
  }
  const jeVArchivu = async (id) => (await sql`SELECT 1 FROM pletarky_archiv WHERE public_id = ${id}`).length === 1;
  const holyText = (html) => dekoduj(html.replace(/<[^>]+>/g, '')).replaceAll('\u00a0', ' ').trim();

  /** Záznamy na stránce, jak je člověk čte: řádek, adresa tlačítka Smazat a rozbalené údaje. */
  const zaznamyStranky = (html) => html.split('<tr class="archiv-zaznam">').slice(1).map((cast) => {
    const bunky = [...cast.split('<tr class="archiv-udaje">')[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    return {
      radek: [holyText(bunky[0].match(/<strong>([\s\S]*?)<\/strong>/)[1]), ...bunky.slice(1, 5).map(holyText)],
      smazat: bunky[5].match(/action="([^"]*)"/)?.[1] ?? null,
      udaje: Object.fromEntries([...cast.matchAll(/<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g)].map((m) => [holyText(m[1]), holyText(m[2])])),
      odkazy: [...cast.matchAll(/<dd><a href="([^"]*)"/g)].map((m) => m[1]),
    };
  });
  const stranka = async (kdo, dotaz = {}) => text(kdo.get(`${CESTA}?${new URLSearchParams(dotaz)}`));

  test('Archiv smluv ukáže každý záznam i s údaji, od naposled uložených', async () => {
    const jmeno = `Údajová${r}`;
    const [uzivatelka] = await sql`SELECT TRIM(first_name || ' ' || last_name) AS jmeno FROM users WHERE id = ${u.spravce.id}`;
    const potvrzeni = {
      cislo: 'POP26-0042', objednavka: '2600123', cena: 1500, termin: '2026-12-01', prize: 'Merino šedá 100 g × 6', prizeDo: '2026-10-20',
      zadani: { cislo: 'POP26-0042', coUplest: 'Svetr', velikost: 'M', poznamka: 'Bez límce.' }, doplneni: [{ dotaz: 'Jaký výstřih?', odpoved: 'Do véčka.' }],
      predlohy: { pocet: 2, otisky: ['a', 'b'] }, verze: '2026-01-05', podminkyOdkaz: `${PODMINKY}/2026-01-05`, pletarkaPlatceDph: true, kdo: null,
    };
    await radekArchivu({
      druh: 'smlouva', jmeno, ico: '27074358', kdy: D('2026-10-05T09:00:00Z'), uchovat_do: '2037-12-31', created_at: kdy(-2),
      data: sql.json({
        potvrzeni, zmeny: [{ kdy: '2026-11-03T10:00:00Z', kdo: null, cena: 1650, termin: '2026-12-10' }], dohoda: { cena: 1650, termin: '2026-12-10' },
        vybrana: '2026-10-04T12:00:00Z', zivnost: { stav: 'plati', ico: '27074358' }, objednavka: '2600123', prizePrijata: '2026-10-12',
        upleteno: '2026-11-20T18:30:00Z', predano: '2026-12-29T07:15:00Z', prevzato: '2027-01-02T12:00:00Z', zruseno: null, duvod: '', prizeZpet: null, cekaSeNaPrizi: false,
      }),
    });
    await radekArchivu({
      druh: 'smlouva', jmeno, kdy: D('2026-10-06T09:00:00Z'), uchovat_do: '2036-12-31', created_at: kdy(-2),
      data: sql.json({
        potvrzeni: { ...potvrzeni, zadani: { cislo: 'POP26-0042', coUplest: 'Svetr', velikost: '', poznamka: '' }, doplneni: [], predlohy: { pocet: 0, otisky: [] }, prizeDo: null, pletarkaPlatceDph: false },
        // Příze dorazila o pět dní později a termín se posunul s ní, obsluha nic neměnila.
        zmeny: [], dohoda: { cena: 1500, termin: '2026-12-06' }, vybrana: null, zivnost: null, objednavka: '', prizePrijata: null, upleteno: null, predano: null,
        prevzato: null, zruseno: '2026-11-02T09:00:00Z', duvod: 'dohoda', prizeZpet: null, cekaSeNaPrizi: true,
      }),
    });
    await radekArchivu({ jmeno, created_at: kdy(-1) });
    await radekArchivu({ jmeno, druh: 'odmitnuti', data: sql.json({}), created_at: kdy(-1), kdy: D('2026-06-02T09:00:00Z') });
    await radekArchivu({
      jmeno, druh: 'souhlas', poptavka_cislo: '', kdy: D('2026-01-10T11:00:00Z'), uchovat_do: '2037-12-31', created_at: kdy(-3),
      data: sql.json({ verze: '2026-01-05', vlastnictvi: true, prohlaseni: true, zdroj: 'email', zapsal: u.spravce.id }),
    });
    await radekArchivu({
      jmeno: '', druh: 'souhlas', email: `bezejmenna-${r}@archiv-test.cz`, poptavka_cislo: '', kdy: D('2026-09-01T08:00:00Z'), uchovat_do: '2037-12-31',
      data: sql.json({ verze: '2026-08-20', vlastnictvi: true, prohlaseni: false, zdroj: 'ucet', zapsal: null }),
    });

    const email = `radkova-${r}@archiv-test.cz`;
    const zneni = `${PODMINKY}/2026-01-05`;
    assert.deepEqual(zaznamyStranky(await stranka(u.spravce, { q: jmeno })), [
      { radek: [jmeno, 'Odmítnutí', 'POP26-0042', '2. 6. 2026', '31. 12. 2031'], smazat: null, udaje: { 'E-mail': email }, odkazy: [] },
      { radek: [jmeno, 'Nabídka', 'POP26-0042', '1. 6. 2026', '31. 12. 2031'], smazat: null, udaje: { 'E-mail': email, 'Cena a termín': '1 500 Kč, předat dopravci do 15. 8. 2026' }, odkazy: [] },
      {
        radek: [jmeno, 'Smlouva', 'POP26-0042', '6. 10. 2026', '31. 12. 2036'], smazat: null,
        udaje: {
          'E-mail': email, 'Cena a termín': '1 500 Kč, předat dopravci do 6. 12. 2026', 'V závazném potvrzení': '1 500 Kč, předat dopravci do 1. 12. 2026',
          'Podmínky spolupráce': 've znění od 5. 1. 2026', 'Zadání': 'Svetr',
          'Příze': 'Merino šedá 100 g × 6', 'Zrušeno': '2. 11. 2026, Ukončili jsme to po dohodě', 'Příze zpátky': 'Při smazání profilu byla ještě u pletařky.',
        },
        odkazy: [zneni],
      },
      {
        radek: [jmeno, 'Smlouva', 'POP26-0042', '5. 10. 2026', '31. 12. 2037'], smazat: null,
        udaje: {
          'E-mail': email, 'IČO': '27074358', 'Cena a termín': '1 650 Kč bez DPH, předat dopravci do 10. 12. 2026',
          'V závazném potvrzení': '1 500 Kč bez DPH, předat dopravci do 1. 12. 2026', 'Změny po potvrzení': '3. 11. 2026: 1 650 Kč bez DPH, předat dopravci do 10. 12. 2026',
          'Podmínky spolupráce': 've znění od 5. 1. 2026', 'Zadání': 'Svetr\nVelikost: M\nBez límce.', 'Dotazy a odpovědi': 'Jaký výstřih?\nDo véčka.',
          'Předloh od zákazníka': '2', 'Příze': 'Merino šedá 100 g × 6', 'Příze dorazí do': '20. 10. 2026', 'Objednávka': '2600123', 'Výběr pletařky': '4. 10. 2026',
          'Živnost při výběru': 'Volná živnost podle ARES platí.', 'Příze dorazila': '12. 10. 2026', 'Upleteno': '20. 11. 2026', 'Předáno dopravci': '29. 12. 2026', 'Převzato zákazníkem': '2. 1. 2027',
        },
        odkazy: [zneni],
      },
      {
        radek: [jmeno, 'Souhlas s podmínkami', '–', '10. 1. 2026', '31. 12. 2037'], smazat: null,
        udaje: {
          'E-mail': email, 'Podmínky spolupráce': 've znění od 5. 1. 2026',
          'Potvrzeno': 'Příze, rozpracovaný i hotový kus patří po celou dobu společnosti SEIL s.r.o. (bod 4.2).\nProhlášení o práci bez IČO (bod 13.2).',
          'Odkud': `Z e-mailu, zapsala obsluha (${uzivatelka.jmeno})`,
        },
        odkazy: [zneni],
      },
    ]);
    // Bez jména ukáže e-mail a najde se podle něj.
    assert.deepEqual(zaznamyStranky(await stranka(u.spravce, { q: `BEZEJMENNA-${r}` })), [{
      radek: [`bezejmenna-${r}@archiv-test.cz`, 'Souhlas s podmínkami', '–', '1. 9. 2026', '31. 12. 2037'], smazat: null,
      udaje: {
        'E-mail': `bezejmenna-${r}@archiv-test.cz`, 'Podmínky spolupráce': 've znění od 20. 8. 2026',
        'Potvrzeno': 'Příze, rozpracovaný i hotový kus patří po celou dobu společnosti SEIL s.r.o. (bod 4.2).', 'Odkud': 'Z účtu pletařky',
      },
      odkazy: [`${PODMINKY}/2026-08-20`],
    }]);
  });

  test('Archiv smluv hledá podle jména, listuje po stránkách a cizí text jen vypíše', async () => {
    const jmeno = `Stránková${r}`;
    const najednou = kdy(-1);
    for (let i = 0; i < 27; i++) await radekArchivu({ jmeno: `${jmeno} ${String(i).padStart(2, '0')}`, kdy: kdy(-i), created_at: najednou });
    const jmena = async (dotaz) => zaznamyStranky(await stranka(u.spravce, dotaz)).map((z) => z.radek[0].slice(-2));
    const cisla = (od, kolik) => Array.from({ length: kolik }, (_, i) => String(od + i).padStart(2, '0'));
    assert.deepEqual(await jmena({ q: jmeno.toLowerCase() }), cisla(0, 25), 'velikost písmen nehraje roli');
    assert.deepEqual(await jmena({ q: jmeno, page: '2' }), ['25', '26']);
    const html = await stranka(u.spravce, { q: jmeno });
    assert.ok(html.includes('27 záznamů odpovídá hledání'));
    assert.match(html, new RegExp(`href="${CESTA}\\?q=${encodeURIComponent(jmeno)}&amp;page=2"`), 'druhá stránka hledání zachová');
    // Zástupné znaky databáze jsou obyčejný text, e-mail u řádku se jménem hledat nejde.
    for (const q of [`Stránkov_${r}`, `%${r}`, `radkova-${r}`]) assert.ok((await stranka(u.spravce, { q })).includes('Hledání neodpovídá žádný záznam'), q);

    const ZLY = `<img src=x onerror=alert(1)>${r}`;
    await radekArchivu({
      jmeno: ZLY, email: ZLY, druh: 'smlouva', uchovat_do: den(-1),
      data: sql.json({
        potvrzeni: { cena: 1500, termin: '2026-12-01', prize: ZLY, zadani: { coUplest: ZLY }, doplneni: [{ dotaz: ZLY, odpoved: ZLY }], verze: '2026-01-05', podminkyOdkaz: 'javascript:alert(1)' },
        zmeny: [], dohoda: { cena: 1500, termin: '2026-12-01' }, objednavka: ZLY, duvod: ZLY,
      }),
    });
    const zla = await stranka(u.spravce, { q: ZLY });
    assert.ok(!zla.includes('<img src=x') && !zla.includes('href="javascript:'));
    const [z] = zaznamyStranky(zla);
    assert.deepEqual([z.radek[0], z.udaje['Příze'], z.udaje['Objednávka'], z.udaje['Podmínky spolupráce'], z.odkazy], [ZLY, ZLY, ZLY, 've znění od 5. 1. 2026', []]);
  });

  test('záznam jde z archivu smazat až po dni, do kterého ho držíme, a jen z e-shopu v rozsahu', async () => {
    const jmeno = `Mazací${r}`;
    const id = {
      vcera: await radekArchivu({ jmeno: `${jmeno} včera`, uchovat_do: den(-1) }),
      dnes: await radekArchivu({ jmeno: `${jmeno} dnes`, uchovat_do: DNES, kdy: kdy(-1) }),
      cizi: await radekArchivu({ jmeno: `${jmeno} cizí`, uchovat_do: den(-1), shop_id: shop.b.id, kdy: kdy(-2) }),
    };
    const vidi = async (kdo) => zaznamyStranky(await stranka(kdo, { q: jmeno })).map((z) => [z.radek[0].replace(`${jmeno} `, ''), z.smazat]);
    const adresa = (x) => `${CESTA}/${x}/smazat`;
    assert.deepEqual((await vidi(u.spravce)).sort(), [['cizí', adresa(id.cizi)], ['dnes', null], ['včera', adresa(id.vcera)]].sort());
    // Omezený na první e-shop druhý nevidí ani nesmaže, ani když vyřizuje jeho poptávky.
    await sql`UPDATE shop_poptavky SET vyrizuje = ${u.omezeny.id} WHERE shop_id = ANY(${shopIds})`;
    assert.deepEqual((await vidi(u.omezeny)).sort(), [['dnes', null], ['včera', adresa(id.vcera)]].sort());
    assert.equal((await u.omezeny.post(adresa(id.cizi))).status, 404);
    // Pořadové číslo v adrese nikam nevede, neznámé id taky ne.
    const [{ id: cislo }] = await sql`SELECT id FROM pletarky_archiv WHERE public_id = ${id.vcera}`;
    for (const x of [cislo, crypto.randomUUID().replaceAll('-', ''), 'neni', '%00']) {
      for (const kdo of [u.spravce, u.omezeny]) assert.equal((await kdo.post(adresa(x))).status, 404, String(x));
    }

    const lhuta = await u.spravce.post(adresa(id.dnes));
    assert.equal(lhuta.headers.get('location'), `${CESTA}?error=lhuta`);
    assert.ok((await stranka(u.spravce, { error: 'lhuta' })).includes('Záznam se nesmazal, ještě ho držíme. Smazat půjde, až uplyne den Uchovat do.'));
    assert.deepEqual([await jeVArchivu(id.vcera), await jeVArchivu(id.dnes), await jeVArchivu(id.cizi)], [true, true, true]);

    assert.equal((await u.omezeny.post(adresa(id.vcera))).headers.get('location'), `${CESTA}?smazano=1`);
    assert.ok((await stranka(u.spravce, { smazano: '1' })).includes('Záznam je z archivu smazaný.'));
    assert.deepEqual([await jeVArchivu(id.vcera), await jeVArchivu(id.dnes), await jeVArchivu(id.cizi)], [false, true, true]);
    assert.equal((await u.spravce.post(adresa(id.vcera))).status, 404, 'podruhé už není co');

    // Den se počítá v Praze: 31. 12. ještě ne, 1. 1. už ano.
    const silvestr = await radekArchivu({ uchovat_do: '2026-12-31' });
    assert.deepEqual(await smazatZArchivu(sql, silvestr, { now: PRED }), { chyba: 'lhuta' });
    assert.equal((await smazatZArchivu(sql, silvestr, { now: PO })).ok, true);
    assert.equal(await smazatZArchivu(sql, silvestr, { now: PO }), null);
  });

  test('smlouvu a odpověď v archivu vidí jen ten, kdo smí vidět jejich poptávku, i když je smazaná; souhlas každý s právem Pletařky', async () => {
    await uzivatel('jenPletarky', { zakazat: ['ucetnictvi.poptavky'] });
    await uzivatel('bezny');
    await uzivatel('vyrizuje');
    await uzivatel('system');
    await sql`UPDATE shop_poptavky SET vyrizuje = ${u.system.id} WHERE shop_id = ${shop.a.id}`;
    // Přiřazená k druhému e-shopu, ale bez práva Přijaté poptávky, takže je nevidí.
    await sql`UPDATE shop_poptavky SET vyrizuje = ${u.jenPletarky.id} WHERE shop_id = ${shop.b.id}`;
    const jmeno = `Viditelná${r}`;
    const p = await poptavka({ vyrizuje: u.vyrizuje.id });
    await radekArchivu({ jmeno, druh: 'nabidka', poptavka_cislo: p.cislo });
    await radekArchivu({ jmeno, druh: 'odmitnuti', poptavka_cislo: `${p.cislo}-smazana`, data: sql.json({}) });
    await radekArchivu({ jmeno, druh: 'nabidka', shop_id: shop.b.id });
    await radekArchivu({ jmeno, druh: 'souhlas', poptavka_cislo: '', data: sql.json({ verze: '2026-01-05', zdroj: 'ucet' }) });
    const vidi = async (kdo) => {
      const html = await stranka(u[kdo], { q: jmeno });
      const druhy = zaznamyStranky(html).map((z) => z.radek[1]).sort();
      assert.ok(html.includes(`<p>${druhy.length} záznam`), `${kdo}: počet nahoře sedí se seznamem`);
      return druhy;
    };
    assert.deepEqual(await vidi('spravce'), ['Nabídka', 'Nabídka', 'Odmítnutí', 'Souhlas s podmínkami']);
    assert.deepEqual(await vidi('system'), ['Nabídka', 'Odmítnutí', 'Souhlas s podmínkami'], 'poptávky svého systému, i smazané');
    assert.deepEqual(await vidi('vyrizuje'), ['Nabídka', 'Souhlas s podmínkami'], 'jen poptávku, kterou vyřizuje');
    assert.deepEqual(await vidi('bezny'), ['Souhlas s podmínkami'], 'poptávku nevidí ani na její kartě');
    assert.deepEqual(await vidi('jenPletarky'), ['Souhlas s podmínkami']);
    for (const kdo of ['bezny', 'jenPletarky']) assert.ok(!(await stranka(u[kdo], { q: jmeno })).includes('1 500 Kč'), kdo);
  });

  test('archiv bez práva na Pletařky nebo bez přihlášení neotevře ani nesmaže nikdo; seznam pletařek na něj odkazuje', async () => {
    const jmeno = `Tajná${r}`;
    const id = await radekArchivu({ jmeno, uchovat_do: den(-1) });
    const nikdo = pozadavky('');
    for (const [kdo, stav] of [[u.bezPrava, 403], [nikdo, 302]]) {
      for (const odpoved of [await kdo.get(`${CESTA}?q=${encodeURIComponent(jmeno)}`), await kdo.post(`${CESTA}/${id}/smazat`)]) {
        assert.equal(odpoved.status, stav);
        assert.ok(!(await odpoved.text()).includes(jmeno));
      }
    }
    assert.equal(await jeVArchivu(id), true);
    assert.ok((await text(u.spravce.get('/crm/pletarky'))).includes(`<a href="${CESTA}" class="btn btn-outline">Archiv smluv</a>`));
  });
});
