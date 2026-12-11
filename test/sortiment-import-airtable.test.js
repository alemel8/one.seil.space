// Import sortimentu z Airtable (src/sortiment-import-airtable.js, migrace 075):
// plán z ukázkových záznamů bez databáze, pak zápis proti lokální testovací
// databázi: idempotence (i s jinak seřazenými klíči z jsonb), změna polí
// a pořadí, mazání, pojistky proti prázdné tabulce a hromadnému mazání,
// odmítnutí po přepnutí na One SEIL a při jiném schématu.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/sortiment-import-airtable.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { lokalniDatabaze, PRESKOCIT } from './pomocnici/server.js';
import { SCHEMATA, tabulkaSchematu } from '../src/sortiment.js';
import {
  ChybaImportu, MAX_SMAZANYCH_VZDY, zaznamZAirtable, planImportu, kanonicky, duvodyZastaveni, zapisImport,
} from '../src/sortiment-import-airtable.js';

const D = SCHEMATA.dilna;
const tab = (klic) => tabulkaSchematu(D, klic);

/** ID záznamu tvaru Airtable: rec + 14 znaků. */
const rid = (znak, n = 0) => `rec${znak}${String(n).padStart(13, '0')}`;

/** Záznam REST API Airtable s returnFieldsByFieldId: pole podle klíčů schématu → ID polí. */
function rec(tabulka, id, pole, createdTime = '2026-11-01T08:00:00.000Z') {
  const t = tab(tabulka);
  const fields = {};
  for (const [klic, v] of Object.entries(pole)) {
    const p = t.pole.find((x) => x.klic === klic);
    assert.ok(p?.airtable, `pole ${tabulka}.${klic} ve schématu`);
    fields[p.airtable] = v;
  }
  return { id, createdTime, fields };
}

/** Všechny tabulky schématu prázdné, přepsané těmi zadanými. */
const vsechny = (tabulky) => Object.fromEntries(D.tabulky.map((t) => [t.klic, tabulky[t.klic] ?? []]));

describe('záznam a plán bez databáze', () => {
  test('záznam: jen pole ze schématu, bez null, bez \\u0000, createdTime jako vytvořeno', () => {
    const t = tab('varianty');
    const r = rec('varianty', rid('V'), { sku: 'VH-1', nazev: 'Lofoty\u0000 7817', skladem: 0, ean: null });
    r.fields.fldNeniVeSchematu = 'x';
    const z = zaznamZAirtable(t, r, 7);
    assert.deepEqual(z, {
      id: rid('V'), tabulka: 'varianty', poradi: 7, vytvoreno: '2026-11-01T08:00:00.000Z',
      pole: { sku: 'VH-1', nazev: 'Lofoty 7817', skladem: 0 },
    });
  });

  test('záznam: ID jiného tvaru import zastaví', () => {
    for (const id of ['recKRATKE', 'rec_____________x', '', undefined]) {
      assert.throws(() => zaznamZAirtable(tab('varianty'), { id, fields: {} }, 1), ChybaImportu, String(id));
    }
  });

  test('plán: pořadí v každé tabulce od 1, počty, duplicitní SKU napříč tabulkami, chybějící vazby', () => {
    const plan = planImportu(D, vsechny({
      produkty: [rec('produkty', rid('P', 1), { nazev: 'Lofoty' })],
      varianty: [
        rec('varianty', rid('V', 1), { sku: 'VH-1', produkt: [rid('P', 1)] }),
        rec('varianty', rid('V', 2), { sku: ' vh-1 ', produkt: [rid('P', 9)] }),
        rec('varianty', rid('V', 3), { sku: 'VH-3', produkt: [rid('V', 1)] }),
      ],
      balicky: [rec('balicky', rid('B', 1), { sku: 'VH-3', nazev: 'Balíček' })],
    }));
    assert.deepEqual(plan.zaznamy.filter((z) => z.tabulka === 'varianty').map((z) => z.poradi), [1, 2, 3]);
    assert.equal(plan.zaznamy.find((z) => z.tabulka === 'balicky').poradi, 1);
    assert.equal(plan.pocty.varianty, 3);
    assert.equal(plan.pocty.znacky, 0);
    assert.deepEqual(plan.kontroly.duplicitniSku, [
      { sku: 'VH-1', zaznamy: [`varianty:${rid('V', 1)}`, `varianty:${rid('V', 2)}`] },
      { sku: 'VH-3', zaznamy: [`varianty:${rid('V', 3)}`, `balicky:${rid('B', 1)}`] },
    ]);
    assert.deepEqual(plan.kontroly.chybejiciOdkazy, [
      { id: rid('V', 2), pole: 'varianty.produkt', chybi: [rid('P', 9)] },
      { id: rid('V', 3), pole: 'varianty.produkt', chybi: [rid('V', 1)] },
    ], 'vazba na neexistující záznam i na záznam jiné tabulky');
  });

  test('plán: chybějící tabulka a dvakrát stejné ID import zastaví', () => {
    const bezTabulky = vsechny({});
    delete bezTabulky.kategorie;
    assert.throws(() => planImportu(D, bezTabulky), /kategorie/);
    const dvakrat = vsechny({
      produkty: [rec('produkty', rid('X'), {})],
      varianty: [rec('varianty', rid('X'), {})],
    });
    assert.throws(() => planImportu(D, dvakrat), /dvakrát/);
  });

  test('kanonický JSON nezávisí na pořadí klíčů, jen na hodnotách', () => {
    assert.equal(kanonicky({ b: 1, a: [{ y: 2, x: null }] }), kanonicky({ a: [{ x: null, y: 2 }], b: 1 }));
    assert.notEqual(kanonicky({ a: [1, 2] }), kanonicky({ a: [2, 1] }));
    assert.notEqual(kanonicky({ a: 1 }), kanonicky({ a: '1' }));
  });

  test('pojistky: prázdná tabulka a hromadné mazání zastaví, povolení je pustí', () => {
    const plan = { pocty: { varianty: 0, produkty: 400 } };
    const smazane = (n, tabulka) => Array.from({ length: n }, (_, i) => ({ id: rid('S', i), tabulka }));
    const prazdna = { ulozenoPodleTabulky: { varianty: 5 }, smazane: smazane(5, 'varianty') };
    assert.equal(duvodyZastaveni(plan, prazdna).length, 1, 'tabulka, ze které nepřišlo nic');
    assert.deepEqual(duvodyZastaveni(plan, prazdna, { povolitMazani: true }), []);

    const ulozeno = { produkty: 1000 };
    const plan2 = { pocty: { produkty: 950 } };
    assert.deepEqual(duvodyZastaveni(plan2, { ulozenoPodleTabulky: ulozeno, smazane: smazane(50, 'produkty') }), [], '5 % z 1000 smí');
    assert.equal(duvodyZastaveni(plan2, { ulozenoPodleTabulky: ulozeno, smazane: smazane(51, 'produkty') }).length, 1, 'víc než 5 %');
    const malo = { ulozenoPodleTabulky: { produkty: 30 }, smazane: smazane(MAX_SMAZANYCH_VZDY, 'produkty') };
    assert.deepEqual(duvodyZastaveni({ pocty: { produkty: 10 } }, malo), [], `u malé tabulky smí ${MAX_SMAZANYCH_VZDY}`);
    const vic = { ulozenoPodleTabulky: { produkty: 30 }, smazane: smazane(MAX_SMAZANYCH_VZDY + 1, 'produkty') };
    assert.equal(duvodyZastaveni({ pocty: { produkty: 9 } }, vic).length, 1);
  });
});

describe('zápis proti databázi', { skip: PRESKOCIT }, () => {
  let sql;
  const shopy = [];
  const r = crypto.randomBytes(4).toString('hex');

  async function novyShop(k) {
    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`sort-${k}-${r}`}, ${`Sortiment ${k} ${r}`}, 'https://sort.example.invalid', FALSE) RETURNING id`;
    shopy.push(s.id);
    return s.id;
  }
  const zapis = (shopId, plan, volby) => sql.begin((tx) => zapisImport(tx, shopId, 'dilna', plan, volby));
  const nastaveni = async (shopId) => (await sql`SELECT verze, import_at, zdroj FROM sortiment_eshopu WHERE shop_id = ${shopId}`)[0];
  const ulozene = (shopId) => sql`SELECT id, tabulka, pole, poradi, vytvoreno FROM sortiment_zaznamy WHERE shop_id = ${shopId} ORDER BY tabulka, poradi`;

  /** Dílna: 1 produkt, `n` variant (s vnořeným JSON jako u příloh Airtable), 1 balíček s položkou. */
  function data(n, uprava = (x) => x) {
    const fotky = [{ url: 'https://x.invalid/a.jpg', filename: 'a.jpg', thumbnails: { small: { url: 'https://x.invalid/s.jpg', width: 36, height: 36 } }, id: 'attAAAAAAAAAAAAAA' }];
    return uprava({
      produkty: [rec('produkty', rid('P', 1), { nazev: 'Lofoty', fotky, zakladniCena: 189, zobrazeno: true })],
      varianty: Array.from({ length: n }, (_, i) =>
        rec('varianty', rid('V', i + 1), { sku: `VH-T${i + 1}`, produkt: [rid('P', 1)], skladem: i, cena: 189.5 }, `2026-10-${String((i % 28) + 1).padStart(2, '0')}T10:00:00.000Z`)),
      balicky: [rec('balicky', rid('B', 1), { nazev: 'Začínáme', sku: 'DV-B1' })],
      polozkyBalicku: [rec('polozkyBalicku', rid('Q', 1), { balicek: [rid('B', 1)], varianta: [rid('V', 1)], mnozstvi: 2 })],
    });
  }
  const plan = (n, uprava) => planImportu(D, vsechny(data(n, uprava)));

  before(() => { sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} }); });
  after(async () => {
    if (!sql) return;
    if (shopy.length) await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('první import založí vše, druhý beze změny nic nezapíše ani nezvýší verzi', async () => {
    const shopId = await novyShop('a');
    const prvni = await zapis(shopId, plan(30));
    assert.deepEqual(prvni.souhrn, { nove: 33, zmenene: 0, smazane: 0, bezeZmeny: 0 });
    assert.equal(prvni.zmena, true);
    const s1 = await nastaveni(shopId);
    assert.deepEqual([Number(s1.verze), s1.zdroj], [2, 'airtable']);
    const radky = await ulozene(shopId);
    assert.equal(radky.length, 33);
    const v7 = radky.find((x) => x.id === rid('V', 7));
    assert.deepEqual(v7.pole, { sku: 'VH-T7', produkt: [rid('P', 1)], skladem: 6, cena: 189.5 });
    assert.equal(v7.vytvoreno.toISOString(), '2026-10-07T10:00:00.000Z', 'vytvořeno z createdTime');
    assert.equal(radky.find((x) => x.id === rid('P', 1)).pole.fotky[0].thumbnails.small.width, 36);

    const druhy = await zapis(shopId, plan(30));
    assert.deepEqual(druhy.souhrn, { nove: 0, zmenene: 0, smazane: 0, bezeZmeny: 33 }, 'jsonb vrací klíče jinak seřazené, porovnání to nesmí brát jako změnu');
    assert.equal(druhy.zmena, false);
    const s2 = await nastaveni(shopId);
    assert.equal(Number(s2.verze), 2, 'verze beze změny');
    assert.ok(s2.import_at >= s1.import_at, 'čas importu se posune i bez změny');
    const udalosti = await sql`SELECT druh, text, detail FROM sortiment_udalosti WHERE shop_id = ${shopId} ORDER BY id`;
    assert.deepEqual(udalosti.map((u) => u.druh), ['import', 'import']);
    assert.match(udalosti[0].text, /nových 33, změněných 0, smazaných 0/);
    assert.equal(udalosti[1].detail.bezeZmeny, 33);
  });

  test('změna polí, pořadí a smazání: přepíše jen změněné, smaže chybějící, verze +1', async () => {
    const shopId = await novyShop('b');
    await zapis(shopId, plan(30));
    const zmena = plan(30, (d) => {
      d.varianty = d.varianty.filter((x) => x.id !== rid('V', 30));
      const [prvni, druha] = d.varianty;
      d.varianty.splice(0, 2, druha, prvni);
      const v5 = d.varianty.find((x) => x.id === rid('V', 5));
      v5.fields[tab('varianty').pole.find((p) => p.klic === 'skladem').airtable] = 99;
      delete v5.fields[tab('varianty').pole.find((p) => p.klic === 'cena').airtable];
      return d;
    });
    const vysledek = await zapis(shopId, zmena);
    assert.deepEqual(vysledek.souhrn, { nove: 0, zmenene: 3, smazane: 1, bezeZmeny: 29 });
    const pole = Object.fromEntries(vysledek.rozdil.zmenene.map((z) => [z.zaznam.id, z.pole]));
    assert.deepEqual(pole[rid('V', 5)], ['skladem', 'cena']);
    assert.deepEqual(pole[rid('V', 1)], ['(pořadí)']);
    assert.deepEqual(pole[rid('V', 2)], ['(pořadí)']);
    const radky = await ulozene(shopId);
    assert.equal(radky.some((x) => x.id === rid('V', 30)), false, 'smazaný v Airtable zmizí');
    assert.deepEqual(radky.find((x) => x.id === rid('V', 5)).pole, { sku: 'VH-T5', produkt: [rid('P', 1)], skladem: 99 }, 'pole, které v Airtable zmizelo, zmizí');
    assert.deepEqual(radky.filter((x) => x.tabulka === 'varianty').slice(0, 2).map((x) => x.id), [rid('V', 2), rid('V', 1)]);
    assert.equal(Number((await nastaveni(shopId)).verze), 3);
  });

  test('pole, která vede jen One SEIL (partnerská sleva), zrcadlení nesmaže ani nebere jako změnu', async () => {
    assert.deepEqual(plan(1).jenOneSeil, { produkty: ['slevaDodavatele'] });
    const shopId = await novyShop('s');
    await zapis(shopId, plan(30));
    await sql`UPDATE sortiment_zaznamy SET pole = pole || '{"slevaDodavatele": 20}'::jsonb WHERE shop_id = ${shopId} AND id = ${rid('P', 1)}`;
    const beze = await zapis(shopId, plan(30));
    assert.deepEqual(beze.souhrn, { nove: 0, zmenene: 0, smazane: 0, bezeZmeny: 33 });
    const prejmenovany = plan(30, (d) => {
      d.produkty[0].fields[tab('produkty').pole.find((p) => p.klic === 'nazev').airtable] = 'Lofoty nové';
      return d;
    });
    const zmena = await zapis(shopId, prejmenovany);
    assert.deepEqual(zmena.rozdil.zmenene.map((z) => z.pole), [['nazev']]);
    const p1 = (await ulozene(shopId)).find((x) => x.id === rid('P', 1));
    assert.deepEqual([p1.pole.nazev, p1.pole.slevaDodavatele], ['Lofoty nové', 20]);
  });

  test('pojistky: prázdná tabulka a hromadné mazání nezapíšou nic, s povolením projdou', async () => {
    const shopId = await novyShop('c');
    await zapis(shopId, plan(30));
    const bezVariant = plan(30, (d) => ({ ...d, varianty: [], polozkyBalicku: [] }));
    await assert.rejects(zapis(shopId, bezVariant), (e) => e instanceof ChybaImportu && /nevrátil z tabulky varianty nic/.test(e.message));
    const ubyde = plan(30, (d) => ({ ...d, varianty: d.varianty.slice(0, 30 - MAX_SMAZANYCH_VZDY - 1) }));
    await assert.rejects(zapis(shopId, ubyde), /Smazalo by se 21 z 30 záznamů tabulky varianty/);
    assert.equal((await ulozene(shopId)).length, 33, 'nic se nezapsalo');
    assert.equal(Number((await nastaveni(shopId)).verze), 2);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM sortiment_udalosti WHERE shop_id = ${shopId}`;
    assert.equal(n, 1, 'zastavený import nezapíše ani událost');

    const povoleno = await zapis(shopId, ubyde, { povolitMazani: true });
    assert.equal(povoleno.souhrn.smazane, 21);
    assert.equal((await ulozene(shopId)).length, 12);
  });

  test('po přepnutí na One SEIL a s jiným schématem import odmítne', async () => {
    const shopId = await novyShop('d');
    await zapis(shopId, plan(2));
    await assert.rejects(sql.begin((tx) => zapisImport(tx, shopId, 'toneracek', plan(2))), /schématu dilna, ne toneracek/);
    await sql`UPDATE sortiment_eshopu SET zdroj = 'one-seil', prepnuto_at = NOW() WHERE shop_id = ${shopId}`;
    await assert.rejects(zapis(shopId, plan(3)), (e) => e instanceof ChybaImportu && /One SEIL/.test(e.message));
    assert.equal((await ulozene(shopId)).length, 5, 'po přepnutí se nic nepřepíše');
  });
});
