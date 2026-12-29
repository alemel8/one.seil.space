// Dodavatel přijaté faktury: údaje z ARES a firma ve Firmách v CRM
// (src/dodavatel-faktury.js). Část bez serveru volá doplnDodavatele přímo
// s napodobeninou ARES jako funkcí, část proti serveru zakládá a upravuje
// přijatou fakturu formulářem a potřebuje napodobeninu ARES na TEST_ARES_PORT
// (server s ARES_URL), jako test/crm-ares.test.js. Na skutečný ARES se nechodí.
//
//   ARES_URL=http://127.0.0.1:3997 PORT=3999 DATABASE_URL=… SESSION_SECRET=… NODE_ENV=test node src/server.js
//   TEST_ARES_PORT=3997 DATABASE_URL=… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/dodavatel-faktury.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { doplnDodavatele, zmenaDodavatele, ZDROJ_FIRMY } from '../src/dodavatel-faktury.js';
import { AresChyba, prevedZAres } from '../src/ares.js';

const PORT_ARES = Number(process.env.TEST_ARES_PORT) || 0;
const PRESKOCIT_ARES = PRESKOCIT || (!PORT_ARES && 'bez TEST_ARES_PORT (napodobenina ARES, server s ARES_URL) se test přeskakuje');

/** Náhodné IČO s platnou kontrolní číslicí – testy se nepotkají s daty předchozích běhů. */
function nahodneIco() {
  for (;;) {
    const zaklad = String(crypto.randomInt(1_000_000, 10_000_000));
    const soucet = [...zaklad].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
    const kontrolni = (11 - (soucet % 11)) % 10;
    // Zbytek 1 dává kontrolní 0 i 10 % 10 – normalizujIco bere jen jednu, ať test nezáleží na náhodě.
    if (soucet % 11 !== 1) return zaklad + kontrolni;
  }
}

/** Základní záznam ARES jako v odpovědi /ekonomicke-subjekty/{ico}. */
const zaznam = (ico, prepis = {}) => ({
  ico, obchodniJmeno: `Přadlena ${ico} s.r.o.`, dic: `CZ${ico}`, pravniForma: '112', datumVzniku: '2015-03-01',
  sidlo: {
    kodStatu: 'CZ', nazevStatu: 'Česká republika', nazevObce: 'Brno', nazevUlice: 'Údolní',
    cisloDomovni: 53, cisloOrientacni: 7, psc: 60200, typCisloDomovni: 1,
  },
  seznamRegistraci: { stavZdrojeRos: 'AKTIVNI' },
  ...prepis,
});

/** Napodobenina nactiFirmu: zná jen IČO z mapy, volání si pamatuje. */
function falesnyAres(znama = new Map(), { zpozdeni = 0 } = {}) {
  const volani = [];
  const nacti = async (ico) => {
    volani.push(ico);
    if (zpozdeni) await new Promise((res) => setTimeout(res, zpozdeni));
    const z = znama.get(ico);
    if (z === 'vypadek') throw new AresChyba('nedostupne', 'ARES je nedostupný');
    if (!z) throw new AresChyba('nenalezeno', 'Subjekt s tímto IČO v ARES není');
    return { udaje: prevedZAres(z), raw: z };
  };
  return { nacti, volani };
}

describe('zmenaDodavatele', () => {
  test('jiný zápis téhož IČO a DIČ není změna, jiné číslo ano', () => {
    const pred = { supplier_ico: '28115708', supplier_dic: 'CZ28115708' };
    assert.equal(zmenaDodavatele(pred, { ico: ' 281 157 08 ', dic: 'cz 28115708' }), false);
    assert.equal(zmenaDodavatele(pred, { ico: '28115708', dic: '28115708' }), false, 'CZ na začátku DIČ nehraje roli');
    assert.equal(zmenaDodavatele({ supplier_ico: '6947', supplier_dic: '' }, { ico: '00006947', dic: '' }), false, 'úvodní nuly');
    assert.equal(zmenaDodavatele(pred, { ico: '27082440', dic: 'CZ28115708' }), true);
    assert.equal(zmenaDodavatele(pred, { ico: '28115708', dic: '' }), true, 'smazané DIČ');
    assert.equal(zmenaDodavatele({ supplier_ico: null, supplier_dic: '' }, { ico: '', dic: '' }), false);
  });
});

describe('doplnDodavatele proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const prefix = `TEST-DOD-${r}-`;
  const ica = new Set();      // IČO, se kterými test zakládá firmy
  let sql, puvodniIco;

  /** Přijatá (nebo vydaná) faktura bez firmy, pokud se neřekne jinak. */
  const faktura = async (kod, { ico = null, dic = '', adresa = '', mesto = '', psc = '', firma = null, type = 'received', odberatelIco = '' } = {}) => {
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, supplier_ico, supplier_dic, supplier_address, supplier_city, supplier_zip,
        client_ico, crm_company_id, issue_date, total_amount)
      VALUES (${prefix + kod}, ${type}, ${`${r}${kod}`}, ${`Dodavatel z dokladu ${kod}`}, ${ico}, ${dic}, ${adresa}, ${mesto}, ${psc},
        ${odberatelIco}, ${firma}, CURRENT_DATE, 1210)`;
    return prefix + kod;
  };
  const nactiFakturu = async (id) => (await sql`SELECT * FROM accounting_invoices WHERE id = ${id}`)[0];
  const firmy = async (ico) => sql`SELECT * FROM crm_companies WHERE ico_klic(ico) = ico_klic(${ico}) ORDER BY created_at, id`;
  const firma = async (kod, { ico = '', dic = '', address = '', city = '', zip = '' } = {}) => {
    if (ico) ica.add(ico);
    await sql`INSERT INTO crm_companies (id, name, ico, dic, address, city, zip) VALUES (${`dod${r}${kod}`}, ${`Firma ${kod} ${r}`}, ${ico}, ${dic}, ${address}, ${city}, ${zip})`;
    return `dod${r}${kod}`;
  };
  const noveIco = () => { const ico = nahodneIco(); ica.add(ico); return ico; };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    const [nastaveni] = await sql`SELECT id, ico FROM company_settings LIMIT 1`;
    if (!nastaveni) await sql`INSERT INTO company_settings (name) VALUES ('Test')`;
    puvodniIco = nastaveni?.ico ?? '';
  });

  after(async () => {
    if (!sql) return;
    await sql`UPDATE company_settings SET ico = ${puvodniIco}`;
    await sql`DELETE FROM accounting_invoices WHERE id LIKE ${prefix + '%'}`;
    await sql`DELETE FROM crm_companies WHERE id LIKE ${`dod${r}%`} OR ico_klic(ico) = ANY(${[...ica]}::text[])`;
    await sql.end();
  });

  test('nový dodavatel: firma z ARES jako Dodavatel, faktura dostane firmu, DIČ a adresu, dřívější doklady téhož IČO taky', async () => {
    const ico = noveIco();
    const { nacti, volani } = falesnyAres(new Map([[ico, zaznam(ico)]]));
    const starsiPrijata = await faktura('a1', { ico: `CZ ${ico}` });
    const starsiVydana = await faktura('a2', { type: 'issued', odberatelIco: ico });
    const id = await faktura('a3', { ico });

    const v = await doplnDodavatele(sql, id, { nacti });
    assert.equal(v.zalozena, true);
    assert.equal(v.ares, true);
    assert.deepEqual(volani, [ico]);

    const [f] = await firmy(ico);
    assert.equal(v.firmaId, f.id);
    assert.equal(f.name, `Přadlena ${ico} s.r.o.`);
    assert.equal(f.company_type, 'Dodavatel');
    assert.equal(f.source, ZDROJ_FIRMY);
    assert.equal(f.dic, `CZ${ico}`);
    assert.equal(f.address, 'Údolní 53/7');
    assert.equal(f.legal_form, 'Společnost s ručením omezeným');
    assert.ok(f.ares_synced_at, 'datum ověření v ARES');
    assert.ok(f.public_id, 'veřejné ID vyplní databáze');

    const nova = await nactiFakturu(id);
    assert.equal(nova.crm_company_id, f.id);
    assert.equal(nova.supplier, 'Dodavatel z dokladu a3', 'název dodavatele zůstává z dokladu');
    assert.equal(nova.supplier_dic, `CZ${ico}`);
    assert.equal(nova.supplier_address, 'Údolní 53/7');
    assert.equal(nova.supplier_city, 'Brno');
    assert.equal(nova.supplier_zip, '602 00');
    assert.equal(nova.supplier_country, 'Česká republika');
    assert.equal((await nactiFakturu(starsiPrijata)).crm_company_id, f.id, 'dřívější přijatá se přiřadila');
    assert.equal((await nactiFakturu(starsiVydana)).crm_company_id, f.id, 'dřívější vydaná se přiřadila');
  });

  test('další faktura téhož dodavatele: stejná firma, vyplněné údaje faktury se nepřepíšou', async () => {
    const ico = noveIco();
    const { nacti } = falesnyAres(new Map([[ico, zaznam(ico)]]));
    const prvni = await doplnDodavatele(sql, await faktura('b1', { ico }), { nacti });
    const id = await faktura('b2', { ico, dic: 'CZ00000019', adresa: 'Jiná 1' });

    const v = await doplnDodavatele(sql, id, { nacti });
    assert.equal(v.zalozena, false);
    assert.equal(v.firmaId, prvni.firmaId);
    assert.equal((await firmy(ico)).length, 1);
    const f = await nactiFakturu(id);
    assert.equal(f.crm_company_id, prvni.firmaId);
    assert.equal(f.supplier_dic, 'CZ00000019', 'DIČ z dokladu zůstalo');
    assert.equal(f.supplier_address, 'Jiná 1', 'adresa jen jako celek, ulice tu je');
    assert.equal(f.supplier_city, '');
  });

  test('souběh: dvě faktury nového dodavatele naráz založí jednu firmu', async () => {
    const ico = noveIco();
    const { nacti } = falesnyAres(new Map([[ico, zaznam(ico)]]), { zpozdeni: 30 });
    const [a, b] = await Promise.all([
      doplnDodavatele(sql, await faktura('c1', { ico }), { nacti }),
      doplnDodavatele(sql, await faktura('c2', { ico }), { nacti }),
    ]);
    assert.equal((await firmy(ico)).length, 1);
    assert.equal(a.firmaId, b.firmaId);
    assert.equal([a.zalozena, b.zalozena].filter(Boolean).length, 1);
  });

  test('naše IČO jako dodavatel: ARES ani CRM se nepoužijí', async () => {
    const ico = noveIco();
    await sql`UPDATE company_settings SET ico = ${ico}`;
    const { nacti, volani } = falesnyAres(new Map([[ico, zaznam(ico)]]));
    const id = await faktura('d1', { ico });
    const v = await doplnDodavatele(sql, id, { nacti });
    await sql`UPDATE company_settings SET ico = ${puvodniIco}`;
    assert.equal(v.duvod, 'vlastni-ico');
    assert.deepEqual(volani, []);
    assert.equal((await firmy(ico)).length, 0);
    assert.equal((await nactiFakturu(id)).crm_company_id, null);
  });

  test('ARES vrátí jiný subjekt, subjekt nezná nebo neodpoví: firma se nezaloží, nic nespadne', async () => {
    const jiny = noveIco();
    const nezname = noveIco();
    const vypadek = noveIco();
    const { nacti } = falesnyAres(new Map([[jiny, zaznam(nahodneIco())], [vypadek, 'vypadek']]));
    for (const [kod, ico] of [['e1', jiny], ['e2', nezname], ['e3', vypadek]]) {
      const id = await faktura(kod, { ico });
      const v = await doplnDodavatele(sql, id, { nacti });
      assert.deepEqual({ firma: v.firmaId, ares: v.ares, doplneno: v.doplneno }, { firma: null, ares: false, doplneno: [] }, kod);
      assert.equal((await firmy(ico)).length, 0, kod);
      const f = await nactiFakturu(id);
      assert.equal(f.supplier_dic, '', kod);
      assert.equal(f.crm_company_id, null, kod);
    }
  });

  test('ARES neodpoví, firma v CRM je: faktura ji dostane a prázdné údaje vezme z firmy', async () => {
    const ico = noveIco();
    const id0 = await firma('f0', { ico, dic: `CZ${ico}`, address: 'Vlněná 5', city: 'Jihlava', zip: '586 01' });
    const { nacti } = falesnyAres(new Map([[ico, 'vypadek']]));
    const id = await faktura('f1', { ico });
    const v = await doplnDodavatele(sql, id, { nacti });
    assert.equal(v.firmaId, id0);
    const f = await nactiFakturu(id);
    assert.equal(f.crm_company_id, id0);
    assert.equal(f.supplier_dic, `CZ${ico}`);
    assert.deepEqual([f.supplier_address, f.supplier_city, f.supplier_zip], ['Vlněná 5', 'Jihlava', '586 01']);
  });

  test('ARES odpoví bez DIČ: vezme se z firmy, kde ho někdo doplnil, adresa a stát zůstanou z ARES', async () => {
    const ico = noveIco();
    const id0 = await firma('k0', { ico, dic: `CZ${ico}`, address: 'Jinde 1', city: 'Košice' });
    await sql`UPDATE crm_companies SET country = 'Slovensko' WHERE id = ${id0}`;
    const { nacti } = falesnyAres(new Map([[ico, zaznam(ico, { dic: undefined })]]));
    const id = await faktura('k1', { ico });
    assert.equal((await doplnDodavatele(sql, id, { nacti })).firmaId, id0);
    const f = await nactiFakturu(id);
    assert.deepEqual([f.supplier_dic, f.supplier_city, f.supplier_country], [`CZ${ico}`, 'Brno', 'Česká republika']);
  });

  test('dvě firmy se stejným IČO: faktura žádnou nedostane a nová nevznikne', async () => {
    const ico = noveIco();
    await firma('g1', { ico });
    await firma('g2', { ico: `0${ico.slice(0, 4)} ${ico.slice(4)}` });
    const { nacti } = falesnyAres(new Map([[ico, zaznam(ico)]]));
    const id = await faktura('g3', { ico });
    const v = await doplnDodavatele(sql, id, { nacti });
    assert.equal(v.firmaId, null);
    assert.equal((await firmy(ico)).length, 2);
    assert.equal((await nactiFakturu(id)).supplier_dic, `CZ${ico}`, 'údaje z ARES se doplní i tak');
  });

  test('zahraniční dodavatel bez IČO: podle DIČ k firmě v CRM, bez ní nic a ARES se neptá', async () => {
    const dic = `IE${crypto.randomInt(1_000_000, 10_000_000)}${String.fromCharCode(65 + crypto.randomInt(26))}`;
    const id0 = await firma('h0', { dic });
    const { nacti, volani } = falesnyAres();
    const id = await faktura('h1', { dic: dic.toLowerCase() });
    assert.equal((await doplnDodavatele(sql, id, { nacti })).firmaId, id0);
    assert.equal((await nactiFakturu(id)).crm_company_id, id0);

    const bez = await faktura('h2', { dic: 'IE0000000X' });
    assert.equal((await doplnDodavatele(sql, bez, { nacti })).firmaId, null);
    assert.deepEqual(volani, []);
  });

  test('faktura, která firmu má, ji nemění', async () => {
    const ico = noveIco();
    const cizi = await firma('i0', { ico: nahodneIco() });
    const { nacti } = falesnyAres(new Map([[ico, zaznam(ico)]]));
    const id = await faktura('i1', { ico, firma: cizi });
    const v = await doplnDodavatele(sql, id, { nacti });
    assert.equal(v.firmaId, cizi);
    assert.equal(v.zalozena, false);
    assert.equal((await firmy(ico)).length, 0);
    assert.equal((await nactiFakturu(id)).crm_company_id, cizi);
  });

  test('IČO jen v DIČ (CZ + IČO): firma se najde a založí podle něj', async () => {
    const ico = noveIco();
    const { nacti, volani } = falesnyAres(new Map([[ico, zaznam(ico)]]));
    const id = await faktura('j1', { dic: `CZ${ico}` });
    const v = await doplnDodavatele(sql, id, { nacti });
    assert.deepEqual(volani, [ico]);
    assert.equal(v.zalozena, true);
    assert.equal((await nactiFakturu(id)).crm_company_id, v.firmaId);
  });
});

describe('dodavatel přijaté faktury proti serveru', { skip: PRESKOCIT_ARES }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const znama = new Map();    // IČO → záznam napodobeniny
  const ica = new Set();
  const faktury = [];
  let mock, sql, api, cookie, userId, sid;
  const ICO = { nova: nahodneIco(), druha: nahodneIco() };
  for (const ico of Object.values(ICO)) { znama.set(ico, zaznam(ico)); ica.add(ico); }

  async function nova(pole) {
    const fd = new FormData();
    const vse = { number: `DOD-${r}-${faktury.length}`, supplier: 'Přadlena z dokladu', issue_date: '2026-12-12', amount: '1000', vat_amount: '210', ...pole };
    for (const [k, v] of Object.entries(vse)) fd.append(k, v);
    const res = await fetch(BASE + '/ucetnictvi/prijate-faktury/vytvorit', { method: 'POST', headers: { cookie }, body: fd });
    const data = await res.json();
    assert.equal(res.status, 201, JSON.stringify(data));
    faktury.push(data.id);
    return (await sql`SELECT * FROM accounting_invoices WHERE id = ${data.id}`)[0];
  }

  before(async () => {
    mock = http.createServer((req, res) => {
      req.resume();
      const m = req.url.match(/^\/ekonomicke-subjekty\/(\d{8})$/);
      const z = m && znama.get(m[1]);
      res.writeHead(z ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(z || { kod: 'NENALEZENO' }));
    });
    await new Promise((res, rej) => mock.listen(PORT_ARES, '127.0.0.1', res).on('error', rej));

    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`dodavatel-${r}@example.invalid`}, 'x', 'Test', 'Dodavatel', TRUE, TRUE) RETURNING id`;
    userId = u.id;
    ({ sid, cookie } = await prihlas(sql, userId));
    api = pozadavky(cookie);
  });

  after(async () => {
    if (sql) {
      if (faktury.length) await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
      await sql`DELETE FROM crm_companies WHERE ico_klic(ico) = ANY(${[...ica]}::text[])`;
      if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
      if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
      await sql.end();
    }
    await new Promise((res) => (mock ? mock.close(res) : res()));
  });

  test('ruční přijatá faktura s IČO: firma z ARES, údaje dodavatele a odkaz na firmu', async () => {
    const f = await nova({ supplier_ico: ICO.nova });
    const [firma] = await sql`SELECT * FROM crm_companies WHERE ico_klic(ico) = ico_klic(${ICO.nova})`;
    assert.ok(firma, 'firma dodavatele založena');
    assert.equal(firma.company_type, 'Dodavatel');
    assert.equal(firma.created_by, userId);
    assert.equal(f.crm_company_id, firma.id);
    assert.equal(f.supplier_dic, `CZ${ICO.nova}`);
    assert.equal(f.supplier_city, 'Brno');

    const detail = await (await api.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${f.id}`))).text();
    assert.match(detail, new RegExp(`Firma v CRM: Přadlena ${ICO.nova} s\\.r\\.o\\.`));
    const karta = await (await api.get(await verejna(sql, `/crm/firmy/${firma.id}`))).text();
    assert.match(karta, /Přijaté faktury od firmy \(1\)/);
    assert.match(karta, /Celkem fakturováno \(0 zaplaceno\)<\/div><div class="kpi-value"[^>]*>0[,.]00 CZK/, 'přijaté se do fakturováno nepočítají');
    const zalozka = await (await api.get(await verejna(sql, `/crm/firmy/${firma.id}?tab=faktury`))).text();
    assert.match(zalozka, new RegExp(f.number));
  });

  test('úprava IČO na detailu: faktura přejde k firmě nového dodavatele', async () => {
    const f = await nova({ supplier_ico: ICO.nova });
    const res = await api.post(`/ucetnictvi/prijate-faktury/${f.id}/upravit`, {
      number: f.number, supplier: 'Druhý dodavatel', supplier_ico: ICO.druha, supplier_dic: '',
      supplier_address: '', supplier_city: '', supplier_zip: '', supplier_country: 'Česká republika',
      amount: '1000', vat_amount: '210', total_amount: '1210', currency: 'CZK', issue_date: '2026-12-12',
    });
    assert.equal(res.status, 302);
    const [po] = await sql`SELECT * FROM accounting_invoices WHERE id = ${f.id}`;
    const [druha] = await sql`SELECT id FROM crm_companies WHERE ico_klic(ico) = ico_klic(${ICO.druha})`;
    assert.ok(druha, 'firma nového IČO založena');
    assert.equal(po.crm_company_id, druha.id);
    assert.equal(po.supplier_dic, `CZ${ICO.druha}`, 'prázdné DIČ doplnil ARES');

    // Uložení beze změny dodavatele firmu nechá.
    await api.post(`/ucetnictvi/prijate-faktury/${f.id}/upravit`, {
      number: f.number, supplier: 'Druhý dodavatel', supplier_ico: ICO.druha, supplier_dic: po.supplier_dic,
      amount: '1000', vat_amount: '210', currency: 'CZK', issue_date: '2026-12-12', notes: 'jen poznámka',
    });
    assert.equal((await sql`SELECT crm_company_id FROM accounting_invoices WHERE id = ${f.id}`)[0].crm_company_id, druha.id);
  });

  test('ruční faktura bez IČO (zahraniční): bez firmy, bez chyby', async () => {
    const f = await nova({ supplier: 'Meta Platforms Ireland Limited', supplier_dic: `IE${crypto.randomInt(1_000_000, 10_000_000)}F` });
    assert.equal(f.crm_company_id, null);
  });
});
