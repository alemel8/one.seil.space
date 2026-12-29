// Poptávky po systémech (migrace 061, rozhodnutí majitele 5. 12. 2026):
// poptávku vyřizuje člověk přiřazený k systému (e-shopu), ze kterého přišla.
// S právem Přijaté poptávky vidí každý jen poptávky svých systémů a ty, které
// vyřizuje; všechny jen s podprávem Všechny systémy (jednatel). Test projde
// každé místo, kudy poptávka vyjde ven, jako omezený uživatel.
//
// Postavy: P správce se Všemi systémy, A2 správce bez nich, R člen týmu
// přiřazený k systému A, S člen bez systému, N bez práva na Přijaté poptávky,
// X neaktivní. Systémy A (člověk R), B a C (nikdo). Poptávka i nastavení
// e-shopu mají v adrese veřejné ID (src/verejne-adresy.js).
//
// Uložení poptávky u e-shopu s výrobními kroky: stav zapíše jen ten, kdo ho na
// stránce změnil (pred_stav), a jen jeho změna spustí balík zákazníkovi. Web
// e-shopu je falešný na 127.0.0.1 (test/pomocnici/web-eshopu.js).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/poptavky-systemy.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { hodnotyFormulare } from './pomocnici/render.js';
import { verejna, verejne, idZAdresy } from './pomocnici/verejne.js';
import { zakazkyKTestu } from './pomocnici/na-miru.js';
import { frontaZa } from './pomocnici/soubeh.js';
import { webEshopu } from './pomocnici/web-eshopu.js';
import { MEDIA_DIR } from '../src/attachments.js';
import { prijemciPushe } from '../src/push.js';
import { dalsiKrok, nactiZakazky } from '../src/pletarky-postup.js';
import {
  rozsahPoptavek, vidiVsechnyPoptavky, vyberPrijemcuPoptavky, zalozPoptavku, pushNovaPoptavka, PRAVO_POPTAVKY,
  ZAMEK_SYSTEMU_POPTAVEK,
} from '../src/poptavky.js';

const CESTA = '/ucetnictvi/poptavky';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// ── A) bez serveru ──────────────────────────────────────────

test('rozsah: kdo vidí všechny systémy, má TRUE; ostatní svoje a co vyřizují', () => {
  const zachyceno = [];
  const sql = (strings, ...hodnoty) => { zachyceno.push({ text: strings.join('?'), hodnoty }); return {}; };
  rozsahPoptavek(sql, { id: 7, is_admin: true, access: { 'ucetnictvi.poptavky-vse': true } });
  assert.equal(zachyceno.pop().text, 'TRUE');
  rozsahPoptavek(sql, { id: 7, is_admin: true, access: {} });
  const omezeny = zachyceno.pop();
  assert.match(omezeny.text, /p\.vyrizuje = \?::int/);
  assert.match(omezeny.text, /p\.shop_id IN \(SELECT sp\.shop_id FROM shop_poptavky sp WHERE sp\.vyrizuje = \?::int\)/);
  assert.deepEqual(omezeny.hodnoty, [7, 7]);
  rozsahPoptavek(sql, null);
  assert.deepEqual(zachyceno.pop().hodnoty, [null, null], 'bez uživatele nic');
  // Rozsah podprojektů (migrace 078 a 079): správce omezený není ani
  // s vlajkou. Omezený správce není, Všechny systémy (jen správce) tedy nemá:
  // vidí svoje poptávky a z nich jen ty svých e-shopů.
  rozsahPoptavek(sql, { id: 7, is_admin: true, jen_vybrane_eshopy: true, eshopy: [3], access: { 'ucetnictvi.poptavky-vse': true } });
  assert.equal(zachyceno.pop().text, 'TRUE', 'správce s vlajkou vidí všechno');
  zachyceno.length = 0;
  rozsahPoptavek(sql, { id: 7, is_admin: false, jen_vybrane_eshopy: true, eshopy: [3], access: { 'ucetnictvi.poptavky-vse': true } });
  assert.match(zachyceno.at(-1).text, /^\(\? AND \?\)$/, 'svoje poptávky a k tomu jen své e-shopy');
  const eshopy = zachyceno.find(z => /^\(\? = ANY\(\?::int\[\]\)\)$/.test(z.text));
  assert.deepEqual(eshopy?.hodnoty.at(-1), [3]);
  assert.equal(vidiVsechnyPoptavky({ id: 1, is_admin: false, access: { 'ucetnictvi.poptavky-vse': true } }), false);
});

test('každé volání pushNovaPoptavka předává shopId (jinak by push dostal jednatel místo člověka systému)', () => {
  const src = new URL('../src/', import.meta.url);
  const soubory = readdirSync(src, { recursive: true }).filter(f => String(f).endsWith('.js'));
  const volani = [];
  for (const f of soubory) {
    const text = readFileSync(new URL(String(f), src), 'utf8');
    for (const m of text.matchAll(/(?<!function )\bpushNovaPoptavka\(/g)) {
      let hloubka = 0, i = m.index + m[0].length - 1;
      for (; i < text.length; i++) {
        if (text[i] === '(') hloubka++;
        else if (text[i] === ')' && --hloubka === 0) break;
      }
      volani.push({ f: String(f), text: text.slice(m.index, i + 1) });
    }
  }
  assert.ok(volani.length >= 3, `volání: ${volani.map(v => v.f).join(', ')}`);
  for (const v of volani) assert.match(v.text, /\bshopId:/, `${v.f}: ${v.text.slice(0, 80)}`);
});

// ── B) proti serveru ────────────────────────────────────────

describe('poptávky po systémech proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], soubory: [], kontakty: [], firmy: [], objednavky: [] };
  const u = {};
  const sys = {};
  const pop = {};
  let sql;

  const multipart = (cookie, p, pole = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(pole)) fd.set(k, v);
    return fetch(BASE + p, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  };
  const poptavka = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];
  // Celé číslo poptávky: „SYS…-b“ je začátkem „SYS…-bv“, includes by hlásil shodu.
  const vidi = (html, x) => new RegExp(`${x.cislo}(?!\\w)`).test(html);
  // Počet na dlaždici e-shopu a v odznaku záložky.
  const dlazdice = (html, nazev) => {
    const blok = html.split('<a href=').find(b => b.includes(`>${nazev}</span>`));
    return Number(/data-pocitadlo="(\d+)"/.exec(blok ?? '')?.[1]);
  };
  const odznak = (html, popisek) => Number(new RegExp(`>${popisek} <span class="tab-pocet">(\\d+)</span>`).exec(html)?.[1]);
  // Nastavení systému (e-shopu): stará adresa s číselným id a veřejná adresa.
  const staraNastaveni = (s) => `/nastaveni/eshopy/${s.id}`;
  const nastaveniSystemu = async (s) => {
    const adresa = await verejna(sql, staraNastaveni(s));
    assert.match(adresa, /^\/nastaveni\/eshopy\/[0-9a-f]{32}$/, `${staraNastaveni(s)} má veřejnou adresu`);
    return adresa;
  };
  /** Formulář Poptávky v nastavení systému (veřejná adresa): kam posílá a s jakými hodnotami. */
  const formularNastaveni = async (s) => {
    const detail = await nastaveniSystemu(s);
    const res = await u.P.req.get(`${detail}?tab=poptavky&upravit=1`);
    assert.equal(res.status, 200, detail);
    const html = await res.text();
    const akce = /<form method="post" action="([^"]+)" id="formPoptavky"/.exec(html)?.[1];
    assert.equal(akce, `${detail}/poptavky`, 'formulář posílá na veřejnou adresu');
    assert.ok(!new RegExp(`${staraNastaveni(s)}(?![0-9A-Za-z])`).test(html), 'nastavení bez adresy se starým id');
    return { detail, akce, pole: hodnotyFormulare(html, 'formPoptavky') };
  };
  // Cizí záznam: nenalezený (nebo odepřený) bez přesměrování a bez jeho veřejného ID v těle.
  async function neprozradi(kdo, stara, status, popis) {
    const nova = await verejna(sql, stara);
    assert.notEqual(nova, stara, `${stara} má veřejnou adresu`);
    const res = await kdo.req.get(stara);
    assert.equal(res.status, status, popis);
    assert.equal(res.headers.get('location'), null, `${popis}: bez přesměrování`);
    assert.ok(!(await res.text()).includes(nova.split(/[/?]/)[3]), `${popis}: bez veřejného ID`);
    assert.equal((await kdo.req.get(nova)).status, status, `${popis} (veřejná adresa)`);
  }
  const ceka = (pid, kolik) => frontaZa(sql, pid, kolik);
  // Drží transakci v samostatném spojení: zamkne, provede `uvnitr`, ohlásí pid a čeká na pust().
  // `pak` běží až po pust(), ještě v transakci (změna, kterou čekající uvidí po commitu).
  async function drzet(zamknout, { uvnitr = async () => {}, pak = async () => {} } = {}) {
    const spojeni = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    let pust;
    const drzeno = new Promise(res => { pust = res; });
    let ohlas;
    const pidSlib = new Promise(res => { ohlas = res; });
    const transakce = spojeni.begin(async tx => {
      await zamknout(tx);
      await uvnitr(tx);
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      ohlas(pid);
      await drzeno;
      await pak(tx);
    });
    transakce.catch(() => ohlas(null));
    return {
      pid: await pidSlib,
      pustit: async () => { pust(); await transakce; },
      // Při selhání testu: pustit a zavřít, jinak by spojení čekalo navždy.
      konec: async () => { pust(); await transakce.catch(() => {}); await spojeni.end({ timeout: 5 }); },
    };
  }

  async function uzivatel(klic, { admin = false, aktivni = true, vse = false, zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`sys-${klic}-${r}@example.invalid`}, 'x', 'Sys', ${`${klic} ${r}`}, ${admin}, ${aktivni})
      RETURNING id, public_id`;
    uklid.users.push(x.id);
    if (vse) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    await sql`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
              VALUES (${x.id}, ${`https://push.example.invalid/sys-${klic}-${r}`}, 'p', 'a')`;
    if (!aktivni) return { ...x };
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, cookie, req: pozadavky(cookie) };
  }

  let poradi = 0;
  async function vloz(pripona, { shop = null, vyrizuje = null, typ = 'Test', kontakt = null, firma = null } = {}) {
    const id = `sys${r}${pripona}`;
    poradi++;
    await sql`
      INSERT INTO poptavky (id, cislo, shop_id, zdroj, typ, nazev, jmeno, email, vyrizuje, crm_contact_id, crm_company_id,
                            prijato_at, smazat_po)
      VALUES (${id}, ${`SYS${r}-${pripona}`}, ${shop}, 'eshop', ${typ}, ${`Poptávka ${pripona}`}, ${`Hledana ${r} ${pripona}`},
              ${`sys-${pripona}-${r}@example.invalid`}, ${vyrizuje}, ${kontakt}, ${firma},
              NOW() - ${`${poradi} minutes`}::interval, CURRENT_DATE + 365)`;
    return { id, cislo: `SYS${r}-${pripona}` };
  }

  async function priloha(poptavkaId) {
    const jmeno = `poptavka-sys-${r}-${crypto.randomBytes(4).toString('hex')}.png`;
    writeFileSync(path.join(MEDIA_DIR, jmeno), PNG);
    uklid.soubory.push(jmeno);
    const [a] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, category, poptavka_id)
      VALUES (${jmeno}, 'predloha.png', 'image/png', ${PNG.length}, 'predloha', ${poptavkaId}) RETURNING id`;
    return a.id;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();

    u.P = await uzivatel('P', { admin: true, vse: true });
    u.A2 = await uzivatel('A2', { admin: true });
    u.R = await uzivatel('R');
    u.S = await uzivatel('S');
    u.N = await uzivatel('N', { zakazat: ['ucetnictvi.poptavky'] });
    u.X = await uzivatel('X', { aktivni: false });

    for (const k of ['A', 'B', 'C']) {
      const [s] = await sql`
        INSERT INTO shops (slug, name, url, active) VALUES (${`sys${k.toLowerCase()}-${r}`}, ${`Systém ${k} ${r}`}, 'https://sys.example.invalid', TRUE)
        RETURNING id, slug, name`;
      uklid.shops.push(s.id);
      sys[k] = s;
    }
    await sql`INSERT INTO shop_poptavky (shop_id, vyrizuje) VALUES (${sys.A.id}, ${u.R.id}), (${sys.C.id}, NULL)`;

    const [f] = await sql`INSERT INTO crm_companies (id, name) VALUES (${`sysf-${r}`}, ${`Firma sys ${r}`}) RETURNING id`;
    uklid.firmy.push(f.id);
    const [k] = await sql`
      INSERT INTO crm_contacts (id, first_name, last_name, email, company_id)
      VALUES (${`sysk-${r}`}, 'Kontakt', ${`Sys ${r}`}, ${`sysk-${r}@example.invalid`}, ${f.id}) RETURNING id`;
    uklid.kontakty.push(k.id);
    sys.firma = f.id;
    sys.kontakt = k.id;

    pop.a = await vloz('a', { shop: sys.A.id, vyrizuje: u.R.id, kontakt: k.id, firma: f.id });
    pop.b = await vloz('b', { shop: sys.B.id, typ: `TajnyTyp${r}`, kontakt: k.id, firma: f.id });
    pop.bv = await vloz('bv', { shop: sys.B.id, vyrizuje: u.R.id });
    pop.s = await vloz('s');
    pop.a.priloha = await priloha(pop.a.id);
    pop.b.priloha = await priloha(pop.b.id);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE id LIKE ${`sys${r}%`} OR jmeno LIKE ${`%${r}%`} OR shop_id = ANY(${uklid.shops})`;
    for (const s of uklid.soubory) rmSync(path.join(MEDIA_DIR, s), { force: true });
    if (uklid.objednavky.length) await sql`DELETE FROM shop_orders WHERE id = ANY(${uklid.objednavky})`;
    if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    if (uklid.firmy.length) await sql`DELETE FROM crm_companies WHERE id = ANY(${uklid.firmy})`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  test('seznam: jen poptávky svých systémů a ty, které vyřizuje; dlaždice, počty a typy taky', async () => {
    // Hledání podle čísla: souběžné soubory zakládají poptávky s novějším časem přijetí
    // a nefiltrovaný seznam jednatele by ty naše mohl odsunout na další stránku.
    const Q = `q=SYS${r}`;
    const html = await (await u.R.req.get(`${CESTA}?tab=vse&${Q}`)).text();
    assert.ok(vidi(html, pop.a) && vidi(html, pop.bv), 'svůj systém a co vyřizuje');
    assert.ok(!vidi(html, pop.b), 'cizí systém ne');
    assert.ok(!vidi(html, pop.s), 'SEIL bez vyřizujícího ne');
    assert.ok(!html.includes(`TajnyTyp${r}`), 'ani typ z cizí poptávky v nabídce typů');
    assert.ok(html.includes(sys.A.name) && html.includes(sys.B.name), 'dlaždice svého systému a systému, kde něco vyřizuje');
    assert.ok(!html.includes(sys.C.name), 'cizí systém bez jeho poptávek nemá dlaždici');
    assert.equal(dlazdice(html, sys.B.name), 1, 'dlaždice B počítá jen poptávku, kterou vyřizuje');
    assert.match(html, /data-rozsah>Vidíte poptávky systémů, ke kterým jste přiřazení, a ty, které vyřizujete\./);

    assert.equal((await u.R.req.get(`${CESTA}?eshop=${sys.C.slug}`)).status, 404);
    const jenB = await (await u.R.req.get(`${CESTA}?eshop=${sys.B.slug}&tab=vse`)).text();
    assert.ok(vidi(jenB, pop.bv) && !vidi(jenB, pop.b));
    assert.equal(odznak(jenB, 'Vše'), 1, 'počet v záložce jen z viditelných');
    assert.match(jenB, new RegExp(`data-cizi-system>Do systému ${sys.B.name} poptávku zapsat nemůžete, nejste k němu přiřazení\\. Vyberte svůj systém, jinak bude poptávka v SEIL\\.<`),
      'nová poptávka z dlaždice cizího systému řekne, proč bude v SEIL');
    assert.doesNotMatch(await (await u.R.req.get(`${CESTA}?eshop=${sys.A.slug}`)).text(), /data-cizi-system/);

    const pHtml = await (await u.P.req.get(`${CESTA}?tab=vse&${Q}`)).text();
    for (const x of [pop.a, pop.b, pop.bv, pop.s]) assert.ok(vidi(pHtml, x), `jednatel vidí ${x.cislo}`);
    assert.ok(pHtml.includes(`TajnyTyp${r}`));
    assert.equal(dlazdice(pHtml, sys.B.name), 2);
    assert.doesNotMatch(pHtml, /data-rozsah/, 'kdo vidí všechny systémy, nemá omezení v hlavičce');
    assert.equal((await u.P.req.get(`${CESTA}?eshop=${sys.C.slug}`)).status, 200);
    const pB = await (await u.P.req.get(`${CESTA}?eshop=${sys.B.slug}&tab=vse`)).text();
    assert.equal(odznak(pB, 'Vše'), 2);
    assert.doesNotMatch(pB, /data-cizi-system/);

    const a2Html = await (await u.A2.req.get(`${CESTA}?tab=vse&${Q}`)).text();
    assert.ok(!vidi(a2Html, pop.b), 'správce bez Všech systémů je omezený jako ostatní');
  });

  test('detail a všechny akce cizí poptávky: nenalezena a nic se nezmění', async () => {
    const detail = (x) => verejna(sql, `${CESTA}/${x.id}`);
    for (const x of [pop.a, pop.bv]) assert.equal((await u.R.req.get(await detail(x))).status, 200);
    for (const x of [pop.b, pop.s]) assert.equal((await u.R.req.get(await detail(x))).status, 404);
    assert.equal((await u.A2.req.get(await detail(pop.b))).status, 404);
    assert.equal((await u.P.req.get(await detail(pop.b))).status, 200);

    const b = pop.b.id;
    const pokusy = [
      ['uložit a přidělit sobě', () => u.R.req.post(`${CESTA}/${b}`, { vyrizuje: u.R.public_id, stav: 'nova', smazat_po: '2030-01-01', email: 'x@example.invalid' })],
      ['nabídka', () => u.R.req.post(`${CESTA}/${b}/nabidka`, { polozka_0_nazev: 'X', polozka_0_cena: '1' })],
      ['náhled nabídky', async () => u.R.req.get(await verejna(sql, `${CESTA}/${b}/nabidka/nahled`))],
      ['odeslat nabídku', () => u.R.req.post(`${CESTA}/${b}/nabidka/odeslat`)],
      ['objednávka', () => u.R.req.post(`${CESTA}/${b}/objednavka`, { jmeno: 'A', prijmeni: 'B' })],
      ['kontakt', () => u.R.req.post(`${CESTA}/${b}/kontakt`, { kontakt: '' })],
      ['nahrát přílohu', () => multipart(u.R.cookie, `${CESTA}/${b}/prilohy`, { category: 'podklad' })],
      ['smazat přílohu', () => u.R.req.post(`${CESTA}/${b}/prilohy/${pop.b.priloha}/smazat`)],
      ['smazat poptávku', () => u.R.req.post(`${CESTA}/${b}/smazat`)],
      ['živnost pletařek', async () => u.R.req.get(await verejna(sql, `${CESTA}/${b}/pletarky/zivnost`))],
      ...['vybrat', 'vratit', 'vymenit', 'vratit-zakazku', 'prize-zpet', 'plati-dal', 'dohoda', 'potvrzeni',
        'prize', 'upleteno', `fotky/${'0'.repeat(32)}/smazat`, 'doplnit', 'predano', 'prevzato', 'poslat-cislo']
        .map((x) => [`pletařka: ${x}`, () => u.R.req.post(`${CESTA}/${b}/pletarky/1/${x}`,
          { duvod: 'omyl', cena: '1', termin: '2030-01-01', prize: 'X', prize_do: '2030-01-01', dne: '2026-12-01', text: 'X' })]),
      ...['zrusit', 'prize-odeslana', 'hotova', 'poslat-zakaznikovi', 'cislo-zasilky', 'vydejni-misto']
        .map((x) => [`zakázka: ${x}`, () => u.R.req.post(`${CESTA}/${b}/pletarky/${x}`)]),
    ];
    for (const [nazev, pokus] of pokusy) assert.equal((await pokus()).status, 404, nazev);

    const po = await poptavka(b);
    assert.ok(po, 'poptávka zůstala');
    assert.equal(po.vyrizuje, null, 'sobě ji nepřidělil');
    assert.equal(po.stav, pop.b.stav ?? 'nova', 'stav zůstal');
    assert.equal(po.crm_contact_id, sys.kontakt, 'vazba na kontakt zůstala');
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE poptavka_id = ${b}`;
    assert.equal(n, 1, 'příloha zůstala');

    // Stará adresa cizí poptávky taky nenalezena: přesměrování na veřejnou adresu
    // by prozradilo veřejné ID poptávky, kterou nevidí (src/verejne-adresy.js, bod 2).
    for (const x of [pop.b, pop.s]) await neprozradi(u.R, `${CESTA}/${x.id}`, 404, `stará adresa ${x.cislo}`);
    await neprozradi(u.A2, `${CESTA}/${pop.b.id}`, 404, 'stará adresa, správce bez Všech systémů');
    await neprozradi(u.R, `${CESTA}/${b}/nabidka/nahled`, 404, 'stará adresa náhledu nabídky');
  });

  test('přílohy: cizí poptávka nenalezená jako její detail, vlastní systém 200, bez práva 403', async () => {
    assert.equal((await u.R.req.get(`/doklady/priloha/${pop.b.priloha}`)).status, 404, 'id příloh jdou po sobě, 403 by cizí prozradilo');
    assert.equal((await u.R.req.get(await verejna(sql, `/doklady/priloha/${pop.a.priloha}`))).status, 200);
    assert.equal((await u.P.req.get(await verejna(sql, `/doklady/priloha/${pop.b.priloha}`))).status, 200);
    assert.equal((await u.N.req.get(`/doklady/priloha/${pop.a.priloha}`)).status, 403, 'bez práva na Přijaté poptávky nic');
  });

  test('hledání v liště i na stránce vynechá cizí poptávky', async () => {
    const skupina = async (kdo) => {
      const res = await kdo.req.get(`/api/hledat?q=${encodeURIComponent(`Hledana ${r}`)}`);
      const { skupiny } = await res.json();
      return skupiny.find(s => s.klic === 'poptavky');
    };
    const odkazy = async (kdo) => ((await skupina(kdo))?.polozky || []).map(p => p.url);
    const [a, bv, b, s] = await verejne(sql, [pop.a, pop.bv, pop.b, pop.s].map(x => `${CESTA}/${x.id}`));
    const uR = await odkazy(u.R);
    assert.ok(uR.includes(a) && uR.includes(bv));
    assert.ok(!uR.includes(b) && !uR.includes(s));
    const uP = await odkazy(u.P);
    assert.ok(uP.includes(b) && uP.includes(s));
    assert.equal((await skupina(u.R)).nazev, 'Přijaté poptávky', 'skupina se jmenuje jako seznam');

    const stranka = await (await u.R.req.get(`/hledat?q=${encodeURIComponent(`Hledana ${r}`)}`)).text();
    assert.ok(vidi(stranka, pop.a) && !vidi(stranka, pop.b));
  });

  test('CRM: záložka Přijaté poptávky u kontaktu i firmy jen s poptávkami, které smí vidět', async () => {
    // Detail kontaktu i firmy má v adrese veřejné ID (src/verejne-adresy.js).
    for (const adresa of await verejne(sql, [`/crm/kontakty/${sys.kontakt}?tab=poptavky`, `/crm/firmy/${sys.firma}?tab=poptavky`])) {
      assert.match(adresa, /^\/crm\/(kontakty|firmy)\/[0-9a-f]{32}\?/, 'veřejná adresa');
      const html = await (await u.R.req.get(adresa)).text();
      assert.ok(vidi(html, pop.a), `${adresa}: vlastní`);
      assert.ok(!vidi(html, pop.b), `${adresa}: cizí ne`);
      assert.equal(odznak(html, 'Přijaté poptávky'), 1, `${adresa}: počet v záložce jen z viditelných`);
      const pHtml = await (await u.P.req.get(adresa)).text();
      assert.ok(vidi(pHtml, pop.b), `${adresa}: jednatel vidí i cizí`);
      assert.equal(odznak(pHtml, 'Přijaté poptávky'), 2, `${adresa}: jednatel obě`);
    }
  });

  test('odkaz „Z poptávky“ na detailu objednávky jen u poptávky, kterou smí vidět', async () => {
    const objednavka = async (shopId, pripona) => {
      const id = `sysobj${r}${pripona}`;
      await sql`INSERT INTO shop_orders (id, shop_id, order_number) VALUES (${id}, ${shopId}, ${`SYS${r}${pripona}`})`;
      uklid.objednavky.push(id);
      return id;
    };
    const oA = await objednavka(sys.A.id, 'a');
    const oB = await objednavka(sys.B.id, 'b');
    const ao = await vloz('ao', { shop: sys.A.id, vyrizuje: u.R.id });
    const bo = await vloz('bo', { shop: sys.B.id });
    await sql`UPDATE poptavky SET shop_order_id = ${oA} WHERE id = ${ao.id}`;
    await sql`UPDATE poptavky SET shop_order_id = ${oB} WHERE id = ${bo.id}`;

    const [detailA, detailB, odkazA, odkazB] = await verejne(sql, [
      `/ucetnictvi/objednavky/${oA}`, `/ucetnictvi/objednavky/${oB}`, `${CESTA}/${ao.id}`, `${CESTA}/${bo.id}`]);
    // Karta Navázané doklady je na záložce Doklady detailu (od 16. 12. 2026).
    const zA = await (await u.R.req.get(`${detailA}?tab=doklady`)).text();
    assert.ok(zA.includes(odkazA), 'vlastní poptávka má odkaz');
    const zB = await (await u.R.req.get(`${detailB}?tab=doklady`)).text();
    assert.ok(zB.includes('id="navazane"'), 'záložka Doklady s kartou Navázané doklady');
    assert.ok(!zB.includes(odkazB) && !zB.includes(`${CESTA}/${bo.id}`) && !vidi(zB, bo), 'cizí poptávka bez odkazu i čísla');
    const pB = await (await u.P.req.get(`${detailB}?tab=doklady`)).text();
    assert.ok(pB.includes(odkazB));
  });

  test('ruční založení: jen do svého systému nebo SEIL; vyřizuje člověk systému, u SEIL omezený autor', async () => {
    const zaloz = (kdo, eshop, jmeno) => multipart(kdo.cookie, `${CESTA}/vytvorit`, {
      eshop, typ: 'Test', kanal: 'telefon', jmeno: `${jmeno} ${r}`, email: `rucne-${r}@example.invalid`,
    });
    const idZ = (res) => idZAdresy(sql, res.headers.get('location'));

    const cizi = await zaloz(u.R, String(sys.B.id), 'RucneCizi');
    assert.equal(cizi.status, 302);
    assert.match(cizi.headers.get('location'), /error=eshopCizi/);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE jmeno = ${`RucneCizi ${r}`}`)[0].n, 0, 'nic nevzniklo');

    const svuj = await idZ(await zaloz(u.R, String(sys.A.id), 'RucneSvuj'));
    assert.equal((await poptavka(svuj)).vyrizuje, u.R.id);

    const seil = await idZ(await zaloz(u.R, '', 'RucneSeil'));
    assert.equal((await poptavka(seil)).vyrizuje, u.R.id, 'SEIL: vyřizuje autor, ať o ni nepřijde');
    assert.equal((await u.R.req.get(await verejna(sql, `${CESTA}/${seil}`))).status, 200);

    const odJednatele = await idZ(await zaloz(u.P, String(sys.A.id), 'RucneJednatel'));
    assert.equal((await poptavka(odJednatele)).vyrizuje, u.R.id, 'zapsal jednatel, vyřizuje člověk systému');
    const bezCloveka = await idZ(await zaloz(u.P, String(sys.C.id), 'RucneC'));
    assert.equal((await poptavka(bezCloveka)).vyrizuje, null, 'jednatel se nepřipne, převezme ji člověk systému, až ho systém dostane');
    const seilJednatel = await idZ(await zaloz(u.P, '', 'RucneSeilP'));
    assert.equal((await poptavka(seilJednatel)).vyrizuje, null, 'SEIL od jednatele: nikdo, vidí ji kdo vidí všechny');

    // Přesunout svou ruční poptávku do cizího systému nejde.
    const pole = hodnotyFormulare(await (await u.R.req.get(await verejna(sql, `${CESTA}/${svuj}?upravit=1`))).text(), 'formPoptavka');
    const res = await u.R.req.post(`${CESTA}/${svuj}`, { ...pole, eshop: String(sys.B.id) });
    assert.match(res.headers.get('location'), /error=eshopCizi/);
    assert.equal((await poptavka(svuj)).shop_id, sys.A.id);
  });

  test('založení z API a importu: vyřizuje člověk systému, systém bez člověka nikdo', async () => {
    const a = await zalozPoptavku(sql, { shopId: sys.A.id, zdroj: 'eshop', jmeno: `Api ${r}`, email: `api-${r}@example.invalid` });
    assert.equal((await poptavka(a.id)).vyrizuje, u.R.id);
    const c = await zalozPoptavku(sql, { shopId: sys.C.id, zdroj: 'eshop', jmeno: `Api ${r}`, email: `api-${r}@example.invalid` });
    assert.equal((await poptavka(c.id)).vyrizuje, null);
  });

  test('předání a výběr, kdo vyřizuje: jen aktivní s právem; předaná zmizí, historie to zapíše', async () => {
    const formular = async (id) => hodnotyFormulare(await (await u.R.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formPoptavka');
    for (const kdo of [u.N, u.X]) {
      const res = await u.R.req.post(`${CESTA}/${pop.a.id}`, { ...(await formular(pop.a.id)), vyrizuje: kdo.public_id });
      assert.match(res.headers.get('location'), /error=vyrizuje/, 'bez práva ani neaktivní ne');
      assert.equal((await poptavka(pop.a.id)).vyrizuje, u.R.id);
    }

    const res = await u.R.req.post(`${CESTA}/${pop.bv.id}`, { ...(await formular(pop.bv.id)), vyrizuje: u.S.public_id });
    assert.equal(res.headers.get('location'), `${CESTA}?presunuto=1`, 'předaná poptávka cizího systému: zpět na seznam');
    assert.equal((await poptavka(pop.bv.id)).vyrizuje, u.S.id);
    const bv = await verejna(sql, `${CESTA}/${pop.bv.id}`);
    assert.equal((await u.R.req.get(bv)).status, 404);
    assert.equal((await u.S.req.get(bv)).status, 200, 'nový vyřizující ji vidí');
    assert.match(await (await u.S.req.get(`${CESTA}?eshop=${sys.B.slug}`)).text(),
      new RegExp(`data-cizi-system>Do systému ${sys.B.name} poptávku zapsat nemůžete, nejste k němu přiřazení\\. Poptávka bude v SEIL \\(bez e-shopu\\)\\.<`),
      'kdo žádný systém nemá, tomu nápověda nenabízí výběr');
    const [udalost] = await sql`SELECT text, detail FROM poptavky_udalosti WHERE poptavka_id = ${pop.bv.id} AND druh = 'vyrizuje'`;
    assert.ok(udalost && udalost.text.startsWith('Vyřizuje: Sys R ') && udalost.text.includes('→ Sys S '), udalost?.text);
    assert.deepEqual(udalost.detail, { z: u.R.id, na: u.S.id });
  });

  test('uložení poptávky: výběr Vyřizuje, na který nikdo nesáhl, nevrátí předání z nastavení systému', async () => {
    const formular = async (x) => {
      const html = await (await u.R.req.get(await verejna(sql, `${CESTA}/${x.id}?upravit=1`))).text();
      return { akce: /<form method="post" action="([^"]+)" id="formPoptavka"/.exec(html)?.[1], pole: hodnotyFormulare(html, 'formPoptavka') };
    };
    const historie = (x) => sql`SELECT text, detail FROM poptavky_udalosti WHERE poptavka_id = ${x.id} AND druh = 'vyrizuje' ORDER BY id`;

    const z = await vloz('z', { shop: sys.A.id, vyrizuje: u.R.id });
    const { akce, pole } = await formular(z);
    assert.equal(akce, await verejna(sql, `${CESTA}/${z.id}?pred_vyrizuje=${encodeURIComponent(u.R.public_id)}`), 'adresa nese vyřizujícího z vykreslení');
    assert.equal(pole.vyrizuje, u.R.public_id);

    // Mezi otevřením a uložením poptávku předalo nastavení systému (prevedPoptavkySystemu).
    await sql`UPDATE poptavky SET vyrizuje = ${u.P.id} WHERE id = ${z.id}`;
    const res = await u.R.req.post(akce, { ...pole, stav: 'domlouva_se' });
    assert.match(res.headers.get('location'), /saved=1/);
    const po = await poptavka(z.id);
    assert.equal(po.vyrizuje, u.P.id, 'předání zůstalo');
    assert.equal(po.stav, 'domlouva_se', 'zbytek formuláře se uložil');
    assert.equal((await historie(z)).length, 0, 'vyřizující se neměnil');

    // Kdo na výběr sáhl, předání přepíše; historie začne u hodnoty, kterou přepsal.
    const res2 = await u.R.req.post(akce, { ...pole, stav: 'domlouva_se', vyrizuje: u.S.public_id });
    assert.match(res2.headers.get('location'), /saved=1/, 'poptávka jeho systému mu zůstane vidět');
    assert.equal((await poptavka(z.id)).vyrizuje, u.S.id);
    const [udalost] = await historie(z);
    assert.deepEqual(udalost.detail, { z: u.P.id, na: u.S.id });
    assert.match(udalost.text, /^Vyřizuje: Sys P .* → Sys S /);

    // Formulář bez adresy s vyřizujícím (otevřený před nasazením) se porovná s uloženým.
    const res3 = await u.R.req.post(`${CESTA}/${z.id}`, { ...pole, stav: 'domlouva_se', vyrizuje: u.S.public_id });
    assert.match(res3.headers.get('location'), /saved=1/);
    assert.equal((await historie(z)).length, 1, 'beze změny proti uloženému nic nového');

    // Při vykreslení nikdo: prázdné ?pred_vyrizuje= a výběr „– nikdo –“; převod mezitím zůstane.
    const n = await vloz('zn', { shop: sys.A.id });
    const fn = await formular(n);
    assert.equal(fn.akce, await verejna(sql, `${CESTA}/${n.id}?pred_vyrizuje=`));
    assert.equal(fn.pole.vyrizuje, '');
    await sql`UPDATE poptavky SET vyrizuje = ${u.S.id} WHERE id = ${n.id}`;
    assert.match((await u.R.req.post(fn.akce, fn.pole)).headers.get('location'), /saved=1/);
    assert.equal((await poptavka(n.id)).vyrizuje, u.S.id, 'prázdný výběr, na který nikdo nesáhl, převod nevrátí');
    assert.equal((await historie(n)).length, 0);
  });

  test('uložení poptávky porovnává se zamčeným řádkem: historie od hodnoty, kterou zápis přepsal', async () => {
    // Řádek drží jiné spojení FOR UPDATE: uložení projde načtením na začátku požadavku
    // a čeká na zámek. Než ho spojení pustí, změní vyřizujícího i stav (jako převod
    // v nastavení), takže načtení na začátku a zamčený řádek se liší.
    const z = await vloz('zr', { shop: sys.A.id, vyrizuje: u.R.id });
    const html = await (await u.R.req.get(await verejna(sql, `${CESTA}/${z.id}?upravit=1`))).text();
    const akce = /<form method="post" action="([^"]+)" id="formPoptavka"/.exec(html)?.[1];
    const pole = hodnotyFormulare(html, 'formPoptavka');
    const drzitel = await drzet(tx => tx`SELECT 1 FROM poptavky WHERE id = ${z.id} FOR UPDATE`, {
      pak: tx => tx`UPDATE poptavky SET vyrizuje = ${u.P.id}, stav = 'domlouva_se' WHERE id = ${z.id}`,
    });
    try {
      const ulozeni = u.R.req.post(akce, { ...pole, stav: 'hotova', vyrizuje: u.S.public_id });
      assert.equal(await ceka(drzitel.pid), true, 'uložení čeká na zámek řádku');
      await drzitel.pustit();
      assert.match((await ulozeni).headers.get('location'), /saved=1/);
    } finally {
      await drzitel.konec();
    }
    const po = await poptavka(z.id);
    assert.equal(po.vyrizuje, u.S.id, 'změna z formuláře se zapsala');
    assert.equal(po.stav, 'hotova');
    const udalosti = await sql`SELECT druh, detail FROM poptavky_udalosti WHERE poptavka_id = ${z.id} ORDER BY id`;
    assert.deepEqual(udalosti.filter(x => x.druh === 'vyrizuje').map(x => x.detail), [{ z: u.P.id, na: u.S.id }],
      'od zamčené hodnoty, ne od načtení na začátku požadavku');
    assert.deepEqual(udalosti.filter(x => x.druh === 'stav').map(x => x.detail), [{ z: 'domlouva_se', na: 'hotova' }]);
  });

  describe('uložení poptávky u e-shopu s výrobními kroky', () => {
    let zk;
    let web;
    let dilna;
    let poradiZakazek = 0;

    before(async () => {
      zk = zakazkyKTestu(sql);
      web = await webEshopu(sql);
      dilna = await zk.eshop({ vyrobni_kroky: true, stitek_v_emailu: false, vyrizuje: u.R.id }, web.sloupce);
    });
    after(async () => {
      await zk.uklid();
      await web.konec();
    });

    /** Zaplacená zakázka na míru s vybranou pletařkou a balíkem, který jde podat; `objednavka` = sloupce objednávky navíc. */
    async function zakazka({ stav = 'prize_odeslana', objednavka = {}, ...osloveni } = {}) {
      const x = await zk.nabidka(dilna, { osloveni: { cena_prace: 1500, upleteno_at: new Date(), ...osloveni } });
      const order = `ulo-${zk.r}-${++poradiZakazek}`;
      await sql`INSERT INTO shop_orders ${sql({
        id: order, shop_id: dilna.id, order_number: order, status: 'Zaplaceno', payment_method: 'Platba kartou', email: `ulo-${zk.r}@na-miru-test.cz`,
        pickup_point_id: '12345', pickup_point_name: 'Brno', ...objednavka,
      })}`;
      await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), zaplaceno_at = NOW(), shop_order_id = ${order}, na_miru = TRUE WHERE id = ${x.n.id}`;
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${x.p.id}`;
      return { ...x, id: x.p.id, order };
    }
    /** Otevřená úprava poptávky: kam formulář posílá a co v něm je. */
    async function stranka(x, kdo = u.R) {
      const html = await (await kdo.req.get(await verejna(sql, `${CESTA}/${x.id}?upravit=1`))).text();
      return { akce: /<form method="post" action="([^"]+)" id="formPoptavka"/.exec(html)?.[1], pole: hodnotyFormulare(html, 'formPoptavka') };
    }
    const uloz = async ({ akce, pole }, zmeny = {}, kdo = u.R) => (await kdo.req.post(akce, { ...pole, ...zmeny })).headers.get('location');
    const kam = (x, dotaz) => verejna(sql, `${CESTA}/${x.id}?${dotaz}`);
    const zmeny = async (x) => (await sql`SELECT detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${x.id} AND druh = 'stav' ORDER BY id`).map((z) => [z.detail.z, z.detail.na, z.created_by]);
    const mezitim = (x, stav) => sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${x.id}`;

    test('poznámka ze staré stránky nevrátí stav, který mezitím změnilo tlačítko, výměna, zrušení ani dopravce', async () => {
      for (const jiny of ['objednana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova', 'zrusena']) {
        const x = await zakazka();
        const otevrena = await stranka(x);
        assert.equal(otevrena.pole.pred_stav, 'prize_odeslana');
        await mezitim(x, jiny);
        await sql`UPDATE poptavky SET zhotovitel = 'Marie Nová' WHERE id = ${x.id}`;
        assert.equal(await uloz(otevrena, { poznamka_obsluhy: `volat ${jiny}` }), await kam(x, 'saved=1'), jiny);
        const po = await poptavka(x.id);
        assert.deepEqual([po.stav, po.poznamka_obsluhy, po.zhotovitel], [jiny, `volat ${jiny}`, 'Marie Nová'], 'ani stav, ani jméno pletařky');
        assert.deepEqual([await zmeny(x), web.kolik(x.order)], [[], 0], `${jiny}: změna, kterou člověk neudělal, balík nespustí`);
      }
    });

    test('poznámka ze staré stránky uzavřené poptávky nezavře oslovení, když ji mezitím někdo vrátil do práce', async () => {
      for (const uzavrena of ['zrusena', 'hotova']) {
        const { p, o } = await zk.poptavka(dilna, { osloveni: { stav: 'nabidla', cena_prace: 1500 } });
        await mezitim(p, uzavrena);
        const otevrena = await stranka(p);
        await mezitim(p, 'domlouva_se');
        assert.equal(await uloz(otevrena, { poznamka_obsluhy: 'volat' }), await kam(p, 'saved=1'));
        const [osloveni] = await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${o}`;
        assert.deepEqual([(await poptavka(p.id)).stav, osloveni.stav], ['domlouva_se', 'nabidla'], uzavrena);
      }
    });

    test('stav změnil člověk a mezitím i někdo jiný: neuloží se nic a věta řekne proč; na totéž uložení projde bez další změny', async () => {
      const x = await zakazka();
      const otevrena = await stranka(x);
      await mezitim(x, 'odeslana_zakaznikovi');
      const poslano = await uloz(otevrena, { stav: 'poslat_zakaznikovi', poznamka_obsluhy: 'rozepsaná' });
      assert.equal(poslano, await kam(x, 'error=stavJinak&upravit=1'));
      const po = await poptavka(x.id);
      assert.deepEqual([po.stav, po.poznamka_obsluhy, web.kolik(x.order), await zmeny(x)], ['odeslana_zakaznikovi', '', 0, []]);
      assert.ok((await (await u.R.req.get(poslano)).text()).includes('Stav poptávky se mezitím změnil, proto se nic neuložilo. Podívejte se, jaký je teď, a uložte změny znovu.'));

      const druha = await zakazka();
      const stara = await stranka(druha);
      await mezitim(druha, 'poslat_zakaznikovi');
      assert.equal(await uloz(stara, { stav: 'poslat_zakaznikovi', poznamka_obsluhy: 'taky' }), await kam(druha, 'saved=1'));
      assert.deepEqual([(await poptavka(druha.id)).poznamka_obsluhy, web.kolik(druha.order), await zmeny(druha)], ['taky', 0, []], 'balík spouští jen změna, kterou udělal on');
    });

    test('Poslat zákazníkovi výběrem stavu podá balík a výsledek ukáže karta; uložení bez změny stavu ho nepodá', async () => {
      const x = await zakazka();
      const otevrena = await stranka(x);
      const poslano = await uloz(otevrena, { stav: 'poslat_zakaznikovi', poznamka_obsluhy: 'obojí naráz' });
      assert.equal(poslano, `${await kam(x, 'saved=1&balik=podano')}#pletarky`);
      const { tracking_number: cislo } = (await sql`SELECT tracking_number FROM shop_orders WHERE id = ${x.order}`)[0];
      assert.match(cislo, /^Z\d{10}$/);
      assert.deepEqual([(await poptavka(x.id)).poznamka_obsluhy, web.kolik(x.order), await zmeny(x)], ['obojí naráz', 1, [['prize_odeslana', 'poslat_zakaznikovi', u.R.id]]]);
      const html = await (await u.R.req.get(poslano)).text();
      assert.match(html, /data-balik-hlaska>✓ Balík je podaný, číslo zásilky Z \d{3} \d{3} \d{4}\./);
      assert.ok(html.indexOf('✓ Uloženo</div>') > html.indexOf('id="pletarky"'), 'stránka skočí na kartu, Uloženo je v ní');
      // Druhé klepnutí na Uložit z téže stránky i uložení poznámky potom.
      assert.equal(await uloz(otevrena, { stav: 'poslat_zakaznikovi' }), await kam(x, 'saved=1'));
      const bezBaliku = await zakazka({ stav: 'poslat_zakaznikovi' });
      assert.equal(await uloz(await stranka(bezBaliku), { poznamka_obsluhy: 'jen poznámka' }), await kam(bezBaliku, 'saved=1'));
      assert.deepEqual([web.kolik(x.order), web.kolik(bezBaliku.order), (await zmeny(x)).length], [1, 0, 1]);
      // Chyba webu: stav platí a karta řekne, co s balíkem.
      const chyba = await zakazka();
      web.chovani.set(chyba.order, { status: 502, chyba: 'Zásilkovna neodpovídá.' });
      assert.equal(await uloz(await stranka(chyba), { stav: 'poslat_zakaznikovi' }), `${await kam(chyba, 'saved=1&balik=chyba-webu')}#pletarky`);
      assert.equal((await poptavka(chyba.id)).stav, 'poslat_zakaznikovi');
    });

    test('po stornu a s balíkem, který odešel dřív, se uloží zbytek, stav zůstane a karta řekne proč', async () => {
      for (const [kod, objednavka, text] of [
        ['storno', { status: 'Stornována' }, 'Objednávka je stornovaná, balík se nepodává.'],
        ['odesel-driv', { tracking_number: `Z${zk.r.replace(/\D/g, '')}123456`, packet_status: 'departed' }, 'Balík z objednávky už odešel dřív a hotový kus v něm není. Nejdřív zapište číslo nové zásilky.'],
      ]) {
        const x = await zakazka({ objednavka });
        const poslano = await uloz(await stranka(x), { stav: 'poslat_zakaznikovi', poznamka_obsluhy: 'zbytek' });
        assert.equal(poslano, `${await kam(x, `saved=bez-stavu&balik=${kod}`)}#pletarky`);
        const po = await poptavka(x.id);
        assert.deepEqual([po.stav, po.poznamka_obsluhy, web.kolik(x.order), await zmeny(x)], ['prize_odeslana', 'zbytek', 0, []], kod);
        const html = await (await u.R.req.get(poslano)).text();
        assert.ok(html.includes('Uloženo, jen stav poptávky zůstal, jak byl.') && html.includes(text), kod);
      }
    });

    test('stránka bez pred_stav (otevřená před nasazením) se porovná se stavem na začátku požadavku', async () => {
      const x = await zakazka();
      const { akce, pole: { pred_stav: _, ...pole } } = await stranka(x);
      assert.equal(await uloz({ akce, pole }, { poznamka_obsluhy: 'stará stránka' }), await kam(x, 'saved=1'));
      assert.deepEqual([(await poptavka(x.id)).stav, await zmeny(x)], ['prize_odeslana', []]);
      assert.equal(await uloz({ akce, pole }, { stav: 'hotova' }), await kam(x, 'saved=1'));
      assert.deepEqual([(await poptavka(x.id)).stav, await zmeny(x)], ['hotova', [['prize_odeslana', 'hotova', u.R.id]]]);
      // Stav se změnil až mezi načtením a zámkem: nic se nepřepíše.
      const y = await zakazka();
      const stara = await stranka(y);
      delete stara.pole.pred_stav;
      for (const [zmena, cekam] of [[{ poznamka_obsluhy: 'jen poznámka' }, 'saved=1'], [{ stav: 'domlouva_se' }, 'error=stavJinak&upravit=1']]) {
        await mezitim(y, 'prize_odeslana');
        const drzitel = await drzet((tx) => tx`SELECT 1 FROM poptavky WHERE id = ${y.id} FOR UPDATE`, { pak: (tx) => tx`UPDATE poptavky SET stav = 'odeslana_zakaznikovi' WHERE id = ${y.id}` });
        try {
          const ulozeni = uloz(stara, zmena);
          assert.equal(await ceka(drzitel.pid), true, 'uložení čeká na zámek');
          await drzitel.pustit();
          assert.equal(await ulozeni, await kam(y, cekam));
        } finally {
          await drzitel.konec();
        }
        assert.equal((await poptavka(y.id)).stav, 'odeslana_zakaznikovi', cekam);
      }
    });

    test('uložení × tlačítko Poslat zákazníkovi naráz: jeden balík a jeden posun, druhý nic nepřepíše', async () => {
      for (const tlacitkoPrvni of [true, false]) {
        const x = await zakazka();
        const otevrena = await stranka(x);
        const videno = (await (await u.P.req.get(await verejna(sql, `${CESTA}/${x.id}`))).text()).match(/name="videno" value="([^"]+)"/)[1];
        const klep = async () => (await u.P.req.post(`${CESTA}/${x.id}/pletarky/poslat-zakaznikovi`, { videno })).headers.get('location');
        const ulozeni = () => uloz(otevrena, { stav: 'poslat_zakaznikovi', poznamka_obsluhy: 'souběh' });
        // Poptávku drží jiné spojení, obě akce se na serveru postaví za něj v daném pořadí.
        const drzitel = await drzet((tx) => tx`SELECT 1 FROM poptavky WHERE id = ${x.id} FOR UPDATE`);
        let vysledky;
        try {
          const prvni = tlacitkoPrvni ? klep() : ulozeni();
          assert.ok(await ceka(drzitel.pid), 'první stojí na zámku');
          const druhy = tlacitkoPrvni ? ulozeni() : klep();
          assert.ok(await ceka(drzitel.pid, 2), 'druhý stojí za ním');
          await drzitel.pustit();
          vysledky = await Promise.all([prvni, druhy]);
        } finally {
          await drzitel.konec();
        }
        // Uložení, které stav posunulo, podává až po commitu: balík mohlo mezitím podat tlačítko.
        const dotazy = vysledky.map((v) => v.split('?')[1]);
        if (tlacitkoPrvni) assert.deepEqual(dotazy, ['balik=podano#pletarky', 'saved=1']);
        else assert.ok(['saved=1&balik=podano#pletarky balik=uz-ma#pletarky', 'saved=1&balik=uz-ma#pletarky balik=podano#pletarky'].includes(dotazy.join(' ')), dotazy.join(' '));
        const po = await poptavka(x.id);
        assert.deepEqual([po.stav, po.poznamka_obsluhy, web.kolik(x.order), (await zmeny(x)).length], ['poslat_zakaznikovi', 'souběh', 1, 1]);
      }
    });

    test('ručně na Odeslaná zákazníkovi: vybrané se doplní den předání, uložený zůstane, bez změny stavu nic', async () => {
      const predano = async (x) => (await sql`SELECT predano_at FROM poptavky_pletarky WHERE id = ${x.o}`)[0].predano_at;
      const x = await zakazka({ stav: 'poslat_zakaznikovi' });
      const jina = await zk.oslov(x.p, await zk.pletarka(dilna), { stav: 'nevybrana' });
      await uloz(await stranka(x), { stav: 'odeslana_zakaznikovi' });
      assert.ok(Math.abs(Date.now() - await predano(x)) < 60_000);
      assert.equal((await sql`SELECT predano_at FROM poptavky_pletarky WHERE id = ${jina}`)[0].predano_at, null, 'nevybrané ne');
      const drive = new Date('2026-12-01T08:00:00Z');
      const zapsane = await zakazka({ stav: 'poslat_zakaznikovi', predano_at: drive });
      await uloz(await stranka(zapsane), { stav: 'odeslana_zakaznikovi' });
      assert.deepEqual(await predano(zapsane), drive);
      const bezZmeny = await zakazka({ stav: 'odeslana_zakaznikovi' });
      await uloz(await stranka(bezZmeny), { poznamka_obsluhy: 'x' });
      assert.equal(await predano(bezZmeny), null);
    });

    /** Obsluha vybere v úpravě stav a uloží. */
    async function vyber(x, stav) {
      const poslano = await uloz(await stranka(x), { stav });
      assert.equal((await poptavka(x.id)).stav, stav);
      return poslano;
    }

    test('vrácená z Odeslaná zákazníkovi před předání: den, který zapsala jen tahle volba, zmizí; ostatní dny zůstanou', async () => {
      const den = async (x) => (await sql`SELECT predano_at FROM poptavky_pletarky WHERE id = ${x.o}`)[0].predano_at;
      for (const zpatky of ['objednana', 'prize_odeslana', 'poslat_zakaznikovi']) {
        for (const pres of [[], ['hotova']]) {
          const x = await zakazka({ stav: 'poslat_zakaznikovi' });
          await vyber(x, 'odeslana_zakaznikovi');
          const prvni = await den(x);
          for (const stav of pres) await vyber(x, stav);
          assert.deepEqual(await den(x), prvni, 'Hotová den nechá');
          await vyber(x, zpatky);
          assert.equal(await den(x), null, [...pres, zpatky].join(' → '));
          await vyber(x, 'odeslana_zakaznikovi');
          assert.ok(await den(x) > prvni, 'nové předání má nový den');
        }
      }
      // Den z karty nebo od dopravce není z volby stavu, ani když se poptávka přepnula ve stejnou chvíli.
      const drive = new Date('2026-12-01T08:00:00Z');
      const zapsane = await zakazka({ stav: 'poslat_zakaznikovi', predano_at: drive });
      await vyber(zapsane, 'odeslana_zakaznikovi');
      await vyber(zapsane, 'poslat_zakaznikovi');
      assert.deepEqual(await den(zapsane), drive);
      // Kus má zákazník: předaný byl, i když den zapsala volba stavu.
      const prevzate = await zakazka({ stav: 'poslat_zakaznikovi' });
      await vyber(prevzate, 'odeslana_zakaznikovi');
      const predane = await den(prevzate);
      await sql`UPDATE poptavky_pletarky SET doruceno_at = NOW() WHERE id = ${prevzate.o}`;
      await vyber(prevzate, 'poslat_zakaznikovi');
      assert.deepEqual(await den(prevzate), predane);
    });

    test('podruhé Poslat zákazníkovi výběrem stavu: balík zůstane jeden a pletařka dostane číslo znovu; po návratu z Odeslaná ho má', async () => {
      const kod = async (x) => (await sql`SELECT id, klic, odeslano_at IS NOT NULL AS odeslana FROM pletarky_zpravy WHERE osloveni_id = ${x.o} AND druh = 'kod'`).map((m) => ({ ...m }));
      const x = await zakazka();
      await vyber(x, 'poslat_zakaznikovi');
      const [prvni] = await kod(x);
      assert.equal(prvni.odeslana, true);
      await vyber(x, 'prize_odeslana');
      assert.deepEqual(await kod(x), [prvni], 'zpátky nic neposílá ani nemaže');
      assert.equal(await vyber(x, 'poslat_zakaznikovi'), `${await kam(x, 'saved=1&balik=uz-ma')}#pletarky`);
      const [stara, druha, ...dalsi] = (await kod(x)).sort((m, n) => m.id - n.id);
      assert.deepEqual([stara, druha.klic, druha.odeslana, dalsi.length, web.kolik(x.order)], [{ ...prvni, klic: `${prvni.klic}|${prvni.id}` }, prvni.klic, true, 0, 1]);
      await vyber(x, 'odeslana_zakaznikovi');
      await vyber(x, 'poslat_zakaznikovi');
      assert.deepEqual((await kod(x)).sort((m, n) => m.id - n.id), [stara, druha], 'kus jen ještě neodešel, číslo zná');
      assert.equal(dalsiKrok((await nactiZakazky(sql, { poptavkaIds: [x.id] }))[0]).kod, 'podani');
    });

    test('návrat z Odeslaná zákazníkovi na Poslat zákazníkovi balík sám nepodá: nabídne ho až karta', async () => {
      const x = await zakazka();
      await vyber(x, 'odeslana_zakaznikovi');
      await vyber(x, 'poslat_zakaznikovi');
      assert.equal(web.kolik(x.order), 0);
      const [p] = await sql`SELECT stav FROM poptavky WHERE id = ${x.id}`;
      assert.equal(p.stav, 'poslat_zakaznikovi');
    });

    test('předaná jinému zároveň s Poslat zákazníkovi: balík se podá a výsledek řekne seznam, bez čísla zásilky', async () => {
      const x = await zakazka();
      const bez = await sql`UPDATE shop_poptavky SET vyrizuje = ${u.S.id} WHERE shop_id = ${dilna.id} RETURNING shop_id`;
      assert.equal(bez.length, 1);
      await sql`UPDATE poptavky SET vyrizuje = ${u.R.id} WHERE id = ${x.id}`;
      try {
        const poslano = await uloz(await stranka(x), { stav: 'poslat_zakaznikovi', vyrizuje: u.S.public_id });
        assert.equal(poslano, `${CESTA}?presunuto=1&balik=podano`);
        assert.equal(web.kolik(x.order), 1);
        const html = await (await u.R.req.get(poslano)).text();
        assert.match(html, /data-balik-hlaska>✓ Balík je podaný\.<\/div>/);
        const { tracking_number: cislo } = (await sql`SELECT tracking_number FROM shop_orders WHERE id = ${x.order}`)[0];
        assert.ok(!html.includes(cislo) && !html.includes(cislo.slice(1, 4) + ' ' + cislo.slice(4, 7)), 'poptávku už nevidí');
        assert.ok(!(await (await u.R.req.get(`${CESTA}?balik=podano`)).text()).includes('data-balik-hlaska'), 'jen po uložení mimo rozsah');
      } finally {
        await sql`UPDATE shop_poptavky SET vyrizuje = ${u.R.id} WHERE shop_id = ${dilna.id}`;
      }
    });

    test('e-shop bez výrobních kroků: pole pred_stav nic neznamená, zapíše se stav z formuláře', async () => {
      const x = await vloz('zp', { shop: sys.A.id, vyrizuje: u.R.id });
      const { akce, pole } = await stranka(x);
      assert.ok(!('pred_stav' in pole));
      await mezitim(x, 'domlouva_se');
      assert.match(await uloz({ akce, pole }, { pred_stav: 'nova', poznamka_obsluhy: 'x' }), /\?saved=1$/);
      assert.deepEqual([(await poptavka(x.id)).stav, await zmeny(x)], ['nova', [['domlouva_se', 'nova', u.R.id]]]);
    });
  });

  test('založení poptávky a uložení nastavení systému drží týž zámek systému a čtou až po něm', async () => {
    // Zámek je advisory podle id e-shopu, ne řádek nastavení: drží i u systému,
    // který řádek ještě nemá. Tady C; na konci zase bez člověka (push test čeká nikoho).
    const zamek = (vyhradne) => (tx) => (vyhradne
      ? tx`SELECT pg_advisory_xact_lock(${ZAMEK_SYSTEMU_POPTAVEK}::int, ${sys.C.id}::int)`
      : tx`SELECT pg_advisory_xact_lock_shared(${ZAMEK_SYSTEMU_POPTAVEK}::int, ${sys.C.id}::int)`);
    const drzitele = [];
    try {
      // 1) Rozepsané založení (sdílený zámek, poptávka ještě nepotvrzená): uložení
      //    nastavení počká a převede i ji, protože převádí až po zámku.
      const id = `sys${r}zamek`;
      const zalozeni = await drzet(zamek(false), {
        uvnitr: tx => tx`INSERT INTO poptavky (id, cislo, shop_id, zdroj, jmeno, email, smazat_po)
          VALUES (${id}, ${`SYS${r}-zamek`}, ${sys.C.id}, 'eshop', ${`Zamek ${r}`}, ${`zamek-${r}@example.invalid`}, CURRENT_DATE + 365)`,
      });
      drzitele.push(zalozeni);
      const { detail, akce, pole } = await formularNastaveni(sys.C);
      const ulozeni = u.P.req.post(akce, { ...pole, vyrizuje: u.S.public_id });
      assert.equal(await ceka(zalozeni.pid), true, 'uložení nastavení čeká na zámek systému');
      await zalozeni.pustit();
      const kam = (await ulozeni).headers.get('location');
      assert.ok(kam.startsWith(`${detail}?`), `${kam}: zpět na veřejnou adresu nastavení`);
      assert.match(kam, /saved=1&prevedeno=[1-9]\d*/);
      assert.equal((await poptavka(id)).vyrizuje, u.S.id, 'poptávka založená během čekání přešla na nového člověka');

      // 2) Rozepsané uložení nastavení (výhradní zámek, nový člověk ještě nepotvrzený):
      //    založení poptávky počká a dostane nového člověka, protože ho čte až po zámku.
      const nastaveni = await drzet(zamek(true), {
        uvnitr: tx => tx`UPDATE shop_poptavky SET vyrizuje = ${u.R.id} WHERE shop_id = ${sys.C.id}`,
      });
      drzitele.push(nastaveni);
      const nova = zalozPoptavku(sql, { shopId: sys.C.id, zdroj: 'eshop', jmeno: `Zamek ${r}`, email: `zamek-${r}@example.invalid` });
      assert.equal(await ceka(nastaveni.pid), true, 'založení čeká na zámek systému');
      await nastaveni.pustit();
      assert.equal((await poptavka((await nova).id)).vyrizuje, u.R.id, 'nová poptávka dostala člověka z rozepsaného uložení');
    } finally {
      for (const d of drzitele) await d.konec();
      await sql`UPDATE shop_poptavky SET vyrizuje = NULL WHERE shop_id = ${sys.C.id}`;
    }
  });

  test('push o nové poptávce: člověk systému; bez něj a u SEIL jednatel', async () => {
    const nasi = new Set(Object.values(u).map(x => x.id));
    const prijemci = async (shopId) => {
      const { vyber } = await vyberPrijemcuPoptavky(sql, shopId);
      const ids = await prijemciPushe(sql, { pravo: PRAVO_POPTAVKY, pref: 'nova_poptavka', vyber });
      return ids.filter(id => nasi.has(id)).sort((x, y) => x - y);
    };
    assert.deepEqual(await prijemci(sys.A.id), [u.R.id], 'jen člověk systému, jednatel ne');
    assert.deepEqual(await prijemci(sys.C.id), [u.P.id], 'systém bez člověka: kdo vidí všechny (ne A2 bez podpráva)');
    assert.deepEqual(await prijemci(null), [u.P.id], 'poptávka bez e-shopu: jednatel');

    // Neaktivní nebo bez práva = jako nikdo; nastavení systému to u člověka řekne.
    const nastaveniC = async () => (await u.P.req.get(`${await nastaveniSystemu(sys.C)}?tab=poptavky`)).text();
    await sql`UPDATE shop_poptavky SET vyrizuje = ${u.X.id} WHERE shop_id = ${sys.C.id}`;
    assert.deepEqual(await prijemci(sys.C.id), [u.P.id], 'neaktivní člověk systému');
    assert.match(await nastaveniC(), /\(neaktivní\): nové poptávky nedostane/);
    await sql`UPDATE shop_poptavky SET vyrizuje = ${u.N.id} WHERE shop_id = ${sys.C.id}`;
    assert.deepEqual(await prijemci(sys.C.id), [u.P.id], 'člověk bez práva na Přijaté poptávky');
    assert.match(await nastaveniC(), /\(bez práva Přijaté poptávky\): nové poptávky nedostane/);
    await sql`UPDATE shop_poptavky SET vyrizuje = NULL WHERE shop_id = ${sys.C.id}`;

    // Člověk systému s vypnutým typem: jednatel nedostane nic navíc.
    await sql`INSERT INTO user_notification_prefs (user_id, notify_nova_poptavka) VALUES (${u.R.id}, FALSE)
              ON CONFLICT (user_id) DO UPDATE SET notify_nova_poptavka = FALSE`;
    assert.deepEqual(await prijemci(sys.A.id), [], 'vypnul si to, jednatel záložně ne');
    await sql`DELETE FROM user_notification_prefs WHERE user_id = ${u.R.id}`;

    // Poptávku zapsal sám člověk systému: push nikomu, ani jednateli. Jinak se
    // o push pokusí (v testu bez VAPID klíčů neodejde a zapíše varování).
    const zaznam = () => {
      const z = { warn: 0, error: 0 };
      return { z, log: { warn: () => { z.warn++; }, error: () => { z.error++; }, info() {} } };
    };
    const p0 = { id: `sys${r}push`, cislo: 'X' };
    let { z, log } = zaznam();
    await pushNovaPoptavka(sql, p0, { shopId: sys.A.id, eshop: 'A', kdo: 'K', typ: 'T', krome: u.R.id, log });
    assert.deepEqual(z, { warn: 0, error: 0 }, 'autor je člověk systému');
    ({ z, log } = zaznam());
    await pushNovaPoptavka(sql, p0, { shopId: sys.A.id, eshop: 'A', kdo: 'K', typ: 'T', krome: u.S.id, log });
    assert.deepEqual(z, { warn: 1, error: 0 }, 'jiný autor: pokus o push');
    ({ z, log } = zaznam());
    await pushNovaPoptavka(sql, p0, { eshop: 'A', kdo: 'K', typ: 'T', log });
    assert.deepEqual(z, { warn: 0, error: 1 }, 'bez shopId se neodešle nikomu a zapíše chybu');
  });

  test('Přístupy: podpráva Všechny systémy jen pro správce, zastaralá stránka nic neuloží', async () => {
    const Q = await uzivatel('Q', { admin: true });
    const html = await (await u.P.req.get('/lide/pristupy')).text();
    assert.match(html, new RegExp(`name="acc__${Q.id}__ucetnictvi\\.poptavky-vse"`));
    const radekR = new RegExp(`class="access-check access-check-sub"[^>]*name="acc__${u.R.id}__ucetnictvi\\.poptavky-vse"[^>]*disabled`);
    assert.match(html, radekR, 'člen týmu ji má zamčenou');
    const verze = /name="acc_verze" value="([0-9a-f]+)"/.exec(html)?.[1];
    assert.ok(verze, 'formulář nese otisk katalogu');

    const uloz = (klice, { kdo = Q, acc_verze = verze } = {}) => u.P.req.post('/lide/pristupy', {
      acc_user: String(kdo.id), ...(acc_verze ? { acc_verze } : {}),
      ...Object.fromEntries(klice.map(k => [`acc__${kdo.id}__${k}`, 'on'])),
    });
    await uloz(['ucetnictvi.poptavky', 'ucetnictvi.poptavky-vse']);
    const stav = async (kdo = Q) => Object.fromEntries((await sql`
      SELECT access_key, allowed FROM user_access WHERE user_id = ${kdo.id}
         AND access_key IN ('ucetnictvi.poptavky', 'ucetnictvi.poptavky-vse')`).map(x => [x.access_key, x.allowed]));
    assert.deepEqual(await stav(), { 'ucetnictvi.poptavky': true, 'ucetnictvi.poptavky-vse': true });
    assert.equal((await Q.req.get(await verejna(sql, `${CESTA}/${pop.b.id}`))).status, 200);

    // Stránka otevřená před nasazením nového klíče by ho všem vypnula: neuloží se nic.
    for (const stara of [null, '000000000000']) {
      const res = await uloz(['ucetnictvi.poptavky'], { acc_verze: stara });
      assert.equal(res.headers.get('location'), '/lide/pristupy?error=zastarale');
      assert.deepEqual(await stav(), { 'ucetnictvi.poptavky': true, 'ucetnictvi.poptavky-vse': true }, `otisk ${stara}`);
    }
    assert.match(await (await u.P.req.get('/lide/pristupy?error=zastarale')).text(), /Nic se neuložilo/);

    await uloz(['ucetnictvi.poptavky']);
    assert.deepEqual(await stav(), { 'ucetnictvi.poptavky': true, 'ucetnictvi.poptavky-vse': false });
    assert.equal((await Q.req.get(await verejna(sql, `${CESTA}/${pop.b.id}`))).status, 404);

    // Podvržené zaškrtnutí u člena týmu se uloží, ale role ho nepustí.
    await uloz(['ucetnictvi.poptavky', 'ucetnictvi.poptavky-vse'], { kdo: u.R });
    assert.deepEqual(await stav(u.R), { 'ucetnictvi.poptavky': true, 'ucetnictvi.poptavky-vse': true });
    assert.equal((await u.R.req.get(await verejna(sql, `${CESTA}/${pop.b.id}`))).status, 404);

    // Karta člena: podprávo jen pro správce má u člena týmu zámek, u správce ne.
    const polozka = async (kdo) => {
      const html = await (await u.P.req.get(`/lide/tym/${kdo.public_id}?tab=pristupy`)).text();
      // Jen značky <li>: prosté '<li' by dělilo i u <line> v křížku.
      return html.split(/<li[\s>]/).find(x => x.includes('>Všechny systémy</span>')) ?? '';
    };
    const ZAMEK = 'M7 11V7a5 5 0 0 1 10 0v4';
    const KRIZEK = 'x1="18" y1="6"';
    assert.ok((await polozka(u.R)).includes(ZAMEK), 'člen týmu: zámek');
    const spravceBez = await polozka(u.A2);
    assert.ok(spravceBez.includes(KRIZEK) && !spravceBez.includes(ZAMEK), 'správce bez podpráva: křížek, ne zámek');
    assert.ok(!(await polozka(u.P)).includes(ZAMEK), 'správce s podprávem: bez zámku');
    assert.doesNotMatch(html, new RegExp(`name="acc__${Q.id}__ucetnictvi\\.poptavky-vse"[^>]*disabled`), 'správci jde podprávo zaškrtnout');

    // Podprávo bez zaškrtnuté položky se uloží vypnuté: po návratu Poptávek samo neožije.
    await uloz(['ucetnictvi.poptavky', 'ucetnictvi.poptavky-vse']);
    await uloz(['ucetnictvi.poptavky-vse']);
    assert.deepEqual(await stav(), { 'ucetnictvi.poptavky': false, 'ucetnictvi.poptavky-vse': false });
    await uloz(['ucetnictvi.poptavky']);
    assert.deepEqual(await stav(), { 'ucetnictvi.poptavky': true, 'ucetnictvi.poptavky-vse': false });
  });

  // Mění člověka systému A, proto až na konci.
  test('výměna člověka systému převede jeho a nepřiřazené poptávky, cizí nechá; bez člověka je uvolní', async () => {
    const nepr = await vloz('a0', { shop: sys.A.id });
    const cizi = await vloz('ap', { shop: sys.A.id, vyrizuje: u.P.id });
    const nastaveni = async () => (await formularNastaveni(sys.A)).pole;
    const { detail, akce, pole } = await formularNastaveni(sys.A);
    assert.equal(pole.vyrizuje, u.R.public_id, 'formulář nese současného člověka');

    // Člověk systému nastavení neotevře ani neuloží (jen správce), pod starou ani
    // veřejnou adresou; z odpovědi se veřejné ID nastavení nedozví.
    for (const s of [sys.A, sys.B]) await neprozradi(u.R, `${staraNastaveni(s)}?tab=poptavky`, 403, `člověk systému: nastavení ${s.name}`);
    for (const cesta of [akce, `${staraNastaveni(sys.A)}/poptavky`]) {
      assert.equal((await u.R.req.post(cesta, { ...pole, vyrizuje: u.R.public_id })).status, 403, cesta);
    }
    assert.equal((await sql`SELECT vyrizuje FROM shop_poptavky WHERE shop_id = ${sys.A.id}`)[0].vyrizuje, u.R.id, 'nic se nezměnilo');
    // Neznámé veřejné ID: nenalezeno i správci.
    assert.equal((await u.P.req.get(`/nastaveni/eshopy/${crypto.randomBytes(16).toString('hex')}?tab=poptavky`)).status, 404);

    const chyba = await u.P.req.post(akce, { ...pole, vyrizuje: u.N.public_id });
    assert.equal(chyba.headers.get('location'), `${detail}?tab=poptavky&error=poptavky-vyrizuje&upravit=1`, 'člověk bez práva na Přijaté poptávky ne');

    const res = await u.P.req.post(akce, { ...pole, vyrizuje: u.S.public_id });
    assert.ok(res.headers.get('location').startsWith(`${detail}?`), res.headers.get('location'));
    assert.match(res.headers.get('location'), /saved=1&prevedeno=\d+/);
    assert.equal((await sql`SELECT vyrizuje FROM shop_poptavky WHERE shop_id = ${sys.A.id}`)[0].vyrizuje, u.S.id);
    assert.equal((await poptavka(pop.a.id)).vyrizuje, u.S.id, 'poptávka původního člověka');
    assert.equal((await poptavka(nepr.id)).vyrizuje, u.S.id, 'nepřiřazená');
    assert.equal((await poptavka(cizi.id)).vyrizuje, u.P.id, 'cizí zůstane');
    const [udalost] = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${nepr.id} AND druh = 'vyrizuje'`;
    assert.match(udalost.text, /^Vyřizuje: nikdo → Sys S .*\(změna v nastavení systému\)$/);

    assert.equal((await u.R.req.get(await verejna(sql, `${CESTA}/${pop.a.id}`))).status, 404, 'původní člověk k ní ztratil přístup');
    assert.equal((await u.S.req.get(await verejna(sql, `${CESTA}/${cizi.id}`))).status, 200, 'nový vidí celý systém');

    // Uložit beze změny nic nepřevádí. Stránka otevřená před nasazením posílá na
    // starou adresu: projde taky a vrátí se na veřejnou.
    const znovu = await u.P.req.post(`${staraNastaveni(sys.A)}/poptavky`, await nastaveni());
    assert.equal(znovu.headers.get('location'), `${detail}?tab=poptavky&saved=1`);

    await u.P.req.post(akce, { ...(await nastaveni()), vyrizuje: '' });
    assert.equal((await poptavka(pop.a.id)).vyrizuje, null, 'bez člověka zůstane nepřiřazená');
    assert.equal((await poptavka(cizi.id)).vyrizuje, u.P.id);
    assert.equal((await u.S.req.get(await verejna(sql, `${CESTA}/${pop.a.id}`))).status, 404);
  });

  test('první uložení systému bez řádku nastavení: chyba nic nezaloží, platné převede nepřiřazené', async () => {
    const radek = async () => (await sql`SELECT * FROM shop_poptavky WHERE shop_id = ${sys.B.id}`)[0];
    assert.equal(await radek(), undefined, 'systém B řádek nemá');
    const { detail, akce, pole } = await formularNastaveni(sys.B);
    assert.equal(pole.vyrizuje, '', 'bez řádku nikdo');

    const chyba = await u.P.req.post(akce, { ...pole, vyrizuje: u.N.public_id });
    assert.equal(chyba.headers.get('location'), `${detail}?tab=poptavky&error=poptavky-vyrizuje&upravit=1`);
    assert.equal(await radek(), undefined, 'chyba nic nezaložila');

    const res = await u.P.req.post(akce, { ...pole, vyrizuje: u.S.public_id });
    assert.ok(res.headers.get('location').startsWith(`${detail}?`), res.headers.get('location'));
    assert.match(res.headers.get('location'), /saved=1&prevedeno=\d+/);
    assert.equal((await radek()).vyrizuje, u.S.id);
    assert.equal((await poptavka(pop.b.id)).vyrizuje, u.S.id, 'nepřiřazená poptávka systému přešla na nového');
    assert.equal((await u.S.req.get(await verejna(sql, `${CESTA}/${pop.b.id}`))).status, 200);
  });
});
