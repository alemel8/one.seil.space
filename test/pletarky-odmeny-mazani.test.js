// Nevyřízená odměna brání smazat profil pletařky i poptávku a zakázka se s ní
// nevrátí téže pletařce. Hlídá se:
//
//  - profil nejde smazat, dokud má pletařka nárok na odměnu, o které nikdo
//    nerozhodl, schválenou a nezaplacenou, nebo náš doklad bez PDF. Stejně
//    v CRM, po lhůtě uchování i z účtu v e-shopu, a nic se u toho nezmění;
//  - jakmile je vyřízená, smazat jde. Odměna, doklad a snímek zůstanou, údaje
//    k výplatě zmizí, i když po vyřazené pletařce zůstane záznam;
//  - poptávka totéž, i když profil nebo oslovení už nejsou;
//  - návrat zakázky zruší „bez odměny“ a připomínky začnou znovu, stejně jako po
//    vráceném výběru. Se schválenou odměnou se zakázka nevrátí;
//  - mazání a návrat proti schválení, Už vyplaceno a Bez odměny: odměna se neztratí.
//
// Potřebuje místní databázi a běžící server, pošta je naoko. Po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-odmeny-mazani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { apiEshopu } from './pomocnici/api-eshopu.js';
import { drzet, frontaZa, soubeh } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { DNES, NOW, S_VYUCTOVANIM, UDAJE, den, kdy, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { bezOdmeny, priraditFakturu, schvalitOdmenu, uzVyplaceno, zapsatPlatbu, zrusitOdmenu } from '../src/pletarky-odmeny.js';
import { nastavStav, smazatPletarku } from '../src/pletarky.js';
import { vratitVyber, vratitZakazku } from '../src/pletarky-vraceni.js';

const POPTAVKY = '/ucetnictvi/poptavky';
const CRM = '/crm/pletarky';
const HLASKA_CRM = 'Pletařka má rozpracovanou zakázku nebo nevyplacenou odměnu. Profil půjde smazat, až bude poptávka hotová nebo zrušená a odměna vyplacená. Když už to tak je, zkuste to za 10 minut, dokončuje se ještě doklad nebo závazné potvrzení.';
const HLASKA_POPTAVKY = 'K poptávce patří nevyřízená odměna pletařce. Nejdřív ji vyřiďte v Účetnictví → Odměny pletařkám.';
const NEJDE = { chyba: 'aktivni-zakazka' };
const DUVOD = 'Domluveno po telefonu';

/** Zakázka zrušená dřív, než kus někam odešel. Se závazným potvrzením za ni patří část odměny. */
const ZRUSENA = Object.freeze({ stav: 'zrusena', osloveni: Object.freeze({ stav: 'zrusena', predano_at: null, doruceno_at: null, rozhodnuto_at: kdy(-2) }) });
const BEZ_SMLOUVY = Object.freeze({ potvrzeno_at: null, potvrzeni: null });

describe('odměna a mazání', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let api; let spravce;

  before(async () => {
    await serverBezi();
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    api = await apiEshopu(sql, shop);
    spravce = await od.clovek({ is_admin: true }, { 'ucetnictvi.poptavky-vse': true });
  });
  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM notification_log WHERE event_type = 'pletarky_odmena' AND split_part(event_key, ':', 2) IN (
      SELECT o.id::text FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id WHERE q.shop_id = ${shop.id})`;
    await sql`DELETE FROM pletarky_archiv WHERE shop_id = ${shop.id}`;
    await od.uklid();
    await sql.end();
  });

  const hotova = (volby = {}) => od.zakazka(shop, { stav: 'hotova', ...volby });
  const nic = (x) => bezOdmeny(sql, { osloveniId: x.o, duvod: DUVOD, now: NOW });
  const posta = () => ({ znacka: async () => ({ brand: shop }), posli: async () => ({ id: 'x' }) });
  /** Všechno, co se při odmítnutém mazání nesmí změnit: profil, jeho údaje, oslovení, poptávka a odměny. */
  const vse = async (x) => (await sql`
    SELECT to_jsonb(p) - 'modified_at' AS profil, to_jsonb(v) AS udaje, to_jsonb(q) AS poptavka,
           (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM poptavky_pletarky o WHERE o.pletarka_id = p.id) AS osloveni,
           (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM pletarky_odmeny m WHERE m.pletarka_id = p.id) AS odmeny
      FROM pletarky p LEFT JOIN pletarky_vyplatni_udaje v ON v.pletarka_id = p.id LEFT JOIN poptavky q ON q.id = ${x.p.id}
     WHERE p.id = ${x.pl.id}`)[0];
  const existuje = async (tabulka, sloupec, id) => (await sql`SELECT 1 FROM ${sql(tabulka)} WHERE ${sql(sloupec)} = ${id}`).length > 0;

  // ── Profil ───────────────────────────────────────────────────

  /** Všechny cesty, kterými jde profil smazat. Každá vrací, co odpoví na odmítnutí. */
  const CESTY = {
    'smazání': (x) => smazatPletarku(sql, x.pl.id),
    'úplné smazání': (x) => smazatPletarku(sql, x.pl.id, { uplne: true }),
    'CRM': async (x) => (await spravce.post(`${CRM}/${x.pl.id}/smazat`)).headers.get('location'),
    'účet v e-shopu': async (x) => { const { status, telo } = await api.post(`/pletarky/${x.pl.contact_id}/odvolat`, {}); return [status, telo]; },
  };
  const ODPOVEDI = {
    'smazání': async () => NEJDE,
    'úplné smazání': async () => NEJDE,
    'CRM': async (x) => `${await verejna(sql, `${CRM}/${x.pl.id}`)}?error=aktivni-zakazka`,
    'účet v e-shopu': async () => [409, { error: 'Pletařka má rozpracovanou zakázku nebo nevyplacenou odměnu', kod: 'aktivni-zakazka' }],
  };

  test('profil nejde smazat žádnou cestou, dokud odměna není vyřízená, a nic se nezmění', async () => {
    const odpojena = await hotova();
    const { id: drivZaplacena } = await od.schval(odpojena);
    await od.odpojPlatbu(await od.vyrid(drivZaplacena));
    const vlastni = await hotova({ profil: { ico: '27082440' } });
    assert.equal((await priraditFakturu(sql, { osloveniId: vlastni.o, invoiceId: (await od.faktura()).id, now: NOW })).ok, true);
    const schvalena = await hotova();
    await od.schval(schvalena);
    const vyuctovani = await hotova(S_VYUCTOVANIM);
    await od.schval(vyuctovani);
    const bezPdf = await hotova();
    await od.zaplat(await od.odmena((await od.schval(bezPdf)).id));
    const zrusenyDoklad = await hotova();
    assert.equal((await zrusitOdmenu(sql, { id: (await od.schval(zrusenyDoklad)).id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);

    const pripady = {
      'předaný kus, o odměně nikdo nerozhodl': await hotova(),
      'zrušená se závazným potvrzením': await od.zakazka(shop, ZRUSENA),
      'vyměněná po dohodě': await od.zakazka(shop, { osloveni: { ...ZRUSENA.osloveni, duvod_zruseni: 'dohoda' } }),
      'zrušená bez potvrzení, kus předala': await od.zakazka(shop, { stav: 'zrusena', osloveni: { stav: 'zrusena', ...BEZ_SMLOUVY, doruceno_at: null } }),
      'zrušená bez potvrzení, kus už zákazník má': await od.zakazka(shop, { stav: 'zrusena', osloveni: { stav: 'zrusena', ...BEZ_SMLOUVY, predano_at: null } }),
      'doklad zrušený, zakázka zase čeká': zrusenyDoklad,
      'schválený Doklad o odměně': schvalena,
      'schválené vyúčtování': vyuctovani,
      'přiřazená její faktura': vlastni,
      'platbu někdo odpojil': odpojena,
      'zaplacená, ale doklad ještě nemá PDF': bezPdf,
    };
    for (const [popis, x] of Object.entries(pripady)) {
      const pred = await vse(x);
      for (const [cesta, smaz] of Object.entries(CESTY)) assert.deepEqual(await smaz(x), await ODPOVEDI[cesta](x), `${popis}: ${cesta}`);
      assert.deepEqual(await vse(x), pred, `${popis}: nic se nezměnilo`);
    }
    const html = await (await spravce.get(await ODPOVEDI.CRM(pripady['schválený Doklad o odměně']))).text();
    assert.ok(html.includes(HLASKA_CRM));
  });

  test('ani po lhůtě uchování, u vyřazené a u e-shopu, který mezitím vypnul výrobní kroky', async () => {
    const poLhute = await hotova();
    await sql`UPDATE pletarky SET smazat_po = '2026-01-01' WHERE id = ${poLhute.pl.id}`;
    assert.equal(await CESTY.CRM(poLhute), await ODPOVEDI.CRM(poLhute));

    const vyrazena = await hotova();
    assert.equal((await nastavStav(sql, vyrazena.pl.id, 'nespolupracuje')).zmeneno, true);
    for (const cesta of Object.keys(CESTY)) assert.deepEqual(await CESTY[cesta](vyrazena), await ODPOVEDI[cesta](vyrazena), `vyřazená: ${cesta}`);

    const vypnuty = await od.eshop();
    const x = await od.zakazka(vypnuty, { stav: 'hotova', osloveni: BEZ_SMLOUVY });
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${vypnuty.id}`;
    assert.deepEqual(await smazatPletarku(sql, x.pl.id), NEJDE);
    assert.equal((await spravce.post(`${POPTAVKY}/${x.p.id}/smazat`)).headers.get('location'), await verejna(sql, `${POPTAVKY}/${x.p.id}?smazatError=odmena`));
  });

  test('odměna, na kterou nárok není, nebo už je vyřízená, smazání nebrání; doklad i snímek zůstanou a údaje k výplatě zmizí', async () => {
    const zaplacena = async (volby) => { const x = await hotova(volby); const { id } = await od.schval(x); await od.vyrid(id); return x; };
    const vlastni = await hotova({ profil: { ico: '27082440' } });
    const f = await od.faktura();
    assert.equal((await priraditFakturu(sql, { osloveniId: vlastni.o, invoiceId: f.id, now: NOW })).ok, true);
    await od.zaplat({ invoice_id: f.id });
    const drive = await hotova();
    const u = await od.uctenka();
    assert.equal((await uzVyplaceno(sql, { osloveniId: drive.o, receiptId: u.id, castka: 800, kVyplate: 800, vyplacenoDne: DNES, now: NOW })).ok, true);
    const jinak = await hotova();
    const { id: jinakId } = await od.schval(jinak);
    await sql`UPDATE receipts SET attachment_path = 'odmena.pdf' WHERE id = ${(await od.odmena(jinakId)).receipt_id}`;
    assert.equal((await zapsatPlatbu(sql, { id: jinakId, dne: DNES, duvod: DUVOD, now: NOW })).ok, true);
    const bez = await hotova();
    assert.equal((await nic(bez)).ok, true);

    const pripady = {
      'zaplacený Doklad o odměně': await zaplacena(),
      'zaplacené vyúčtování': await zaplacena(S_VYUCTOVANIM),
      'zaplacená její faktura, bez PDF': vlastni,
      'zaplacená jinak': jinak,
      'Už vyplaceno, bez PDF': drive,
      'Bez odměny': bez,
      'neozývala se a lhůta uplynula': await od.zakazka(shop, {
        osloveni: { ...ZRUSENA.osloveni, duvod_zruseni: 'neozyva', ...smlouva({ termin: den(-40) }), termin: den(-40) },
      }),
      'nabídku vybral někdo jiný': await od.zakazka(shop, { osloveni: { stav: 'nevybrana', ...BEZ_SMLOUVY, predano_at: null, doruceno_at: null } }),
      'rezervace zrušená před potvrzením': await od.zakazka(shop, { stav: 'zrusena', osloveni: { ...ZRUSENA.osloveni, ...BEZ_SMLOUVY } }),
    };
    let poradi = 0;
    for (const [popis, x] of Object.entries(pripady)) {
      // Střídavě: profil zmizí celý, nebo po vyřazené pletařce zůstane záznam.
      const zbude = poradi++ % 2 === 1;
      if (zbude) await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${x.pl.id}`;
      const pred = (await vse(x)).odmeny;
      const v = await smazatPletarku(sql, x.pl.id);
      assert.deepEqual([v.ok, v.zachovanZaznam], [true, zbude], popis);
      assert.deepEqual([await existuje('pletarky', 'id', x.pl.id), await existuje('pletarky_vyplatni_udaje', 'pletarka_id', x.pl.id)], [zbude, false], popis);
      const po = await sql`SELECT to_jsonb(m) AS odmena FROM pletarky_odmeny m WHERE pletarka_id = ${x.pl.id} ORDER BY id`;
      assert.deepEqual(po.map((r) => r.odmena), pred ?? [], `${popis}: odměna se nezměnila`);
      for (const { odmena } of po) {
        if (odmena.receipt_id) assert.ok(await existuje('receipts', 'id', odmena.receipt_id), popis);
        if (odmena.invoice_id) assert.ok(await existuje('accounting_invoices', 'id', odmena.invoice_id), popis);
      }
    }
    // Snímek na dokladu má pořád, komu a kam se platilo.
    const { prijemce } = await od.odmena((await od.odmeny(pripady['zaplacený Doklad o odměně']))[0].id);
    assert.deepEqual([prijemce.jmeno, prijemce.ulice, prijemce.ucet], [UDAJE.jmeno, UDAJE.ulice, UDAJE.ucet]);
  });

  test('po vyřízení odměny projde i zrušení registrace z účtu a z CRM', async () => {
    const x = await hotova();
    const { id } = await od.schval(x);
    await od.vyrid(id);
    assert.deepEqual(await CESTY['účet v e-shopu'](x), [200, { ok: true, archivovano: true }]);
    const y = await hotova();
    assert.equal((await nic(y)).ok, true);
    assert.match(await CESTY.CRM(y), /^\/crm\/pletarky\?smazano=archiv$/);
    for (const z of [x, y]) assert.equal(await existuje('pletarky_vyplatni_udaje', 'pletarka_id', z.pl.id), false);
  });

  // ── Poptávka ─────────────────────────────────────────────────

  const smazPoptavku = async (x) => (await spravce.post(`${POPTAVKY}/${x.p.id}/smazat`)).headers.get('location');
  const detail = async (x) => (await spravce.get(await verejna(sql, `${POPTAVKY}/${x.p.id}`))).text();
  const nejdeSmazat = async (x, popis) => {
    assert.equal(await smazPoptavku(x), await verejna(sql, `${POPTAVKY}/${x.p.id}?smazatError=odmena`), popis);
    assert.ok((await detail(x)).includes(`Smazat teď nejde. ${HLASKA_POPTAVKY}`), popis);
  };

  test('poptávku nejde smazat, dokud odměna za ni není vyřízená; odměna, doklad i historie o ní pak zůstanou', async () => {
    // Bez smlouvy v archivu a u oslovení: smlouva by poptávku držela sama.
    const cekaNaSchvaleni = await hotova({ osloveni: BEZ_SMLOUVY });
    await nejdeSmazat(cekaNaSchvaleni, 'o odměně nikdo nerozhodl');
    const { id } = await od.schval(cekaNaSchvaleni);
    await nejdeSmazat(cekaNaSchvaleni, 'schválená nezaplacená');
    const html = await (await spravce.get(await verejna(sql, `${POPTAVKY}/${cekaNaSchvaleni.p.id}?smazatError=odmena`))).text();
    assert.ok(html.includes(`Poptávka se nesmazala: ${HLASKA_POPTAVKY}`));
    await od.vyrid(id);
    const pred = await od.odmena(id);
    assert.equal(await smazPoptavku(cekaNaSchvaleni), `${POPTAVKY}?smazano=1`);
    assert.deepEqual(await od.odmena(id), pred, 'odměna i odkaz na doklad zůstaly');
    assert.ok(await existuje('receipts', 'id', pred.receipt_id));

    // Otevřená poptávka s předaným kusem: zrušit ji by odměnu nevyřešilo, proto se napřed řekne odměna.
    const otevrena = await od.zakazka(shop, { osloveni: BEZ_SMLOUVY });
    await nejdeSmazat(otevrena, 'otevřená s předaným kusem');
    assert.equal((await nic(otevrena)).ok, true);
    assert.equal(await smazPoptavku(otevrena), await verejna(sql, `${POPTAVKY}/${otevrena.p.id}?smazatError=pletarky`));

    // Nárok jedné ze dvou pletařek po výměně stačí.
    const vymenena = await od.zakazka(shop, { stav: 'hotova', osloveni: { stav: 'zrusena', ...BEZ_SMLOUVY, doruceno_at: null, duvod_zruseni: 'dohoda' } });
    const nova = await od.dalsi(vymenena, { osloveni: { predano_at: kdy(-3), doruceno_at: kdy(-1) } });
    assert.equal((await nic(nova)).ok, true);
    await nejdeSmazat(vymenena, 'odměna té první');
    assert.equal((await nic(vymenena)).ok, true);
    assert.equal(await smazPoptavku(vymenena), `${POPTAVKY}?smazano=1`);
  });

  test('schválená nezaplacená odměna brání smazat poptávku, i když oslovení po smazaném profilu už není', async () => {
    const x = await hotova({ osloveni: BEZ_SMLOUVY });
    const { id } = await od.schval(x);
    const platba = await od.vyrid(id);
    assert.equal((await smazatPletarku(sql, x.pl.id)).ok, true);
    assert.equal(await existuje('poptavky_pletarky', 'id', x.o), false);
    await od.odpojPlatbu(platba);
    await nejdeSmazat(x, 'platbu někdo odpojil');
    assert.equal((await zrusitOdmenu(sql, { id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);
    assert.equal(await smazPoptavku(x), `${POPTAVKY}?smazano=1`);
    assert.equal((await od.odmena(id)).stav, 'storno');
  });

  // ── Návrat zakázky ───────────────────────────────────────────

  /** Potvrzená zakázka zrušená výměnou, poptávka je dál Objednaná. */
  const vymenena = (osloveni = {}) => od.zakazka(shop, { stav: 'objednana', osloveni: { ...ZRUSENA.osloveni, duvod_zruseni: 'chyba', ...osloveni } });
  const navrat = (x, volby = {}, db = sql) => vratitZakazku(db, { osloveniId: x.o, now: NOW, ...posta(), ...volby });
  const stavOsloveni = async (x) => (await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${x.o}`)[0].stav;
  const pripominky = async (x) => (await sql`SELECT event_key FROM notification_log WHERE event_type = 'pletarky_odmena' AND event_key LIKE ${`odmena:${x.o}:%`} ORDER BY id`).map((r) => r.event_key);

  test('návrat zakázky, která měla být bez odměny: odměna za ni zase patří, v historii to je a připomínky začnou znovu', async () => {
    const x = await vymenena();
    const { id } = await nic(x);
    const cizi = await vymenena();
    for (const z of [x, cizi]) {
      await sql`INSERT INTO notification_log (event_type, event_key, message) VALUES ('pletarky_odmena', ${`odmena:${z.o}:schvalit`}, 'Schvalte odměnu.')`;
    }
    const kdo = await od.uzivatel();
    const v = await navrat(x, { uzivatelId: kdo });
    assert.deepEqual([v.ok, v.vybrana, await stavOsloveni(x)], [true, true, 'vybrana']);
    const o = await od.odmena(id);
    assert.deepEqual([o.stav, o.zrusil, o.zruseno_at, o.duvod_zruseni], ['storno', kdo, NOW, 'Zakázka vrácená téže pletařce']);
    assert.deepEqual((await od.udalosti(x)).map((e) => [e.text, e.detail.krok, e.created_by]),
      [['Zakázka je bez odměny', 'neni', null], ['Zakázka je zase s odměnou', 'storno', kdo]]);
    assert.deepEqual([await pripominky(x), (await pripominky(cizi)).length], [[], 1], 'jen připomínky téhle zakázky');
    // Dokončí ji a odměnu dostane jako každá jiná.
    await sql`UPDATE poptavky_pletarky SET predano_at = ${kdy(-20)}, doruceno_at = ${kdy(-16)} WHERE id = ${x.o}`;
    await sql`UPDATE poptavky SET stav = 'odeslana_zakaznikovi' WHERE id = ${x.p.id}`;
    assert.equal((await od.schval(x)).ok, true);
  });

  test('výběr vrácený mezi nabídky: připomínky k odměně začnou znovu, i když ji potom vyberou zase', async () => {
    const x = await od.zakazka(shop, { stav: 'objednana', osloveni: { ...BEZ_SMLOUVY, predano_at: null, doruceno_at: null } });
    // Předaný kus tu někdo zapsal omylem, připomínka odešla a zápis se opravil.
    await sql`INSERT INTO notification_log (event_type, event_key, message) VALUES ('pletarky_odmena', ${`odmena:${x.o}:schvalit`}, 'Schvalte odměnu.')`;
    const v = await vratitVyber(sql, { osloveniId: x.o, duvod: 'omyl', now: NOW, ...posta() });
    assert.deepEqual([v.ok, await stavOsloveni(x), await pripominky(x)], [true, 'nabidla', []], JSON.stringify(v));
  });

  test('se schválenou odměnou se zakázka nevrátí, ani po zaplacení; po zrušení dokladu ano', async () => {
    const x = await vymenena();
    const { id } = await od.schval(x, { duvod: DUVOD });
    const beze = async (popis) => {
      const pred = await vse(x);
      assert.deepEqual(await navrat(x), { chyba: 'konflikt', duvod: 'odmena' }, popis);
      assert.deepEqual(await vse(x), pred, popis);
    };
    await beze('schválená');
    const platba = await od.vyrid(id);
    await beze('zaplacená');
    await od.odpojPlatbu(platba);
    assert.equal((await zrusitOdmenu(sql, { id, duvod: DUVOD, now: NOW, ...posta() })).ok, true);
    assert.equal((await navrat(x)).ok, true);

    // Bez závazného potvrzení je věta o předaném kusu jediná, i když je o odměně rozhodnuto.
    const predala = await vymenena({ ...BEZ_SMLOUVY, predano_at: kdy(-20) });
    assert.equal((await nic(predala)).ok, true);
    assert.deepEqual(await navrat(predala), { chyba: 'konflikt', duvod: 'predano' });
    assert.equal((await od.odmeny(predala))[0].stav, 'neni');

    // Schválená odměna se řekne, až když návratu nebrání nic jiného: doklad by se rušil zbytečně.
    const smazana = await vymenena();
    await od.vyrid((await od.schval(smazana, { duvod: DUVOD })).id);
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${smazana.pl.id}`;
    assert.equal((await smazatPletarku(sql, smazana.pl.id)).zachovanZaznam, true);
    assert.deepEqual(await navrat(smazana), { chyba: 'konflikt', duvod: 'pletarka' });
  });

  test('když návrat spadne, zůstane i „bez odměny“ a připomínky', async () => {
    const x = await vymenena();
    await nic(x);
    await sql`INSERT INTO notification_log (event_type, event_key, message) VALUES ('pletarky_odmena', ${`odmena:${x.o}:schvalit`}, 'Schvalte odměnu.')`;
    // Uživatel, který neexistuje: událost do historie poptávky neprojde cizím klíčem.
    await assert.rejects(navrat(x, { uzivatelId: 2_000_000_000 }), (e) => e.code === '23503');
    assert.deepEqual([await stavOsloveni(x), (await od.odmeny(x))[0].stav, (await pripominky(x)).length], ['zrusena', 'neni', 1]);
  });

  // ── Souběhy ──────────────────────────────────────────────────

  const zamekProfilu = (x) => (tx) => tx`SELECT 1 FROM pletarky WHERE id = ${x.pl.id} FOR UPDATE`;
  const zamekPoptavky = (x) => (tx) => tx`SELECT 1 FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`;
  /** Jako soubeh(), jen práci může dělat i server, jehož spojení test nezná. `prace` = { název: práce(db) }, vrací { název: výsledek }. */
  async function zaSebou(zamknout, prace) {
    const drzitel = await drzet(zamknout);
    const vlastni = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
    try {
      const behy = [];
      for (const [co, udelej] of Object.entries(prace)) {
        behy.push(udelej(vlastni).then((vysledek) => [co, vysledek]));
        assert.ok(await frontaZa(sql, drzitel.pid, behy.length), `${co} čeká na zámek`);
      }
      await drzitel.pustit();
      return Object.fromEntries(await Promise.all(behy));
    } finally {
      await drzitel.konec();
      await vlastni.end({ timeout: 5 });
    }
  }

  test('vyřízení odměny a smazání profilu naráz: smaže se, jen když je odměna zapsaná dřív', async () => {
    const zapisy = {
      'Bez odměny': (x) => (s) => bezOdmeny(s, { osloveniId: x.o, duvod: DUVOD, now: NOW }),
      'Už vyplaceno': (x, u) => (s) => uzVyplaceno(s, { osloveniId: x.o, receiptId: u.id, castka: 800, kVyplate: 800, vyplacenoDne: DNES, now: NOW }),
    };
    for (const [popis, zapis] of Object.entries(zapisy)) {
      const x = await hotova();
      const [zapsano, smazano] = await soubeh(sql, zamekProfilu(x), [zapis(x, await od.uctenka()), (s) => smazatPletarku(s, x.pl.id, { uplne: true })]);
      assert.deepEqual([zapsano.ok, smazano.ok], [true, true], popis);
      assert.equal((await od.odmeny(x)).length, 1, popis);

      const y = await hotova();
      const [driv, potom] = await soubeh(sql, zamekProfilu(y), [(s) => smazatPletarku(s, y.pl.id, { uplne: true }), zapis(y, await od.uctenka())]);
      assert.deepEqual([driv, potom.ok], [NEJDE, true], `${popis}, mazání dřív`);
      assert.equal(await existuje('pletarky', 'id', y.pl.id), true);
    }
  });

  test('návrat zakázky a zápis odměny naráz: nikdy nezůstane vybraná s odměnou, která platila pro zrušenou', async () => {
    const zapisy = {
      schválení: { zapis: (x) => (s) => od.schval(x, { duvod: DUVOD }, s), poZapisu: { chyba: 'konflikt', duvod: 'odmena' } },
      'Bez odměny': { zapis: (x) => (s) => bezOdmeny(s, { osloveniId: x.o, duvod: DUVOD, now: NOW }), poZapisu: 'vrátí' },
    };
    for (const [popis, { zapis, poZapisu }] of Object.entries(zapisy)) {
      const x = await vymenena();
      const [zapsano, vraceno] = await soubeh(sql, zamekPoptavky(x), [zapis(x), (s) => navrat(x, {}, s)]);
      assert.equal(zapsano.ok, true, popis);
      if (poZapisu === 'vrátí') {
        assert.deepEqual([vraceno.ok, await stavOsloveni(x), (await od.odmeny(x)).map((o) => o.stav)], [true, 'vybrana', ['storno']], popis);
      } else {
        assert.deepEqual([vraceno, await stavOsloveni(x), (await od.odmeny(x)).map((o) => o.stav)], [poZapisu, 'zrusena', ['schvalena']], popis);
      }

      const y = await vymenena();
      const [driv, potom] = await soubeh(sql, zamekPoptavky(y), [(s) => navrat(y, {}, s), zapis(y)]);
      assert.deepEqual([driv.ok, potom, await od.odmeny(y)], [true, { chyba: 'konflikt', duvod: 'narok' }, []], `${popis}, návrat dřív`);
    }

    // „Bez odměny“ někdo ruší ručně a zároveň se zakázka vrací: zruší se jednou.
    const z = await vymenena();
    const { id } = await nic(z);
    const [zruseno, vraceno] = await soubeh(sql, zamekPoptavky(z), [
      (s) => zrusitOdmenu(s, { id, duvod: DUVOD, now: NOW, ...posta() }), (s) => navrat(z, {}, s)]);
    assert.deepEqual([zruseno.ok, vraceno.ok, (await od.odmena(id)).duvod_zruseni], [true, true, DUVOD]);
    assert.deepEqual((await od.udalosti(z)).map((e) => e.text), ['Zakázka je bez odměny', 'Zakázka zase čeká na odměnu']);
  });

  test('schválení a smazání poptávky naráz: odměna vznikne a poptávka zůstane', async () => {
    for (const driv of ['schvaleni', 'smazani']) {
      const x = await hotova({ osloveni: BEZ_SMLOUVY });
      const { doklad: druh, zmeneno } = await od.stranka(x);
      const schvaleni = (s) => schvalitOdmenu(s, { osloveniId: x.o, castka: 800, druh, zmeneno, now: NOW });
      const smazani = () => smazPoptavku(x);
      const v = await zaSebou(zamekPoptavky(x), driv === 'schvaleni' ? { schvaleni, smazani } : { smazani, schvaleni });
      assert.equal(v.schvaleni.ok, true, driv);
      assert.equal(v.smazani, await verejna(sql, `${POPTAVKY}/${x.p.id}?smazatError=odmena`), driv);
      assert.equal((await od.odmeny(x)).length, 1, driv);
    }
  });
});
