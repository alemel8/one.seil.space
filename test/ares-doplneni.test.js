// Hromadné doplnění prázdných údajů firem z ARES (src/ares-doplneni.js).
//
// Část bez databáze testuje pravidla: doplní se jen prázdná pole, adresa
// jako celek a jen když to, co firma už má, sedí se sídlem v ARES. Část
// s databází pouští celý běh nad lokální testovací DB s falešným ARES
// (bez sítě a bez serveru): zápis jen do prázdných polí i při souběžné
// úpravě, seznamy problémových firem, jeden běh naráz, přerušení, když
// ARES opakovaně neodpovídá, a výsledek v databázi po restartu.
//
//   node --test test/ares-doplneni.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/ares-doplneni.test.js

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { AresChyba } from '../src/ares.js';
import { doplnitPrazdne, spustitDoplneni, stavDoplneni, zapomenStav, pocetKandidatu } from '../src/ares-doplneni.js';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';

const ARES = {
  ico: '27082440', name: 'Alza.cz a.s.', dic: 'CZ27082440', address: 'Jankovcova 1522/53', city: 'Praha 7',
  zip: '170 00', country: 'Česká republika', legal_form: 'Akciová společnost', founded_date: '2003-08-26',
  registration_info: 'B 8573 vedená u Městského soudu v Praze', company_status: 'Aktivní',
};
const PRAZDNA = { name: 'Alza', dic: '', address: '', city: '', zip: '', country: '', legal_form: '',
  founded_date: null, registration_info: '', company_status: '' };

describe('co doplnit', () => {
  test('prázdná firma dostane všechno kromě názvu, který má', () => {
    const { zmeny, adresaNesedi } = doplnitPrazdne(PRAZDNA, ARES);
    assert.equal(adresaNesedi, false);
    assert.deepEqual(zmeny, {
      dic: 'CZ27082440', address: 'Jankovcova 1522/53', city: 'Praha 7', zip: '170 00', country: 'Česká republika',
      legal_form: 'Akciová společnost', founded_date: '2003-08-26',
      registration_info: 'B 8573 vedená u Městského soudu v Praze', company_status: 'Aktivní',
    });
  });

  test('vyplněné se nemění, ani když se od ARES liší; prázdný údaj ARES se nezapíše', () => {
    const firma = { ...PRAZDNA, name: '', dic: 'CZ00000000', legal_form: 'Jiná', founded_date: new Date('2000-01-01'), company_status: 'Neaktivní' };
    const { zmeny } = doplnitPrazdne(firma, { ...ARES, registration_info: '' });
    assert.equal(zmeny.name, 'Alza.cz a.s.', 'prázdný název se doplní');
    for (const k of ['dic', 'legal_form', 'founded_date', 'company_status', 'registration_info']) assert.ok(!(k in zmeny), k);
  });

  test('adresa: Praha bez obvodu a PSČ s mezerou i bez sedí, doplní se zbytek', () => {
    assert.deepEqual(doplnitPrazdne({ ...PRAZDNA, city: 'Praha' }, ARES).zmeny.address, 'Jankovcova 1522/53');
    const { zmeny } = doplnitPrazdne({ ...PRAZDNA, zip: '17000' }, ARES);
    assert.equal(zmeny.city, 'Praha 7');
    assert.ok(!('zip' in zmeny));
    const ulice = doplnitPrazdne({ ...PRAZDNA, address: 'Jankovcova 1522' }, ARES);
    assert.equal(ulice.zmeny.zip, '170 00', 'stejná ulice, jiný zápis čísla');
    assert.equal(doplnitPrazdne({ ...PRAZDNA, city: 'praha' }, ARES).adresaNesedi, false, 'velikost písmen');
    assert.equal(doplnitPrazdne({ ...PRAZDNA, city: 'Brno' }, { ...ARES, city: 'Brno-střed' }).adresaNesedi, false);
  });

  test('adresa nesedí: nedoplní se nic z adresy, ostatní údaje ano', () => {
    for (const firma of [{ ...PRAZDNA, city: 'Ostrava' }, { ...PRAZDNA, zip: '702 00' }, { ...PRAZDNA, address: 'Nádražní 1' }]) {
      const { zmeny, adresaNesedi } = doplnitPrazdne(firma, ARES);
      assert.equal(adresaNesedi, true, JSON.stringify(firma));
      for (const k of ['address', 'city', 'zip']) assert.ok(!(k in zmeny), k);
      assert.equal(zmeny.dic, 'CZ27082440');
      assert.equal(zmeny.country, 'Česká republika', 'stát se doplní i tak');
    }
    assert.equal(doplnitPrazdne({ ...PRAZDNA, city: 'Praha Východ' }, ARES).adresaNesedi, true, 'jiná obec se stejným začátkem');
  });

  test('celá adresa vyplněná: nesedí se nehlásí, i když je jinde', () => {
    const { zmeny, adresaNesedi } = doplnitPrazdne({ ...PRAZDNA, address: 'Pobočka 1', city: 'Brno', zip: '602 00' }, ARES);
    assert.equal(adresaNesedi, false);
    assert.ok(!('address' in zmeny));
  });
});

describe('běh nad databází', { skip: PRESKOCIT }, () => {
  let sql, userId;
  const r = crypto.randomBytes(3).toString('hex');
  // Náhodná platná IČO – falešný ARES zná jen tato, ostatní firmy v DB jsou pro něj neznámé.
  const ico = () => {
    const zaklad = String(crypto.randomInt(1_000_000, 10_000_000));
    const soucet = [...zaklad].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
    return zaklad + ((11 - (soucet % 11)) % 10);
  };
  const ICO = { plna: ico(), prazdna: ico(), nesedi: ico(), soubeh: ico(), nezname: ico() };
  const id = (k) => `dopl${r}${k}`;
  const udaje = (i) => ({ ...ARES, ico: i, name: `ARES ${i}` });

  /** Falešný ARES: zná IČO z ICO kromě „nezname“, ostatní IČO v DB nezná. */
  const falesny = (jinak = {}) => async (i) => {
    if (jinak[i]) return jinak[i]();
    if (i === ICO.nezname || !Object.values(ICO).includes(i)) throw new AresChyba('nenalezeno', 'Subjekt s tímto IČO v ARES není');
    return { udaje: udaje(i), raw: {} };
  };
  const firma = async (k) => (await sql`SELECT * FROM crm_companies WHERE id = ${id(k)}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name) VALUES (${`dopl-${r}@example.invalid`}, 'x', 'Doplnění', 'ARES') RETURNING id`;
    userId = u.id;
  });

  beforeEach(async () => {
    zapomenStav();
    await sql`DELETE FROM crm_companies WHERE id LIKE ${`dopl${r}%`}`;
    await sql`INSERT INTO crm_companies ${sql([
      { id: id('plna'), name: 'Plná', ico: ICO.plna, dic: 'CZ1', address: 'A 1', city: 'Praha', zip: '110 00', country: 'Česká republika',
        legal_form: 'X', founded_date: '2001-01-01', registration_info: 'Y', company_status: 'Aktivní' },
      { id: id('prazdna'), name: 'Prázdná', ico: `${ICO.prazdna.slice(0, 3)} ${ICO.prazdna.slice(3)}` },
      { id: id('nesedi'), name: 'Pobočka', ico: ICO.nesedi, city: 'Ostrava', dic: 'CZ-vlastni' },
      { id: id('soubeh'), name: 'Souběh', ico: ICO.soubeh },
      { id: id('nezname'), name: 'Neznámá', ico: ICO.nezname },
      { id: id('neplatne'), name: 'Překlep', ico: '12345678' },
      { id: id('bezico'), name: 'Bez IČO', ico: '' },
    ].map(f => ({ ...PRAZDNA, ...f })))}`;
  });

  after(async () => {
    if (!sql) return;
    try {
      await sql`DELETE FROM crm_companies WHERE id LIKE ${`dopl${r}%`}`;
      if (userId) await sql`DELETE FROM ares_doplneni WHERE spustil = ${userId}`;
      if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  test('doplní jen prázdná pole, problémové firmy vypíše, plnou a bez IČO nechá', async () => {
    const pred = await pocetKandidatu(sql);
    const { spusteno, hotovo } = await spustitDoplneni(sql, { userId, nacti: falesny(), pauzaMs: 0 });
    assert.equal(spusteno, true);
    await hotovo;
    const s = await stavDoplneni(sql);
    assert.equal(s.bezi, false);
    assert.equal(s.celkem, pred, 'prošly všechny firmy, kterým něco chybí');
    assert.equal(s.zpracovano, s.celkem);

    const p = await firma('prazdna');
    assert.equal(p.name, 'Prázdná', 'název se nemění');
    assert.equal(p.ico, `${ICO.prazdna.slice(0, 3)} ${ICO.prazdna.slice(3)}`, 'IČO se nepřepisuje');
    assert.equal(p.dic, 'CZ27082440');
    assert.equal(p.address, 'Jankovcova 1522/53');
    assert.equal(p.zip, '170 00');
    assert.equal(p.founded_date.toISOString().slice(0, 10), '2003-08-26');
    assert.equal(p.modified_by, userId);
    assert.equal(p.ares_synced_at, null, 'datum ověření se nezapisuje');

    const n = await firma('nesedi');
    assert.equal(n.dic, 'CZ-vlastni', 'vyplněné DIČ zůstalo');
    assert.equal(n.city, 'Ostrava');
    assert.equal(n.address, '', 'adresa se k cizímu městu nedoplnila');
    assert.equal(n.legal_form, 'Akciová společnost', 'ostatní ano');

    assert.equal((await firma('plna')).modified_by, null, 'plná firma se nedotkla');
    assert.equal((await firma('bezico')).legal_form, '');
    assert.deepEqual(s.nesedi.filter(f => f.id === id('nesedi')).map(f => f.duvod), ['CRM: Ostrava · ARES: Jankovcova 1522/53, 170 00, Praha 7']);
    assert.ok(s.nezname.some(f => f.id === id('nezname')));
    assert.ok(s.neplatne.some(f => f.id === id('neplatne')));
    assert.ok(s.pole.dic >= 2 && s.pole.address >= 1);
  });

  test('co mezitím někdo vyplnil ručně, se nepřepíše', async () => {
    const { hotovo } = await spustitDoplneni(sql, {
      userId, pauzaMs: 0,
      nacti: falesny({ [ICO.soubeh]: async () => {
        await sql`UPDATE crm_companies SET dic = 'CZ-rucne', founded_date = '1999-09-09' WHERE id = ${id('soubeh')}`;
        return { udaje: udaje(ICO.soubeh), raw: {} };
      } }),
    });
    await hotovo;
    const f = await firma('soubeh');
    assert.equal(f.dic, 'CZ-rucne');
    assert.equal(f.founded_date.toISOString().slice(0, 10), '1999-09-09');
    assert.equal(f.legal_form, 'Akciová společnost', 'prázdná pole se doplnila');
  });

  test('druhé spuštění během běhu nic nespustí; po doplnění firma mezi kandidáty není', async () => {
    let pust;
    const brzda = new Promise(res => { pust = res; });
    const prvni = await spustitDoplneni(sql, { userId, pauzaMs: 0, nacti: async (i) => { await brzda; return falesny()(i); } });
    const druhe = await spustitDoplneni(sql, { userId, pauzaMs: 0, nacti: falesny() });
    assert.equal(prvni.spusteno, true);
    assert.equal(druhe.spusteno, false);
    assert.equal((await stavDoplneni(sql)).bezi, true);
    pust();
    await prvni.hotovo;
    const [{ zustava }] = await sql`SELECT COUNT(*)::int AS zustava FROM crm_companies WHERE id = ${id('prazdna')} AND dic = ''`;
    assert.equal(zustava, 0);
  });

  test('ARES pětkrát za sebou neodpoví: běh se zastaví a řekne proč', async () => {
    // Platná IČO jsou zatím čtyři, na pět výpadků za sebou jsou potřeba další dvě.
    await sql`INSERT INTO crm_companies ${sql([6, 7].map(n => ({ ...PRAZDNA, id: id(`dalsi${n}`), name: `Další ${n}`, ico: ico() })))}`;
    const { hotovo } = await spustitDoplneni(sql, {
      userId, pauzaMs: 0,
      nacti: async () => { throw new AresChyba('nedostupne', 'ARES je nedostupný'); },
    });
    await hotovo;
    const s = await stavDoplneni(sql);
    assert.equal(s.chyby.length, 5);
    assert.match(s.preruseno, /5× za sebou neodpověděl/);
    assert.equal((await firma('prazdna')).dic, '', 'nic se nezapsalo');
  });

  test('chyba v zápisu běh ukončí a ohlásí, další spuštění jde', async () => {
    const { hotovo } = await spustitDoplneni(sql, {
      userId, pauzaMs: 0,
      nacti: async (i) => ({ udaje: { ...udaje(i), founded_date: 'není datum' }, raw: {} }),
    });
    await hotovo;
    const s = await stavDoplneni(sql);
    assert.match(s.preruseno, /Doplňování spadlo/);
    assert.equal(s.bezi, false);
    const znovu = await spustitDoplneni(sql, { userId, pauzaMs: 0, nacti: falesny() });
    assert.equal(znovu.spusteno, true);
    await znovu.hotovo;
    assert.equal((await firma('prazdna')).dic, 'CZ27082440');
  });

  test('výsledek je v databázi a po restartu se ukáže stejný', async () => {
    const { hotovo } = await spustitDoplneni(sql, { userId, nacti: falesny(), pauzaMs: 0 });
    await hotovo;
    const pred = await stavDoplneni(sql);
    zapomenStav(); // jako po restartu procesu
    assert.deepEqual(await stavDoplneni(sql), pred);
    const [radek] = await sql`SELECT konec, spustil FROM ares_doplneni ORDER BY id DESC LIMIT 1`;
    assert.ok(radek.konec, 'konec běhu je v databázi');
    assert.equal(radek.spustil, userId);
  });

  test('běh přerušený restartem se po něm ohlásí jako přerušený, ne jako běžící', async () => {
    let pust;
    const brzda = new Promise(res => { pust = res; });
    const beh = await spustitDoplneni(sql, { userId, pauzaMs: 0, nacti: async (i) => { await brzda; return falesny()(i); } });
    zapomenStav(); // proces skončil uprostřed běhu
    const s = await stavDoplneni(sql);
    assert.equal(s.bezi, false);
    assert.match(s.preruseno, /přerušil restart serveru/);
    const [radek] = await sql`SELECT stav FROM ares_doplneni ORDER BY id DESC LIMIT 1`;
    assert.equal(radek.stav.bezi, false, 'oprava je i v databázi');
    const novy = await spustitDoplneni(sql, { userId, pauzaMs: 0, nacti: falesny() });
    assert.equal(novy.spusteno, true, 'nový běh jde spustit');
    pust();
    await Promise.all([beh.hotovo, novy.hotovo]);
  });
});
