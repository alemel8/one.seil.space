// Podmínky nad oslovením pletařky (src/pletarky-podminky.js): každá má podobu
// pro dotaz do databáze a pro řádek v JS a obě musí říkat totéž.
//
// Projdou se všechny kombinace stavu oslovení, stavu poptávky, „vybraná je
// jiná“ a stavu pletařky (i s nepotvrzenou adresou a zrušenou registrací),
// k tomu odeslaný a neodeslaný e-mail. Kombinace, které databáze nedovolí
// (dvě vybrané u jedné poptávky), se nezkouší. Dál která odpověď je nová,
// kterým řádkům pletařka rozumí jako svým a jestli dotaz čeká na odpověď.
//
// Databázová část jede v transakci, která se na konci vrátí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-podminky.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  UZAVRENE, LZE_ODPOVEDET, ciselneId, procNeniVeHre, jeVeHre, veHreSql, jinaVybranaSql, cekaDotazSql, maPlnyPristup,
  plnyPristupSql, viditelnaSql, jeRozhodnuto, rozhodnutoSql, jeZuzena, zuzenaSql, cekaNaDilnuSql, dotazOsloveniSql, novaOdpovedSql,
} from '../src/pletarky-podminky.js';
import { STAVY_OSLOVENI } from '../src/pletarky-rozeslani.js';
import { STAVY_POPTAVEK } from '../src/poptavky.js';
import { volbyDb, vTransakci, novyEshop } from './pomocnici/migrace-obchod.js';

const r = `podm${Date.now().toString(36)}`;
const STAVY = STAVY_OSLOVENI.map(([k]) => k);
const STAVY_POPTAVKY = STAVY_POPTAVEK.map(([k]) => k);
// Profil: spolupracuje, bez potvrzené adresy, nespolupracuje, zrušená registrace (záznam zůstal).
const PROFILY = Object.freeze({
  ano: { stav: 'spolupracuje', overen: true, smazan: false },
  neoverena: { stav: 'spolupracuje', overen: false, smazan: false },
  ne: { stav: 'nespolupracuje', overen: true, smazan: false },
  zrusena: { stav: 'nespolupracuje', overen: false, smazan: true },
});

// ── Bez databáze ───────────────────────────────────────────────

test('ve hře: podle vyjmenovaných případů', () => {
  const radek = (z = {}) => ({ stav: 'odeslano', stav_poptavky: 'domlouva_se', jina_vybrana: false, pletarka_stav: 'spolupracuje', profil_smazan_at: null, ...z });
  for (const stav of ['odeslano', 'nabidla', 'odmitla', 'vybrana']) assert.equal(jeVeHre(radek({ stav })), true, stav);
  for (const stav of ['chyba', 'nevybrana', 'zrusena']) assert.equal(procNeniVeHre(radek({ stav })), 'stav', stav);
  for (const stav of UZAVRENE) {
    assert.equal(procNeniVeHre(radek({ stav_poptavky: stav })), 'uzavrena', stav);
    assert.equal(procNeniVeHre(radek({ stav: 'vybrana', stav_poptavky: stav })), 'uzavrena', `vybraná, ${stav}`);
  }
  assert.equal(procNeniVeHre(radek({ jina_vybrana: true })), 'vybrana');
  assert.equal(procNeniVeHre(radek({ pletarka_stav: 'nespolupracuje' })), 'nespolupracuje');
  assert.equal(procNeniVeHre(radek({ profil_smazan_at: new Date() })), 'nespolupracuje');
  assert.equal(jeVeHre(radek({ stav: 'vybrana', pletarka_stav: 'nespolupracuje' })), true, 'vybraná zakázku dokončí');
  assert.equal(jeVeHre(radek({ stav: 'odmitla', pletarka_stav: 'nespolupracuje' })), false, 'odmítnutá, která už nespolupracuje');
});

test('id oslovení jen jako číslice', () => {
  assert.equal(ciselneId('42'), 42);
  assert.equal(ciselneId(42), 42);
  for (const ne of ['', '0', '-1', '1e3', ' 5', '5 ', '1.5', 'abc', null, undefined, {}, '1234567890123456']) assert.equal(ciselneId(ne), null, String(ne));
});

// ── Nad databází ───────────────────────────────────────────────

/** Základ pro kombinace: e-shop a po jedné pletařce s každým profilem, plus jedna navíc jako „jiná“. */
async function zaklad(tx, pripona) {
  const shopId = await novyEshop(tx, `${r}${pripona}`);
  const pletarky = {};
  for (const [klic, p] of Object.entries({ ...PROFILY, jina: PROFILY.ano })) {
    const kontakt = `${r}${pripona}${klic}`;
    await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
    await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
    pletarky[klic] = `${kontakt}p`;
    await tx`
      INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj, stav, email_overen_at, profil_smazan_at)
      VALUES (${pletarky[klic]}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha', ${p.stav},
              ${p.overen ? new Date() : null}, ${p.smazan ? new Date() : null})`;
  }
  return { shopId, pletarky };
}

test('všechny kombinace stavů: databáze a JS říkají totéž', volbyDb, () => vTransakci(async (tx) => {
  const { shopId, pletarky } = await zaklad(tx, 'a');
  const kombinace = [];
  for (const stav of STAVY) for (const stavPoptavky of STAVY_POPTAVKY) for (const jina of [false, true]) for (const profil of Object.keys(PROFILY)) for (const odeslano of [true, false]) {
    if (jina && stav === 'vybrana') continue;   // dvě vybrané databáze nedovolí
    kombinace.push({ stav, stavPoptavky, jina, profil, odeslano, id: `${r}k${kombinace.length}` });
  }
  assert.equal(kombinace.length, (STAVY.length * 2 - 1) * STAVY_POPTAVKY.length * Object.keys(PROFILY).length * 2);
  await tx`INSERT INTO poptavky ${tx(kombinace.map((k) => ({ id: k.id, cislo: `T${k.id}`, shop_id: shopId, stav: k.stavPoptavky })))}`;
  await tx`INSERT INTO poptavky_pletarky ${tx(kombinace.map((k) => ({
    poptavka_id: k.id, pletarka_id: pletarky[k.profil], stav: k.stav, odeslano_at: k.odeslano ? new Date() : null,
  })))}`;
  const jine = kombinace.filter((k) => k.jina);
  await tx`INSERT INTO poptavky_pletarky ${tx(jine.map((k) => ({ poptavka_id: k.id, pletarka_id: pletarky.jina, stav: 'vybrana', odeslano_at: new Date() })))}`;

  const radky = await tx`
    SELECT o.poptavka_id, o.stav, q.stav AS stav_poptavky, p.stav AS pletarka_stav, p.email_overen_at, p.profil_smazan_at, o.odeslano_at,
           ${jinaVybranaSql(tx)} AS jina_vybrana, ${veHreSql(tx)} AS ve_hre, ${plnyPristupSql(tx)} AS plny,
           ${viditelnaSql(tx, plnyPristupSql(tx))} AS viditelna, ${rozhodnutoSql(tx)} AS rozhodnuto, ${zuzenaSql(tx)} AS zuzena
      FROM poptavky_pletarky o
      JOIN poptavky q ON q.id = o.poptavka_id
      JOIN pletarky p ON p.id = o.pletarka_id
     WHERE q.shop_id = ${shopId} AND o.pletarka_id <> ${pletarky.jina}`;
  assert.equal(radky.length, kombinace.length);
  const podleId = new Map(kombinace.map((k) => [k.id, k]));
  const soucty = { veHre: 0, zuzena: 0, viditelna: 0 };
  for (const x of radky) {
    const k = podleId.get(x.poptavka_id);
    const popis = JSON.stringify(k);
    assert.equal(x.jina_vybrana, k.jina, popis);
    assert.equal(x.ve_hre, jeVeHre(x), `ve hře: ${popis}`);
    assert.equal(x.rozhodnuto, Boolean(jeRozhodnuto(x)), `rozhodnuto: ${popis}`);
    assert.equal(x.zuzena, Boolean(jeZuzena(x)), `zúžená: ${popis}`);
    const profil = { stav: x.pletarka_stav, email_overen_at: x.email_overen_at };
    assert.equal(x.plny, maPlnyPristup(profil), `plný přístup: ${popis}`);
    const viditelna = Boolean(x.odeslano_at) && (maPlnyPristup(profil) || (x.stav === 'vybrana' && !UZAVRENE.includes(x.stav_poptavky)));
    assert.equal(x.viditelna, viditelna, `viditelná: ${popis}`);
    // Co jde ve hře a není vybrané, na to jde i odpovědět; zúžené ve hře nikdy není.
    if (x.ve_hre && x.stav !== 'vybrana') assert.ok(LZE_ODPOVEDET.includes(x.stav), popis);
    if (x.ve_hre) assert.equal(x.zuzena, false, popis);
    soucty.veHre += x.ve_hre;
    soucty.zuzena += x.zuzena;
    soucty.viditelna += x.viditelna;
  }
  for (const [co, n] of Object.entries(soucty)) assert.ok(n > 0 && n < radky.length, `${co}: ${n} z ${radky.length}`);

  // Hodnota z maPlnyPristup() místo výrazu SQL dá totéž (tak ji používá seznam zakázek).
  const [{ n: plnych }] = await tx`
    SELECT COUNT(*)::int AS n FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id
     WHERE o.pletarka_id = ${pletarky.ano} AND ${viditelnaSql(tx, true)}`;
  assert.equal(plnych, radky.filter((x) => x.viditelna && podleId.get(x.poptavka_id).profil === 'ano').length);
}));

test('nová odpověď, vlastní a společné řádky a dotaz bez odpovědi', volbyDb, () => vTransakci(async (tx) => {
  const { shopId, pletarky } = await zaklad(tx, 'b');
  const cas = (min) => new Date(Date.UTC(2026, 11, 20, 10, min));
  const poptavka = `${r}n`;
  await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${poptavka}, ${`T${poptavka}`}, ${shopId})`;
  const osloveni = async (klic, sloupce) => (await tx`
    INSERT INTO poptavky_pletarky ${tx({ poptavka_id: poptavka, pletarka_id: pletarky[klic], ...sloupce })} RETURNING id`)[0].id;
  const dotaz = async (sloupce) => (await tx`
    INSERT INTO poptavky_otazky ${tx({ poptavka_id: poptavka, text: 'Dotaz', ...sloupce })} RETURNING id`)[0].id;
  const ano = await osloveni('ano', { stav: 'nabidla', odeslano_at: cas(0) });
  const pozde = await osloveni('neoverena', { stav: 'odeslano', odeslano_at: cas(30) });
  const odmitla = await osloveni('jina', { stav: 'odmitla', odeslano_at: cas(0) });

  const spolecne = await dotaz({ osloveni_id: null, odpoved: 'Ano', odpoved_at: cas(20) });
  const vlastni = await dotaz({ osloveni_id: ano, odpoved: 'Ano', odpoved_at: cas(20), spolecna_id: spolecne });
  const ceka = await dotaz({ osloveni_id: odmitla });

  const nove = async (id) => (await tx`
    SELECT t.id, ${novaOdpovedSql(tx)} AS nova
      FROM poptavky_pletarky o JOIN poptavky_otazky t ON ${dotazOsloveniSql(tx)}
     WHERE o.id = ${id} ORDER BY t.id`).map((x) => [x.id, x.nova]);
  const ukazane = (id, min) => tx`UPDATE poptavky_pletarky SET otazky_videno_at = ${min === null ? null : cas(min)} WHERE id = ${id}`;

  assert.deepEqual(await nove(ano), [[vlastni, true]], 'upřesnění z vlastního dotazu se neopakuje');
  assert.deepEqual(await nove(pozde), [[spolecne, false]], 'oslovená později ho dostala se zadáním');
  assert.deepEqual(await nove(odmitla), [[spolecne, false], [ceka, false]], 'odmítnuté cizí upřesnění nic nehlásí');
  await ukazane(ano, 19);
  assert.deepEqual(await nove(ano), [[vlastni, true]], 'odpověď je novější než poslední zobrazená');
  await ukazane(ano, 20);
  assert.deepEqual(await nove(ano), [[vlastni, false]], 'přesně tenhle čas už viděla');

  // Upřesnění po zadání: nové, dokud si ho nezobrazí. Odmítnuté ne, vlastní odpověď odmítnuté ano.
  const dalsi = await dotaz({ osloveni_id: null, odpoved: 'Ne', odpoved_at: cas(40) });
  assert.deepEqual(await nove(pozde), [[spolecne, false], [dalsi, true]]);
  await ukazane(pozde, 40);
  assert.deepEqual(await nove(pozde), [[spolecne, false], [dalsi, false]]);
  await tx`UPDATE poptavky_otazky SET odpoved = 'Ano', odpoved_at = ${cas(45)} WHERE id = ${ceka}`;
  assert.deepEqual(await nove(odmitla), [[spolecne, false], [ceka, true], [dalsi, false]]);

  // Oslovení bez odeslaného e-mailu (chyba) nemá od čeho počítat: nic není nové.
  await tx`UPDATE poptavky_pletarky SET odeslano_at = NULL, otazky_videno_at = NULL WHERE id = ${pozde}`;
  assert.deepEqual(await nove(pozde), [[spolecne, false], [dalsi, false]]);
}));

test('dotaz čeká na odpověď jen u oslovení ve hře', volbyDb, () => vTransakci(async (tx) => {
  const { shopId, pletarky } = await zaklad(tx, 'c');
  const pripady = [
    ['ceka', { stav: 'odeslano' }, {}, true],
    ['odmitla', { stav: 'odmitla' }, {}, true],
    ['odpovezeny', { stav: 'odeslano' }, { odpoved: 'Ano', odpoved_at: new Date() }, false],
    ['nevybrana', { stav: 'nevybrana' }, {}, false],
    ['bez dotazu', { stav: 'odeslano' }, null, false],
    ['společné', { stav: 'odeslano' }, { osloveni_id: null, odpoved: 'Ano', odpoved_at: new Date() }, false],
  ];
  for (const [i, [, oslovene, dotaz]] of pripady.entries()) {
    const id = `${r}c${i}`;
    await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${id}, ${`T${id}`}, ${shopId})`;
    const [o] = await tx`INSERT INTO poptavky_pletarky ${tx({ poptavka_id: id, pletarka_id: pletarky.ano, odeslano_at: new Date(), ...oslovene })} RETURNING id`;
    if (dotaz) await tx`INSERT INTO poptavky_otazky ${tx({ poptavka_id: id, osloveni_id: o.id, text: 'Dotaz', ...dotaz })}`;
  }
  const radky = await tx`
    SELECT p.id, ${cekaDotazSql(tx, tx`p.id`)} AS ceka FROM poptavky p WHERE p.shop_id = ${shopId} ORDER BY p.id`;
  assert.deepEqual(radky.map((x) => x.ceka), pripady.map(([, , , ocekavano]) => ocekavano));
  const naDilnu = await tx`
    SELECT ${cekaNaDilnuSql(tx)} AS ceka FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id
     WHERE q.shop_id = ${shopId} ORDER BY o.poptavka_id`;
  assert.deepEqual(naDilnu.map((x) => x.ceka), [true, true, false, true, false, false], 'bez ohledu na to, jestli je oslovení ve hře');

  await tx`UPDATE poptavky SET stav = 'hotova' WHERE shop_id = ${shopId}`;
  const [{ n }] = await tx`SELECT COUNT(*)::int AS n FROM poptavky p WHERE p.shop_id = ${shopId} AND ${cekaDotazSql(tx, tx`p.id`)}`;
  assert.equal(n, 0, 'uzavřená poptávka na nic nečeká');
}));
