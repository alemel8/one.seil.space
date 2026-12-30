// Odměna pletařky v nákladech, v ekonomice objednávky, v exportu do POHODY a v archivu
// na Google Disku. Hlídá se:
//
//  - náklad nese doklad: od schválení je v měsíci právě jednou, placením se nemění,
//    po zrušení odměny žádný a po novém schválení zase jednou. U dokladu, který byl
//    i bez odměny (vlastní faktura, Už vyplaceno), odměna náklad nepřidá ani neubere;
//  - naklady(), rozpad po zdrojích, přehled domů i cash flow říkají totéž a ostatní
//    stornované doklady počítají dál jako dřív;
//  - zrušené vyúčtování není v závazcích ani v přijatých fakturách na kartě firmy;
//  - ekonomika objednávky má práci jednou: odměny, které k poptávce jsou, i pletařky,
//    kterou nahradila jiná, a u vybrané bez odměny domluvenou cenu. Vidí ji jen ten,
//    kdo vidí poptávku;
//  - do POHODY jde doklad s předkontací a členěním DPH z nastavení, bez nich jako
//    ostatní, stornovaný vůbec, ani v exportu bez výběru. Jméno a adresa v XML nic nerozbijí;
//  - vyúčtování se na Google Disk nahraje, až když je zaplacené.
//
// Jede proti běžícímu serveru a místní databázi, ven nic neposílá, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/odmena-naklady.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { ICO, NOW, S_VYUCTOVANIM, den, kdy, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { normalizujIco } from '../src/ares.js';
import { closeAll } from '../src/db.js';
import { nactiEkonomikuObjednavky } from '../src/ekonomika-objednavky.js';
import { financePoZdrojich, naklady } from '../src/finance.js';
import { fakturyKNahrani, stavNahrani } from '../src/gdrive-nahravani.js';
import { bezOdmeny, priraditFakturu, uzVyplaceno, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { varSymbol } from '../src/pohoda-uctovani.js';
import { dataFinanci, neuhrazeneFaktury } from '../src/prehled-domu.js';
import invoicesRoutes from '../src/routes/invoices.js';
import receiptsRoutes from '../src/routes/receipts.js';

// Náklady se sčítají za celou firmu a vedle běží další testy: každý test má svůj
// měsíc v roce, ve kterém nikdo jiný doklady nemá.
const ROK = 2063;
let posledniMesic = 0;
const novyMesic = () => `${ROK}-${String(++posledniMesic).padStart(2, '0')}`;

describe('odměna v účetnictví', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let jinyShop; let spravce;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 5, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop({ odmeny_predkontace: '3Fp', odmeny_cleneni_dph: 'PN' });
    jinyShop = await od.eshop();
    spravce = await od.clovek({ is_admin: true });
  });
  after(async () => {
    if (!sql) return;
    try {
      await od?.uklid();
      await sql`DELETE FROM interni_rady WHERE druh = 'OD' AND rok = ${ROK % 100}`;
    } finally {
      await sql.end();
    }
  });

  const ok = (v) => { assert.equal(v.ok, true, JSON.stringify(v)); return v; };
  const zrus = async (id) => ok(await zrusitOdmenu(sql, { id, duvod: 'Špatná částka', now: NOW, posli: async () => ({ id: 'naoko' }) }));
  const jinak = async (id) => ok(await zapsatPlatbu(sql, { id, dne: den(-1), duvod: 'Zaplaceno v hotovosti', now: NOW }));
  /** Zaplatí odměnu z banky, nebo ji zase uvolní, tak jak to dělá párování v Bance. */
  const zaplat = async (id, castka = 800) => {
    const o = await od.odmena(id);
    const t = await od.pohyb({ amount: castka, transaction_date: '2018-05-14' });
    const res = await spravce.post(`/ucetnictvi/banka/${t}/parovat`, { document_type: o.receipt_id ? 'receipt' : 'invoice', document_id: o.receipt_id ?? o.invoice_id });
    assert.equal(res.headers.get('location'), '/ucetnictvi/banka');
    return async () => assert.equal((await spravce.post(`/ucetnictvi/banka/${t}/zrusit-parovani`)).status, 302);
  };

  // ── Náklady ───────────────────────────────────────────────────

  describe('náklady', () => {
    /**
     * Náklad měsíce: [přijaté faktury, účtenky] v Kč. Všechna místa, která ho sčítají,
     * musí říct totéž, a e-shopu patří jen jeho faktury.
     */
    async function naklad(mesic) {
      const [prvni, posledni] = [`${mesic}-01`, new Date(Date.UTC(ROK, Number(mesic.slice(5)), 0)).toISOString().slice(0, 10)];
      const castky = (zdroje) => ['faktury', 'uctenky'].map((id) => zdroje.find((z) => z.id === id)?.celkem ?? 0);
      const [n, zdroje, eshop, jiny, doma, cashflow] = await Promise.all([
        naklady(sql, prvni, posledni), financePoZdrojich(sql, prvni, posledni, 'day'),
        financePoZdrojich(sql, prvni, posledni, 'month', [shop.id]), financePoZdrojich(sql, prvni, posledni, 'month', [jinyShop.id]),
        dataFinanci(sql, { obdobi: mesic }, new Date(`${posledni}T10:00:00Z`)), spravce.get('/api/cashflow').then((res) => res.json()),
      ]);
      const vysledek = [n.faktury, n.uctenky];
      assert.equal(n.celkem, n.faktury + n.uctenky);
      assert.deepEqual(castky(zdroje), vysledek, 'po zdrojích');
      assert.deepEqual(castky(doma.zdroje), vysledek, 'přehled domů');
      assert.equal(cashflow.find((m) => m.month === mesic)?.expense ?? 0, n.celkem, 'cash flow');
      assert.deepEqual(castky(jiny), [0, 0], 'cizí e-shop');
      return { faktury: n.faktury, uctenky: n.uctenky, eshop: castky(eshop)[0], dokladu: n.pocty.faktury + n.pocty.uctenky };
    }
    const nic = { faktury: 0, uctenky: 0, eshop: 0, dokladu: 0 };

    test('náš doklad: od schválení jednou, placení ho nemění, po zrušení nic a po novém schválení zase jednou', async () => {
      for (const [volby, jeden] of [[{}, { faktury: 0, uctenky: 800, eshop: 0, dokladu: 1 }], [S_VYUCTOVANIM, { faktury: 800, uctenky: 0, eshop: 800, dokladu: 1 }]]) {
        const mesic = novyMesic();
        const now = new Date(`${mesic}-10T10:00:00Z`);
        const x = await od.zakazka(shop, volby);
        assert.deepEqual(await naklad(mesic), nic, 'před schválením');
        const { id } = ok(await od.schval(x, { now }));
        assert.deepEqual(await naklad(mesic), jeden, 'po schválení');
        const uvolni = await zaplat(id);
        assert.deepEqual(await naklad(mesic), jeden, 'po zaplacení');
        await uvolni();
        assert.deepEqual(await naklad(mesic), jeden, 'po zrušeném párování');
        await zrus(id);
        assert.deepEqual(await naklad(mesic), nic, 'po zrušení');
        const nova = ok(await od.schval(x, { now, castka: 900, duvod: 'Větší práce' }));
        assert.deepEqual(await naklad(mesic), { ...jeden, faktury: jeden.faktury && 900, uctenky: jeden.uctenky && 900, eshop: jeden.eshop && 900 }, 'nový doklad');
        await jinak(nova.id);
        assert.equal((await naklad(mesic)).faktury + (await naklad(mesic)).uctenky, 900, 'zaplaceno jinak');
      }
    });

    test('vlastní faktura je v nákladech jednou, ať u odměny je, nebo ne, i s DPH', async () => {
      const mesic = novyMesic();
      const x = await od.zakazka(shop, { profil: { ico: ICO, platce_dph: true }, udaje: { narozeni: null }, osloveni: smlouva({ pletarkaPlatceDph: true }) });
      const f = await od.faktura({ issue_date: `${mesic}-05`, vat_amount: 168, total_amount: 968 });
      const samotna = { faktury: 968, uctenky: 0, eshop: 0, dokladu: 1 };
      assert.deepEqual(await naklad(mesic), samotna, 'ještě bez odměny');
      const { id } = ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW }));
      const uOdmeny = { ...samotna, eshop: 968 };
      assert.deepEqual(await naklad(mesic), uOdmeny, 'přiřazená, od teď patří e-shopu');
      const uvolni = await zaplat(id, 968);
      assert.deepEqual(await naklad(mesic), uOdmeny);
      await uvolni();
      await zrus(id);
      assert.deepEqual(await naklad(mesic), uOdmeny, 'faktura platí dál, jen nepatří k odměně');
    });

    test('Už vyplaceno a Bez odměny náklad nepřidají a zrušením ho neuberou', async () => {
      const mesic = novyMesic();
      const [paragon, prijata] = [await od.uctenka({ receipt_date: `${mesic}-03`, amount: 1600, total_amount: 1600 }), await od.faktura({ issue_date: `${mesic}-04`, status: 'Zaplacena', paid_date: `${mesic}-06` })];
      const pred = { faktury: 800, uctenky: 1600, eshop: 0, dokladu: 2 };
      assert.deepEqual(await naklad(mesic), pred);
      const odmeny = [];
      for (const doklad of [{ receiptId: paragon.id }, { receiptId: paragon.id }, { invoiceId: prijata.id }]) {
        const x = await od.zakazka(shop);
        odmeny.push(ok(await uzVyplaceno(sql, { osloveniId: x.o, ...doklad, castka: 800, kVyplate: 800, vyplacenoDne: `${mesic}-06`, now: new Date(`${mesic}-10T10:00:00Z`) })).id);
      }
      odmeny.push(ok(await bezOdmeny(sql, { osloveniId: (await od.zakazka(shop)).o, duvod: 'Vzdala se jí', now: NOW })).id);
      assert.deepEqual(await naklad(mesic), pred);
      for (const id of odmeny) await zrus(id);
      assert.deepEqual(await naklad(mesic), pred);
    });

    test('po výměně má náklad každá pletařka svůj', async () => {
      const mesic = novyMesic();
      const now = new Date(`${mesic}-10T10:00:00Z`);
      const puvodni = await od.zakazka(shop, { osloveni: { stav: 'zrusena', duvod_zruseni: 'dohoda', rozhodnuto_at: kdy(-12) } });
      const nova = await od.dalsi(puvodni, { ...S_VYUCTOVANIM, osloveni: { ...smlouva(), predano_at: kdy(-9), doruceno_at: kdy(-5) } });
      ok(await od.schval(puvodni, { now, castka: 300, duvod: 'Hotová půlka' }));
      const { id } = ok(await od.schval(nova, { now }));
      assert.deepEqual(await naklad(mesic), { faktury: 800, uctenky: 300, eshop: 800, dokladu: 2 });
      await zrus(id);
      assert.deepEqual(await naklad(mesic), { faktury: 0, uctenky: 300, eshop: 0, dokladu: 1 }, 'zrušení jedné se druhé netýká');
    });

    test('ostatní stornované doklady se počítají dál', async () => {
      const mesic = novyMesic();
      await od.uctenka({ receipt_date: `${mesic}-03`, status: 'Storno' });
      await od.faktura({ issue_date: `${mesic}-04`, status: 'Storno', total_amount: 500 });
      assert.deepEqual(await naklad(mesic), { faktury: 500, uctenky: 800, eshop: 0, dokladu: 2 });
      // Faktura, která u odměny byla a odpojila se, je po ručním stornu taky obyčejná.
      const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
      const f = await od.faktura({ issue_date: `${mesic}-05` });
      await zrus(ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, now: NOW })).id);
      await spravce.post(`/ucetnictvi/prijate-faktury/${f.id}/stav`, { status: 'Storno' });
      assert.equal((await od.fakturaPodleId(f.id)).status, 'Storno');
      assert.deepEqual(await naklad(mesic), { faktury: 1300, uctenky: 800, eshop: 800, dokladu: 3 });
    });
  });

  // ── Závazky a karta firmy ─────────────────────────────────────

  test('zrušené vyúčtování není v závazcích', async () => {
    const zavazky = async () => { const { pocet, castka } = (await neuhrazeneFaktury(sql, [shop.id])).zavazky; return [pocet, castka]; };
    const [pocet, castka] = await zavazky();
    const { id } = ok(await od.schval(await od.zakazka(shop, S_VYUCTOVANIM)));
    assert.deepEqual(await zavazky(), [pocet + 1, castka + 800]);
    await zrus(id);
    assert.deepEqual(await zavazky(), [pocet, castka]);
  });

  test('karta firmy: zrušené vyúčtování v přijatých fakturách není, ostatní stornované doklady ano', async () => {
    const firma = `odmk${od.r}`;
    await sql`INSERT INTO crm_companies (id, name) VALUES (${firma}, ${`Firma ${od.r}`})`;
    try {
      const { id } = ok(await od.schval(await od.zakazka(shop, S_VYUCTOVANIM)));
      const doklady = [(await od.odmena(id)).invoice_id, (await od.faktura({ status: 'Storno', amount: 500, total_amount: 500 })).id];
      await sql`UPDATE accounting_invoices SET crm_company_id = ${firma} WHERE id = ANY(${doklady})`;
      /** [počet a součet přijatých faktur, počet v záložce Faktury] */
      const karta = async () => {
        const html = await (await spravce.get(await verejna(sql, `/crm/firmy/${firma}`))).text();
        const [, pocet, soucet] = html.match(/Přijaté faktury od firmy \((\d+)\)<\/div><div class="kpi-value">([^<]*) CZK</) ?? [];
        const [, vsech] = html.match(/>Faktur<\/div><div class="kpi-value">(\d+)</) ?? [];
        return [Number(pocet), Number(soucet?.replace(/[^\d,.]/g, '').replace(',', '.')), Number(vsech)];
      };
      assert.deepEqual(await karta(), [2, 1300, 2]);
      await zrus(id);
      assert.deepEqual(await karta(), [1, 500, 2], 'v seznamu záložky zůstane');
    } finally {
      await sql`DELETE FROM crm_companies WHERE id = ${firma}`;
    }
  });

  // ── Ekonomika objednávky ──────────────────────────────────────

  describe('ekonomika objednávky', () => {
    let poradi = 0;
    /** Objednávka se schválenou nabídkou k poptávce zakázky. `x` = null: objednávka z e-shopu. */
    async function objednavka(x) {
      const id = `odme-${od.r}-${++poradi}`;
      await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email, total_price, currency)
                VALUES (${id}, ${shop.id}, ${id}, 'Přijata', 'e@example.invalid', 1210, 'CZK')`;
      await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price) VALUES (${id}, 'PRACE', '', 'Práce pletařky', 1, 1210)`;
      if (x) await sql`INSERT INTO nabidky (id, cislo, poptavka_id, stav, shop_order_id) VALUES (${`n-${id}`}, ${`N-${id}`}, ${x.p.id}, 'schvalena', ${id})`;
      const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${id}`;
      const items = await sql`SELECT * FROM shop_order_items WHERE order_id = ${id}`;
      return (volby = { smiPrace: true }) => nactiEkonomikuObjednavky(sql, { order, items, shop }, volby);
    }
    const nakup = async (nacti) => (await nacti()).prace.nakup;

    test('práce je jednou: do schválení domluvená cena, potom odměna bez DPH a po zrušení zase domluvená cena', async () => {
      const x = await od.zakazka(shop, { profil: { ico: ICO, platce_dph: true }, udaje: { narozeni: null }, osloveni: smlouva({ pletarkaPlatceDph: true }) });
      const nacti = await objednavka(x);
      assert.equal(await nakup(nacti), 800);
      const f = await od.faktura({ amount: 850, vat_amount: 178.5, total_amount: 1028.5 });
      const { id } = ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, potvrzeno: true, duvod: 'Práce navíc', celkem: '1028.50', rozdily: 'castka', now: NOW }));
      const e = await nacti();
      assert.deepEqual([e.prace.nakup, e.prace.zisk, e.prace.znamy, e.prace.skryto], [850, 150, true, false], 'za kolik je bez DPH');
      await zaplat(id, 1028.5);
      assert.equal(await nakup(nacti), 850);
      await sql`UPDATE poptavky_pletarky SET cena_prace = 999, potvrzeni = ${sql.json({ cena: 999, pletarkaPlatceDph: true })} WHERE id = ${x.o}`;
      assert.equal(await nakup(nacti), 850, 'odměna platí, i když se dohoda potom změní');
    });

    test('po zrušení odměny je to zase domluvená cena, Bez odměny je nula, ne neznámá', async () => {
      const x = await od.zakazka(shop);
      const nacti = await objednavka(x);
      const { id } = ok(await od.schval(x, { castka: 700, duvod: 'Menší velikost' }));
      assert.equal(await nakup(nacti), 700);
      await zrus(id);
      assert.equal(await nakup(nacti), 800);
      const nic = ok(await bezOdmeny(sql, { osloveniId: x.o, duvod: 'Vzdala se jí', now: NOW }));
      const e = await nacti();
      assert.deepEqual([e.prace.nakup, e.prace.znamy, e.prace.zisk], [0, true, 1000]);
      await zrus(nic.id);
      const paragon = await od.uctenka({ amount: 750.5, total_amount: 750.5 });
      ok(await uzVyplaceno(sql, { osloveniId: x.o, receiptId: paragon.id, castka: 750.5, kVyplate: 750.5, vyplacenoDne: den(-3), now: NOW }));
      assert.equal(await nakup(nacti), 750.5, 'i s haléři');
    });

    test('po výměně jsou v ní obě: odměna původní a cena nebo odměna nové', async () => {
      const puvodni = await od.zakazka(shop, { osloveni: { stav: 'zrusena', duvod_zruseni: 'dohoda', rozhodnuto_at: kdy(-12) } });
      const nova = await od.dalsi(puvodni, { osloveni: { ...smlouva({ cena: 900 }), predano_at: kdy(-9), doruceno_at: kdy(-5) } });
      const nacti = await objednavka(puvodni);
      assert.equal(await nakup(nacti), 900, 'původní zatím odměnu nemá');
      const { id } = ok(await od.schval(puvodni, { castka: 300, duvod: 'Hotová půlka' }));
      assert.equal(await nakup(nacti), 1200);
      ok(await od.schval(nova, { castka: 900 }));
      assert.equal(await nakup(nacti), 1200);
      await zrus(id);
      assert.equal(await nakup(nacti), 900);
    });

    test('když vybraná není nebo nemá cenu, počítají se odměny, nebo je práce neznámá', async () => {
      const x = await od.zakazka(shop);
      const nacti = await objednavka(x);
      ok(await od.schval(x));
      // Zrušená registrace: oslovení se smaže s profilem, odměna u poptávky zůstane.
      await sql`DELETE FROM poptavky_pletarky WHERE id = ${x.o}`;
      assert.equal(await nakup(nacti), 800);

      const puvodni = await od.zakazka(shop, { osloveni: { stav: 'zrusena', duvod_zruseni: 'dohoda', rozhodnuto_at: kdy(-12) } });
      await od.dalsi(puvodni, { osloveni: { cena_prace: null } });
      const bezCeny = await objednavka(puvodni);
      ok(await od.schval(puvodni, { castka: 300, duvod: 'Hotová půlka' }));
      const e = await bezCeny();
      assert.deepEqual([e.prace.nakup, e.prace.znamy], [null, false], 'součet bez ní by vypadal jako celý náklad');
    });

    test('kdo poptávku nevidí, dostane jen „skryto“, a u objednávky bez pletařky se nikdo neptá', async () => {
      const x = await od.zakazka(shop);
      const nacti = await objednavka(x);
      ok(await od.schval(x));
      const dotazy = [];
      const smi = (ano) => async (poptavkaId) => { dotazy.push(poptavkaId); return ano; };
      for (const smiPrace of [false, smi(false), undefined]) {
        const { prace } = await nacti({ smiPrace });
        assert.deepEqual([prace.nakup, prace.zisk, prace.skryto], [null, null, true]);
        assert.ok(!JSON.stringify(prace).includes('800'));
      }
      assert.equal((await nacti({ smiPrace: smi(true) })).prace.nakup, 800);
      assert.deepEqual(dotazy, [x.p.id, x.p.id]);

      const nevybrana = await od.zakazka(shop, { stav: 'nova', osloveni: { stav: 'nabidla', potvrzeno_at: null, potvrzeni: null, predano_at: null, doruceno_at: null } });
      for (const bez of [await objednavka(null), await objednavka(nevybrana)]) {
        const { prace } = await bez({ smiPrace: () => assert.fail('nikdo na zakázce není') });
        assert.deepEqual([prace.nakup, prace.znamy, prace.skryto], [null, false, false]);
      }
      // Odměna jiné poptávky, i téže pletařky, se sem nepočítá.
      const jina = await od.zakazka(shop, { pl: x.pl });
      assert.equal(await nakup(await objednavka(jina)), 800);
    });
  });

  // ── POHODA ────────────────────────────────────────────────────

  describe('export do POHODY', () => {
    const ZLE = { jmeno: 'Drahomíra <b>Smyšlená</b> & „dcera"', ulice: 'Nová & Stará <12>', mesto: 'Tajnov "u lesa"' };
    const VXML = { jmeno: 'Drahomíra &lt;b&gt;Smyšlená&lt;/b&gt; &amp; „dcera&quot;', ulice: 'Nová &amp; Stará &lt;12&gt;', mesto: 'Tajnov &quot;u lesa&quot;' };
    const exportuj = async (agenda, ...ids) => {
      const res = await fetch(`${BASE}/ucetnictvi/${agenda}/pohoda-xml`, {
        method: 'POST', headers: { cookie: spravce.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(ids.map((id) => ['ids', id])),
      });
      const text = await res.text();
      return { status: res.status, text, doklady: text.split('<dat:dataPackItem ').slice(1) };
    };
    /**
     * Export bez výběru. Datum exportu zapíše každému dokladu a vedle běží další testy,
     * proto jede nad kopií tabulky, ve které jsou jen doklady `ids`.
     */
    async function exportujVse(agenda, ids) {
      const [routy, tabulka] = agenda === 'uctenky' ? [receiptsRoutes, 'receipts'] : [invoicesRoutes, 'accounting_invoices'];
      const [schema, databaze] = [`odmeny_${od.r}`, process.env.DATABASE_URL];
      const app = Fastify();
      await sql`CREATE SCHEMA ${sql(schema)}`;
      try {
        await sql`CREATE TABLE ${sql(`${schema}.${tabulka}`)} (LIKE ${sql(`public.${tabulka}`)})`;
        await sql`INSERT INTO ${sql(`${schema}.${tabulka}`)} SELECT * FROM ${sql(`public.${tabulka}`)} WHERE id = ANY(${ids})`;
        const url = new URL(databaze);
        url.searchParams.set('search_path', `${schema},public`);
        process.env.DATABASE_URL = url.href;
        await closeAll();
        await app.register(routy);
        const res = await app.inject({ method: 'POST', url: `/ucetnictvi/${agenda}/pohoda-xml`, payload: {} });
        const [{ exportovano }] = await sql`SELECT COUNT(*)::int AS exportovano FROM ${sql(`public.${tabulka}`)} WHERE id = ANY(${ids}) AND pohoda_exported_at IS NOT NULL`;
        assert.equal(exportovano, 0, 'skutečných dokladů se export nedotkl');
        return { status: res.statusCode, doklady: res.body.split('<dat:dataPackItem ').slice(1) };
      } finally {
        await app.close();
        await closeAll();
        process.env.DATABASE_URL = databaze;
        await sql`DROP SCHEMA ${sql(schema)} CASCADE`;
      }
    }
    const hodnota = (xml, vzor) => xml.match(vzor)?.[1] ?? null;
    const zkratky = (xml) => [
      hodnota(xml, /<inv:accounting>\s*<typ:ids>([^<]*)<\/typ:ids>/), hodnota(xml, /<inv:classificationVAT>\s*<typ:ids>([^<]*)<\/typ:ids>/),
    ];

    test('Doklad o odměně a vyúčtování: předkontace a členění z nastavení e-shopu, symbol, částka a bezpečné jméno', async () => {
      const doklady = {};
      for (const [druh, volby] of [['uctenky', { udaje: ZLE }], ['prijate-faktury', { ...S_VYUCTOVANIM, udaje: { ...S_VYUCTOVANIM.udaje, ...ZLE } }]]) {
        const { id } = ok(await od.schval(await od.zakazka(shop, volby)));
        const o = await od.odmena(id);
        const { status, doklady: [xml, ...dalsi] } = await exportuj(druh, o.receipt_id ?? o.invoice_id);
        assert.deepEqual([status, dalsi.length], [200, 0], druh);
        assert.deepEqual(zkratky(xml), ['3Fp', 'PN'], druh);
        assert.equal(hodnota(xml, /<inv:symVar>([^<]*)</), o.vs, druh);
        assert.equal(hodnota(xml, /<inv:originalDocument>([^<]*)</), o.cislo, druh);
        assert.equal(hodnota(xml, /<typ:priceNone>([^<]*)</), '800.00', druh);
        assert.equal(hodnota(xml, /<typ:company>(.*)<\/typ:company>/), VXML.jmeno, druh);
        doklady[druh] = { id, xml, dokladId: o.receipt_id ?? o.invoice_id };
      }
      // Účtenka, která u odměny není, má náhradní symbol z interního čísla (98…).
      const paragon = await od.uctenka({ number: 'P-270001', payment_method: 'Karta', internal_number: `UC26-7${od.r}` });
      const { doklady: [xmlParagonu] } = await exportuj('uctenky', paragon.id);
      assert.deepEqual([hodnota(xmlParagonu, /<inv:symVar>([^<]*)</), hodnota(xmlParagonu, /<inv:originalDocument>([^<]*)</)], [varSymbol({ _type: 'receipt', internal_number: `UC26-7${od.r}` }), 'P-270001']);
      const { xml } = doklady['prijate-faktury'];
      assert.deepEqual([hodnota(xml, /<typ:street>(.*)<\/typ:street>/), hodnota(xml, /<typ:city>(.*)<\/typ:city>/)], [VXML.ulice, VXML.mesto]);

      // Zrušený doklad se do POHODY nedostane, ani když ho obsluha vybere.
      for (const [druh, { id, dokladId }] of Object.entries(doklady)) {
        await zrus(id);
        assert.equal((await exportuj(druh, dokladId)).status, 400, druh);
      }
    });

    test('export bez výběru: platný doklad se symbolem odměny, zrušený v něm není', async () => {
      for (const [agenda, volby] of [['uctenky', {}], ['prijate-faktury', S_VYUCTOVANIM]]) {
        const [platna, zrusena] = [ok(await od.schval(await od.zakazka(shop, volby))), ok(await od.schval(await od.zakazka(shop, volby)))];
        await zrus(zrusena.id);
        const o = await od.odmena(platna.id);
        const ids = [o, await od.odmena(zrusena.id)].map((x) => x.receipt_id ?? x.invoice_id);
        const { status, doklady } = await exportujVse(agenda, ids);
        assert.equal(status, 200, agenda);
        assert.deepEqual(doklady.map((xml) => [hodnota(xml, /<inv:originalDocument>([^<]*)</), hodnota(xml, /<inv:symVar>([^<]*)</)]), [[o.cislo, o.vs]], agenda);
      }
    });

    test('bez zkratek v nastavení jde jako ostatní doklady', async () => {
      const [firma] = await sql`SELECT pohoda_predkontace_prijate AS predkontace FROM company_settings LIMIT 1`;
      const bez = await od.eshop();
      // Předkontaci převezme export z předchozího dokladu téhož dodavatele: IČO proto nesmí být v žádném.
      const noveIco = () => { for (;;) { const ico = normalizujIco(String(crypto.randomInt(1e7, 1e8))); if (ico) return ico; } };
      for (const [druh, volby] of [['uctenky', {}], ['prijate-faktury', { ...S_VYUCTOVANIM, profil: { ico: noveIco() }, udaje: { ...S_VYUCTOVANIM.udaje, jmeno: `Bezzkratková ${od.r}` } }]]) {
        const { id } = ok(await od.schval(await od.zakazka(bez, volby)));
        const o = await od.odmena(id);
        const obycejny = druh === 'uctenky' ? await od.uctenka({ number: `${od.r}7` }) : await od.faktura({ supplier: `Obyčejná ${od.r}`, supplier_ico: noveIco() });
        const { status, doklady } = await exportuj(druh, o.receipt_id ?? o.invoice_id, obycejny.id);
        assert.deepEqual([status, doklady.length], [200, 2], druh);
        const [nase] = doklady.filter((xml) => xml.includes(o.cislo));
        const [cizi] = doklady.filter((xml) => !xml.includes(o.cislo));
        assert.deepEqual(zkratky(nase), zkratky(cizi), druh);
        assert.deepEqual(zkratky(nase), [druh === 'uctenky' ? null : firma.predkontace || null, 'bez'], druh);
      }
    });
  });

  // ── Google Disk ───────────────────────────────────────────────

  describe('archiv na Google Disku', () => {
    const ZRUSIT = Symbol('zrušit');
    /** Které z faktur by se teď nahrály. Připojený Disk je jen v transakci, která se vrátí. */
    async function kNahrani(...ids) {
      let fronta;
      await sql.begin(async (tx) => {
        await tx`UPDATE company_settings SET gdrive_nahravat_od = '2000-01-01'`;
        fronta = (await fakturyKNahrani(tx, { limit: 100000 })).map((f) => f.id);
        throw ZRUSIT;
      }).catch((e) => { if (e !== ZRUSIT) throw e; });
      return ids.map((id) => fronta.includes(id));
    }
    const sPrilohou = (id) => sql`UPDATE accounting_invoices SET attachment_path = ${`odmena-${id}.pdf`}, attachment_mime = 'application/pdf' WHERE id = ${id}`;
    const bezPriloh = (...ids) => sql`UPDATE accounting_invoices SET attachment_path = NULL WHERE id = ANY(${ids})`;

    test('vyúčtování se nahraje, až když je zaplacené, vlastní faktura a ostatní hned', async () => {
      const odmeny = [];
      for (let i = 0; i < 3; i++) odmeny.push(await od.odmena(ok(await od.schval(await od.zakazka(shop, S_VYUCTOVANIM))).id));
      const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null } });
      const [vlastni, obycejna] = [await od.faktura(), await od.faktura()];
      ok(await priraditFakturu(sql, { osloveniId: x.o, invoiceId: vlastni.id, now: NOW }));
      const ids = [...odmeny.map((o) => o.invoice_id), vlastni.id, obycejna.id];
      for (const id of ids) await sPrilohou(id);
      try {
        assert.deepEqual(await kNahrani(...ids), [false, false, false, true, true]);
        const uvolni = await zaplat(odmeny[0].id);
        await jinak(odmeny[1].id);
        await zrus(odmeny[2].id);
        assert.deepEqual(await kNahrani(...ids), [true, true, false, true, true], 'zaplacené z banky i jinak, zrušené ne');
        await uvolni();
        assert.deepEqual(await kNahrani(...ids), [false, true, false, true, true], 'zrušené párování ho z fronty zase vezme');
      } finally {
        await bezPriloh(...ids);
      }
    });

    test('detail řekne, na co nahrání čeká', () => {
      const firma = { gdrive_nahravat_od: '2026-01-01' };
      const f = { type: 'received', attachment_path: 'a.pdf', created_at: '2027-01-01', status: 'Nezaplacena', gdrive_nahravani_pokusy: 0 };
      assert.equal(stavNahrani({ ...f, vazba_odmeny: 'nas' }, firma), 'po-zaplaceni');
      assert.equal(stavNahrani({ ...f, vazba_odmeny: 'nas', status: 'Po splatnosti' }, firma), 'po-zaplaceni');
      assert.equal(stavNahrani({ ...f, vazba_odmeny: 'nas', status: 'Zaplacena' }, firma), 'ceka');
      assert.equal(stavNahrani({ ...f, vazba_odmeny: 'nas', status: 'Storno' }, firma), null);
      assert.equal(stavNahrani({ ...f, vazba_odmeny: 'nas' }, { gdrive_nahravat_od: null }), null, 'Disk připojený není');
      for (const vazba of ['prirazeny', null, undefined]) assert.equal(stavNahrani({ ...f, vazba_odmeny: vazba }, firma), 'ceka');
      assert.equal(stavNahrani({ ...f, vazba_odmeny: 'nas', gdrive_file_id: 'x', gdrive_nahrany_soubor: 'a.pdf' }, firma), 'nahrano');
    });
  });
});
