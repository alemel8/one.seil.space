// Migrace 074 (slevové kódy e-shopů) poběží při startu nad živou databází,
// na které visí Toneráček a Dílna. Hlídá se tu, co z ní dělá bezpečnou změnu:
//
//  - lock_timeout nejvýš 2 s jako první příkaz;
//  - jen nové tabulky a index na nich, do existujících se nesahá (hlavně
//    ne do shop_orders: /api/toneracek vrací objednávky jako SELECT o.*);
//    jediný zápis mimo ně: práva na Slevové kódy převzatá z Nastavení obchodu;
//  - cizí klíče jen na shops, users a nové tabulky (žádný na objednávky);
//  - CHECKy tvaru kódu, procenta a platnosti, kód unikátní v e-shopu.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/migrace-074.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prikazySql, lockTimeoutMs, noveTabulky, odkazy, volbyDb, vTransakci, pokus, novyEshop } from './pomocnici/migrace-obchod.js';
import { VZOR_KODU } from '../src/slevove-kody.js';

const OBSAH = readFileSync(new URL('../migrations/074_slevove_kody.sql', import.meta.url), 'utf8');
const PRIKAZY = prikazySql(OBSAH);
const NOVE = noveTabulky(PRIKAZY);

test('lock_timeout nejvýš 2 s jako první příkaz', () => {
  const ms = lockTimeoutMs(PRIKAZY[0]);
  assert.ok(ms > 0 && ms <= 2000, `první příkaz nastavuje lock_timeout, ne: ${PRIKAZY[0].slice(0, 80)}`);
});

test('zakládá právě tabulku kódů a tabulku objednávek s kódem', () => {
  assert.deepEqual(NOVE, ['slevove_kody', 'slevove_kody_objednavky']);
});

const PRAVA = /^INSERT INTO user_access \(user_id, access_key, allowed, updated_at\)\s+SELECT user_id, 'obchod\.slevy', allowed, NOW\(\)\s+FROM user_access\s+WHERE access_key = 'obchod\.nastaveni'\s+ON CONFLICT \(user_id, access_key\) DO NOTHING$/;

test('jen přidávající příkazy: nové tabulky, index na nich, komentáře a práva', () => {
  const prava = PRIKAZY.filter((p) => /^INSERT\b/i.test(p));
  assert.equal(prava.length, 1, 'jediný INSERT');
  assert.match(prava[0], PRAVA, 'práva převzatá z Nastavení obchodu, nic se nepřepíše');
  PRIKAZY.slice(1).filter((p) => !prava.includes(p)).forEach((p) => {
    const index = p.match(/^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+ ON (\w+) /i);
    const komentar = p.match(/^COMMENT ON TABLE (\w+) IS /i);
    const povoleny = /^CREATE TABLE IF NOT EXISTS \w+ \(/i.test(p)
      || (index && NOVE.includes(index[2]))
      || (komentar && NOVE.includes(komentar[1]));
    assert.ok(povoleny, `nečekaný příkaz: ${p.slice(0, 140)}`);
    assert.doesNotMatch(p, /\b(ALTER|LOCK|DROP|TRUNCATE|UPDATE|DELETE FROM|RENAME|INSERT)\b/i, `nic se nemění ani nemaže: ${p.slice(0, 100)}`);
  });
  for (const p of PRIKAZY.filter((x) => !/^COMMENT ON /i.test(x))) assert.doesNotMatch(p, /shop_orders/, 'shop_orders se nemění');
});

test('cizí klíče jen na shops, users a nové tabulky', () => {
  for (const p of PRIKAZY) {
    for (const cil of odkazy(p)) {
      assert.ok(['shops', 'users', ...NOVE].includes(cil), `nečekaný cizí klíč na ${cil}`);
    }
  }
});

test('CHECK tvaru kódu je týž jako VZOR_KODU v src/slevove-kody.js', () => {
  const check = OBSAH.match(/kod\s+TEXT NOT NULL CHECK \(kod ~ '([^']+)'\)/);
  assert.ok(check, 'CHECK kódu nenalezen');
  assert.equal(check[1], VZOR_KODU.source);
});

test('databáze: CHECKy, unikátnost a mazání', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const a = await novyEshop(tx, 'sk74a');
    const b = await novyEshop(tx, 'sk74b');
    const kod = (shop, k, zmeny = {}, q = tx) => q`
      INSERT INTO slevove_kody (shop_id, kod, procent, platnost_od, platnost_do)
      VALUES (${shop}, ${k}, ${zmeny.procent ?? 5}, ${zmeny.od ?? '2026-12-10'}::date, ${zmeny.do ?? '2027-01-31'}::date)
      RETURNING id`;

    const [k1] = await kod(a, 'VLNENKA5');
    await kod(b, 'VLNENKA5');
    assert.equal(await pokus(tx, (sp) => kod(a, 'VLNENKA5', {}, sp)), '23505', 'kód je v e-shopu jen jednou');
    for (const spatny of ['vlnenka5', 'ABC', 'AB CD', '-ABCD', 'ABCD-', 'ÁBCD', 'A'.repeat(31)]) {
      assert.equal(await pokus(tx, (sp) => kod(a, spatny, {}, sp)), '23514', spatny);
    }
    assert.equal(await pokus(tx, (sp) => kod(a, 'NULA', { procent: 0 }, sp)), '23514');
    assert.equal(await pokus(tx, (sp) => kod(a, 'PADESATJEDNA', { procent: 51 }, sp)), '23514');
    assert.equal(await pokus(tx, (sp) => kod(a, 'NAOPAK', { od: '2027-01-01', do: '2026-12-31' }, sp)), '23514');
    await kod(a, 'JEDENDEN', { od: '2027-01-01', do: '2027-01-01' });

    await tx`INSERT INTO slevove_kody_objednavky (order_id, slevovy_kod_id) VALUES ('obj-74', ${k1.id})`;
    assert.equal(await pokus(tx, (sp) => sp`INSERT INTO slevove_kody_objednavky (order_id, slevovy_kod_id) VALUES ('obj-74', ${k1.id})`), '23505', 'objednávka má nejvýš jeden kód');
    await tx`DELETE FROM shops WHERE id = ${a}`;
    const [{ n }] = await tx`SELECT count(*)::int AS n FROM slevove_kody_objednavky WHERE order_id = 'obj-74'`;
    assert.equal(n, 0, 'smazání e-shopu vezme jeho kódy i jejich použití');
  });
});
