// Odměna pletařky očima zakázky (src/pletarky-postup.js). Hlídá se:
//
//  - narokNaOdmenu() pro každý krok z krokProPletarku() a každý konec
//    z vyporadani(), i u zakázek rozjetých bez závazného potvrzení;
//  - schvalitOd(): od převzetí, bez něj od 16. dne po předání, které potvrdil
//    i dopravce, po zrušení hned. Splatnost, která v ten den platí, už pozdější
//    převzetí nezkrátí;
//  - po výměně neřídí odměnu té původní balík s kusem nové pletařky, po zrušené
//    poptávce balík s jejím kusem ano;
//  - fakturaDo(): 15 dnů od předání, po zrušení souhlasu nejdřív od něj;
//  - nactiZakazky(): druh dokladu, co k němu chybí a platná odměna. Z údajů
//    k výplatě do zakázky neprojde nic.
//
// Část nad databází potřebuje místní databázi, nic neodesílá a po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-narok.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { dalsiKrok, kdyPrevzal, krokProPletarku, nactiZakazky, narokNaOdmenu, schvalitOd, splatnostOdmeny } from '../src/pletarky-postup.js';
import { fakturaDo } from '../src/pletarky-vyplata.js';
import { registrujUcetEshopu, zalozPletarku } from '../src/pletarky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { pridejDny } from '../src/prazsky-cas.js';

const NOW = new Date('2027-03-10T10:00:00Z');
const DNES = '2027-03-10';
const den = (n) => pridejDny(DNES, n);
const kdy = (n) => new Date(`${den(n)}T10:00:00Z`);
const CISLO_ZASILKY = 'Z1234567890';

/** Řádek nactiZakazky(), jen co rozhoduje o odměně: vybraná u zaplacené zakázky na míru, příze ještě neodešla. */
const zakazka = (data = {}) => ({
  stav_poptavky: 'objednana', stav: 'vybrana', stav_pred: null, pletarka_id: 'p1', podminky_odkaz: 'https://www.pletarky-test.cz/podminky',
  cena_prace: 800, termin: den(40), plati_do: null, odpoved_at: kdy(-5), rozhodnuto_at: kdy(-4), potvrdit_samo: true, potvrzeni: null, potvrzeno_at: null,
  zmeny: [], prize_prijata_dne: null, upleteno_at: null, doplnit_text: '', zasilka_cislo: '', predano_at: null, doruceno_at: null, duvod_zruseni: '',
  ico: '', platce_dph: false, vyuctovani_zruseno_at: null, doklad: 'doklad', order_id: 'o1', na_miru: true, doruceni: 'zakaznik', prijemce_pletarka_id: null,
  zaplaceno_at: kdy(-1), tracking_number: '', packet_status: '', prevzato_at: null, ma_stitek: false, zpravy: [],
  podminky: { verze: '2027-01-05', potvrzeno: kdy(-20), prohlaseni: true, prohlaseniDo: '2028-02-18' }, ...data,
});
const SMLOUVA = Object.freeze({ potvrzeno_at: kdy(-20), potvrzeni: { cena: 800, termin: den(20), prizeDo: den(-10) } });
/** Zakázka z doby před závazným potvrzením: samo už neodejde. */
const ROZJETA = Object.freeze({ potvrdit_samo: false });

describe('nárok na odměnu', () => {
  /** [krok pro pletařku, čím se řádek liší, nárok, od kdy jde schválit] */
  const KROKY = [
    ['rezervace', { zaplaceno_at: null }, null, null],
    ['ceka-potvrzeni', {}, null, null],
    ['souhlas', { podminky: null }, null, null],
    ['platnost', { plati_do: den(-1) }, null, null],
    ['termin', { termin: den(-1) }, null, null],
    ['zavazna', SMLOUVA, null, null],
    ['plete', { ...SMLOUVA, stav_poptavky: 'prize_odeslana' }, null, null],
    ['doplnit', { ...SMLOUVA, stav_poptavky: 'prize_odeslana', doplnit_text: 'Zapošijte konce.' }, null, null],
    ['kontrola', { ...SMLOUVA, stav_poptavky: 'prize_odeslana', upleteno_at: NOW }, null, null],
    ['schvaleno', { ...SMLOUVA, stav_poptavky: 'poslat_zakaznikovi', upleteno_at: NOW }, null, null],
    ['poslat', { ...SMLOUVA, stav_poptavky: 'poslat_zakaznikovi', tracking_number: CISLO_ZASILKY }, null, null],
    ['na-ceste', { ...SMLOUVA, stav_poptavky: 'poslat_zakaznikovi', predano_at: kdy(-3) }, 'cela', den(13)],
    ['na-ceste', { ...SMLOUVA, stav_poptavky: 'odeslana_zakaznikovi' }, 'cela', null],
    ['doruceno', { ...SMLOUVA, stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-3), doruceno_at: kdy(-1) }, 'cela', den(-1)],
    ['doruceno', { ...SMLOUVA, stav_poptavky: 'odeslana_zakaznikovi', prevzato_at: kdy(-2) }, 'cela', den(-2)],
    ['hotovo', { ...SMLOUVA, stav_poptavky: 'hotova', predano_at: kdy(-9), doruceno_at: kdy(-7) }, 'cela', den(-7)],
    ['hotovo', { ...SMLOUVA, stav_poptavky: 'hotova' }, 'cela', null],
    ['zruseno', { ...SMLOUVA, stav_poptavky: 'zrusena' }, null, null],
    // Rozjetá bez závazného potvrzení: na nároku to nic nemění.
    ['ceka-potvrzeni', ROZJETA, null, null],
    ['plete', { ...ROZJETA, stav_poptavky: 'prize_odeslana' }, null, null],
    ['poslat', { ...ROZJETA, stav_poptavky: 'poslat_zakaznikovi', tracking_number: CISLO_ZASILKY }, null, null],
    ['na-ceste', { ...ROZJETA, stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-20) }, 'cela', den(-4)],
    ['doruceno', { ...ROZJETA, stav_poptavky: 'odeslana_zakaznikovi', doruceno_at: kdy(-1) }, 'cela', den(-1)],
    ['hotovo', { ...ROZJETA, stav_poptavky: 'hotova', cena_prace: null, termin: null }, 'cela', null],
  ];

  for (const [krok, data, narok, od] of KROKY) {
    const kdo = data.potvrdit_samo === false ? ', rozjetá bez potvrzení' : '';
    test(`${krok}${kdo}: ${narok ?? 'nic'}, schválit ${od ? `od ${od}` : 'zatím nejde'}`, () => {
      const z = zakazka(data);
      assert.equal(krokProPletarku(z, { now: NOW }), krok);
      assert.equal(narokNaOdmenu(z), narok);
      if (narok) assert.equal(schvalitOd(z), od);
    });
  }

  test('v tabulce je každý krok, který krokProPletarku() zná', () => {
    const vraci = krokProPletarku.toString().match(/return [^;]+;/g).flatMap((x) => [...x.matchAll(/'([^']+)'/g)].map((m) => m[1]));
    assert.deepEqual([...new Set(KROKY.map(([krok]) => krok))].sort(), [...new Set(vraci)].sort());
  });

  test('kdo vybraný není, nárok nemá', () => {
    for (const stav of ['odeslano', 'nabidla', 'odmitla', 'nevybrana', 'chyba']) {
      assert.equal(narokNaOdmenu(zakazka({ stav, stav_poptavky: 'hotova' })), null, stav);
    }
  });

  const KOD = [{ druh: 'kod', klic: CISLO_ZASILKY, odeslano_at: kdy(-2) }];
  /** [jak zakázka skončila, čím se řádek liší, odměna z vyporadani(), odměna bez závazného potvrzení: jen za předaný kus] */
  const KONCE = [
    ['zrušená poptávka', {}, 'cast'],
    ['zrušená, příze u ní', { stav_pred: 'prize_odeslana' }, 'cast'],
    ['zrušená, číslo zásilky už měla', { zpravy: KOD }, 'cela'],
    ['zrušená, číslo zásilky měla, ale kus jsme jí vrátili k doplnění', { stav_pred: 'prize_odeslana', zpravy: KOD, doplnit_text: 'Zapošijte konce.' }, 'cast'],
    ['zrušená, kus po vrácení znovu upletený', { stav_pred: 'prize_odeslana', zpravy: KOD, doplnit_text: 'Zapošijte konce.', upleteno_at: kdy(-2) }, 'cela'],
    ['zrušená, vrácený kus obsluha pustila k zákazníkovi', { stav_pred: 'poslat_zakaznikovi', zpravy: KOD, doplnit_text: 'Zapošijte konce.' }, 'cela'],
    ['zrušená, kus už jel k zákazníkovi', { stav_pred: 'odeslana_zakaznikovi' }, 'cela', 'cela'],
    ['zrušená hotová', { stav_pred: 'hotova' }, 'cela', 'cela'],
    ['zrušená, zákazník kus převzal', { doruceno_at: kdy(-3) }, 'cela', 'cela'],
    ['zrušená, kus upletený, ale neposlaný', { stav_pred: 'prize_odeslana', upleteno_at: kdy(-2) }, 'cela'],
    ['výměna, kus upletený, naše chyba', { stav_poptavky: 'objednana', duvod_zruseni: 'chyba', upleteno_at: kdy(-2) }, 'cela'],
    ['výměna, kus upletený, zakázku vrátila', { stav_poptavky: 'objednana', duvod_zruseni: 'vratila', upleteno_at: kdy(-2) }, 'dohoda'],
    ['výměna, kus upletený, po dohodě', { stav_poptavky: 'objednana', duvod_zruseni: 'dohoda', upleteno_at: kdy(-2) }, 'dohoda'],
    ['výměna, kus upletený, neozývá se, ale termín ještě neuběhl', { stav_poptavky: 'objednana', duvod_zruseni: 'neozyva', upleteno_at: kdy(-2) }, 'cela'],
    ['výměna, kus upletený, odstoupení pro prodlení', {
      stav_poptavky: 'objednana', duvod_zruseni: 'neozyva', upleteno_at: kdy(-2), potvrzeni: { ...SMLOUVA.potvrzeni, termin: den(-16) },
    }, null],
    ['výměna, zakázku vrátila', { stav_poptavky: 'objednana', duvod_zruseni: 'vratila' }, 'dohoda'],
    ['výměna po dohodě', { stav_poptavky: 'objednana', duvod_zruseni: 'dohoda' }, 'dohoda'],
    ['výměna, naše chyba', { stav_poptavky: 'objednana', duvod_zruseni: 'chyba' }, 'cast'],
    ['výměna, neozývá se, ale termín ještě neuběhl', { stav_poptavky: 'objednana', duvod_zruseni: 'neozyva' }, 'cast'],
    ['výměna, neozývá se 14 dnů po termínu', { stav_poptavky: 'objednana', duvod_zruseni: 'neozyva', potvrzeni: { ...SMLOUVA.potvrzeni, termin: den(-15) } }, 'cast'],
    ['výměna, odstoupení pro prodlení', { stav_poptavky: 'objednana', duvod_zruseni: 'neozyva', potvrzeni: { ...SMLOUVA.potvrzeni, termin: den(-16) } }, null],
    ['výměna, neozývá se, číslo zásilky už měla', {
      stav_poptavky: 'objednana', duvod_zruseni: 'neozyva', zpravy: KOD, potvrzeni: { ...SMLOUVA.potvrzeni, termin: den(-16) },
    }, 'cela'],
  ];
  const skoncena = (data) => zakazka({ ...SMLOUVA, stav: 'zrusena', stav_poptavky: 'zrusena', stav_pred: 'objednana', rozhodnuto_at: kdy(-1), ...data });

  for (const [popis, data, narok, bezSmlouvy = null] of KONCE) {
    test(`${popis}: ${narok ?? 'nic'}, bez smlouvy ${bezSmlouvy ?? 'nic'}, schválit hned; s předaným kusem celá`, () => {
      const z = skoncena(data);
      assert.equal(narokNaOdmenu(z), narok);
      assert.equal(schvalitOd(z), den(-1));
      const bez = { potvrzeni: data.potvrzeni ?? null, potvrzeno_at: null };
      assert.equal(narokNaOdmenu({ ...z, ...bez }), bezSmlouvy, 'bez závazného potvrzení');
      assert.equal(narokNaOdmenu({ ...z, ...bez, predano_at: kdy(-3) }), 'cela', 'kus předala');
      assert.equal(narokNaOdmenu({ ...z, predano_at: kdy(-3) }), 'cela', 'kus předala, se smlouvou');
    });
  }

  test('zapsané předání nestačí, dokud balík nemá dopravce: karta se na něj ptá a odměnu taky nechce', () => {
    const predano = { ...SMLOUVA, osloveni_id: 1, stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-20), tracking_number: CISLO_ZASILKY, packet_checked_at: kdy(-1) };
    const co = (data) => {
      const z = zakazka({ ...predano, ...data });
      return [narokNaOdmenu(z), schvalitOd(z)];
    };
    for (const packet_status of ['received data', 'cancelled']) {
      assert.deepEqual(co({ packet_status }), ['cela', null], packet_status);
      const { kod, text } = dalsiKrok(zakazka({ ...predano, packet_status }), { now: NOW });
      assert.ok(kod === 'na-ceste' && !/odměn/i.test(text), text);
      assert.deepEqual(co({ packet_status, doruceno_at: kdy(-3) }), ['cela', den(-3)], `${packet_status}: zákazník kus má`);
      assert.deepEqual(co({ packet_status, stav_poptavky: 'hotova' }), ['cela', den(-4)], `${packet_status}: Hotová, na balík už se nikdo neptá`);
    }
    // Balík, který dopravce veze, vrací, nebo ho nesledujeme.
    for (const data of [{ packet_status: 'departed' }, { packet_status: 'posted back' }, { packet_status: 'returned' }, { na_miru: false, zasilka_cislo: CISLO_ZASILKY }]) {
      assert.deepEqual(co(data), ['cela', den(-4)], JSON.stringify(data));
    }
  });

  test('den rozhodnutí i převzetí je pražský', () => {
    const pozde = new Date('2027-03-10T23:30:00Z');
    assert.equal(schvalitOd(skoncena({ rozhodnuto_at: pozde })), den(1));
    assert.equal(schvalitOd(zakazka({ doruceno_at: pozde })), den(1));
    assert.equal(schvalitOd(zakazka({ predano_at: pozde })), den(17));
  });

  test('splatnost platná v den, od kterého jde schválit, se pozdějším převzetím nezkrátí', () => {
    const predano = { ...SMLOUVA, stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(0) };
    const naDokladu = splatnostOdmeny(zakazka(predano));
    const od = schvalitOd(zakazka(predano));
    for (let n = 0; n <= 45; n++) {
      const prevzata = zakazka({ ...predano, doruceno_at: kdy(n) });
      if (den(n) >= od) assert.equal(splatnostOdmeny(prevzata), naDokladu, `převzato ${n}. den`);
      else assert.equal(schvalitOd(prevzata), den(n), 'převzetí dřív pustí schválení hned');
    }
    // O den dřív by se to ještě stát mohlo, proto až od 16. dne.
    assert.ok(splatnostOdmeny(zakazka({ ...predano, doruceno_at: kdy(15) })) < naDokladu);
  });
});

describe('po výměně', () => {
  test('balík s kusem nové pletařky neříká, kdy zákazník převzal kus té původní', () => {
    const kusNove = { stav_poptavky: 'odeslana_zakaznikovi', prevzato_at: kdy(-1), tracking_number: CISLO_ZASILKY };
    const puvodni = zakazka({ ...SMLOUVA, ...kusNove, stav: 'zrusena', duvod_zruseni: 'chyba', stav_pred: 'prize_odeslana' });
    assert.equal(kdyPrevzal(puvodni), null);
    assert.equal(splatnostOdmeny(puvodni), null, 'část odměny není splatná podle cizího kusu');
    const nova = zakazka({ ...SMLOUVA, ...kusNove });
    assert.deepEqual(kdyPrevzal(nova), kdy(-1));
    assert.equal(splatnostOdmeny(nova), den(13));
    // Zrušená poptávka výměna není: v balíku jel její kus.
    const zrusena = zakazka({ ...SMLOUVA, ...kusNove, predano_at: kdy(-4), stav: 'zrusena', stav_poptavky: 'zrusena', stav_pred: 'odeslana_zakaznikovi' });
    assert.deepEqual(kdyPrevzal(zrusena), kdy(-1));
    // Bez zapsaného předání rozhoduje, kde poptávka byla před zrušením, ne kde je teď.
    const bezPredani = { ...zrusena, predano_at: null };
    assert.deepEqual(kdyPrevzal(bezPredani), kdy(-1));
    assert.equal(splatnostOdmeny(bezPredani), den(13));
    assert.equal(kdyPrevzal({ ...bezPredani, stav_pred: 'prize_odeslana' }), null, 'její kus ještě nejel');
    // Zapsané převzetí platí vždycky.
    assert.deepEqual(kdyPrevzal({ ...puvodni, doruceno_at: kdy(-2) }), kdy(-2));
  });
});

describe('do kdy má přijít vlastní faktura', () => {
  const faktura = (data) => fakturaDo(zakazka({ doklad: 'faktura', ...data }));

  test('15 dnů od předání, jinde a bez předání se nic neříká', () => {
    assert.equal(faktura({ predano_at: kdy(-3) }), den(12));
    assert.equal(faktura({ predano_at: new Date('2027-03-10T23:30:00Z') }), den(16), 've 23:30 UTC je v Praze další den');
    assert.equal(faktura({}), null);
    assert.equal(faktura({ doruceno_at: kdy(-1), vyuctovani_zruseno_at: kdy(-1) }), null, 'den předání není známý');
    for (const doklad of ['doklad', 'vyuctovani']) assert.equal(faktura({ doklad, predano_at: kdy(-3) }), null, doklad);
  });

  test('souhlas s vyúčtováním zrušený až po předání: 15 dnů od zrušení, dřívější nic nemění', () => {
    assert.equal(faktura({ predano_at: kdy(-20), vyuctovani_zruseno_at: kdy(-1) }), den(14));
    assert.equal(faktura({ predano_at: kdy(-3), vyuctovani_zruseno_at: kdy(-30) }), den(12));
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('co o odměně ví zakázka', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const UDAJE = Object.freeze({
    jmeno: `Jméno Dokladové ${r}`, ulice: `Tajná ulice 7 ${r}`, mesto: `Tajnov ${r}`, psc: '19876', narozeni: '1979-11-23',
    ucet: '19-2000145399/0800', iban: 'CZ6508000000192000145399',
  });
  const emaily = [];
  let sql; let shop; let ucetId;
  let poradi = 0;
  const ids = { uctenky: [], faktury: [] };

  /** Plátce DPH zapisuje obsluha až na kartě pletařky, registrace ho nezná. */
  async function pletarka({ platce_dph: platceDph = false, ...profil } = {}) {
    const email = `narok-${r}-${++poradi}@pletarky-test.cz`;
    emaily.push(email);
    return sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, shop, { email, jmeno: 'Drahomíra', prijmeni: 'Smyšlená', telefon: '+420 608 000 111' });
      const pl = await zalozPletarku(tx, { contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', emailOverenAt: kdy(-60), registrovanaAt: kdy(-60), smazatPo: null, profil });
      if (platceDph) await tx`UPDATE pletarky SET platce_dph = TRUE WHERE id = ${pl.id}`;
      return pl;
    });
  }
  const udaje = (pl, data = {}) => sql`INSERT INTO pletarky_vyplatni_udaje ${sql({ pletarka_id: pl.id, ...UDAJE, ...data })}`;
  /** Vybraná u poptávky bez nabídky i objednávky. Vrací { p, pl, o }. */
  async function zadana(pl, sloupce = {}, stav = 'objednana') {
    const p = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: kdy(-7), predlohaPletarkam: false, typ: 'Upletení', nazev: 'Čepice',
      jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '', firma: '', ico: '', zprava: '', udaje: [], polozky: [],
    }, { prilohy: [] });
    await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
    const [o] = await sql`INSERT INTO poptavky_pletarky ${sql({
      poptavka_id: p.id, pletarka_id: pl.id, stav: 'vybrana', cena_prace: 800, termin: den(40), odeslano_at: kdy(-6), odpoved_at: kdy(-5), rozhodnuto_at: kdy(-4), ...sloupce,
    })} RETURNING id`;
    return { p, pl, o: Number(o.id) };
  }
  const odmena = async ({ p, pl, o }, data = {}) => (await sql`INSERT INTO pletarky_odmeny ${sql({
    shop_id: shop.id, contact_id: pl.contact_id, pletarka_id: pl.id, osloveni_id: o, poptavka_id: p.id, stav: 'schvalena', druh: 'doklad',
    castka: 800, k_vyplate: 800, splatnost: '2027-04-01', prijemce: sql.json(UDAJE), duvod: `Důvod jen pro nás ${r}`, ...data,
  })} RETURNING id, public_id`)[0];
  const nacti = async (x) => (await nactiZakazky(sql, { osloveniIds: [x.o] }))[0];
  const oDokladu = (z) => ({ doklad: z.doklad, chybi: z.udaje_chybi });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`narok-${r}`}, ${`Nárok ${r}`}, 'https://www.pletarky-test.cz', TRUE, 'Dílna', 'info@pletarky-test.cz') RETURNING *`;
    // Bez adresy podmínek závazné potvrzení neodejde, plánovač serveru tak zakázky nechá být.
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;
    [{ id: ucetId }] = await sql`
      INSERT INTO accounting_bank_accounts (name, bank_name, account_number, currency)
      VALUES (${`Nárok ${r}`}, 'Fio banka', ${`8${crypto.randomInt(1e8, 9e8)}/2010`}, 'CZK') RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ${shop.id}`;
    await sql`DELETE FROM receipts WHERE id = ANY(${ids.uctenky})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${ids.faktury})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucetId}`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucetId}`;
    await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE '%-novakova@pletarky-test.cz'`;
    await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    await sql.end();
  });

  test('druh dokladu a co chybí podle profilu, údajů a souhlasu s vyúčtováním', async () => {
    const ICO = '27082440';
    const VSE = ['jmeno', 'adresa', 'narozeni', 'ucet'];
    for (const [popis, profil, vyplneno, ceka] of [
      ['bez IČO, nic nevyplnila', {}, null, { doklad: 'doklad', chybi: VSE }],
      ['bez IČO, vyplněno', {}, {}, { doklad: 'doklad', chybi: [] }],
      ['bez IČO, chybí PSČ a datum narození', {}, { psc: '', narozeni: null }, { doklad: 'doklad', chybi: ['adresa', 'narozeni'] }],
      ['IČO bez souhlasu, nic nevyplnila', { ico: ICO }, null, { doklad: 'faktura', chybi: ['ucet'] }],
      ['IČO se souhlasem', { ico: ICO }, { narozeni: null, vyuctovani_at: kdy(-2), vyuctovani_zneni: '2026-12-28' }, { doklad: 'vyuctovani', chybi: [] }],
      ['IČO se souhlasem, jen účet', { ico: ICO }, { jmeno: '', mesto: '', vyuctovani_at: kdy(-2) }, { doklad: 'vyuctovani', chybi: ['jmeno', 'adresa'] }],
      ['IČO, souhlas zrušený', { ico: ICO }, { vyuctovani_zneni: '2026-12-28', vyuctovani_zruseno_at: kdy(-1) }, { doklad: 'faktura', chybi: [] }],
      ['IČO, souhlas po zrušení znovu', { ico: ICO }, { vyuctovani_at: kdy(0), vyuctovani_zruseno_at: kdy(-1) }, { doklad: 'vyuctovani', chybi: [] }],
      ['plátce DPH se souhlasem z dřívějška', { ico: ICO, platce_dph: true }, { vyuctovani_at: kdy(-2) }, { doklad: 'faktura', chybi: [] }],
    ]) {
      const pl = await pletarka(profil);
      if (vyplneno) await udaje(pl, vyplneno);
      assert.deepEqual(oDokladu(await nacti(await zadana(pl))), ceka, popis);
    }
  });

  test('lhůta na vlastní fakturu bere den, kdy souhlas zrušila', async () => {
    const pl = await pletarka({ ico: '27082440' });
    await udaje(pl, { vyuctovani_zruseno_at: kdy(-1) });
    assert.equal(fakturaDo(await nacti(await zadana(pl, { predano_at: kdy(-12) }, 'odeslana_zakaznikovi'))), den(14));
  });

  test('odměna: jen platná, s dnem platby z banky; zrušená jako by nebyla', async () => {
    const x = await zadana(await pletarka(), { predano_at: kdy(-20), doruceno_at: kdy(-16) }, 'odeslana_zakaznikovi');
    assert.equal((await nacti(x)).odmena, null);
    await odmena(x, { stav: 'storno' });
    assert.equal((await nacti(x)).odmena, null);

    const [uctenka] = await sql`INSERT INTO receipts (vendor, receipt_date, amount, total_amount) VALUES ('Pletařka', '2027-03-20', 800, 800) RETURNING id`;
    ids.uctenky.push(uctenka.id);
    const { id, public_id: publicId } = await odmena(x, { receipt_id: uctenka.id });
    const ceka = {
      id: Number(id), public_id: publicId, stav: 'schvalena', druh: 'doklad', k_vyplate: 800, splatnost: '2027-04-01', zaplaceno: null, jiny_ucet: false,
      vedena_zaplacena: false, platba_v_bance: false, nesouhlas: false,
    };
    assert.deepEqual((await nacti(x)).odmena, ceka);

    const [pohyb] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date, matched_receipt_id)
      VALUES (${ucetId}, 'debit', 800, 'CZK', '2027-03-28', ${uctenka.id}) RETURNING id`;
    await sql`UPDATE receipts SET bank_tx_id = ${pohyb.id} WHERE id = ${uctenka.id}`;
    assert.deepEqual((await nacti(x)).odmena, { ...ceka, zaplaceno: '2027-03-28' });
    await sql`UPDATE receipts SET bank_tx_id = NULL WHERE id = ${uctenka.id}`;
    assert.equal((await nacti(x)).odmena.zaplaceno, null, 'zrušené párování');

    const bezOdmeny = await zadana(await pletarka(), { stav: 'zrusena', potvrzeno_at: kdy(-9) }, 'zrusena');
    const neni = await odmena(bezOdmeny, { stav: 'neni', druh: null, castka: 0, k_vyplate: 0, splatnost: null });
    assert.deepEqual((await nacti(bezOdmeny)).odmena, {
      id: Number(neni.id), public_id: neni.public_id, stav: 'neni', druh: null, k_vyplate: 0, splatnost: null, zaplaceno: null, jiny_ucet: false,
      vedena_zaplacena: false, platba_v_bance: false, nesouhlas: false,
    });
  });

  test('po výměně má každá pletařka svou odměnu a svoje údaje', async () => {
    const puvodni = await zadana(await pletarka(), { stav: 'zrusena', duvod_zruseni: 'chyba', potvrzeno_at: kdy(-9), rozhodnuto_at: kdy(-6) }, 'odeslana_zakaznikovi');
    await udaje(puvodni.pl);
    const nova = await pletarka({ ico: '27082440' });
    const [o] = await sql`INSERT INTO poptavky_pletarky ${sql({
      poptavka_id: puvodni.p.id, pletarka_id: nova.id, stav: 'vybrana', cena_prace: 900, termin: den(40), rozhodnuto_at: kdy(-5), predano_at: kdy(-2),
    })} RETURNING id`;
    const { public_id: publicId } = await odmena(puvodni, { castka: 300, k_vyplate: 300 });
    const [a, b] = await nactiZakazky(sql, { osloveniIds: [puvodni.o, Number(o.id)] });
    assert.deepEqual([a.odmena.public_id, a.contact_id, oDokladu(a), narokNaOdmenu(a)], [publicId, puvodni.pl.contact_id, { doklad: 'doklad', chybi: [] }, 'cast']);
    assert.deepEqual([b.odmena, b.contact_id, oDokladu(b), narokNaOdmenu(b)], [null, nova.contact_id, { doklad: 'faktura', chybi: ['ucet'] }, 'cela']);
  });

  test('zakázka bez vybrané pletařky doklad ani odměnu nemá', async () => {
    const x = await zadana(await pletarka(), { stav: 'nabidla', rozhodnuto_at: null });
    const id = `narok-${r}`;
    await sql`INSERT INTO nabidky ${sql({ id, cislo: `NAROK-${r}`, poptavka_id: x.p.id, stav: 'schvalena', na_miru: true, rozhodnuto_at: kdy(-2), zaplaceno_at: kdy(-1) })}`;
    const [z] = await nactiZakazky(sql, { poptavkaIds: [x.p.id] });
    assert.deepEqual([z.osloveni_id, z.contact_id, z.doklad, z.udaje_chybi, z.odmena], [null, null, null, [], null]);
  });

  test('do zakázky neprojde nic z údajů k výplatě, ze snímku příjemce ani důvod', async () => {
    const pl = await pletarka();
    await udaje(pl);
    const x = await zadana(pl);
    await odmena(x);
    const text = JSON.stringify(await nacti(x));
    for (const [pole, hodnota] of Object.entries({ ...UDAJE, duvod: 'Důvod jen pro nás', cislo: '2000145399' })) assert.ok(!text.includes(hodnota), pole);
  });
});
