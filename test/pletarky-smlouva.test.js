// Souhlas pletařky s podmínkami spolupráce, platnost její nabídky a dohoda
// o ceně a termínu (src/pletarky-smlouva.js, src/pletarky-dohoda.js) a co na
// nich stojí v zápisu odpovědi (zapsatOdpoved v src/pletarky-zakazky.js).
//
//   • pravidla: kdo má souhlas, s IČO a bez něj, dokdy platí nabídka, jaká
//     cena a termín platí po potvrzení, po změně a s pozdější přízí, kdy smíme
//     odstoupit a na čem jsme, když zakázka skončí jinak než předáním;
//   • souhlas: otisk jména, e-mailu a IČO, chyby políček, který platí, zápis
//     obsluhou z e-mailu a kopie pletařce, lhůta profilu, co se stane po něm;
//   • znění pro smlouvu a nabídka poslaná bez něj;
//   • odpověď: se zněním jen s platným souhlasem, shodná jen se stejným zněním
//     a dokud platí, den a platnost od obsluhy;
//   • prodloužení nabídky a jiná cena nebo termín před potvrzením i po něm;
//   • souběhy: souhlas × smazání profilu, souhlas × schválení nabídky, dohoda ×
//     odesílané potvrzení, odpověď × nový souhlas, dvojklik.
//
// Odesílatel e-mailů i zpracování zakázek jsou podstrčené, nic neodchází.
// Jen smyšlené údaje na doméně pletarky-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-smlouva.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import {
  PLATNOST_NABIDKY_DNU, emailZmenyZakazky, maSouhlas, platiDo, platnaDohoda, prodlouzitNabidku, souhlasPlati, stavPodminek,
  ulozSouhlas, verzeSmlouvy, zapsatDohodu,
} from '../src/pletarky-smlouva.js';
import { odstoupitOd, vyporadani } from '../src/pletarky-dohoda.js';
import { zpracujZakazky } from '../src/pletarky-postup.js';
import { vybratPletarku, zapsatOdpoved } from '../src/pletarky-zakazky.js';
import { nastavStav, registrujUcetEshopu, smazatPletarku, zalozPletarku } from '../src/pletarky.js';
import { zalozNabidku, zamkniNabidky } from '../src/nabidky.js';
import { pletarkaProDoruceni } from '../src/nabidky-objednavka.js';
import { pridejMesice, zalozPoptavku } from '../src/poptavky.js';
import { zpravaPletarce } from '../src/email.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

const NOW = new Date();
const DNES = prazskeDatum(NOW);
const den = (n) => pridejDny(DNES, n);
const ZA_30 = den(30);
/** Znění podmínek: platné a novější. */
const ZNENI = den(-60);
const NOVE_ZNENI = den(-10);
const TERMIN = den(40);

const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';
const ZNACKA = Object.freeze({
  id: 1, slug: 'dilna', name: 'Dílna', url: 'https://www.pletarky-test.cz', email_from_name: 'Dílna', email_from_address: 'dilna@pletarky-test.cz',
  email_reply_to: 'obchod@pletarky-test.cz', email_accent_color: '',
});
const ZAKAZNIK = Object.freeze({ jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '+420 777 123 456', firma: '', ico: '' });

// ── Pravidla ───────────────────────────────────────────────────

describe('pravidla dohody', () => {
  test('souhlas: s IČO stačí jakýkoli, bez IČO k němu musí platit prohlášení; k nabídce i stejné znění', () => {
    const s = (data = {}) => ({ verze: ZNENI, potvrzeno: NOW, prohlaseni: true, prohlaseniDo: DNES, ...data });
    assert.equal(maSouhlas(null, { ico: '27082440', dnes: DNES }), false, 'nic neodsouhlasila');
    assert.equal(maSouhlas(undefined, { ico: '', dnes: DNES }), false);
    assert.equal(maSouhlas(s({ prohlaseniDo: null }), { ico: '27082440', dnes: DNES }), true, 's IČO prohlášení nepotřebuje');
    assert.equal(maSouhlas(s({ prohlaseniDo: den(-1) }), { ico: '27082440', dnes: DNES }), true);
    assert.equal(maSouhlas(s({ prohlaseniDo: null }), { ico: '', dnes: DNES }), false, 'bez IČO a bez prohlášení');
    assert.equal(maSouhlas(s(), { ico: '', dnes: DNES }), true, 'poslední den prohlášení ještě ano');
    assert.equal(maSouhlas(s({ prohlaseniDo: den(-1) }), { ico: '', dnes: DNES }), false, 'prohlášení starší než rok');

    assert.equal(souhlasPlati(s(), { verze: ZNENI, ico: '', dnes: DNES }), true);
    assert.equal(souhlasPlati(s(), { verze: NOVE_ZNENI, ico: '27082440', dnes: DNES }), false, 'odsouhlasila jiné znění');
    assert.equal(souhlasPlati(s({ prohlaseniDo: den(-1) }), { verze: ZNENI, ico: '', dnes: DNES }), false);
    assert.equal(souhlasPlati(null, { verze: ZNENI, ico: '27082440', dnes: DNES }), false);
  });

  test('platnost nabídky: uložená, jinak pražský den odpovědi + 30', () => {
    assert.equal(PLATNOST_NABIDKY_DNU, 30);
    assert.equal(platiDo({ plati_do: new Date('2026-12-05T00:00:00Z'), odpoved_at: new Date('2026-12-01T10:00:00Z') }), '2026-12-05');
    assert.equal(platiDo({ plati_do: null, odpoved_at: new Date('2026-12-01T10:00:00Z') }), '2026-12-31');
    assert.equal(platiDo({ plati_do: null, odpoved_at: new Date('2026-12-01T23:30:00Z') }), '2027-01-01', 've 23:30 UTC je v Praze další den');
    assert.equal(platiDo({ plati_do: null, odpoved_at: null }), null, 'neodpověděla');
  });

  test('platná dohoda: nabídka, potvrzení, poslední změna; pozdější příze posune jen termín z potvrzení', () => {
    const nabidka = { cena_prace: 1500, termin: new Date('2027-02-10T00:00:00Z'), potvrzeni: null, zmeny: [], prize_prijata_dne: null };
    const potvrzeni = { cena: 1600, termin: '2027-02-20', prizeDo: '2027-01-10' };
    const den1 = (d) => new Date(`${d}T00:00:00Z`);
    assert.deepEqual(platnaDohoda(nabidka), { cena: 1500, termin: '2027-02-10', posunuty: false });
    assert.deepEqual(platnaDohoda({ ...nabidka, prize_prijata_dne: den1('2027-03-01') }), { cena: 1500, termin: '2027-02-10', posunuty: false },
      'bez potvrzení není co posouvat');
    const p = { ...nabidka, potvrzeni };
    assert.deepEqual(platnaDohoda(p), { cena: 1600, termin: '2027-02-20', posunuty: false }, 'nezapsaná příze nic nemění');
    assert.deepEqual(platnaDohoda({ ...p, prize_prijata_dne: den1('2027-01-10') }), { cena: 1600, termin: '2027-02-20', posunuty: false }, 'přišla včas');
    assert.deepEqual(platnaDohoda({ ...p, prize_prijata_dne: den1('2027-01-05') }), { cena: 1600, termin: '2027-02-20', posunuty: false }, 'dřív termín nezkrátí');
    assert.deepEqual(platnaDohoda({ ...p, prize_prijata_dne: den1('2027-01-20') }), { cena: 1600, termin: '2027-03-02', posunuty: true }, 'o 10 dnů později');
    assert.deepEqual(platnaDohoda({ ...p, potvrzeni: { ...potvrzeni, prizeDo: null }, prize_prijata_dne: den1('2027-01-20') }),
      { cena: 1600, termin: '2027-02-20', posunuty: false }, 'potvrzení bez dne příze');
    const zmeny = [{ kdy: 'x', kdo: 1, cena: 1700, termin: '2027-02-25' }, { kdy: 'y', kdo: 1, cena: 1800, termin: '2027-03-15' }];
    assert.deepEqual(platnaDohoda({ ...p, zmeny, prize_prijata_dne: den1('2027-01-20') }), { cena: 1800, termin: '2027-03-15', posunuty: false },
      'domluvený termín už se neposouvá');
    // Změna jen ceny o termínu nic nedomluvila, příze, která dorazí až po ní, ho posune.
    const jenCena = { ...p, zmeny: [{ kdy: '2027-01-08T09:00:00.000Z', kdo: 1, cena: 1700, termin: '2027-02-20' }] };
    assert.deepEqual(platnaDohoda(jenCena), { cena: 1700, termin: '2027-02-20', posunuty: false }, 'příze ještě nedorazila');
    assert.deepEqual(platnaDohoda({ ...jenCena, prize_prijata_dne: den1('2027-01-20') }), { cena: 1700, termin: '2027-03-02', posunuty: true });
    const poPrizi = { ...p, zmeny: [{ ...jenCena.zmeny[0], kdy: '2027-01-20T09:00:00.000Z' }], prize_prijata_dne: den1('2027-01-20') };
    assert.deepEqual(platnaDohoda(poPrizi), { cena: 1700, termin: '2027-02-20', posunuty: false }, 'zapsaná po příchodu příze: o zpoždění už ví');
    assert.deepEqual(potvrzeni, { cena: 1600, termin: '2027-02-20', prizeDo: '2027-01-10' }, 'snímek zůstal');
  });

  test('odstoupit pro prodlení jde až 15. den po termínu, který platí teď', () => {
    const o = { cena_prace: 1500, termin: new Date('2027-02-10T00:00:00Z'), potvrzeni: null, zmeny: [], prize_prijata_dne: null };
    assert.equal(odstoupitOd(o), '2027-02-25', 'do 14 dnů po termínu ještě čekáme');
    const potvrzena = { ...o, potvrzeni: { cena: 1500, termin: '2027-02-20', prizeDo: '2027-01-10' } };
    assert.equal(odstoupitOd({ ...potvrzena, prize_prijata_dne: '2027-01-12' }), '2027-03-09', 'pozdější příze posune i tohle');
    assert.equal(odstoupitOd({ ...potvrzena, zmeny: [{ cena: 1500, termin: '2027-03-31' }] }), '2027-04-15');
    assert.equal(odstoupitOd({ ...o, termin: null }), null, 'bez termínu není od čeho počítat');
  });

  test('vypořádání: hotový kus celá odměna, rozdělaný část, po domluvě podle ní a za prodlení nic neslibujeme; příze zpátky, jen když je u ní', () => {
    const konec = (data) => { const v = vyporadani(data); return [v.odmena, v.vratitPrizi]; };
    assert.deepEqual(konec({}), ['cast', false], 'zrušená poptávka, nic jí neodešlo');
    assert.deepEqual(vyporadani(), { odmena: 'cast', vratitPrizi: false });
    assert.deepEqual(konec({ prize: true }), ['cast', true]);
    assert.deepEqual(konec({ kod: true, prize: true }), ['cela', true], 'hotový kus už zákazníkovi neposílá, pošle ho nám');
    assert.deepEqual(konec({ kod: true }), ['cela', true], 'hotový kus má poslat, i když o přízi záznam není');
    assert.deepEqual(konec({ predano: true, kod: true, prize: true }), ['cela', false], 'po předání nic vracet nemá');
    for (const duvod of ['vratila', 'dohoda']) assert.deepEqual(konec({ duvod, prize: true }), ['dohoda', true], duvod);
    assert.deepEqual(konec({ duvod: 'neozyva', prize: true }), ['cast', true], 'před koncem čekání platí 7.1');
    assert.deepEqual(konec({ duvod: 'neozyva', poLhute: true, prize: true }), [null, true]);
    assert.deepEqual(konec({ duvod: 'chyba', poLhute: true }), ['cast', false], 'naše chyba o odměnu nepřipraví');
    assert.deepEqual(konec({ duvod: 'neozyva', poLhute: true, predano: true }), ['cela', false], 'předaný kus zaplatíme vždycky');
  });

  test('vypořádání upleteného kusu, který nikam nejel: celá odměna, jen dohodu a odstoupení nemění; kus i zbytek příze zpátky', () => {
    const konec = (data) => { const v = vyporadani({ upleteno: true, ...data }); return [v.odmena, v.vratitPrizi]; };
    assert.deepEqual(konec({}), ['cela', true], 'kus má poslat, i když o přízi záznam není');
    assert.deepEqual(konec({ duvod: 'chyba', poLhute: true, prize: true }), ['cela', true]);
    assert.deepEqual(konec({ duvod: 'neozyva' }), ['cela', true]);
    for (const duvod of ['vratila', 'dohoda']) assert.deepEqual(konec({ duvod }), ['dohoda', true], duvod);
    assert.deepEqual(konec({ duvod: 'neozyva', poLhute: true }), [null, true]);
    assert.deepEqual(konec({ duvod: 'vratila', kod: true }), ['cela', true], 'číslo zásilky už má');
    assert.deepEqual(konec({ predano: true, prize: true }), ['cela', false]);
  });

  test('e-mail o změně zakázky: cena, termín a cesta i bez účtu; údaje ze zadání se escapují', () => {
    const zadani = { cislo: 'POP26-0042', coUplest: 'Svetr <M>' };
    const e = emailZmenyZakazky({ brand: ZNACKA, zadani, cena: 12500, termin: '2027-02-05', odkaz: ODKAZ, osloveniId: 17 });
    assert.equal(e.subject, 'Změna zakázky: Svetr <M> (POP26-0042)');
    const holy = e.html.replace(/<[^>]+>/g, '').replace(/&nbsp;| /g, ' ').replace(/\s+/g, ' ');
    assert.ok(holy.includes('podle naší domluvy platí: cena 12 500 Kč, předat dopravci nejpozději 5. 2. 2027. Ostatní zůstává podle závazného potvrzení.'), holy);
    assert.ok(holy.includes('Když něco nesedí, stačí odepsat na tento e-mail.'));
    assert.ok(e.html.includes(`href="${ODKAZ}/17"`) && e.html.includes('Otevřít zakázku'));
    assert.ok(!e.html.includes('Svetr <M>'));
    const platce = emailZmenyZakazky({ brand: ZNACKA, zadani, cena: 800, termin: '2027-02-05', platceDph: true });
    assert.ok(platce.html.includes('800 Kč bez DPH</strong>'), 'plátce DPH má cenu bez DPH');
    assert.ok(!platce.html.includes('Otevřít zakázku'), 'e-shop bez stránek pro pletařky je bez tlačítka');
    assert.ok(!e.html.includes('bez DPH'));
    for (const html of [e.html, platce.html, e.subject]) assert.ok(!html.includes('\u2014'), 'bez dlouhé pomlčky');
  });

  test('klíč opakování projde do odesílatele, bez něj e-mail zůstane, jaký byl', () => {
    const zprava = { brand: ZNACKA, to: 'pletarka@pletarky-test.cz', subject: 'Předmět', html: '<p>Text</p>' };
    assert.equal(zpravaPletarce({ ...zprava, idempotencyKey: 'pletarka-zmena-17-1' }).idempotencyKey, 'pletarka-zmena-17-1');
    assert.ok(!('idempotencyKey' in zpravaPletarce(zprava)));
  });

  test('zpracování zakázek nikdy nevyhodí', async () => {
    assert.equal(await zpracujZakazky(null, { osloveniIds: [1] }), undefined);
    assert.equal(await zpracujZakazky(null), undefined);
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('smlouva s pletařkou nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  const shopIds = [];
  const uzivatele = [];
  const shop = {};
  let sql;
  let autor;
  let poradi = 0;

  async function eshop(klic, { identita = true, odkaz = '' } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-sml-${klic}-${r}`}, ${`Test Smlouva ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${identita ? `Dílna ${r}` : ''}, ${identita ? `dilna-${r}@pletarky-test.cz` : ''}, ${identita ? `obchod-${r}@pletarky-test.cz` : ''})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_odkaz) VALUES (${s.id}, TRUE, ${odkaz})`;
    shop[klic] = s;
  }
  /** Nová pletařka, výchozí bez IČO: { id, email }. */
  async function pletarka({ s = shop.b, jmeno = 'Drahomíra', prijmeni = 'Smyšlená', registrovanaAt = null, smazatPo = null, ...profil } = {}) {
    const email = `sml-${r}-${++poradi}@pletarky-test.cz`;
    emaily.push(email);
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno, prijmeni, telefon: '+420 608 000 111' });
      return zalozPletarku(tx, { contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', emailOverenAt: new Date(), registrovanaAt, smazatPo, profil });
    });
    return { ...p, email };
  }
  const poptavka = (s = shop.b) => zalozPoptavku(sql, {
    shopId: s.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: NOW, predlohaPletarkam: false,
    typ: 'Upletení', nazev: `Svetr: ${ZAKAZNIK.jmeno}`, ...ZAKAZNIK, zprava: '', udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }], polozky: [],
  }, { prilohy: [] });
  /** Oslovení přímo v tabulce; nabídka a výběr s cenou 1 500, termínem a odpovědí teď. Vrací id. */
  async function osloveni(p, pl, stav = 'odeslano', sloupce = {}) {
    const nabidka = ['nabidla', 'vybrana'].includes(stav);
    const [o] = await sql`
      INSERT INTO poptavky_pletarky ${sql({
        poptavka_id: p.id, pletarka_id: pl.id, stav, cena_prace: nabidka ? 1500 : null, termin: nabidka ? TERMIN : null,
        odeslano_at: new Date(NOW.getTime() - 3 * 86_400_000), odpoved_at: nabidka ? NOW : null, ...sloupce,
      })} RETURNING id`;
    return Number(o.id);
  }
  /** Vybraná se závazným potvrzením; vrací { p, pl, o }. */
  async function potvrzena({ s = shop.b, snimek = {}, ...sloupce } = {}) {
    const [p, pl] = [await poptavka(s), await pletarka({ s })];
    const potvrzeni = { cislo: p.cislo, cena: 1500, termin: TERMIN, prizeDo: den(10), pletarkaPlatceDph: false, ...snimek };
    return { p, pl, o: await osloveni(p, pl, 'vybrana', { potvrzeni: sql.json(potvrzeni), potvrzeno_at: NOW, ...sloupce }) };
  }

  const radek = async (id) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${id}`)[0];
  const souhlasy = (pl) => sql`
    SELECT verze::text AS verze, potvrzeno_at, zdroj, zapsal, vlastnictvi, prohlaseni, ico, jmeno, email FROM pletarky_podminky WHERE pletarka_id = ${pl.id} ORDER BY id`;
  const udalosti = async (p) => (await sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = 'pletarky' ORDER BY id`).map((u) => [u.text, u.detail, u.created_by]);
  const zprava = async (o, data = {}) => (await sql`
    INSERT INTO pletarky_zpravy ${sql({ osloveni_id: o, druh: 'potvrzeni', data: sql.json({ cena: 1500 }), ...data })} RETURNING id`)[0].id;
  const zpravy = async (o) => (await sql`SELECT id FROM pletarky_zpravy WHERE osloveni_id = ${o} ORDER BY id`).map((x) => x.id);

  /** Podstrčené zpracování zakázek: co dostalo a kolik souhlasů v tu chvíli vidí jiné spojení. */
  function zpracovani(pred = async () => {}) {
    const volani = [];
    const zpracuj = async (_sql, parametry) => {
      volani.push(parametry.osloveniIds);
      await pred(parametry);
    };
    return { zpracuj, volani };
  }
  function postak({ selze = false } = {}) {
    const odeslane = [];
    const posli = async (z) => {
      const parametry = zpravaPletarce(z);
      odeslane.push(parametry);
      if (selze) throw new Error(`Resend error: adresa ${parametry.to} odmítnuta`);
      return { id: 'test' };
    };
    return { posli, odeslane };
  }
  function pushe() {
    const volani = [];
    return { volani, push: async (_sql, q) => { volani.push(q.id); return { odeslano: 1, selhalo: 0, duvod: '' }; } };
  }
  function logovac() {
    const zapsano = [];
    const zapis = (...x) => zapsano.push(x);
    return { log: { info: zapis, warn: zapis, error: zapis }, zapsano };
  }
  /** V logu ani v historii není nic, podle čeho se dá někdo najít. */
  function bezOsob(co, pl, popis) {
    const t = JSON.stringify(co);
    for (const udaj of ['Drahomíra', 'Smyšlená', pl.email, 'Nováková', '27082440']) assert.ok(!t.includes(udaj), `${popis}: obsahuje ${udaj}`);
  }

  /** Výsledek práce, nebo 'čeká', když nedoběhne hned (test by jinak visel). */
  async function hned(prace) {
    let casovac;
    const cas = new Promise((res) => { casovac = setTimeout(res, 3000, 'čeká'); });
    try { return await Promise.race([prace, cas]); } finally { clearTimeout(casovac); }
  }
  /** Zpracování, které doběhne až po pust(). */
  function pozastavene(pred) {
    let pust;
    const brana = new Promise((res) => { pust = res; });
    return { ...zpracovani(async () => { await pred?.(); await brana; }), pust };
  }

  const VSE = Object.freeze({ verze: ZNENI, podminky: true, vlastnictvi: true, prohlaseni: true });
  const souhlas = (pl, data = {}, volby = {}, spojeni = sql) => ulozSouhlas(spojeni, pl, { ...VSE, ...data }, {
    zdroj: 'ucet', posli: postak().posli, zpracuj: zpracovani().zpracuj, ...volby,
  });
  const odpovez = (o, data = {}, spojeni = sql) => zapsatOdpoved(spojeni, { osloveniId: o, zajem: true, cena: 1500, termin: TERMIN, push: pushe().push, ...data });
  const prodluz = (o, data = {}, spojeni = sql) => prodlouzitNabidku(spojeni, { osloveniId: o, zpracuj: zpracovani().zpracuj, ...data });
  const dohodni = (o, data = {}, spojeni = sql) => zapsatDohodu(spojeni, {
    osloveniId: o, cena: 1800, termin: den(50), uzivatelId: autor, posli: postak().posli, zpracuj: zpracovani().zpracuj, ...data,
  });
  const zamekPoptavky = (p) => (tx) => tx`SELECT id FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
  // Zápis souhlasu se zastaví až na vložení řádku, když už drží profil.
  const zamekSouhlasu = (tx) => tx`LOCK TABLE pletarky_podminky IN SHARE MODE`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await eshop('b', { odkaz: ODKAZ });
    await eshop('neuplna', { identita: false });
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin, first_name, last_name)
      VALUES (${`sml-obsluha-${r}@pletarky-test.cz`}, 'x', TRUE, FALSE, 'Olga', 'Obsluhová') RETURNING id`;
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

  // ── Souhlas ──────────────────────────────────────────────────

  test('stav podmínek: poslední souhlas a prohlášení rok od posledního, které dala; v mapě je každé id', async () => {
    const [a, b, c] = [await pletarka(), await pletarka(), await pletarka()];
    const vloz = (pl, verze, kdy, prohlaseni) => sql`
      INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi, prohlaseni) VALUES (${pl.id}, ${verze}, ${kdy}, 'ucet', TRUE, ${prohlaseni})`;
    await vloz(a, '2026-05-01', '2026-06-01T10:00:00Z', true);
    await vloz(a, '2026-10-01', '2026-10-05T10:00:00Z', false);
    // Stejný okamžik: rozhodne pozdější řádek. Půl hodiny po pražské půlnoci je už další den.
    await vloz(b, '2026-01-01', '2026-02-28T23:30:00Z', true);
    await vloz(b, '2026-01-02', '2026-02-28T23:30:00Z', true);
    const stavy = await stavPodminek(sql, [a.id, b.id, c.id, a.id]);
    assert.deepEqual([...stavy], [
      [a.id, { verze: '2026-10-01', potvrzeno: new Date('2026-10-05T10:00:00Z'), prohlaseni: false, prohlaseniDo: '2027-06-01' }],
      [b.id, { verze: '2026-01-02', potvrzeno: new Date('2026-02-28T23:30:00Z'), prohlaseni: true, prohlaseniDo: '2027-03-01' }],
      [c.id, null],
    ]);
    assert.equal((await stavPodminek(sql, [])).size, 0);
  });

  test('souhlas z účtu: uloží znění a otisk jména, e-mailu a IČO; opakovat jde, řádky se jen připisují', async () => {
    const [bez, s] = [await pletarka(), await pletarka({ ico: '27082440', jmeno: 'Božena', prijmeni: 'Tichá' })];
    const { log, zapsano } = logovac();
    const v = await souhlas(bez, {}, { now: NOW, log });
    assert.deepEqual([v.ok, v.podminky], [true, { verze: ZNENI, potvrzeno: NOW, prohlaseni: true, prohlaseniDo: pridejMesice(DNES, 12) }]);
    assert.deepEqual([...await souhlasy(bez)].map((x) => ({ ...x })), [{
      verze: ZNENI, potvrzeno_at: NOW, zdroj: 'ucet', zapsal: null, vlastnictvi: true, prohlaseni: true, ico: '', jmeno: 'Drahomíra Smyšlená', email: bez.email,
    }]);
    bezOsob(zapsano, bez, 'log');

    // S IČO je prohlášení navíc: ukládá se FALSE, i kdyby přišlo.
    assert.deepEqual((await souhlas(s)).podminky.prohlaseni, false);
    assert.deepEqual((await souhlas(s, { prohlaseni: undefined })).ok, true, 's IČO se na něj neptá');
    assert.deepEqual((await souhlasy(s)).map((x) => [x.prohlaseni, x.ico, x.jmeno]), [[false, '27082440', 'Božena Tichá'], [false, '27082440', 'Božena Tichá']]);

    // Změna údajů v profilu starší otisk nepřepíše.
    await sql`UPDATE crm_contact_shops SET first_name = 'Draha', last_name = 'Přejmenovaná' WHERE contact_id = ${bez.contact_id}`;
    await souhlas(bez, { verze: NOVE_ZNENI });
    assert.deepEqual((await souhlasy(bez)).map((x) => [x.verze, x.jmeno]), [[ZNENI, 'Drahomíra Smyšlená'], [NOVE_ZNENI, 'Draha Přejmenovaná']]);
  });

  test('souhlas: všechna políčka povinná, znění skutečné a ne budoucí; starší znění projde a platí', async () => {
    const [bez, s] = [await pletarka(), await pletarka({ ico: '27082440' })];
    for (const [pl, data, chyby] of [
      [bez, { podminky: false }, { podminky: 'povinne' }],
      [bez, { podminky: 'true', vlastnictvi: 1, prohlaseni: 'on' }, { podminky: 'povinne', vlastnictvi: 'povinne', prohlaseni: 'povinne' }],
      [bez, { prohlaseni: false }, { prohlaseni: 'povinne' }],
      [bez, { podminky: undefined, vlastnictvi: undefined, prohlaseni: undefined, verze: undefined },
        { podminky: 'povinne', vlastnictvi: 'povinne', prohlaseni: 'povinne', verze: 'neplatne' }],
      [s, { vlastnictvi: false, prohlaseni: false }, { vlastnictvi: 'povinne' }],
      [bez, { verze: '2026-02-30' }, { verze: 'neplatne' }],
      [bez, { verze: `${ZNENI}T00:00:00Z` }, { verze: 'neplatne' }],
      [bez, { verze: 20261201 }, { verze: 'neplatne' }],
      [bez, { verze: den(1) }, { verze: 'neplatne' }],
    ]) {
      assert.deepEqual(await souhlas(pl, data), { chyba: 'neplatna-data', chyby }, JSON.stringify(data));
      assert.equal((await souhlasy(pl)).length, 0, 'nic se neuložilo');
    }
    assert.equal((await souhlas(bez, { verze: DNES })).ok, true, 'znění platné ode dneška');
    assert.equal((await souhlas(bez, { verze: den(-1) })).podminky?.verze, den(-1), 'e-shop se vrátil ke staršímu znění: platí poslední souhlas');
    assert.equal((await souhlas(bez, { verze: DNES })).ok, true, 'stejné znění znovu ano, prohlášení se opakuje každý rok');
    assert.equal((await souhlasy(bez)).length, 3);

    const smazana = await pletarka();
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${smazana.id}`;
    for (const pl of [smazana, { id: 'neexistuje' }]) assert.deepEqual(await souhlas(pl, { podminky: false }), { chyba: 'pletarka-nenalezena' });
  });

  test('souhlas z e-mailu: kdo ho zapsal, den e-mailu ne v budoucnu a znění ne pozdější než on', async () => {
    const pl = await pletarka();
    const email = (data, volby) => souhlas(pl, data, { zdroj: 'email', zapsal: autor, ...volby });
    for (const [data, volby, chyby] of [
      [{}, { kdy: den(1) }, { kdy: 'neplatne' }],
      [{}, { kdy: '' }, { kdy: 'neplatne' }],
      [{}, { kdy: '2026-13-01' }, { kdy: 'neplatne' }],
      [{ verze: den(-4) }, { kdy: den(-5) }, { verze: 'neplatne' }],
    ]) assert.deepEqual(await email(data, volby), { chyba: 'neplatna-data', chyby }, JSON.stringify([data, volby]));

    const v = await email({ verze: den(-5) }, { kdy: den(-5) });
    assert.equal(v.ok, true);
    const [ulozeny] = await souhlasy(pl);
    assert.deepEqual([ulozeny.zdroj, ulozeny.zapsal, prazskeDatum(ulozeny.potvrzeno_at), ulozeny.verze], ['email', autor, den(-5), den(-5)]);
    assert.equal(v.podminky.prohlaseniDo, pridejMesice(den(-5), 12), 'prohlášení platí rok od e-mailu');
    assert.equal((await email({ verze: den(-5) }, {})).ok, true, 'bez dne platí dnešek');
    assert.equal(prazskeDatum((await souhlasy(pl))[1].potvrzeno_at), DNES);
    // Dodatečně zapsaný starší e-mail pozdější souhlas nepřebije.
    await souhlas(pl, { verze: NOVE_ZNENI });
    assert.equal((await email({ verze: ZNENI }, { kdy: den(-20) })).podminky.verze, NOVE_ZNENI, 'platí ten s pozdějším dnem');
  });

  test('souhlas zapsaný obsluhou: pletařka dostane kopii; když neodejde, souhlas platí dál. Z účtu ji posílá web', async () => {
    const [bez, s] = [await pletarka(), await pletarka({ ico: '27082440' })];
    const { posli, odeslane } = postak();
    const zapis = (pl, data = {}, volby = {}) => souhlas(pl, data, { zdroj: 'email', zapsal: autor, posli, ...volby });
    await sql`UPDATE shop_poptavky SET podminky_odkaz = 'https://www.pletarky-test.cz/podminky-pletarky/' WHERE shop_id = ${shop.b.id}`;
    assert.equal((await zapis(bez, {}, { kdy: den(-5) })).kopie, true);
    const [kopie] = odeslane;
    assert.deepEqual([kopie.to, kopie.subject], [bez.email, 'Kopie vašeho souhlasu']);
    for (const cast of [ceskeDatum(den(-5)), `ve znění od ${ceskeDatum(ZNENI)}`, `href="https://www.pletarky-test.cz/podminky-pletarky/${ZNENI}"`, 'Potvrzuji prohlášení z bodu 13.2.']) {
      assert.ok(kopie.html.includes(cast), cast);
    }
    await sql`UPDATE shop_poptavky SET podminky_odkaz = '' WHERE shop_id = ${shop.b.id}`;
    assert.equal((await zapis(s)).kopie, true);
    assert.ok(odeslane[1].html.includes(ceskeDatum(DNES)) && !odeslane[1].html.includes('13.2') && !odeslane[1].html.includes('podminky-pletarky'), 's IČO bez prohlášení');

    assert.equal((await souhlas(bez, {}, { posli })).kopie, null);
    assert.equal((await zapis(bez, { podminky: false })).chyba, 'neplatna-data');
    assert.equal(odeslane.length, 2, 'z účtu ani po chybě ve formuláři nic');

    const { log, zapsano } = logovac();
    const v = await zapis(bez, {}, { posli: postak({ selze: true }).posli, log });
    assert.deepEqual([v.ok, v.kopie, (await souhlasy(bez)).length], [true, false, 3]);
    const cizi = await pletarka({ s: shop.neuplna });
    assert.deepEqual((({ ok, kopie: k }) => [ok, k])(await zapis(cizi, {}, { log })), [true, false], 'e-shop bez identity e-mailů');
    const bezAdresy = await pletarka();
    await sql`UPDATE crm_contacts SET email = '' WHERE id = ${bezAdresy.contact_id}`;
    assert.equal((await zapis(bezAdresy, {}, { log })).kopie, false);
    await sql`UPDATE crm_contacts SET email = ${bezAdresy.email} WHERE id = ${bezAdresy.contact_id}`;
    const proc = zapsano.filter(([, zprava]) => zprava === 'Kopie souhlasu pletařce neodešla').map(([data]) => [data.pletarka, data.chyba]);
    assert.deepEqual([proc.map(([id]) => id), proc[1][1]], [[bez.id, cizi.id, bezAdresy.id], 'znacka']);
    bezOsob(zapsano, bez, 'log');
  });

  test('souhlas posune lhůtu profilu na dva roky od něj, nikdy ji nezkrátí', async () => {
    const lhuta = async (pl) => jenDatum((await sql`SELECT smazat_po FROM pletarky WHERE id = ${pl.id}`)[0].smazat_po);
    const davno = new Date(NOW.getTime() - 400 * 86_400_000);
    const [stara, delsi] = [await pletarka({ registrovanaAt: davno }), await pletarka({ smazatPo: pridejMesice(DNES, 30) })];
    assert.notEqual(await lhuta(stara), pridejMesice(DNES, 24));
    await souhlas(stara, { podminky: false });
    assert.notEqual(await lhuta(stara), pridejMesice(DNES, 24), 'neuložený souhlas nic neposune');
    await souhlas(stara);
    assert.equal(await lhuta(stara), pridejMesice(DNES, 24));
    await souhlas(delsi);
    assert.equal(await lhuta(delsi), pridejMesice(DNES, 30));
    // Souhlas z e-mailu, který obsluha zapsala až po čase: dva roky běží od e-mailu.
    const zMailu = await pletarka({ registrovanaAt: davno });
    await souhlas(zMailu, { verze: den(-100) }, { zdroj: 'email', zapsal: autor, kdy: den(-90) });
    assert.equal(await lhuta(zMailu), pridejMesice(den(-90), 24));
  });

  test('po souhlasu se zpracují jen její vybrané bez potvrzení; z účtu se na to nečeká, z e-mailu ano; do poptávky nepíše nic', async () => {
    const [pl, jina] = [await pletarka(), await pletarka()];
    const p = await Promise.all(Array.from({ length: 5 }, () => poptavka()));
    const ceka = [await osloveni(p[0], pl, 'vybrana'), await osloveni(p[1], pl, 'vybrana')];
    await osloveni(p[2], pl, 'vybrana', { potvrzeno_at: NOW, potvrzeni: sql.json({ cena: 1500, termin: TERMIN }) });
    await osloveni(p[3], pl, 'nabidla');
    await osloveni(p[4], jina, 'vybrana');
    const stav = async () => [
      [...await sql`SELECT * FROM poptavky_pletarky WHERE poptavka_id = ANY(${p.map((q) => q.id)}) ORDER BY id`],
      [...await sql`SELECT id FROM poptavky_udalosti WHERE poptavka_id = ANY(${p.map((q) => q.id)}) ORDER BY id`],
    ];
    const pred = await stav();

    let videl = null;
    const z = pozastavene(async () => { videl = (await souhlasy(pl)).length; });
    const v = await hned(souhlas(pl, {}, { zpracuj: z.zpracuj }));
    z.pust();
    assert.equal(v.ok, true, 'odpověď přišla, i když zpracování ještě běží');
    await v.pozadi;
    assert.deepEqual([z.volani, videl], [[ceka], 1], 'souhlas už je v tu chvíli uložený');
    assert.deepEqual(await stav(), pred, 'oslovení ani historie poptávky se nemění');

    let dobehlo = false;
    await souhlas(pl, {}, { zdroj: 'email', zapsal: autor, zpracuj: async () => { await new Promise((res) => setTimeout(res, 20)); dobehlo = true; } });
    assert.equal(dobehlo, true, 'obsluha uvidí výsledek');

    const { log, zapsano } = logovac();
    const rozbite = await souhlas(pl, {}, { zdroj: 'email', zapsal: autor, log, zpracuj: async () => { throw new Error(`nejde ${pl.email}`); } });
    assert.equal(rozbite.ok, true, 'souhlas platí, i když zpracování selže');
    bezOsob(zapsano, pl, 'log');
    const nic = zpracovani();
    await (await souhlas(jina, { podminky: false }, { zpracuj: nic.zpracuj })).pozadi;
    assert.deepEqual(nic.volani, [], 'neuložený souhlas nic nespustí');
  });

  // ── Znění pro smlouvu ────────────────────────────────────────

  test('znění pro smlouvu: uložené u nabídky, jinak poslední před odpovědí, jinak první po ní', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const odpoved = new Date(NOW.getTime() - 86_400_000);
    const o = await osloveni(p, pl, 'nabidla', { odpoved_at: odpoved });
    const pred = (h) => new Date(odpoved.getTime() - h * 3600_000);
    const vloz = (verze, kdy) => sql`INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi) VALUES (${pl.id}, ${verze}, ${kdy}, 'ucet', TRUE)`;
    assert.equal(await verzeSmlouvy(sql, { id: o }), null, 'nic neodsouhlasila');
    await vloz('2026-03-01', pred(-1));
    await vloz('2026-04-01', pred(-2));
    assert.equal(await verzeSmlouvy(sql, { id: o }), '2026-03-01', 'odpověděla dřív než souhlasila: platí první souhlas, ne poslední');
    await vloz('2026-01-01', pred(5));
    await vloz('2026-02-01', pred(0));
    assert.equal(await verzeSmlouvy(sql, { id: o }), '2026-02-01', 'poslední nejpozději v okamžiku odpovědi');
    await sql`UPDATE poptavky_pletarky SET podminky_verze = '2025-12-01' WHERE id = ${o}`;
    assert.equal(await verzeSmlouvy(sql, { id: o }), '2025-12-01', 'uložené se nepřepočítává');
    assert.equal(await verzeSmlouvy(sql, { id: 999_999_999_999 }), null);
  });

  // ── Odpověď se zněním a platností ────────────────────────────

  test('nabídka se zněním: jen s platným souhlasem, jinak se nezapíše nic; odmítnutí a zápis bez znění souhlas nechtějí', async () => {
    const [bez, s] = [await pletarka(), await pletarka({ ico: '27082440' })];
    const p = await poptavka();
    const [oBez, oS] = [await osloveni(p, bez), await osloveni(p, s)];
    const pred = await radek(oBez);
    assert.deepEqual(await odpovez(oBez, { podminky: ZNENI }), { chyba: 'podminky' }, 'nic neodsouhlasila');
    await souhlas(bez);
    assert.deepEqual(await odpovez(oBez, { podminky: NOVE_ZNENI }), { chyba: 'podminky' }, 'odsouhlasila jiné znění');
    await sql`UPDATE pletarky_podminky SET potvrzeno_at = potvrzeno_at - INTERVAL '13 months' WHERE pletarka_id = ${bez.id}`;
    assert.deepEqual(await odpovez(oBez, { podminky: ZNENI }), { chyba: 'podminky' }, 'prohlášení je starší než rok');
    assert.deepEqual(await radek(oBez), pred);
    assert.deepEqual(await udalosti(p), []);
    assert.deepEqual(await odpovez(oBez, { podminky: '1. 12. 2026' }), { chyba: 'neplatna-data', chyby: { podminky: 'neplatne' } });

    const ne = await odpovez(oBez, { zajem: false, podminky: ZNENI });
    assert.deepEqual([ne.ok, ne.osloveni.stav, ne.osloveni.podminky_verze, ne.osloveni.plati_do], [true, 'odmitla', null, null], 'odmítnout jde vždycky');

    await souhlas(s);
    await sql`UPDATE pletarky_podminky SET potvrzeno_at = potvrzeno_at - INTERVAL '13 months' WHERE pletarka_id = ${s.id}`;
    const ano = await odpovez(oS, { podminky: ZNENI });
    assert.deepEqual([ano.ok, ano.osloveni.podminky_verze, ano.osloveni.plati_do], [true, ZNENI, ZA_30], 's IČO starší souhlas platí');
    const ulozeno = await radek(oS);
    assert.deepEqual([ulozeno.stav, jenDatum(ulozeno.podminky_verze), jenDatum(ulozeno.plati_do)], ['nabidla', ZNENI, ZA_30]);

    // Rozmyslela si to: znění ani platnost po odmítnutí nezůstanou.
    await odpovez(oS, { zajem: false });
    const po = await radek(oS);
    assert.deepEqual([po.stav, po.podminky_verze, po.plati_do, po.cena_prace, po.termin], ['odmitla', null, null, null, null]);

    // Starší web a obsluha znění neposílají.
    const stary = await odpovez(oS, { cena: 1700 });
    assert.deepEqual([stary.ok, stary.osloveni.podminky_verze, stary.osloveni.plati_do], [true, null, ZA_30]);
  });

  test('shodná odpověď je beze změny jen se stejným zněním a dokud platí; jinak nové znění a platnost bez události a upozornění', async () => {
    const pl = await pletarka({ ico: '27082440' });
    const p = await poptavka();
    const o = await osloveni(p, pl);
    await souhlas(pl);
    const upozorneni = pushe();
    const zapis = (data = {}) => odpovez(o, { podminky: ZNENI, push: upozorneni.push, ...data });
    assert.deepEqual([(await zapis()).zmena, upozorneni.volani.length], [false, 1]);
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(5)} WHERE id = ${o}`;
    const prvni = await radek(o);

    const znovu = await zapis();
    assert.deepEqual([znovu.ok, znovu.bezeZmeny, znovu.osloveni.plati_do], [true, true, den(5)]);
    assert.equal((await odpovez(o, { push: upozorneni.push })).bezeZmeny, true, 'bez znění uložené zůstává');
    assert.deepEqual(await radek(o), prvni);

    // Poslední den ještě platí, po něm se stejnou nabídkou platnost obnoví.
    await sql`UPDATE poptavky_pletarky SET plati_do = ${DNES} WHERE id = ${o}`;
    assert.equal((await zapis()).bezeZmeny, true);
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(-1)} WHERE id = ${o}`;
    const obnovena = await zapis();
    assert.deepEqual([obnovena.ok, obnovena.bezeZmeny, obnovena.zmena, obnovena.osloveni.plati_do], [true, false, false, ZA_30]);
    assert.deepEqual(await radek(o), { ...prvni, plati_do: new Date(`${ZA_30}T00:00:00Z`) }, 'den odpovědi ani nic jiného se nemění');

    // Bez uložené platnosti se počítá 30 dnů od odpovědi.
    await sql`UPDATE poptavky_pletarky SET plati_do = NULL, odpoved_at = ${new Date(NOW.getTime() - 31 * 86_400_000)} WHERE id = ${o}`;
    assert.equal((await odpovez(o, { push: upozorneni.push })).osloveni.plati_do, ZA_30, 'i bez znění');
    assert.equal(jenDatum((await radek(o)).podminky_verze), ZNENI, 'uložené znění zůstává');

    // Nové znění: stejná nabídka ho dostane i s novou platností.
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(5)} WHERE id = ${o}`;
    await souhlas(pl, { verze: NOVE_ZNENI });
    const nove = await zapis({ podminky: NOVE_ZNENI });
    assert.deepEqual([nove.bezeZmeny, nove.osloveni.podminky_verze, nove.osloveni.plati_do], [false, NOVE_ZNENI, ZA_30]);

    assert.equal(upozorneni.volani.length, 1, 'obsluha se dozvěděla jen o první odpovědi');
    assert.equal((await udalosti(p)).length, 1);

    // Shodné odmítnutí nemá co obnovovat.
    await zapis({ zajem: false });
    assert.equal((await odpovez(o, { zajem: false, push: upozorneni.push })).bezeZmeny, true);
  });

  test('obsluha zadá den odpovědi a platnost; pletařka z účtu ne', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const o = await osloveni(p, pl);
    const zapis = (data) => odpovez(o, { zapsal: autor, ...data });
    for (const [data, chyby] of [
      [{ odpovedDne: den(1) }, { odpovedDne: 'mimo-rozsah' }],
      [{ odpovedDne: '31. 12. 2026' }, { odpovedDne: 'neplatne' }],
      [{ odpovedDne: den(-4) }, { odpovedDne: 'mimo-rozsah' }],
      [{ platiDo: den(-1) }, { platiDo: 'mimo-rozsah' }],
      [{ platiDo: pridejDny(pridejMesice(DNES, 12), 1) }, { platiDo: 'mimo-rozsah' }],
      [{ platiDo: '2026-02-30', cena: '' }, { platiDo: 'neplatne', cena: 'povinne' }],
      [{ odpovedDne: den(-2), platiDo: den(-3) }, { platiDo: 'mimo-rozsah' }],
    ]) assert.deepEqual(await zapis(data), { chyba: 'neplatna-data', chyby }, JSON.stringify(data));
    assert.equal((await radek(o)).stav, 'odeslano');

    let v = await zapis({ odpovedDne: den(-2), platiDo: den(-1) });
    assert.deepEqual([v.ok, v.osloveni.plati_do, prazskeDatum(v.osloveni.odpoved_at)], [true, den(-1), den(-2)], 'platnost ode dne odpovědi, i když už uběhla');
    v = await zapis({ odpovedDne: den(-2) });
    assert.deepEqual([v.ok, v.osloveni.plati_do, prazskeDatum(v.osloveni.odpoved_at)], [true, den(28), den(-2)], '30 dnů ode dne odpovědi');
    v = await zapis({ odpovedDne: den(-2) });
    assert.equal(v.bezeZmeny, true, 'dvojklik');
    v = await zapis({ odpovedDne: den(-1) });
    assert.deepEqual([v.bezeZmeny, prazskeDatum(v.osloveni.odpoved_at), v.osloveni.plati_do], [false, den(-1), den(29)], 'opravený den odpovědi');
    v = await zapis({ platiDo: den(7) });
    assert.deepEqual([v.bezeZmeny, v.osloveni.plati_do, prazskeDatum(v.osloveni.odpoved_at)], [false, den(7), den(-1)], 'opravená platnost den odpovědi nechá');
    assert.equal((await udalosti(p)).length, 1, 'opravy do historie nejdou');

    // Zadání odešlo ten den odpoledne: odpověď nesmí být dřív než ono.
    const odeslano = new Date(NOW.getTime() - 3 * 86_400_000);
    odeslano.setUTCHours(17, 0, 0, 0);
    const o2 = await osloveni(await poptavka(), pl, 'odeslano', { odeslano_at: odeslano });
    v = await odpovez(o2, { zapsal: autor, odpovedDne: prazskeDatum(odeslano) });
    assert.equal(+v.osloveni.odpoved_at, +odeslano);
    // Dnešní den je teď, ne poledne.
    const dnes = await odpovez(await osloveni(await poptavka(), pl), { zapsal: autor, odpovedDne: DNES });
    assert.ok(Math.abs(dnes.osloveni.odpoved_at - Date.now()) < 60_000);

    // Z účtu se den ani platnost neberou.
    const o3 = await osloveni(await poptavka(), pl);
    v = await odpovez(o3, { odpovedDne: den(-2), platiDo: den(200) });
    assert.deepEqual([prazskeDatum(v.osloveni.odpoved_at), v.osloveni.plati_do], [prazskeDatum(new Date()), ZA_30]);

    // Odmítnutí platnost nemá a den ano.
    v = await zapis({ zajem: false, odpovedDne: den(-1), platiDo: 'nesmysl' });
    assert.deepEqual([v.osloveni.stav, v.osloveni.plati_do, prazskeDatum(v.osloveni.odpoved_at)], ['odmitla', null, den(-1)]);
  });

  test('oprava jen zprávy nechá den odpovědi i platnost, jiná nabídka je počítá znovu; stará karta změnu pozná vždycky', async () => {
    const pl = await pletarka();
    const o = await osloveni(await poptavka(), pl);
    const zapis = (data) => odpovez(o, { zapsal: autor, ...data });
    const stav = async (id = o) => { const x = await radek(id); return [x.zprava, x.cena_prace, prazskeDatum(x.odpoved_at), jenDatum(x.plati_do)]; };
    const karta = async () => (await radek(o)).odpoved_at.toISOString();
    const zeStareKarty = (kdy) => vybratPletarku(sql, { osloveniId: o, videnaOdpoved: kdy, posli: postak().posli });
    const ZMENENA = { chyba: 'konflikt', duvod: 'zmenena' };

    await zapis({ zprava: 'Rada upletu.', odpovedDne: den(-2), platiDo: den(9) });
    let videna = await karta();
    await zapis({ zprava: 'Ráda upletu.' });
    assert.deepEqual(await stav(), ['Ráda upletu.', 1500, den(-2), den(9)], 'oprava překlepu');
    assert.deepEqual(await zeStareKarty(videna), ZMENENA);
    await zapis({ zprava: 'Ráda upletu.', cena: 1700 });
    assert.deepEqual(await stav(), ['Ráda upletu.', 1700, DNES, ZA_30], 'jiná cena je nová nabídka');
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(-1)} WHERE id = ${o}`;
    await zapis({ zprava: 'Upletu ráda.', cena: 1700 });
    assert.deepEqual(await stav(), ['Upletu ráda.', 1700, DNES, ZA_30], 'prošlá nabídka platí znovu');

    // Dvě odpovědi zapsané se stejným minulým dnem: karta otevřená mezi nimi slibovala 1 500 Kč.
    await zapis({ odpovedDne: den(-2) });
    videna = await karta();
    await zapis({ cena: 1800, odpovedDne: den(-2) });
    assert.deepEqual(await stav(), ['', 1800, den(-2), den(28)]);
    assert.deepEqual(await zeStareKarty(videna), ZMENENA);

    // Pletařka z účtu odpovídá znovu: nová nabídka je to i s jinou zprávou.
    const zUctu = await osloveni(await poptavka(), pl, 'nabidla', { odpoved_at: new Date(NOW.getTime() - 2 * 86_400_000), plati_do: den(5) });
    await odpovez(zUctu, { zprava: 'Ráda upletu.' });
    assert.deepEqual(await stav(zUctu), ['Ráda upletu.', 1500, DNES, ZA_30]);
  });

  test('nabídka bez znění, potom souhlas a tatáž nabídka znovu: smlouva má své znění', async () => {
    const pl = await pletarka();
    const o = await osloveni(await poptavka(), pl);
    assert.equal((await odpovez(o)).osloveni.podminky_verze, null, 'starší web znění neposílá');
    assert.equal(await verzeSmlouvy(sql, { id: o }), null);
    await souhlas(pl);
    assert.equal(await verzeSmlouvy(sql, { id: o }), ZNENI, 'první souhlas platí i pro nabídku, která už u nás je');
    const v = await odpovez(o, { podminky: ZNENI });
    assert.deepEqual([v.ok, v.bezeZmeny, v.zmena, v.osloveni.podminky_verze], [true, false, false, ZNENI]);
    await souhlas(pl, { verze: NOVE_ZNENI });
    assert.equal(await verzeSmlouvy(sql, { id: o }), ZNENI, 'pozdější znění už odeslanou nabídku nemění');
  });

  // ── Prodloužení ──────────────────────────────────────────────

  test('nabídka platí dál: 30 dnů ode dneška, den odpovědi zůstává, podruhé beze změny, delší platnost se nezkrátí', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const o = await osloveni(p, pl, 'nabidla', { plati_do: den(-5) });
    const pred = await radek(o);
    const z = zpracovani();
    let v = await prodluz(o, { pletarkaId: pl.id, zpracuj: z.zpracuj });
    await v.pozadi;
    assert.deepEqual([v.ok, v.platiDo, v.bezeZmeny], [true, ZA_30, false]);
    assert.deepEqual(await radek(o), { ...pred, plati_do: new Date(`${ZA_30}T00:00:00Z`) });
    v = await prodluz(o, { pletarkaId: pl.id });
    assert.deepEqual([v.ok, v.platiDo, v.bezeZmeny], [true, ZA_30, true]);
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(60)} WHERE id = ${o}`;
    v = await prodluz(o, { poptavkaId: p.id, uzivatelId: autor });
    assert.deepEqual([v.platiDo, v.bezeZmeny], [den(60), true], 'domluvená delší platnost');
    assert.deepEqual(z.volani, [], 'u nabídky, která není vybraná, není co poslat');

    await sql`UPDATE poptavky_pletarky SET plati_do = NULL, odpoved_at = ${new Date(NOW.getTime() - 40 * 86_400_000)} WHERE id = ${o}`;
    await prodluz(o, { poptavkaId: p.id, uzivatelId: autor });
    const detail = (obsluha) => ({ akce: 'prodlouzeni', pletarka_ids: [pl.id], plati_do: ZA_30, zapsala_obsluha: obsluha });
    assert.deepEqual(await udalosti(p), [
      ['Pletařka potvrdila, že nabídka platí dál', detail(false), null],
      ['Pletařka potvrdila, že nabídka platí dál, zapsala obsluha', detail(true), autor],
    ]);
  });

  test('prodloužit jde nabídku a vybranou bez potvrzení, s termínem dnes nebo později; po vybrané se zpracuje zakázka', async () => {
    const pl = await pletarka();
    const konflikt = (duvod) => ({ chyba: 'konflikt', duvod });
    for (const [stav, sloupce, ceka] of [
      ['odeslano', {}, konflikt('stav')], ['odmitla', { odpoved_at: NOW }, konflikt('stav')],
      ['nevybrana', { cena_prace: 1500, termin: TERMIN, odpoved_at: NOW }, konflikt('stav')],
      ['zrusena', { cena_prace: 1500, termin: TERMIN, odpoved_at: NOW }, konflikt('stav')],
      ['vybrana', { potvrzeno_at: NOW, potvrzeni: sql.json({ cena: 1500, termin: TERMIN }) }, konflikt('stav')],
      ['nabidla', { termin: null }, konflikt('stav')],
      ['nabidla', { termin: den(-1) }, { chyba: 'termin-uplynul' }],
      ['vybrana', { termin: den(-1) }, { chyba: 'termin-uplynul' }],
    ]) {
      const p = await poptavka();
      const o = await osloveni(p, pl, stav, { plati_do: den(-1), ...sloupce });
      const pred = await radek(o);
      assert.deepEqual(await prodluz(o), ceka, `${stav} ${JSON.stringify(sloupce)}`);
      assert.deepEqual([await radek(o), await udalosti(p)], [pred, []]);
    }
    const uzavrena = await poptavka();
    const oU = await osloveni(uzavrena, pl, 'nabidla', { plati_do: den(-1) });
    for (const stav of ['hotova', 'zrusena']) {
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${uzavrena.id}`;
      assert.deepEqual(await prodluz(oU), konflikt('uzavrena'));
    }

    const p = await poptavka();
    const o = await osloveni(p, pl, 'vybrana', { plati_do: den(-1), termin: DNES });
    const cizi = await pletarka();
    for (const volba of [{ osloveniId: 'abc' }, { osloveniId: 999_999_999_999 }, { pletarkaId: cizi.id }, { poptavkaId: uzavrena.id }]) {
      assert.deepEqual(await prodluz(o, volba), { chyba: 'nenalezeno' }, JSON.stringify(volba));
    }
    const z = zpracovani(async () => assert.equal(platiDo(await radek(o)), ZA_30, 'zpracování už vidí novou platnost'));
    const v = await prodluz(o, { pletarkaId: pl.id, zpracuj: z.zpracuj });
    await v.pozadi;
    assert.deepEqual([v.ok, v.platiDo, z.volani], [true, ZA_30, [[o]]], 'termín dnes ještě jde');

    const dlouhe = pozastavene();
    const zUctu = await hned(prodluz(o, { pletarkaId: pl.id, zpracuj: dlouhe.zpracuj }));
    dlouhe.pust();
    assert.equal(zUctu.ok, true, 'pletařka na zpracování nečeká');
    await zUctu.pozadi;
    let dobehlo = false;
    await prodluz(o, { uzivatelId: autor, zpracuj: async () => { await new Promise((res) => setTimeout(res, 20)); dobehlo = true; } });
    assert.equal(dobehlo, true, 'obsluha uvidí výsledek');
  });

  // ── Jiná cena nebo termín ────────────────────────────────────

  test('dohoda před potvrzením: přepíše nabídku, smaže neodeslané potvrzení a pokračuje; e-mail neposílá', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const o = await osloveni(p, pl, 'vybrana', { odpoved_at: new Date(NOW.getTime() - 20 * 86_400_000), plati_do: den(-1), podminky_verze: ZNENI });
    const neodeslana = await zprava(o, { pokus_at: NOW, pokusu: 1, chyba: 'Resend error: 500' });
    const zbyva = await zprava(o, { druh: 'zbyva', klic: 'platnost' });
    const odeslana = await zprava(o, { klic: 'drivejsi', odeslano_at: NOW });
    const [z, posta] = [zpracovani(), postak()];
    const { log, zapsano } = logovac();
    const v = await dohodni(o, { poptavkaId: p.id, cena: ' 1 800 ', zpracuj: z.zpracuj, posli: posta.posli, log });
    assert.deepEqual(v, { ok: true, bezeZmeny: false, poPotvrzeni: false, email: null });
    const po = await radek(o);
    assert.deepEqual([po.cena_prace, jenDatum(po.termin), jenDatum(po.plati_do), po.stav, jenDatum(po.podminky_verze), po.zmeny], [1800, den(50), ZA_30, 'vybrana', ZNENI, []]);
    assert.ok(Math.abs(po.odpoved_at - Date.now()) < 60_000, 'den odpovědi je teď');
    assert.deepEqual(await zpravy(o), [zbyva, odeslana], `smaže se jen neodeslané potvrzení (${neodeslana})`);
    assert.deepEqual([z.volani, posta.odeslane], [[[o]], []]);
    assert.deepEqual(await udalosti(p), [[
      `Domluvená jiná cena nebo termín: 1 800 Kč za práci, termín ${ceskeDatum(den(50))}`,
      { akce: 'dohoda', pletarka_ids: [pl.id], po_potvrzeni: false }, autor,
    ]].map(([t, ...zbytek]) => [t.replace('1 800', (1800).toLocaleString('cs-CZ')), ...zbytek]));
    bezOsob([zapsano, await udalosti(p)], pl, 'log a historie');

    // Podruhé totéž: nic nového, potvrzení se jen zkusí dál.
    const podruhe = await dohodni(o, { zpracuj: z.zpracuj });
    assert.deepEqual([podruhe.bezeZmeny, (await udalosti(p)).length, z.volani.length], [true, 1, 2]);
    // Stejná cena a termín po vypršení nabídku obnoví.
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(-1)} WHERE id = ${o}`;
    assert.equal((await dohodni(o)).bezeZmeny, false);
    assert.equal(jenDatum((await radek(o)).plati_do), ZA_30);
  });

  test('dohoda před potvrzením nejde, když se potvrzení právě odesílá; po chybě nebo deseti minutách ano', async () => {
    const pl = await pletarka();
    for (const [popis, data, ceka] of [
      ['odesílá se', { pokus_at: NOW, pokusu: 1 }, 'bezi'],
      ['pokus s chybou', { pokus_at: NOW, pokusu: 1, chyba: 'Resend error: 500' }, undefined],
      ['pokus starší než 10 minut', { pokus_at: new Date(Date.now() - 11 * 60_000), pokusu: 1 }, undefined],
      ['ještě nezkoušené', {}, undefined],
    ]) {
      const p = await poptavka();
      const o = await osloveni(p, pl, 'vybrana');
      await zprava(o, data);
      const pred = await radek(o);
      const v = await dohodni(o);
      assert.equal(v.chyba, ceka, popis);
      assert.equal((await zpravy(o)).length, ceka ? 1 : 0, popis);
      if (ceka) assert.deepEqual([await radek(o), await udalosti(p)], [pred, []], 'nic se nezapsalo');
    }
    // Rozpracovaná jiná zpráva nebrání.
    const o = await osloveni(await poptavka(), pl, 'vybrana');
    await zprava(o, { druh: 'zbyva', klic: 'souhlas', pokus_at: NOW, pokusu: 1 });
    assert.equal((await dohodni(o)).ok, true);
  });

  test('dohoda po potvrzení: připíše se ke smlouvě a pletařka dostane e-mail; snímek ani nabídka se nemění', async () => {
    const { p, pl, o } = await potvrzena({ podminky_verze: ZNENI });
    const pred = await radek(o);
    const [z, posta] = [zpracovani(), postak()];
    const prvni = await dohodni(o, { posli: posta.posli, zpracuj: z.zpracuj, now: NOW });
    assert.deepEqual(prvni, { ok: true, bezeZmeny: false, poPotvrzeni: true, email: true });
    await dohodni(o, { cena: 1900, termin: den(60), posli: posta.posli, now: NOW });
    const zmeny = [
      { kdy: NOW.toISOString(), kdo: autor, cena: 1800, termin: den(50) },
      { kdy: NOW.toISOString(), kdo: autor, cena: 1900, termin: den(60) },
    ];
    const po = await radek(o);
    assert.deepEqual(po, { ...pred, zmeny }, 'změnily se jen změny');
    assert.deepEqual(platnaDohoda(po), { cena: 1900, termin: den(60), posunuty: false });
    assert.deepEqual(z.volani, [], 'potvrzení už odešlo, není co posílat');

    assert.deepEqual(posta.odeslane.map((e) => [e.to, e.idempotencyKey]), [[pl.email, `pletarka-zmena-${o}-1`], [pl.email, `pletarka-zmena-${o}-2`]]);
    const [mail] = posta.odeslane;
    assert.equal(mail.subject, `Změna zakázky: Svetr (${p.cislo})`);
    assert.ok(mail.html.includes(ceskeDatum(den(50))) && mail.html.includes(`${ODKAZ}/${o}`));
    for (const udaj of ['Nováková', ZAKAZNIK.email, '777 123 456']) assert.ok(!mail.html.includes(udaj), 'bez údajů zákazníka');
    assert.deepEqual((await udalosti(p)).map(([text, detail]) => [text.split(':')[0], detail]), [
      ['Domluvená změna po závazném potvrzení', { akce: 'dohoda', pletarka_ids: [pl.id], po_potvrzeni: true, poradi: 1 }],
      ['Domluvená změna po závazném potvrzení', { akce: 'dohoda', pletarka_ids: [pl.id], po_potvrzeni: true, poradi: 2 }],
    ]);

    // Stejná jako v potvrzení, dokud se nic nezměnilo: není o čem psát.
    const beze = await potvrzena();
    const nic = await dohodni(beze.o, { cena: 1500, termin: TERMIN, posli: posta.posli });
    assert.deepEqual([nic, (await radek(beze.o)).zmeny, posta.odeslane.length], [{ ok: true, bezeZmeny: true, poPotvrzeni: true, email: null }, [], 2]);
    // Termín posunutý pozdější přízí se zapíše jako domluvený.
    const posunuta = await potvrzena({ prize_prijata_dne: den(13) });
    assert.equal((await dohodni(posunuta.o, { cena: 1500, termin: pridejDny(TERMIN, 3) })).bezeZmeny, false);
    assert.deepEqual(platnaDohoda(await radek(posunuta.o)), { cena: 1500, termin: pridejDny(TERMIN, 3), posunuty: false });
  });

  test('dohoda po potvrzení: e-mail, který neodešel, je v historii a zkusí se znovu se stejným klíčem; plátce má cenu bez DPH', async () => {
    const { p, pl, o } = await potvrzena({ snimek: { pletarkaPlatceDph: true } });
    const { log, zapsano } = logovac();
    const rozbity = postak({ selze: true });
    assert.deepEqual(await dohodni(o, { posli: rozbity.posli, log }), { ok: true, bezeZmeny: false, poPotvrzeni: true, email: false }, 'dohoda platí, i když e-mail neodešel');
    assert.deepEqual((await udalosti(p))[1], ['E-mail pletařce neodešel: Změna zakázky', { akce: 'email', druh: 'zmena', pletarka_ids: [pl.id], chyby: 1 }, autor]);
    bezOsob([zapsano, await udalosti(p)], pl, 'log a historie');
    const posta = postak();
    assert.deepEqual(await dohodni(o, { posli: posta.posli }), { ok: true, bezeZmeny: true, poPotvrzeni: true, email: true });
    assert.deepEqual([posta.odeslane[0].idempotencyKey, rozbity.odeslane[0].idempotencyKey], Array(2).fill(`pletarka-zmena-${o}-1`));
    assert.equal(posta.odeslane[0].html, rozbity.odeslane[0].html, 'stejný klíč nese stejný obsah');
    assert.equal((await radek(o)).zmeny.length, 1);
    assert.ok(posta.odeslane[0].html.includes('bez DPH</strong>'), 'jako v potvrzení');
  });

  test('dohoda ze staré karty: předvyplněná dřívější cena novější domluvu nepřepíše, před potvrzením ani po něm', async () => {
    const videna = `1500|${TERMIN}`;
    for (const o of [await osloveni(await poptavka(), await pletarka(), 'vybrana'), (await potvrzena()).o]) {
      assert.equal((await dohodni(o, { cena: 1700, termin: TERMIN, videna })).bezeZmeny, false);
      const pred = await radek(o);
      assert.deepEqual(await dohodni(o, { cena: 1500, termin: den(50), videna }), { chyba: 'konflikt', duvod: 'zmenena' });
      assert.deepEqual(await radek(o), pred);
      assert.equal((await dohodni(o, { cena: 1700, termin: TERMIN, videna })).bezeZmeny, true, 'dvojklik zapsal už totéž');
      assert.equal((await dohodni(o, { cena: 1500, termin: den(50), videna: `1700|${TERMIN}` })).bezeZmeny, false, 'karta, která ukazuje poslední dohodu');
    }
  });

  test('dohodu zapíše obsluha jen u vybrané, do předání kusu a s platnou cenou a termínem', async () => {
    const pl = await pletarka();
    const konflikt = (duvod) => ({ chyba: 'konflikt', duvod });
    for (const stav of ['odeslano', 'nabidla', 'odmitla', 'nevybrana', 'zrusena']) {
      const o = await osloveni(await poptavka(), pl, stav);
      assert.deepEqual(await dohodni(o), konflikt('stav'), stav);
    }
    const { p, o } = await potvrzena({ predano_at: NOW });
    const pred = await radek(o);
    assert.deepEqual(await dohodni(o), konflikt('predano'));
    await sql`UPDATE poptavky_pletarky SET predano_at = NULL WHERE id = ${o}`;
    await sql`UPDATE poptavky SET stav = 'odeslana_zakaznikovi' WHERE id = ${p.id}`;
    assert.deepEqual(await dohodni(o), konflikt('predano'), 'kus jede k zákazníkovi, i když den předání nikdo nezapsal');
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`;
    assert.deepEqual(await dohodni(o), konflikt('uzavrena'));
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${p.id}`;
    assert.deepEqual(await dohodni(o, { cena: '0', termin: den(-1) }), { chyba: 'neplatna-data', chyby: { cena: 'mimo-rozsah', termin: 'minulost' } });
    assert.deepEqual(await dohodni(o, { poptavkaId: 'jina' }), { chyba: 'nenalezeno' });
    assert.deepEqual(await dohodni('x'), { chyba: 'nenalezeno' });
    assert.deepEqual([await radek(o), await udalosti(p)], [{ ...pred, predano_at: null }, []]);

    // Bez identity odesílatele by o změně smlouvy nevěděla: nezapíše se nic.
    const bezZnacky = await potvrzena({ s: shop.neuplna });
    const v = await dohodni(bezZnacky.o);
    assert.deepEqual([v.chyba, v.chybi.length > 0, (await radek(bezZnacky.o)).zmeny], ['znacka', true, []]);
    // Před potvrzením se e-mail neposílá, značka nevadí.
    const [pN, plN] = [await poptavka(shop.neuplna), await pletarka({ s: shop.neuplna })];
    assert.equal((await dohodni(await osloveni(pN, plN, 'vybrana'))).ok, true);
  });

  // ── Souběhy ──────────────────────────────────────────────────

  test('souhlas × smazání profilu, souhlas dřív: smazání počká a souhlas zmizí s profilem', async () => {
    const pl = await pletarka();
    const [s, m] = await soubeh(sql, zamekSouhlasu, [(db) => souhlas(pl, {}, {}, db), (db) => smazatPletarku(db, pl.id)]);
    assert.deepEqual([s.ok, m.ok], [true, true]);
    assert.equal((await souhlasy(pl)).length, 0);
  });

  test('souhlas × smazání profilu, smazání dřív: souhlas počká a profil už nenajde, i když po něm zůstal záznam', async () => {
    for (const zaznam of [false, true]) {
      const pl = await pletarka();
      const o = await osloveni(await poptavka(), pl);
      if (zaznam) await nastavStav(sql, pl.id, 'nespolupracuje', { uzivatelId: autor });
      const zamekOsloveni = (tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${o} FOR UPDATE`;
      const [m, s] = await soubeh(sql, zamekOsloveni, [(db) => smazatPletarku(db, pl.id), (db) => souhlas(pl, {}, {}, db)]);
      assert.deepEqual([m.ok, m.zachovanZaznam, s], [true, zaznam, { chyba: 'pletarka-nenalezena' }]);
      assert.equal((await souhlasy(pl)).length, 0);
    }
  });

  /** Schválení nabídky s balíkem pletařce, zámky jako schvalitNabidku(): poptávka, její oslovení a přes cizí klíč profil. */
  const zamciSchvaleni = async (tx, p, n) => {
    assert.ok(await zamkniNabidky(tx, { nabidkaId: n.id }));
    assert.ok(await pletarkaProDoruceni(tx, p.id, { zamknout: true }));
  };
  const dokonciSchvaleni = (tx, pl, n) => tx`UPDATE nabidky SET stav = 'schvalena', prijemce_pletarka_id = ${pl.id} WHERE id = ${n.id}`;
  const stavNabidky = async (n) => (await sql`SELECT stav FROM nabidky WHERE id = ${n.id}`)[0].stav;

  test('souhlas × schválení nabídky, schválení dřív: souhlas na něj nečeká', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const o = await osloveni(p, pl, 'vybrana');
    const n = await zalozNabidku(sql, p.id);
    const z = zpracovani();
    const drzitel = await drzet((tx) => zamciSchvaleni(tx, p, n));
    try {
      const v = await hned(souhlas(pl, {}, { zpracuj: z.zpracuj }));
      assert.equal(v.ok, true, 'souhlas se uloží, i když schválení ještě běží');
      await dokonciSchvaleni(drzitel.tx, pl, n);
      await drzitel.pustit();
    } finally {
      await drzitel.konec();
    }
    assert.deepEqual([await stavNabidky(n), (await souhlasy(pl)).length, z.volani], ['schvalena', 1, [[o]]]);
  });

  test('souhlas × schválení nabídky, souhlas dřív: schválení počká na profil a obojí projde', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    await osloveni(p, pl, 'vybrana');
    const n = await zalozNabidku(sql, p.id);
    const [s] = await soubeh(sql, zamekSouhlasu, [
      (db) => souhlas(pl, {}, {}, db),
      (db) => db.begin(async (tx) => { await zamciSchvaleni(tx, p, n); await dokonciSchvaleni(tx, pl, n); }),
    ]);
    assert.deepEqual([s.ok, await stavNabidky(n), (await souhlasy(pl)).length], [true, 'schvalena', 1]);
  });

  /** Zábor potvrzení k odeslání: pod zámkem poptávky, jen zprávu, která ještě existuje. Vrací počet. */
  const zaberPotvrzeni = (p, o) => (db) => db.begin(async (tx) => {
    await zamekPoptavky(p)(tx);
    return (await tx`
      UPDATE pletarky_zpravy SET pokus_at = NOW(), pokusu = pokusu + 1, chyba = '' WHERE osloveni_id = ${o} AND druh = 'potvrzeni' AND odeslano_at IS NULL`).count;
  });

  test('dohoda × odesílané potvrzení: co se už odesílá, se nepřepíše; co ještě ne, odejde až s novou cenou', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const o = await osloveni(p, pl, 'vybrana');
    await zprava(o);
    const [zabrano, v] = await soubeh(sql, zamekPoptavky(p), [zaberPotvrzeni(p, o), (db) => dohodni(o, {}, db)]);
    assert.deepEqual([zabrano, v], [1, { chyba: 'bezi' }]);
    assert.deepEqual([(await radek(o)).cena_prace, (await zpravy(o)).length], [1500, 1]);

    const p2 = await poptavka();
    const o2 = await osloveni(p2, pl, 'vybrana');
    await zprava(o2);
    const [v2, zabrano2] = await soubeh(sql, zamekPoptavky(p2), [(db) => dohodni(o2, {}, db), zaberPotvrzeni(p2, o2)]);
    assert.deepEqual([v2.ok, zabrano2], [true, 0], 'potvrzení se starou cenou už není co odeslat');
    assert.deepEqual([(await radek(o2)).cena_prace, await zpravy(o2)], [1800, []]);
  });

  test('dvě dohody po potvrzení najednou: zapíšou se obě a každá má svůj e-mail', async () => {
    const { p, o } = await potvrzena();
    const posta = postak();
    await soubeh(sql, zamekPoptavky(p), [1800, 1900].map((cena) => (db) => dohodni(o, { cena, posli: posta.posli }, db)));
    assert.deepEqual((await radek(o)).zmeny.map((z) => z.cena), [1800, 1900]);
    assert.deepEqual(posta.odeslane.map((e) => e.idempotencyKey).sort(), [1, 2].map((n) => `pletarka-zmena-${o}-${n}`));
  });

  test('odpověď × nový souhlas: znění se ověří až pod zámkem', async () => {
    const pl = await pletarka({ ico: '27082440' });
    const p = await poptavka();
    const o = await osloveni(p, pl);
    await souhlas(pl);
    // Nový souhlas je vidět až ve chvíli, kdy se odpověď dostane k zamčené poptávce.
    const novySouhlas = async (tx) => {
      await zamekPoptavky(p)(tx);
      await tx`INSERT INTO pletarky_podminky (pletarka_id, verze, zdroj, vlastnictvi) VALUES (${pl.id}, ${NOVE_ZNENI}, 'ucet', TRUE)`;
    };
    assert.deepEqual(await soubeh(sql, novySouhlas, [(db) => odpovez(o, { podminky: ZNENI }, db)]), [{ chyba: 'podminky' }]);
    assert.equal((await radek(o)).stav, 'odeslano');
  });

  test('dvojklik na prodloužení i na tutéž dohodu: jeden zápis do historie', async () => {
    const pl = await pletarka();
    const p = await poptavka();
    const o = await osloveni(p, pl, 'vybrana', { plati_do: den(-1) });
    const v = await soubeh(sql, zamekPoptavky(p), [1, 2].map(() => (db) => prodluz(o, { pletarkaId: pl.id }, db)));
    assert.deepEqual([v.map((x) => [x.ok, x.bezeZmeny]), (await udalosti(p)).length], [[[true, false], [true, true]], 1]);
    const d = await soubeh(sql, zamekPoptavky(p), [1, 2].map(() => (db) => dohodni(o, {}, db)));
    assert.deepEqual([d.map((x) => [x.ok, x.bezeZmeny]), (await udalosti(p)).length], [[[true, false], [true, true]], 2]);
  });
});
