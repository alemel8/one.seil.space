// Údaje k výplatě a souhlas s vyúčtováním (src/pletarky-odmeny.js). Podle nich
// odcházejí peníze, proto se hlídá hlavně:
//
//  - ukládá se jen úplná a platná sada pro její druh dokladu, jinak nic, ani
//    prázdný řádek. Pole, které ve vstupu chybí, zůstává uložené;
//  - číslo účtu je v jednom tvaru a IBAN k němu vždycky patří;
//  - změna účtu na jiný se pozná a řekne volajícímu, první vyplnění ani totéž
//    číslo v jiném zápisu změna není;
//  - souhlas platí jen podle vyuctovani_at, zrušení nechá znění a posune lhůtu
//    na vlastní fakturu, opakované zrušení už ne;
//  - souběh: zápis z účtu a z karty pletařky se nesmíchá ani neztratí, karta
//    se starými údaji neprojde, zápis během mazání profilu nic nenechá a na
//    rozeslání poptávky se nečeká;
//  - v logu není jméno, adresa, datum narození ani účet.
//
// Zámky drží v testu druhé spojení. Potřebuje místní databázi, nic neodesílá
// a smyšlené údaje po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-vyplatni-udaje.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import { udajeKVyplate, ulozUdaje, ulozVyuctovani } from '../src/pletarky-odmeny.js';
import { nactiZakazky } from '../src/pletarky-postup.js';
import { fakturaDo } from '../src/pletarky-vyplata.js';
import { registrujUcetEshopu, smazatPletarku, ulozPletarku, zalozPletarku } from '../src/pletarky.js';
import { zalozPoptavku } from '../src/poptavky.js';

const NOW = new Date('2027-03-10T10:00:00Z');
const POZDEJI = new Date('2027-03-12T10:00:00Z');
const ICO = '27082440';
const ZNENI = '2026-12-28';
const UCET = '19-2000145399/0800';
const IBAN = 'CZ6508000000192000145399';
const JINY = '2000145399/0800';
const JINY_IBAN = 'CZ7908000000002000145399';
const VSE = Object.freeze({ jmeno: 'Drahomíra Smyšlená', ulice: 'Vymyšlená 12', mesto: 'Tajnov', psc: '19876', narozeni: '1979-11-23', ucet: UCET });
const PRAZDNE = Object.freeze({
  jmeno: '', ulice: '', mesto: '', psc: '', narozeni: null, ucet: '', iban: '', vyuctovani_at: null, vyuctovani_zneni: '', vyuctovani_zruseno_at: null,
  ucet_zmenen_at: null, rada: null, zmeneno: null,
});
const ULOZENO = Object.freeze({ ok: true, bezeZmeny: false, ucetZmenen: false });
const ZMENEN = Object.freeze({ ok: true, bezeZmeny: false, ucetZmenen: true });
const STEJNE = Object.freeze({ ok: true, bezeZmeny: true, ucetZmenen: false });

describe('údaje k výplatě', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  let sql; let shop;
  let poradi = 0;

  /** Nová spolupracující pletařka; ico, platce_dph a stav jdou do profilu. */
  async function pletarka({ ico = '', ...sloupce } = {}) {
    const email = `udaje-${r}-${++poradi}@pletarky-test.cz`;
    emaily.push(email);
    return sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, shop, { email, jmeno: 'Drahomíra', prijmeni: 'Smyšlená', telefon: '+420 608 000 111' });
      const pl = await zalozPletarku(tx, { contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', emailOverenAt: NOW, registrovanaAt: NOW, smazatPo: null, profil: { ico } });
      if (Object.keys(sloupce).length) await tx`UPDATE pletarky SET ${tx(sloupce)} WHERE id = ${pl.id}`;
      return pl;
    });
  }
  const uloz = (pl, vstup, volby = {}, db = sql) => ulozUdaje(db, pl.id, vstup, { now: NOW, ...volby });
  const souhlas = (pl, vstup = {}, volby = {}, db = sql) => ulozVyuctovani(db, pl.id, { souhlas: true, zneni: ZNENI, ...vstup }, { now: NOW, ...volby });
  const zrus = (pl, volby = {}, db = sql) => ulozVyuctovani(db, pl.id, { souhlas: false }, { now: NOW, ...volby });
  const radku = async (pl) => (await sql`SELECT COUNT(*)::int AS n FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${pl.id}`)[0].n;
  const udaje = (pl) => udajeKVyplate(sql, pl.id);
  /** Jen to, co se dá vyplnit, a dopočítaný IBAN. */
  const vyplneno = async (pl) => { const { jmeno, ulice, mesto, psc, narozeni, ucet, iban } = await udaje(pl); return { jmeno, ulice, mesto, psc, narozeni, ucet, iban }; };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`udaje-${r}`}, ${`Údaje ${r}`}, 'https://www.pletarky-test.cz', TRUE, 'Dílna', 'info@pletarky-test.cz') RETURNING *`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    await sql.end();
  });

  // ── Uložení ──────────────────────────────────────────────────

  test('první vyplnění: účet v jednom tvaru i s IBANem, PSČ bez mezery, texty bez zbytečných mezer', async () => {
    const pl = await pletarka();
    assert.deepEqual(await udaje(pl), PRAZDNE, 'dokud nic není, je to prázdný objekt');
    assert.deepEqual(await uloz(pl, {
      jmeno: '  Drahomíra \n Smyšlená ', ulice: 'Vymyšlená  12', mesto: 'Tajnov', psc: '198 76', narozeni: '1979-11-23', ucet: ' cz65 0800 0000 1920 0014 5399 ',
      iban: 'CZ0000000000000000000000', rada: 7, vyuctovani_at: NOW, neznamePole: 'x',
    }), ULOZENO);
    const ulozene = await udaje(pl);
    assert.match(ulozene.zmeneno, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/, 'i s mikrosekundami');
    assert.deepEqual({ ...ulozene, zmeneno: null }, { ...PRAZDNE, ...VSE, iban: IBAN }, 'jiná pole vstup nenastaví');
  });

  test('co ve vstupu chybí, zůstane; prázdné se vymaže a povinné prázdné být nesmí', async () => {
    const pl = await pletarka();
    await uloz(pl, VSE);
    assert.deepEqual(await uloz(pl, { mesto: 'Jinde', psc: '10000' }), ULOZENO);
    assert.deepEqual(await vyplneno(pl), { ...VSE, mesto: 'Jinde', psc: '10000', iban: IBAN });
    for (const pole of Object.keys(VSE)) {
      for (const nic of ['', null, '   ']) assert.deepEqual(await uloz(pl, { [pole]: nic }), { chyba: 'neplatna-data', chyby: { [pole]: 'povinne' } }, `${pole} ${JSON.stringify(nic)}`);
    }
    assert.deepEqual(await vyplneno(pl), { ...VSE, mesto: 'Jinde', psc: '10000', iban: IBAN }, 'odmítnutí nic nesmaže');
    // S IČO bez souhlasu stojí jméno i adresa na její faktuře, vymazat je jde.
    await sql`UPDATE pletarky SET ico = ${ICO} WHERE id = ${pl.id}`;
    assert.deepEqual(await uloz(pl, { jmeno: '', ulice: null }), ULOZENO);
    assert.deepEqual(await vyplneno(pl), { ...VSE, jmeno: '', ulice: '', mesto: 'Jinde', psc: '10000', narozeni: null, iban: IBAN });
  });

  test('každý druh dokladu chce svoje, neúplné údaje nezaloží ani řádek', async () => {
    const VSECHNO = { jmeno: 'povinne', ulice: 'povinne', mesto: 'povinne', psc: 'povinne', narozeni: 'povinne', ucet: 'povinne' };
    const { narozeni: _, ...bezNarozeni } = VSECHNO;
    const bezIco = await pletarka();
    assert.deepEqual(await uloz(bezIco, {}), { chyba: 'neplatna-data', chyby: VSECHNO });
    assert.deepEqual(await uloz(bezIco, null), { chyba: 'neplatna-data', chyby: VSECHNO });
    assert.deepEqual(await uloz(bezIco, { ucet: UCET, psc: '19876' }), { chyba: 'neplatna-data', chyby: { jmeno: 'povinne', ulice: 'povinne', mesto: 'povinne', narozeni: 'povinne' } });
    assert.equal(await radku(bezIco), 0);

    const sSouhlasem = await pletarka({ ico: ICO });
    assert.deepEqual(await souhlas(sSouhlasem), { ok: true, bezeZmeny: false });
    assert.deepEqual(await uloz(sSouhlasem, {}), { chyba: 'neplatna-data', chyby: bezNarozeni });
    const { narozeni: __, ...sidlo } = VSE;
    assert.deepEqual(await uloz(sSouhlasem, sidlo), ULOZENO);

    for (const profil of [{ ico: ICO }, { ico: ICO, platce_dph: true }]) {
      const pl = await pletarka(profil);
      assert.deepEqual(await uloz(pl, {}), { chyba: 'neplatna-data', chyby: { ucet: 'povinne' } });
      assert.deepEqual(await uloz(pl, { ucet: UCET }), ULOZENO, 'na vlastní faktuře stojí všechno ostatní');
    }
  });

  test('neplatná pole: řekne která a neuloží nic', async () => {
    const pl = await pletarka();
    const chyba = async (data) => { const v = await uloz(pl, { ...VSE, ...data }); assert.equal(v.chyba, 'neplatna-data', JSON.stringify(data)); return v.chyby; };
    for (const [pole, hodnota, kod] of [
      ['jmeno', 'x'.repeat(101), 'dlouhe'], ['ulice', 'x'.repeat(201), 'dlouhe'], ['mesto', 'x'.repeat(101), 'dlouhe'],
      ['jmeno', { a: 1 }, 'neplatne'], ['ulice', ['x'], 'neplatne'], ['mesto', true, 'neplatne'],
      ['psc', '1987', 'neplatne'], ['psc', '198765', 'neplatne'], ['psc', '1987a', 'neplatne'], ['psc', ['19876'], 'neplatne'], ['psc', false, 'neplatne'],
      ['narozeni', '1979-02-30', 'neplatne'], ['narozeni', '23. 11. 1979', 'neplatne'], ['narozeni', '1979-11-23T00:00:00Z', 'neplatne'], ['narozeni', {}, 'neplatne'],
      ['narozeni', '2027-03-10', 'neplatne'], ['narozeni', '2027-03-11', 'neplatne'], ['narozeni', '0079-11-23', 'neplatne'], ['narozeni', '1899-12-31', 'neplatne'],
    ]) assert.deepEqual(await chyba({ [pole]: hodnota }), { [pole]: kod }, `${pole} ${JSON.stringify(hodnota)}`);
    assert.equal(await radku(pl), 0);
    // Včerejšek je minulost, o půlnoci rozhoduje Praha.
    assert.deepEqual(await uloz(pl, { ...VSE, narozeni: '2027-03-10' }, { now: new Date('2027-03-10T23:30:00Z') }), ULOZENO);
    assert.deepEqual(await uloz(pl, { jmeno: 'x'.repeat(100), ulice: 'x'.repeat(200), mesto: 'x'.repeat(100), psc: 11000 }), ULOZENO, 'nejdelší hodnoty z webu');
  });

  test('číslo účtu, které nesedí, má vlastní kód a řekne i ostatní chyby', async () => {
    const pl = await pletarka();
    for (const ucet of ['19-2000145398/0800', '19-2000154399/0800', '0/0800', '19-2000145399/800', 'CZ66 0800 0000 1920 0014 5399', 'DE89 3704 0044 0532 0130 00', '20001453990800', 5, {}, [UCET]]) {
      assert.deepEqual(await uloz(pl, { ...VSE, ucet }), { chyba: 'ucet-neplatny', chyby: { ucet: 'neplatne' } }, JSON.stringify(ucet));
    }
    assert.deepEqual(await uloz(pl, { ucet: '124/0800', psc: 'x' }), {
      chyba: 'ucet-neplatny', chyby: { jmeno: 'povinne', ulice: 'povinne', mesto: 'povinne', psc: 'neplatne', narozeni: 'povinne', ucet: 'neplatne' },
    });
    assert.equal(await radku(pl), 0);
    await uloz(pl, VSE);
    assert.equal((await uloz(pl, { ucet: '19-2000145398/0800', mesto: 'Jinde' })).chyba, 'ucet-neplatny');
    assert.deepEqual(await vyplneno(pl), { ...VSE, iban: IBAN }, 'překlep neuloží ani ostatní pole');
  });

  test('změna účtu: první vyplnění ani týž účet jinak zapsaný ne, jiné číslo ano, i od obsluhy', async () => {
    const pl = await pletarka();
    assert.deepEqual(await uloz(pl, VSE), ULOZENO);
    assert.equal((await udaje(pl)).ucet_zmenen_at, null);
    const { zmeneno } = await udaje(pl);
    for (const ucet of [UCET, ' 000019 - 2000145399 / 0800 ', IBAN, 'CZ65 0800 0000 1920 0014 5399']) assert.deepEqual(await uloz(pl, { ucet }), STEJNE, ucet);
    assert.deepEqual([(await udaje(pl)).ucet_zmenen_at, (await udaje(pl)).zmeneno], [null, zmeneno], 'beze změny se nepíše nic');

    assert.deepEqual(await uloz(pl, { ucet: JINY }), ZMENEN);
    const po = await udaje(pl);
    assert.deepEqual([po.ucet, po.iban, po.ucet_zmenen_at], [JINY, JINY_IBAN, NOW]);
    assert.notEqual(po.zmeneno, zmeneno);
    assert.deepEqual(await uloz(pl, { ucet: JINY, mesto: 'Jinde' }, { now: POZDEJI }), ULOZENO, 'změna jiného pole');
    assert.deepEqual((await udaje(pl)).ucet_zmenen_at, NOW, 'den změny účtu zůstává');
    assert.deepEqual(await uloz(pl, { ucet: UCET }, { now: POZDEJI, uzivatelId: 5 }), ZMENEN, 'zpátky na první je taky změna');
    assert.deepEqual((await udaje(pl)).ucet_zmenen_at, POZDEJI);
  });

  test('s IČO se datum narození nedrží: další uložení ho vymaže a nové nevezme', async () => {
    const pl = await pletarka();
    await uloz(pl, VSE);
    await sql`UPDATE pletarky SET ico = ${ICO} WHERE id = ${pl.id}`;
    assert.deepEqual(await uloz(pl, { narozeni: '1980-01-01' }), ULOZENO);
    assert.deepEqual(await vyplneno(pl), { ...VSE, narozeni: null, iban: IBAN });
    assert.deepEqual(await uloz(pl, { narozeni: 'nesmysl' }), STEJNE, 'pole, které se nedrží, nemůže být špatně');
  });

  test('datum narození zmizí hned, jak se k profilu uloží IČO; jiná změna profilu se údajů netýká', async () => {
    const pl = await pletarka();
    await uloz(pl, VSE);
    const pred = await udaje(pl);
    assert.equal((await ulozPletarku(sql, pl.id, { region: 'Brno', ico: '' })).ok, true);
    assert.deepEqual(await ulozPletarku(sql, pl.id, { ico: '12345678' }), { chyby: { ico: 'ico' } });
    assert.deepEqual(await udaje(pl), pred);
    assert.equal((await ulozPletarku(sql, pl.id, { ico: ICO })).ok, true);
    const po = await udaje(pl);
    assert.deepEqual({ ...po, zmeneno: null }, { ...pred, narozeni: null, zmeneno: null });
    assert.notEqual(po.zmeneno, pred.zmeneno, 'stránka, která datum ještě ukazuje, pozná změnu');
    assert.equal((await ulozPletarku(sql, pl.id, { ico: ICO, region: 'Praha' })).ok, true);
    assert.deepEqual(await udaje(pl), po);
  });

  test('stránka se staršími údaji nic nepřepíše', async () => {
    const pl = await pletarka();
    const konflikt = { chyba: 'konflikt', duvod: 'zmeneno' };
    // Karta ukázala prázdné údaje, pletařka je mezitím vyplnila.
    await uloz(pl, VSE);
    for (const zmeneno of [null, '']) assert.deepEqual(await uloz(pl, { ...VSE, ucet: JINY }, { zmeneno }), konflikt);
    const { zmeneno } = await udaje(pl);
    assert.deepEqual(await uloz(pl, { mesto: 'Jinde' }, { zmeneno }), ULOZENO);
    assert.deepEqual(await uloz(pl, { mesto: 'Ještě jinde' }, { zmeneno }), konflikt, 'podruhé z téže stránky');
    assert.deepEqual(await uloz(pl, { mesto: '' }, { zmeneno }), konflikt, 'napřed ať vidí, co platí');
    assert.deepEqual(await uloz(pl, { mesto: 'Jinde' }, { zmeneno }), STEJNE, 'dvojklik');
    assert.equal((await udaje(pl)).mesto, 'Jinde');
    // První vyplnění z karty, která ukázala prázdno.
    assert.deepEqual(await uloz(await pletarka(), VSE, { zmeneno: '' }), ULOZENO);
  });

  test('uložit jde i po konci spolupráce, bez profilu ne', async () => {
    assert.deepEqual(await uloz(await pletarka({ stav: 'nespolupracuje' }), VSE), ULOZENO);
    const smazana = await pletarka({ stav: 'nespolupracuje' });
    assert.equal((await smazatPletarku(sql, smazana.id)).zachovanZaznam, true);
    for (const pl of [smazana, { id: 'neexistuje' }]) {
      assert.deepEqual(await uloz(pl, VSE), { chyba: 'pletarka-nenalezena' });
      assert.deepEqual(await souhlas(pl), { chyba: 'pletarka-nenalezena' });
      assert.equal(await radku(pl), 0);
    }
  });

  test('do logu jde jen id a co se stalo', async () => {
    const zapsano = [];
    const log = Object.fromEntries(['info', 'warn', 'error'].map((u) => [u, (...x) => zapsano.push([u, ...x])]));
    const pl = await pletarka({ ico: ICO });
    await uloz(pl, VSE, { log, uzivatelId: 5 });
    await uloz(pl, { ucet: JINY }, { log });
    await uloz(pl, { ucet: JINY }, { log });
    await uloz(pl, { ucet: '19-2000145398/0800' }, { log });
    await souhlas(pl, {}, { log });
    await zrus(pl, { log });
    assert.deepEqual(zapsano, [
      ['info', { pletarka: pl.id, userId: 5, ucetZmenen: false }, 'Údaje k výplatě uložené'],
      ['info', { pletarka: pl.id, userId: null, ucetZmenen: true }, 'Údaje k výplatě uložené'],
      ['info', { pletarka: pl.id, souhlas: true }, 'Souhlas s vyúčtováním změněný'],
      ['info', { pletarka: pl.id, souhlas: false }, 'Souhlas s vyúčtováním změněný'],
    ]);
  });

  // ── Souhlas s vyúčtováním ────────────────────────────────────

  const oSouhlasu = async (pl) => { const u = await udaje(pl); return [u.vyuctovani_at, u.vyuctovani_zneni, u.vyuctovani_zruseno_at]; };

  test('souhlas: čas a znění, opakovaný ho neposune, novější znění ano; zrušení znění nechá', async () => {
    const pl = await pletarka({ ico: ICO });
    assert.deepEqual(await zrus(pl), { ok: true, bezeZmeny: true }, 'není co zrušit');
    assert.equal(await radku(pl), 0);
    assert.deepEqual(await souhlas(pl), { ok: true, bezeZmeny: false });
    assert.deepEqual(await oSouhlasu(pl), [NOW, ZNENI, null]);
    assert.deepEqual(await souhlas(pl, {}, { now: POZDEJI }), { ok: true, bezeZmeny: true });
    assert.deepEqual(await oSouhlasu(pl), [NOW, ZNENI, null], 'platí den, kdy souhlasila');
    assert.deepEqual(await souhlas(pl, { zneni: '2027-03-01' }, { now: POZDEJI }), { ok: true, bezeZmeny: false });
    assert.deepEqual(await oSouhlasu(pl), [POZDEJI, '2027-03-01', null]);

    // Web posílá znění i při zrušení, uložené se jím nepřepíše.
    assert.deepEqual(await ulozVyuctovani(sql, pl.id, { souhlas: false, zneni: ZNENI }, { now: NOW }), { ok: true, bezeZmeny: false });
    assert.deepEqual(await oSouhlasu(pl), [null, '2027-03-01', NOW]);
    assert.deepEqual(await zrus(pl, { now: POZDEJI }), { ok: true, bezeZmeny: true });
    assert.deepEqual(await oSouhlasu(pl), [null, '2027-03-01', NOW], 'druhé zrušení lhůtu na fakturu neposune');
    // Znovu a se stejným zněním: platí od teď, den dřívějšího zrušení zůstává.
    assert.deepEqual(await souhlas(pl, { zneni: '2027-03-01' }, { now: POZDEJI }), { ok: true, bezeZmeny: false });
    assert.deepEqual(await oSouhlasu(pl), [POZDEJI, '2027-03-01', NOW]);
  });

  test('platnost se čte jen z vyuctovani_at a lhůta na vlastní fakturu běží nejdřív od zrušení', async () => {
    const pl = await pletarka({ ico: ICO });
    await uloz(pl, VSE);
    const p = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: NOW, predlohaPletarkam: false, typ: 'Upletení', nazev: 'Čepice',
      jmeno: 'Jana Vymyšlená', email: `zakaznice-${r}@pletarky-test.cz`, telefon: '', firma: '', ico: '', zprava: '', udaje: [], polozky: [],
    }, { prilohy: [] });
    const [o] = await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, cena_prace, rozhodnuto_at, predano_at)
      VALUES (${p.id}, ${pl.id}, 'vybrana', 800, ${NOW}, '2027-03-01T10:00:00Z') RETURNING id`;
    const doklad = async () => { const [z] = await nactiZakazky(sql, { osloveniIds: [Number(o.id)] }); return [z.doklad, fakturaDo(z)]; };
    assert.deepEqual(await doklad(), ['faktura', '2027-03-16'], '15 dnů od předání');
    await souhlas(pl);
    assert.deepEqual(await doklad(), ['vyuctovani', null]);
    await zrus(pl, { now: POZDEJI });
    assert.deepEqual(await doklad(), ['faktura', '2027-03-27'], '15 dnů od zrušení');
    await souhlas(pl, {}, { now: POZDEJI });
    assert.deepEqual(await doklad(), ['vyuctovani', null], 'den zrušení po novém souhlasu nic neznamená');
  });

  test('souhlas jen s IČO a neplátce DPH a se skutečným datem znění', async () => {
    const chyba = (chyby) => ({ chyba: 'neplatna-data', chyby });
    for (const profil of [{}, { ico: ICO, platce_dph: true }]) {
      const pl = await pletarka(profil);
      assert.deepEqual(await souhlas(pl), chyba({ ico: 'neplatne' }));
      assert.deepEqual(await zrus(pl), chyba({ ico: 'neplatne' }));
      assert.equal(await radku(pl), 0);
    }
    const pl = await pletarka({ ico: ICO });
    for (const zneni of [undefined, null, '', '2026-02-30', '28. 12. 2026', '2026-12-28T00:00:00Z', 20261228]) {
      assert.deepEqual(await ulozVyuctovani(sql, pl.id, { souhlas: true, zneni }, { now: NOW }), chyba({ zneni: 'neplatne' }), String(zneni));
    }
    for (const co of [undefined, null, 'true', 1]) assert.deepEqual(await ulozVyuctovani(sql, pl.id, { souhlas: co, zneni: ZNENI }, { now: NOW }), chyba({ souhlas: 'neplatne' }), String(co));
    assert.deepEqual(await ulozVyuctovani(sql, pl.id), chyba({ souhlas: 'neplatne' }));
    assert.equal(await radku(pl), 0);
    // Web s novým zněním jde nasadit i večer předem, IČO ani DPH se tím nezměnily.
    assert.deepEqual(await souhlas(pl, { zneni: '2027-03-11' }), { ok: true, bezeZmeny: false });
  });

  test('souhlas a údaje na sebe nesahají, schválení ale pozná změnu obojího', async () => {
    const pl = await pletarka({ ico: ICO });
    await uloz(pl, VSE);
    const pred = await udaje(pl);
    await sql`UPDATE pletarky_vyplatni_udaje SET rada = ${100_000 + poradi} WHERE pletarka_id = ${pl.id}`;
    await souhlas(pl);
    const po = await udaje(pl);
    assert.deepEqual({ ...po, zmeneno: null }, { ...pred, rada: 100_000 + poradi, vyuctovani_at: NOW, vyuctovani_zneni: ZNENI, zmeneno: null });
    assert.notEqual(po.zmeneno, pred.zmeneno);
    await uloz(pl, { mesto: 'Jinde' });
    const potom = await udaje(pl);
    assert.deepEqual({ ...potom, zmeneno: null }, { ...po, mesto: 'Jinde', zmeneno: null }, 'číslo řady ani souhlas uložení údajů nemění');
    assert.notEqual(potom.zmeneno, po.zmeneno);
  });

  // ── Souběh ───────────────────────────────────────────────────

  const zamekUdaju = (pl) => (tx) => tx`SELECT 1 FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${pl.id} FOR UPDATE`;
  const zamekProfilu = (pl) => (tx) => tx`SELECT 1 FROM pletarky WHERE id = ${pl.id} FOR UPDATE`;

  test('zápis z účtu a z karty naráz: karta, která přišla druhá, nepřepíše nic', async () => {
    const pl = await pletarka();
    await uloz(pl, VSE);
    const { zmeneno } = await udaje(pl);
    const [zUctu, zKarty] = await soubeh(sql, zamekUdaju(pl), [
      (s) => uloz(pl, { ucet: JINY }, {}, s),
      (s) => uloz(pl, { ...VSE, ulice: 'Stará adresa 1' }, { uzivatelId: 5, zmeneno }, s),
    ]);
    assert.deepEqual([zUctu, zKarty], [ZMENEN, { chyba: 'konflikt', duvod: 'zmeneno' }]);
    assert.deepEqual(await vyplneno(pl), { ...VSE, ucet: JINY, iban: JINY_IBAN });
  });

  test('karta první, účet druhý: platí obojí, zápis z účtu změnu adresy nezahodí', async () => {
    const pl = await pletarka();
    await uloz(pl, VSE);
    const { zmeneno } = await udaje(pl);
    const [zKarty, zUctu] = await soubeh(sql, zamekUdaju(pl), [
      (s) => uloz(pl, { ulice: 'Nová 5', psc: '10000' }, { uzivatelId: 5, zmeneno }, s),
      (s) => uloz(pl, { ucet: JINY }, {}, s),
    ]);
    assert.deepEqual([zKarty, zUctu], [ULOZENO, ZMENEN]);
    assert.deepEqual(await vyplneno(pl), { ...VSE, ulice: 'Nová 5', psc: '10000', ucet: JINY, iban: JINY_IBAN });
  });

  test('první vyplnění naráz: druhý čeká na prvního a rozhodne se nad jeho řádkem', async () => {
    // Rozepsaný první zápis drží druhé spojení.
    const prvni = (pl) => (tx) => tx`INSERT INTO pletarky_vyplatni_udaje ${tx({ pletarka_id: pl.id, ...VSE, iban: IBAN })}`;
    const zUctu = await pletarka();
    assert.deepEqual(await soubeh(sql, prvni(zUctu), [(s) => uloz(zUctu, { ...VSE, ucet: JINY }, {}, s)]), [ZMENEN], 'vyplněný účet se změnil na jiný');
    assert.deepEqual(await vyplneno(zUctu), { ...VSE, ucet: JINY, iban: JINY_IBAN });
    const zKarty = await pletarka();
    assert.deepEqual(await soubeh(sql, prvni(zKarty), [(s) => uloz(zKarty, { ...VSE, ucet: JINY }, { zmeneno: '' }, s)]), [{ chyba: 'konflikt', duvod: 'zmeneno' }]);
    assert.deepEqual(await vyplneno(zKarty), { ...VSE, iban: IBAN });
    const sIco = await pletarka({ ico: ICO });
    assert.deepEqual(await soubeh(sql, prvni(sIco), [(s) => souhlas(sIco, {}, {}, s)]), [{ ok: true, bezeZmeny: false }]);
    assert.deepEqual([(await vyplneno(sIco)).ucet, ...await oSouhlasu(sIco)], [UCET, NOW, ZNENI, null], 'souhlas údaje nepřepíše');

    // Oba od začátku: řádek je jeden, účet s IBANem ze stejného zápisu a změnu ohlásí jen jeden.
    for (let i = 0; i < 5; i++) {
      const pl = await pletarka();
      const vysledky = await soubeh(sql, zamekProfilu(pl), [(s) => uloz(pl, VSE, {}, s), (s) => uloz(pl, { ...VSE, ucet: JINY }, {}, s)]);
      assert.deepEqual(vysledky.map((v) => v.ucetZmenen).sort(), [false, true]);
      assert.equal(await radku(pl), 1);
      const posledni = vysledky[0].ucetZmenen ? { ucet: UCET, iban: IBAN } : { ucet: JINY, iban: JINY_IBAN };
      assert.deepEqual(await vyplneno(pl), { ...VSE, ...posledni });
    }
  });

  test('dvojklik: uloží se jednou a změna účtu se ohlásí jednou', async () => {
    const pl = await pletarka();
    await uloz(pl, VSE);
    const dvakrat = await soubeh(sql, zamekUdaju(pl), [(s) => uloz(pl, { ucet: JINY }, {}, s), (s) => uloz(pl, { ucet: JINY }, {}, s)]);
    assert.deepEqual(dvakrat, [ZMENEN, STEJNE]);
  });

  test('mazání profilu a zápis: buď zmizí s profilem, nebo už není kam psát', async () => {
    const napred = await pletarka();
    assert.deepEqual(await soubeh(sql, zamekProfilu(napred), [(s) => smazatPletarku(s, napred.id), (s) => uloz(napred, VSE, {}, s)]), [
      { ok: true, zachovanZaznam: false, archivovano: false, priloh: 0, poptavky: [] }, { chyba: 'pletarka-nenalezena' },
    ]);
    const potom = await pletarka();
    await uloz(potom, VSE);
    const [zapis, smazani] = await soubeh(sql, zamekUdaju(potom), [(s) => uloz(potom, { ucet: JINY }, {}, s), (s) => smazatPletarku(s, potom.id)]);
    assert.deepEqual([zapis, smazani.ok], [ZMENEN, true]);
    for (const pl of [napred, potom]) assert.equal(await radku(pl), 0);
    // Pletařka, po které zůstává jen záznam: řádek profilu je dál, ale smazaný.
    const zaznam = await pletarka({ stav: 'nespolupracuje' });
    const [, pozde] = await soubeh(sql, zamekProfilu(zaznam), [(s) => smazatPletarku(s, zaznam.id), (s) => souhlas(zaznam, {}, {}, s)]);
    assert.deepEqual(pozde, { chyba: 'pletarka-nenalezena' });
    assert.equal(await radku(zaznam), 0);
  });

  test('IČO zapsané současně s údaji: rozhodne se podle nového', async () => {
    const pl = await pletarka();
    const [v] = await soubeh(sql, (tx) => tx`UPDATE pletarky SET ico = ${ICO} WHERE id = ${pl.id}`, [(s) => uloz(pl, { narozeni: VSE.narozeni, ucet: UCET }, {}, s)]);
    assert.deepEqual(v, ULOZENO, 's IČO stačí číslo účtu');
    assert.equal((await udaje(pl)).narozeni, null);
  });

  test('IČO uložené do profilu současně s údaji: datum narození nezůstane, ať je první kdokoli', async () => {
    for (const icoNapred of [true, false]) {
      const pl = await pletarka();
      await uloz(pl, VSE);
      const prace = [(s) => ulozPletarku(s, pl.id, { ico: ICO }), (s) => uloz(pl, { narozeni: '1980-01-01' }, {}, s)];
      const vysledky = await soubeh(sql, zamekProfilu(pl), icoNapred ? prace : prace.reverse());
      assert.deepEqual(vysledky.map((v) => v.ok), [true, true]);
      assert.equal((await udaje(pl)).narozeni, null);
    }
  });

  test('na rozeslání poptávky, které drží profil po dobu odesílání, se nečeká', async () => {
    const pl = await pletarka({ ico: ICO });
    const rozeslani = await drzet((tx) => tx`SELECT 1 FROM pletarky WHERE id = ${pl.id} FOR SHARE`);
    try {
      const hned = (prace) => Promise.race([prace, new Promise((res) => { setTimeout(() => res('čeká'), 3000).unref(); })]);
      assert.deepEqual(await hned(uloz(pl, VSE)), ULOZENO);
      assert.deepEqual(await hned(souhlas(pl)), { ok: true, bezeZmeny: false });
    } finally {
      await rozeslani.konec();
    }
  });
});
