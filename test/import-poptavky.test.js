// Převzetí poptávek z Airtable (src/poptavky-import.js) proti lokální
// testovací databázi, s vymyšlenými záznamy místo Airtable: nanečisto nic
// nezapíše, uložení založí poptávky i s přílohou beze změny, opakovaný běh
// nic nezdvojí, ověření najde rozdíl v údajích i v souboru a záznam
// s nestaženou přílohou nevznikne. Server ani síť nepotřebuje.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/<testovací DB> node --test test/import-poptavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { POLE } from '../src/airtable-map.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { importujPoptavky, overPoptavky } from '../src/poptavky-import.js';

const P = POLE.poptavka;
const N = POLE.polozkaNabidky;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('převzetí poptávek z Airtable', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const recId = (n) => `rec${r}${String(n).padStart(6, '0')}`.slice(0, 17).padEnd(17, '0');
  const SVETR = recId(1);
  const PONOZKY = recId(2);
  const BEZ_KONTAKTU = recId(3);
  const obrazek = Buffer.concat([PNG, crypto.randomBytes(16)]); // jedinečný obsah: najde se na disku
  let sql; let shop;
  const vypis = [];
  const log = (radek) => vypis.push(radek);

  const zaznamy = () => [
    { id: SVETR, createdTime: '2026-12-01T09:15:00.000Z', fields: {
      [P.nazev]: `Svetr: Jana ${r}`, [P.stav]: 'Domlouvá se', [P.jmeno]: `Jana ${r}`, [P.email]: `jana-${r}@example.invalid`,
      [P.druh]: 'Svetr', [P.velikost]: 'M', [P.poznamka]: 'Copánky', [P.pletarka]: ['recPletarka00001'], [P.cenaUpleteni]: 2500,
      [P.platnostDo]: '2026-12-20', [P.poznamkaObsluhy]: 'Volat večer', [P.smazatPo]: '2027-12-01',
      [P.predloha]: [{ id: `att${r}predl`, url: 'https://example.invalid/a', filename: 'predloha.png', size: obrazek.length, type: 'image/png' }],
    } },
    { id: PONOZKY, createdTime: '2026-11-30T08:00:00.000Z', fields: {
      [P.nazev]: `Ponožky: Petr ${r}`, [P.stav]: 'Nová', [P.jmeno]: `Petr ${r}`, [P.email]: `petr-${r}@example.invalid`, [P.telefon]: '777000111',
    } },
    { id: BEZ_KONTAKTU, createdTime: '2026-12-02T08:00:00.000Z', fields: { [P.nazev]: `Bez kontaktu ${r}`, [P.stav]: 'Nová' } },
  ];
  const polozky = () => [{ id: recId(10), fields: {
    [N.poptavka]: [SVETR], [N.nazev]: 'Merino šedá', [N.varianta]: ['recVarianta00001'], [N.pocet]: 6, [N.cenaZaKus]: 189,
    [N.vytvoreno]: '2026-12-01T09:16:00.000Z',
  } }];

  const stazeno = [];
  let stahovaniSelze = false;
  const zdroj = {
    async* poptavky() { yield* zaznamy(); },
    async* polozky() { yield* polozky(); },
    jmenaPletarek: async (ids) => new Map(ids.map(id => [id, 'Marie Pletařka'])),
    skuVariant: async (ids) => new Map(ids.map(id => [id, 'MER-1'])),
    stahni: async (priloha, recordId) => {
      stazeno.push([priloha.airtableId, recordId]);
      if (stahovaniSelze) throw new Error('odkaz propadl');
      return obrazek;
    },
  };
  const poptavka = async (airtableId) => (await sql`SELECT * FROM poptavky WHERE airtable_id = ${airtableId}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES (${`test-import-${r}`}, ${`Import ${r}`}, 'https://example.invalid', TRUE)
      RETURNING id`;
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`SELECT a.path FROM attachments a JOIN poptavky p ON p.id = a.poptavka_id WHERE p.shop_id = ${shop.id}`;
    await sql`DELETE FROM poptavky WHERE shop_id = ${shop.id}`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    await sql.end();
  });

  test('nanečisto: vypíše, co vznikne, nic nestáhne ani nezapíše, údaje zákazníka do výpisu nejdou', async () => {
    vypis.length = 0;
    const v = await importujPoptavky(sql, zdroj, { shopId: shop.id, vypis: log });
    assert.deepEqual(v, { celkem: 3, novych: 2, preskoceno: 0, chyb: 1 });
    assert.equal(stazeno.length, 0);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE shop_id = ${shop.id}`)[0].n, 0);
    const text = vypis.join('\n');
    assert.ok(text.includes(SVETR) && text.includes(PONOZKY) && text.includes(`${BEZ_KONTAKTU}: nemá e-mail ani telefon`));
    assert.ok(!text.includes('@example.invalid') && !text.includes(`Jana ${r}`) && !text.includes('777000111'), 'bez jmen, e-mailů a telefonů');
    assert.ok(text.indexOf(PONOZKY) < text.indexOf(SVETR), 'od nejstarší');
  });

  test('nestažená příloha: poptávka nevznikne, ostatní ano', async () => {
    stahovaniSelze = true;
    vypis.length = 0;
    const v = await importujPoptavky(sql, zdroj, { shopId: shop.id, ulozit: true, vypis: log });
    stahovaniSelze = false;
    assert.deepEqual(v, { celkem: 3, novych: 1, preskoceno: 0, chyb: 2 });
    assert.equal(await poptavka(SVETR), undefined, 'bez přílohy se nezaloží, další běh ji zkusí znovu');
    assert.ok(await poptavka(PONOZKY));
    assert.ok(vypis.some(x => x.includes(SVETR) && x.includes('nepodařilo stáhnout')));
  });

  test('uložení: všechna pole, řádky, příloha beze změny, historie, bez dalšího čísla při opakování', async () => {
    vypis.length = 0;
    const v = await importujPoptavky(sql, zdroj, { shopId: shop.id, ulozit: true, vypis: log });
    assert.deepEqual(v, { celkem: 3, novych: 1, preskoceno: 1, chyb: 1 });

    const p = await poptavka(SVETR);
    assert.deepEqual(
      [p.shop_id, p.zdroj, p.typ, p.nazev, p.stav, p.jmeno, p.email, p.telefon, p.jazyk, p.zprava, p.zhotovitel, p.poznamka_obsluhy],
      [shop.id, 'eshop', 'Upletení', `Svetr: Jana ${r}`, 'domlouva_se', `Jana ${r}`, `jana-${r}@example.invalid`, '', 'cs', 'Copánky', 'Marie Pletařka', 'Volat večer']);
    assert.equal(p.prijato_at.toISOString(), '2026-12-01T09:15:00.000Z');
    assert.equal(p.smazat_po.toISOString().slice(0, 10), '2027-12-01', 'lhůta z Airtable beze změny');
    assert.equal(p.nabidka_plati_do.toISOString().slice(0, 10), '2026-12-20');
    assert.deepEqual(p.udaje.map(u => u.klic), ['druh', 'velikost']);
    const radky = await sql`SELECT sku, nazev, pocet, cena_za_kus FROM poptavky_polozky WHERE poptavka_id = ${p.id} ORDER BY poradi`;
    assert.deepEqual(radky.map(x => [x.sku, x.nazev, x.pocet, x.cena_za_kus]), [['', 'Upletení', 1, 2500], ['MER-1', 'Merino šedá', 6, 189]]);
    const [priloha] = await sql`SELECT path, original_name, mime, size, airtable_id FROM attachments WHERE poptavka_id = ${p.id}`;
    assert.deepEqual([priloha.original_name, priloha.mime, priloha.size, priloha.airtable_id], ['predloha.png', 'image/png', obrazek.length, `att${r}predl`]);
    assert.ok(readFileSync(path.join(MEDIA_DIR, priloha.path)).equals(obrazek), 'soubor beze změny');
    const udalosti = await sql`SELECT druh, text FROM poptavky_udalosti WHERE poptavka_id = ${p.id} ORDER BY id`;
    assert.equal(udalosti[0].text, `Poptávka převzata z Airtable (${SVETR})`);

    const lhuta = (await poptavka(PONOZKY)).smazat_po.toISOString().slice(0, 10);
    assert.equal(lhuta, '2027-11-30', 'bez lhůty v Airtable rok od přijetí podle e-shopu');

    vypis.length = 0;
    const znovu = await importujPoptavky(sql, zdroj, { shopId: shop.id, ulozit: true, vypis: log });
    assert.deepEqual(znovu, { celkem: 3, novych: 0, preskoceno: 2, chyb: 1 });
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE shop_id = ${shop.id}`)[0].n, 2);
    assert.ok(vypis.some(x => x.includes(`${SVETR} už je v One SEIL jako ${p.cislo}`)));
  });

  test('ověření: převzaté sedí, změněný údaj i soubor se pozná, smazat jde jen to, co sedí', async () => {
    vypis.length = 0;
    let v = await overPoptavky(sql, zdroj, { shopId: shop.id, vypis: log });
    assert.deepEqual([v.sedi.sort(), v.lisi, v.chybi], [[SVETR, PONOZKY].sort(), [], [BEZ_KONTAKTU]]);
    assert.ok(vypis.some(x => x.startsWith(`  ✓ ${SVETR}`) && x.includes(`${obrazek.length} B`)));

    await sql`UPDATE poptavky SET telefon = '603000000', stav = 'hotova' WHERE airtable_id = ${PONOZKY}`;
    const [priloha] = await sql`SELECT a.path FROM attachments a JOIN poptavky p ON p.id = a.poptavka_id WHERE p.airtable_id = ${SVETR}`;
    const soubor = path.join(MEDIA_DIR, priloha.path);
    writeFileSync(soubor, Buffer.concat([obrazek, Buffer.from('x')]));
    v = await overPoptavky(sql, zdroj, { shopId: shop.id, vypis: log });
    assert.deepEqual(v.sedi, []);
    assert.deepEqual(v.lisi.find(x => x.airtableId === PONOZKY).pole, ['telefon', 'stav']);
    assert.deepEqual(v.lisi.find(x => x.airtableId === SVETR).pole, [`priloha att${r}predl`]);

    unlinkSync(soubor);
    v = await overPoptavky(sql, zdroj, { shopId: shop.id, vypis: log });
    assert.deepEqual(v.lisi.find(x => x.airtableId === SVETR).pole, [`priloha att${r}predl`], 'chybějící soubor je rozdíl, ne pád');
    writeFileSync(soubor, obrazek);
  });
});
