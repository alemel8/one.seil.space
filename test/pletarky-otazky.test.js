// Dotazy pletařek k zakázkám nad lokální databází (src/pletarky-otazky.js,
// migrace 106) a co na nich stojí v zakázkách (src/pletarky-zakazky.js),
// profilu (src/pletarky.js) a rozeslání (src/pletarky-rozeslani.js).
//
//   • dotaz z účtu i zapsaný obsluhou: ID odeslání, limit, komu jde zapsat;
//   • odpověď jen jí a všem: kontrola textů, společné upřesnění, e-maily
//     (hned té, která se ptala, ostatním po jednom a jen dokud jsou ve hře),
//     výpadek e-mailu, běžící rozeslání, pletařka oslovená později;
//   • dotaz zákazníkovi: e-mail a zápis najednou, nebo nic;
//   • účet pletařky: znění dotazů, nové odpovědi, vlastní zpráva, počet
//     zakázek k vyřízení stejný jako nad seznamem z API;
//   • zastaralá karta u výběru a odpovědi, výběr s odkazem do účtu;
//   • smazání profilu v obou větvích nenechá text dotazu ani zprávy;
//   • souběhy: dvě odpovědi, dvojklik, odpověď všem s Poslat znovu a s
//     rozesíláním z jiného procesu, smazání profilu s dotazem v obou
//     pořadích;
//   • vypnutí serveru během rozesílání upřesnění.
//
// Odesílatelé e-mailů i push jsou podstrčení (parametry skládá skutečný
// zpravaPletarce a zpravaDotazuZakaznikovi, jen bez Resendu), nic neodchází.
// Poptávky jsou „přijaté“ před 30 dny, plánovač serveru je nevezme. Jen
// smyšlené údaje na doméně pletarky-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-otazky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { vTransakci, novyEshop } from './pomocnici/migrace-obchod.js';
import {
  zapsatOtazku, odpovedetNaOtazku, zeptatSeZakaznika, kartaOtazek, dokoncitUpresneni, MAX_OTAZKA, MAX_ODPOVED, MAX_NEZODPOVEZENYCH,
} from '../src/pletarky-otazky.js';
import {
  zapsatOdpoved, vybratPletarku, zakazkyProApi, zakazkaDetailProApi, odpovedZApi, otazkaZApi, videnoZApi,
} from '../src/pletarky-zakazky.js';
import { rozeslatPoptavku, rozeslatNaPozadi, poslatZnovu, pushZrusenaRegistrace, STAVY_OSLOVENI } from '../src/pletarky-rozeslani.js';
import { registrujUcetEshopu, zalozPletarku, nastavStav, smazatPletarku, poctyZakazek, pletarkaProEshop } from '../src/pletarky.js';
import { zalozPoptavku, nastaveniPoptavek } from '../src/poptavky.js';
import { zpravaPletarce, zpravaDotazuZakaznikovi } from '../src/email.js';
import { prazskeDatum, pridejDny, jenDatum } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

const ZAKAZNIK = Object.freeze({
  jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '+420 777 123 456',
  firma: 'Pletení Nováková s.r.o.', ico: '12345678',
});
const UDAJE = Object.freeze([
  { klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' },
  { klic: 'velikost', popisek: 'Velikost a míry', hodnota: 'M, hrudník 96 cm' },
]);
const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';

/** V textu nesmí být nic, podle čeho se dá zákazník najít. */
function bezZakaznika(co, popis) {
  const t = JSON.stringify(co).normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  for (const zakazane of ['jana', 'novakova', 'zakaznice', '777 123 456', '777123456', '12345678']) {
    assert.ok(!t.includes(zakazane), `${popis}: obsahuje „${zakazane}“`);
  }
}

describe('dotazy pletařek nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  const shopIds = [];
  const uzivatele = [];
  const shop = {};
  const pl = {};
  let sql;
  let autor = null;

  // 30 dní zpátky v 9:00 UTC: plánovač serveru tyhle poptávky nevezme.
  const T0 = (() => {
    const d = new Date(Date.now() - 30 * 86_400_000);
    d.setUTCHours(9, 0, 0, 0);
    return d;
  })();
  const NOW = new Date(T0.getTime() + 3600_000);
  const TERMIN = pridejDny(prazskeDatum(NOW), 14);
  const rychle = { cekej: async () => {}, odstupMs: 0 };

  async function eshop(klic, { identita = true, odkaz = '' } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-dot-${klic}-${r}`}, ${`Test Dotazy ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${identita ? `Dílna ${r}` : ''}, ${identita ? `dilna-${r}@pletarky-test.cz` : ''},
              ${identita ? `obchod-${r}@pletarky-test.cz` : ''})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`
      INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky, pletarky_odkaz) VALUES (${s.id}, TRUE, FALSE, ${odkaz})`;
    shop[klic] = s;
    return s;
  }

  async function pletarka(s, klic, { jmeno = 'Testovací', prijmeni = `Pletařka ${klic}`, telefon = '+420 608 000 111', ...profil } = {}) {
    const email = `dot-${klic}-${r}@pletarky-test.cz`;
    emaily.push(email);
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno, prijmeni, telefon });
      return zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(),
        // Osloví se od nejstarší registrace: dvě ve stejné milisekundě by řadilo náhodné id.
        registrovanaAt: new Date(T0.getTime() + emaily.length),
        profil: { dovednosti: ['svetry'], kapacita: '1', region: 'Vysočina', ...profil },
      });
    });
    pl[klic] = { ...p, email, shopId: s.id };
    return pl[klic];
  }

  const poptavka = (s = shop.b, data = {}) => zalozPoptavku(sql, {
    shopId: s.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: T0, predlohaPletarkam: false,
    typ: 'Upletení', nazev: `Svetr: ${ZAKAZNIK.jmeno}`, ...ZAKAZNIK, zprava: 'Prosím volnější střih.',
    udaje: UDAJE.map((u) => ({ ...u })), polozky: [], ...data,
  }, { prilohy: [] });

  /** Oslovení přímo v tabulce; nabídka a výběr s cenou 1 500 a termínem. Vrací id. */
  async function osloveni(p, klic, stav = 'odeslano', sloupce = {}) {
    const nabidka = ['nabidla', 'vybrana'].includes(stav);
    const [o] = await sql`
      INSERT INTO poptavky_pletarky ${sql({
        poptavka_id: p.id, pletarka_id: pl[klic].id, stav, cena_prace: nabidka ? 1500 : null, termin: nabidka ? TERMIN : null,
        odeslano_at: stav === 'chyba' ? null : NOW, odpoved_at: nabidka || stav === 'odmitla' ? NOW : null, ...sloupce,
      })} RETURNING id`;
    return Number(o.id);
  }

  /** Odesílatel pletařkám: skutečné parametry (zpravaPletarce), jen bez Resendu. */
  function postak({ selze = () => false, pred = async () => {} } = {}) {
    const odeslane = [];
    const posli = async (zprava) => {
      const parametry = zpravaPletarce(zprava);
      await pred(parametry, odeslane.length);
      if (selze(parametry)) throw new Error(`Resend error: adresa ${parametry.to} odmítnuta`);
      odeslane.push(parametry);
      return { id: `test-${odeslane.length}` };
    };
    return { posli, odeslane, komu: () => odeslane.map((e) => e.to) };
  }

  /** Odesílatel zákazníkovi: skutečné parametry (zpravaDotazuZakaznikovi), jen bez Resendu. */
  function postakZakaznikovi({ selze = false } = {}) {
    const odeslane = [];
    const posli = async (zprava) => {
      const parametry = zpravaDotazuZakaznikovi(zprava);
      if (selze) throw new Error(`Resend error: adresa ${parametry.to} odmítnuta`);
      odeslane.push(parametry);
      return { id: 'test', subject: parametry.subject };
    };
    return { posli, odeslane };
  }

  function pushe() {
    const volani = [];
    const push = async (_sql, q, zprava, volby = {}) => {
      volani.push({ poptavka: q.id, body: zprava.body, krome: volby.krome ?? null });
      return { odeslano: 1, selhalo: 0, duvod: '' };
    };
    return { push, volani };
  }

  /** Log, který si pamatuje, co se do něj zapsalo. */
  function logovac() {
    const zapsano = [];
    const zapis = (...a) => zapsano.push(a);
    return { log: { info: zapis, warn: zapis, error: zapis }, zapsano };
  }

  let poradi = 0;
  const noveId = () => `odeslani-${r}-${poradi++}`;
  /** Dotaz z účtu (nebo zapsaný obsluhou s `zapsal`); vrací jeho veřejné id. */
  async function dotaz(o, text = 'Jak dlouhý má být rukáv?', volby = {}) {
    const v = await zapsatOtazku(sql, {
      osloveniId: o, text, externiId: noveId(), zUctu: !volby.zapsal, push: pushe().push, ...volby,
    });
    assert.deepEqual([v.ok, v.nova], [true, true], JSON.stringify(v));
    return v.otazkaId;
  }
  /** Odpověď obsluhy; výchozí jen té, která se ptala. */
  const odpovez = (p, otazka, volby = {}, spojeni = sql) => odpovedetNaOtazku(spojeni, {
    otazka, poptavkaId: p.id, odpoved: 'Dlouhý, 62 cm.', proVsechny: false, uzivatelId: autor, posli: postak().posli, ...rychle, ...volby,
  });
  const VSEM = { proVsechny: true, textOstatnim: 'Jak dlouhý má být rukáv?' };
  const zeptejSe = (p, otazka, volby = {}, spojeni = sql) => zeptatSeZakaznika(spojeni, {
    otazka, poptavkaId: p.id, text: 'Jak dlouhý má být rukáv?', uzivatelId: autor, posli: postakZakaznikovi().posli, ...volby,
  });

  const profil = (klic) => pletarkaProEshop(sql, pl[klic].shopId, pl[klic].contact_id);
  const detail = async (klic, o) => zakazkaDetailProApi(sql, await profil(klic), pl[klic].shopId, o);
  const radek = async (id) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${id}`)[0];
  const otazkaDb = async (id) => (await sql`SELECT * FROM poptavky_otazky WHERE public_id = ${id}`)[0];
  const spolecne = (p) => sql`SELECT * FROM poptavky_otazky WHERE poptavka_id = ${p.id} AND osloveni_id IS NULL ORDER BY id`;
  const pocetDotazu = async (p) => (await sql`SELECT COUNT(*)::int AS n FROM poptavky_otazky WHERE poptavka_id = ${p.id}`)[0].n;
  const udalosti = (p) => sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = 'pletarky' ORDER BY id`;
  const akce = async (p, nazev) => (await udalosti(p)).filter((x) => x.detail.akce === nazev);

  /** Zakázky k vyřízení spočtené nad seznamem z API, jak je popisuje docs/api.md. */
  const zeSeznamu = (zakazky) => (zakazky ?? []).filter((z) => 'odpoved' in z)
    .filter((z) => (z.lzeOdpovedet && z.odpoved === null && !z.cekaNaDilnu) || z.noveOdpovedi > 0
      || ['souhlas', 'platnost', 'termin', 'doplnit', 'poslat'].includes(z.krok)).length;
  /** Počet k vyřízení z profilu; hlídá, že sedí se seznamem zakázek. */
  async function kVyrizeni(klic) {
    const seznam = await zakazkyProApi(sql, await profil(klic), pl[klic].shopId);
    const { kVyrizeni: n } = await poctyZakazek(sql, pl[klic].id);
    assert.equal(n, zeSeznamu(seznam), `počet k vyřízení a seznam zakázek (${klic})`);
    return n;
  }

  // Čekají všechna daná spojení na nějaký zámek (vzor test/pletarky-rozeslani.test.js).
  const cekaji = async (pids) => {
    for (let i = 0; i < 100; i++) {
      const [x] = await sql`
        SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE pid IN ${sql(pids)} AND cardinality(pg_blocking_pids(pid)) > 0`;
      if (x.n === pids.length) return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    return false;
  };

  /** Drží zámek ve vlastní transakci, dokud ho test nepustí. */
  async function drzet(zamknout) {
    const s = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    let pust;
    const drzeno = new Promise((res) => { pust = res; });
    let ohlas;
    const zamceno = new Promise((res) => { ohlas = res; });
    const transakce = s.begin(async (tx) => {
      await zamknout(tx);
      ohlas(true);
      await drzeno;
    });
    transakce.catch(() => ohlas(false));
    assert.ok(await zamceno, 'zámek drží');
    return {
      pustit: async () => { pust(); await transakce; },
      konec: async () => { pust(); await transakce.catch(() => {}); await s.end({ timeout: 5 }); },
    };
  }

  /**
   * Souběh: `zamknout` drží zámek, na kterém uvázne první práce, další se
   * postaví za ni; pak se zámek pustí. Vrací výsledky v pořadí. Práce dostane
   * vlastní spojení. Uváznutí (deadlock) by některou práci vyhodilo.
   */
  async function soubeh(zamknout, prace) {
    const spojeni = [];
    const behy = [];
    const drzitel = await drzet(zamknout);
    try {
      for (const udelej of prace) {
        const s = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
        const [{ pid }] = await s`SELECT pg_backend_pid() AS pid`;
        spojeni.push({ s, pid });
        behy.push(udelej(s));
        assert.ok(await cekaji(spojeni.map((x) => x.pid)), `práce ${spojeni.length} čeká na zámek`);
      }
      await drzitel.pustit();
      return await Promise.all(behy);
    } finally {
      await drzitel.konec();
      await Promise.allSettled(behy);
      for (const { s } of spojeni) await s.end({ timeout: 5 });
    }
  }
  const zamekPoptavky = (p) => (tx) => tx`SELECT id FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
  // Kontrola cizího klíče na uživatele: zápis se zastaví, když už drží poptávku i oslovení.
  const zamekAutora = (tx) => tx`SELECT id FROM users WHERE id = ${autor} FOR UPDATE`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await eshop('b');
    await eshop('neuplna', { identita: false });
    await eshop('odkaz', { odkaz: `${ODKAZ}/` });
    await pletarka(shop.b, 'a', { jmeno: 'Božena', prijmeni: 'Tichá', telefon: '+420 608 555 444', ico: '87654321', firma_ares: 'Pletařství U Tří koček' });
    await pletarka(shop.b, 'b', { jmeno: 'Květa', prijmeni: 'Modrá' });
    await pletarka(shop.b, 'c', { jmeno: 'Ludmila', prijmeni: 'Zelená' });
    await pletarka(shop.neuplna, 'n');
    await pletarka(shop.odkaz, 'o1');
    await pletarka(shop.odkaz, 'o2');
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin, first_name, last_name)
      VALUES (${`dot-obsluha-${r}@pletarky-test.cz`}, 'x', TRUE, FALSE, 'Olga', 'Obsluhová') RETURNING id`;
    uzivatele.push(u.id);
    autor = u.id;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
    await closeAll();
  });

  // ── Dotaz ────────────────────────────────────────────────────

  test('dotaz z účtu: zapíše se jednou, do historie, pushe a logu jen id; opakování projde i po změně stavu', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const { push, volani } = pushe();
    const { log, zapsano } = logovac();
    const externiId = noveId();
    const zapis = (over = {}) => zapsatOtazku(sql, {
      osloveniId: o, pletarkaId: pl.a.id, text: '  Jak dlouhý\r\nmá být rukáv?  ', externiId, zUctu: true, push, log, ...over,
    });

    const v = await zapis();
    assert.deepEqual([v.ok, v.nova], [true, true]);
    const t = await otazkaDb(v.otazkaId);
    assert.deepEqual([Number(t.osloveni_id), t.poptavka_id, t.text, t.z_uctu, t.zapsal, t.externi_id, t.odpoved, t.odpoved_at],
      [o, p.id, 'Jak dlouhý\nmá být rukáv?', true, null, externiId, '', null]);
    assert.deepEqual((await udalosti(p)).map((x) => [x.text, x.detail, x.created_by]),
      [['Dotaz pletařky', { akce: 'dotaz', pletarka_ids: [pl.a.id], otazka: v.otazkaId, zapsala_obsluha: false }, null]]);
    assert.deepEqual(volani, [{ poptavka: p.id, body: 'Pletařka má k zakázce dotaz.', krome: null }]);
    assert.ok(!/rukáv|Tichá|Božena|@/.test(JSON.stringify(zapsano)), 'v logu není text ani jméno');

    // Totéž podruhé, i když se oslovení mezitím uzavřelo: úspěch a nic nového.
    assert.deepEqual(await zapis(), { ok: true, nova: false, otazkaId: v.otazkaId });
    await sql`UPDATE poptavky_pletarky SET stav = 'nevybrana' WHERE id = ${o}`;
    assert.deepEqual(await zapis(), { ok: true, nova: false, otazkaId: v.otazkaId });
    assert.deepEqual(await zapis({ text: 'Jiný dotaz' }), { chyba: 'externi-id-obsazeno' }, 'ID patří k přesnému textu');
    assert.deepEqual(await zapis({ externiId: noveId() }), { chyba: 'konflikt', duvod: 'stav' });
    assert.deepEqual([await pocetDotazu(p), volani.length, (await udalosti(p)).length], [1, 1, 1]);
  });

  test('dotaz se odmítne: vadná data, cizí oslovení a oslovení mimo hru', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const zapis = (o, over = {}) => zapsatOtazku(sql, { osloveniId: o, text: 'Dotaz', externiId: noveId(), zUctu: true, push: pushe().push, ...over });

    for (const [text, kod] of [[undefined, 'povinne'], [null, 'povinne'], ['', 'povinne'], [' \n\t ', 'povinne'], ['\u0000', 'povinne'],
      [42, 'neplatne'], [['a'], 'neplatne'], [{ a: 1 }, 'neplatne'], ['x'.repeat(MAX_OTAZKA + 1), 'dlouhe']]) {
      assert.deepEqual(await zapis(oA, { text }), { chyba: 'neplatna-data', chyby: { text: kod } }, JSON.stringify(text)?.slice(0, 20));
    }
    for (const [externiId, kod] of [[undefined, 'povinne'], [null, 'povinne'], ['', 'povinne'], ['kratke', 'neplatne'], ['má mezery a diakritiku', 'neplatne'], [12345678, 'neplatne']]) {
      assert.deepEqual(await zapis(oA, { externiId }), { chyba: 'neplatna-data', chyby: { externiId: kod } }, String(externiId));
    }
    // Délka až po oříznutí a sjednocení řádků; bajt NUL nedojde do databáze.
    assert.equal((await zapis(oA, { text: `  ${'x'.repeat(MAX_OTAZKA)}\r\n ` })).ok, true);
    const nul = await zapis(oA, { text: 'Rukáv\u0000 dlouhý \ud83d' });
    assert.equal((await otazkaDb(nul.otazkaId)).text, 'Rukáv dlouhý \ufffd');

    const jina = await poptavka();
    for (const [popis, over] of [['cizí pletařka', { pletarkaId: pl.b.id }], ['jiná poptávka', { poptavkaId: jina.id }]]) {
      assert.deepEqual(await zapis(oA, over), { chyba: 'nenalezeno' }, popis);
    }
    for (const o of [null, 'x', 0, 999999999]) assert.deepEqual(await zapis(o), { chyba: 'nenalezeno' }, String(o));

    // Mimo hru: vybraná je jiná, uzavřená poptávka, chyba odeslání, Nespolupracuje.
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oB}`;
    assert.deepEqual(await zapis(oA), { chyba: 'konflikt', duvod: 'vybrana' });
    assert.equal((await zapis(oB)).ok, true, 'vybraná se ptát smí');
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
    assert.deepEqual(await zapis(oB), { chyba: 'konflikt', duvod: 'uzavrena' });
    assert.deepEqual(await zapis(await osloveni(jina, 'a', 'chyba')), { chyba: 'konflikt', duvod: 'stav' });
  });

  test('po Nespolupracuje se ptá jen vybraná', async () => {
    const x = await pletarka(shop.b, 'nesp');
    const p1 = await poptavka();
    const p2 = await poptavka();
    const odmitla = await osloveni(p1, 'nesp', 'odmitla');
    const vybrana = await osloveni(p2, 'nesp', 'vybrana');
    await nastavStav(sql, x.id, 'nespolupracuje');
    const zapis = (o) => zapsatOtazku(sql, { osloveniId: o, text: 'Dotaz', externiId: noveId(), zUctu: true, push: pushe().push });
    assert.deepEqual(await zapis(odmitla), { chyba: 'konflikt', duvod: 'nespolupracuje' });
    const v = await zapis(vybrana);
    assert.equal(v.ok, true);
    // A odpověď i e-mail dostane.
    const posta = postak();
    assert.equal((await odpovez(p2, v.otazkaId, { posli: posta.posli })).email, true);
    assert.deepEqual(posta.komu(), [x.email]);
  });

  test('nejvýš pět dotazů bez odpovědi, jen z účtu; obsluhu limit neomezuje', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const dotazy = [];
    for (let i = 0; i < MAX_NEZODPOVEZENYCH; i++) dotazy.push(await dotaz(o, `Dotaz ${i}`));
    const dalsi = () => zapsatOtazku(sql, { osloveniId: o, text: 'Šestý', externiId: noveId(), zUctu: true, push: pushe().push });
    assert.deepEqual(await dalsi(), { chyba: 'konflikt', duvod: 'mnoho' });

    const { push, volani } = pushe();
    const zapsany = await dotaz(o, 'Volala, jestli má být límec.', { zapsal: autor, externiId: undefined, push });
    const t = await otazkaDb(zapsany);
    assert.deepEqual([t.z_uctu, t.zapsal, t.externi_id], [false, autor, null]);
    assert.deepEqual(volani, [{ poptavka: p.id, body: 'Pletařka má k zakázce dotaz.', krome: autor }], 'push jen ostatním');
    assert.deepEqual((await akce(p, 'dotaz')).at(-1), {
      text: 'Dotaz pletařky', detail: { akce: 'dotaz', pletarka_ids: [pl.a.id], otazka: zapsany, zapsala_obsluha: true }, created_by: autor,
    });

    // Čekají i dotazy zapsané obsluhou; po dvou odpovědích jde zase jeden.
    assert.equal((await odpovez(p, dotazy[0])).ok, true);
    assert.deepEqual(await dalsi(), { chyba: 'konflikt', duvod: 'mnoho' });
    assert.equal((await odpovez(p, dotazy[1])).ok, true);
    assert.equal((await dalsi()).ok, true);
  });

  // ── Odpověď jen jí ───────────────────────────────────────────

  test('odpověď jen jí: uloží se, e-mail hned; stejná podruhé beze změny, jiná ukáže, kdo už odpověděl', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const id = await dotaz(oA);
    const posta = postak();
    const { log, zapsano } = logovac();

    const v = await odpovez(p, id, { odpoved: ' Dlouhý, 62 cm. ', posli: posta.posli, log });
    assert.deepEqual({ ...v, pozadi: await v.pozadi }, { ok: true, bezeZmeny: false, email: true, ostatnim: 0, pozadi: { odeslano: 0, chyby: [] } });
    const t = await otazkaDb(id);
    assert.deepEqual([t.odpoved, t.odpovedel, t.spolecna_id, t.odpoved_at instanceof Date], ['Dlouhý, 62 cm.', autor, null, true]);
    const [{ us }] = await sql`SELECT EXTRACT(MICROSECONDS FROM odpoved_at)::int % 1000 AS us FROM poptavky_otazky WHERE public_id = ${id}`;
    assert.equal(us, 0, 'čas na celé milisekundy, jako ho vrací API');
    assert.equal((await spolecne(p)).length, 0);
    assert.deepEqual((await akce(p, 'dotaz-odpoved')).map((x) => [x.text, x.detail, x.created_by]),
      [['Odpověď na dotaz pletařky', { akce: 'dotaz-odpoved', pletarka_ids: [pl.a.id], otazka: id }, autor]]);
    assert.ok(!/rukáv|Dlouhý|Tichá|@/.test(JSON.stringify([zapsano, await udalosti(p)])), 'v logu ani historii není text');

    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject, e.bcc]), [[pl.a.email, `Odpověď na váš dotaz: Svetr (${p.cislo})`, '']]);
    const { html } = posta.odeslane[0];
    assert.ok(html.includes('Jak dlouhý má být rukáv?') && html.includes('Dlouhý, 62 cm.') && html.includes(p.cislo));
    assert.ok(!html.includes('Otevřít zakázku'), 'e-shop nemá vyplněný odkaz do účtu');
    bezZakaznika(html, 'e-mail');

    // Dvojklik a druhý kolega.
    assert.deepEqual(await odpovez(p, id, { posli: posta.posli }), { ok: true, bezeZmeny: true });
    const jina = await odpovez(p, id, { odpoved: 'Krátký.', posli: posta.posli });
    assert.deepEqual(jina, { chyba: 'uz-odpovezeno', kdo: 'Olga Obsluhová', kdy: t.odpoved_at.toISOString(), odpoved: 'Dlouhý, 62 cm.', iOstatnim: false });
    assert.equal((await odpovez(p, id, { ...VSEM, posli: posta.posli })).chyba, 'uz-odpovezeno', 'stejný text, ale všem');
    assert.equal(posta.odeslane.length, 1);
    assert.equal((await akce(p, 'dotaz-odpoved')).length, 1);

    // Ostatní o dotazu ani odpovědi nic neví.
    assert.deepEqual((await detail('b', oB)).otazky, []);
  });

  test('odpověď se odmítne: vadná data, cizí poptávka, bez značky, mimo hru', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const id = await dotaz(oA);
    const jinaPoptavka = await poptavka();
    const posta = postak();
    const zkus = (over) => odpovez(p, id, { posli: posta.posli, ...over });

    assert.deepEqual(await zkus({ odpoved: ' ', proVsechny: undefined }), { chyba: 'neplatna-data', chyby: { odpoved: 'povinne', proVsechny: 'povinne' } });
    assert.deepEqual(await zkus({ odpoved: 'x'.repeat(MAX_ODPOVED + 1), proVsechny: 'ne' }), { chyba: 'neplatna-data', chyby: { odpoved: 'dlouhe', proVsechny: 'povinne' } });
    assert.deepEqual(await zkus({ proVsechny: true }), { chyba: 'neplatna-data', chyby: { textOstatnim: 'povinne' } });
    assert.deepEqual(await zkus({ proVsechny: true, textOstatnim: 'x'.repeat(MAX_OTAZKA + 1) }), { chyba: 'neplatna-data', chyby: { textOstatnim: 'dlouhe' } });

    for (const [popis, otazka, q] of [['jiná poptávka', id, jinaPoptavka], ['neznámé', 'f'.repeat(32), p], ['nesmysl', '1 OR 1=1', p], ['nic', undefined, p]]) {
      assert.deepEqual(await odpovez(q, otazka, { posli: posta.posli }), { chyba: 'nenalezeno' }, popis);
    }
    assert.deepEqual(await zkus({ znacka: async () => ({ duvod: 'znacka', chybi: ['email_reply_to'] }) }), { chyba: 'znacka', chybi: ['email_reply_to'] });
    const n = await poptavka(shop.neuplna);
    const naNeuplne = await dotaz(await osloveni(n, 'n'));
    assert.equal((await odpovez(n, naNeuplne, { posli: posta.posli })).chyba, 'znacka', 'e-shop bez identity e-mailů');

    await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
    assert.deepEqual(await zkus(), { chyba: 'konflikt', duvod: 'uzavrena' });
    await sql`UPDATE poptavky SET stav = 'nova' WHERE id = ${p.id}`;
    await sql`UPDATE poptavky_pletarky SET stav = 'nevybrana' WHERE id = ${oA}`;
    assert.deepEqual(await zkus(), { chyba: 'konflikt', duvod: 'stav' });
    for (const x of [id, naNeuplne]) assert.equal((await otazkaDb(x)).odpoved_at, null, 'nic se neuložilo');
    assert.equal(posta.odeslane.length, 0);
  });

  test('výpadek e-mailu té, která se ptala: odpověď zůstane uložená a v účtu', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const id = await dotaz(o);
    const { log, zapsano } = logovac();
    const v = await odpovez(p, id, { posli: postak({ selze: () => true }).posli, log });
    assert.deepEqual([v.ok, v.bezeZmeny, v.email], [true, false, false]);
    assert.equal((await otazkaDb(id)).odpoved, 'Dlouhý, 62 cm.');
    assert.equal((await detail('a', o)).otazky[0].odpoved, 'Dlouhý, 62 cm.');
    assert.deepEqual((await akce(p, 'email')).map((x) => [x.text, x.detail, x.created_by]),
      [['E-mail pletařce neodešel: Odpověď na váš dotaz', { akce: 'email', druh: 'odpoved', pletarka_ids: [pl.a.id], chyby: 1 }, autor]]);
    assert.ok(!JSON.stringify(zapsano).includes('@'), 'v logu není adresa');
  });

  test('kontrola odpovědi jen jí: kontakt zákazníka neprojde nikdy, ostatní až po potvrzení a přesně jak je', async () => {
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 'a'));
    const posta = postak();
    const zkus = (odpoved, over = {}) => odpovez(p, id, { odpoved, posli: posta.posli, ...over });

    for (const text of ['Zavolejte zákaznici na 777 123 456.', 'Tel.: 777-123-456', 'Napište na zakaznice.novakova@pletarky-test.cz', 'IČO 123 45 678']) {
      for (const potvrzeno of [false, true]) {
        assert.deepEqual(await zkus(text, { potvrzeno }), { chyba: 'kontakt', pole: ['odpoved'] }, `${text}, potvrzeno ${potvrzeno}`);
      }
    }
    assert.deepEqual(await zkus('Paní Nováková chce 110/116/122, za 500 Kč, IG: jana_n, viz www.vzor.test/a.'), {
      chyba: 'zkontrolujte',
      nalezy: [
        { pole: 'odpoved', druh: 'adresa', text: 'www.vzor.test/a' }, { pole: 'odpoved', druh: 'prezdivka', text: 'IG: jana_n' },
        { pole: 'odpoved', druh: 'telefon', text: '110/116/122' }, { pole: 'odpoved', druh: 'udaj', text: 'Nováková' },
        { pole: 'odpoved', druh: 'castka', text: '500 Kč' },
      ],
      navrh: { odpoved: 'Paní … chce …, za …, …, viz ….' },
    });
    assert.deepEqual((await zkus('Vyberte si z … barev.')).nalezy, [{ pole: 'odpoved', druh: 'vynechavka', text: '…' }]);
    // Jen `true` je potvrzení, ne cokoli z formuláře.
    assert.equal((await zkus('Velikosti 110/116/122.', { potvrzeno: 'ano' })).chyba, 'zkontrolujte');
    assert.equal((await otazkaDb(id)).odpoved_at, null);

    // Jméno té, která se ptala, je v odpovědi jen jí v pořádku.
    const velikosti = 'Dobrý den, paní Tichá, velikosti 110/116/122.';
    assert.equal((await zkus(velikosti, { potvrzeno: true })).ok, true);
    assert.equal((await otazkaDb(id)).odpoved, velikosti);
    assert.ok(posta.odeslane[0].html.includes(velikosti), 'odejde přesně to, co obsluha napsala');
  });

  // ── Odpověď všem ─────────────────────────────────────────────

  test('odpověď všem: společné upřesnění bez vazby na pletařku, ostatním zvláštní e-mail na pozadí', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b', 'nabidla');
    const oC = await osloveni(p, 'c', 'odmitla');
    const id = await dotaz(oA, 'Tady Božena, jak dlouhý má být rukáv?');
    const posta = postak();
    const pauzy = [];
    const v = await odpovez(p, id, {
      ...VSEM, posli: posta.posli, odstupMs: 600,
      cekej: async (ms) => { pauzy.push([ms, posta.odeslane.length]); },
    });
    assert.deepEqual([v.ok, v.bezeZmeny, v.email, v.ostatnim], [true, false, true, 1]);
    assert.deepEqual(await v.pozadi, { odeslano: 1, chyby: [] });
    assert.deepEqual(pauzy, [[600, 1]], 'odstup i před prvním z ostatních: odpověď právě odešla');

    const [s] = await spolecne(p);
    const t = await otazkaDb(id);
    assert.deepEqual([s.text, s.odpoved, s.z_uctu, s.zapsal, s.odpovedel, s.osloveni_id, s.externi_id],
      ['Jak dlouhý má být rukáv?', 'Dlouhý, 62 cm.', false, null, autor, null, null]);
    assert.deepEqual([t.spolecna_id, t.odpoved_at.getTime()], [s.id, s.odpoved_at.getTime()]);
    assert.equal(s.polozena_at.getTime(), s.odpoved_at.getTime(), 'kdy se ptala jiná, z něj nejde poznat');
    assert.deepEqual((await akce(p, 'dotaz-odpoved')).map((x) => [x.text, x.detail]),
      [['Odpověď na dotaz pletařky (i ostatním: 1)', { akce: 'dotaz-odpoved', pletarka_ids: [pl.a.id], otazka: id, ostatnim: 1 }]]);

    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject]), [
      [pl.a.email, `Odpověď na váš dotaz: Svetr (${p.cislo})`], [pl.b.email, `Upřesnění zakázky: Svetr (${p.cislo})`],
    ]);
    const [, upresneni] = posta.odeslane;
    assert.ok(posta.odeslane[0].html.includes('Tady Božena, jak dlouhý'), 'svůj dotaz dostane v původním znění');
    assert.ok(upresneni.html.includes('Jak dlouhý má být rukáv?') && upresneni.html.includes('Dlouhý, 62 cm.'));
    assert.ok(upresneni.html.includes('Jestli upřesnění mění vaši cenu nebo termín, napište nám to v odpovědi na tento e-mail.'), 'nabídla, účet na webu ještě není');
    assert.ok(!/Božen|Tich|608 555 444|pletařk/i.test(upresneni.html), 'ostatní nepoznají, kdo se ptal');

    // V účtu: ta, která se ptala, má dotaz jednou, ostatní vidí upřesnění; odmítnuté se nehlásí jako nové.
    const [a, b, c] = [await detail('a', oA), await detail('b', oB), await detail('c', oC)];
    const kdy = s.odpoved_at.toISOString();
    assert.deepEqual(a.otazky, [{
      id, text: 'Tady Božena, jak dlouhý má být rukáv?', polozena: t.polozena_at.toISOString(), vlastni: true, zapsalaDilna: false,
      odpoved: 'Dlouhý, 62 cm.', odpovezeno: kdy, nova: true,
    }]);
    const proOstatni = {
      id: s.public_id, text: 'Jak dlouhý má být rukáv?', polozena: kdy, vlastni: false, zapsalaDilna: false, odpoved: 'Dlouhý, 62 cm.', odpovezeno: kdy,
    };
    assert.deepEqual(b.otazky, [{ ...proOstatni, nova: true }]);
    assert.deepEqual(c.otazky, [{ ...proOstatni, nova: false }]);
    assert.deepEqual([a, b, c].map((z) => z.noveOdpovedi), [1, 1, 0]);

    // Stejné podruhé nic neposílá; jiné znění pro ostatní je jiná odpověď.
    assert.deepEqual(await odpovez(p, id, { ...VSEM, posli: posta.posli }), { ok: true, bezeZmeny: true });
    const jina = await odpovez(p, id, { ...VSEM, textOstatnim: 'Jaký rukáv?', posli: posta.posli });
    assert.deepEqual([jina.chyba, jina.iOstatnim], ['uz-odpovezeno', true]);
    assert.equal((await odpovez(p, id, { posli: posta.posli })).chyba, 'uz-odpovezeno', 'stejný text, ale jen jí');
    assert.deepEqual([posta.odeslane.length, (await spolecne(p)).length], [2, 1]);
  });

  test('kontrola odpovědi všem: jméno ani kontakt té, která se ptala, bez potvrzení neodejde', async () => {
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 'a'));
    await osloveni(p, 'b');
    const posta = postak();
    const zkus = (over) => odpovez(p, id, { ...VSEM, posli: posta.posli, ...over });

    let v = await zkus({ odpoved: 'Paní Tichá, rukáv dlouhý.' });
    assert.deepEqual([v.chyba, v.nalezy, v.navrh], ['zkontrolujte', [{ pole: 'odpoved', druh: 'udaj', text: 'Tichá' }],
      { odpoved: 'Paní …, rukáv dlouhý.', textOstatnim: 'Jak dlouhý má být rukáv?' }]);
    v = await zkus({ textOstatnim: 'Božena se ptá na rukáv' });
    assert.deepEqual([v.chyba, v.nalezy], ['zkontrolujte', [{ pole: 'textOstatnim', druh: 'udaj', text: 'Božena' }]]);
    // Oslovení prozradí, kdo se ptal, stejně jako 1. pád.
    v = await zkus({ odpoved: 'Dobrý den, Boženo, rukáv dlouhý.' });
    assert.deepEqual([v.chyba, v.nalezy, v.navrh?.odpoved], ['zkontrolujte', [{ pole: 'odpoved', druh: 'udaj', text: 'Boženo' }], 'Dobrý den, …, rukáv dlouhý.']);
    v = await zkus({ textOstatnim: 'Paní BOŽENO, jaký rukáv?' });
    assert.deepEqual([v.chyba, v.nalezy], ['zkontrolujte', [{ pole: 'textOstatnim', druh: 'udaj', text: 'BOŽENO' }]]);
    // Jméno v účtu e-shopu může být jiné než v kontaktu, platí obě.
    await sql`UPDATE crm_contact_shops SET first_name = 'Marie Alena' WHERE contact_id = ${pl.a.contact_id} AND shop_id = ${shop.b.id}`;
    v = await zkus({ odpoved: 'Paní Aleno, paní Boženo, rukáv dlouhý.' });
    assert.deepEqual(v.nalezy?.map((n) => n.text), ['Aleno', 'Boženo']);
    await sql`UPDATE crm_contact_shops SET first_name = 'Božena' WHERE contact_id = ${pl.a.contact_id} AND shop_id = ${shop.b.id}`;
    v = await zkus({ odpoved: 'Pletařství U Tří koček už to ví.' });
    assert.equal(v.chyba, 'zkontrolujte', 'firma z ARES');
    for (const potvrzeno of [false, true]) {
      assert.deepEqual(await zkus({ odpoved: 'Volejte 608 555 444', potvrzeno }), { chyba: 'kontakt', pole: ['odpoved'] });
      assert.deepEqual(await zkus({ textOstatnim: `Ptá se ${pl.a.email}`, potvrzeno }), { chyba: 'kontakt', pole: ['textOstatnim'] });
      assert.deepEqual(await zkus({ odpoved: 'IČO 87654321, 777 123 456', textOstatnim: '777123456', potvrzeno }), { chyba: 'kontakt', pole: ['odpoved', 'textOstatnim'] });
    }
    assert.deepEqual([(await otazkaDb(id)).odpoved_at, (await spolecne(p)).length, posta.odeslane.length], [null, 0, 0]);

    // Telefon z kontaktu platí, i když má účet e-shopu jiný.
    await sql`UPDATE crm_contacts SET phone = '604 111 222' WHERE id = ${pl.a.contact_id}`;
    assert.equal((await zkus({ odpoved: 'Volejte 604 111 222', potvrzeno: true })).chyba, 'kontakt');
    assert.equal((await zkus({ odpoved: 'Volejte 608 555 444', potvrzeno: true })).chyba, 'kontakt');

    // Jen jí odejde i s oslovením, potvrzovat není co.
    assert.equal((await zkus({ proVsechny: false, odpoved: 'Dobrý den, Boženo, rukáv dlouhý.' })).ok, true);
  });

  test('ostatním jen dokud jsou ve hře: stav se ověří těsně před každým e-mailem; neodeslané do historie', async () => {
    await pletarka(shop.b, 'x');
    const y = await pletarka(shop.b, 'y');
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 'a'));
    const oB = await osloveni(p, 'b');
    await osloveni(p, 'c');
    const oX = await osloveni(p, 'x');
    await osloveni(p, 'y');
    const posta = postak({ selze: (e) => e.to === pl.c.email || e.to === y.email });
    const kroky = [
      () => sql`UPDATE poptavky_pletarky SET stav = 'odmitla', odpoved_at = NOW() WHERE id = ${oB}`,
      () => {},
      () => sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${oX}`,
      () => {},
    ];
    const v = await odpovez(p, id, { ...VSEM, posli: posta.posli, cekej: async () => { await kroky.shift()?.(); } });
    assert.deepEqual([v.email, v.ostatnim], [true, 4]);
    const pozadi = await v.pozadi;
    assert.deepEqual([pozadi.odeslano, pozadi.chyby.map((c) => c.pletarkaId)], [0, [pl.c.id, y.id]]);
    assert.deepEqual(posta.komu(), [pl.a.email], 'odmítnutá a zrušená mezitím e-mail nedostaly');
    assert.deepEqual((await akce(p, 'email')).map((u) => [u.text, u.detail, u.created_by]), [[
      '2 e-maily pletařkám neodešly: Upřesnění zakázky',
      { akce: 'email', druh: 'upresneni', pletarka_ids: [pl.c.id, y.id], chyby: 2 }, autor,
    ]]);
    await sql`UPDATE poptavky_pletarky SET stav = 'odeslano' WHERE id = ${oX}`;
    assert.equal((await detail('x', oX)).noveOdpovedi, 1, 'v účtu upřesnění je i bez e-mailu');
  });

  test('všem jen bez vybrané: po výběru odpověď jen vybrané', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a', 'vybrana');
    await osloveni(p, 'b', 'nevybrana');
    const id = await dotaz(oA);
    assert.deepEqual(await odpovez(p, id, VSEM), { chyba: 'konflikt', duvod: 'vybrana' });
    assert.deepEqual([(await otazkaDb(id)).odpoved_at, (await spolecne(p)).length], [null, 0]);
    const v = await odpovez(p, id);
    assert.deepEqual([v.ok, v.email, v.ostatnim], [true, true, 0]);
  });

  test('odpověď všem počká na běžící rozeslání; oslovená později ji dostane se zadáním a nic nového nemá', async () => {
    const s = await eshop('pozdeji');
    for (const k of ['p1', 'p2']) await pletarka(s, k);
    const p = await poptavka(s);
    const o1 = await osloveni(p, 'p1');
    const id = await dotaz(o1);
    await pletarka(s, 'p3');
    const posta = postak();
    const volby = { now: NOW, rucne: true, uzivatelId: autor, posli: posta.posli, push: pushe().push, odstupMs: 0 };
    const behem = [];
    const v = await rozeslatNaPozadi(sql, p.id, {
      ...volby, cekej: async () => { behem.push(await odpovez(p, id, VSEM), (await otazkaDb(id)).odpoved_at, (await spolecne(p)).length); },
    });
    assert.deepEqual([v.vysledek, v.odeslano], ['rozeslano', 2]);
    assert.deepEqual(behem, [{ chyba: 'konflikt', duvod: 'bezi' }, null, 0], 'uprostřed rozesílání se nic neuloží');
    assert.ok(posta.odeslane.every((e) => !e.html.includes('Upřesnění zadání')));

    // Po rozeslání projde a dostanou ji i ty, kterým právě odešlo zadání.
    const odpoved = await odpovez(p, id, { ...VSEM, posli: posta.posli });
    assert.deepEqual([odpoved.ok, odpoved.ostatnim], [true, 2]);
    await odpoved.pozadi;

    // Čtvrtá se zaregistrovala až potom: upřesnění má v zadání a v účtu není nové.
    const p4 = await pletarka(s, 'p4');
    const pozdni = postak();
    assert.equal((await rozeslatPoptavku(sql, p.id, { ...volby, posli: pozdni.posli, ...rychle })).odeslano, 1);
    assert.deepEqual(pozdni.komu(), [p4.email]);
    const { html } = pozdni.odeslane[0];
    assert.ok(html.includes('Upřesnění zadání') && html.includes('Dlouhý, 62 cm.'), 'upřesnění v e-mailu se zadáním');
    const [{ id: o4 }] = await sql`SELECT id FROM poptavky_pletarky WHERE poptavka_id = ${p.id} AND pletarka_id = ${p4.id}`;
    const d = await detail('p4', o4);
    assert.deepEqual([d.noveOdpovedi, d.otazky.map((t) => [t.vlastni, t.nova])], [0, [[false, false]]]);
    assert.equal(await kVyrizeni('p4'), 1, 'čeká na ni jen odpověď na zadání');
    assert.equal(await kVyrizeni('p1'), 1, 'odpověď na její dotaz');
  });

  test('odpověď všem, když poptávku rozesílá jiný proces: upřesnění je v zadání, a komu už odešlo, dostane ho zvlášť', async () => {
    const s = await eshop('replika');
    for (const k of ['r1', 'r2', 'r3', 'r4']) await pletarka(s, k);
    // rozeslatPoptavku() přímo: rozesilaSe() o něm neví, stejně jako o průchodu v jiném procesu.
    const volby = { now: NOW, rucne: true, uzivatelId: autor, push: pushe().push, odstupMs: 0 };
    const poctyNovych = async (p) => (await zakazkyProApi(sql, await profil('r2'), s.id)).filter((z) => z.cislo === p.cislo).map((z) => z.noveOdpovedi);

    // Zadání je připravené a první pletařka čeká na zámek, který má odpověď: nová i po zrušené poptávce.
    for (const zrusena of [false, true]) {
      const p = await poptavka(s);
      const id = await dotaz(await osloveni(p, 'r1'));
      for (const k of ['r3', 'r4']) await osloveni(p, k, 'odmitla');
      if (zrusena) await osloveni(p, 'r2', 'zrusena');
      const posta = postak();
      const [odpoved, v] = await soubeh(zamekPoptavky(p), [
        (db) => odpovez(p, id, VSEM, db),
        (db) => rozeslatPoptavku(db, p.id, { ...volby, posli: posta.posli, cekej: async () => {} }),
      ]);
      assert.deepEqual([odpoved.ok, odpoved.ostatnim, v.odeslano, posta.komu()], [true, 0, 1, [pl.r2.email]]);
      assert.ok(posta.odeslane[0].html.includes('Upřesnění zadání') && posta.odeslane[0].html.includes('Dlouhý, 62 cm.'), `upřesnění v zadání, zrušená: ${zrusena}`);
      assert.deepEqual(await poctyNovych(p), [0], 'co přišlo v zadání, není nové');
    }

    // Odpověď přijde mezi dvěma e-maily se zadáním.
    const p = await poptavka(s);
    const id = await dotaz(await osloveni(p, 'r1'));
    const posta = postak();
    let odpoved = null;
    const v = await rozeslatPoptavku(sql, p.id, {
      ...volby, posli: posta.posli, cekej: async () => { odpoved ??= await odpovez(p, id, { ...VSEM, posli: posta.posli }); },
    });
    await odpoved.pozadi;
    assert.deepEqual([v.odeslano, odpoved.ostatnim], [3, 1]);
    const dostala = (klic) => posta.odeslane.filter((e) => e.to === pl[klic].email).map((e) => [e.subject.split(':')[0], e.html.includes('Dlouhý, 62 cm.')]);
    assert.deepEqual(['r2', 'r3', 'r4'].map(dostala), [
      [['Nová zakázka k upletení', false], ['Upřesnění zakázky', true]], [['Nová zakázka k upletení', true]], [['Nová zakázka k upletení', true]],
    ]);
    assert.deepEqual(await poctyNovych(p), [1]);
  });

  // ── Dotaz zákazníkovi ────────────────────────────────────────

  test('dotaz zákazníkovi: e-mail s kopií obchodu, historie bez textu a delší uchování; podruhé nic', async () => {
    const p = await poptavka();
    await sql`UPDATE poptavky SET smazat_po = ${prazskeDatum(NOW)} WHERE id = ${p.id}`;
    const id = await dotaz(await osloveni(p, 'a'));
    const posta = postakZakaznikovi();
    const { log, zapsano } = logovac();
    const text = 'Dobrý den, paní Nováková, jak dlouhý chcete rukáv?';

    const v = await zeptejSe(p, id, { text: ` ${text} `, posli: posta.posli, now: NOW, log });
    assert.deepEqual(v, { ok: true, bezeZmeny: false }, 'oslovení zákazníka jménem projde bez potvrzení');
    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.subject, e.bcc, e.replyTo, e.from]), [[
      ZAKAZNIK.email, `Dotaz k vaší poptávce ${p.cislo}`, `obchod-${r}@pletarky-test.cz`, `obchod-${r}@pletarky-test.cz`,
      `Dílna ${r} <dilna-${r}@pletarky-test.cz>`,
    ]]);
    assert.ok(posta.odeslane[0].html.includes(text) && !/pletař/i.test(posta.odeslane[0].html));
    const t = await otazkaDb(id);
    assert.deepEqual([t.zakaznikovi_text, t.zakaznikovi_poslal, t.zakaznikovi_at instanceof Date, t.odpoved_at], [text, autor, true, null]);
    assert.deepEqual((await akce(p, 'dotaz-zakaznikovi')).map((x) => [x.text, x.detail, x.created_by]),
      [['Dotaz odeslán zákazníkovi', { akce: 'dotaz-zakaznikovi', pletarka_ids: [pl.a.id], otazka: id }, autor]]);
    const [q] = await sql`SELECT smazat_po, modified_by FROM poptavky WHERE id = ${p.id}`;
    const { uchovani_mesicu: mesicu } = await nastaveniPoptavek(sql, shop.b.id);
    assert.ok(jenDatum(q.smazat_po) >= pridejDny(prazskeDatum(NOW), mesicu * 28), 'lhůta uchování se posunula');
    assert.equal(q.modified_by, autor);
    assert.ok(!/rukáv|Nov|@/.test(JSON.stringify([zapsano, await akce(p, 'dotaz-zakaznikovi')])), 'v logu ani historii není text');

    assert.deepEqual(await zeptejSe(p, id, { text, posli: posta.posli }), { ok: true, bezeZmeny: true });
    assert.deepEqual(await zeptejSe(p, id, { text: 'Jiný dotaz', posli: posta.posli }),
      { chyba: 'uz-predano', kdy: t.zakaznikovi_at.toISOString(), text });
    assert.equal(posta.odeslane.length, 1);
    assert.equal((await odpovez(p, id)).ok, true, 'odpověď zákazníka pak jde předat pletařce');
    assert.deepEqual(await zeptejSe(p, id, { text, posli: posta.posli }), { ok: true, bezeZmeny: true });
  });

  test('dotaz zákazníkovi se neodešle a nic se neuloží: kontakt pletařky, bez e-mailu, bez značky, výpadek', async () => {
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 'a'));
    const posta = postakZakaznikovi();
    const zkus = (over) => zeptejSe(p, id, { posli: posta.posli, ...over });

    assert.deepEqual(await zkus({ text: '' }), { chyba: 'neplatna-data', chyby: { text: 'povinne' } });
    assert.deepEqual(await zkus({ text: 'x'.repeat(MAX_OTAZKA + 1) }), { chyba: 'neplatna-data', chyby: { text: 'dlouhe' } });
    assert.deepEqual(await zeptejSe(await poptavka(), id), { chyba: 'nenalezeno' }, 'dotaz z jiné poptávky');
    for (const potvrzeno of [false, true]) {
      assert.deepEqual(await zkus({ text: 'Zavolejte na 608 555 444', potvrzeno }), { chyba: 'kontakt', pole: ['text'] });
      assert.deepEqual(await zkus({ text: `Pište na ${pl.a.email.toUpperCase()}`, potvrzeno }), { chyba: 'kontakt', pole: ['text'] });
    }
    const jmeno = await zkus({ text: 'Paní Tichá se ptá na rukáv.' });
    assert.deepEqual([jmeno.chyba, jmeno.nalezy, jmeno.navrh],
      ['zkontrolujte', [{ pole: 'text', druh: 'udaj', text: 'Tichá' }], { text: 'Paní … se ptá na rukáv.' }]);
    assert.equal((await zkus({ znacka: async () => ({ duvod: 'znacka', chybi: ['email_reply_to'] }) })).chyba, 'znacka');

    const { log, zapsano } = logovac();
    assert.deepEqual(await zkus({ posli: postakZakaznikovi({ selze: true }).posli, log }), { chyba: 'email' });
    assert.ok(zapsano.length === 1 && !JSON.stringify(zapsano).includes('@'), 'do logu bez adresy');
    for (const email of ['', 'a@pletarky-test.cz, b@pletarky-test.cz', 'a@pletarky-test.cz;b', 'nesmysl']) {
      await sql`UPDATE poptavky SET email = ${email} WHERE id = ${p.id}`;
      assert.deepEqual(await zkus(), { chyba: 'bez-emailu' }, email);
    }
    await sql`UPDATE poptavky SET email = ${ZAKAZNIK.email} WHERE id = ${p.id}`;
    let t = await otazkaDb(id);
    assert.deepEqual([t.zakaznikovi_text, t.zakaznikovi_at, t.zakaznikovi_poslal], ['', null, null]);
    assert.equal((await akce(p, 'dotaz-zakaznikovi')).length, 0);
    assert.equal(posta.odeslane.length, 0);

    // Zodpovězený a mimo hru.
    await odpovez(p, id);
    t = await otazkaDb(id);
    assert.deepEqual(await zkus(), { chyba: 'uz-odpovezeno', kdo: 'Olga Obsluhová', kdy: t.odpoved_at.toISOString(), odpoved: 'Dlouhý, 62 cm.', iOstatnim: false });
    const q = await poptavka(shop.b, { jazyk: 'en' });
    const druhy = await dotaz(await osloveni(q, 'a'));
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${q.id}`;
    assert.deepEqual(await zeptejSe(q, druhy, { posli: posta.posli }), { chyba: 'konflikt', duvod: 'uzavrena' });
    await sql`UPDATE poptavky SET stav = 'nova', jazyk = 'en' WHERE id = ${q.id}`;
    assert.equal((await zeptejSe(q, druhy, { posli: posta.posli })).ok, true);
    assert.equal(posta.odeslane[0].subject, `A question about your request ${q.cislo}`, 'jazyk poptávky');
  });

  // ── Účet pletařky ────────────────────────────────────────────

  test('účet: dotazy podle času, dvě pletařky se navzájem nevidí, zobrazené odpovědi už nejsou nové', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const prvni = await dotaz(oA, 'První od A');
    const odB = await dotaz(oB, 'Tajný dotaz B');
    const druhy = await dotaz(oA, 'Druhý od A, moje cena je 1 500 Kč');
    let a = await detail('a', oA);
    assert.deepEqual(a.otazky.map((t) => [t.id, t.text, t.odpoved, t.odpovezeno, t.nova]),
      [[prvni, 'První od A', null, null, false], [druhy, 'Druhý od A, moje cena je 1 500 Kč', null, null, false]]);
    assert.deepEqual([a.cekaNaDilnu, a.noveOdpovedi, a.lzeSePtat], [true, 0, true]);
    assert.ok(!JSON.stringify(await detail('b', oB)).includes('od A') && !JSON.stringify(a).includes('Tajný'));

    await odpovez(p, prvni);
    await odpovez(p, odB, { odpoved: 'Jen pro B' });
    a = await detail('a', oA);
    assert.deepEqual([a.cekaNaDilnu, a.noveOdpovedi, a.otazky.map((t) => t.nova)], [true, 1, [true, false]], 'druhý dotaz pořád čeká');

    // Zobrazené: jen vpřed, nejvýš na teď a přesně podle času odpovědi.
    const videno = async (co, o = oA, klic = 'a') => videnoZApi(sql, await profil(klic), shop.b.id, o, { do: co });
    const kdy = a.otazky[0].odpovezeno;
    assert.deepEqual(await videno(new Date(Date.parse(kdy) - 1).toISOString()), { ok: true });
    assert.equal((await detail('a', oA)).noveOdpovedi, 1, 'milisekundu před odpovědí ještě nová');
    assert.deepEqual(await videno(kdy), { ok: true });
    assert.equal((await detail('a', oA)).noveOdpovedi, 0);
    assert.deepEqual(await videno('2020-01-01T00:00:00Z'), { ok: true });
    assert.equal((await radek(oA)).otazky_videno_at.toISOString(), kdy, 'zpátky se neposune');
    assert.deepEqual(await videno('2999-01-01T00:00:00+01:00'), { ok: true });
    assert.ok((await radek(oA)).otazky_videno_at <= new Date(), 'nejvýš na teď');
    // Čas odpovědi je na celé milisekundy, „teď“ z databáze na mikrosekundy: ať nepadnou do téže milisekundy.
    await new Promise((res) => setTimeout(res, 5));
    await odpovez(p, druhy);
    a = await detail('a', oA);
    assert.deepEqual([a.cekaNaDilnu, a.noveOdpovedi, a.otazky.map((t) => t.nova)], [false, 1, [false, true]], 'pozdější odpověď je zase nová');

    for (const vadny of [undefined, null, '', 'včera', 1767000000000, '2026-12-27', '2026-02-30T10:00:00Z', '2026-12-27T25:00:00Z', '0000-01-01T00:00:00Z', '2026-12-27 10:00:00']) {
      assert.deepEqual(await videno(vadny), { chyba: 'neplatna-data', chyby: { do: 'neplatne' } }, String(vadny));
    }
    assert.deepEqual(await videnoZApi(sql, await profil('a'), shop.b.id, oA, null), { chyba: 'neplatna-data', chyby: { do: 'neplatne' } });
    assert.deepEqual(await videno(kdy, oB), { chyba: 'nenalezeno' }, 'cizí');
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oB}`;
    assert.deepEqual(await videno(kdy), { chyba: 'nenalezeno' }, 'zúžená');
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
    assert.equal((await detail('b', oB)).lzeSePtat, false);
    assert.deepEqual(await videno((await detail('b', oB)).otazky[0].odpovezeno, oB, 'b'), { ok: true }, 'i u hotové');
    assert.equal((await detail('b', oB)).noveOdpovedi, 0);
  });

  test('dotaz zapsaný obsluhou: jméno zákazníka není v účtu ani v e-mailu pletařce', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const text = 'Ptala se, jestli paní Jana Nováková (tel. 777 123 456) chce dlouhý rukáv.';
    const id = await dotaz(o, text, { zapsal: autor });
    assert.equal((await otazkaDb(id)).text, text, 'na kartě zůstane původní znění');
    const posta = postak();
    assert.equal((await odpovez(p, id, { posli: posta.posli })).email, true);
    const d = await detail('a', o);
    assert.deepEqual([d.otazky[0].vlastni, d.otazky[0].zapsalaDilna], [true, true]);
    assert.ok(d.otazky[0].text.startsWith('Ptala se, jestli paní …') && d.otazky[0].text.includes('dlouhý rukáv'), d.otazky[0].text);
    bezZakaznika(d, 'detail');
    bezZakaznika(posta.odeslane[0].html, 'e-mail');
    assert.ok(posta.odeslane[0].html.includes('dlouhý rukáv'));
  });

  test('dotaz přes jádro API: vrací detail, opakování po rozhodnutí zúžený', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const telo = { externiId: noveId(), text: 'Jaký límec?' };
    const poslat = async (o, t = telo) => otazkaZApi(sql, await profil('a'), shop.b.id, o, t, { push: pushe().push });
    let v = await poslat(oA);
    assert.deepEqual([v.ok, v.nova, v.zakazka.id, v.zakazka.otazky.map((t) => t.text)], [true, true, oA, ['Jaký límec?']]);
    v = await poslat(oA);
    assert.deepEqual([v.ok, v.nova, v.zakazka.otazky.length], [true, false, 1]);
    assert.deepEqual(await poslat(oB), { chyba: 'nenalezeno' });
    assert.deepEqual(await poslat(oA, 'text'), { chyba: 'neplatna-data', chyby: { text: 'povinne', externiId: 'povinne' } });
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oB}`;
    v = await poslat(oA);
    assert.deepEqual([v.ok, v.nova, v.zakazka], [true, false, {
      id: oA, cislo: p.cislo, coUplest: 'Svetr', stavRozeslani: 'odeslano', rozhodnuto: true, krok: null, nabidkaPlatiDo: null, jeZavazna: false,
      podminky: { verze: null, potvrzeno: null, prohlaseni: false, prohlaseniDo: null, bezIco: false, platceDph: false }, lzeProdlouzit: false, zavazna: null, odmenaStav: null,
    }]);
  });

  test('vlastní zpráva s částkou přežije změnu termínu a odeslání beze změny nepošle push', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    const { push, volani } = pushe();
    const odpovedz = async (telo) => odpovedZApi(sql, await profil('a'), shop.b.id, o, telo, { now: NOW, push });
    const zprava = 'Za 1 500 Kč to zvládnu, volejte 608 555 444.\nPaní Nováková mě zná.';
    let { zakazka } = await odpovedz({ zajem: true, cena: 1500, termin: TERMIN, zprava });
    assert.deepEqual([zakazka.odpoved.zprava, zakazka.odpoved.zapsalaDilna], [zprava, false], 'vrací se v původním znění');

    // Web předvyplní, co dostal, a pletařka změní jen termín.
    const termin = pridejDny(TERMIN, 7);
    ({ zakazka } = await odpovedz({ ...zakazka.odpoved, termin }));
    assert.deepEqual([zakazka.odpoved.zprava, zakazka.odpoved.termin], [zprava, termin]);
    assert.equal(volani.length, 2);
    assert.equal((await odpovedz({ ...zakazka.odpoved })).ok, true);
    assert.equal(volani.length, 2, 'beze změny nikomu nic nechodí');

    // Zapsala ji obsluha: vyčištěná jako zadání. Stejná odpověď zůstává odpovědí z účtu.
    const zapis = (data) => zapsatOdpoved(sql, { osloveniId: o, zajem: true, cena: 1500, termin, zprava, zapsal: autor, now: NOW, push, ...data });
    assert.equal((await zapis()).bezeZmeny, true);
    assert.deepEqual([(await detail('a', o)).odpoved.zprava, (await detail('a', o)).odpoved.zapsalaDilna], [zprava, false]);
    assert.equal((await zapis({ cena: 1600 })).bezeZmeny, false);
    const d = await detail('a', o);
    assert.equal(d.odpoved.zapsalaDilna, true);
    assert.equal(d.odpoved.zprava, 'Za … to zvládnu, volejte ….\nPaní … mě zná.');
  });

  // ── Počet zakázek k vyřízení ─────────────────────────────────

  test('k vyřízení: dotaz se nepočítá, odpověď ano, po výběru jiné a po Nespolupracuje nic', async () => {
    const x = await pletarka(shop.b, 'k');
    assert.equal(await kVyrizeni('k'), 0);
    const p = await poptavka();
    const o = await osloveni(p, 'k');
    const oB = await osloveni(p, 'b');
    assert.equal(await kVyrizeni('k'), 1, 'má odpovědět');
    const id = await dotaz(o);
    assert.equal(await kVyrizeni('k'), 0, 'teď je na tahu Dílna');
    await odpovez(p, id);
    assert.equal(await kVyrizeni('k'), 1, 'nová odpověď a pořád má odpovědět: jedna zakázka jednou');
    await videnoZApi(sql, await profil('k'), shop.b.id, o, { do: new Date().toISOString() });
    assert.equal(await kVyrizeni('k'), 1, 'viděla, ale ještě neodpověděla');
    await zapsatOdpoved(sql, { osloveniId: o, zajem: true, cena: 1500, termin: TERMIN, now: NOW, push: pushe().push });
    assert.equal(await kVyrizeni('k'), 0);
    await odpovez(p, await dotaz(oB), VSEM);
    assert.equal(await kVyrizeni('k'), 1, 'nové upřesnění pro všechny');
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oB}`;
    assert.equal(await kVyrizeni('k'), 0, 'vybraná je jiná: zúžená zakázka se nepočítá');

    // Odmítnutá pletařka, které obsluha nastavila Nespolupracuje, a pak přijde upřesnění.
    const q = await poptavka();
    await osloveni(q, 'k', 'odmitla');
    const qB = await osloveni(q, 'b');
    await nastavStav(sql, x.id, 'nespolupracuje');
    await odpovez(q, await dotaz(qB), VSEM);
    assert.equal(await kVyrizeni('k'), 0);
  });

  test('k vyřízení i nové odpovědi sedí se seznamem a detailem pro všechny kombinace stavů', () => vTransakci(async (tx) => {
    const znak = `vyr${Date.now().toString(36)}`;
    const shopId = await novyEshop(tx, znak);
    await tx`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shopId}, TRUE)`;
    const min = (m) => new Date(Date.UTC(2026, 11, 20, 10, m));
    const profily = {
      ano: { stav: 'spolupracuje', email_overen_at: new Date() },
      neoverena: { stav: 'spolupracuje', email_overen_at: null },
      ne: { stav: 'nespolupracuje', email_overen_at: new Date() },
    };
    const kontakt = (klic) => `${znak}${klic}`;
    for (const [klic, sloupce] of Object.entries({ ...profily, jina: profily.ano })) {
      await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt(klic)}, ${`${kontakt(klic)}@pletarky-test.cz`})`;
      await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt(klic)}, ${shopId}, TRUE)`;
      await tx`INSERT INTO pletarky ${tx({ id: `${kontakt(klic)}p`, contact_id: kontakt(klic), shop_id: shopId, smazat_po: '2028-12-27', zdroj: 'obsluha', ...sloupce })}`;
    }
    // [vlastní dotaz (null = není), společné upřesnění, co viděla]; zadání odešlo v 10:10.
    const DOTAZY = [
      [null, null, null], ['ceka', null, null], [min(20), null, null], [min(20), null, min(20)], [min(20), null, min(19)],
      [null, min(20), null], [null, min(5), null], [null, min(20), min(20)], ['ceka', min(20), null], [min(20), 'z dotazu', null],
    ];
    const kombinace = [];
    for (const klic of Object.keys(profily)) for (const [stav] of STAVY_OSLOVENI) for (const stavPoptavky of ['nova', 'objednana', 'hotova', 'zrusena']) for (const jina of [false, true]) for (const dotazy of DOTAZY) {
      if (!(jina && stav === 'vybrana')) kombinace.push({ id: `${znak}q${kombinace.length}`, klic, stav, stavPoptavky, jina, dotazy });
    }
    // Průběh zakázky vybrané: kroky, ve kterých je na tahu ona, a k nim nová odpověď Dílny (počítá se jednou).
    const PRUBEH = { platnost: { plati_do: '2026-01-05' }, termin: { termin: '2026-01-05' }, doplnit: { doplnit_text: 'Zašít konce.' }, poslat: { zasilka_cislo: 'Z1234567890' } };
    for (const klic of Object.keys(profily)) for (const stavPoptavky of ['nova', 'prize_odeslana', 'poslat_zakaznikovi', 'hotova', 'zrusena']) for (const prubeh of Object.values(PRUBEH)) for (const dotazy of [DOTAZY[0], DOTAZY[2]]) {
      kombinace.push({ id: `${znak}q${kombinace.length}`, klic, stav: 'vybrana', stavPoptavky, jina: false, dotazy, prubeh });
    }
    await tx`INSERT INTO poptavky ${tx(kombinace.map((k) => ({ id: k.id, cislo: `T${k.id}`, shop_id: shopId, stav: k.stavPoptavky })))}`;
    const oslovene = await tx`INSERT INTO poptavky_pletarky ${tx(kombinace.map((k) => ({
      poptavka_id: k.id, pletarka_id: `${kontakt(k.klic)}p`, stav: k.stav, odeslano_at: k.stav === 'chyba' ? null : min(10),
      odpoved_at: ['nabidla', 'odmitla', 'vybrana'].includes(k.stav) ? min(12) : null, otazky_videno_at: k.dotazy[2],
      plati_do: null, termin: null, doplnit_text: '', zasilka_cislo: '', ...k.prubeh,
    })))} RETURNING id, poptavka_id`;
    const podle = new Map(oslovene.map((o) => [o.poptavka_id, o.id]));
    await tx`INSERT INTO poptavky_pletarky ${tx(kombinace.filter((k) => k.jina).map((k) => ({
      poptavka_id: k.id, pletarka_id: `${kontakt('jina')}p`, stav: 'vybrana', odeslano_at: min(10),
    })))}`;
    for (const k of kombinace) {
      const [vlastni, upresneni] = k.dotazy;
      let spolecna = null;
      if (upresneni) {
        [spolecna] = await tx`INSERT INTO poptavky_otazky ${tx({ poptavka_id: k.id, text: 'D', odpoved: 'O', odpoved_at: upresneni === 'z dotazu' ? vlastni : upresneni })} RETURNING id`;
      }
      if (vlastni) {
        await tx`INSERT INTO poptavky_otazky ${tx({
          poptavka_id: k.id, osloveni_id: podle.get(k.id), text: 'D', z_uctu: true,
          ...(vlastni === 'ceka' ? {} : { odpoved: 'O', odpoved_at: vlastni }), spolecna_id: upresneni === 'z dotazu' ? spolecna.id : null,
        })}`;
      }
    }

    const pocty = {};
    for (const klic of Object.keys(profily)) {
      const p = await pletarkaProEshop(tx, shopId, kontakt(klic));
      const seznam = await zakazkyProApi(tx, p, shopId);
      const { kVyrizeni: n } = await poctyZakazek(tx, p.id);
      assert.equal(n, zeSeznamu(seznam), klic);
      pocty[klic] = n;
      for (const z of seznam) {
        const d = await zakazkaDetailProApi(tx, p, shopId, z.id);
        assert.deepEqual(d, { ...d, ...z }, 'seznam a detail se neliší');
        if (!d.otazky) {
          assert.deepEqual(Object.keys(d).filter((k) => !(k in z)).sort(), ['lzeProdlouzit', 'odmenaStav', 'podminky', 'zavazna'], 'zúžená ani v detailu zadání nemá');
          continue;
        }
        assert.equal(d.otazky.filter((t) => t.nova).length, z.noveOdpovedi, `nové odpovědi ${z.cislo}`);
        assert.equal(d.otazky.some((t) => t.vlastni && t.odpoved === null), z.cekaNaDilnu, `čeká na Dílnu ${z.cislo}`);
      }
    }
    assert.ok(pocty.ano > pocty.neoverena && pocty.neoverena > 0 && pocty.neoverena === pocty.ne,
      `bez plného přístupu jen rozpracovaná vybraná: ${JSON.stringify(pocty)}`);
    const kroky = new Set((await zakazkyProApi(tx, await pletarkaProEshop(tx, shopId, kontakt('ne')), shopId)).map((z) => z.krok));
    assert.deepEqual(Object.keys(PRUBEH).filter((k) => !kroky.has(k)), [], 'všechny kroky v seznamu byly');
  }));

  // ── Zastaralá karta, výběr s odkazem do účtu ─────────────────

  test('zastaralá karta: výběr ani zápis odpovědi neprojde, když pletařka odpověď mezitím změnila', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b');
    const posta = postak();
    const zapis = (o, data) => zapsatOdpoved(sql, { osloveniId: o, termin: TERMIN, zajem: true, now: NOW, push: pushe().push, ...data });
    const vyber = (videnaOdpoved) => vybratPletarku(sql, { osloveniId: oA, poptavkaId: p.id, videnaOdpoved, uzivatelId: autor, posli: posta.posli, ...rychle });
    const ZMENENA = { chyba: 'konflikt', duvod: 'zmenena' };

    // Karta ukazovala „bez odpovědi“, mezitím přišla nabídka.
    const { osloveni: prvni } = await zapis(oA, { cena: 1500 });
    assert.deepEqual(await vyber(''), ZMENENA);
    assert.deepEqual(await zapis(oA, { cena: 900, zapsal: autor, videnaOdpoved: '' }), ZMENENA);
    // Karta ukazovala první nabídku, mezitím ji změnila.
    const { osloveni: druha } = await zapis(oA, { cena: 1800 });
    const stare = prvni.odpoved_at.toISOString();
    assert.deepEqual(await vyber(stare), ZMENENA);
    assert.deepEqual(await zapis(oA, { cena: 900, zapsal: autor, videnaOdpoved: stare }), ZMENENA);
    for (const vadna of ['nesmysl', '2026-13-40', 'null']) assert.deepEqual(await vyber(vadna), ZMENENA, vadna);
    let x = await radek(oA);
    assert.deepEqual([x.stav, x.cena_prace, x.zapsal, posta.odeslane.length], ['nabidla', 1800, null, 0], 'nic se nezměnilo ani neodešlo');
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: oB, videnaOdpoved: stare, uzivatelId: autor, posli: posta.posli, ...rychle }), ZMENENA,
      'karta ukazovala odpověď, která už není');

    // Dvojklik na Zapsat: druhý nese pořád čas z karty, ale zapsal by totéž.
    const videna = druha.odpoved_at.toISOString();
    const zapsana = await zapis(oA, { cena: 1700, zapsal: autor, videnaOdpoved: videna });
    assert.deepEqual([zapsana.ok, zapsana.bezeZmeny], [true, false]);
    assert.deepEqual([(await zapis(oA, { cena: 1700, zapsal: autor, videnaOdpoved: videna })).bezeZmeny], [true]);

    // Aktuální karta projde; bez pole (stránka otevřená přes nasazení) jako dosud.
    x = await radek(oA);
    assert.equal((await vyber(x.odpoved_at.toISOString())).ok, true);
    assert.deepEqual(await vyber(''), { chyba: 'konflikt', duvod: 'vybrana' }, 'po výběru řekne, že je vybráno');
    const q = await poptavka();
    const bezPole = await osloveni(q, 'a', 'nabidla');
    assert.equal((await vybratPletarku(sql, { osloveniId: bezPole, uzivatelId: autor, posli: posta.posli, ...rychle })).ok, true);
    const w = await poptavka();
    const bezOdpovedi = await osloveni(w, 'a');
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: bezOdpovedi, videnaOdpoved: '', uzivatelId: autor, posli: posta.posli, ...rychle }),
      { chyba: 'konflikt', duvod: 'bez-nabidky' }, 'bez ceny a termínu se nevybírá');
    assert.equal((await radek(bezOdpovedi)).stav, 'odeslano');
    // Odmítla mezitím: řekne, že se odpověď změnila, ne že je oslovení uzavřené.
    const z = await poptavka();
    const odmitla = await osloveni(z, 'a', 'nabidla');
    const kdy = (await radek(odmitla)).odpoved_at.toISOString();
    await zapis(odmitla, { zajem: false });
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: odmitla, videnaOdpoved: kdy, posli: posta.posli, ...rychle }), ZMENENA);
    assert.deepEqual(await vybratPletarku(sql, { osloveniId: odmitla, posli: posta.posli, ...rychle }), { chyba: 'konflikt', duvod: 'bez-nabidky' });
  });

  test('e-shop s odkazem do účtu: zadání, odpověď i výběr mají tlačítko, vybraná „Vybrali jsme vás“ s upřesněním', async () => {
    const p = await poptavka(shop.odkaz);
    const posta = postak();
    const v = await rozeslatPoptavku(sql, p.id, { now: NOW, rucne: true, uzivatelId: autor, posli: posta.posli, push: pushe().push, ...rychle });
    assert.equal(v.odeslano, 2);
    for (const e of posta.odeslane) assert.ok(e.html.includes(`href="${ODKAZ}"`) && e.html.includes('Otevřít moje zakázky'), 'bez lomítka na konci');
    const o = {};
    for (const x of await sql`SELECT id, pletarka_id FROM poptavky_pletarky WHERE poptavka_id = ${p.id}`) {
      o[x.pletarka_id === pl.o1.id ? 'o1' : 'o2'] = Number(x.id);
    }
    posta.odeslane.length = 0;
    const odpoved = await odpovez(p, await dotaz(o.o1), { ...VSEM, posli: posta.posli });
    await odpoved.pozadi;
    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.html.includes(`href="${ODKAZ}/${o.o1}"`), e.html.includes(`href="${ODKAZ}/${o.o2}"`)]),
      [[pl.o1.email, true, false], [pl.o2.email, false, true]], 'každé na její zakázku');

    assert.equal((await zapsatOdpoved(sql, { osloveniId: o.o1, zajem: true, cena: 1500, termin: TERMIN, now: NOW, push: pushe().push })).ok, true);
    posta.odeslane.length = 0;
    assert.equal((await vybratPletarku(sql, { osloveniId: o.o1, uzivatelId: autor, posli: posta.posli, ...rychle })).ok, true);
    const [vybrana, nevybrana] = posta.odeslane;
    assert.equal(vybrana.subject, `Vybrali jsme vás: Svetr (${p.cislo})`);
    assert.ok(vybrana.html.includes(`href="${ODKAZ}/${o.o1}"`) && vybrana.html.includes('Upřesnění zadání') && vybrana.html.includes('Dlouhý, 62 cm.'));
    assert.ok(!vybrana.html.includes('Zakázka je vaše'));
    assert.deepEqual([nevybrana.subject, nevybrana.html.includes(ODKAZ)], [`Zakázku jsme zadali jinde: Svetr (${p.cislo})`, false]);

  });

  test('e-shop bez odkazu: vybraná má upřesnění v e-mailu, i když zakázku nejdřív odmítla a zvlášť ho nedostala', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b', 'odmitla');
    const posta = postak();
    const odpoved = await odpovez(p, await dotaz(oA), { ...VSEM, posli: posta.posli });
    await odpoved.pozadi;
    assert.deepEqual(posta.komu(), [pl.a.email], 'odmítnuté upřesnění nechodí');

    assert.equal((await zapsatOdpoved(sql, { osloveniId: oB, zajem: true, cena: 1500, termin: TERMIN, zapsal: autor, now: NOW, push: pushe().push })).ok, true);
    posta.odeslane.length = 0;
    assert.equal((await vybratPletarku(sql, { osloveniId: oB, uzivatelId: autor, posli: posta.posli, ...rychle })).ok, true);
    const [vybrana, nevybrana] = posta.odeslane;
    assert.deepEqual([vybrana.to, vybrana.subject], [pl.b.email, `Zakázka je vaše: Svetr (${p.cislo})`]);
    assert.ok(vybrana.html.includes('Upřesnění zadání') && vybrana.html.includes('Dlouhý, 62 cm.'), 'upřesnění v zadání');
    assert.ok(!vybrana.html.includes('Otevřít zakázku'));
    assert.deepEqual([nevybrana.to, nevybrana.html.includes('62 cm')], [pl.a.email, false]);
  });

  // ── Karta poptávky ───────────────────────────────────────────

  test('karta poptávky: co čeká, kdo zapsal a odpověděl, návrhy znění bez cizích údajů, společná upřesnění', async () => {
    const p = await poptavka();
    const oA = await osloveni(p, 'a');
    const oB = await osloveni(p, 'b', 'nabidla');
    const oC = await osloveni(p, 'c', 'odmitla');
    assert.deepEqual(await kartaOtazek(sql, p.id), { ceka: 0, veHre: [oA, oB, oC], otazky: [], spolecne: [] });
    assert.deepEqual(await kartaOtazek(sql, 'neni'), { ceka: 0, veHre: [], otazky: [], spolecne: [] });

    const text = 'Tady Božena Tichá, 608 555 444. Chce paní Nováková 110/116/122? Viz IG: bozena_plete.';
    const cekajici = await dotaz(oA, text);
    const zapsany = await dotaz(oB, 'Volala kvůli límci.', { zapsal: autor });
    await zeptejSe(p, cekajici, { text: 'Jaká velikost?' });
    await odpovez(p, zapsany, { ...VSEM, odpoved: 'Límec stojáček.', textOstatnim: 'Jaký límec?' });
    const k = await kartaOtazek(sql, p.id);
    assert.equal(k.ceka, 1);
    assert.equal(k.otazky.length, 2);
    const [prvni, druhy] = k.otazky;
    assert.deepEqual({ ...prvni, polozena_at: null, zakaznikovi_at: null }, {
      id: cekajici, osloveni_id: oA, pletarka_id: pl.a.id, jmeno: 'Božena Tichá', ve_hre: true, text, z_uctu: true, polozena_at: null, zapsal_jmeno: null,
      zakaznikovi_text: 'Jaká velikost?', zakaznikovi_at: null, zakaznikovi_jmeno: 'Olga Obsluhová', odpoved: '', odpoved_at: null, odpovedel_jmeno: null,
      i_ostatnim: false, lze_vsem: true, ostatnich: 1,
      navrh_ostatnim: 'Tady …, …. Chce paní …? Viz ….',
      navrh_zakaznikovi: 'Tady …, …. Chce paní Nováková …? Viz ….',
    });
    assert.ok(prvni.polozena_at instanceof Date && prvni.zakaznikovi_at instanceof Date);
    assert.deepEqual([druhy.id, druhy.jmeno, druhy.zapsal_jmeno, druhy.odpovedel_jmeno, druhy.i_ostatnim, druhy.odpoved, 'navrh_ostatnim' in druhy],
      [zapsany, 'Květa Modrá', 'Olga Obsluhová', 'Olga Obsluhová', true, 'Límec stojáček.', false], 'zodpovězený návrhy nemá');
    const [s] = await spolecne(p);
    assert.deepEqual(k.spolecne, [{ id: s.public_id, text: 'Jaký límec?', odpoved: 'Límec stojáček.', odpoved_at: s.odpoved_at, odpovedel_jmeno: 'Olga Obsluhová' }]);

    // Po výběru už nečeká nikdo jiný než vybraná a všem se neodpovídá.
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${oB}`;
    const naVybranou = await dotaz(oB);
    const po = await kartaOtazek(sql, p.id);
    assert.deepEqual([po.ceka, po.veHre, po.otazky.map((t) => [t.id, t.ve_hre, t.lze_vsem, t.ostatnich])],
      [1, [oB], [[cekajici, false, undefined, undefined], [zapsany, true, undefined, undefined], [naVybranou, true, false, 0]]]);
  });

  // ── Smazání profilu ──────────────────────────────────────────

  test('smazání profilu: v obou větvích nezůstane text dotazu ani zprávy, upřesnění pro všechny ano; historie bez jména', async () => {
    for (const vetev of ['cela', 'zaznam']) {
      const x = await pletarka(shop.b, `smaz${vetev}`, { jmeno: 'Mizející', prijmeni: 'Pletařka' });
      const TAJNE = `tajne-${vetev}-${r}`;
      const [nabidla, odpovezena, uzavrena, bezDotazu] = [await poptavka(), await poptavka(), await poptavka(), await poptavka()];
      const klic = `smaz${vetev}`;
      const o1 = await osloveni(nabidla, klic, 'nabidla', { zprava: `Zpráva ${TAJNE}` });
      const o2 = await osloveni(odpovezena, klic, 'odmitla', { zprava: `Nechci ${TAJNE}` });
      const o3 = await osloveni(uzavrena, klic, 'odeslano');
      await osloveni(bezDotazu, klic, 'odeslano');
      await dotaz(o1, `Dotaz ${TAJNE}`);
      await odpovez(odpovezena, await dotaz(o2, `Dotaz ${TAJNE}`), VSEM);
      await dotaz(o3, `Dotaz ${TAJNE}`);
      await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${uzavrena.id}`;
      if (vetev === 'zaznam') await nastavStav(sql, x.id, 'nespolupracuje', { uzivatelId: autor });

      // Z účtu maže pletařka (bez uživatele), záznam po Nespolupracuje obsluha.
      const uzivatelId = vetev === 'zaznam' ? autor : null;
      const v = await smazatPletarku(sql, x.id, { uzivatelId });
      const dotcena = (p, nabidka, dotazCeka) => ({ id: p.id, cislo: p.cislo, shop_id: shop.b.id, vyrizuje: null, nabidka, dotaz: dotazCeka, prize: false });
      assert.deepEqual(v, {
        ok: true, zachovanZaznam: vetev === 'zaznam', archivovano: false, priloh: 0,
        poptavky: [dotcena(nabidla, vetev === 'cela', true), dotcena(odpovezena, false, false), dotcena(bezDotazu, false, false)],
      }, 'jen otevřené poptávky');

      const zbylo = await sql`
        SELECT 'dotaz' AS kde FROM poptavky_otazky WHERE text LIKE ${`%${TAJNE}%`}
        UNION ALL SELECT 'zprava' FROM poptavky_pletarky WHERE zprava LIKE ${`%${TAJNE}%`}
        UNION ALL SELECT 'historie' FROM poptavky_udalosti WHERE text LIKE ${`%${TAJNE}%`} OR detail::text LIKE ${`%${TAJNE}%`}`;
      assert.deepEqual([...zbylo], [], vetev);
      assert.deepEqual((await spolecne(odpovezena)).map((s) => [s.text, s.odpoved]), [['Jak dlouhý má být rukáv?', 'Dlouhý, 62 cm.']]);
      const zustalo = await sql`SELECT stav, cena_prace, termin, zprava FROM poptavky_pletarky WHERE pletarka_id = ${x.id} ORDER BY id`;
      assert.deepEqual(zustalo.map((o) => [o.stav, o.cena_prace, jenDatum(o.termin), o.zprava]), vetev === 'cela' ? []
        : [['zrusena', 1500, TERMIN, ''], ['odmitla', null, null, ''], ['zrusena', null, null, ''], ['zrusena', null, null, '']]);

      const kdo = vetev === 'cela' ? 'Pletařka zrušila registraci' : 'Profil pletařky je smazaný';
      for (const q of v.poptavky) {
        assert.deepEqual((await akce(q, 'smazani-profilu')).map((u) => [u.text, u.detail, u.created_by]), [[
          `${kdo}, její oslovení už neplatí`, { akce: 'smazani-profilu', pletarka: x.id, nabidka: q.nabidka, dotaz: q.dotaz, prize: false }, uzivatelId,
        ]]);
        assert.ok(!JSON.stringify(await udalosti(q)).includes('Mizející'), 'v historii není jméno');
      }
      assert.equal((await akce(uzavrena, 'smazani-profilu')).length, 0);
      const { push, volani } = pushe();
      assert.equal(await pushZrusenaRegistrace(sql, v.poptavky, { push }), 1);
      assert.deepEqual(volani, [{
        poptavka: nabidla.id, body: 'Pletařka zrušila registraci, její nabídka nebo dotaz u zakázky už neplatí.', krome: null,
      }], 'jen kde zmizela nabídka nebo dotaz bez odpovědi');

      // Smazání záznamu po lhůtě: v historii už to jednou je.
      if (vetev === 'zaznam') {
        assert.deepEqual(await smazatPletarku(sql, x.id, { uplne: true, uzivatelId: autor }), { ok: true, zachovanZaznam: false, archivovano: false, priloh: 0, poptavky: [] });
        assert.equal((await akce(nabidla, 'smazani-profilu')).length, 1);
      }
    }
  });

  // ── Souběhy ──────────────────────────────────────────────────

  test('dvě různé odpovědi najednou: uloží se jen první a druhá se dozví jakou', async () => {
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 'a'));
    await osloveni(p, 'b');
    const posta = postak();
    const [a, b] = await soubeh(zamekPoptavky(p), [
      (s) => odpovez(p, id, { odpoved: 'Dlouhý.', posli: posta.posli }, s),
      (s) => odpovez(p, id, { ...VSEM, odpoved: 'Krátký.', posli: posta.posli }, s),
    ]);
    assert.equal(a.ok, true);
    assert.deepEqual([b.chyba, b.odpoved, b.kdo], ['uz-odpovezeno', 'Dlouhý.', 'Olga Obsluhová']);
    assert.deepEqual([(await otazkaDb(id)).odpoved, (await spolecne(p)).length, posta.komu()], ['Dlouhý.', 0, [pl.a.email]]);
  });

  test('dvojklik: dotaz, odpověď i dotaz zákazníkovi projdou jednou a druhý je úspěch beze změny', async () => {
    const p = await poptavka();
    const o = await osloveni(p, 'a');
    await osloveni(p, 'b');
    const externiId = noveId();
    const { push, volani } = pushe();
    const zapis = (s) => zapsatOtazku(s, { osloveniId: o, text: 'Jaký límec?', externiId, zUctu: true, push });
    const dotazy = await soubeh(zamekPoptavky(p), [zapis, zapis]);
    assert.deepEqual(dotazy.map((v) => [v.ok, v.nova]), [[true, true], [true, false]]);
    assert.equal(dotazy[0].otazkaId, dotazy[1].otazkaId);
    assert.deepEqual([await pocetDotazu(p), volani.length], [1, 1]);

    const id = dotazy[0].otazkaId;
    const zakaznikovi = postakZakaznikovi();
    const predani = await soubeh(zamekPoptavky(p), [1, 2].map(() => (s) => zeptejSe(p, id, { posli: zakaznikovi.posli }, s)));
    assert.deepEqual(predani, [{ ok: true, bezeZmeny: false }, { ok: true, bezeZmeny: true }]);
    assert.equal(zakaznikovi.odeslane.length, 1);

    const posta = postak();
    const odpovedi = await soubeh(zamekPoptavky(p), [1, 2].map(() => (s) => odpovez(p, id, { ...VSEM, posli: posta.posli }, s)));
    await Promise.all(odpovedi.map((v) => v.pozadi));
    assert.deepEqual(odpovedi.map((v) => [v.ok, v.bezeZmeny]), [[true, false], [true, true]]);
    assert.deepEqual([posta.komu(), (await spolecne(p)).length], [[pl.a.email, pl.b.email], 1]);
  });

  test('odpověď všem a hned po ní Poslat znovu: upřesnění je v zadání a v účtu není nové', async () => {
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 'a'));
    const oB = await osloveni(p, 'b', 'chyba');
    const posta = postak();
    const [v, znovu] = await soubeh(zamekPoptavky(p), [
      (s) => odpovez(p, id, { ...VSEM, posli: posta.posli }, s),
      (s) => poslatZnovu(s, oB, { poptavkaId: p.id, now: NOW, uzivatelId: autor, posli: posta.posli, push: pushe().push }),
    ]);
    assert.deepEqual([v.ok, v.ostatnim, znovu.vysledek], [true, 0, 'odeslano'], 'v okamžiku odpovědi zadání ještě neměla');
    const zadani = posta.odeslane.filter((e) => e.to === pl.b.email);
    assert.deepEqual(zadani.map((e) => e.subject), [`Nová zakázka k upletení: Svetr (${p.cislo})`]);
    assert.ok(zadani[0].html.includes('Upřesnění zadání') && zadani[0].html.includes('Dlouhý, 62 cm.'), 'upřesnění v zadání');
    const d = await detail('b', oB);
    assert.deepEqual([d.noveOdpovedi, d.otazky.map((t) => t.odpoved)], [0, ['Dlouhý, 62 cm.']], 'co přišlo v zadání, není nové');
  });

  test('dotaz × smazání profilu, dotaz dřív: smazání počká a vezme i ten dotaz', async () => {
    const x = await pletarka(shop.b, 's1');
    const p = await poptavka();
    const o = await osloveni(p, 's1');
    const TAJNE = `soubeh-${r}`;
    const [v, s] = await soubeh(zamekAutora, [
      (db) => zapsatOtazku(db, { osloveniId: o, text: `Dotaz ${TAJNE}`, zapsal: autor, push: pushe().push }),
      (db) => smazatPletarku(db, x.id),
    ]);
    assert.deepEqual([v.ok, v.nova], [true, true]);
    assert.deepEqual([s.ok, s.poptavky.map((q) => [q.id, q.dotaz])], [true, [[p.id, true]]], 'smazání o dotazu ví');
    assert.equal(await pocetDotazu(p), 0);
  });

  test('dotaz × smazání profilu, smazání dřív: dotaz počká a oslovení už nenajde', async () => {
    const x = await pletarka(shop.b, 's2');
    const p = await poptavka();
    const o = await osloveni(p, 's2');
    const airtableId = `rec${r}dotaz`;
    await sql`INSERT INTO pletarky_airtable (shop_id, airtable_id, pletarka_id) VALUES (${shop.b.id}, ${airtableId}, ${x.id})`;
    // Smazání drží profil i oslovení a zastaví se na kaskádě do pletarky_airtable (SET NULL).
    const [s, v] = await soubeh((tx) => tx`SELECT 1 FROM pletarky_airtable WHERE airtable_id = ${airtableId} FOR UPDATE`, [
      (db) => smazatPletarku(db, x.id),
      (db) => zapsatOtazku(db, { osloveniId: o, text: 'Dotaz', externiId: noveId(), zUctu: true, push: pushe().push }),
    ]);
    assert.equal(s.ok, true);
    assert.deepEqual(v, { chyba: 'nenalezeno' });
    assert.equal(await pocetDotazu(p), 0);
    await sql`DELETE FROM pletarky_airtable WHERE airtable_id = ${airtableId}`;
  });

  test('odpověď všem × smazání profilu té, která se ptala: nic neuvázne a upřesnění zůstane', async () => {
    const x = await pletarka(shop.b, 's3');
    const p = await poptavka();
    const id = await dotaz(await osloveni(p, 's3'));
    await osloveni(p, 'b');
    const posta = postak();
    const [v, s] = await soubeh(zamekAutora, [
      (db) => odpovez(p, id, { ...VSEM, posli: posta.posli }, db),
      (db) => smazatPletarku(db, x.id),
    ]);
    await v.pozadi;
    assert.deepEqual([v.ok, v.ostatnim, s.ok], [true, 1, true]);
    assert.equal(await otazkaDb(id), undefined);
    assert.deepEqual((await spolecne(p)).map((q) => q.odpoved), ['Dlouhý, 62 cm.']);
    assert.ok(posta.komu().includes(pl.b.email));
  });

  // ── Vypnutí serveru ──────────────────────────────────────────

  // Schválně poslední: vypínání platí pro celý proces, další upřesnění by už neodešla.
  test('vypnutí serveru během rozesílání upřesnění: rozdělaný e-mail doběhne, neposlané jsou v historii', async () => {
    /** Odpověď všem, u které se e-mail na `adresa` zdrží, dokud ho test nepustí. */
    const rozeslana = async (adresa) => {
      const p = await poptavka();
      const id = await dotaz(await osloveni(p, 'a'));
      for (const k of ['b', 'c']) await osloveni(p, k);
      const x = { p, hotovo: false };
      const brana = new Promise((res) => { x.pust = res; });
      let ohlas;
      const rozdelany = new Promise((res) => { ohlas = res; });
      x.posta = postak({ pred: async (e) => { if (e.to === adresa) { ohlas(); await brana; } } });
      x.vysledek = odpovez(p, id, { ...VSEM, posli: x.posta.posli }).then(async (v) => {
        const pozadi = await v.pozadi;
        x.hotovo = true;
        return [v.email, pozadi];
      });
      await rozdelany;
      return x;
    };
    const zapsano = async (p) => (await akce(p, 'email')).map((u) => [u.text, u.detail.pletarka_ids, u.created_by]);
    // U jedné poptávky právě odchází první z ostatních, u druhé ještě e-mail té, která se ptala.
    const ostatni = await rozeslana(pl.b.email);
    const tazatelka = await rozeslana(pl.a.email);

    await dokoncitUpresneni(50);
    assert.deepEqual([ostatni.hotovo, tazatelka.hotovo], [false, false], 'zaseknutý e-mail vypnutí nezdrží déle, než je dovoleno');
    ostatni.pust();
    await ostatni.vysledek;
    assert.deepEqual([ostatni.posta.komu(), await zapsano(ostatni.p)],
      [[pl.a.email, pl.b.email], [['E-mail pletařce neodešel: Upřesnění zakázky', [pl.c.id], autor]]]);

    tazatelka.pust();
    await dokoncitUpresneni(2000);
    assert.equal(tazatelka.hotovo, true, 'databáze se zavírá hned potom, zapsané to musí být už teď');
    assert.deepEqual([tazatelka.posta.komu(), await zapsano(tazatelka.p)],
      [[pl.a.email], [['2 e-maily pletařkám neodešly: Upřesnění zakázky', [pl.b.id, pl.c.id], autor]]]);
    assert.deepEqual(await tazatelka.vysledek,
      [true, { odeslano: 0, chyby: [pl.b.id, pl.c.id].map((pletarkaId) => ({ pletarkaId, chyba: 'server se vypínal' })) }]);

    const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    assert.match(server.slice(server.indexOf('const shutdown = ')), /await dokoncitUpresneni\(\)[\s\S]*await closeAll\(\)/, 'dřív než se zavře databáze');
  });
});
