// Zakázka na míru (src/na-miru.js): pravidlo a jeho shoda s databází.
//
//  - bez výrobních kroků nikdy, ani s řádkem PRACE a vybranou pletařkou
//    (Toneráček, SEIL);
//  - s nimi stačí vybraná pletařka, nebo řádek PRACE;
//  - SKU práce čte JavaScript stejně jako databáze;
//  - věta pro obsluhu, když se pravidlo od odeslání nabídky obrátilo;
//  - UPDATE v migraci 112 označí přesně tytéž nabídky;
//  - náhled, odeslání, volba doručení, dobírka i zápis při schválení rozhodnou
//    stejně jako pravidlo, po schválení už platí jen to, co se zapsalo.
//
// Shoda s databází jede v transakci, která se na konci vrátí, zbytek po sobě
// uklidí. E-maily bez RESEND_API_KEY končí v [DEV EMAIL].
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/na-miru.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { SKU_PRACE, VETA_BEZ_POUCENI, jePrace, jePraceSql, jeNaMiru, vetaNaMiru } from '../src/na-miru.js';
import { nabidkaDetail, zakazkaNabidky } from '../src/nabidky.js';
import { nahledNabidky, odeslatNabidku } from '../src/nabidky-odeslani.js';
import { doruceniKFormulari, schvalitNabidku, udajeObjednavkyZFormulare, zaznamenatSchvaleni } from '../src/nabidky-objednavka.js';
import { closeAll } from '../src/db.js';
import { prikazySql, volbyDb, vTransakci, novyEshop } from './pomocnici/migrace-obchod.js';
import { lokalniDatabaze } from './pomocnici/server.js';
import { PRACE as RADEK_PRACE, PRIZE, zakazkyKTestu } from './pomocnici/na-miru.js';

delete process.env.RESEND_API_KEY;

const DILNA = { vyrobni_kroky: true };
const TONERACEK = { vyrobni_kroky: false };
const PRACE = [{ sku: 'DROPS-1' }, { sku: 'PRACE' }];
const ZBOZI = [{ sku: 'DROPS-1' }, { sku: '' }];

test('zakázka na míru jen s výrobními kroky a k tomu s vybranou nebo řádkem PRACE', () => {
  assert.equal(jeNaMiru({ nastaveni: DILNA, radky: PRACE, vybrana: true }), true);
  assert.equal(jeNaMiru({ nastaveni: DILNA, radky: PRACE, vybrana: false }), true, 'stačí řádek PRACE');
  assert.equal(jeNaMiru({ nastaveni: DILNA, radky: ZBOZI, vybrana: true }), true, 'stačí vybraná pletařka');
  assert.equal(jeNaMiru({ nastaveni: DILNA, radky: ZBOZI, vybrana: false }), false, 'jen zboží');
  assert.equal(jeNaMiru({ nastaveni: TONERACEK, radky: PRACE, vybrana: true }), false, 'e-shop bez výrobních kroků');
  assert.equal(jeNaMiru({ nastaveni: { ...TONERACEK, zakazky_z_nabidky: true }, radky: PRACE, vybrana: true }), false);
});

test('vybraná smí být i řádek oslovení a chybějící údaje znamenají ne', () => {
  assert.equal(jeNaMiru({ nastaveni: DILNA, vybrana: { id: '7', stav: 'vybrana' } }), true);
  assert.equal(jeNaMiru({ nastaveni: DILNA, vybrana: null }), false);
  assert.equal(jeNaMiru({ nastaveni: null, radky: PRACE, vybrana: true }), false);
  assert.equal(jeNaMiru(), false);
});

test('nabídka odešla, když to ještě bylo jinak: co zákazník neví, nebo co má v poště a neplatí', () => {
  const opacne = 'Zákazník má v nabídce, že od smlouvy nejde odstoupit, zakázka na míru to ale teď není. Vyberte pletařku, nebo mu nabídku pošlete znovu.';
  const dnes = (nastaveni, radky, vybrana) => jeNaMiru({ nastaveni, radky, vybrana });
  for (const [popis, naMiru, snimek, veta] of [
    ['neodeslaná', dnes(DILNA, PRACE, true), null, ''],
    ['odešla jako zakázka na míru', dnes(DILNA, PRACE, true), { na_miru: true }, ''],
    ['odešlo zboží a zboží to zůstalo', dnes(DILNA, ZBOZI, false), {}, ''],
    ['pletařka vybraná až po odeslání', dnes(DILNA, ZBOZI, true), {}, VETA_BEZ_POUCENI],
    ['odešla dřív, než se to zapisovalo', dnes(DILNA, PRACE, false), { radky: [] }, VETA_BEZ_POUCENI],
    ['výběr se vrátil', dnes(DILNA, ZBOZI, false), { na_miru: true }, opacne],
    ['e-shop bez výrobních kroků', dnes(TONERACEK, PRACE, true), {}, ''],
  ]) assert.equal(vetaNaMiru(naMiru, snimek), veta, popis);
});

/** SKU, jak ho může mít uložený řádek nabídky; správné jsou jen první čtyři. */
const SKU = ['PRACE', 'prace', ' Prace  ', ' PRACE', '', ' ', 'PRACE-1', 'PRÁCE', 'PR ACE', '\tPRACE', 'PRACE\n', 'DOPRAVA'];

test('SKU práce bez ohledu na velikost písmen a krajní mezery, nic jiného', () => {
  assert.equal(SKU_PRACE, 'PRACE');
  assert.deepEqual(SKU.map((sku) => jePrace({ sku })), SKU.map((_, i) => i < 4));
  for (const nic of [null, undefined, {}, { sku: null }]) assert.equal(jePrace(nic), false);
});

test('databáze: SKU práce čte stejně jako JavaScript', volbyDb, async () => {
  await vTransakci(async (tx) => {
    const radky = await tx`SELECT x.sku, ${jePraceSql(tx, tx`x.sku`)} AS prace FROM unnest(${SKU}::text[]) WITH ORDINALITY x(sku, poradi) ORDER BY x.poradi`;
    assert.deepEqual(radky.map((x) => [x.sku, x.prace]), SKU.map((sku) => [sku, jePrace({ sku })]));
  });
});

test('databáze: doplnění v migraci 112 označí tytéž nabídky jako jeNaMiru', volbyDb, async () => {
  const doplneni = prikazySql(readFileSync(new URL('../migrations/112_nabidky_na_miru.sql', import.meta.url), 'utf8')).filter((p) => /^UPDATE /.test(p));
  assert.equal(doplneni.length, 1);
  await vTransakci(async (tx) => {
    const r = `nm${Date.now().toString(36)}`;
    const cekane = {};
    for (const vyrobniKroky of [true, false]) {
      const shopId = await novyEshop(tx, `${r}${vyrobniKroky ? 'd' : 't'}`);
      await tx`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shopId}, ${vyrobniKroky})`;
      const kontakt = `${r}${shopId}`;
      await tx`INSERT INTO crm_contacts (id, email) VALUES (${kontakt}, ${`${kontakt}@pletarky-test.cz`})`;
      await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${kontakt}, ${shopId}, TRUE)`;
      await tx`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${kontakt}, ${kontakt}, ${shopId}, '2028-12-27', 'obsluha')`;
      for (const stavOsloveni of ['vybrana', 'nabidla', null]) {
        for (const [i, sku] of [...SKU, null].entries()) {
          const id = `${kontakt}-${stavOsloveni}-${i}`;
          const radky = sku === null ? [] : [{ sku: 'DROPS-1' }, { sku }];
          await tx`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${id}, ${id}, ${shopId})`;
          if (stavOsloveni) await tx`INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav) VALUES (${id}, ${kontakt}, ${stavOsloveni})`;
          await tx`INSERT INTO nabidky (id, cislo, poptavka_id, stav) VALUES (${id}, ${id}, ${id}, 'schvalena')`;
          for (const [poradi, radek] of radky.entries()) {
            await tx`INSERT INTO nabidky_polozky (nabidka_id, poradi, nazev, sku) VALUES (${id}, ${poradi + 1}, 'Řádek', ${radek.sku})`;
          }
          cekane[id] = jeNaMiru({ nastaveni: { vyrobni_kroky: vyrobniKroky }, radky, vybrana: stavOsloveni === 'vybrana' });
        }
      }
    }
    await tx.unsafe(doplneni[0]);
    const zapsano = Object.fromEntries((await tx`SELECT id, na_miru FROM nabidky WHERE id = ANY(${Object.keys(cekane)})`).map((n) => [n.id, n.na_miru]));
    assert.deepEqual(zapsano, cekane);
    assert.deepEqual([...new Set(Object.values(cekane))].sort(), [false, true]);
  });
});

describe('nabídka od náhledu po schválení', volbyDb, () => {
  let sql; let z;

  before(() => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    z = zakazkyKTestu(sql);
  });
  after(async () => {
    await z.uklid();
    await sql.end();
    await closeAll();
  });

  const NA_DOBIRKU = udajeObjednavkyZFormulare({
    jmeno: 'Jana', prijmeni: 'Smyšlená', email: 'jana@na-miru-test.cz', vydejni_misto_id: '12345', vydejni_misto_nazev: 'Brno (trafika)', platba: 'cod',
  }).udaje;
  const zapsano = async (id) => (await sql`SELECT na_miru FROM nabidky WHERE id = ${id}`)[0].na_miru;

  /** Co o nabídce řekne každé místo, které se podle pravidla řídí. */
  async function rozhodnuti(aktivni, neaktivni, data) {
    const { n } = await z.nabidka(aktivni, data);
    const { nabidka, polozky } = await nabidkaDetail(sql, n.id);
    const nahled = await nahledNabidky(sql, n.id);
    const volba = await doruceniKFormulari(sql, nabidka, { polozky });
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    const [odeslana] = await sql`SELECT detail FROM nabidky_udalosti WHERE nabidka_id = ${n.id} AND druh = 'odeslana'`;
    const dobirka = await schvalitNabidku(sql, n.id, NA_DOBIRKU, { odpisSkladu: async () => [] });
    assert.ok(dobirka.ok || dobirka.chyba === 'dobirka-zakazka', JSON.stringify(dobirka));
    const bezObjednavky = (await z.nabidka(neaktivni, data)).n;
    assert.deepEqual(await zaznamenatSchvaleni(sql, bezObjednavky.id), { ok: true });
    return {
      'poučení v náhledu': nahled.html.includes('nejde do 14 dnů odstoupit'), 'připomenutí termínu': nahled.bezTerminu,
      'snímek odeslání': odeslana.detail.na_miru ?? false, 'volba doručení': volba.naMiru,
      'odmítnutá dobírka': !dobirka.ok, 'zaznamenané schválení': await zapsano(bezObjednavky.id),
      ...(dobirka.ok ? { 'schválení s objednávkou': await zapsano(n.id) } : {}),
    };
  }

  test('všechna místa rozhodnou stejně jako pravidlo', async () => {
    const vysledky = new Set();
    for (const vyrobni_kroky of [true, false]) {
      const nastaveni = { vyrobni_kroky, zakazky_z_nabidky: true };
      const [aktivni, neaktivni] = [await z.eshop(nastaveni), await z.eshop(nastaveni, { active: false })];
      for (const vybrana of [true, false]) {
        for (const polozky of [[PRIZE], [PRIZE, RADEK_PRACE]]) {
          const cekane = jeNaMiru({ nastaveni, radky: polozky, vybrana });
          const mista = await rozhodnuti(aktivni, neaktivni, { polozky, osloveni: { stav: vybrana ? 'vybrana' : 'nabidla' } });
          assert.deepEqual(mista, Object.fromEntries(Object.keys(mista).map((misto) => [misto, cekane])),
            `výrobní kroky ${vyrobni_kroky}, vybraná ${vybrana}, řádků ${polozky.length}`);
          assert.equal('schválení s objednávkou' in mista, !cekane);
          vysledky.add(cekane);
        }
      }
    }
    assert.equal(vysledky.size, 2);
  });

  test('po schválení platí, co se zapsalo, i když se pletařka nebo nastavení změní', async () => {
    const shop = await z.eshop({ vyrobni_kroky: true });
    const { n, o } = await z.nabidka(shop, { osloveni: {} });
    const naMiru = async (prepis) => {
      const { nabidka, polozky } = await nabidkaDetail(sql, n.id);
      return (await zakazkaNabidky(sql, { nabidka: { ...nabidka, ...prepis }, shopId: shop.id, polozky })).naMiru;
    };
    assert.equal(await naMiru({}), true);
    assert.equal(await naMiru({ stav: 'schvalena', na_miru: false }), false);
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${o}`;
    assert.equal(await naMiru({}), false);
    assert.equal(await naMiru({ stav: 'schvalena', na_miru: true }), true);
  });
});
