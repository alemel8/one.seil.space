// Import faktur z POHODY (scripts/import-faktury-xlsx.js) a faktury u odměn
// pletařek: POHODA smí faktuře přepsat číslo, ale ne částku, a vyúčtování, které
// vystavil One SEIL, ani nic jiného než předkontaci a členění DPH. Číslo dokladu
// proto drží odměna sama (pletarky_odmeny.cislo). Ostatní faktury jako dřív.
//
// Spouští skutečný skript ve vlastním procesu nad místní databází. Skript čte
// složku import/ vedle sebe, proto běží z dočasné složky; párování všech faktur
// s firmami v CRM je tam vynechané, sahalo by na data ostatních testů.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/odmena-import-pohoda.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { ICO, NOW, S_VYUCTOVANIM, den, odmenyKTestu } from './pomocnici/odmeny.js';
import { najdiPrijatouKPlatbe } from '../src/banka.js';
import { priraditFakturu, uzVyplaceno, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';

const STROM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const spust = promisify(execFile);

/** Nejmenší sešit, jaký import přečte: ZIP bez komprese s jedním listem. První řádek jsou názvy sloupců. */
function sesit(radky) {
  const hlavicky = [...new Set(radky.flatMap(Object.keys))];
  const bunka = (v) => (v === undefined || v === '' ? '<c></c>'
    : typeof v === 'number' ? `<c><v>${v}</v></c>`
      : typeof v === 'boolean' ? `<c t="b"><v>${v ? 1 : 0}</v></c>` : `<c t="inlineStr"><is><t>${v}</t></is></c>`);
  const list = [hlavicky, ...radky.map((r) => hlavicky.map((h) => r[h]))].map((r) => `<row>${r.map(bunka).join('')}</row>`).join('');
  const data = Buffer.from(`<worksheet><sheetData>${list}</sheetData></worksheet>`);
  const nazev = Buffer.from('xl/worksheets/sheet1.xml');
  const mistni = Buffer.alloc(30);
  mistni.writeUInt32LE(0x04034b50, 0);
  mistni.writeUInt32LE(data.length, 18); mistni.writeUInt32LE(data.length, 22); mistni.writeUInt16LE(nazev.length, 26);
  const hlavni = Buffer.alloc(46);
  hlavni.writeUInt32LE(0x02014b50, 0);
  hlavni.writeUInt32LE(data.length, 20); hlavni.writeUInt32LE(data.length, 24); hlavni.writeUInt16LE(nazev.length, 28);
  const konec = Buffer.alloc(22);
  konec.writeUInt32LE(0x06054b50, 0);
  konec.writeUInt16LE(1, 8); konec.writeUInt16LE(1, 10);
  konec.writeUInt32LE(46 + nazev.length, 12); konec.writeUInt32LE(30 + nazev.length + data.length, 16);
  return Buffer.concat([mistni, nazev, data, hlavni, nazev, konec]);
}

describe('import z POHODY a odměny', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let slozka;
  let cisloPohody = 0;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    slozka = await mkdtemp(path.join(os.tmpdir(), 'import-odmen-'));
    for (const s of ['scripts', 'src', 'import']) await mkdir(path.join(slozka, s));
    await writeFile(path.join(slozka, 'package.json'), '{"type":"module"}');
    await symlink(path.join(STROM, 'node_modules'), path.join(slozka, 'node_modules'));
    await symlink(path.join(STROM, 'scripts/lib'), path.join(slozka, 'scripts/lib'));
    for (const s of ['scripts/import-faktury-xlsx.js', 'src/doklad-odmeny.js']) await copyFile(path.join(STROM, s), path.join(slozka, s));
    await writeFile(path.join(slozka, 'src/parovani-faktur.js'), 'export const sparujFaktury = async () => ({ celkem: 0, podleIco: 0, podleDic: 0 });\n');
    await writeFile(path.join(slozka, 'src/udaje-dodavatele.js'), 'export const propisUdaje = async () => [];\n');
    await writeFile(path.join(slozka, 'import/FAvyd.xlsx'), sesit([{ Číslo: '' }]));
  });
  after(async () => {
    if (!sql) return;
    await od?.uklid();
    await sql.end();
    if (slozka) await rm(slozka, { recursive: true, force: true });
  });

  /** Naimportuje řádky přijatých faktur a vrátí, co skript vypsal. */
  async function naimportuj(radky, ...prepinace) {
    await writeFile(path.join(slozka, 'import/FApri.xlsx'), sesit(radky));
    const { stdout, stderr } = await spust(process.execPath, [path.join(slozka, 'scripts/import-faktury-xlsx.js'), ...prepinace], {
      env: { PATH: process.env.PATH, DATABASE_URL: lokalniDatabaze(), DATABASE_SSL: '' },
    });
    assert.equal(stderr, '');
    return stdout;
  }
  /** Doklad, jak ho má POHODA, když ho tam někdo přepsal jinak: jiné jméno, dny, částka i stav. */
  const vPohode = (data = {}) => ({
    Číslo: `27PF${od.r}${String(++cisloPohody).padStart(3, '0')}`, Doklad: '', Varsym: '', Firma: 'Drahomira Smyslena', IČ: ICO, DIČ: 'CZ27082440',
    Ulice: 'Jinde 1', PSČ: '11111', Obec: 'Jinde', Datum: den(-10), Splatno: den(60), Likv: '', 'Kč 0': 650, Celkem: 650, 'K likvidaci': 650,
    Text: 'Pletení čepice', Předkontace: '5Oo', ČlDPH: 'PN', ...data,
  });
  const radek = async (id) => (await sql`SELECT to_jsonb(d) AS r FROM accounting_invoices d WHERE id = ${id}`)[0].r;
  /** Které sloupce se od `pred` změnily (mimo čas úpravy) a na co. */
  const zmeneno = async (id, pred) => Object.fromEntries(Object.entries(await radek(id))
    .filter(([k, v]) => k !== 'modified_at' && JSON.stringify(v) !== JSON.stringify(pred[k])));
  /** Vystavené tady i založené importem. */
  const kolikFaktur = async () => (await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE shop_id = ${shop.id} OR number LIKE ${`27P_${od.r}%`}`)[0].n;

  async function vyuctovani() {
    const x = await od.zakazka(shop, S_VYUCTOVANIM);
    const v = await od.schval(x);
    const o = await od.odmena(v.id);
    return { odmena: v.id, id: o.invoice_id, cislo: o.cislo };
  }
  async function vlastniFaktura(sloupce) {
    const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
    const f = await od.faktura(sloupce);
    const v = await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW });
    assert.equal(v.ok, true, JSON.stringify(v));
    return { odmena: v.id, id: f.id };
  }

  test('vyúčtování: POHODA přepíše jen číslo, předkontaci a členění DPH, ať má cokoli jiného', async () => {
    const { odmena, id, cislo } = await vyuctovani();
    const pred = await radek(id);
    const pocet = await kolikFaktur();
    const radekPohody = vPohode({ Doklad: cislo, Celkem: 800, 'Kč 0': 800, 'K likvidaci': 0, Likv: den(3), Splatno: den(50) });
    const vypis = await naimportuj([radekPohody], '--sync-status');
    const zmeny = { number: radekPohody.Číslo, pohoda_predkontace: '5Oo', pohoda_cleneni_dph: 'PN', pohoda_v_evidenci: true };
    assert.deepEqual(await zmeneno(id, pred), zmeny);
    assert.equal((await od.odmena(odmena)).cislo, cislo, 'číslo dokladu drží odměna');
    assert.match(vypis, new RegExp(`${radekPohody.Číslo}: patří k odměně pletařky, v POHODĚ "Zaplacena", tady "Nezaplacena" – ponecháno`));
    // Příště už se najde podle čísla POHODY a zase se nezmění, ani druhá nevznikne.
    await naimportuj([{ ...radekPohody, Celkem: 1, 'Kč 0': 1 }], '--sync-status');
    assert.deepEqual(await zmeneno(id, pred), zmeny);
    assert.equal(await kolikFaktur(), pocet);
  });

  test('vyúčtování má v POHODĚ jinou částku: propojí se a rozdíl se vypíše, se stejnou nic', async () => {
    const { id, cislo } = await vyuctovani();
    const pred = await radek(id);
    const jinak = vPohode({ Doklad: cislo, Datum: pred.issue_date });
    // Dokud to v POHODĚ nikdo neopraví, řekne to i každý další import.
    for (const beh of ['propojeno 1', 'propojeno 0']) {
      const vypis = await naimportuj([jinak]);
      assert.ok(vypis.includes(beh), vypis);
      assert.ok(vypis.includes(`! ${jinak.Číslo}: patří k odměně pletařky, tady 800 Kč, v POHODĚ 650 Kč. Opravte částku v POHODĚ.`), vypis);
    }
    assert.deepEqual([(await radek(id)).total_amount, (await radek(id)).number], [800, jinak.Číslo]);
    const stejne = await vyuctovani();
    const bez = await naimportuj([vPohode({ Doklad: stejne.cislo, Celkem: 800, 'Kč 0': 800 })]);
    assert.ok(bez.includes('propojeno 1') && !bez.includes('Opravte částku'), bez);
  });

  test('vyúčtování zapsané v POHODĚ jen se symbolem: najde se a nezaloží se podruhé', async () => {
    const { id, cislo } = await vyuctovani();
    const pred = await radek(id);
    const pocet = await kolikFaktur();
    const symbol = cislo.replace(/\D/g, '');
    // Dodavatel sedí, den ani částka ne: rozhodne člověk.
    const vypis = await naimportuj([vPohode({ Varsym: symbol, Doklad: 'ručně', Datum: den(-9) })]);
    assert.match(vypis, new RegExp(`VS ${symbol} má Drahomíra Smyšlená, dodavatele nejde rozlišit – přeskočeno`));
    assert.deepEqual(await zmeneno(id, pred), {});
    const radekPohody = vPohode({ Varsym: symbol, Celkem: 800, 'Kč 0': 800, Datum: den(-9) });
    await naimportuj([radekPohody]);
    assert.deepEqual(await zmeneno(id, pred), { number: radekPohody.Číslo, pohoda_predkontace: '5Oo', pohoda_cleneni_dph: 'PN', pohoda_v_evidenci: true });
    assert.equal(await kolikFaktur(), pocet);
  });

  test('vyúčtování poslané do POHODY exportem a zrušené: zůstane Storno', async () => {
    const { odmena, id, cislo } = await vyuctovani();
    await sql`UPDATE accounting_invoices SET pohoda_exported_at = ${NOW} WHERE id = ${id}`;
    assert.equal((await zrusitOdmenu(sql, { id: odmena, duvod: 'Omyl', now: NOW, posli: async () => ({ id: 'naoko' }) })).ok, true);
    const pred = await radek(id);
    assert.equal(pred.status, 'Storno');
    for (const likvidace of [800, 0]) {
      await naimportuj([vPohode({ Číslo: `27PS${od.r}`, Doklad: cislo, Celkem: 800, 'Kč 0': 800, 'K likvidaci': likvidace, Likv: den(3) })], '--sync-status');
      assert.deepEqual(await zmeneno(id, pred), { number: `27PS${od.r}`, pohoda_predkontace: '5Oo', pohoda_cleneni_dph: 'PN', pohoda_v_evidenci: true });
    }
  });

  test('vlastní faktura: ostatní údaje se převezmou, částka, DPH, celkem a měna ne', async () => {
    for (const najde of ['Doklad', 'Varsym']) {
      const { id } = await vlastniFaktura({ number: `F${najde}${od.r}`, supplier_number: '', amount: 661.16, vat_amount: 138.84, total_amount: 800 });
      const pred = await radek(id);
      const radekPohody = vPohode({ [najde]: pred.number });
      const vypis = await naimportuj([radekPohody]);
      const { supplier_number: _, crm_company_id: __, ...zmeny } = await zmeneno(id, pred);
      assert.deepEqual(zmeny, {
        number: radekPohody.Číslo, supplier: 'Drahomira Smyslena', supplier_dic: 'CZ27082440', supplier_address: 'Jinde 1', supplier_city: 'Jinde', supplier_zip: '11111',
        due_date: den(60), notes: 'Pletení čepice', pohoda_predkontace: '5Oo', pohoda_cleneni_dph: 'PN', pohoda_v_evidenci: true,
      }, najde);
      assert.match(vypis, /patří k odměně pletařky, ponechána částka 800 CZK a stav "Nezaplacena", v POHODĚ je 650 Kč/);
    }
  });

  test('přiřazená faktura se nestornuje při sloučení ani při srovnání stavu, zaplacená být může', async () => {
    const { id } = await vlastniFaktura({ number: `FS${od.r}`, supplier_number: '' });
    const storno = vPohode({ Doklad: `FS${od.r}`, Celkem: 800, 'Kč 0': 800, Storno: true });
    assert.match(await naimportuj([storno]), /ponechána částka 800 CZK a stav "Nezaplacena", v POHODĚ je 800 Kč a "Storno"/);
    assert.deepEqual([(await radek(id)).status, (await radek(id)).number], ['Nezaplacena', storno.Číslo]);
    assert.match(await naimportuj([storno], '--sync-status'), /patří k odměně pletařky, v POHODĚ "Storno", tady "Nezaplacena" – ponecháno/);
    assert.equal((await radek(id)).status, 'Nezaplacena');
    await naimportuj([{ ...storno, Storno: '', 'K likvidaci': 0, Likv: den(1) }], '--sync-status');
    assert.deepEqual([(await radek(id)).status, (await radek(id)).paid_date], ['Zaplacena', den(1)]);
  });

  test('přiřazená faktura zapsaná jako Zaplaceno jinak: POHODA bez likvidace ji nevrátí na nezaplacenou', async () => {
    const { odmena, id } = await vlastniFaktura({ number: `FJ${od.r}`, supplier_number: '' });
    assert.equal((await zapsatPlatbu(sql, { id: odmena, dne: den(-1), duvod: 'Zaplaceno v hotovosti', now: NOW })).ok, true);
    const nelikvidovana = vPohode({ Doklad: `FJ${od.r}`, Celkem: 800, 'Kč 0': 800, 'K likvidaci': 800 });
    assert.match(await naimportuj([nelikvidovana]), /patří k odměně pletařky, ponechána částka 800 CZK a stav "Zaplacena", v POHODĚ je 800 Kč a "Nezaplacena"/);
    assert.match(await naimportuj([nelikvidovana], '--sync-status'), /patří k odměně pletařky, v POHODĚ "Nezaplacena", tady "Zaplacena" – ponecháno/);
    const po = await radek(id);
    assert.deepEqual([po.number, po.status, po.paid_date], [nelikvidovana.Číslo, 'Zaplacena', den(-1)]);
  });

  test('přiřazená faktura si nechá číslo od pletařky, ať je v POHODĚ v poli Doklad cokoli: podle něj se páruje platba', async () => {
    for (const doklad of ['', 'ručně']) {
      const cislo = `2027${crypto.randomInt(100000, 1000000)}`;
      const { odmena, id } = await vlastniFaktura({ number: cislo, supplier_number: '' });
      const radekPohody = vPohode({ Varsym: cislo, Doklad: doklad, Celkem: 800, 'Kč 0': 800 });
      await naimportuj([radekPohody]);
      const po = await radek(id);
      assert.deepEqual([po.number, po.supplier_number], [radekPohody.Číslo, cislo], doklad);
      assert.equal(await najdiPrijatouKPlatbe(sql, { vs: (await od.odmena(odmena)).vs, castka: 800, mena: 'CZK' }), id, doklad);
    }
  });

  test('doklad z Už vyplaceno: částka zůstane; po odpojení se chová jako každý jiný', async () => {
    const x = await od.zakazka(shop);
    const f = await od.faktura({ number: `FU${od.r}`, supplier_number: '', status: 'Zaplacena', paid_date: den(-3) });
    const v = await uzVyplaceno(sql, { osloveniId: x.o, invoiceId: f.id, castka: 800, kVyplate: 800, vyplacenoDne: den(-3), now: NOW });
    assert.equal(v.ok, true, JSON.stringify(v));
    const radekPohody = vPohode({ Doklad: `FU${od.r}` });
    await naimportuj([radekPohody]);
    assert.equal((await radek(f.id)).total_amount, 800);
    assert.equal((await zrusitOdmenu(sql, { id: v.id, duvod: 'Špatný doklad', now: NOW })).ok, true);
    await sql`UPDATE accounting_invoices SET number = ${`FU${od.r}`}, supplier_number = '' WHERE id = ${f.id}`;
    await naimportuj([radekPohody]);
    const po = await radek(f.id);
    assert.deepEqual([po.number, po.amount, po.vat_amount, po.total_amount], [radekPohody.Číslo, 650, 0, 650]);
  });

  test('faktura, která u odměny není, se sloučí celá i se Stornem', async () => {
    const f = await od.faktura({ number: `FO${od.r}`, supplier_number: '', currency: 'EUR' });
    const pred = await radek(f.id);
    const radekPohody = vPohode({ Doklad: `FO${od.r}`, Storno: true });
    const vypis = await naimportuj([radekPohody]);
    const { crm_company_id: _, ...zmeny } = await zmeneno(f.id, pred);
    assert.deepEqual(zmeny, {
      number: radekPohody.Číslo, supplier_number: `FO${od.r}`, status: 'Storno', supplier: 'Drahomira Smyslena', supplier_dic: 'CZ27082440',
      supplier_address: 'Jinde 1', supplier_city: 'Jinde', supplier_zip: '11111', due_date: den(60), notes: 'Pletení čepice', currency: 'CZK',
      amount: 650, total_amount: 650, pohoda_predkontace: '5Oo', pohoda_cleneni_dph: 'PN', pohoda_v_evidenci: true,
    });
    assert.ok(!vypis.includes('odměně'));
  });

  test('faktura, která u odměny není, se podle symbolu bez pomlček nehledá a založí se zvlášť jako dřív', async () => {
    const f = await od.faktura({ number: `${od.r}-44/1`, supplier_number: '' });
    const pred = await radek(f.id);
    const radekPohody = vPohode({ Varsym: `${od.r}441`, Celkem: 800, 'Kč 0': 800 });
    await naimportuj([radekPohody]);
    assert.deepEqual(await zmeneno(f.id, pred), {});
    assert.equal((await sql`DELETE FROM accounting_invoices WHERE number = ${radekPohody.Číslo} RETURNING id`).length, 1);
  });
});
