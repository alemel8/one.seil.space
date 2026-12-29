// Publikum Emailingu nad databází (migrace 089, src/emailing-publikum.js,
// segmenty zakaznici a souhlas v src/rozesilky.js). Potřebuje databázi,
// běžící server ne:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/emailing-publikum-db.test.js
//
// Zakládá si e-shopy, objednávky a kontakty s náhodnou částí a po sobě
// uklidí. Segment souhlas Toneráčku čte účty přímo z crm_contacts, proto se
// u něj kontroluje jen přítomnost vlastních adres, ne celkový počet (jiné
// testy mohou běžet souběžně).

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { SEGMENTY, dostupneSegmenty, odhlasitAdresu, prehledPrijemcu, spustRozeslani } from '../src/rozesilky.js';
import { nahrajKontakty, prehledPublika, smazNahrani } from '../src/emailing-publikum.js';
import { closeAll } from '../src/db.js';

const url = process.env.DATABASE_URL ?? '';
const PRESKOCIT = !url && 'bez DATABASE_URL';
if (url && !/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  throw new Error('Test zakládá a maže e-shopy a kontakty – pusť ho jen proti lokální databázi');
}

const r = crypto.randomBytes(4).toString('hex');
let sql;
const uklid = { shops: [], kontakty: [], objednavky: [] };

async function eshop() {
  const [s] = await sql`
    INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, odhlaseni_na_webu)
    VALUES (${`pub-${r}-${uklid.shops.length}`}, ${`Publikum ${r}`}, 'https://publikum.example.invalid', TRUE,
            'Publikum test', 'noreply@example.invalid', 'info@example.invalid', TRUE)
    RETURNING id`;
  uklid.shops.push(s.id);
  return s.id;
}

async function objednavka(shopId, email, status = 'Vyřízena') {
  const id = `tst-pub-o-${r}-${uklid.objednavky.length}`;
  await sql`INSERT INTO shop_orders (id, shop_id, order_number, status, email) VALUES (${id}, ${shopId}, ${id}, ${status}, ${email})`;
  uklid.objednavky.push(id);
}

const adresa = (jmeno) => `${jmeno}-${r}@example.invalid`;
const emaily = (radky) => radky.map((x) => x.email).sort();

describe('publikum nad databází', { skip: PRESKOCIT }, () => {
  before(() => {
    sql = postgres(url, { max: 3, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    if (uklid.shops.length) {
      await sql`DELETE FROM rozesilky WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM rozesilky_adresy WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM pletarky WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM crm_contact_shops WHERE shop_id = ANY(${uklid.shops})`;
    }
    if (uklid.objednavky.length) await sql`DELETE FROM shop_orders WHERE id = ANY(${uklid.objednavky})`;
    if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
  });

  test('migrace 089: tabulka, klíč přes nahrání a rozšířené výčty', async () => {
    const shopId = await eshop();
    await sql.begin(async (tx) => {
      const pokus = async (dotaz) => {
        try {
          await tx.savepoint((sp) => dotaz(sp));
          return 'projde';
        } catch (err) {
          return err.code;
        }
      };
      assert.equal(await pokus((sp) => sp`INSERT INTO emailing_kontakty (shop_id, email, zdroj) VALUES (${shopId}, 'a@x.cz', 'A')`), 'projde');
      assert.equal(await pokus((sp) => sp`INSERT INTO emailing_kontakty (shop_id, email, zdroj) VALUES (${shopId}, 'a@x.cz', 'B')`), 'projde', 'stejná adresa v jiném nahrání');
      assert.equal(await pokus((sp) => sp`INSERT INTO emailing_kontakty (shop_id, email, zdroj) VALUES (${shopId}, 'a@x.cz', 'A')`), '23505', 'v jednom nahrání jednou');
      assert.equal(await pokus((sp) => sp`INSERT INTO emailing_kontakty (shop_id, email, zdroj) VALUES (${shopId}, 'Velka@x.cz', 'A')`), '23514', 'adresa malými písmeny');
      assert.equal(await pokus((sp) => sp`INSERT INTO emailing_kontakty (shop_id, email, zdroj) VALUES (${shopId}, 'b@x.cz', '')`), '23514', 'popisek povinný');
      assert.equal(await pokus((sp) => sp`INSERT INTO emailing_kontakty (shop_id, email, zdroj, objednavek) VALUES (${shopId}, 'c@x.cz', 'A', -1)`), '23514');
      assert.equal(await pokus((sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shopId}, 'zakaznici')`), 'projde');
      assert.equal(await pokus((sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shopId}, 'souhlas')`), 'projde');
      assert.equal(await pokus((sp) => sp`INSERT INTO rozesilky (shop_id, segment) VALUES (${shopId}, 'kdokoli')`), '23514');
      assert.equal(await pokus((sp) => sp`INSERT INTO rozesilky_adresy (shop_id, email, token, zdroj) VALUES (${shopId}, 'd@x.cz', ${`t-${r}`}, 'import')`), 'projde');
      assert.equal(await pokus((sp) => sp`INSERT INTO rozesilky_adresy (shop_id, email, token, zdroj) VALUES (${shopId}, 'e@x.cz', ${`u-${r}`}, 'web')`), '23514');
      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch((err) => { if (!err.rollback) throw err; });
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM emailing_kontakty WHERE shop_id = ${shopId}`;
    assert.equal(n, 0, 'vše vráceno');
  });

  test('nahrání: zápis, přepis stejným popiskem, odhlášení jde mezi odhlášené, smazání', async () => {
    const shopId = await eshop();
    const k = (jmeno, extra = {}) => ({ email: adresa(jmeno), jmeno, objednavek: 1, posledni_objednavka: '2019-05-01', souhlas_at: null, odhlaseno: false, firma: false, ...extra });
    let v = await nahrajKontakty(sql, shopId, [k('jana'), k('petr', { objednavek: 0, souhlas_at: '2018-05-29' }), k('pryc', { odhlaseno: true })], { zdroj: 'Starý obchod' });
    assert.deepEqual(v, { zapsano: 2, odhlaseno: 1 });
    const [pryc] = await sql`SELECT zdroj, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${adresa('pryc')}`;
    assert.equal(pryc.zdroj, 'import');
    assert.ok(pryc.odhlaseno_at);

    v = await nahrajKontakty(sql, shopId, [k('jana', { objednavek: 4 })], { zdroj: 'Starý obchod' });
    assert.deepEqual(v, { zapsano: 1, odhlaseno: 0 });
    const [jana] = await sql`SELECT objednavek FROM emailing_kontakty WHERE shop_id = ${shopId} AND email = ${adresa('jana')}`;
    assert.equal(jana.objednavek, 4, 'stejný popisek řádek přepíše');
    await nahrajKontakty(sql, shopId, [k('jana', { objednavek: 0, souhlas_at: '2016-09-22' })], { zdroj: 'Newsletter' });

    const { nahrani } = await prehledPublika(sql, shopId);
    assert.deepEqual(nahrani.map((n) => [n.zdroj, n.adres, n.zakazniku, n.se_souhlasem]).sort(), [['Newsletter', 1, 0, 1], ['Starý obchod', 2, 1, 1]]);

    await assert.rejects(nahrajKontakty(sql, shopId, [k('x')], { zdroj: '  ' }), RangeError);
    assert.equal(await smazNahrani(sql, shopId, 'Starý obchod'), 2);
    const zbytek = await sql`SELECT email, zdroj FROM emailing_kontakty WHERE shop_id = ${shopId}`;
    assert.deepEqual(zbytek.map((x) => [x.email, x.zdroj]), [[adresa('jana'), 'Newsletter']]);
    const [stale] = await sql`SELECT odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${adresa('pryc')}`;
    assert.ok(stale.odhlaseno_at, 'smazání nahrání odhlášení nezruší');
  });

  test('segment zákazníci: objednávky bez storna a nahraní s objednávkou, každá adresa jednou', async () => {
    const shopId = await eshop();
    const jinyShop = await eshop();
    await objednavka(shopId, ` ${adresa('kupec').toUpperCase()} `);
    await objednavka(shopId, adresa('kupec'));
    await objednavka(shopId, adresa('storno'), 'Stornována');
    await objednavka(shopId, 'bez-zavinace');
    await objednavka(jinyShop, adresa('cizi'));
    await nahrajKontakty(sql, shopId, [
      { email: adresa('kupec'), jmeno: '', objednavek: 2, posledni_objednavka: null, souhlas_at: null, odhlaseno: false, firma: false },
      { email: adresa('stary'), jmeno: '', objednavek: 1, posledni_objednavka: '2018-01-01', souhlas_at: null, odhlaseno: false, firma: false },
      { email: adresa('odberatel'), jmeno: '', objednavek: 0, posledni_objednavka: null, souhlas_at: '2018-05-29', odhlaseno: false, firma: false },
    ], { zdroj: 'Starý obchod' });

    const prijemci = await SEGMENTY.zakaznici.prijemci(sql, shopId);
    assert.deepEqual(emaily(prijemci), [adresa('kupec'), adresa('stary')].sort());
    assert.equal(prijemci.find((p) => p.email === adresa('kupec')).nahrany, false, 'z objednávky, ne jen z nahrání');
    assert.equal(prijemci.find((p) => p.email === adresa('stary')).nahrany, true);

    await odhlasitAdresu(sql, shopId, adresa('stary'), 'odkaz');
    assert.deepEqual(await prehledPrijemcu(sql, shopId, 'zakaznici'), { celkem: 2, odhlaseno: 1, neovereno: 0, nahrano: 0, budou: 1 });

    const [x] = await sql`
      INSERT INTO rozesilky (shop_id, segment, predmet, nadpis, text) VALUES (${shopId}, 'zakaznici', 'P', 'N', 'T') RETURNING id`;
    assert.deepEqual(await spustRozeslani(sql, x.id), { pocet: 1 });
    const zapsani = await sql`SELECT email FROM rozesilky_prijemci WHERE rozesilka_id = ${x.id}`;
    assert.deepEqual(emaily(zapsani), [adresa('kupec')], 'odhlášený ani storno nedostane nic');
  });

  test('segment souhlas: účet e-shopu se souhlasem a nahraný souhlas', async () => {
    const shopId = await eshop();
    const kontakt = async (jmeno, { registrovany = true, aktivni = true, souhlas = true } = {}) => {
      const id = `tst-pub-c-${r}-${uklid.kontakty.length}`;
      await sql`INSERT INTO crm_contacts (id, email, first_name) VALUES (${id}, ${adresa(jmeno)}, ${jmeno})`;
      uklid.kontakty.push(id);
      await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active, marketing_consent)
                VALUES (${id}, ${shopId}, ${registrovany}, ${aktivni}, ${souhlas})`;
    };
    await kontakt('souhlasi');
    await kontakt('nesouhlasi', { souhlas: false });
    await kontakt('neaktivni', { aktivni: false });
    await kontakt('host', { registrovany: false });
    await nahrajKontakty(sql, shopId, [
      { email: adresa('newsletter'), jmeno: '', objednavek: 0, posledni_objednavka: null, souhlas_at: '2016-09-22', odhlaseno: false, firma: false },
      { email: adresa('bez-souhlasu'), jmeno: '', objednavek: 3, posledni_objednavka: null, souhlas_at: null, odhlaseno: false, firma: false },
    ], { zdroj: 'Newsletter' });
    assert.deepEqual(emaily(await SEGMENTY.souhlas.prijemci(sql, shopId)), [adresa('newsletter'), adresa('souhlasi')].sort());
  });

  test('segment souhlas u Toneráčku: souhlas na kontaktu registrovaného účtu', async () => {
    const [ton] = await sql`SELECT id FROM shops WHERE slug = 'toneracek'`;
    assert.ok(ton, 'migrace 030 zakládá Toneráček');
    const kontakt = async (jmeno, { registrovany = true, aktivni = true, souhlas = true } = {}) => {
      const id = `tst-pub-t-${r}-${uklid.kontakty.length}`;
      await sql`INSERT INTO crm_contacts (id, email, first_name, is_registered, active, marketing_consent)
                VALUES (${id}, ${adresa(jmeno)}, ${jmeno}, ${registrovany}, ${aktivni}, ${souhlas})`;
      uklid.kontakty.push(id);
    };
    await kontakt('t-souhlasi');
    await kontakt('t-nesouhlasi', { souhlas: false });
    await kontakt('t-neregistrovany', { registrovany: false });
    await kontakt('t-neaktivni', { aktivni: false });
    const moje = new Set([adresa('t-souhlasi'), adresa('t-nesouhlasi'), adresa('t-neregistrovany'), adresa('t-neaktivni')]);
    const vybrane = (await SEGMENTY.souhlas.prijemci(sql, ton.id)).filter((p) => moje.has(p.email));
    assert.deepEqual(emaily(vybrane), [adresa('t-souhlasi')]);

    const jiny = await eshop();
    const uJineho = (await SEGMENTY.souhlas.prijemci(sql, jiny)).filter((p) => moje.has(p.email));
    assert.deepEqual(uJineho, [], 'souhlas Toneráčku na kontaktu neplatí pro jiný e-shop');
  });

  test('segment zákazníci a registrovaní: nákupy, nahraní zákazníci a všechny účty e-shopu, bez pletařek', async () => {
    const shopId = await eshop();
    const jinyShop = await eshop();
    const ucet = async (jmeno, { shop = shopId, registrovany = true, aktivni = true, pletarka = null } = {}) => {
      const id = `tst-pub-u-${r}-${uklid.kontakty.length}`;
      await sql`INSERT INTO crm_contacts (id, email, first_name) VALUES (${id}, ${` ${adresa(jmeno).toUpperCase()}`}, ${jmeno})`;
      uklid.kontakty.push(id);
      await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active, marketing_consent)
                VALUES (${id}, ${shop}, ${registrovany}, ${aktivni}, FALSE)`;
      if (pletarka) {
        await sql`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj, stav, profil_smazan_at)
                  VALUES (${`tst-pub-p-${id}`}, ${id}, ${shop}, '2028-12-31', 'obsluha', ${pletarka.stav ?? 'spolupracuje'}, ${pletarka.smazana ? new Date() : null})`;
      }
    };
    await objednavka(shopId, adresa('host'));                       // nakoupil bez registrace
    await objednavka(shopId, adresa('storno'), 'Stornována');
    await ucet('registrovany');                                     // účet bez nákupu a bez souhlasu
    await ucet('ucet-a-nakup');
    await objednavka(shopId, adresa('ucet-a-nakup'));
    await ucet('neaktivni', { aktivni: false });
    await ucet('bez-registrace', { registrovany: false });
    await ucet('pletarka', { pletarka: {} });
    await objednavka(shopId, adresa('pletarka'));                   // pletařka, která i nakoupila
    await ucet('nespolupracuje', { pletarka: { stav: 'nespolupracuje' } });
    await ucet('smazana-pletarka', { pletarka: { smazana: true } }); // profil smazaný, účet zůstal
    await ucet('cizi-ucet', { shop: jinyShop });
    await nahrajKontakty(sql, shopId, [
      { email: adresa('stary'), jmeno: '', objednavek: 1, posledni_objednavka: '2018-01-01', souhlas_at: null, odhlaseno: false, firma: false },
      { email: adresa('odberatel'), jmeno: '', objednavek: 0, posledni_objednavka: null, souhlas_at: '2018-05-29', odhlaseno: false, firma: false },
      { email: adresa('pletarka'), jmeno: '', objednavek: 2, posledni_objednavka: null, souhlas_at: null, odhlaseno: false, firma: false },
    ], { zdroj: 'Starý obchod' });

    const prijemci = await SEGMENTY.zakaznici_a_ucty.prijemci(sql, shopId);
    assert.deepEqual(emaily(prijemci),
      [adresa('host'), adresa('registrovany'), adresa('ucet-a-nakup'), adresa('smazana-pletarka'), adresa('stary')].sort());
    assert.equal(prijemci.find((p) => p.email === adresa('stary')).nahrany, true);
    assert.equal(prijemci.find((p) => p.email === adresa('registrovany')).nahrany, false);

    // Segment vsichni (migrace 121): totéž i s pletařkami, neaktivní a cizí účet ani storno ne.
    assert.deepEqual(emaily(await SEGMENTY.vsichni.prijemci(sql, shopId)),
      [...emaily(prijemci), adresa('pletarka'), adresa('nespolupracuje')].sort());

    await odhlasitAdresu(sql, shopId, adresa('host'), 'pokladna');
    assert.deepEqual(await prehledPrijemcu(sql, shopId, 'zakaznici_a_ucty'), { celkem: 5, odhlaseno: 1, neovereno: 0, nahrano: 1, budou: 4 });
    const [x] = await sql`
      INSERT INTO rozesilky (shop_id, segment, predmet, nadpis, text) VALUES (${shopId}, 'zakaznici_a_ucty', 'P', 'N', 'T') RETURNING id`;
    assert.deepEqual(await spustRozeslani(sql, x.id), { pocet: 4 });
    assert.match(SEGMENTY.zakaznici_a_ucty.proc({ name: 'Dílna', url: 'https://dilnavlnenka.cz' }), /nakupovali na dilnavlnenka\.cz nebo tam máte účet/);
  });

  test('segment zákazníci a registrovaní u Toneráčku: účet na kontaktu', async () => {
    const [ton] = await sql`SELECT id FROM shops WHERE slug = 'toneracek'`;
    const kontakt = async (jmeno, { registrovany = true, aktivni = true } = {}) => {
      const id = `tst-pub-tu-${r}-${uklid.kontakty.length}`;
      await sql`INSERT INTO crm_contacts (id, email, first_name, is_registered, active, marketing_consent)
                VALUES (${id}, ${adresa(jmeno)}, ${jmeno}, ${registrovany}, ${aktivni}, FALSE)`;
      uklid.kontakty.push(id);
    };
    await kontakt('tu-registrovany');
    await kontakt('tu-host', { registrovany: false });
    await kontakt('tu-neaktivni', { aktivni: false });
    const moje = new Set([adresa('tu-registrovany'), adresa('tu-host'), adresa('tu-neaktivni')]);
    const vybrane = (await SEGMENTY.zakaznici_a_ucty.prijemci(sql, ton.id)).filter((p) => moje.has(p.email));
    assert.deepEqual(emaily(vybrane), [adresa('tu-registrovany')]);
    const jiny = await eshop();
    assert.deepEqual((await SEGMENTY.zakaznici_a_ucty.prijemci(sql, jiny)).filter((p) => moje.has(p.email)), [], 'účet Toneráčku neplatí pro jiný e-shop');
  });

  test('nabídka segmentů: pletařky jen e-shopu, který je má', async () => {
    const shopId = await eshop();
    assert.deepEqual(await dostupneSegmenty(sql, shopId), ['zakaznici', 'zakaznici_a_ucty', 'vsichni', 'souhlas']);
    assert.deepEqual(await dostupneSegmenty(sql, shopId, 'pletarky'), ['pletarky', 'zakaznici', 'zakaznici_a_ucty', 'vsichni', 'souhlas'], 'uložená rozesílka si svůj segment nechá');
  });
});
