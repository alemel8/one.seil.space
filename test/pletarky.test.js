// Jádro pletařek (src/pletarky.js) přímo nad lokální databází, bez HTTP:
// založení účtu a profilu, seznam CRM → Pletařky s filtry a počty, detail,
// uložení formuláře obsluhy, stav, potvrzení e-mailu, ukázky práce
// a smazání profilu i s pracemi z účtu. API pro e-shop hlídá
// test/pletarky-api.test.js, práce samotné test/pletarky-reference.test.js.
//
// Jen smyšlené údaje na doméně pletarky-test.cz; po sobě uklidí řádky
// i soubory ukázek a fotek.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import sharp from 'sharp';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import {
  registrujUcetEshopu, zalozPletarku, pletarkaDetail, seznamPletarek, poctyPletarek, ulozPletarku,
  nastavStav, potvrdEmail, smazatPletarku, pridejUkazku, smazatUkazku, ulozSouborUkazky, seznamProEshop,
  prodluzLhutu, UzRegistrovan, UzPletarka, LHUTA_MESICU, SLOUPCE_PROFILU, nazevSouboruUkazky,
} from '../src/pletarky.js';
import { pridejMesice } from '../src/poptavky.js';
import { prazskeDatum, jenDatum, pridejDny } from '../src/prazsky-cas.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('jméno souboru ukázky má náhodnou část', () => {
  const a = nazevSouboruUkazky();
  assert.match(a, /^pletarka-[0-9a-f]{16}$/);
  assert.notEqual(a, nazevSouboruUkazky());
});

describe('jádro pletařek nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const emaily = [];
  const objednavky = [];
  let sql; let shop;

  const email = (jmeno) => {
    const e = `pletarka-${jmeno}-${r}@pletarky-test.cz`;
    emaily.push(e);
    return e;
  };

  /** Účet e-shopu a profil pletařky v jedné transakci, jako registrace. */
  async function pletarka(jmeno, { udaje = {}, profil = {}, ...volby } = {}) {
    return sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, shop, { email: email(jmeno), jmeno: 'Testovací', prijmeni: `Pletařka ${jmeno}`, telefon: '+420 777 000 111', ...udaje });
      const p = await zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', novyUcet: ucet.novyUcet,
        profil: { dovednosti: ['svetry'], kapacita: '1', region: 'Vysočina', ...profil }, ...volby,
      });
      return { ...p, ucet };
    });
  }

  /** Práce z účtu s jednou fotkou, rovnou v tabulkách. Vrací řádek fotky. */
  async function praceSFotkou(p) {
    const soubor = await ulozSouborUkazky(Buffer.concat([PNG, crypto.randomBytes(8)]), 'image/png');
    const [prace] = await sql`
      INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh) VALUES (${p.id}, ${crypto.randomUUID()}, 'Svetr', 'svetry') RETURNING id`;
    const [fotka] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, sha256, category, pletarka_id, pletarka_reference_id)
      VALUES (${soubor.filename}, 'fotka.jpg', ${soubor.mime}, ${soubor.size}, ${soubor.sha}, 'reference', ${p.id}, ${prace.id})
      RETURNING id, path`;
    return fotka;
  }
  const pocetPraci = async (p) => (await sql`SELECT COUNT(*)::int AS n FROM pletarky_reference WHERE pletarka_id = ${p.id}`)[0].n;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-plet-jadro-${r}`}, ${`Test Jádro ${r}`}, 'https://www.pletarky-test.cz', TRUE, '', '')
      RETURNING *`;
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ${shop?.id ?? 0}`;
    if (objednavky.length) await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    if (shop) await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    for (const { path: soubor } of soubory) await deleteAttachment(soubor).catch(() => {});
    await sql.end();
  });

  test('účet e-shopu: nový, existující s volbou existujici, jinak UzRegistrovan; heslo jen u nového', async () => {
    const mail = email('ucet');
    let ucet = await sql.begin((tx) => registrujUcetEshopu(tx, shop, { email: mail.toUpperCase(), jmeno: 'Testovací' }, { pwdhash: '$2b$04$' + 'a'.repeat(53) }));
    assert.deepEqual([ucet.novy, ucet.novyUcet], [true, true]);
    let [radek] = await sql`SELECT password_backup FROM crm_contact_shops WHERE contact_id = ${ucet.contactId} AND shop_id = ${shop.id}`;
    assert.equal(radek.password_backup, `PWDHASH:$2b$04$${'a'.repeat(53)}`);

    const znovu = await sql.begin((tx) => registrujUcetEshopu(tx, shop, { email: mail }, { pwdhash: '$2b$04$' + 'b'.repeat(53), existujici: true }));
    assert.deepEqual(znovu, { contactId: ucet.contactId, novy: false, novyUcet: false });
    [radek] = await sql`SELECT password_backup FROM crm_contact_shops WHERE contact_id = ${ucet.contactId} AND shop_id = ${shop.id}`;
    assert.equal(radek.password_backup, `PWDHASH:$2b$04$${'a'.repeat(53)}`, 'existující účet si heslo nechá');

    await assert.rejects(sql.begin((tx) => registrujUcetEshopu(tx, shop, { email: mail })), UzRegistrovan);
    ucet = await sql.begin((tx) => registrujUcetEshopu(tx, shop, { email: email('ucet-bez-hesla') }));
    [radek] = await sql`SELECT password_backup FROM crm_contact_shops WHERE contact_id = ${ucet.contactId} AND shop_id = ${shop.id}`;
    assert.equal(radek.password_backup, '');
  });

  test('profil: výchozí stav a lhůta 2 roky od registrace, druhý profil k účtu UzPletarka', async () => {
    const p = await pletarka('profil');
    assert.equal(p.stav, 'spolupracuje');
    assert.equal(p.novy_ucet, true);
    assert.equal(jenDatum(p.smazat_po), pridejMesice(prazskeDatum(p.registrovana_at), LHUTA_MESICU));
    await assert.rejects(sql.begin((tx) => zalozPletarku(tx, { contactId: p.contact_id, shopId: shop.id, zdroj: 'obsluha' })), UzPletarka);

    const importovana = await pletarka('import', {
      zdroj: 'import', registrovanaAt: '2025-03-31T10:00:00Z', smazatPo: '2027-03-01', airtableIds: ['recA', 'recB'],
      stav: 'nespolupracuje', emailOverenAt: new Date('2025-04-01T08:00:00Z'), souhlasText: 'udělen 2025-03-31', souhlasAt: new Date('2025-03-31T10:00:00Z'),
    });
    const [radek] = await sql`SELECT * FROM pletarky WHERE id = ${importovana.id}`;
    assert.equal(radek.zdroj, 'import');
    assert.equal(radek.stav, 'nespolupracuje');
    assert.equal(jenDatum(radek.smazat_po), '2027-03-01');
    assert.deepEqual(radek.airtable_ids, ['recA', 'recB']);
    assert.equal(radek.registrovana_at.toISOString(), '2025-03-31T10:00:00.000Z');
  });

  test('seznam CRM: záložky, filtry, hledání a nákupy se slevou; počty nad týmž filtrem', async () => {
    const nova = await pletarka('sez-nova', { profil: { dovednosti: ['ponozky', 'cepice'], kapacita: '4+', region: 'Jižní Morava' }, udaje: { telefon: '+420 602 111 222' } });
    const stara = await pletarka('sez-stara', { registrovanaAt: new Date(Date.now() - 60 * 86_400_000), profil: { dovednosti: ['svetry'], kapacita: '1', region: 'Praha' } });
    const vyrazena = await pletarka('sez-vyrazena', { stav: 'nespolupracuje' });
    const poLhute = await pletarka('sez-lhuta', { smazatPo: '2020-01-01', registrovanaAt: '2018-01-01T00:00:00Z' });

    // Objednávka nové pletařky se slevou (řádek SLEVA-REG) a stornovaná se nepočítá.
    for (const [status, sleva] of [['Nová', -80], ['Stornována', -50]]) {
      const id = `test_plet_obj_${crypto.randomBytes(5).toString('hex')}`;
      objednavky.push(id);
      await sql`INSERT INTO shop_orders (id, shop_id, order_number, email, crm_contact_id, status)
                VALUES (${id}, ${shop.id}, ${id}, ${email('sez-nova')}, ${nova.contact_id}, ${status})`;
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price)
                VALUES (${id}, 'PRIZE-1', 'Merino', 2, 150), (${id}, 'SLEVA-REG', 'Sleva pro pletařky (8 %)', 1, ${sleva})`;
    }

    const ids = async (filtry) => (await seznamPletarek(sql, { shopId: shop.id, ...filtry })).map((x) => x.id);
    const vse = await ids({ zalozka: 'vse' });
    for (const p of [nova, stara, vyrazena, poLhute]) assert.ok(vse.includes(p.id));
    assert.ok(vse.indexOf(nova.id) < vse.indexOf(stara.id), 'od nejnovější registrace');

    assert.ok((await ids({ zalozka: 'nove' })).includes(nova.id));
    assert.equal((await ids({ zalozka: 'nove' })).includes(stara.id), false);
    assert.equal((await ids({ zalozka: 'spolupracuje' })).includes(vyrazena.id), false);
    assert.deepEqual((await ids({ zalozka: 'nespolupracuje' })).filter((id) => [nova.id, vyrazena.id].includes(id)), [vyrazena.id]);
    assert.deepEqual(await ids({ zalozka: 'ke-smazani' }), [poLhute.id]);

    assert.deepEqual(await ids({ dovednost: 'cepice' }), [nova.id]);
    assert.deepEqual(await ids({ kapacita: '4+' }), [nova.id]);
    assert.deepEqual(await ids({ region: 'morav' }), [nova.id]);
    assert.deepEqual(await ids({ region: '100%_' }), []);
    assert.deepEqual(await ids({ hledani: 'Pletařka sez-stara' }), [stara.id]);
    assert.deepEqual(await ids({ hledani: email('sez-nova') }), [nova.id]);
    assert.deepEqual(await ids({ hledani: '602111222' }), [nova.id], 'telefon i bez mezer');
    assert.deepEqual(await ids({ nakupy: true }), [nova.id]);

    const [radek] = await seznamPletarek(sql, { shopId: shop.id, hledani: email('sez-nova') });
    assert.equal(radek.nakupy_objednavek, 1);
    assert.equal(radek.nakupy_sleva, 80);
    assert.equal(radek.jmeno, 'Testovací');
    assert.equal(radek.telefon, '+420 602 111 222');
    assert.equal(radek.ma_heslo, false);

    const pocty = await poctyPletarek(sql, { shopId: shop.id });
    assert.equal(pocty.vse, (await seznamPletarek(sql, { shopId: shop.id }, { limit: 1000 })).length);
    assert.equal(pocty['ke-smazani'], 1);
    assert.deepEqual(await poctyPletarek(sql, { shopId: shop.id, nakupy: true }), { nove: 1, spolupracuje: 1, nespolupracuje: 0, 'ke-smazani': 0, vse: 1 });
  });

  test('detail a uložení formuláře obsluhy: jen sloupce z A4, stav, lhůta a vadná pole', async () => {
    const p = await pletarka('detail');
    // Lhůtu jde zkrátit, posunout za registraci + LHUTA_MESICU ne.
    const nejpozdeji = pridejMesice(prazskeDatum(p.registrovana_at), LHUTA_MESICU);
    const kratsi = pridejMesice(prazskeDatum(p.registrovana_at), 12);
    let d = await pletarkaDetail(sql, p.id);
    assert.equal(d.pletarka.email, email('detail'));
    assert.equal(d.pletarka.eshop_nazev, shop.name);
    assert.equal(d.ukazky.length, 0);
    assert.equal(await pletarkaDetail(sql, 'neexistuje'), null);

    let v = await ulozPletarku(sql, p.id, {
      dovednosti: ['detske', 'svetry'], kapacita: '', region: ' Brno ', o_sobe: 'Řádek 1\r\nŘádek 2', ico: '',
      stav: 'nespolupracuje', smazat_po: kratsi, poznamka_obsluhy: 'Volat odpoledne',
      email_overen_at: '2026-01-01', externi_id: 'podvrh', zdroj: 'import',
    }, { uzivatelId: null });
    assert.deepEqual(v.ok, true);
    assert.deepEqual(v.zmeneno.sort(), ['dovednosti', 'ico', 'kapacita', 'o_sobe', 'poznamka_obsluhy', 'region', 'smazat_po', 'stav']);
    d = await pletarkaDetail(sql, p.id);
    assert.deepEqual(d.pletarka.dovednosti, ['svetry', 'detske']);
    assert.equal(d.pletarka.region, 'Brno');
    assert.equal(d.pletarka.o_sobe, 'Řádek 1\nŘádek 2');
    assert.equal(d.pletarka.stav, 'nespolupracuje');
    assert.equal(jenDatum(d.pletarka.smazat_po), kratsi);
    assert.equal(d.pletarka.email_overen_at, null, 'stale sloupce se nečtou');
    assert.equal(d.pletarka.externi_id, null);
    assert.equal(d.pletarka.zdroj, 'obsluha');

    v = await ulozPletarku(sql, p.id, { ico: '12345678', smazat_po: '2029-02-30', kapacita: '10', region: 'Nemá se uložit' });
    assert.deepEqual(v, { chyby: { ico: 'ico', smazat_po: 'datum', kapacita: 'neznamy-kod' } });
    assert.equal((await pletarkaDetail(sql, p.id)).pletarka.region, 'Brno');
    v = await ulozPletarku(sql, p.id, { smazat_po: pridejMesice(nejpozdeji, 1), region: 'Nemá se uložit' });
    assert.deepEqual(v, { chyby: { smazat_po: 'po-lhute' } });
    assert.equal(jenDatum((await pletarkaDetail(sql, p.id)).pletarka.smazat_po), kratsi);
    assert.equal((await pletarkaDetail(sql, p.id)).pletarka.region, 'Brno');
    assert.equal(await ulozPletarku(sql, 'neexistuje', { region: 'x' }), null);

    assert.deepEqual(await nastavStav(sql, p.id, 'spolupracuje'), { zmeneno: true });
    assert.deepEqual(await nastavStav(sql, p.id, 'spolupracuje'), { zmeneno: false });
    assert.deepEqual(await nastavStav(sql, p.id, 'nova'), { chyba: 'neznamy-stav' });
    assert.equal(await nastavStav(sql, 'neexistuje', 'spolupracuje'), null);

    assert.equal(await potvrdEmail(sql, p.id), true);
    assert.equal(await potvrdEmail(sql, p.id), false, 'podruhé nic');
    assert.ok((await pletarkaDetail(sql, p.id)).pletarka.email_overen_at instanceof Date);
  });

  test('plátce DPH: zaškrtne ho obsluha jen s IČO; bez IČO se vrátí na ne, i když ho smaže pletařka v účtu', async () => {
    const p = await pletarka('dph');
    const platce = async () => (await pletarkaDetail(sql, p.id)).pletarka.platce_dph;
    const uloz = (zmeny, volby) => ulozPletarku(sql, p.id, zmeny, volby);
    assert.equal(await platce(), false);
    assert.equal((await uloz({ platce_dph: ['', '1'] })).ok, true);
    assert.equal(await platce(), false, 'bez IČO nejde');
    await uloz({ ico: '27082440', platce_dph: ['', '1'] });
    assert.equal(await platce(), true);
    await uloz({ region: 'Brno' });
    assert.equal(await platce(), true, 'formulář bez políčka ho nechá');
    await uloz({ platce_dph: false }, { povolene: SLOUPCE_PROFILU });
    assert.equal(await platce(), true, 'z účtu ho pletařka nemění');
    assert.deepEqual(await uloz({ platce_dph: 'možná', region: 'Nemá se uložit' }), { chyby: { platce_dph: 'neplatne' } });
    await uloz({ platce_dph: '' });
    assert.equal(await platce(), false, 'odškrtnuté');
    await uloz({ platce_dph: 'on' });
    assert.deepEqual((await uloz({ ico: '' }, { povolene: SLOUPCE_PROFILU })).ok, true);
    assert.equal(await platce(), false, 'bez IČO plátcem není');
  });

  test('lhůta uchování: po souhlasu s podmínkami na 2 roky ode dneška, bez něj nikdy; ručně nejvýš do uložené', async () => {
    const now = new Date('2026-12-28T23:30:00Z');
    const nova = '2028-12-29'; // V Praze už je 29. 12.
    const registrovanaAt = new Date('2026-02-01T10:00:00Z');
    const [bez, s, smazana] = [
      await pletarka('lhuta-bez', { registrovanaAt }), await pletarka('lhuta-s', { registrovanaAt }), await pletarka('lhuta-smazana', { registrovanaAt }),
    ];
    const lhuta = async (p) => (await sql`SELECT smazat_po::text AS d FROM pletarky WHERE id = ${p.id}`)[0].d;
    for (const p of [s, smazana]) {
      await sql`INSERT INTO pletarky_podminky (pletarka_id, verze, zdroj, vlastnictvi) VALUES (${p.id}, '2026-12-01', 'ucet', TRUE)`;
    }
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${smazana.id}`;
    const upravena = async () => (await sql`SELECT modified_at, modified_by FROM pletarky WHERE id = ${s.id}`)[0];
    const pred = await upravena();
    for (const p of [bez, s, smazana, { id: 'neexistuje' }]) await prodluzLhutu(sql, p.id, { now });
    assert.deepEqual([await lhuta(bez), await lhuta(s), await lhuta(smazana)], ['2028-02-01', nova, '2028-02-01']);
    assert.deepEqual(await upravena(), pred, 'není to úprava profilu');
    await prodluzLhutu(sql, s.id, { now: new Date('2026-06-01T10:00:00Z') });
    assert.equal(await lhuta(s), nova, 'nikdy zpátky');

    // Formulář posílá i nezměněné datum. Ručně jde lhůta zkrátit, ne posunout dál.
    assert.equal((await ulozPletarku(sql, s.id, { smazat_po: nova, region: 'Brno' })).ok, true);
    assert.deepEqual(await ulozPletarku(sql, s.id, { smazat_po: pridejDny(nova, 1) }), { chyby: { smazat_po: 'po-lhute' } });
    assert.equal((await ulozPletarku(sql, s.id, { smazat_po: '2028-10-01' })).ok, true, 'mezi registrací + 2 roky a uloženou');
    assert.deepEqual(await ulozPletarku(sql, s.id, { smazat_po: nova }), { chyby: { smazat_po: 'po-lhute' } }, 'zkrácená se nevrátí');
    assert.equal((await ulozPletarku(sql, s.id, { smazat_po: '2027-01-01' })).ok, true);
    assert.equal((await ulozPletarku(sql, s.id, { smazat_po: '2028-02-01' })).ok, true, 'registrace + 2 roky jde vždycky');
    assert.deepEqual(await ulozPletarku(sql, s.id, { smazat_po: '2028-02-02' }), { chyby: { smazat_po: 'po-lhute' } });
  });

  test('ukázky práce: náhodné jméno souboru, kategorie ukazka, smazání jen vlastní ukázky; fotky prací mezi nimi nejsou', async () => {
    const p = await pletarka('ukazky');
    const jina = await pletarka('ukazky-jina');
    const u1 = await pridejUkazku(sql, p.id, { buf: Buffer.concat([PNG, crypto.randomBytes(8)]), mime: 'image/png', originalName: 'svetr.png', archive: true });
    const u2 = await pridejUkazku(sql, p.id, { buf: Buffer.concat([PNG, crypto.randomBytes(8)]), mime: 'image/png', originalName: '', archive: true });
    assert.match(u1.path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.png$/);
    assert.equal(u1.category, 'ukazka');
    assert.equal(u1.original_name, 'svetr.png');
    assert.equal(u2.original_name, u2.path, 'bez názvu jméno souboru');
    assert.deepEqual([u1.sort_order, u2.sort_order], [0, 1]);
    const fotka = await praceSFotkou(p);
    const druhaFotka = await praceSFotkou(p);
    assert.deepEqual((await pletarkaDetail(sql, p.id)).ukazky.map((u) => u.id), [u1.id, u2.id]);

    assert.equal(await smazatUkazku(sql, jina.id, u1.id), false, 'cizí ukázku nesmaže');
    assert.ok(existsSync(path.join(MEDIA_DIR, u1.path)));
    assert.equal(await smazatUkazku(sql, p.id, u1.id), true);
    assert.equal(existsSync(path.join(MEDIA_DIR, u1.path)), false);
    assert.equal(await smazatUkazku(sql, p.id, 'x'), false);
    // Obsluha maže fotku práce stejně jako ukázku, práce zůstane.
    assert.equal(await smazatUkazku(sql, p.id, fotka.id), true);
    assert.deepEqual([existsSync(path.join(MEDIA_DIR, fotka.path)), await pocetPraci(p)], [false, 2]);

    // Smazání profilu ze stavu Spolupracuje: řádek, práce i soubory pryč, účet zůstává.
    const v = await smazatPletarku(sql, p.id);
    assert.deepEqual(v, { ok: true, zachovanZaznam: false, archivovano: false, priloh: 2, poptavky: [] });
    for (const soubor of [u2.path, druhaFotka.path]) assert.equal(existsSync(path.join(MEDIA_DIR, soubor)), false, soubor);
    assert.equal(await pocetPraci(p), 0);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contact_shops WHERE contact_id = ${p.contact_id} AND shop_id = ${shop.id} AND is_registered`)[0].n, 1);
    assert.equal(await smazatPletarku(sql, p.id), null);
  });

  test('ukázka od obsluhy se uloží jako nový JPEG; bez převodu nebo bez profilu se neuloží nic', async () => {
    const p = await pletarka('obsluha');
    const zaznam = await pletarka('obsluha-zaznam', { stav: 'nespolupracuje' });
    await smazatPletarku(sql, zaznam.id);
    const buf = await sharp(crypto.randomBytes(192), { raw: { width: 8, height: 8, channels: 3 } }).png().toBuffer();
    const u = await pridejUkazku(sql, p.id, { buf, mime: 'image/png', originalName: 'svetr.png' });
    const obsah = readFileSync(path.join(MEDIA_DIR, u.path));
    assert.match(u.path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.jpg$/);
    assert.deepEqual([u.mime, u.category, u.original_name, Number(u.size)], ['image/jpeg', 'ukazka', 'svetr.png', obsah.length]);
    assert.deepEqual([...obsah.subarray(0, 3)], [0xff, 0xd8, 0xff]);

    // Jiné testy si do složky zapisují a mažou svoje soubory, počítají se jen kopie téhle náhodné ukázky.
    const kopii = () => readdirSync(MEDIA_DIR).filter((jmeno) => {
      try {
        return jmeno.startsWith('pletarka-') && [buf, obsah].some((x) => x.equals(readFileSync(path.join(MEDIA_DIR, jmeno))));
      } catch {
        return false;
      }
    }).length;
    assert.equal(kopii(), 1);
    for (const [id, volby, chyba] of [
      [p.id, { sharp: null }, 'obrazky-nedostupne'],
      [p.id, { buf: buf.subarray(0, 60) }, 'obrazek-nejde'],
      [zaznam.id, {}, 'profil-smazan'],
      [zaznam.id, { archive: true }, 'profil-smazan'],
      [`neexistuje-${r}`, {}, 'profil-smazan'],
    ]) {
      assert.deepEqual(await pridejUkazku(sql, id, { buf, mime: 'image/png', ...volby }), { chyba });
      assert.equal(kopii(), 1, chyba);
    }
    assert.deepEqual((await pletarkaDetail(sql, p.id)).ukazky.map((x) => x.id), [u.id]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE pletarka_id = ${zaznam.id}`)[0].n, 0);
    await smazatPletarku(sql, p.id);
  });

  test('smazání vyřazené pletařky nechá záznam bez osobních údajů; úplné smazání ho vezme taky', async () => {
    const p = await pletarka('smazani', { stav: 'nespolupracuje', poznamkaObsluhy: 'Zneužila slevu', externiId: `ext-${r}-smazani`, souhlasText: 'udělen' });
    await ulozPletarku(sql, p.id, { ico: '27082440', platce_dph: true });
    await pridejUkazku(sql, p.id, { buf: Buffer.concat([PNG, crypto.randomBytes(8)]), mime: 'image/png', archive: true });
    const fotka = await praceSFotkou(p);
    let v = await smazatPletarku(sql, p.id);
    assert.deepEqual(v, { ok: true, zachovanZaznam: true, archivovano: false, priloh: 2, poptavky: [] });
    assert.deepEqual([await pocetPraci(p), existsSync(path.join(MEDIA_DIR, fotka.path))], [0, false], 'práce z účtu zmizí i tady');
    const [radek] = await sql`SELECT * FROM pletarky WHERE id = ${p.id}`;
    assert.ok(radek.profil_smazan_at instanceof Date);
    assert.deepEqual([radek.region, radek.poznamka_obsluhy, radek.souhlas_text, radek.externi_id, radek.ico, radek.platce_dph], ['', '', '', null, '', false]);
    assert.equal((await seznamProEshop(sql, shop.id)).some((x) => x.email === email('smazani')), false);
    assert.deepEqual(await ulozPletarku(sql, p.id, { region: 'x' }), { chyba: 'profil-smazan' });
    assert.deepEqual(await nastavStav(sql, p.id, 'spolupracuje'), { chyba: 'profil-smazan' });
    assert.equal(await potvrdEmail(sql, p.id), false);

    v = await smazatPletarku(sql, p.id, { uplne: true });
    assert.deepEqual(v, { ok: true, zachovanZaznam: false, archivovano: false, priloh: 0, poptavky: [] });
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE id = ${p.id}`)[0].n, 0);
  });
});
