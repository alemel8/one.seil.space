// Import výpisů z CSV (scripts/import-vypisy-csv.js) a faktury u odměn pletařek.
// Skript páruje podle čísla faktury, na částku ani na storno se neohlíží. Faktuře
// u odměny by tak platba jiné částky odměnu zaplatila a zrušené vyúčtování by
// z ní bylo znovu platný náklad. Proto ji nechá nespárovanou a řekne o ní, ručně
// ji v Bance spárovat jde. Ostatní faktury páruje jako dřív.
//
// Spouští skutečný skript ve vlastním procesu nad místní databází. Skript čte
// složku import/ a soubor .env vedle sebe, proto běží z dočasné složky.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/odmena-import-vypisu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { ICO, NOW, S_VYUCTOVANIM, den, odmenyKTestu } from './pomocnici/odmeny.js';
import { priraditFakturu, uzVyplaceno, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';

const STROM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKRIPT = 'scripts/import-vypisy-csv.js';
const spust = promisify(execFile);
const PLATBA = '2027-03-08';

describe('import výpisů a odměny', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let slozka;
  let operace = 0;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    slozka = await mkdtemp(path.join(os.tmpdir(), 'import-vypisu-'));
    for (const s of ['scripts/lib', 'import']) await mkdir(path.join(slozka, s), { recursive: true });
    await writeFile(path.join(slozka, 'package.json'), '{"type":"module"}');
    await symlink(path.join(STROM, 'node_modules'), path.join(slozka, 'node_modules'));
    for (const s of [SKRIPT, 'scripts/lib/load-env.js', 'scripts/lib/fio-csv.js']) await copyFile(path.join(STROM, s), path.join(slozka, s));
  });
  after(async () => {
    if (!sql) return;
    try {
      await od?.uklid();
    } finally {
      await sql.end();
      if (slozka) await rm(slozka, { recursive: true, force: true });
    }
  });

  /**
   * Naimportuje výpis s těmito platbami ({ vs, castka }, záporná = odchozí).
   * Vrací { vypsano, pohyby }: co skript napsal a s čím se které platby spárovaly.
   */
  async function naimportuj(...platby) {
    const { account_number: ucet } = await od.ucetVBance();
    const [r, m, d] = PLATBA.split('-');
    const radky = platby.map(({ vs, castka }) => [`${od.r}${++operace}`, `${d}.${m}.${r}`, String(castka).replace('.', ','), 'CZK', 'Drahomíra Smyšlená', vs]);
    await writeFile(path.join(slozka, 'import/Vypis_z_uctu-1_20270301-20270331_cislo-3.csv'), `\ufeff${[
      `"Výpis č. 3/2027 z účtu ""${ucet}"""`, '"Období: 01.03.2027 - 31.03.2027"', '',
      ...[['ID operace', 'Datum', 'Objem', 'Měna', 'Název protiúčtu', 'VS'], ...radky].map((bunky) => bunky.map((b) => `"${b}"`).join(';')),
    ].join('\r\n')}\r\n`);
    const { stdout, stderr } = await spust(process.execPath, [path.join(slozka, SKRIPT)], {
      env: { PATH: process.env.PATH, DATABASE_URL: lokalniDatabaze(), DATABASE_SSL: '' },
    });
    assert.equal(stderr, '');
    const pohyby = await sql`
      SELECT id, matched_invoice_id AS faktura, matched_at AS kdy FROM accounting_bank_transactions WHERE external_id = ANY(${radky.map(([id]) => id)}) ORDER BY id`;
    assert.equal(pohyby.length, platby.length, stdout);
    return { vypsano: stdout, pohyby };
  }
  const radek = async (id) => (await sql`SELECT to_jsonb(d) AS r FROM accounting_invoices d WHERE id = ${id}`)[0].r;
  const ok = (v) => { assert.equal(v.ok, true, JSON.stringify(v)); return v; };
  const zrus = (id) => zrusitOdmenu(sql, { id, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) });

  async function vyuctovani() {
    const { id } = ok(await od.schval(await od.zakazka(shop, S_VYUCTOVANIM)));
    const o = await od.odmena(id);
    return { odmena: id, id: o.invoice_id, cislo: o.cislo, vs: o.vs };
  }
  async function vlastniFaktura() {
    const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const f = await od.faktura({ number: `F-${od.r}${++operace}` });
    const { id } = ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW }));
    return { odmena: id, id: f.id, cislo: f.number, vs: f.number };
  }

  test('faktury u odměn zůstanou, jak jsou, ať platba sedí, nebo ne, a skript o nich řekne', async () => {
    const [presna, jina, zrusena, jinak, jeji] = [await vyuctovani(), await vyuctovani(), await vyuctovani(), await vyuctovani(), await vlastniFaktura()];
    ok(await zrus(zrusena.odmena));
    ok(await zapsatPlatbu(sql, { id: jinak.odmena, dne: den(-1), duvod: 'Zaplaceno v hotovosti', now: NOW }));
    const faktury = [presna, jina, zrusena, jinak, jeji];
    const pred = [];
    for (const f of faktury) pred.push(await radek(f.id));
    assert.deepEqual(pred.map((f) => f.status), ['Nezaplacena', 'Nezaplacena', 'Storno', 'Zaplacena', 'Nezaplacena']);

    const { vypsano, pohyby } = await naimportuj(...faktury.map((f) => ({ vs: f.vs, castka: f === jina ? -80.5 : -800 })));
    for (const [i, f] of faktury.entries()) {
      assert.deepEqual(await radek(f.id), pred[i], f.cislo);
      assert.deepEqual([pohyby[i].faktura, pohyby[i].kdy], [null, null], f.cislo);
      assert.ok(vypsano.includes(`! VS ${f.vs} (${PLATBA}): faktura ${f.cislo} patří k odměně pletařky – nespárováno, spárovat v Bance`), vypsano);
    }

    // Ručně v Bance jde, když sedí: tam se to ověří.
    const spravce = await od.clovek({ is_admin: true });
    const paruj = (t, f) => spravce.post(`/ucetnictvi/banka/${t}/parovat`, { document_type: 'invoice', document_id: f.id });
    for (const [i, f] of faktury.entries()) assert.equal((await paruj(pohyby[i].id, f)).status, 302);
    assert.deepEqual((await Promise.all(faktury.map((f) => radek(f.id)))).map((f) => [f.status, f.paid_date, f.bank_transaction_id]), [
      ['Zaplacena', PLATBA, pohyby[0].id], ['Nezaplacena', null, null], ['Storno', null, null], ['Zaplacena', den(-1), null], ['Zaplacena', PLATBA, pohyby[4].id],
    ]);
  });

  test('ostatní faktury se párují jako dřív, i s jinou částkou a po odpojení od odměny', async () => {
    const [obycejna, jinaCastka, starsi] = [
      await od.faktura({ number: `OB-${od.r}1` }), await od.faktura({ number: `OB-${od.r}2` }), await od.faktura({ number: `OB-${od.r}3`, status: 'Zaplacena', paid_date: den(-3) }),
    ];
    const x = await od.zakazka(shop);
    ok(await uzVyplaceno(sql, { osloveniId: x.o, invoiceId: starsi.id, castka: 800, kVyplate: 800, vyplacenoDne: den(-3), now: NOW }));
    // Stav takové faktury mění dál obsluha.
    await sql`UPDATE accounting_invoices SET status = 'Nezaplacena', paid_date = NULL WHERE id = ${starsi.id}`;
    const odpojena = await vlastniFaktura();
    ok(await zrus(odpojena.odmena));

    const faktury = [obycejna, jinaCastka, starsi, odpojena];
    const { vypsano, pohyby } = await naimportuj(...faktury.map((f, i) => ({ vs: f.number ?? f.vs, castka: i === 1 ? -500 : -800 })));
    for (const [i, f] of faktury.entries()) {
      assert.equal(pohyby[i].faktura, f.id);
      const po = await radek(f.id);
      assert.deepEqual([po.status, po.paid_date, po.bank_transaction_id], ['Zaplacena', PLATBA, pohyby[i].id]);
    }
    assert.ok(!vypsano.includes('odměně'), vypsano);
    assert.match(vypsano, new RegExp(`OB-${od.r}2: platba .* neodpovídá částce faktury`));
  });

  test('stejný symbol u odměny a u jiné faktury je nejednoznačný, nespáruje se žádná', async () => {
    const nase = await vyuctovani();
    const cizi = await od.faktura({ number: nase.vs });
    const pred = [await radek(nase.id), await radek(cizi.id)];
    const { vypsano, pohyby } = await naimportuj({ vs: nase.vs, castka: -800 });
    assert.equal(pohyby[0].faktura, null);
    assert.deepEqual([await radek(nase.id), await radek(cizi.id)], pred);
    assert.match(vypsano, /odpovídá více fakturám/);
  });
});
