// Veřejné ID v adresách detailů (src/verejne-adresy.js). Hlídá se:
//  - stará adresa (text i číslo) přesměruje GET na veřejnou i s dotazem,
//    neznámé veřejné ID je 404, POST na veřejné i staré id projde a vrátí
//    se na veřejnou adresu;
//  - omezený člověk: cizí záznam je 404 se starým i veřejným id a ze staré
//    adresy se veřejné ID nedozví;
//  - odkazy v HTML (seznam, detail, cizí klíč) a v JSON hledání mají veřejné
//    ID, statické adresy (export, vytvořit) zůstanou;
//  - každá stránka ze seznamu níž nemá odkaz se starým id;
//  - objednávky zboží (nakupni_doklady) mají vlastní adresu pod adresou
//    práce (hr_work_reports): seznam ani statické adresy se nečtou jako
//    práce s id „zbozi“, faktury k objednávce jdou přes veřejné i staré id;
//  - náhled fotky a smazání práce pletařky jdou přes veřejné i staré id
//    pletařky, na jejím detailu je jen veřejné;
//  - doklad účtenky a přijaté faktury má adresu podle záznamu, stará adresa
//    podle jména souboru jen přesměruje (a jen tomu, kdo na doklad smí).

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { writeFile, unlink } from 'node:fs/promises';
import postgres from 'postgres';
import sharp from 'sharp';
import { MEDIA_DIR } from '../src/attachments.js';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { VEREJNE_ADRESY, adresaVzoru } from '../src/verejne-adresy.js';

describe('vzory adres', () => {
  test('route s :id pod prefixem ano, statické ani cizí ne', () => {
    assert.equal(adresaVzoru('/ucetnictvi/vydane-faktury/:id')?.tabulka, 'accounting_invoices');
    assert.equal(adresaVzoru('/ucetnictvi/vydane-faktury/:id/pdf')?.tabulka, 'accounting_invoices');
    assert.equal(adresaVzoru('/ucetnictvi/uctenky/:id/stav')?.cislo, true);
    assert.equal(adresaVzoru('/ucetnictvi/vydane-faktury/vytvorit'), null);
    assert.equal(adresaVzoru('/ucetnictvi/vydane-faktury'), null);
    assert.equal(adresaVzoru('/ucetnictvi/objednavky/:id')?.tabulka, 'shop_orders');
    assert.equal(adresaVzoru('/ucetnictvi/vydane-objednavky/:id')?.tabulka, 'hr_work_reports');
    assert.equal(adresaVzoru('/ucetnictvi/vydane-objednavky/zbozi/:id')?.tabulka, 'nakupni_doklady');
    assert.equal(adresaVzoru('/ucetnictvi/vydane-objednavky/zbozi/:id/faktury/:fid/odebrat')?.param, 'id');
    assert.equal(adresaVzoru('/ucetnictvi/vydane-objednavky/zbozi'), null);
    assert.equal(adresaVzoru('/ucetnictvi/vydane-objednavky/zbozi/vytvorit'), null);
    assert.equal(adresaVzoru('/ucetnictvi/vydane-objednavky/zbozi/z-nabidky/:id'), null, ':id je přijatá nabídka, ne objednávka');
    assert.equal(adresaVzoru('/ucetnictvi/prijate-faktury/:id/objednavky/:did/odebrat')?.tabulka, 'accounting_invoices');
    assert.equal(adresaVzoru('/ucetnictvi/upominky/:id/odeslat'), null);
    assert.equal(adresaVzoru('/crm/firmy/:id/interakce/:iid/smazat')?.tabulka, 'crm_companies');
    assert.equal(adresaVzoru('/crm/firmy/doplnit-z-ares/stav'), null);
    assert.equal(adresaVzoru('/crm/pletarky/:id/prilohy/:aid/smazat')?.tabulka, 'pletarky');
    assert.equal(adresaVzoru('/crm/pletarky/:id/prilohy/:aid/nahled')?.param, 'id', ':aid zůstává číslo přílohy');
    assert.equal(adresaVzoru('/crm/pletarky/:id/reference/:ref/smazat')?.tabulka, 'pletarky');
    assert.equal(adresaVzoru('/projekty/:id/interakce/:iid/smazat')?.tabulka, 'projects');
    assert.equal(adresaVzoru('/projekty/podprojekty/:id/healthcheck')?.tabulka, 'project_items');
    assert.equal(adresaVzoru('/projekty/sablony/:sid/vystavit')?.param, 'sid');
    assert.equal(adresaVzoru('/projekty/sablony'), null);
    assert.equal(adresaVzoru('/projekty/vytvorit'), null);
    assert.equal(adresaVzoru('/prace/ukoly/:id/stav')?.tabulka, 'tasks');
    assert.equal(adresaVzoru('/lide/mzdy/:id')?.tabulka, 'hr_payroll_runs');
    assert.equal(adresaVzoru('/lide/tym/:id'), null, 'Tým má vlastní veřejné ID (users.public_id, 12 znaků)');
    assert.equal(adresaVzoru('/obchod/sklad/doklady/:did')?.param, 'did');
    assert.equal(adresaVzoru('/obchod/sklad/karty/:id/vazby')?.tabulka, 'sklad_polozky');
    assert.equal(adresaVzoru('/obchod/sklad/karty/hledat'), null);
    assert.equal(adresaVzoru('/nastaveni/eshopy/:id/marketing/zdroj/:platform/overit')?.tabulka, 'shops');
    assert.equal(adresaVzoru('/doklady/priloha/:id')?.tabulka, 'attachments');
    assert.equal(adresaVzoru('/ucetnictvi/uctenky/:id/soubor')?.tabulka, 'receipts');
    assert.equal(adresaVzoru('/ucetnictvi/prijate-faktury/:id/soubor')?.tabulka, 'accounting_invoices');
    assert.equal(adresaVzoru('/doklady/soubor/:filename'), null, 'stará adresa podle jména jen přesměruje');
  });
  test('každá položka má prefix končící lomítkem a index segmentu s parametrem', () => {
    for (const a of VEREJNE_ADRESY) {
      assert.ok(a.prefix.endsWith('/') && a.vzor === `${a.prefix}:${a.param}`, a.vzor);
      assert.equal(a.vzor.split('/')[a.segment], `:${a.param}`);
    }
  });
  test('delší prefix je v seznamu dřív než kratší, který ho obsahuje', () => {
    VEREJNE_ADRESY.forEach((a, i) => {
      const drivejsiKratsi = VEREJNE_ADRESY.slice(0, i).find((x) => a.prefix.startsWith(x.prefix));
      assert.equal(drivejsiKratsi, undefined, `${a.prefix} až za ${drivejsiKratsi?.prefix}`);
    });
  });
});

describe('veřejné adresy detailů proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const VF = '/ucetnictvi/vydane-faktury';
  const UC = '/ucetnictvi/uctenky';
  const OB = '/ucetnictvi/objednavky';
  const f = {};
  const lide = [];
  const sessions = [];
  const shopy = [];
  const soubory = [];
  let sql;
  let admin;
  let omezeny;
  const misto = (res) => res.headers.get('location');
  const verejne = async (tabulka, id) => (await sql`SELECT public_id FROM ${sql(tabulka)} WHERE id = ${id}`)[0].public_id;

  async function clovek(jmeno, { admin: jeAdmin = false, povolit = [], eshopy = null } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`va-${jmeno}-${r}@example.invalid`}, 'x', ${jmeno}, 'Test', ${jeAdmin}, TRUE, ${eshopy !== null})
      RETURNING id`;
    lide.push(u.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${k}, TRUE)`;
    if (eshopy?.length) {
      const { podprojekt } = await projektSEshopy(sql, { firmaId: `tst-va-${r}`, nazev: `Projekt VA ${r}`, eshopy });
      await dejPodprojekty(sql, u.id, eshopy.map((s) => podprojekt.get(s)));
    }
    const { sid, cookie } = await prihlas(sql, u.id);
    sessions.push(sid);
    return { id: u.id, cookie, req: pozadavky(cookie) };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    for (const k of ['a', 'b']) {
      const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`va-${k}-${r}`}, ${`VA ${k} ${r}`}, 'https://example.invalid', TRUE) RETURNING id`;
      shopy.push(s.id);
      f[k] = s.id;
    }
    f.objednavka = `va-obj-${r}`;
    await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, email, currency)
      VALUES (${f.objednavka}, ${f.a}, ${`VA${r}`}, 'Nová', ${`va-${r}@example.invalid`}, 'CZK')`;
    f.faktura = `va-fa-${r}`;
    f.cizi = `va-fb-${r}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, issue_date, shop_id, order_id, status, client_name, total_amount)
      VALUES (${f.faktura}, 'issued', ${`VA${r}1`}, CURRENT_DATE, ${f.a}, ${f.objednavka}, 'Nezaplacena', ${`Klient VA ${r}`}, 121),
             (${f.cizi}, 'issued', ${`VA${r}2`}, CURRENT_DATE, ${f.b}, NULL, 'Nezaplacena', ${`Klient VA ${r}`}, 242)`;
    const [u] = await sql`
      INSERT INTO receipts (vendor, total_amount, receipt_date, number) VALUES (${`Prodejce VA ${r}`}, 50, CURRENT_DATE, ${`VAU${r}`}) RETURNING id`;
    f.uctenka = u.id;
    // Mzdy, Ekonomika, Sklad a Odměny pletařkám jsou defaultDeny: ani správce je bez výslovného povolení nevidí.
    admin = await clovek('Admin', { admin: true, povolit: ['lide.mzdy', 'lide.ekonomika', 'obchod.sklad', 'ucetnictvi.odmeny-pletarek'] });
    omezeny = await clovek('Omezeny', { povolit: ['ucetnictvi.vydane-faktury'], eshopy: [f.a] });
    // Po jednom záznamu za každou adresu ze seznamu (test „každá adresa…“).
    f.prijata = `va-fp-${r}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, issue_date, status, supplier, total_amount)
      VALUES (${f.prijata}, 'received', ${`VAP${r}`}, CURRENT_DATE, 'Nezaplacena', ${`Dodavatel VA ${r}`}, 10)`;
    f.vydanaObjednavka = `va-vo-${r}`;
    await sql`INSERT INTO hr_work_reports (id, user_id) VALUES (${f.vydanaObjednavka}, ${admin.id})`;
    f.vydanaPoptavka = `va-vp-${r}`;
    f.prijataNabidka = `va-pn-${r}`;
    f.objednavkaZbozi = `va-vz-${r}`;
    await sql`
      INSERT INTO nakupni_doklady (id, druh, cislo, stav)
      VALUES (${f.vydanaPoptavka}, 'vydana_poptavka', ${`VAVP${r}`}, 'rozpracovana'),
             (${f.prijataNabidka}, 'prijata_nabidka', ${`VAPN${r}`}, 'nova'),
             (${f.objednavkaZbozi}, 'vydana_objednavka', ${`VAVZ${r}`}, 'objednana')`;
    f.poptavka = `va-pop-${r}`;
    // Vyřizuje ji admin: poptávka bez systému a vyřizujícího není vidět nikomu, kdo nevidí všechny systémy.
    await sql`INSERT INTO poptavky (id, cislo, vyrizuje) VALUES (${f.poptavka}, ${`VAPOP${r}`}, ${admin.id})`;
    f.nabidka = `va-nab-${r}`;
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${f.nabidka}, ${`VANAB${r}`}, ${f.poptavka})`;
    f.firma = `va-fir-${r}`;
    await sql`INSERT INTO crm_companies (id, name) VALUES (${f.firma}, ${`Firma VA ${r}`})`;
    f.kontakt = `va-kon-${r}`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, company_id) VALUES (${f.kontakt}, 'Kontakt', ${`VA ${r}`}, ${f.firma})`;
    f.smlouva = `va-sml-${r}`;
    await sql`INSERT INTO crm_contracts (id, company_id, title) VALUES (${f.smlouva}, ${f.firma}, ${`Smlouva VA ${r}`})`;
    f.pletarka = `va-ple-${r}`;
    await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${f.kontakt}, ${f.a}, TRUE)`;
    await sql`INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj) VALUES (${f.pletarka}, ${f.kontakt}, ${f.a}, '2099-01-01', 'obsluha')`;
    const [odmena] = await sql`
      INSERT INTO pletarky_odmeny (shop_id, contact_id, pletarka_id, poptavka_id, poptavka_cislo, osloveni_id, stav, castka, k_vyplate, duvod, schvaleno_at)
      SELECT ${f.a}, ${f.kontakt}, ${f.pletarka}, ${f.poptavka}, ${`VAPOP${r}`}, nextval(pg_get_serial_sequence('poptavky_pletarky', 'id')), 'neni', 0, 0, 'Vzorek', NOW()
      RETURNING id`;
    f.odmena = odmena.id;
    // Práce z účtu s fotkou: v adrese smazání má veřejné ID práce, v náhledu číslo přílohy.
    const [prace] = await sql`
      INSERT INTO pletarky_reference (pletarka_id, externi_id, nazev, druh)
      VALUES (${f.pletarka}, ${`va-prace-${r}`}, ${`Práce VA ${r}`}, 'svetry') RETURNING id, public_id`;
    f.prace = prace.public_id;
    f.soubor_fotka = `va-fotka-${r}.jpg`;
    soubory.push(f.soubor_fotka);
    await sharp({ create: { width: 40, height: 30, channels: 3, background: '#b45309' } }).jpeg().toFile(path.join(MEDIA_DIR, f.soubor_fotka));
    const [fotka] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, category, pletarka_id, pletarka_reference_id)
      VALUES (${f.soubor_fotka}, 'fotka.jpg', 'image/jpeg', 700, 'reference', ${f.pletarka}, ${prace.id}) RETURNING id`;
    f.fotka = fotka.id;
    // Projekt a podprojekt založil omezenému pomocník projektSEshopy (firma tst-va-…).
    f.projekt = `tst-va-${r}-projekt`;
    f.podprojekt = `tst-va-${r}-pp-${f.a}`;
    const [sablona] = await sql`
      INSERT INTO recurring_invoices (name, next_run_date, project_id) VALUES (${`Šablona VA ${r}`}, '2099-01-01', ${f.projekt}) RETURNING id`;
    f.sablona = sablona.id;
    f.ukol = `va-uk-${r}`;
    await sql`INSERT INTO tasks (id, summary, project_id) VALUES (${f.ukol}, ${`Úkol VA ${r}`}, ${f.projekt})`;
    f.mzda = `va-mz-${r}`;
    await sql`INSERT INTO hr_payroll_runs (id, user_id, period) VALUES (${f.mzda}, ${admin.id}, '2099-01-01')`;
    const [karta] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`VA${r}`.toUpperCase()}, ${`Karta VA ${r}`}) RETURNING id`;
    f.karta = karta.id;
    const [doklad] = await sql`INSERT INTO sklad_doklady (cislo, druh) VALUES (${`VAD${r}`}, 'oprava') RETURNING id`;
    f.doklad = doklad.id;
    const [interni] = await sql`
      INSERT INTO interni_doklady (cislo, druh, datum, castka, popis)
      VALUES (${`VAID${r}`}, 'jine', CURRENT_DATE, 0, ${`Interní doklad VA ${r}`}) RETURNING id`;
    f.interni = interni.id;
    // Soubory: příloha úkolu (smí každý přihlášený), doklad účtenky a přijaté faktury.
    for (const [klic, nazev] of [['priloha', `va-priloha-${r}.pdf`], ['dokladU', `va-uctenka-${r}.pdf`],
      ['dokladU2', `va-uctenka2-${r}.pdf`], ['dokladF', `va-faktura-${r}.pdf`]]) {
      await writeFile(path.join(MEDIA_DIR, nazev), `%PDF-1.4 ${klic} ${r}`);
      soubory.push(nazev);
      f[`soubor_${klic}`] = nazev;
    }
    const [priloha] = await sql`
      INSERT INTO attachments (path, original_name, mime, size, category, task_id)
      VALUES (${f.soubor_priloha}, 'zadani.pdf', 'application/pdf', 20, 'priloha_ukolu', ${f.ukol}) RETURNING id`;
    f.priloha = priloha.id;
    await sql`UPDATE receipts SET attachment_path = ${f.soubor_dokladU}, attachment_mime = 'application/pdf' WHERE id = ${f.uctenka}`;
    await sql`UPDATE accounting_invoices SET attachment_path = ${f.soubor_dokladF} WHERE id = ${f.prijata}`;
  });

  after(async () => {
    if (!sql) return;
    for (const s of soubory) await unlink(path.join(MEDIA_DIR, s)).catch(() => {});
    if (f.priloha) await sql`DELETE FROM attachments WHERE id = ${f.priloha}`;
    if (f.doklad) await sql`DELETE FROM sklad_doklady WHERE id = ${f.doklad}`;
    if (f.interni) await sql`DELETE FROM interni_doklady WHERE id = ${f.interni}`;
    if (f.karta) await sql`DELETE FROM sklad_polozky WHERE id = ${f.karta}`;
    await sql`DELETE FROM hr_payroll_runs WHERE id = ${f.mzda ?? ''}`;
    await sql`DELETE FROM tasks WHERE id = ${f.ukol ?? ''}`;
    if (f.sablona) await sql`DELETE FROM recurring_invoices WHERE id = ${f.sablona}`;
    if (f.odmena) await sql`DELETE FROM pletarky_odmeny WHERE id = ${f.odmena}`;
    await sql`DELETE FROM pletarky WHERE id = ${f.pletarka ?? ''}`;
    await sql`DELETE FROM crm_contracts WHERE id = ${f.smlouva ?? ''}`;
    await sql`DELETE FROM crm_contacts WHERE id = ${f.kontakt ?? ''}`;
    await sql`DELETE FROM crm_companies WHERE id = ${f.firma ?? ''}`;
    await sql`DELETE FROM nabidky WHERE id = ${f.nabidka ?? ''}`;
    await sql`DELETE FROM poptavky WHERE id = ${f.poptavka ?? ''}`;
    await sql`DELETE FROM nakupni_doklady WHERE id = ANY(${[f.vydanaPoptavka ?? '', f.prijataNabidka ?? '', f.objednavkaZbozi ?? '']})`;
    await sql`DELETE FROM hr_work_reports WHERE id = ${f.vydanaObjednavka ?? ''}`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${[f.faktura, f.cizi, f.prijata ?? '']})`;
    await sql`DELETE FROM shop_orders WHERE id = ${f.objednavka}`;
    await sql`DELETE FROM receipts WHERE id = ${f.uctenka}`;
    await sql`DELETE FROM session WHERE sid = ANY(${sessions})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${lide})`;
    await sql`DELETE FROM users WHERE id = ANY(${lide})`;
    await sql`DELETE FROM crm_companies WHERE id = ${`tst-va-${r}`}`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopy})`;
    await sql.end();
  });

  test('stará adresa přesměruje i s dotazem, veřejná se otevře, neznámá 404', async () => {
    const v = await verejne('accounting_invoices', f.faktura);
    const res = await admin.req.get(`${VF}/${f.faktura}?saved=1`);
    assert.equal(res.status, 302);
    assert.equal(misto(res), `${VF}/${v}?saved=1`);
    assert.equal((await admin.req.get(`${VF}/${v}`)).status, 200);
    assert.equal((await admin.req.get(`${VF}/${'0'.repeat(32)}`)).status, 404);
    // Účtenka má číselné id.
    const vu = await verejne('receipts', f.uctenka);
    assert.equal(misto(await admin.req.get(`${UC}/${f.uctenka}`)), `${UC}/${vu}`);
    assert.equal((await admin.req.get(`${UC}/${vu}`)).status, 200);
  });

  // Pojistka seznamu VEREJNE_ADRESY: špatná tabulka u adresy by jinak prošla
  // bez chyby (staré id se v ní nenajde, odkazy by zůstaly se starým id).
  const zaznamPodleVzoru = () => ({
    '/ucetnictvi/vydane-faktury/:id': f.faktura,
    '/ucetnictvi/prijate-faktury/:id': f.prijata,
    '/ucetnictvi/uctenky/:id': f.uctenka,
    '/ucetnictvi/objednavky/:id': f.objednavka,
    '/ucetnictvi/vydane-objednavky/zbozi/:id': f.objednavkaZbozi,
    '/ucetnictvi/vydane-objednavky/:id': f.vydanaObjednavka,
    '/ucetnictvi/vydane-poptavky/:id': f.vydanaPoptavka,
    '/ucetnictvi/prijate-nabidky/:id': f.prijataNabidka,
    '/ucetnictvi/vydane-nabidky/:id': f.nabidka,
    '/ucetnictvi/poptavky/:id': f.poptavka,
    '/crm/firmy/:id': f.firma,
    '/crm/kontakty/:id': f.kontakt,
    '/crm/smlouvy/:id': f.smlouva,
    '/crm/pletarky/:id': f.pletarka,
    '/projekty/:id': f.projekt,
    '/projekty/podprojekty/:id': f.podprojekt,
    '/projekty/sablony/:sid': f.sablona,
    '/prace/ukoly/:id': f.ukol,
    '/lide/mzdy/:id': f.mzda,
    '/obchod/sklad/karty/:id': f.karta,
    '/obchod/sklad/doklady/:did': f.doklad,
    '/nastaveni/eshopy/:id': f.a,
    '/doklady/priloha/:id': f.priloha,
    '/ucetnictvi/interni-doklady/:id': f.interni,
    '/ucetnictvi/odmeny-pletarek/:id': f.odmena,
  });

  test('každá adresa ze seznamu: stará přesměruje na veřejnou a ta otevře detail', async () => {
    const zaznamy = zaznamPodleVzoru();
    for (const a of VEREJNE_ADRESY) {
      const id = zaznamy[a.vzor];
      assert.ok(id !== undefined, `${a.vzor}: test nemá záznam, doplňte ho do zaznamPodleVzoru`);
      const [z] = await sql`SELECT public_id FROM ${sql(a.tabulka)} WHERE id = ${id}`;
      assert.ok(z, `${a.vzor}: záznam ${id} není v tabulce ${a.tabulka}`);
      const res = await admin.req.get(`${a.prefix}${id}`);
      assert.equal(res.status, 302, a.vzor);
      assert.equal(misto(res), `${a.prefix}${z.public_id}`, a.vzor);
      assert.equal((await admin.req.get(`${a.prefix}${z.public_id}`)).status, 200, a.vzor);
    }
  });

  test('POST na veřejné i staré id projde a vrátí se na veřejnou adresu', async () => {
    const v = await verejne('accounting_invoices', f.faktura);
    let res = await admin.req.post(`${VF}/${v}/stav`, { status: 'Storno' });
    assert.equal(res.status, 302);
    assert.equal(misto(res), `${VF}/${v}`);
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${f.faktura}`)[0].status, 'Storno');
    res = await admin.req.post(`${VF}/${f.faktura}/stav`, { status: 'Nezaplacena' });
    assert.equal(misto(res), `${VF}/${v}`, 'přesměrování obsluhy se starým id se přepíše');
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${f.faktura}`)[0].status, 'Nezaplacena');
  });

  test('omezený: cizí záznam 404 se starým i veřejným id, svůj se otevře', async () => {
    const cizi = await verejne('accounting_invoices', f.cizi);
    const stara = await omezeny.req.get(`${VF}/${f.cizi}`);
    assert.equal(stara.status, 404, 'žádné přesměrování, které by prozradilo veřejné ID');
    assert.equal((await omezeny.req.get(`${VF}/${cizi}`)).status, 404);
    assert.equal((await omezeny.req.post(`${VF}/${cizi}/stav`, { status: 'Storno' })).status, 404);
    const svoje = await verejne('accounting_invoices', f.faktura);
    assert.equal((await omezeny.req.get(`${VF}/${svoje}`)).status, 200);
  });

  test('odkazy v HTML mají veřejné ID: seznam, detail, cizí klíč; statické adresy zůstanou', async () => {
    const v = await verejne('accounting_invoices', f.faktura);
    const seznam = await (await admin.req.get(`${VF}?q=${encodeURIComponent(`VA${r}1`)}`)).text();
    assert.ok(seznam.includes(`href="${VF}/${v}"`), 'řádek seznamu');
    assert.ok(!seznam.includes(`${VF}/${f.faktura}`), 'staré id v seznamu není');
    assert.ok(seznam.includes(`${VF}/export.csv`), 'export zůstane');
    const detail = await (await admin.req.get(`${VF}/${v}`)).text();
    assert.ok(detail.includes(`action="${VF}/${v}/stav"`), 'formulář detailu');
    assert.ok(!detail.includes(`${VF}/${f.faktura}`));
    const vo = await verejne('shop_orders', f.objednavka);
    assert.ok(detail.includes(`${OB}/${vo}`), 'odkaz na objednávku přes cizí klíč');
  });

  test('objednávka zboží: adresa před prací, seznam a statické adresy zůstanou, faktury přes veřejné i staré id', async () => {
    const ZB = '/ucetnictvi/vydane-objednavky/zbozi';
    const PF = '/ucetnictvi/prijate-faktury';
    const vz = await verejne('nakupni_doklady', f.objednavkaZbozi);
    const vp = await verejne('accounting_invoices', f.prijata);
    const vazba = async () => (await sql`
      SELECT 1 FROM nakupni_doklady_faktury WHERE doklad_id = ${f.objednavkaZbozi} AND invoice_id = ${f.prijata}`).length === 1;

    // Seznam zboží je statická adresa, ne práce s id „zbozi“; řádek má veřejné ID.
    const seznam = await admin.req.get(`${ZB}?tab=vse&q=${encodeURIComponent(`VAVZ${r}`)}`);
    assert.equal(seznam.status, 200);
    const html = await seznam.text();
    assert.ok(html.includes(`href="${ZB}/${vz}"`), 'řádek seznamu');
    assert.ok(!html.includes(`${ZB}/${f.objednavkaZbozi}`), 'staré id v seznamu není');
    assert.ok(html.includes(`href="${ZB}"`), 'odkaz na seznam zůstane');

    // Veřejné ID jen ve své tabulce: zboží pod adresou práce a naopak 404.
    assert.equal((await admin.req.get(`${ZB}/${'0'.repeat(32)}`)).status, 404);
    assert.equal((await admin.req.get(`${ZB}/${await verejne('hr_work_reports', f.vydanaObjednavka)}`)).status, 404);
    assert.equal((await admin.req.get(`/ucetnictvi/vydane-objednavky/${vz}`)).status, 404);

    // Z objednávky: přiřazení přes veřejné ID, odebrání přes staré; :fid zůstává id faktury.
    let res = await admin.req.post(`${ZB}/${vz}/faktury`, { faktura: f.prijata });
    assert.equal(misto(res), `${ZB}/${vz}?tab=faktury&saved=faktura`);
    assert.ok(await vazba());
    const detail = await (await admin.req.get(`${ZB}/${vz}?tab=faktury`)).text();
    assert.ok(detail.includes(`action="${ZB}/${vz}/faktury/${f.prijata}/odebrat"`), 'formulář odebrání');
    assert.ok(detail.includes(`href="${PF}/${vp}"`), 'odkaz na fakturu');
    assert.ok(!detail.includes(`${ZB}/${f.objednavkaZbozi}`) && !detail.includes(`${PF}/${f.prijata}"`));
    res = await admin.req.post(`${ZB}/${f.objednavkaZbozi}/faktury/${f.prijata}/odebrat`);
    assert.equal(misto(res), `${ZB}/${vz}?tab=faktury&saved=fakturaOdebrana`);
    assert.equal(await vazba(), false);

    // Z faktury: přiřazení přes veřejné ID faktury, objednávka v těle a v :did interním id.
    res = await admin.req.post(`${PF}/${vp}/objednavky`, { doklad: f.objednavkaZbozi });
    assert.equal(misto(res), `${PF}/${vp}?saved=1#vydane-objednavky`);
    assert.ok(await vazba());
    const naFakture = await (await admin.req.get(`${PF}/${vp}`)).text();
    assert.ok(naFakture.includes(`href="${ZB}/${vz}"`), 'odkaz na objednávku zboží');
    assert.ok(naFakture.includes(`action="${PF}/${vp}/objednavky/${f.objednavkaZbozi}/odebrat"`), 'formulář odebrání');
    res = await admin.req.post(`${PF}/${f.prijata}/objednavky/${f.objednavkaZbozi}/odebrat`);
    assert.equal(misto(res), `${PF}/${vp}?saved=1#vydane-objednavky`);
    assert.equal(await vazba(), false);
  });

  test('hledání vrací veřejné adresy', async () => {
    const v = await verejne('accounting_invoices', f.faktura);
    const res = await admin.req.get(`/api/hledat?q=${encodeURIComponent(`VA${r}1`)}`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes(`${VF}/${v}`), text.slice(0, 300));
    assert.ok(!text.includes(`${VF}/${f.faktura}`));
  });

  test('stránky ze seznamu nemají odkaz se starým id', async () => {
    const prefixy = VEREJNE_ADRESY.map((a) => a.prefix.replace(/[/-]/g, (z) => `\\${z}`)).join('|');
    const vzor = new RegExp(`(${prefixy})([A-Za-z0-9_-]+)(?![A-Za-z0-9_.-])`, 'g');
    const stranky = ['/ucetnictvi/vydane-faktury', '/ucetnictvi/prijate-faktury', '/ucetnictvi/uctenky', '/ucetnictvi/objednavky',
      '/ucetnictvi/zalohove-faktury', '/ucetnictvi/poptavky', '/ucetnictvi/vydane-nabidky', '/ucetnictvi/vydane-poptavky',
      '/ucetnictvi/prijate-nabidky', '/ucetnictvi/vydane-objednavky', '/ucetnictvi/vydane-objednavky/zbozi?tab=vse', '/ucetnictvi/banka', '/ucetnictvi/interni-doklady', '/ucetnictvi/upominky', '/',
      '/crm/firmy', '/crm/kontakty', '/crm/pletarky', '/projekty', '/projekty/sablony', '/monitoring', '/prace/ukoly', '/prace/vykazy', '/lide/mzdy', '/lide/ekonomika', '/obchod/sklad', '/obchod/sklad?tab=doklady', '/nastaveni/eshopy', '/crm/prehled', '/obchod/prehled', '/prace/prehled', '/monitoring/prehled'];
    // I detaily: odkazy na navázané doklady a formuláře akcí.
    const zaznamy = zaznamPodleVzoru();
    for (const a of VEREJNE_ADRESY) {
      const [z] = await sql`SELECT public_id FROM ${sql(a.tabulka)} WHERE id = ${zaznamy[a.vzor]}`;
      stranky.push(`${a.prefix}${z.public_id}`);
    }
    const nalezy = [];
    for (const s of stranky) {
      const res = await admin.req.get(s);
      if (res.status !== 200 || !/^text\/html/.test(res.headers.get('content-type') ?? '')) continue;
      const html = await res.text();
      for (const m of html.matchAll(vzor)) {
        const a = VEREJNE_ADRESY.find((x) => x.prefix === m[1]);
        if (/^[0-9a-f]{32}$/.test(m[2]) || (a.cislo && !/^\d+$/.test(m[2]))) continue;
        const [z] = a.cislo
          ? await sql`SELECT 1 FROM ${sql(a.tabulka)} WHERE id = ${Number(m[2])}`
          : await sql`SELECT 1 FROM ${sql(a.tabulka)} WHERE id = ${m[2]}`;
        if (z) nalezy.push(`${s}: ${m[0]}`);
      }
    }
    assert.deepEqual(nalezy, []);
  });

  // Maže práci, proto až za testem, který detail pletařky i s prací prochází.
  test('práce pletařky: náhled a smazání přes veřejné i staré id, na detailu jen veřejné', async () => {
    const PL = '/crm/pletarky';
    const v = await verejne('pletarky', f.pletarka);
    const nahled = (id) => `${PL}/${id}/prilohy/${f.fotka}/nahled`;
    const detail = await (await admin.req.get(`${PL}/${v}`)).text();
    assert.ok(detail.includes(`src="${nahled(v)}"`), 'náhled');
    assert.ok(detail.includes(`href="/doklady/priloha/${await verejne('attachments', f.fotka)}"`), 'celá fotka');
    assert.ok(detail.includes(`action="${PL}/${v}/prilohy/${f.fotka}/smazat"`), 'smazání fotky');
    assert.ok(detail.includes(`action="${PL}/${v}/reference/${f.prace}/smazat"`), 'smazání práce');
    assert.ok(!detail.includes(`${PL}/${f.pletarka}`), 'staré id na detailu není');

    assert.equal(misto(await admin.req.get(nahled(f.pletarka))), nahled(v));
    const obrazek = await admin.req.get(nahled(v));
    assert.deepEqual([obrazek.status, obrazek.headers.get('content-type')], [200, 'image/jpeg']);
    const res = await admin.req.post(`${PL}/${f.pletarka}/reference/${f.prace}/smazat`);
    assert.equal(misto(res), `${PL}/${v}?saved=prace`);
    assert.equal((await sql`SELECT 1 FROM pletarky_reference WHERE public_id = ${f.prace}`).length, 0);
  });

  describe('soubory dokladů', () => {
    const PF = '/ucetnictvi/prijate-faktury';
    const sHlavickou = (cookie, p, hlavicky = {}) => fetch(BASE + p, { headers: { cookie, ...hlavicky }, redirect: 'manual' });

    test('doklad účtenky: stará adresa přesměruje i s dotazem, veřejná pošle soubor s ETag, nezměněný 304', async () => {
      const vu = await verejne('receipts', f.uctenka);
      let res = await admin.req.get(`${UC}/${f.uctenka}/soubor?download=1`);
      assert.equal(res.status, 302);
      assert.equal(misto(res), `${UC}/${vu}/soubor?download=1`);
      assert.equal(res.headers.get('content-disposition'), null);

      res = await admin.req.get(`${UC}/${vu}/soubor`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.match(res.headers.get('content-disposition'), /^inline/);
      assert.equal(res.headers.get('cache-control'), 'private, no-cache');
      assert.equal(await res.text(), `%PDF-1.4 dokladU ${r}`);
      const etag = res.headers.get('etag');
      assert.match(etag, /^"[A-Za-z0-9_-]{22}"$/);
      assert.ok(!etag.includes(f.soubor_dokladU), 'jméno souboru ani v ETagu');
      assert.match((await admin.req.get(`${UC}/${vu}/soubor?download=1`)).headers.get('content-disposition'), /^attachment/);

      res = await sHlavickou(admin.cookie, `${UC}/${vu}/soubor`, { 'if-none-match': etag });
      assert.equal(res.status, 304);
      // Nový doklad má stejnou adresu: ETag se změní, prohlížeč nedostane starý.
      await sql`UPDATE receipts SET attachment_path = ${f.soubor_dokladU2} WHERE id = ${f.uctenka}`;
      try {
        res = await sHlavickou(admin.cookie, `${UC}/${vu}/soubor`, { 'if-none-match': etag });
        assert.equal(res.status, 200);
        assert.notEqual(res.headers.get('etag'), etag);
        assert.equal(await res.text(), `%PDF-1.4 dokladU2 ${r}`);
      } finally {
        await sql`UPDATE receipts SET attachment_path = ${f.soubor_dokladU} WHERE id = ${f.uctenka}`;
      }
    });

    test('doklad přijaté faktury na veřejné adrese, účtenka bez dokladu 404', async () => {
      const vp = await verejne('accounting_invoices', f.prijata);
      assert.equal(misto(await admin.req.get(`${PF}/${f.prijata}/soubor`)), `${PF}/${vp}/soubor`);
      const res = await admin.req.get(`${PF}/${vp}/soubor`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), `%PDF-1.4 dokladF ${r}`);
      // Vydaná faktura pod adresou přijaté nic nevydá.
      assert.equal((await admin.req.get(`${PF}/${await verejne('accounting_invoices', f.faktura)}/soubor`)).status, 404);
      assert.equal((await admin.req.get(`${UC}/${'0'.repeat(32)}/soubor`)).status, 404);
    });

    test('stará adresa podle jména přesměruje na doklad záznamu, jiný soubor nevydá', async () => {
      const vu = await verejne('receipts', f.uctenka);
      let res = await admin.req.get(`/doklady/soubor/${f.soubor_dokladU}?download=1`);
      assert.equal(res.status, 302);
      assert.equal(misto(res), `${UC}/${vu}/soubor?download=1`);
      res = await admin.req.get(`/doklady/soubor/${f.soubor_dokladF}`);
      assert.equal(misto(res), `${PF}/${await verejne('accounting_invoices', f.prijata)}/soubor`);
      // Soubor přílohy úkolu ani neexistující jméno se podle jména nevydá.
      res = await admin.req.get(`/doklady/soubor/${f.soubor_priloha}`);
      assert.equal(res.status, 404);
      assert.ok(!(await res.text()).includes('PDF'));
      assert.equal((await admin.req.get(`/doklady/soubor/va-neni-${r}.pdf`)).status, 404);
    });

    test('bez práva na doklad stará adresa nepřesměruje a veřejné ID neprozradí', async () => {
      const bez = await clovek('BezUctenek', { admin: true });
      await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${bez.id}, 'ucetnictvi.uctenky', FALSE)`;
      let res = await bez.req.get(`/doklady/soubor/${f.soubor_dokladU}`);
      assert.equal(res.status, 404);
      assert.equal(misto(res), null);
      assert.equal((await bez.req.get(`${UC}/${await verejne('receipts', f.uctenka)}/soubor`)).status, 403);
      // Omezený na e-shop: účtenky nevidí vůbec.
      res = await omezeny.req.get(`/doklady/soubor/${f.soubor_dokladU}`);
      assert.notEqual(res.status, 302);
      assert.equal(misto(res), null);
    });

    test('odkazy na doklady v seznamech a detailech jsou podle veřejného ID, jméno souboru v adrese není', async () => {
      const vu = await verejne('receipts', f.uctenka);
      const vp = await verejne('accounting_invoices', f.prijata);
      for (const [stranka, odkaz] of [[`${UC}?q=${encodeURIComponent(`VAU${r}`)}`, `${UC}/${vu}/soubor`], [`${UC}/${vu}`, `${UC}/${vu}/soubor`],
        [`${PF}?q=${encodeURIComponent(`VAP${r}`)}`, `${PF}/${vp}/soubor`], [`${PF}/${vp}`, `${PF}/${vp}/soubor`]]) {
        const html = await (await admin.req.get(stranka)).text();
        assert.ok(html.includes(`href="${odkaz}"`), `${stranka}: ${odkaz}`);
        assert.ok(!html.includes('/doklady/soubor/'), `${stranka}: stará adresa podle jména`);
      }
    });
  });
});
