// Peněženka v účtu pletařky (/api/eshop/pletarky/:userId/penezenka, tvar
// v docs/api.md, jádro src/pletarky-penezenka.js). Hlídá se:
//
//  - každá zakázka je právě v jednom seznamu, nebo v žádném, se stavem, částkou
//    a dny, ze kterých web složí větu. Dokud se o části odměny teprve domluvíme,
//    žádná částka v odpovědi není;
//  - schválená odměna má všechno ze svého dokladu, i když se údaje, cena nebo
//    zadání potom změní;
//  - čte se jeden okamžik: zakázka, kterou zrovna někdo schvaluje, nezmizí;
//  - ven jde jen výslovný seznam polí. Celé číslo účtu, IBAN, zákazník, kdo
//    odměnu schválil ani důvod v odpovědi nikdy nejsou;
//  - odměny patří k účtu a e-shopu: po zrušené registraci a u vyřazené zůstanou,
//    cizí, zrušená ani z jiného e-shopu vidět není;
//  - zápisy vracejí totéž co čtení, nečekají na poštu ani na upozornění a stejný
//    zápis podruhé nic dalšího nepošle;
//  - doklad jde stáhnout jen platný, náš a její;
//  - účet řekne, jestli má odměny (maOdmeny), a detail zakázky, jestli už o ní
//    někdo rozhodl (odmenaStav).
//
// Potřebuje místní databázi a běžící server, pošta je naoko. Po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-penezenka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { apiEshopu } from './pomocnici/api-eshopu.js';
import { drzet, frontaZa, uvnitr } from './pomocnici/soubeh.js';
import { DNES, IBAN, ICO, JINY_UCET, NOW, S_VYUCTOVANIM, UCET, UDAJE, den, kdy, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { MEDIA_DIR } from '../src/attachments.js';
import {
  MAX_NESOUHLAS, bezOdmeny, dokoncitDoklad, priraditFakturu, ulozNesouhlas, uzVyplaceno, vyriditNesouhlas, zapsatPlatbu, zrusitOdmenu,
} from '../src/pletarky-odmeny.js';
import { ulozNesouhlasZApi, ulozUdajeZApi, ulozVyuctovaniZApi } from '../src/pletarky-penezenka.js';
import { nastavStav, registrujUcetEshopu, smazatPletarku, zalozPletarku } from '../src/pletarky.js';

const DUVOD = 'Domluveno po telefonu, tajný důvod';
const KONEC = '5399/0800';
const PDF = Buffer.from('%PDF-1.4 smyšlený doklad');
/** Účet u jiné banky, na konci je to poznat. */
const V_JINE_BANCE = '2000145399/0100';
/** Zakázka zrušená dřív, než kus někam odešel: domluví se na části. */
const ZRUSENA = Object.freeze({ stav: 'zrusena', osloveni: Object.freeze({ stav: 'zrusena', predano_at: null, doruceno_at: null, rozhodnuto_at: kdy(-2) }) });
const NEPREDANA = Object.freeze({ predano_at: null, doruceno_at: null });

// ── Tvar odpovědi ──────────────────────────────────────────────

const text = (v) => typeof v === 'string';
const ano = (v) => typeof v === 'boolean';
const castka = (v) => typeof v === 'number' && v >= 0 && Number.isInteger(Math.round(v * 1e6) / 1e4);
const datum = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const konecUctu = (v) => /^\d{1,4}\/\d{4}$/.test(v);
const nebo = (plati) => (v) => v === null || plati(v);

const POLOZKA = {
  id: nebo((v) => /^[0-9a-f]{32}$/.test(v)), rid: nebo(Number.isSafeInteger), zakazka: Boolean, nazev: text, castka: nebo(castka), kVyplate: nebo(castka),
  stav: text, splatnost: nebo(datum), fakturaDo: nebo(datum), vyplaceno: nebo(datum), cislo: nebo((v) => text(v) && v !== ''), ucetKonec: nebo(konecUctu),
  pdf: ano, nesouhlas: ano,
};
const UDAJE_K_VYPLATE = {
  jmeno: text, ulice: text, mesto: text, psc: text, narozeni: nebo(datum), ucetKonec: nebo(konecUctu), ico: text, platceDph: ano,
  vyuctovani: nebo(datum), vyuctovaniZneni: nebo(datum), doklad: (v) => ['doklad', 'vyuctovani', 'faktura'].includes(v),
  chybi: (v) => Array.isArray(v) && v.every((x) => ['jmeno', 'adresa', 'narozeni', 'ucet'].includes(x)),
};
const PENEZENKA = {
  profil: ano, udaje: (v) => v === null || typeof v === 'object', fakturaKam: nebo((v) => v.includes('@')),
  rozpracovano: Array.isArray, kVyplate: Array.isArray, vyplaceno: Array.isArray,
};
const ROK = { rok: Number.isInteger, soucet: castka, polozky: Array.isArray };

/** Přesně tahle pole a v každém to, co slibuje docs/api.md. */
function sedi(objekt, tvar, popis) {
  assert.deepEqual(Object.keys(objekt).sort(), Object.keys(tvar).sort(), popis);
  for (const [pole, plati] of Object.entries(tvar)) assert.ok(plati(objekt[pole]), `${popis}: ${pole} = ${JSON.stringify(objekt[pole])}`);
}

/** Co nesmí být v žádné odpovědi: celý účet, zákazník, kdo z obsluhy to dělal, důvod ani její vlastní zpráva. */
const TAJNE = ['2000145399', IBAN.slice(4), 'iban', 'Jana', 'zakaznice', '777 000 111', 'Obsluhová', 'example.invalid', DUVOD, 'duvod'];
function bezTajemstvi(telo, popis) {
  const json = JSON.stringify(telo);
  for (const tajne of TAJNE) assert.ok(!json.includes(tajne), `${popis}: v odpovědi je „${tajne}“`);
}

/** Celá Peněženka: tvar a co k sobě musí sedět, aby z toho web složil pravdivou větu. */
function zkontroluj(p, popis = 'Peněženka') {
  bezTajemstvi(p, popis);
  sedi(p, PENEZENKA, popis);
  if (p.udaje) sedi(p.udaje, UDAJE_K_VYPLATE, `${popis}: údaje`);
  assert.equal(p.profil, p.udaje !== null, `${popis}: údaje má, kdo má profil`);
  for (const rok of p.vyplaceno) sedi(rok, ROK, `${popis}: rok`);
  const STAVY = { rozpracovano: ['rozpracovana'], kVyplate: ['platba', 'domluva', 'udaje', 'faktura', 'schvaleni'], vyplaceno: ['vyplacena'] };
  const seznamy = { rozpracovano: p.rozpracovano, kVyplate: p.kVyplate, vyplaceno: p.vyplaceno.flatMap((r) => r.polozky) };
  for (const [kde, polozky] of Object.entries(seznamy)) {
    for (const o of polozky) {
      const jak = `${popis}: ${kde}, ${o.zakazka}`;
      sedi(o, POLOZKA, jak);
      assert.ok(STAVY[kde].includes(o.stav), `${jak}: ${o.stav}`);
      const schvalena = ['platba', 'vyplacena'].includes(o.stav);
      assert.equal(o.id !== null, schvalena, `${jak}: id má jen schválená`);
      assert.equal(o.vyplaceno !== null, o.stav === 'vyplacena', `${jak}: den platby`);
      assert.equal(o.castka === null, o.stav === 'domluva', `${jak}: částka chybí, jen když se teprve domluví`);
      assert.equal(o.castka === null, o.kVyplate === null, jak);
      if (!schvalena) assert.deepEqual([o.cislo, o.pdf, o.nesouhlas, o.ucetKonec], [null, false, false, p.udaje.ucetKonec], jak);
      if (schvalena) assert.equal(o.fakturaDo, null, jak);
      if (o.stav === 'platba') assert.ok(o.splatnost, `${jak}: schválená má splatnost`);
      if (o.stav === 'udaje') assert.ok(p.udaje.chybi.length, `${jak}: chybí aspoň jeden údaj`);
      if (o.stav === 'rozpracovana') assert.deepEqual([o.splatnost, o.fakturaDo], [null, null], jak);
    }
  }
  const dny = p.kVyplate.map((o) => o.splatnost ?? '9999-12-31');
  assert.deepEqual(dny, [...dny].sort(), `${popis}: podle splatnosti, bez dne na konci`);
  return p;
}

describe('Peněženka v účtu pletařky', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let api; let jiny; let jineApi;

  before(async () => {
    await serverBezi();
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    api = await apiEshopu(sql, shop);
    jiny = await od.eshop({ faktury_email: 'faktury@na-miru-test.cz' });
    jineApi = await apiEshopu(sql, jiny);
  });
  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM pletarky_archiv WHERE shop_id = ANY(${[shop.id, jiny.id]})`;
    await od.uklid();
    await sql.end();
  });

  const cesta = (pl, zbytek = '') => `/pletarky/${encodeURIComponent(pl.contact_id)}/penezenka${zbytek}`;
  /** Odpověď si po cestě nesmí nikdo uložit, ani odmítnutí. */
  const bezUlozeni = (r) => assert.match(r.hlavicky.get('cache-control') ?? '', /no-store/);
  async function nacti({ pl }, odkud = api) {
    const r = await odkud.get(cesta(pl));
    assert.equal(r.status, 200, JSON.stringify(r.telo));
    assert.equal(r.hlavicky.get('cache-control'), 'no-store');
    return zkontroluj(r.telo);
  }
  /** Zápis, který projde: vrátí přesně to, co potom vrátí čtení. */
  async function uloz(x, kam, telo) {
    const r = await api.post(cesta(x.pl, kam), telo);
    assert.equal(r.status, 200, JSON.stringify(r.telo));
    bezUlozeni(r);
    assert.deepEqual(r.telo, await nacti(x));
    return r.telo;
  }
  async function odmitne(slib, status, kod, popis = kod) {
    const r = await slib;
    assert.deepEqual([r.status, r.telo.kod, typeof r.telo.error], [status, kod, 'string'], popis);
    bezUlozeni(r);
    bezTajemstvi(r.telo, popis);
  }
  const posta = () => ({ znacka: async () => ({ brand: shop }), posli: async () => ({ id: 'x' }) });
  const publicId = async (id) => (await od.odmena(id)).public_id;
  /** Doklad s opravdovým souborem na disku, jako po dokončení. Vrací public_id odměny. */
  async function sPdf(x) {
    const { id } = await od.schval(x);
    assert.equal((await dokoncitDoklad(sql, id, { pdf: async () => new Uint8Array(PDF), ...posta() })).ok, true);
    return publicId(id);
  }
  /** Co se v historii poptávky zapsalo o odměně. */
  const kroky = async (x) => (await od.udalosti(x)).map((u) => u.detail.krok);

  // ── Co v ní je ───────────────────────────────────────────────

  test('každá zakázka je v jednom seznamu, nebo nikde, a nese, kolik a do kdy', async () => {
    const pl = await od.pletarka(shop);
    const plete = { ...NEPREDANA };
    const ROZPRACOVANA = ['rozpracovano', 'rozpracovana', 800, null];
    const NIKDE = [null];
    const pripady = {
      'závazně potvrzená': [{ stav: 'objednana', osloveni: plete }, ROZPRACOVANA],
      'plete': [{ stav: 'prize_odeslana', osloveni: plete }, ROZPRACOVANA],
      'má něco doplnit': [{ stav: 'prize_odeslana', osloveni: { ...plete, doplnit_text: 'Zapošijte konce.' } }, ROZPRACOVANA],
      'upletená, čeká na Dílnu': [{ stav: 'prize_odeslana', osloveni: { ...plete, upleteno_at: kdy(-3) } }, ROZPRACOVANA],
      'schválená, zásilka ještě není': [{ stav: 'poslat_zakaznikovi', osloveni: { ...plete, upleteno_at: kdy(-3) } }, ROZPRACOVANA],
      'má kus podat': [{ stav: 'poslat_zakaznikovi', osloveni: { ...plete, upleteno_at: kdy(-3), zasilka_cislo: 'Z1234567890' } }, ROZPRACOVANA],
      'předaná': [{ osloveni: { predano_at: kdy(-3), doruceno_at: null } }, ['kVyplate', 'schvaleni', 800, den(27)]],
      'zákazník ji má': [{}, ['kVyplate', 'schvaleni', 800, den(-2)]],
      'zákazník ji má, předání nikdo nezapsal': [{ osloveni: { predano_at: null, doruceno_at: kdy(-1) } }, ['kVyplate', 'schvaleni', 800, den(13)]],
      'odeslaná a bez obou dnů': [{ osloveni: NEPREDANA }, ['kVyplate', 'schvaleni', 800, null]],
      'hotová': [{ stav: 'hotova', osloveni: { predano_at: kdy(-9), doruceno_at: kdy(-7) } }, ['kVyplate', 'schvaleni', 800, den(7)]],
      'zrušená po předání': [{ ...ZRUSENA, osloveni: { ...ZRUSENA.osloveni, predano_at: kdy(-5) } }, ['kVyplate', 'schvaleni', 800, den(25)]],
      'zrušená se závazným potvrzením': [ZRUSENA, ['kVyplate', 'domluva', null, null]],
      'vyměněná po dohodě': [{ osloveni: { ...ZRUSENA.osloveni, duvod_zruseni: 'dohoda' } }, ['kVyplate', 'domluva', null, null]],
      'vyměněná pro prodlení': [{ osloveni: { ...ZRUSENA.osloveni, duvod_zruseni: 'neozyva', ...smlouva({ termin: den(-30) }) } }, NIKDE],
      'zrušená bez potvrzení': [{ ...ZRUSENA, osloveni: { ...ZRUSENA.osloveni, potvrzeno_at: null, potvrzeni: null } }, NIKDE],
      'jen vybraná': [{ stav: 'nabidka_odeslana', osloveni: { ...plete, potvrzeno_at: null, potvrzeni: null } }, NIKDE],
      'nabídla se': [{ stav: 'nova', osloveni: { ...plete, stav: 'nabidla', potvrzeno_at: null, potvrzeni: null } }, NIKDE],
      'nevybraná': [{ stav: 'objednana', osloveni: { ...plete, stav: 'nevybrana', potvrzeno_at: null, potvrzeni: null } }, NIKDE],
    };
    const zakazky = {};
    for (const [popis, [volby]] of Object.entries(pripady)) zakazky[popis] = await od.zakazka(shop, { pl, ...volby });
    const bez = await od.zakazka(shop, { pl });
    assert.equal((await bezOdmeny(sql, { osloveniId: bez.o, duvod: DUVOD, now: NOW })).ok, true);

    const p = await nacti({ pl });
    assert.deepEqual([p.profil, p.vyplaceno], [true, []]);
    const vsechny = ['rozpracovano', 'kVyplate'].flatMap((kde) => p[kde].map((o) => [kde, o]));
    for (const [popis, [, [kde, stav, kolik, splatnost]]] of Object.entries(pripady)) {
      const x = zakazky[popis];
      const jeji = vsechny.filter(([, o]) => o.zakazka === x.p.cislo);
      assert.deepEqual(jeji, kde ? [[kde, {
        id: null, rid: x.o, zakazka: x.p.cislo, nazev: 'Čepice', castka: kolik, kVyplate: kolik, stav, splatnost, fakturaDo: null, vyplaceno: null,
        cislo: null, ucetKonec: KONEC, pdf: false, nesouhlas: false,
      }]] : [], popis);
    }
    assert.ok(!JSON.stringify(p).includes(bez.p.cislo), 'zakázka bez odměny se neukáže');
  });

  test('co se čeká, podle dokladu a vyplněných údajů', async () => {
    const S_ICO = { ico: ICO };
    const BEZ = { jmeno: '', ulice: '', mesto: '', psc: '', narozeni: null };
    const V_UDAJICH = { jmeno: UDAJE.jmeno, ulice: UDAJE.ulice, mesto: UDAJE.mesto, psc: UDAJE.psc, narozeni: null };
    const SOUHLAS = { vyuctovani: den(-50), vyuctovaniZneni: '2026-12-28' };
    const platce = (vPotvrzeni) => ({ profil: { ...S_ICO, platce_dph: true }, udaje: { narozeni: null }, osloveni: smlouva({ pletarkaPlatceDph: vPotvrzeni }) });
    // [jaká je, co má Peněženka v udaje navíc, stav, k výplatě, do kdy faktura]
    for (const [popis, volby, udaje, stav, kVyplate = 800, fakturaDo = null] of [
      ['nic nevyplnila', { udaje: null }, { ...BEZ, ucetKonec: null, chybi: ['jmeno', 'adresa', 'narozeni', 'ucet'] }, 'udaje'],
      ['chybí jen účet', { udaje: { ucet: '', iban: '' } }, { narozeni: UDAJE.narozeni, ucetKonec: null, chybi: ['ucet'] }, 'udaje'],
      ['účet máme, na doklad chybí narození a adresa', { udaje: { narozeni: null, psc: '' } }, { psc: '', chybi: ['adresa', 'narozeni'] }, 'udaje'],
      ['všechno', {}, { narozeni: UDAJE.narozeni }, 'schvaleni'],
      ['IČO a souhlas s vyúčtováním', S_VYUCTOVANIM, { ico: ICO, ...SOUHLAS, doklad: 'vyuctovani' }, 'schvaleni'],
      ['IČO a souhlas, adresa chybí', { ...S_VYUCTOVANIM, udaje: { ...S_VYUCTOVANIM.udaje, mesto: '' } }, { ico: ICO, ...SOUHLAS, mesto: '', doklad: 'vyuctovani', chybi: ['adresa'] }, 'udaje'],
      ['IČO bez souhlasu', { profil: S_ICO, udaje: { narozeni: null } }, { ico: ICO, doklad: 'faktura' }, 'faktura', 800, den(-5)],
      ['souhlas zrušila po předání', { profil: S_ICO, udaje: { narozeni: null, vyuctovani_zneni: '2026-12-28', vyuctovani_zruseno_at: kdy(-1) } },
        { ico: ICO, doklad: 'faktura' }, 'faktura', 800, den(14)],
      ['IČO bez souhlasu a bez účtu', { profil: S_ICO, udaje: { ...BEZ, ucet: '', iban: '' } }, { ...BEZ, ico: ICO, ucetKonec: null, doklad: 'faktura', chybi: ['ucet'] }, 'udaje', 800, den(-5)],
      ['plátce DPH', platce(true), { ico: ICO, platceDph: true, doklad: 'faktura' }, 'faktura', 968, den(-5)],
      ['plátce DPH až po potvrzení', platce(false), { ico: ICO, platceDph: true, doklad: 'faktura' }, 'faktura', 800, den(-5)],
    ]) {
      const x = await od.zakazka(shop, volby);
      const p = await nacti(x);
      assert.deepEqual(p.udaje, {
        ...V_UDAJICH, ucetKonec: KONEC, ico: '', platceDph: false, vyuctovani: null, vyuctovaniZneni: null, doklad: 'doklad', chybi: [], ...udaje,
      }, popis);
      assert.deepEqual(p.kVyplate.map((o) => [o.stav, o.castka, o.kVyplate, o.fakturaDo, o.splatnost]), [[stav, 800, kVyplate, fakturaDo, den(-2)]], popis);
    }
  });

  test('schválená odměna má všechno ze svého dokladu, i když se potom změní účet, cena i zadání', async () => {
    const x = await od.zakazka(shop, { osloveni: { predano_at: kdy(-5), doruceno_at: kdy(-4) } });
    const { id, cislo } = await od.schval(x, { castka: 750, duvod: DUVOD, uzivatelId: await od.uzivatel() });
    const doklad = {
      id: await publicId(id), rid: x.o, zakazka: x.p.cislo, nazev: 'Čepice', castka: 750, kVyplate: 750, stav: 'platba', splatnost: den(10), fakturaDo: null,
      vyplaceno: null, cislo, ucetKonec: KONEC, pdf: false, nesouhlas: false,
    };
    assert.deepEqual((await nacti(x)).kVyplate, [doklad]);

    await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${V_JINE_BANCE}, iban = '' WHERE pletarka_id = ${x.pl.id}`;
    await sql`UPDATE pletarky SET ico = ${ICO} WHERE id = ${x.pl.id}`;
    await sql`UPDATE poptavky_pletarky SET potvrzeni = ${sql.json(smlouva({ cena: 500 }).potvrzeni)}, doruceno_at = ${kdy(-1)} WHERE id = ${x.o}`;
    await sql`UPDATE poptavky SET udaje = ${sql.json([{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Šála' }])}, stav = 'hotova' WHERE id = ${x.p.id}`;
    const p = await nacti(x);
    assert.deepEqual([p.kVyplate, p.udaje.ucetKonec], [[doklad], '5399/0100'], 'web z toho pozná, že se účet změnil');

    // Zrušený doklad nesmí být vidět. Zakázka zase čeká a platí pro ni dnešek.
    assert.equal((await zrusitOdmenu(sql, { id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);
    const [o, ...dalsi] = (await nacti(x)).kVyplate;
    assert.deepEqual([dalsi, o.id, o.cislo, o.stav, o.castka, o.nazev, o.splatnost, o.ucetKonec], [[], null, null, 'faktura', 500, 'Šála', den(13), '5399/0100']);
  });

  test('vyplacené po letech podle dne platby, součet je to, co přišlo na účet', async () => {
    const x = await od.zakazka(shop, { stav: 'hotova' });
    const dalsi = (volby = {}) => od.zakazka(shop, { pl: x.pl, stav: 'hotova', ...volby });
    const vyplat = async (kus, dne) => od.zaplat(await od.odmena((await od.schval(kus)).id), { dne });
    await vyplat(x, '2027-03-08');
    await vyplat(await dalsi(), '2026-12-31');
    await vyplat(await dalsi(), '2027-01-01');
    // Dvě výplaty z doby před Peněženkou na jedné účtence, s haléři a DPH navrch.
    const uctenka = await od.uctenka({ receipt_date: '2026-11-05', amount: 0.3, total_amount: 0.3 });
    for (const [bezDph, naUcet] of [['0.10', '0.10'], ['0.15', '0.20']]) {
      const v = await uzVyplaceno(sql, { osloveniId: (await dalsi()).o, receiptId: uctenka.id, castka: bezDph, kVyplate: naUcet, vyplacenoDne: '2026-11-06', now: NOW });
      assert.equal(v.ok, true, JSON.stringify(v));
    }
    const ceka = await dalsi({ stav: 'odeslana_zakaznikovi' });
    await od.schval(ceka);

    const p = await nacti(x);
    assert.deepEqual(p.kVyplate.map((o) => [o.zakazka, o.stav]), [[ceka.p.cislo, 'platba']]);
    assert.deepEqual(p.vyplaceno.map((r) => [r.rok, r.soucet, r.polozky.map((o) => o.vyplaceno)]), [
      [2027, 1600, ['2027-03-08', '2027-01-01']], [2026, 800.3, ['2026-12-31', '2026-11-06', '2026-11-06']],
    ]);
    const [prvni, druha] = p.vyplaceno[1].polozky.slice(1);
    assert.deepEqual([prvni.castka + druha.castka, prvni.kVyplate + druha.kVyplate].map((n) => Math.round(n * 100)), [25, 30]);
    assert.deepEqual([prvni.cislo, prvni.ucetKonec, prvni.pdf], [uctenka.number, null, false], 'doklad k ní nevystavil systém');

    // Zrušené párování z ní udělá zase nezaplacenou.
    const { id } = p.vyplaceno[0].polozky[0];
    const [{ pohyb }] = await sql`SELECT u.bank_tx_id AS pohyb FROM pletarky_odmeny odm JOIN receipts u ON u.id = odm.receipt_id WHERE odm.public_id = ${id}`;
    await od.odpojPlatbu(pohyb);
    const potom = await nacti(x);
    assert.deepEqual([potom.kVyplate.map((o) => o.id).includes(id), potom.vyplaceno[0].soucet], [true, 800]);
  });

  test('odměna k platbě zapsaná ručně i vlastní faktura jsou vyplacené, vlastní fakturu od nás nestáhne', async () => {
    const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const faktura = await od.faktura({ amount: 800, total_amount: 800, attachment_path: 'jeji-faktura.pdf' });
    const { id } = await priraditFakturu(sql, { osloveniId: x.o, invoiceId: faktura.id, now: NOW });
    const [o] = (await nacti(x)).kVyplate;
    assert.deepEqual([o.stav, o.cislo, o.pdf, o.fakturaDo, o.kVyplate], ['platba', faktura.supplier_number, false, null, 800]);
    assert.equal((await zapsatPlatbu(sql, { id, dne: '2027-03-09', duvod: DUVOD, now: NOW })).ok, true);
    const [{ polozky }] = (await nacti(x)).vyplaceno;
    assert.deepEqual([polozky[0].id, polozky[0].vyplaceno, polozky[0].stav], [o.id, '2027-03-09', 'vyplacena']);
  });

  test('kam posílat faktury: z nastavení, jinak adresa pro odpovědi e-shopu, jinak nic', async () => {
    const v = async (eshop, odkud) => (await nacti({ pl: await od.pletarka(eshop) }, odkud)).fakturaKam;
    assert.equal(await v(shop, api), shop.email_reply_to);
    assert.equal(await v(jiny, jineApi), 'faktury@na-miru-test.cz');
    const bezAdresy = await od.eshop();
    await sql`UPDATE shops SET email_reply_to = '' WHERE id = ${bezAdresy.id}`;
    assert.equal(await v(bezAdresy, await apiEshopu(sql, bezAdresy)), null);
  });

  // ── Čí je ────────────────────────────────────────────────────

  test('odkaz na zakázku jen tam, kde ji v účtu otevře', async () => {
    const pl = await od.pletarka(shop);
    const [otevrena, hotova, neodesla] = [
      await od.zakazka(shop, { pl }), await od.zakazka(shop, { pl, stav: 'hotova' }), await od.zakazka(shop, { pl, osloveni: { odeslano_at: null } }),
    ];
    const schvalena = await od.zakazka(shop, { pl, stav: 'hotova' });
    await od.schval(schvalena);
    const rid = async () => {
      const { kVyplate } = await nacti({ pl });
      return [otevrena, hotova, neodesla, schvalena].map((x) => kVyplate.find((o) => o.zakazka === x.p.cislo).rid);
    };
    assert.deepEqual(await rid(), [otevrena.o, hotova.o, null, schvalena.o]);
    assert.equal((await nastavStav(sql, pl.id, 'nespolupracuje')).zmeneno, true);
    assert.deepEqual(await rid(), [otevrena.o, null, null, null], 'vyřazená vidí jen rozdělanou, o odměny nepřijde');
    for (const o of await rid()) if (o) assert.equal((await api.get(`/pletarky/${pl.contact_id}/poptavky/${o}`)).status, 200);
    assert.equal((await uloz({ pl }, '/udaje', { mesto: 'Nová Ves' })).udaje.mesto, 'Nová Ves', 'kam odměnu poslat, si upraví i vyřazená');
  });

  test('po zrušené registraci zbydou odměny a doklady, údaje a zápis údajů už ne', async () => {
    const x = await od.zakazka(shop, { stav: 'hotova' });
    const { id } = await od.schval(x);
    await od.vyrid(id);
    assert.equal((await smazatPletarku(sql, x.pl.id, { uplne: true })).ok, true);
    const p = await nacti(x);
    assert.deepEqual([p.profil, p.udaje, p.rozpracovano, p.kVyplate, p.fakturaKam], [false, null, [], [], shop.email_reply_to]);
    assert.deepEqual(p.vyplaceno.map((r) => [r.rok, r.soucet, r.polozky.map((o) => [o.id, o.rid, o.nazev, o.ucetKonec])]),
      [[2027, 800, [[await publicId(id), null, 'Čepice', KONEC]]]]);
    await odmitne(api.post(cesta(x.pl, '/udaje'), { jmeno: 'Nová Smyšlená' }), 404, 'pletarka-nenalezena');
    await odmitne(api.post(cesta(x.pl, '/vyuctovani'), { souhlas: true, zneni: '2026-12-28' }), 404, 'pletarka-nenalezena');

    // Registrace znovu: nový profil, údaje prázdné, odměny pořád její.
    await sql.begin((tx) => zalozPletarku(tx, { contactId: x.pl.contact_id, shopId: shop.id, zdroj: 'obsluha', emailOverenAt: new Date(), profil: {} }));
    const potom = await nacti(x);
    assert.deepEqual([potom.profil, potom.udaje.chybi.length, potom.vyplaceno], [true, 4, p.vyplaceno]);
  });

  test('účet, který tady není nebo není aktivní: 404 ucet-nenalezen na všech cestách; bez odměn prázdná Peněženka', async () => {
    const x = await od.zakazka(shop);
    const id = await sPdf(x);
    const cesty = [
      ['GET', ''], ['POST', '/udaje', { jmeno: 'Nová Smyšlená' }], ['POST', '/vyuctovani', { souhlas: false }], ['POST', `/${id}/nesouhlas`, { text: 'Nesedí' }], ['GET', `/${id}/pdf`],
    ];
    const vsude404 = async (pl, popis, odkud = api) => {
      for (const [metoda, kam, telo] of cesty) {
        await odmitne(metoda === 'GET' ? odkud.get(cesta(pl, kam)) : odkud.post(cesta(pl, kam), telo), 404, 'ucet-nenalezen', `${popis}: ${metoda} ${kam}`);
      }
    };
    for (const contactId of ['neexistuje', '\0', 'a b', 'x'.repeat(100), "' OR 1=1 --"]) await vsude404({ contact_id: contactId }, JSON.stringify(contactId));
    await vsude404(x.pl, 'jiný e-shop', jineApi);
    const ucet = (sloupce) => sql`UPDATE crm_contact_shops SET ${sql(sloupce)} WHERE contact_id = ${x.pl.contact_id} AND shop_id = ${shop.id}`;
    await ucet({ active: false });
    await vsude404(x.pl, 'neaktivní účet');
    await ucet({ active: true, is_registered: false });
    await vsude404(x.pl, 'zrušený účet');
    await ucet({ is_registered: true });
    assert.equal((await nacti(x)).kVyplate[0].id, id, 'nic se neztratilo');

    // Účet bez registrace pletařky a bez odměn.
    const { contactId } = await sql.begin((tx) => registrujUcetEshopu(tx, shop, { email: `jen-ucet-${od.r}@na-miru-test.cz`, jmeno: 'Eva' }));
    assert.deepEqual(await nacti({ pl: { contact_id: contactId } }),
      { profil: false, udaje: null, fakturaKam: shop.email_reply_to, rozpracovano: [], kVyplate: [], vyplaceno: [] });
  });

  test('cizí odměnu nevidí, nestáhne ani k ní nenapíše, a s týmž e-mailem má v každém e-shopu svoje', async () => {
    const [moje, cizi] = [await od.zakazka(shop), await od.zakazka(shop)];
    const id = await sPdf(cizi);
    assert.ok(!JSON.stringify(await nacti(moje)).includes(id));
    await odmitne(api.get(cesta(moje.pl, `/${id}/pdf`)), 404, 'odmena-nenalezena');
    await odmitne(api.post(cesta(moje.pl, `/${id}/nesouhlas`), { text: 'Nesedí' }), 404, 'odmena-nenalezena');
    assert.equal((await od.odmena((await od.odmeny(cizi))[0].id)).nesouhlas_at, null);

    // Tentýž kontakt má účet i profil v druhém e-shopu.
    const druhy = await sql.begin(async (tx) => {
      const { contactId } = await registrujUcetEshopu(tx, jiny, { email: cizi.pl.email, jmeno: 'Marie' });
      const p = await zalozPletarku(tx, { contactId, shopId: jiny.id, zdroj: 'obsluha', emailOverenAt: new Date(), profil: {} });
      return { id: p.id, contact_id: contactId, email: cizi.pl.email };
    });
    assert.equal(druhy.contact_id, cizi.pl.contact_id);
    const x = await od.zakazka(jiny, { pl: druhy });
    assert.deepEqual((await nacti(x, jineApi)).kVyplate.map((o) => [o.zakazka, o.stav]), [[x.p.cislo, 'udaje']], 'údaje z druhého e-shopu nemá');
    assert.deepEqual((await nacti(cizi)).kVyplate.map((o) => [o.zakazka, o.stav]), [[cizi.p.cislo, 'platba']]);
    await odmitne(jineApi.get(cesta(druhy, `/${id}/pdf`)), 404, 'odmena-nenalezena');
    await odmitne(jineApi.post(cesta(druhy, `/${id}/nesouhlas`), { text: 'Nesedí' }), 404, 'odmena-nenalezena');
  });

  test('jiný účet se stejnou adresou její odměny nevidí, ani když si ho někdo založí po ní', async () => {
    const jeji = await od.zakazka(shop);
    const id = await sPdf(jeji);
    const nevidi = async (contactId, profil) => {
      const pl = { contact_id: contactId };
      const p = await nacti({ pl });
      assert.deepEqual([p.profil, p.rozpracovano, p.kVyplate, p.vyplaceno], [profil, [], [], []]);
      await odmitne(api.get(cesta(pl, `/${id}/pdf`)), 404, 'odmena-nenalezena');
      await odmitne(api.post(cesta(pl, `/${id}/nesouhlas`), { text: 'Nesedí' }), 404, 'odmena-nenalezena');
    };
    const adresa = jeji.pl.email;
    // Druhý účet s adresou, která se liší jen velikostí písmen.
    const druhy = `dvojnik-${od.r}`;
    await sql`INSERT INTO crm_contacts (id, email) VALUES (${druhy}, ${adresa.replace('pletarka', 'Pletarka')})`;
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active) VALUES (${druhy}, ${shop.id}, TRUE, TRUE)`;
    await nevidi(druhy, false);

    // Oba mezitím adresu změnili a na tu původní se zaregistruje někdo jiný.
    for (const contactId of [jeji.pl.contact_id, druhy]) await sql`UPDATE crm_contacts SET email = ${`${contactId}-${od.r}@na-miru-test.cz`} WHERE id = ${contactId}`;
    const { contactId } = await sql.begin((tx) => registrujUcetEshopu(tx, shop, { email: adresa, jmeno: 'Eva' }));
    await sql.begin((tx) => zalozPletarku(tx, { contactId, shopId: shop.id, zdroj: 'obsluha', emailOverenAt: new Date(), profil: {} }));
    assert.ok(![jeji.pl.contact_id, druhy].includes(contactId));
    await nevidi(contactId, true);
    assert.equal((await api.get(`/users?email=${encodeURIComponent(adresa)}`)).telo.maOdmeny, false);
    assert.equal((await nacti(jeji)).kVyplate[0].id, id, 'ona je pod novou adresou vidí dál');
  });

  test('e-shop bez výrobních kroků ji nemá, bez klíče ani s klíčem jiného e-shopu nic', async () => {
    const vypnuty = await od.eshop();
    const pl = await od.pletarka(vypnuty);
    const klic = await apiEshopu(sql, vypnuty);
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${vypnuty.id}`;
    const id = 'a'.repeat(32);
    for (const [metoda, kam] of [['get', ''], ['post', '/udaje'], ['post', '/vyuctovani'], ['post', `/${id}/nesouhlas`], ['get', `/${id}/pdf`]]) {
      await odmitne(klic[metoda](cesta(pl, kam), metoda === 'post' ? {} : undefined), 404, 'nepodporovano', kam);
    }
    const bezKlice = await fetch(`${BASE}/api/eshop${cesta(pl)}`);
    assert.equal(bezKlice.status, 401);
  });

  // ── Jeden okamžik ────────────────────────────────────────────

  test('zakázka, kterou zrovna někdo schvaluje, je v seznamu jednou, i když se schválení potvrdí uprostřed čtení', async () => {
    const x = await od.zakazka(shop);
    // Čtení projde odměny a na zakázkách počká na zámek. Uvolní ho až potvrzené schválení.
    const drzitel = await drzet(async (tx) => {
      assert.equal((await od.schval(x, {}, uvnitr(tx))).ok, true);
      await tx`LOCK TABLE podani_baliku IN ACCESS EXCLUSIVE MODE`;
    });
    try {
      const cteni = nacti(x);
      assert.ok(await frontaZa(sql, drzitel.pid), 'čtení čeká uprostřed');
      await drzitel.pustit();
      assert.deepEqual((await cteni).kVyplate.map((o) => [o.zakazka, o.stav]), [[x.p.cislo, 'schvaleni']]);
    } finally {
      await drzitel.konec();
    }
    assert.deepEqual((await nacti(x)).kVyplate.map((o) => [o.zakazka, o.stav]), [[x.p.cislo, 'platba']]);
  });

  // ── Zápisy ───────────────────────────────────────────────────

  test('údaje: co v těle chybí, zůstane; vadné pole neuloží nic', async () => {
    const x = await od.zakazka(shop, { udaje: null });
    const nove = { jmeno: ' Drahomíra  Nová ', ulice: 'Smyšlená 5', mesto: 'Tajnov', psc: '198 76', narozeni: '1979-11-23', ucet: ' 19-2000145399 / 0800 ' };
    const p = await uloz(x, '/udaje', nove);
    assert.deepEqual([p.udaje, p.kVyplate[0].stav, p.kVyplate[0].ucetKonec], [{
      jmeno: 'Drahomíra Nová', ulice: 'Smyšlená 5', mesto: 'Tajnov', psc: '19876', narozeni: '1979-11-23', ucetKonec: KONEC, ico: '', platceDph: false,
      vyuctovani: null, vyuctovaniZneni: null, doklad: 'doklad', chybi: [],
    }, 'schvaleni', KONEC]);
    assert.equal((await uloz(x, '/udaje', { ulice: 'Jiná 6' })).udaje.ulice, 'Jiná 6');
    const ulozene = () => sql`SELECT jmeno, ulice, mesto, psc, narozeni::text, ucet, iban FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id}`;
    const pred = [...await ulozene()];
    assert.deepEqual(pred, [{ jmeno: 'Drahomíra Nová', ulice: 'Jiná 6', mesto: 'Tajnov', psc: '19876', narozeni: '1979-11-23', ucet: UCET, iban: IBAN }]);

    for (const [telo, kod, pole] of [
      [{ ucet: '19-2000145398/0800' }, 'ucet-neplatny'], [{ ucet: 'DE89 3704 0044 0532 0130 00' }, 'ucet-neplatny'], [{ ucet: 12, jmeno: '' }, 'ucet-neplatny'],
      [{ ucet: '' }, 'neplatna-data', 'ucet'], [{ jmeno: '' }, 'neplatna-data', 'jmeno'], [{ jmeno: null }, 'neplatna-data', 'jmeno'],
      [{ psc: '1987' }, 'neplatna-data', 'psc'], [{ narozeni: '2027-02-30' }, 'neplatna-data', 'narozeni'], [{ ulice: 'x'.repeat(201) }, 'neplatna-data', 'ulice'],
    ]) {
      const slib = api.post(cesta(x.pl, '/udaje'), telo);
      await odmitne(slib, 400, kod, JSON.stringify(telo));
      if (pole) assert.equal((await slib).telo.error, `Neplatná data Peněženky: ${pole}`);
    }
    assert.deepEqual([...await ulozene()], pred);
    for (const telo of [{}, [], null, 'text', 5]) assert.equal((await api.post(cesta(x.pl, '/udaje'), telo)).status, 200, `${JSON.stringify(telo)} nic nemění`);
    assert.deepEqual([...await ulozene()], pred);
  });

  test('prázdné tělo u nevyplněných údajů řekne, co chybí', async () => {
    const x = await od.zakazka(shop, { udaje: null });
    const r = await api.post(cesta(x.pl, '/udaje'), {});
    assert.deepEqual([r.status, r.telo], [400, { error: 'Neplatná data Peněženky: jmeno, ulice, mesto, psc, narozeni, ucet', kod: 'neplatna-data' }]);
  });

  test('po změně účtu odejde jeden e-mail, na poštu se nečeká a výpadek zápis nezruší', async () => {
    const x = await od.zakazka(shop);
    const zpravy = [];
    const zaznamy = [];
    const log = Object.fromEntries(['info', 'warn', 'error'].map((u) => [u, (...co) => zaznamy.push([u, ...co])]));
    const zmen = (telo, posli = async (m) => { zpravy.push(m); return { id: 'x' }; }) =>
      ulozUdajeZApi(sql, shop, x.pl.contact_id, telo, { ...posta(), posli, log });
    /** E-mail odchází až po odpovědi. */
    const prislo = async (kolik) => { for (let i = 0; i < 100 && zpravy.length < kolik; i++) await new Promise((res) => setTimeout(res, 20)); };

    // Pošta, která neodpoví nikdy: zápis na ni nečeká.
    let visi = 0;
    const v = await zmen({ ucet: V_JINE_BANCE }, () => { visi += 1; return new Promise(() => {}); });
    assert.deepEqual([v.ok, v.penezenka.udaje.ucetKonec], [true, '5399/0100']);
    zkontroluj(v.penezenka);
    for (let i = 0; i < 100 && !visi; i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(visi, 1);
    assert.equal((await zmen({ ucet: UCET }, async (m) => { throw new Error(`výpadek pošty pro ${m.to}`); })).ok, true);

    assert.equal((await zmen({ ucet: JINY_UCET, ulice: 'Jiná 6' })).ok, true);
    await prislo(1);
    assert.deepEqual([zpravy[0].to, zpravy[0].subject], [x.pl.email, 'Změnilo se číslo účtu pro výplatu']);
    // Tentýž účet podruhé, jinak napsaný, a změna, která se účtu netýká.
    for (const telo of [{ ucet: JINY_UCET }, { ucet: ' 2000145399 / 0800 ' }, { ulice: 'Zase jiná 7' }, {}]) assert.equal((await zmen(telo)).ok, true);
    assert.deepEqual(await zmen({ ucet: '0/0800' }), { chyba: 'ucet-neplatny', chyby: { ucet: 'neplatne' } });
    // První vyplnění změna není.
    const nova = await od.zakazka(shop, { udaje: null });
    const { iban, ...vyplneno } = UDAJE;
    assert.equal((await ulozUdajeZApi(sql, shop, nova.pl.contact_id, vyplneno, { ...posta(), posli: async (m) => { zpravy.push(m); }, log })).ok, true);
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(zpravy.length, 1);

    const vLogu = JSON.stringify(zaznamy);
    assert.ok(zaznamy.length);
    assert.ok(vLogu.includes('výpadek pošty pro …'), vLogu);
    for (const tajne of ['2000145399', '5399', 'Smyšlená', 'Jiná', '@']) assert.ok(!vLogu.includes(tajne), `v logu je ${tajne}`);
  });

  test('souhlas s vyúčtováním: uloží znění, zrušení platí hned a znění v databázi nechá', async () => {
    const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const stav = ({ udaje, kVyplate: [o] }) => [udaje.doklad, udaje.vyuctovani !== null, udaje.vyuctovaniZneni, o.stav, o.fakturaDo];
    assert.deepEqual(stav(await uloz(x, '/vyuctovani', { souhlas: true, zneni: '2026-12-28' })), ['vyuctovani', true, '2026-12-28', 'schvaleni', null]);
    const [{ dnes }] = await sql`SELECT to_char(NOW() AT TIME ZONE 'Europe/Prague', 'YYYY-MM-DD') AS dnes`;
    assert.equal((await nacti(x)).udaje.vyuctovani, dnes);
    const zrusene = stav(await uloz(x, '/vyuctovani', { souhlas: false }));
    assert.deepEqual(zrusene.slice(0, 4), ['faktura', false, null, 'faktura']);
    const [{ vyuctovani_zneni: zneni, vyuctovani_at: plati }] = await sql`SELECT vyuctovani_zneni, vyuctovani_at FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id}`;
    assert.deepEqual([zneni, plati], ['2026-12-28', null]);

    for (const telo of [{}, { souhlas: 'ano', zneni: '2026-12-28' }, { souhlas: true }, { souhlas: true, zneni: '28. 12. 2026' }, null]) {
      await odmitne(api.post(cesta(x.pl, '/vyuctovani'), telo), 400, 'neplatna-data', JSON.stringify(telo));
    }
    // Bez IČO a plátce DPH vyúčtování mít nemůžou.
    for (const volby of [{}, { profil: { ico: ICO, platce_dph: true } }]) {
      const bez = await od.zakazka(shop, volby);
      for (const souhlas of [true, false]) await odmitne(api.post(cesta(bez.pl, '/vyuctovani'), { souhlas, zneni: '2026-12-28' }), 400, 'neplatna-data');
    }
    assert.deepEqual((await ulozVyuctovaniZApi(sql, shop, x.pl.contact_id, { souhlas: false })).ok, true, 'zrušit podruhé nevadí');
  });

  test('Nesedí to: jen k nezaplacenému dokladu od nás, nový text přepíše starý, obsluha se to dozví jednou', async () => {
    const x = await od.zakazka(shop);
    const { id } = await od.schval(x);
    const pid = await publicId(id);
    const upozorneni = [];
    const push = async (komu, zprava) => { upozorneni.push([komu, zprava]); return { odeslano: 1 }; };
    const napis = (telo, volby = { push }) => ulozNesouhlasZApi(sql, shop, x.pl.contact_id, pid, telo, volby);
    const dosly = async (kolik) => { for (let i = 0; i < 100 && upozorneni.length < kolik; i++) await new Promise((res) => setTimeout(res, 20)); };

    // Přes web: uloží se, v odpovědi je jen, že napsala.
    const p = await uloz(x, `/${pid}/nesouhlas`, { text: '  Adresa je stará.\r\nBydlím jinde.  ' });
    assert.deepEqual([p.kVyplate[0].nesouhlas, p.kVyplate[0].stav, (await od.odmena(id)).nesouhlas_text], [true, 'platba', 'Adresa je stará.\nBydlím jinde.']);

    assert.equal((await napis({ text: 'Částka nesedí.' })).penezenka.kVyplate[0].nesouhlas, true);
    await dosly(1);
    assert.equal((await napis({ text: 'Částka nesedí.' })).ok, true);
    await new Promise((res) => setTimeout(res, 150));
    assert.deepEqual(upozorneni, [[{ pravo: 'ucetnictvi.odmeny-pletarek', pref: 'nova_poptavka' },
      { title: `Odměna pletařce – ${x.p.cislo}`, body: 'Pletařka píše, že v dokladu něco nesedí.', url: `/ucetnictvi/odmeny-pletarek/${pid}` }]]);
    assert.equal((await od.odmena(id)).nesouhlas_text, 'Částka nesedí.');
    // Na upozornění se nečeká a jeho výpadek nic nezruší.
    assert.equal((await napis({ text: 'Třetí' }, { push: () => new Promise(() => {}) })).ok, true);
    assert.equal((await napis({ text: 'Čtvrtá' }, { push: async () => { throw new Error('výpadek'); } })).ok, true);
    assert.deepEqual(await kroky(x), ['schvalena', 'nesouhlas', 'nesouhlas', 'nesouhlas', 'nesouhlas']);

    // Vyřízený zmizí, může napsat znovu.
    assert.equal((await vyriditNesouhlas(sql, { id })).ok, true);
    assert.equal((await nacti(x)).kVyplate[0].nesouhlas, false);

    for (const telo of [{}, { text: '' }, { text: ' \n ' }, { text: null }, { text: {} }, { text: 'x'.repeat(MAX_NESOUHLAS + 1) }, []]) {
      await odmitne(api.post(cesta(x.pl, `/${pid}/nesouhlas`), telo), 400, 'neplatna-data', JSON.stringify(telo).slice(0, 30));
    }
    await uloz(x, `/${pid}/nesouhlas`, { text: 'x'.repeat(MAX_NESOUHLAS) });
    for (const spatne of [String(id), pid.toUpperCase(), 'x', `${pid}'`, '\0']) {
      await odmitne(api.post(cesta(x.pl, `/${encodeURIComponent(spatne)}/nesouhlas`), { text: 'Nesedí' }), 404, 'odmena-nenalezena', spatne);
    }

    await od.zaplat(await od.odmena(id));
    await odmitne(api.post(cesta(x.pl, `/${pid}/nesouhlas`), { text: 'Pozdě' }), 409, 'odmena-vyplacena');
    const vlastni = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const jeji = await priraditFakturu(sql, { osloveniId: vlastni.o, invoiceId: (await od.faktura()).id, now: NOW });
    await odmitne(api.post(cesta(vlastni.pl, `/${await publicId(jeji.id)}/nesouhlas`), { text: 'Nesedí' }), 404, 'odmena-nenalezena');
  });

  test('velké tělo 413, cizí typ 415, rozbitý JSON 400, a nic se neuloží', async () => {
    const x = await od.zakazka(shop);
    const pid = await publicId((await od.schval(x)).id);
    const pred = await nacti(x);
    const { klic, hash } = (await import('../src/eshop-klice.js')).vygenerujKlic();
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${shop.id}, ${hash}, 'test')`;
    const posli = async (kam, body, typ = 'application/json') => {
      const res = await fetch(`${BASE}/api/eshop${cesta(x.pl, kam)}`, { method: 'POST', headers: { authorization: `Bearer ${klic}`, 'content-type': typ }, body });
      return { status: res.status, hlavicky: res.headers, telo: await res.json() };
    };
    for (const kam of ['/udaje', '/vyuctovani', `/${pid}/nesouhlas`]) {
      const velke = posli(kam, JSON.stringify({ text: 'x'.repeat(64 * 1024) }));
      await odmitne(velke, 413, 'prilis-velke', kam);
      assert.equal((await velke).telo.error, 'Požadavek je příliš velký (nejvýš 64 KB)');
      await odmitne(posli(kam, 'jmeno=Eva', 'application/x-www-form-urlencoded'), 415, 'nepodporovany-typ', kam);
      await odmitne(posli(kam, '{"jmeno":'), 400, 'neplatna-data', kam);
    }
    // 1 000 znaků napsaných jako \uXXXX se vejde.
    const dlouhy = await posli(`/${pid}/nesouhlas`, `{"text":"${'\\u017e'.repeat(MAX_NESOUHLAS)}"}`);
    assert.equal(dlouhy.status, 200);
    assert.deepEqual({ ...dlouhy.telo, kVyplate: [{ ...dlouhy.telo.kVyplate[0], nesouhlas: false }] }, pred);
  });

  // ── Doklad ke stažení ────────────────────────────────────────

  test('PDF: jen platný doklad od nás, který na disku opravdu je', async () => {
    const x = await od.zakazka(shop);
    const pid = await sPdf(x);
    const [o] = (await nacti(x)).kVyplate;
    assert.deepEqual([o.id, o.pdf], [pid, true]);
    const r = await api.get(cesta(x.pl, `/${pid}/pdf`));
    assert.equal(r.status, 200);
    assert.deepEqual(r.telo, PDF);
    assert.deepEqual(['content-type', 'content-disposition', 'cache-control', 'x-content-type-options', 'content-length'].map((h) => r.hlavicky.get(h)),
      ['application/pdf', `inline; filename="Doklad-o-odmene-${o.cislo}.pdf"; filename*=UTF-8''Doklad-o-odmene-${o.cislo}.pdf`, 'private, no-store', 'nosniff', String(PDF.length)]);
    const s = await od.zakazka(shop, S_VYUCTOVANIM);
    const vyuctovani = await sPdf(s);
    assert.match((await api.get(cesta(s.pl, `/${vyuctovani}/pdf`))).hlavicky.get('content-disposition'), /^inline; filename="Vyuctovani-2027-\d{3}-001\.pdf"/);

    // Doklad patří zase jen k ní, i když už nespolupracuje.
    assert.equal((await nastavStav(sql, x.pl.id, 'nespolupracuje')).zmeneno, true);
    assert.equal((await api.get(cesta(x.pl, `/${pid}/pdf`))).status, 200);
    const nejde = async (kdo, id, popis) => odmitne(api.get(cesta(kdo.pl, `/${id}/pdf`)), 404, 'odmena-nenalezena', popis);
    for (const id of ['x', '\0', '../../etc/passwd', pid.toUpperCase()]) await nejde(x, encodeURIComponent(id), id);

    // Soubor z disku zmizel: nenabízí se a nespadne to.
    const [{ attachment_path: soubor }] = await sql`SELECT u.attachment_path FROM pletarky_odmeny odm JOIN receipts u ON u.id = odm.receipt_id WHERE odm.public_id = ${pid}`;
    await unlink(path.join(MEDIA_DIR, soubor));
    assert.equal((await nacti(x)).kVyplate[0].pdf, false);
    await nejde(x, pid, 'soubor chybí');

    const bez = await od.zakazka(shop);
    await nejde(bez, await publicId((await od.schval(bez)).id), 'PDF ještě není');
    const vlastni = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const [{ soubor: jejiPdf }] = await sql`SELECT attachment_path AS soubor FROM accounting_invoices WHERE id = (SELECT invoice_id FROM pletarky_odmeny WHERE public_id = ${vyuctovani})`;
    const jeji = await priraditFakturu(sql, { osloveniId: vlastni.o, invoiceId: (await od.faktura({ attachment_path: jejiPdf })).id, now: NOW });
    await nejde(vlastni, await publicId(jeji.id), 'vlastní faktura');
    // Po zrušení a novém schválení platí jen nový doklad, i s novým „Nesedí to“.
    const [{ id }] = await od.odmeny(s);
    assert.equal((await ulozNesouhlas(sql, { shopId: shop.id, contactId: s.pl.contact_id, publicId: vyuctovani, text: 'Nesedí' })).ok, true);
    assert.equal((await zrusitOdmenu(sql, { id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);
    await nejde(s, vyuctovani, 'zrušený doklad');
    const novy = await sPdf(s);
    assert.notEqual(novy, vyuctovani);
    assert.deepEqual((await nacti(s)).kVyplate.map((n) => [n.id, n.nesouhlas, n.pdf]), [[novy, false, true]]);
    await nejde(s, vyuctovani, 'zrušený doklad po novém schválení');
    await odmitne(api.post(cesta(s.pl, `/${vyuctovani}/nesouhlas`), { text: 'Nesedí' }), 404, 'odmena-nenalezena');
  });

  // ── Co o odměnách řekne zbytek API ───────────────────────────

  test('účet řekne maOdmeny, jen když má v tomhle e-shopu aspoň jednu odměnu, i dávno vyplacenou', async () => {
    const x = await od.zakazka(shop, { stav: 'hotova' });
    const ucet = async (odkud = api) => {
      const { telo } = await odkud.get(`/users?email=${encodeURIComponent(x.pl.email)}`);
      const { telo: podleId } = await odkud.get(`/users/${x.pl.contact_id}`);
      assert.deepEqual(podleId, telo);
      return telo.maOdmeny;
    };
    assert.equal(await ucet(), false, 'nárok ještě není odměna');
    const nic = await bezOdmeny(sql, { osloveniId: x.o, duvod: DUVOD, now: NOW });
    assert.equal(await ucet(), false, 'bez odměny');
    assert.equal((await zrusitOdmenu(sql, { id: nic.id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);
    assert.equal(await ucet(), false, 'zrušená');
    const { id } = await od.schval(x);
    assert.equal(await ucet(), true);
    await od.vyrid(id);
    assert.equal(await ucet(), true, 'vyplacená');
    assert.equal((await smazatPletarku(sql, x.pl.id, { uplne: true })).ok, true);
    assert.equal(await ucet(), true, 'i po zrušené registraci pletařky');

    // Úprava a nová registrace zrušeného účtu vracejí totéž, druhý e-shop o odměnách neví.
    assert.equal((await api.patch(`/users/${x.pl.contact_id}`, { mesto: 'Tajnov' })).telo.maOdmeny, true);
    const registrace = { email: x.pl.email, jmeno: 'Marie', prijmeni: 'Smyšlená' };
    assert.deepEqual([(await jineApi.post('/users', registrace)).telo.maOdmeny, await ucet(jineApi)], [false, false]);
    await sql`UPDATE crm_contact_shops SET is_registered = FALSE WHERE contact_id = ${x.pl.contact_id} AND shop_id = ${shop.id}`;
    assert.equal((await api.post('/users', registrace)).telo.maOdmeny, true);
  });

  test('detail zakázky řekne odmenaStav, aby v účtu nezůstal slib, který už neplatí', async () => {
    const detail = async (x) => {
      const { status, telo } = await api.get(`/pletarky/${x.pl.contact_id}/poptavky/${x.o}`);
      assert.equal(status, 200);
      return [telo.krok, telo.odmena, telo.odmenaStav];
    };
    for (const [volby, krok, odmena] of [[{}, 'doruceno', undefined], [{ stav: 'hotova' }, 'hotovo', undefined], [ZRUSENA, 'zruseno', 'cast']]) {
      const x = await od.zakazka(shop, volby);
      const stav = [krok, odmena];
      assert.deepEqual(await detail(x), [...stav, null], 'o odměně ještě nikdo nerozhodl');
      const nic = await bezOdmeny(sql, { osloveniId: x.o, duvod: DUVOD, now: NOW });
      assert.deepEqual(await detail(x), [...stav, 'neni']);
      assert.equal((await zrusitOdmenu(sql, { id: nic.id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);
      assert.deepEqual(await detail(x), [...stav, null], 'zrušené rozhodnutí neplatí');
      const { id } = await od.schval(x, { castka: 400, duvod: DUVOD });
      assert.deepEqual(await detail(x), [...stav, 'schvalena']);
      await od.zaplat(await od.odmena(id), { castka: 400 });
      assert.deepEqual(await detail(x), [...stav, 'zaplacena']);
    }
  });

  test('Peněženka se sto padesáti zakázkami se načte dřív než za tři vteřiny', async () => {
    const x = await od.zakazka(shop);
    await sql`
      INSERT INTO poptavky (id, cislo, shop_id, zdroj, typ, nazev, jmeno, email, telefon, udaje, stav, prijato_at)
      SELECT q.id || '-' || n, q.cislo || '-' || n, q.shop_id, q.zdroj, q.typ, q.nazev, q.jmeno, q.email, q.telefon, q.udaje, q.stav, q.prijato_at
        FROM poptavky q, generate_series(1, 150) n WHERE q.id = ${x.p.id}`;
    await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace, termin, odeslano_at, odpoved_at, rozhodnuto_at, potvrzeno_at, potvrzeni, predano_at, doruceno_at)
      SELECT o.poptavka_id || '-' || n, o.pletarka_id, o.stav, o.cena_prace, o.termin, o.odeslano_at, o.odpoved_at, o.rozhodnuto_at, o.potvrzeno_at, o.potvrzeni, o.predano_at, o.doruceno_at
        FROM poptavky_pletarky o, generate_series(1, 150) n WHERE o.id = ${x.o}`;
    const zacatek = performance.now();
    const p = await nacti(x);
    const trvalo = performance.now() - zacatek;
    assert.equal(p.kVyplate.length, 151);
    assert.ok(trvalo < 3000, `trvalo ${Math.round(trvalo)} ms`);
  });
});
