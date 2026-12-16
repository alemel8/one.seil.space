// Připomínka platby převodem (src/pripominka-platby.js) – potřebuje databázi,
// běžící server ne:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pripominka-platby-db.test.js
//
// Odeslání, příprava e-mailu i push jsou podstrčené, nikam se nic neposílá.
// Zakládá si vlastní e-shop a bankovní účet v testovací měně XTS (ISO 4217
// „pro testování“), takže se mu do výběru nepletou cizí účty, pohyby ani
// stahování z Fio. Po sobě uklidí.
//
// Hlídá hlavně, aby připomínka nikdy nešla zákazníkovi, který zaplatil
// (nebo o kterém to nevíme), a aby nešla dvakrát.

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { najdiKPripomenuti, odesliPripominku, tikPripominkyPlatby } from '../src/pripominka-platby.js';
import { closeAll } from '../src/db.js';

const url = process.env.DATABASE_URL ?? '';
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  throw new Error('Test zakládá a maže objednávky – pusť ho jen proti lokální databázi');
}

const sql = postgres(url, { onnotice: () => {} });
const r = crypto.randomBytes(4).toString('hex');
const MENA = 'XTS';
// Sobota 5. 12. 2026, 10:30 v Praze.
const NYNI = new Date('2026-12-05T09:30:00Z');
const MINUTA = 60_000;
let shop;
let ucet;
const OTISK = `test-pripominka-${r}`;
let poradi = 0;

/** Objednávka převodem se zálohovkou; `over` přepíše, co je potřeba. */
async function zaloha(over = {}) {
  poradi += 1;
  const o = {
    vystaveno: '2026-12-02', status: 'Přijata', payment_method: 'Bankovní převod', email: 'zakaznik@example.invalid',
    paid_at: null, warehouse_sent_at: null, stav_zf: 'Nezaplacena', castka: 229 + poradi, ...over,
  };
  const id = `TEST-PP-${r}-${poradi}`;
  await sql`
    INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, first_name, last_name,
                             total_price, currency, paid_at, warehouse_sent_at, created_at)
    VALUES (${id}, ${shop.id}, ${`PP${r}${poradi}`}, ${o.status}, ${o.payment_method}, ${o.email}, 'Jan', 'Test',
            ${o.castka}, ${MENA}, ${o.paid_at}, ${o.warehouse_sent_at}, ${`${o.vystaveno}T18:00:00Z`})`;
  const zfId = `TEST-PP-ZF-${r}-${poradi}`;
  await sql`
    INSERT INTO accounting_invoices (id, type, number, status, order_id, shop_id, total_amount, currency, issue_date, due_date)
    VALUES (${zfId}, 'proforma', ${`ZF-${r}-${poradi}`}, ${o.stav_zf}, ${id}, ${shop.id}, ${o.castka}, ${MENA},
            ${o.vystaveno}, ${o.vystaveno}::date + 7)`;
  return zfId;
}

async function bankaStazena(pred = 10 * MINUTA) {
  await sql`
    INSERT INTO fio_stahovani (token_otisk, bank_account_id, posledni_uspech_at)
    VALUES (${OTISK}, ${ucet.id}, ${new Date(NYNI.getTime() - pred)})
    ON CONFLICT (token_otisk) DO UPDATE SET posledni_uspech_at = EXCLUDED.posledni_uspech_at`;
}

/** Výběr jen ze zálohovek tohoto testu – databáze může nést cizí data. */
async function vybrane(now = NYNI) {
  const vse = await najdiKPripomenuti(sql, { now, shopId: shop.id });
  return vse.filter(k => k.id.startsWith(`TEST-PP-ZF-${r}-`));
}

/** Pošta a push, které si jen zapíšou, co by odeslaly. */
function posta({ selze = false, ceka = 0 } = {}) {
  const odeslane = [];
  const pushe = [];
  return {
    odeslane, pushe,
    priprav: async (_sql, proformaId) => ({ proformaId }),
    odeslat: async (zprava) => {
      if (ceka) await new Promise(res => setTimeout(res, ceka));
      if (selze) throw new Error('Resend nedostupný');
      odeslane.push(zprava.proformaId);
      return { subject: `Připomínka ${zprava.proformaId}` };
    },
    notify: async (payload) => { pushe.push(payload); },
  };
}

/** Tik omezený na zálohovky tohoto testu. */
async function tik(p, now = NYNI) {
  const vlastni = await vybrane(now);
  const v = await tikPripominkyPlatby(null, { sql, now, shopId: shop.id, ...p });
  return { ...v, odeslane: v.odeslane ?? [], vlastni };
}

async function historie(zfId) {
  return sql`SELECT kind, reminder_level, status, error FROM invoice_emails WHERE invoice_id = ${zfId}`;
}

before(async () => {
  [shop] = await sql`
    INSERT INTO shops (slug, name, url, active)
    VALUES (${`test-pripominka-${r}`}, 'Test připomínky', 'https://example.invalid', TRUE)
    RETURNING *`;
  [ucet] = await sql`
    INSERT INTO accounting_bank_accounts (name, currency) VALUES (${`Test ${r}`}, ${MENA}) RETURNING *`;
});

beforeEach(async () => {
  await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet.id}`;
  await sql`DELETE FROM accounting_invoices WHERE shop_id = ${shop.id}`;
  await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
  await sql`DELETE FROM fio_stahovani WHERE token_otisk = ${OTISK}`;
  await sql`DELETE FROM notification_log WHERE event_type = 'pripominka_platby' AND event_key LIKE ${`%TEST-PP-ZF-${r}-%`}`;
  await bankaStazena();
});

after(async () => {
  await sql`DELETE FROM notification_log WHERE event_type = 'pripominka_platby' AND event_key LIKE ${`%TEST-PP-ZF-${r}-%`}`;
  await sql`DELETE FROM fio_stahovani WHERE token_otisk = ${OTISK}`;
  await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet.id}`;
  await sql`DELETE FROM accounting_invoices WHERE shop_id = ${shop.id}`;
  await sql`DELETE FROM shop_orders WHERE shop_id = ${shop.id}`;
  await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet.id}`;
  await sql`DELETE FROM shops WHERE id = ${shop.id}`;
  await sql.end();
  await closeAll();
});

describe('komu připomenout', () => {
  test('nezaplacené převody 3 až 14 dní po vystavení zálohovky, nic jiného', async () => {
    const ano = [
      await zaloha(),                                         // přesně 3 dny
      await zaloha({ vystaveno: '2026-11-21' }),              // přesně 14 dní
      await zaloha({ stav_zf: 'Po splatnosti', vystaveno: '2026-11-25' }),
    ];
    const ne = [
      await zaloha({ vystaveno: '2026-12-03' }),              // teprve 2 dny
      await zaloha({ vystaveno: '2026-11-20' }),              // 15 dní, patří obsluze
      await zaloha({ status: 'Stornována' }),
      await zaloha({ status: 'Vyřízena' }),
      await zaloha({ paid_at: new Date('2026-12-03T10:00:00Z') }),
      await zaloha({ warehouse_sent_at: new Date('2026-12-04T05:00:00Z') }),
      await zaloha({ email: '' }),
      await zaloha({ payment_method: 'Dobírka' }),
      await zaloha({ stav_zf: 'Zaplacena' }),
      await zaloha({ stav_zf: 'Storno' }),
    ];
    // Zálohovka, ke které už upomínka jednou šla (i neúspěšně), se znovu nepřipomíná.
    const uzJednou = await zaloha();
    await sql`INSERT INTO invoice_emails (invoice_id, kind, reminder_level, email, status, error)
              VALUES (${uzJednou}, 'upominka', 1, 'zakaznik@example.invalid', 'chyba', 'Resend nedostupný')`;
    ne.push(uzJednou);

    const ids = (await vybrane()).map(k => k.id);
    assert.deepEqual(ids.sort(), [...ano].sort());
    for (const id of ne) assert.ok(!ids.includes(id), `${id} se nemá připomínat`);
  });
});

describe('odeslání', () => {
  test('pošle jednou, zapíše do historie zálohovky a podruhé nic', async () => {
    const zf = await zaloha();
    const p = posta();
    const prvni = await tik(p);
    assert.equal(prvni.odeslane.length, 1);
    assert.deepEqual(p.odeslane, [zf]);
    assert.deepEqual((await historie(zf)).map(h => [h.kind, h.reminder_level, h.status]), [['upominka', 1, 'odeslano']]);

    await tik(p);
    assert.deepEqual(p.odeslane, [zf], 'druhý tik už nic neposílá');
    assert.equal(p.pushe.length, 0);
  });

  test('mimo 9 až 20 h pražského času se nic neposílá', async () => {
    await zaloha();
    const p = posta();
    assert.deepEqual(await tikPripominkyPlatby(null, { sql, now: new Date('2026-12-05T07:30:00Z'), ...p }), { preskoceno: 'mimo-cas' });
    assert.deepEqual(await tikPripominkyPlatby(null, { sql, now: new Date('2026-12-05T19:30:00Z'), ...p }), { preskoceno: 'mimo-cas' });
    assert.deepEqual(p.odeslane, []);
  });

  test('chyba odeslání se zapíše, správci dostanou push a znovu se nezkouší', async () => {
    const zf = await zaloha();
    const p = posta({ selze: true });
    await tik(p);
    const [h] = await historie(zf);
    assert.equal(h.status, 'chyba');
    assert.match(h.error, /Resend nedostupný/);
    assert.equal(p.pushe.length, 1);
    assert.match(p.pushe[0].title, /neodešla/);
    // Odkaz na záložku Doklady detailu objednávky (karta Faktura s připomínkou).
    assert.equal(p.pushe[0].url, `/ucetnictvi/objednavky/${encodeURIComponent(zf.replace('-ZF-', '-'))}?tab=doklady`);

    const p2 = posta();
    await tik(p2);
    assert.deepEqual(p2.odeslane, []);
    assert.equal((await historie(zf)).length, 1);
  });
});

describe('pojistky proti připomínce zaplacené objednávky', () => {
  test('bez čerstvého stažení z banky čeká', async () => {
    const zf = await zaloha();
    await bankaStazena(61 * MINUTA);
    const p = posta();
    const v = await tik(p);
    assert.deepEqual(p.odeslane, []);
    assert.ok(v.cekaji.some(c => c.startsWith(`PP${r}`)));
    assert.equal((await historie(zf)).length, 0, 'čekání se nezapisuje, připomínka odejde po obnovení banky');

    await bankaStazena(5 * MINUTA);
    await tik(p);
    assert.deepEqual(p.odeslane, [zf]);
  });

  test('banka v jiné měně nestačí', async () => {
    await zaloha();
    const [eur] = await sql`INSERT INTO accounting_bank_accounts (name, currency) VALUES (${`Test EUR ${r}`}, 'XXX') RETURNING id`;
    try {
      await sql`UPDATE fio_stahovani SET bank_account_id = ${eur.id} WHERE token_otisk = ${OTISK}`;
      const p = posta();
      await tik(p);
      assert.deepEqual(p.odeslane, []);
    } finally {
      await sql`UPDATE fio_stahovani SET bank_account_id = ${ucet.id} WHERE token_otisk = ${OTISK}`;
      await sql`DELETE FROM accounting_bank_accounts WHERE id = ${eur.id}`;
    }
  });

  test('nespárovaná platba se stejnou částkou: neposílá, push jednou', async () => {
    const zf = await zaloha({ castka: 777 });
    await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, variable_symbol, transaction_date)
      VALUES (${ucet.id}, ${`TEST-PP-TX-${r}`}, 'credit', 777, ${MENA}, '', '2026-12-03')`;
    const p = posta();
    await tik(p);
    await tik(p);
    assert.deepEqual(p.odeslane, []);
    assert.equal(p.pushe.length, 1, 'push jen jednou');
    assert.match(p.pushe[0].body, /nespárovaná platba 777/);
    assert.equal((await historie(zf)).length, 0);
  });

  test('platba před vystavením, spárovaná jinam nebo výdaj nepřekáží', async () => {
    const jina = await zaloha({ castka: 500, stav_zf: 'Zaplacena' });
    const zf = await zaloha({ castka: 500 });
    await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, matched_invoice_id)
      VALUES (${ucet.id}, ${`TEST-PP-TX1-${r}`}, 'credit', 500, ${MENA}, '2026-12-01', NULL),
             (${ucet.id}, ${`TEST-PP-TX2-${r}`}, 'credit', 500, ${MENA}, '2026-12-03', ${jina}),
             (${ucet.id}, ${`TEST-PP-TX3-${r}`}, 'debit',  500, ${MENA}, '2026-12-03', NULL)`;
    const p = posta();
    await tik(p);
    assert.deepEqual(p.odeslane, [zf]);
  });
});

describe('souběh', () => {
  test('dva kontejnery naráz pošlou jen jednu připomínku', async () => {
    const zf = await zaloha();
    const [kandidat] = (await vybrane()).filter(k => k.id === zf);
    const p = posta({ ceka: 300 });
    const v = await Promise.all([
      odesliPripominku(sql, kandidat, { now: NYNI, odeslat: p.odeslat, priprav: p.priprav }),
      odesliPripominku(sql, kandidat, { now: NYNI, odeslat: p.odeslat, priprav: p.priprav }),
    ]);
    assert.deepEqual(v.map(x => x.vysledek).sort(), ['odeslano', 'preskoceno']);
    assert.deepEqual(p.odeslane, [zf]);
    assert.equal((await historie(zf)).length, 1);
  });
});
