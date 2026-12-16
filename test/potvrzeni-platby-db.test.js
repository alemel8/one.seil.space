// Potvrzení přijaté platby (src/potvrzeni-platby.js) proti lokální databázi:
// komu a kdy, jen jednou, nedoplatek, opakování po chybě, souběh a háček po
// zaplacení ze stažení z Fio, ručního párování a ručního stavu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/potvrzeni-platby-db.test.js
//
// Odeslání, příprava i push jsou podstrčené, nikam se nic neposílá.
// RESEND_API_KEY se na začátku maže: kdyby přece jen došlo na skutečné
// odeslání, deliver() jen vypíše [DEV EMAIL]. Část proti serveru (ruční
// párování a ruční stav) počítá se serverem bez RESEND_API_KEY.
//
// Zakládá si vlastní e-shop se zapnutým potvrzením (zapnuto od 10. 12. 2026)
// a bankovní účet v testovací měně XTS, okamžiky zaplacení i „teď“ jsou
// pevné. Po sobě uklidí.

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  MAX_POKUSU, UDALOST, klicIdempotence, najdiKPotvrzeniPlatby, nactiPotvrzeniPlatby,
  popisPotvrzeniPlatby, potvrdPlatby, potvrdPlatbyBezChyby, pripravPotvrzeniPlatby,
} from '../src/potvrzeni-platby.js';
import { poZaplaceniBezChyby } from '../src/nabidky-po-zaplaceni.js';
import { stahniZFio } from '../src/fio-banka.js';
import { ulozPohyby } from '../src/banka.js';
import { castkaProZakaznika, potvrzeniPlatby } from '../src/email.js';
import { BrandIncompleteError, invalidateBrandCache } from '../src/brand.js';
import { prazskeDatum } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';

// Odeslání v procesu testu nesmí nikdy dojít do Resendu.
delete process.env.RESEND_API_KEY;

const sql = postgres(lokalniDatabaze(), { onnotice: () => {} });
const r = crypto.randomBytes(4).toString('hex');
const MENA = 'XTS';
// Středa 16. 12. 2026, 10:00 v Praze.
const NYNI = new Date('2026-12-16T09:00:00Z');
const ZAPNUTO_OD = new Date('2026-12-10T00:00:00Z');
const SPAROVANO = new Date('2026-12-15T10:00:00Z');
const MINUTA = 60_000;
const ADRESA = 'jana@platba-test.cz';
let shop;
let ucet;
let poradi = 0;

const zaznamy = [];
const log = {
  info() {},
  warn(o, zprava) { zaznamy.push(['warn', zprava, o?.err?.message ?? o?.chyba ?? null]); },
  error(o, zprava) { zaznamy.push(['error', zprava, o?.err?.message ?? o?.chyba ?? null]); },
};

/** Příchozí (nebo `typ`) pohyb spárovaný k zálohovce. */
async function platba(zfId, { castka, den = '2026-12-15', sparovano = SPAROVANO, typ = 'credit', mena = MENA }) {
  await sql`
    INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date, matched_invoice_id, matched_at)
    VALUES (${ucet.id}, ${typ}, ${castka}, ${mena}, ${den}, ${zfId}, ${sparovano})`;
}

/** Další zálohovka k objednávce. */
async function zalohovka(orderId, { stav = 'Zaplacena', castka, paid_date = '2026-12-15', upraveno = SPAROVANO } = {}) {
  poradi += 1;
  const zfId = `TEST-PZ-ZF-${r}-${poradi}`;
  await sql`
    INSERT INTO accounting_invoices (id, type, number, status, order_id, shop_id, total_amount, currency,
                                     issue_date, paid_date, created_at, modified_at)
    VALUES (${zfId}, 'proforma', ${`ZF-PZ-${r}-${poradi}`}, ${stav}, ${orderId}, ${shop.id}, ${castka}, ${MENA},
            '2026-12-14', ${stav === 'Zaplacena' ? paid_date : null}, '2026-12-14T18:00:00Z', ${upraveno})`;
  return zfId;
}

/**
 * Objednávka převodem se zaplacenou zálohovkou a spárovanou platbou na celou
 * částku; `over` přepíše, co je potřeba. `sparovano: null` = bez pohybu
 * (ruční stav), `zaplaceno` = částka pohybu, `upraveno` = modified_at zálohovky,
 * `cislo` = číslo objednávky (variabilní symbol pro párování banky).
 */
async function objednavka(over = {}) {
  poradi += 1;
  const o = {
    status: 'Přijata', payment_method: 'Bankovní převod', email: ADRESA, stav_zf: 'Zaplacena',
    castka: 500 + poradi, paid_date: '2026-12-15', sparovano: SPAROVANO, upraveno: SPAROVANO,
    polozky: [{ name: 'Příze Test', quantity: 2, price: 100 }], ...over,
  };
  const id = `TEST-PZ-${r}-${poradi}`;
  const cislo = o.cislo ?? `PZ${r}${poradi}`;
  await sql`
    INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name,
                             total_price, currency, created_at)
    VALUES (${id}, ${shop.id}, ${cislo}, ${o.status}, ${o.payment_method}, ${o.email}, 'Jana', 'Test',
            ${o.castka}, ${MENA}, '2026-12-14T18:00:00Z')`;
  for (const p of o.polozky) {
    await sql`INSERT INTO shop_order_items (order_id, name, quantity, price) VALUES (${id}, ${p.name}, ${p.quantity}, ${p.price})`;
  }
  const zfId = await zalohovka(id, { stav: o.stav_zf, castka: o.castka, paid_date: o.paid_date, upraveno: o.upraveno });
  if (o.sparovano && o.stav_zf === 'Zaplacena') {
    await platba(zfId, { castka: o.zaplaceno ?? o.castka, den: o.paid_date, sparovano: o.sparovano });
  }
  return { id, zfId, cislo };
}

/** Objednávka ze schválené nabídky (po zaplacení dostává fakturu, ne potvrzení). */
async function zNabidky(o) {
  const pid = `TEST-PZ-POP-${r}-${poradi}`;
  await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${pid}, ${`POP-PZ-${r}-${poradi}`}, ${shop.id})`;
  await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id)
            VALUES (${`TEST-PZ-NAB-${r}-${poradi}`}, ${`NAB-PZ-${r}-${poradi}`}, ${pid}, 'schvalena', ${o.id})`;
  return o;
}

/** Záznam v deníku, jako by ho zapsal dřívější pokus `pred` ms před NYNI. */
async function denik(orderId, { stav = 'chyba', pokusu = 1, pred = 0 } = {}) {
  const kdy = new Date(NYNI.getTime() - pred);
  await sql`
    INSERT INTO potvrzeni_plateb (order_id, shop_id, email, stav, pokusu, chyba, posledni_pokus_at, odeslano_at)
    VALUES (${orderId}, ${shop.id}, ${ADRESA}, ${stav}, ${pokusu}, ${stav === 'chyba' ? 'Resend nedostupný' : ''},
            ${kdy}, ${stav === 'odeslano' ? kdy : null})`;
}

/**
 * Pošta a push, které si jen zapíšou, co by odeslaly. `selze` vrací chybu
 * pokusu (nebo null = projde), `ceka` zdrží odeslání.
 */
function posta({ selze = null, ceka = 0, priprav = null } = {}) {
  const pokusy = [];
  const odeslane = [];
  const pushe = [];
  return {
    pokusy, odeslane, pushe,
    priprav: priprav ?? (async (_sql, orderId, proformaId) => ({ orderId, proformaId, email: ADRESA })),
    odeslat: async (zprava) => {
      pokusy.push(zprava);
      if (ceka) await new Promise((res) => setTimeout(res, ceka));
      const chyba = selze?.(pokusy.length);
      if (chyba) throw chyba;
      odeslane.push(zprava);
      return { subject: 'Platba přijata', resendId: `resend-${odeslane.length}` };
    },
    notify: async (payload, druh, volby) => { pushe.push({ ...payload, druh, volby }); },
  };
}

/** Jeden průchod potvrzení jen pro e-shop tohoto testu. */
const projdi = (p, now = NYNI) => potvrdPlatby(sql, log, { now, shopId: shop.id, ...p });

const poMinutach = (min) => new Date(NYNI.getTime() + min * MINUTA);
const idObjednavky = (zprava) => zprava.orderId ?? zprava.order?.id;

async function uklidData() {
  await sql`DELETE FROM notification_log WHERE event_type = ${UDALOST} AND event_key LIKE ${`%TEST-PZ-${r}-%`}`;
  await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
  await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet.id}`;
  await sql`DELETE FROM accounting_invoices WHERE shop_id = ${shop.id}`;
  await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
}

before(async () => {
  [shop] = await sql`
    INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, support_email,
                       potvrzeni_platby, potvrzeni_platby_od)
    VALUES (${`test-potvrzeni-${r}`}, ${`Test potvrzení ${r}`}, 'https://potvrzeni.example.invalid', TRUE,
            'Test potvrzení', 'noreply@potvrzeni-test.cz', '', 'info@potvrzeni-test.cz', TRUE, ${ZAPNUTO_OD})
    RETURNING *`;
  [ucet] = await sql`INSERT INTO accounting_bank_accounts (name, currency) VALUES (${`Test potvrzení ${r}`}, ${MENA}) RETURNING *`;
});

beforeEach(async () => {
  zaznamy.length = 0;
  await uklidData();
});

after(async () => {
  if (shop) {
    await uklidData();
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet.id}`;
    await sql`DELETE FROM shops WHERE id = ${shop.id}`;
  }
  await sql.end();
  await closeAll();
});

describe('komu potvrdit', () => {
  test('zaplacená zálohovka převodem, zapsaná po zapnutí, den platby nejvýš 7 dní starý; nic jiného', async () => {
    const ano = {
      'spárováno po zapnutí': await objednavka(),
      'jiný stav objednávky': await objednavka({ status: 'Nová' }),
      'den platby přesně 7 dní zpět': await objednavka({ paid_date: '2026-12-09' }),
      'ruční stav bez pohybu': await objednavka({ sparovano: null, upraveno: new Date('2026-12-15T12:00:00Z') }),
      'e-mail s mezerami': await objednavka({ email: `  ${ADRESA} ` }),
      'chyba, uplynulo 15 minut': await objednavka(),
      'dvě chyby, uplynulo 30 minut': await objednavka(),
    };
    await denik(ano['chyba, uplynulo 15 minut'].id, { pokusu: 1, pred: 15 * MINUTA });
    await denik(ano['dvě chyby, uplynulo 30 minut'].id, { pokusu: 2, pred: 30 * MINUTA });

    const ne = {
      'spárováno před zapnutím (pozdější úprava dokladu nerozhoduje)':
        await objednavka({ sparovano: new Date('2026-12-09T22:00:00Z'), upraveno: new Date('2026-12-15T12:00:00Z') }),
      'ruční stav před zapnutím': await objednavka({ sparovano: null, upraveno: new Date('2026-12-09T12:00:00Z') }),
      'den platby starší než 7 dní (dodatečné párování)': await objednavka({ paid_date: '2026-12-08' }),
      'kartou': await objednavka({ payment_method: 'Platba kartou' }),
      'na dobírku': await objednavka({ payment_method: 'Dobírka' }),
      'stornovaná': await objednavka({ status: 'Stornována' }),
      'vyřízená': await objednavka({ status: 'Vyřízena' }),
      'čeká na platbu kartou': await objednavka({ status: 'Čeká na platbu' }),
      'platba kartou se nezdařila': await objednavka({ status: 'Platba se nezdařila' }),
      'bez e-mailu': await objednavka({ email: '   ' }),
      'nezaplacená zálohovka': await objednavka({ stav_zf: 'Nezaplacena' }),
      'stornovaná zálohovka': await objednavka({ stav_zf: 'Storno' }),
      'ze schválené nabídky': await zNabidky(await objednavka()),
      'už odesláno': await objednavka(),
      'chyba, teprve 14 minut': await objednavka(),
      'dvě chyby, teprve 29 minut': await objednavka(),
      'po posledním pokusu': await objednavka(),
    };
    await denik(ne['už odesláno'].id, { stav: 'odeslano', pred: 60 * MINUTA });
    await denik(ne['chyba, teprve 14 minut'].id, { pokusu: 1, pred: 14 * MINUTA });
    await denik(ne['dvě chyby, teprve 29 minut'].id, { pokusu: 2, pred: 29 * MINUTA });
    await denik(ne['po posledním pokusu'].id, { pokusu: MAX_POKUSU, pred: 24 * 60 * MINUTA });

    const vybrane = (await najdiKPotvrzeniPlatby(sql, { now: NYNI, shopId: shop.id })).map((k) => k.order_id);
    for (const [pripad, o] of Object.entries(ano)) assert.ok(vybrane.includes(o.id), `má se potvrdit: ${pripad}`);
    for (const [pripad, o] of Object.entries(ne)) assert.ok(!vybrane.includes(o.id), `nemá se potvrdit: ${pripad}`);
    assert.equal(vybrane.length, Object.keys(ano).length);
  });

  test('vypnutý přepínač nic; nové zapnutí jen pro platby zapsané potom', async () => {
    const o = await objednavka();
    const vybrane = async () => (await najdiKPotvrzeniPlatby(sql, { now: NYNI, shopId: shop.id })).map((k) => k.order_id);
    try {
      await sql`UPDATE shops SET potvrzeni_platby = FALSE WHERE id = ${shop.id}`;
      assert.deepEqual(await vybrane(), []);
      await sql`UPDATE shops SET potvrzeni_platby = TRUE, potvrzeni_platby_od = '2026-12-15T11:00:00Z' WHERE id = ${shop.id}`;
      assert.deepEqual(await vybrane(), [], 'platba spárovaná před novým zapnutím');
    } finally {
      await sql`UPDATE shops SET potvrzeni_platby = TRUE, potvrzeni_platby_od = ${ZAPNUTO_OD} WHERE id = ${shop.id}`;
    }
    assert.deepEqual(await vybrane(), [o.id]);
  });

  test('stornovaná a zaplacená zálohovka u jedné objednávky: jeden kandidát se zaplacenou', async () => {
    const o = await objednavka();
    await zalohovka(o.id, { stav: 'Storno', castka: 999 });
    const k = (await najdiKPotvrzeniPlatby(sql, { now: NYNI, shopId: shop.id })).filter((x) => x.order_id === o.id);
    assert.deepEqual(k.map((x) => x.proforma_id), [o.zfId]);
  });
});

describe('odeslání', () => {
  test('pošle jednou s klíčem idempotence, zapíše deník a podruhé nic', async () => {
    const a = await objednavka();
    const b = await objednavka({ sparovano: null, upraveno: new Date('2026-12-15T12:00:00Z') });
    const p = posta();
    const v = await projdi(p);
    assert.deepEqual(v.map((x) => [x.orderId, x.orderNumber, x.vysledek]).sort(),
      [[a.id, a.cislo, 'odeslano'], [b.id, b.cislo, 'odeslano']].sort());
    assert.deepEqual(p.odeslane.map(idObjednavky).sort(), [a.id, b.id].sort());
    for (const z of p.odeslane) assert.equal(z.idempotencyKey, klicIdempotence(idObjednavky(z)));

    const zaznam = await nactiPotvrzeniPlatby(sql, a.id);
    assert.equal(zaznam.stav, 'odeslano');
    assert.equal(zaznam.email, ADRESA);
    assert.equal(zaznam.pokusu, 1);
    assert.equal(zaznam.chyba, '');
    assert.match(zaznam.resend_id, /^resend-[12]$/);
    assert.equal(zaznam.odeslano_at.getTime(), NYNI.getTime());
    assert.equal(zaznam.posledni_pokus_at.getTime(), NYNI.getTime());
    const [{ proforma_id: zf }] = await sql`SELECT proforma_id FROM potvrzeni_plateb WHERE order_id = ${a.id}`;
    assert.equal(zf, a.zfId);
    assert.deepEqual(popisPotvrzeniPlatby({ order: { payment_method: 'Bankovní převod' }, potvrzeni: zaznam }),
      { ton: 'ok', text: `Potvrzení platby odesláno 16. 12. 2026 na ${ADRESA}.` });

    assert.deepEqual(await projdi(p, poMinutach(60)), [], 'druhý průchod už nic neposílá');
    assert.equal(p.pokusy.length, 2);
    assert.equal(p.pushe.length, 0);
  });

  test('skutečná příprava: obsah z databáze, den platby podle posledního příchozího pohybu v měně zálohovky', async () => {
    const o = await objednavka({
      castka: 700, zaplaceno: 300, email: ` ${ADRESA} `,
      polozky: [{ name: 'Příze <A>', quantity: 2, price: 300 }, { name: 'Doprava', quantity: 1, price: 100 }],
    });
    await platba(o.zfId, { castka: 400, den: '2026-12-16', sparovano: new Date('2026-12-16T07:00:00Z') });
    await platba(o.zfId, { castka: 50, den: '2026-12-17', typ: 'debit' });
    await platba(o.zfId, { castka: 10, den: '2026-12-18', mena: 'CZK' });
    invalidateBrandCache(shop.id);
    const z = await pripravPotvrzeniPlatby(sql, o.id, o.zfId);
    assert.equal(z.denPlatby, '2026-12-16', 'doplatek, ne odchozí pohyb ani platba v jiné měně');
    assert.equal(z.email, ADRESA);
    assert.equal(z.order.id, o.id);
    assert.equal(z.proforma.id, o.zfId);
    assert.deepEqual(z.items.map((i) => [i.name, i.quantity]), [['Příze <A>', 2], ['Doprava', 1]]);
    assert.equal(z.brand.name, shop.name);
    assert.equal(z.brand.email_from_address, 'noreply@potvrzeni-test.cz');

    const email = potvrzeniPlatby(z);
    assert.equal(email.subject, `Platbu za objednávku #${o.cislo} jsme přijali`);
    assert.ok(email.html.includes(`<strong>${castkaProZakaznika(700, MENA)}</strong>`));
    assert.match(email.html, /Připsáno na účet<\/td>\s*<td[^>]*>16\. 12\. 2026</);
    assert.deepEqual(potvrzeniPlatby(await pripravPotvrzeniPlatby(sql, o.id, o.zfId)), email, 'opakovaná příprava dá týž e-mail');

    const rucne = await objednavka({ sparovano: null, paid_date: '2026-12-14' });
    assert.equal((await pripravPotvrzeniPlatby(sql, rucne.id, rucne.zfId)).denPlatby, '2026-12-14', 'bez pohybu den úhrady zálohovky');
  });

  test('nedoplatek: e-mail ne, jeden push, po spárování doplatku odejde sám', async () => {
    const o = await objednavka({ castka: 600, zaplaceno: 400 });
    const p = posta();
    assert.deepEqual((await projdi(p)).map((x) => x.vysledek), ['nizsi']);
    assert.equal(p.pokusy.length, 0);
    assert.equal(await nactiPotvrzeniPlatby(sql, o.id), null, 'deník se nezapsal');
    assert.equal(p.pushe.length, 1);
    assert.deepEqual(p.pushe[0], {
      title: 'Platba nepokryla zálohovou fakturu',
      body: `#${o.cislo}: platby pokryly ${castkaProZakaznika(400, MENA)} z ${castkaProZakaznika(600, MENA)}. `
        + 'Potvrzení platby zákazníkovi neodešlo, odejde samo, až doplatek spárujete v Bance (nejpozději 22. 12. 2026).',
      url: `/ucetnictvi/objednavky/${o.id}`, druh: UDALOST, volby: { shopId: shop.id },
    });

    assert.deepEqual((await projdi(p, poMinutach(10))).map((x) => x.vysledek), ['nizsi']);
    assert.equal(p.pushe.length, 1, 'push o nedoplatku jen jednou');

    await platba(o.zfId, { castka: 200, den: '2026-12-16', sparovano: poMinutach(20) });
    assert.deepEqual((await projdi(p, poMinutach(30))).map((x) => x.vysledek), ['odeslano']);
    assert.equal(p.odeslane.length, 1);
    assert.equal(p.pushe.length, 1);
  });

  test('rozdíl do 1 jednotky měny je pokrytý', async () => {
    await objednavka({ castka: 600, zaplaceno: 599 });
    assert.deepEqual((await projdi(posta())).map((x) => x.vysledek), ['odeslano']);
  });

  test('stornovaná a zaplacená zálohovka: jeden e-mail se zaplacenou', async () => {
    const o = await objednavka();
    await zalohovka(o.id, { stav: 'Storno', castka: 999 });
    const p = posta();
    await projdi(p);
    assert.deepEqual(p.odeslane.map((z) => z.proformaId), [o.zfId]);
  });
});

describe('chyby a opakování', () => {
  test('přechodná chyba: znovu po 15 a 30 minutách, po třetím pokusu konec a jeden push, klíč stále týž', async () => {
    const o = await objednavka();
    const p = posta({ selze: () => new Error('Resend error: Unable to fetch data. The request could not be resolved.') });
    const vysledky = async (now) => (await projdi(p, now)).map((x) => x.vysledek);

    assert.deepEqual(await vysledky(NYNI), ['chyba']);
    let z = await nactiPotvrzeniPlatby(sql, o.id);
    assert.deepEqual([z.stav, z.pokusu, z.odeslano_at], ['chyba', 1, null]);
    assert.match(z.chyba, /Unable to fetch data/);
    assert.equal(popisPotvrzeniPlatby({ order: { payment_method: 'Bankovní převod' }, potvrzeni: z }).ton, 'varovani');
    assert.equal(p.pushe.length, 0, 'po prvním neúspěchu bez push');

    assert.deepEqual(await vysledky(poMinutach(14)), [], 'před odstupem se nezkouší');
    assert.deepEqual(await vysledky(poMinutach(15)), ['chyba']);
    assert.equal((await nactiPotvrzeniPlatby(sql, o.id)).pokusu, 2);
    assert.deepEqual(await vysledky(poMinutach(15 + 29)), []);
    assert.deepEqual(await vysledky(poMinutach(15 + 30)), ['chyba']);
    z = await nactiPotvrzeniPlatby(sql, o.id);
    assert.equal(z.pokusu, MAX_POKUSU);
    assert.equal(z.posledni_pokus_at.getTime(), poMinutach(45).getTime());
    assert.equal(popisPotvrzeniPlatby({ order: { payment_method: 'Bankovní převod' }, potvrzeni: z }).ton, 'chyba');
    assert.equal(p.pushe.length, 1);
    assert.equal(p.pushe[0].title, 'Potvrzení platby neodešlo');
    assert.match(p.pushe[0].body, new RegExp(`^#${o.cislo}: Resend error: Unable to fetch data`));
    assert.equal(p.pushe[0].url, `/ucetnictvi/objednavky/${o.id}`);

    assert.deepEqual(await vysledky(poMinutach(24 * 60)), [], 'po posledním pokusu se už nezkouší');
    assert.equal(p.pushe.length, 1);
    assert.equal(p.pokusy.length, MAX_POKUSU);
    assert.deepEqual(new Set(p.pokusy.map((x) => x.idempotencyKey)), new Set([klicIdempotence(o.id)]), 'všechny pokusy nesou týž klíč');
    assert.ok(p.pokusy.every((x) => JSON.stringify(x) === JSON.stringify(p.pokusy[0])), 'a týž obsah');
    assert.deepEqual(zaznamy.map(([uroven]) => uroven), ['warn', 'warn', 'error']);
  });

  test('po chybě úspěšný pokus zapíše odesláno', async () => {
    const o = await objednavka();
    const p = posta({ selze: (n) => (n === 1 ? new Error('Resend error: Too many requests') : null) });
    await projdi(p);
    assert.deepEqual((await projdi(p, poMinutach(15))).map((x) => x.vysledek), ['odeslano']);
    const z = await nactiPotvrzeniPlatby(sql, o.id);
    assert.deepEqual([z.stav, z.pokusu, z.chyba, z.resend_id], ['odeslano', 2, '', 'resend-1']);
    assert.equal(z.odeslano_at.getTime(), poMinutach(15).getTime());
    assert.equal(p.pushe.length, 0);
  });

  test('neúplná identita e-shopu je trvalá chyba: hned konec a push', async () => {
    const o = await objednavka();
    const p = posta();
    await sql`UPDATE shops SET email_from_address = '' WHERE id = ${shop.id}`;
    invalidateBrandCache(shop.id);
    try {
      // Skutečná příprava: značka e-shopu z databáze vyhodí BrandIncompleteError.
      await projdi({ ...p, priprav: pripravPotvrzeniPlatby });
    } finally {
      await sql`UPDATE shops SET email_from_address = ${shop.email_from_address} WHERE id = ${shop.id}`;
      invalidateBrandCache(shop.id);
    }
    assert.equal(p.pokusy.length, 0, 'k odeslání nedošlo');
    const z = await nactiPotvrzeniPlatby(sql, o.id);
    assert.deepEqual([z.stav, z.pokusu], ['chyba', MAX_POKUSU]);
    assert.match(z.chyba, /nemá vyplněnou identitu e-mailů: email_from_address/);
    assert.equal(p.pushe.length, 1);
    assert.deepEqual(await projdi(p, poMinutach(60)), []);
  });

  test('trvalá chyba z odeslání (BrandIncompleteError) končí hned', async () => {
    const o = await objednavka();
    const p = posta({ selze: () => new BrandIncompleteError(shop.id, ['email_from_name']) });
    await projdi(p);
    assert.equal((await nactiPotvrzeniPlatby(sql, o.id)).pokusu, MAX_POKUSU);
    assert.equal(p.pushe.length, 1);
  });

  test('neplatná adresa: bez pokusu o odeslání trvalá chyba; víc adres i se jménem projde', async () => {
    const spatne = [await objednavka({ email: 'jana@platba-test' }), await objednavka({ email: 'jana platba-test.cz' })];
    const dobre = [await objednavka({ email: `${ADRESA}, petr@platba-test.cz` }), await objednavka({ email: `Jana Test <${ADRESA}>` })];
    const p = posta();
    await projdi(p);
    assert.deepEqual(p.odeslane.map(idObjednavky).sort(), dobre.map((o) => o.id).sort());
    for (const o of spatne) {
      const z = await nactiPotvrzeniPlatby(sql, o.id);
      assert.deepEqual([z.stav, z.pokusu], ['chyba', MAX_POKUSU], o.id);
      assert.match(z.chyba, /^Neplatná adresa zákazníka: /);
    }
    assert.equal(p.pushe.length, 2);
  });

  test('chyba dotazu při přípravě (savepoint) nezastaví zápis výsledku', async () => {
    const o = await objednavka();
    const p = posta({ priprav: async (sp) => sp`SELECT * FROM neexistujici_tabulka_potvrzeni` });
    assert.deepEqual((await projdi(p)).map((x) => x.vysledek), ['chyba']);
    const z = await nactiPotvrzeniPlatby(sql, o.id);
    assert.deepEqual([z.stav, z.pokusu], ['chyba', 1]);
    assert.match(z.chyba, /neexistujici_tabulka_potvrzeni/);
  });

  test('potvrdPlatbyBezChyby nikdy nevyhodí', async () => {
    const zlomene = () => { throw new Error('databáze nedostupná'); };
    assert.deepEqual(await potvrdPlatbyBezChyby(zlomene, log), []);
    assert.deepEqual(zaznamy, [['error', 'Potvrzení přijatých plateb selhalo', 'databáze nedostupná']]);
  });
});

describe('souběh', () => {
  test('dva průchody najednou pošlou jeden e-mail', async () => {
    const o = await objednavka();
    const p = posta({ ceka: 200 });
    const [x, y] = await Promise.all([projdi(p), projdi(p)]);
    assert.deepEqual([...x, ...y].map((v) => v.vysledek).sort(), ['odeslano', 'preskoceno']);
    assert.deepEqual(p.odeslane.map(idObjednavky), [o.id]);
    assert.equal((await nactiPotvrzeniPlatby(sql, o.id)).pokusu, 1);
  });

  test('nedoplatek ve třech průchodech najednou: jeden push', async () => {
    await objednavka({ castka: 600, zaplaceno: 100 });
    const p = posta();
    await Promise.all([projdi(p), projdi(p), projdi(p)]);
    assert.equal(p.pushe.length, 1);
  });
});

describe('háček po zaplacení', () => {
  test('konec stažení z Fio potvrdí všechny čekající objednávky', async () => {
    const a = await objednavka();
    const b = await objednavka({ sparovano: null, upraveno: new Date('2026-12-15T12:00:00Z') });
    const p = posta();
    invalidateBrandCache(shop.id);
    const v = await stahniZFio(sql, {
      tokeny: [], now: NYNI, log,
      // Objednávky z nabídek tu nejsou; kdyby v databázi nějaké zbyly, nic se nikam neposílá.
      poZaplaceni: {
        notify: p.notify, odeslatPotvrzeni: p.odeslat,
        odesliFakturu: async () => {}, pozadejOdpis: async () => ({ ok: false, error: 'v testu potvrzení se odpis nežádá' }),
      },
    });
    assert.deepEqual(v.vysledky, []);
    const moje = p.odeslane.filter((z) => z.order?.shop_id === shop.id);
    assert.deepEqual(moje.map(idObjednavky).sort(), [a.id, b.id].sort());
    for (const z of moje) {
      assert.equal(z.idempotencyKey, klicIdempotence(z.order.id));
      assert.equal(z.email, ADRESA);
      assert.equal(z.brand.name, shop.name, 'skutečná příprava se značkou e-shopu');
    }
    for (const o of [a, b]) assert.equal((await nactiPotvrzeniPlatby(sql, o.id)).stav, 'odeslano');
  });

  test('háček s jednou objednávkou (ruční párování, ruční stav) potvrdí jen ji a vrátí faktury', async () => {
    const a = await objednavka();
    const b = await objednavka();
    const p = posta();
    const faktury = await poZaplaceniBezChyby(sql, log, { orderId: a.id, now: NYNI, notify: p.notify, odeslatPotvrzeni: p.odeslat });
    assert.deepEqual(faktury, []);
    assert.deepEqual(p.odeslane.map(idObjednavky), [a.id]);
    assert.equal(await nactiPotvrzeniPlatby(sql, b.id), null);
  });

  test('chyba odeslání háček nezastaví', async () => {
    const o = await objednavka();
    const faktury = await poZaplaceniBezChyby(sql, log, {
      orderId: o.id, now: NYNI, notify: async () => {},
      odeslatPotvrzeni: async () => { throw new Error('Resend error: Internal server error'); },
    });
    assert.deepEqual(faktury, []);
    assert.equal((await nactiPotvrzeniPlatby(sql, o.id)).stav, 'chyba');
  });
});

describe('ruční párování a ruční stav přes server', { skip: PRESKOCIT }, () => {
  const uklid = { users: [], sids: [] };
  let http;

  before(async () => {
    await serverBezi();
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`potvrzeni-${r}@example.invalid`}, 'x', 'Test', ${`Potvrzení ${r}`}, TRUE, TRUE) RETURNING id`;
    uklid.users.push(u.id);
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    http = pozadavky(cookie);
  });

  after(async () => {
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
  });

  test('ruční spárování platby se zálohovkou pošle potvrzení hned', async () => {
    const o = await objednavka({ stav_zf: 'Nezaplacena', castka: 700 });
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date)
      VALUES (${ucet.id}, 'credit', 700, ${MENA}, ${prazskeDatum(new Date())}) RETURNING id`;
    const res = await http.post(`/ucetnictvi/banka/${t.id}/parovat`, { document_type: 'invoice', document_id: o.zfId });
    assert.equal(res.status, 302);
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${o.zfId}`)[0].status, 'Zaplacena');
    const z = await nactiPotvrzeniPlatby(sql, o.id);
    assert.ok(z, 'potvrzení se zapsalo');
    assert.deepEqual([z.stav, z.email, z.pokusu, z.chyba], ['odeslano', ADRESA, 1, '']);
  });

  test('nedoplatek z banky: doplatek se sám nespáruje, potvrzení odejde po jeho ručním spárování', async () => {
    // Číslo objednávky je variabilní symbol: jen číslice (klicVs v src/banka.js), ve sdílené databázi jedinečné.
    const vs = `7${crypto.randomInt(100_000_000, 999_999_999)}`;
    const o = await objednavka({ stav_zf: 'Nezaplacena', castka: 600, cislo: vs });
    const pohyb = (castka) => ({ externalId: `pz-${r}-${vs}-${castka}`, datum: prazskeDatum(new Date()), castka, mena: MENA, vs });
    const p = posta();
    const projdiTed = () => potvrdPlatby(sql, log, { now: new Date(), shopId: shop.id, ...p });

    assert.equal((await ulozPohyby(sql, { bankAccountId: ucet.id, pohyby: [pohyb(400)] })).matched, 1, 'první platba se spárovala sama');
    assert.deepEqual((await projdiTed()).map((x) => x.vysledek), ['nizsi']);
    assert.equal(p.pushe.length, 1);
    assert.match(p.pushe[0].body, /odejde samo, až doplatek spárujete v Bance \(nejpozději \d{1,2}\. \d{1,2}\. \d{4}\)\.$/);

    assert.equal((await ulozPohyby(sql, { bankAccountId: ucet.id, pohyby: [pohyb(200)] })).matched, 0,
      'doplatek k zaplacené zálohovce banka sama nespáruje');
    assert.deepEqual((await projdiTed()).map((x) => x.vysledek), ['nizsi']);
    assert.equal(await nactiPotvrzeniPlatby(sql, o.id), null);

    const [doplatek] = await sql`SELECT id FROM accounting_bank_transactions WHERE external_id = ${pohyb(200).externalId}`;
    const res = await http.post(`/ucetnictvi/banka/${doplatek.id}/parovat`, { document_type: 'invoice', document_id: o.zfId });
    assert.equal(res.status, 302);
    assert.equal((await nactiPotvrzeniPlatby(sql, o.id))?.stav, 'odeslano', 'po ručním spárování doplatku potvrzení odešlo');
    assert.equal(p.pushe.length, 1, 'push o nedoplatku zůstal jeden');
  });

  test('ruční stav Zaplacena na zálohovce pošle potvrzení, u platby kartou ne', async () => {
    const o = await objednavka({ stav_zf: 'Nezaplacena' });
    const res = await http.post(`/ucetnictvi/vydane-faktury/${o.zfId}/stav`, { status: 'Zaplacena' });
    assert.equal(res.status, 302);
    assert.equal((await nactiPotvrzeniPlatby(sql, o.id))?.stav, 'odeslano');

    const karta = await objednavka({ stav_zf: 'Nezaplacena', payment_method: 'Platba kartou' });
    await http.post(`/ucetnictvi/vydane-faktury/${karta.zfId}/stav`, { status: 'Zaplacena' });
    assert.equal(await nactiPotvrzeniPlatby(sql, karta.id), null);
  });
});
