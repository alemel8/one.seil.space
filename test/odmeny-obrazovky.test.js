// Obrazovky Účetnictví → Odměny pletařkám (src/routes/odmeny-pletarek.js) proti
// běžícímu serveru. Pravidla a zápisy hlídá test/pletarky-odmeny.test.js, čtení
// a věty test/odmeny-prehled.test.js. Tady se hlídá:
//
//  - každý formulář projde tak, jak na stránce je, a co se tím stane;
//  - dvojí odeslání, dvě odeslání naráz a stránka otevřená předem: nic se nezdvojí
//    a nezapíše se nic podle údajů, které už neplatí;
//  - co nejde zapsat, vrátí stránku s důvodem a s tím, co obsluha napsala;
//  - QR kód a údaje k opsání odpovídají dokladu a chybí všude, kde se platit nesmí;
//  - bez práva nikdo neuvidí ani nezapíše nic;
//  - výpadek při vystavení dokladu neskončí chybou 500.
//
// Den je skutečný, server jiný nezná. Doklad (PDF a e-mail) se u e-shopu tohohle
// testu nedokončí nikdy: zarážka v databázi vyhodí výjimku, jako kdyby právě
// spadla. Skutečné PDF hlídá test/odmeny-prohlizec.test.js. Jen smyšlené údaje,
// po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/odmeny-obrazovky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { dekoduj, formulare } from './pomocnici/karta-pletarek.js';
import { vykresliStranku } from './pomocnici/render.js';
import { behem } from './pomocnici/soubeh.js';
import { IBAN, ICO, JINY_IBAN, JINY_UCET, UCET, UDAJE, odmenyKTestu } from './pomocnici/odmeny.js';
import { MEDIA_DIR } from '../src/attachments.js';
import { kc } from '../src/odmeny-prehled.js';
import {
  bezOdmeny, dokoncitDoklad, priraditFakturu, ulozNesouhlas, ulozUdaje, udajeKVyplate, uzVyplaceno, vzitPlatbuZpet, zapsatPlatbu, zrusitOdmenu,
} from '../src/pletarky-odmeny.js';
import { VETY_NEPLATIT } from '../src/pletarky-vyplata.js';
import { ceskeDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { qrPlatbaDataUri } from '../src/qr-platba.js';

const CESTA = '/ucetnictvi/odmeny-pletarek';
const PRAVO = 'ucetnictvi.odmeny-pletarek';
const DNES = prazskeDatum(new Date());
const pred = (n) => pridejDny(DNES, -n);
const kdyPred = (n) => new Date(`${pred(n)}T09:00:00Z`);

/** Text stránky, jak ho člověk přečte, bez menu a hlavičky. */
const text = (html) => dekoduj((/<main[\s\S]*<\/main>/.exec(html)?.[0] ?? html).replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' '))
  .replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1').trim();
/** Obsah prvku se značkou data-…, bez vnořených prvků téhož jména za ním. */
const znacka = (html, jmeno) => { const m = new RegExp(`<(\\w+)[^>]*\\b${jmeno}(?:="[^"]*")?[^>]*>([\\s\\S]*?)</\\1>`).exec(html); return m ? text(m[2]) : null; };
/** Co se platit nesmí, tam na stránce nesmí být: číslo účtu, IBAN ani QR kód. */
const BEZ_UCTU = [UCET, '2000145399', IBAN, 'data:image/'];
const bezUctu = (html, proc) => { for (const co of BEZ_UCTU) assert.ok(!html.includes(co), `${proc}: na stránce je ${co}`); };

// ── Prázdný přehled ────────────────────────────────────────────

test('prázdný přehled řekne, kdy se tu něco objeví', async () => {
  const html = await vykresliStranku('accounting/odmeny-pletarek', {
    kSchvaleni: [], kVyplate: [], ukoncene: [], nesouhlasy: [], vyplacene: { roky: [], rok: null, celkem: 0, pletarky: [] }, veta: 'Teď není co schvalovat ani platit.', kc, dnes: DNES, VETY_NEPLATIT,
  });
  const t = text(html);
  for (const veta of [
    'Teď není co schvalovat ani platit.', 'Nic nečeká na schválení Zakázka se tu objeví sama, jakmile pletařka předá hotový kus.',
    'Nic k zaplacení Odměna sem přejde, jakmile ji schválíte.', 'Zatím žádná vyplacená odměna Odměna sem přejde sama, až banka platbu zaúčtuje a One SEIL ji stáhne.',
  ]) assert.ok(t.includes(veta), veta);
  assert.ok(!html.includes('data-ukoncene'), 'sbalená část jen s obsahem');
});

test('výběr dokladu bez dokladů řekne, co udělat', async () => {
  const p = {
    z: { ico: ICO, cislo: 'POP27-0001', zadani: {} }, udaje: { ucet: UCET, zmeneno: null }, jmeno: 'Marie Smyšlená', cena: 800, kVyplate: 800, odkazy: { schvaleni: `${CESTA}/schvalit/1` },
  };
  const vyber = async (ucel) => text(await vykresliStranku('accounting/odmena-doklady', { p, ucel, hledat: '', poChybe: null, doklady: [], prekazka: null, smi: {}, CHYBY_POLI: {}, NEUHRAZENA: '', UHRAZENA: '', kc, dnes: DNES }));
  assert.ok((await vyber('faktura')).includes('Za posledních 90 dnů tu žádný volný doklad není Fakturu od pletařky napřed zapište do Přijatých faktur, potom se tu objeví.'));
  assert.ok((await vyber('vyplaceno')).includes('Za posledních 90 dnů tu žádný volný doklad není Účtenku nebo fakturu napřed zapište do Účetnictví, potom se tu objeví.'));
});

describe('Odměny pletařkám proti serveru', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let ucetni; let jen; let bez; let zarazka;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 5, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    ucetni = await od.clovek({ first_name: 'Jana', last_name: 'Účetní' }, {
      [PRAVO]: true, 'ucetnictvi.banka': true, 'ucetnictvi.prijate-faktury': true, 'ucetnictvi.uctenky': true, 'crm.pletarky': true, 'ucetnictvi.poptavky': true,
    });
    // Bez uloženého zákazu by zbytek systému viděl, zavřené předem je jen tohle právo.
    jen = await od.clovek({}, {
      [PRAVO]: true, 'ucetnictvi.banka': false, 'ucetnictvi.prijate-faktury': false, 'ucetnictvi.uctenky': false, 'crm.pletarky': false, 'ucetnictvi.poptavky': false,
    });
    // Správce všechno ostatní vidí, tohle právo je předem vypnuté i jemu.
    bez = await od.clovek({ is_admin: true });
    zarazka = `odmeny_obrazovky_${od.r}`;
    await sql.unsafe(`
      CREATE FUNCTION ${zarazka}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'zkouška: doklad nejde dokončit'; END $$;
      CREATE TRIGGER ${zarazka} BEFORE UPDATE OF pokus_at ON pletarky_odmeny FOR EACH ROW WHEN (NEW.shop_id = ${Number(shop.id)}) EXECUTE FUNCTION ${zarazka}();`);
  });
  after(async () => {
    if (!sql) return;
    try {
      if (zarazka) await sql.unsafe(`DROP TRIGGER IF EXISTS ${zarazka} ON pletarky_odmeny; DROP FUNCTION IF EXISTS ${zarazka}();`);
      await od?.uklid();
    } finally {
      await sql.end();
    }
  });

  // ── Zakázky, odměny a stránky ─────────────────────────────────

  /** Zakázka předaná před 12 a převzatá před 8 dny, cena 800 Kč. */
  const zakazka = ({ osloveni = {}, kde = shop, ...volby } = {}) => od.zakazka(kde, {
    co: 'Čepice', ...volby,
    osloveni: {
      termin: pred(14), odeslano_at: kdyPred(60), odpoved_at: kdyPred(59), rozhodnuto_at: kdyPred(58), potvrzeno_at: kdyPred(57),
      potvrzeni: { cena: 800, termin: pred(14), prizeDo: pred(50), pletarkaPlatceDph: false }, predano_at: kdyPred(12), doruceno_at: kdyPred(8), ...osloveni,
    },
  });
  const BEZ_CENY = { cena_prace: null, potvrzeno_at: null, potvrzeni: null };
  const VYUCTOVANI = { profil: { ico: ICO }, udaje: { narozeni: null, vyuctovani_at: kdyPred(50), vyuctovani_zneni: '2026-01-01' } };
  const VLASTNI = { profil: { ico: ICO }, udaje: { narozeni: null } };
  const fakturaOd = (sloupce = {}) => od.faktura({ issue_date: pred(6), due_date: pridejDny(DNES, 8), ...sloupce });

  async function hotova(x, v) {
    assert.equal(v.ok, true, JSON.stringify(v));
    return { x, id: v.id, url: `${CESTA}/${v.publicId}`, o: await od.odmena(v.id) };
  }
  /** Schválená nezaplacená odměna: { x, id, url, o }. `druh` = doklad | vyuctovani | faktura. */
  async function schvalena(druh = 'doklad', { faktura = {}, ...volby } = {}) {
    const x = await zakazka({ ...(druh === 'vyuctovani' ? VYUCTOVANI : druh === 'faktura' ? VLASTNI : {}), ...volby });
    if (druh !== 'faktura') return hotova(x, await od.schval(x, { now: new Date() }));
    const f = await fakturaOd(faktura);
    return hotova(x, await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id, uzivatelId: ucetni.id }));
  }
  const zaplacena = async (o, dne = pred(1)) => { await od.zaplat({ receipt_id: o.o.receipt_id, invoice_id: o.o.invoice_id }, { dne }); return o; };

  const naSchvaleni = (x, konec = '') => `${CESTA}/schvalit/${x.o}${konec}`;
  /** Dny a částky mají na stránce pevné mezery. V testu na nich nezáleží a hledaný den by se s nimi nenašel. */
  const html = async (res) => (await res.text()).replace(/\u00a0/g, ' ');
  /** Stránka jako HTML, čeká 200. */
  async function stranka(url, kdo = ucetni) {
    const res = await kdo.get(url);
    assert.equal(res.status, 200, `${url}: ${res.status}`);
    assert.equal(res.headers.get('cache-control'), 'no-store', 'stránka s údaji se v prohlížeči neukládá');
    return html(res);
  }

  /** Formulář stránky, jak ho prohlížeč odešle: { akce, pole: [[jméno, hodnota]], potvrzeni, html, otevreny }. */
  function formular(html, konec, vyber = '') {
    const nalezene = formulare(html).filter((f) => f.akce.endsWith(konec) && f.html.includes(vyber));
    assert.ok(nalezene.length, `na stránce není formulář ${konec}`);
    const [f] = nalezene;
    const pole = [...f.html.matchAll(/<input\b([^>]*)>/g)].map(([, a]) => [/\bname="([^"]*)"/.exec(a)[1], dekoduj(/\bvalue="([^"]*)"/.exec(a)?.[1] ?? '')]);
    return { ...f, pole, potvrzeni: dekoduj(/data-potvrdit="([^"]*)"/.exec(f.html)?.[1] ?? '').replace(/\u00a0/g, ' ') };
  }
  /** Odešle formulář, `prepis` = co do něj obsluha napsala. */
  const odesli = (f, prepis = {}, kdo = ucetni) => kdo.post(f.akce, [...f.pole.filter(([k]) => !(k in prepis)), ...Object.entries(prepis)]);

  const kam = (res) => { assert.equal(res.status, 302, `čekalo se přesměrování, přišlo ${res.status}`); return res.headers.get('location'); };
  /** Zápis neprošel: 422, důvod v hlášce, nic dalšího. Vrací HTML. */
  async function neproslo(res, duvod) {
    assert.equal(res.status, 422);
    const obsah = await html(res);
    const hlaska = znacka(obsah, 'data-neproslo');
    assert.ok(hlaska?.includes(duvod), `hláška: ${hlaska}`);
    return obsah;
  }
  /** Celý řádek odměny, jejího dokladu a počty okolo. Dvě porovnání po sobě: nezměnilo se nic. */
  const vse = async (o) => ({
    pocty: await od.pocty(), radek: (await sql`SELECT to_jsonb(x) AS r FROM pletarky_odmeny x WHERE id = ${o.id}`)[0]?.r,
    uctenka: o.o.receipt_id && await od.uctenkaPodleId(o.o.receipt_id), faktura: o.o.invoice_id && await od.fakturaPodleId(o.o.invoice_id),
  });
  async function nicSeNezmenilo(o, prace) {
    const pred1 = await vse(o);
    const vysledek = await prace();
    assert.deepEqual(await vse(o), pred1, 'v databázi se něco změnilo');
    return vysledek;
  }

  // ── Přehled ───────────────────────────────────────────────────

  describe('přehled', () => {
    test('zakázka ke schválení a odměna k výplatě: kdo, kolik, do kdy a kam kliknout', async () => {
      const x = await zakazka({ co: 'Svetr s copánky' });
      const o = await schvalena();
      const html = await stranka(CESTA);
      const radek = (atribut) => new RegExp(`<tr ${atribut}[^>]*>[\\s\\S]*?</tr>`).exec(html)[0];
      const ke = radek(`data-ke-schvaleni="${x.o}"`);
      assert.ok(text(ke).includes(`${x.p.cislo} Svetr s copánky Marie Smyšlená`) && text(ke).includes('800 Kč') && text(ke).includes(ceskeDatum(pridejDny(pred(8), 14))), text(ke));
      assert.ok(ke.includes(`href="${naSchvaleni(x)}" class="btn btn-primary`) && text(ke).endsWith('Schválit…'));
      const k = radek(`data-k-vyplate="${o.o.public_id}"`);
      assert.ok(text(k).includes(o.o.cislo) && text(k).includes(UDAJE.jmeno) && text(k).includes('800 Kč') && text(k).includes(ceskeDatum(o.o.splatnost)));
      assert.ok(k.includes(`href="${o.url}" class="btn btn-primary`) && text(k).endsWith('Zaplatit…'));
      assert.ok(text(k).includes('Doklad pletařce zatím neodešel.'));
      bezUctu(html, 'přehled');
      for (const tajne of [UDAJE.narozeni, ceskeDatum(UDAJE.narozeni), UDAJE.ulice, UDAJE.psc]) assert.ok(!html.includes(tajne), tajne);
    });

    test('co schválit nejde: proč, a u části místo částky co udělat', async () => {
      const [udaje, predani, ceka, cast, faktura] = [
        await zakazka({ udaje: null }), await zakazka({ stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } }),
        await zakazka({ osloveni: { predano_at: kdyPred(1), doruceno_at: null } }),
        await zakazka({ stav: 'zrusena', osloveni: { stav: 'zrusena', rozhodnuto_at: kdyPred(3), predano_at: null, doruceno_at: null } }), await zakazka(VLASTNI),
      ];
      const bezCeny = await zakazka({ osloveni: BEZ_CENY });
      const html = await stranka(CESTA);
      const radek = (x) => text(new RegExp(`<tr data-ke-schvaleni="${x.o}"[^>]*>[\\s\\S]*?</tr>`).exec(html)[0]);
      assert.ok(radek(udaje).includes('Chybí, kam odměnu poslat. Zapište údaje za pletařku, nebo jí napište, ať je vyplní v účtu na webu.'));
      assert.ok(radek(bezCeny).includes('Cena za práci chybí. Domluvte se na ní a odměnu schvalte.') && !radek(bezCeny).includes('Kč'));
      assert.ok(radek(predani).includes('Zapište na kartě zakázky, kdy pletařka kus předala, nebo kdy ho zákazník převzal.'));
      assert.match(radek(ceka), /Půjde schválit \d+\. \d+\. \d{4}, nebo hned, jak zákazník balík převezme\./);
      assert.ok(radek(cast).includes('Domluvte se na části odměny a schvalte ji.') && radek(cast).includes(' podle domluvy ') && !radek(cast).includes('Kč'));
      assert.ok(radek(faktura).includes('Fakturu vystaví pletařka sama. Až přijde, přiřaďte ji.'));
      for (const x of [udaje, predani, ceka, faktura]) assert.ok(radek(x).endsWith('Otevřít'), 'tlačítko neslibuje schválení');
    });

    test('odměna, kterou teď platit nejde, to řekne už v přehledu a tlačítko nenabízí Zaplatit', async () => {
      const o = await schvalena();
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${o.x.pl.id}`;
      const radek = new RegExp(`<tr data-k-vyplate="${o.o.public_id}"[^>]*>[\\s\\S]*?</tr>`).exec(await stranka(CESTA))[0];
      assert.ok(text(radek).includes('Pletařka mezitím změnila číslo účtu. Ověřte ho s ní, zrušte doklad a schvalte odměnu znovu.') && text(radek).endsWith('Otevřít'));
    });

    test('vyplacené: podle roku a pletařky, neznámý rok ukáže poslední', async () => {
      const o = await zaplacena(await schvalena());
      const rok = pred(1).slice(0, 4);
      const html = await stranka(`${CESTA}?rok=${rok}`);
      assert.ok(text(html).includes(`Vyplacené v roce ${rok}`));
      assert.ok(html.includes(`data-vyplacena="${o.o.public_id}"`));
      assert.ok(!html.includes(`data-k-vyplate="${o.o.public_id}"`), 'mezi nezaplacenými už není');
      for (const dotaz of ['?rok=1999', '?rok=nesmysl', '?rok=2027%27--', '?rok=1&rok=2']) await stranka(CESTA + dotaz);
    });
  });

  // ── Schválení ─────────────────────────────────────────────────

  describe('schválení', () => {
    test('stránka ukáže, co se schvaluje, a formulář projde; odměna vznikne jednou a s ní jeden doklad', async () => {
      const x = await zakazka({ co: 'Svetr s copánky' });
      const html = await stranka(naSchvaleni(x));
      const t = text(html);
      for (const co of [
        `Drahomíra Smyšlená, zakázka ${x.p.cislo}, Svetr s copánky`, 'Zkontrolujte údaje a odměnu schvalte.', 'Odměna 800 Kč', `Zaplatit do ${ceskeDatum(pridejDny(pred(8), 14))}`,
        'Doklad Doklad o odměně', 'Bydliště Vymyšlená 12, 198 76 Tajnov', `Datum narození ${ceskeDatum(UDAJE.narozeni)}`, `Číslo účtu ${UCET}`,
        'Schválit a vystavit doklad Pletařce odejde e-mail s dokladem. Peníze pošlete vy.',
      ]) assert.ok(t.includes(co), `${co}\n${t}`);
      const f = formular(html, naSchvaleni(x), 'data-schvalit');
      assert.equal(f.potvrzeni, 'Schválit odměnu 800 Kč? Pletařka Drahomíra Smyšlená dostane e-mailem doklad. Peníze tím neodejdou, pošlete je potom vy.');

      const pred1 = await od.pocty();
      const adresa = kam(await odesli(f));
      const [o] = await od.odmeny(x);
      const { public_id: publicId } = await od.odmena(o.id);
      assert.equal(adresa, `${CESTA}/${publicId}?saved=schvaleno`);
      // Dvojklik, návrat zpět a záložka otevřená předem: totéž znovu skončí na odměně, která už je.
      assert.equal(kam(await odesli(f)), `${CESTA}/${publicId}?saved=uz`);
      assert.equal(kam(await ucetni.get(naSchvaleni(x))), `${CESTA}/${publicId}?saved=uz`, 'ani stránka schválení se znovu neukáže');
      const po = await od.pocty();
      assert.deepEqual([po.odmeny - pred1.odmeny, po.uctenky - pred1.uctenky, po.faktury - pred1.faktury, po.udalosti - pred1.udalosti], [1, 1, 0, 1]);
      const r = await od.odmena(o.id);
      assert.deepEqual([r.stav, r.druh, Number(r.castka), Number(r.k_vyplate), r.schvalil, r.duvod, r.prijemce.ucet], ['schvalena', 'doklad', 800, 800, ucetni.id, '', UCET]);

      const hlaska = async () => znacka(await stranka(`${CESTA}/${publicId}?saved=uz`), 'data-hlaska');
      assert.equal(await hlaska(), 'Odměna za tuhle zakázku už je schválená. Podruhé se nic nezapsalo.');
      await zaplacena({ o: r });
      assert.equal(await hlaska(), 'Odměna za tuhle zakázku už je vyplacená. Podruhé se nic nezapsalo.');
      const zrusena = await schvalena();
      await zrusitOdmenu(sql, { id: zrusena.id, duvod: 'omyl' });
      assert.equal(znacka(await stranka(`${zrusena.url}?saved=uz`), 'data-hlaska'), null, 'u zrušené by to nebyla pravda');
    });

    test('dvě odeslání naráz: jedna odměna, obě skončí na ní', async () => {
      const x = await zakazka();
      const f = formular(await stranka(naSchvaleni(x)), naSchvaleni(x), 'data-schvalit');
      const odpovedi = await behem(sql, (tx) => tx`SELECT 1 FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`, [() => odesli(f), () => odesli(f)]);
      const adresy = odpovedi.map(kam);
      const odmeny = await od.odmeny(x);
      assert.equal(odmeny.length, 1);
      const { public_id: publicId } = await od.odmena(odmeny[0].id);
      assert.deepEqual(adresy.sort(), [`${CESTA}/${publicId}?saved=schvaleno`, `${CESTA}/${publicId}?saved=uz`]);
    });

    test('stará stránka: změněný účet, druh dokladu, IČO ani cena se neschválí podle toho, co na ní bylo', async () => {
      const ZMENY = {
        'číslo účtu': async (x) => {
          const { zmeneno } = await udajeKVyplate(sql, x.pl.id);
          assert.equal((await ulozUdaje(sql, x.pl.id, { ucet: JINY_UCET }, { zmeneno })).ok, true);
          return (html) => assert.ok(html.includes(JINY_UCET), 'na stránce je nový účet');
        },
        'cena za práci': async (x) => {
          await sql`UPDATE poptavky_pletarky SET potvrzeni = jsonb_set(potvrzeni, '{cena}', '950'), cena_prace = 950 WHERE id = ${x.o}`;
          return (html) => assert.ok(text(html).includes('Odměna 950 Kč'));
        },
        'IČO a s ním druh dokladu': async (x) => {
          await sql`UPDATE pletarky SET ico = ${ICO} WHERE id = ${x.pl.id}`;
          return (html) => assert.ok(text(html).includes('Fakturu vystaví pletařka sama. Až přijde, přiřaďte ji.'));
        },
      };
      for (const [popis, zmen] of Object.entries(ZMENY)) {
        const x = await zakazka();
        const f = formular(await stranka(naSchvaleni(x)), naSchvaleni(x), 'data-schvalit');
        const overit = await zmen(x);
        const pred1 = await od.pocty();
        const html = await neproslo(await odesli(f), 'Údaje se mezitím změnily. Zkontrolujte je prosím znovu.');
        overit(html);
        assert.deepEqual(await od.pocty(), pred1, popis);
        assert.equal((await od.odmeny(x)).length, 0, popis);
        // Nová stránka už projde.
        if (popis !== 'IČO a s ním druh dokladu') {
          assert.match(kam(await odesli(formular(html, naSchvaleni(x), 'data-schvalit'))), /\?saved=schvaleno$/);
        }
      }
    });

    test('formulář poslaný bez skrytých polí nebo s cizí hodnotou nic neschválí', async () => {
      const x = await zakazka();
      const f = formular(await stranka(naSchvaleni(x)), naSchvaleni(x), 'data-schvalit');
      for (const prepis of [{ zmeneno: '' }, { zmeneno: '2020-01-01T00:00:00.000000Z' }, { druh: 'vyuctovani' }, { druh: '' }, { ico: ICO }, { cena: '1' }, { cena: '-800' }, { cena: '800.50' }, { cena: '' }]) {
        await neproslo(await odesli(f, prepis), 'Údaje se mezitím změnily.');
      }
      await neproslo(await ucetni.post(f.akce, {}), 'Údaje se mezitím změnily.');
      assert.equal((await od.odmeny(x)).length, 0);
    });

    test('jiná částka: chce důvod, chybu ukáže u pole a napsané nechá', async () => {
      const x = await zakazka();
      const html = await stranka(naSchvaleni(x));
      const f = formular(html, naSchvaleni(x), 'data-schvalit-jinou');
      assert.equal(f.otevreny, false, 'jiná částka je sbalená');
      const PRIPADY = [
        [{ castka: '', duvod: 'menší kus' }, 'Napište částku v korunách.'],
        [{ castka: 'osm set', duvod: 'menší kus' }, 'Částku napište v celých korunách, třeba 800.'],
        [{ castka: '700,50', duvod: 'menší kus' }, 'Částku napište v celých korunách, třeba 800.'],
        [{ castka: '-5', duvod: 'menší kus' }, 'Částku napište v celých korunách, třeba 800.'],
        [{ castka: '999999999', duvod: 'překlep' }, 'Tahle částka je mimo rozsah. Zkontrolujte ji.'],
        [{ castka: '700', duvod: '   ' }, 'Napište důvod.'],
        [{ castka: '700', duvod: 'x'.repeat(501) }, 'Důvod je moc dlouhý, zkraťte ho na 500 znaků.'],
      ];
      for (const [prepis, veta] of PRIPADY) {
        const zpet = await neproslo(await odesli(f, prepis), 'Zkontrolujte vyplněná pole.');
        const znovu = formular(zpet, naSchvaleni(x), 'data-schvalit-jinou');
        assert.ok(znovu.otevreny && text(znovu.html).includes(veta), `${JSON.stringify(prepis)}: ${text(znovu.html)}`);
        assert.equal(Object.fromEntries(znovu.pole).castka, prepis.castka.trim());
        assert.equal(Object.fromEntries(znovu.pole).duvod, prepis.duvod.trim());
      }
      assert.equal((await od.odmeny(x)).length, 0);
      kam(await odesli(f, { castka: '1 000', duvod: 'delší rukávy' }));
      const [{ id }] = await od.odmeny(x);
      const o = await od.odmena(id);
      assert.deepEqual([Number(o.k_vyplate), o.duvod], [1000, 'delší rukávy']);
      assert.ok(text(await stranka(`${CESTA}/${o.public_id}`)).includes('Důvod jiné částky delší rukávy'));
    });

    test('bez domluvené ceny: částku a důvod napíše obsluha, sama se nenabídne', async () => {
      const x = await zakazka({ osloveni: BEZ_CENY });
      const html = await stranka(naSchvaleni(x));
      assert.ok(text(html).includes('Cena za práci chybí. Domluvte se na ní s pletařkou a odměnu schvalte.') && text(html).includes('Odměna podle domluvy'));
      assert.equal(formulare(html).filter((f) => f.akce === naSchvaleni(x)).length, 1, 'jen formulář s částkou k vyplnění');
      const f = formular(html, naSchvaleni(x), 'data-schvalit-jinou');
      assert.deepEqual([Object.fromEntries(f.pole).castka, Object.fromEntries(f.pole).duvod], ['', '']);
      kam(await odesli(f, { castka: '650', duvod: 'domluveno po telefonu' }));
      const [{ id }] = await od.odmeny(x);
      assert.equal(Number((await od.odmena(id)).k_vyplate), 650);
    });

    test('pletařka, která zakázku nedostala: nic k zaplacení ani k zapsání', async () => {
      const x = await zakazka({ osloveni: { stav: 'nevybrana', predano_at: null, doruceno_at: null } });
      const html = await stranka(naSchvaleni(x));
      assert.ok(text(html).includes('Za tuhle zakázku pletařka odměnu nedostane.') && !html.includes('data-udaje') && !html.includes('/vyplaceno"') && !html.includes('/bez-odmeny"'));
      const { zmeneno } = await udajeKVyplate(sql, x.pl.id);
      for (const konec of ['', '/bez-odmeny', '/vyplaceno']) {
        await neproslo(await ucetni.post(naSchvaleni(x, konec), { duvod: 'x', castka: '100', druh: 'doklad', zmeneno, ico: '' }), 'Za tuhle zakázku pletařka odměnu nedostane.');
      }
      assert.equal((await od.odmeny(x)).length, 0);
    });

    test('zrušená zakázka: část odměny podle domluvy, částka prázdná a důvod předvyplněný', async () => {
      for (const [osloveni, stav, duvod] of [[{ stav: 'zrusena' }, 'zrusena', 'hotová část kusu'], [{ stav: 'zrusena', duvod_zruseni: 'dohoda' }, undefined, 'podle domluvy']]) {
        const x = await zakazka({ stav, osloveni: { ...osloveni, rozhodnuto_at: kdyPred(3), predano_at: null, doruceno_at: null } });
        const html = await stranka(naSchvaleni(x));
        assert.ok(text(html).includes('Domluvte se na části odměny a schvalte ji.') && text(html).includes('Domluvená cena byla 800 Kč.'));
        const f = formular(html, naSchvaleni(x), 'data-schvalit-jinou');
        const pole = Object.fromEntries(f.pole);
        assert.deepEqual([pole.castka, pole.duvod], ['', duvod]);
        // I celá domluvená cena je tu rozhodnutí obsluhy a chce důvod.
        await neproslo(await odesli(f, { castka: '800', duvod: '' }), 'Zkontrolujte vyplněná pole.');
        kam(await odesli(f, { castka: '300' }));
        const [{ id }] = await od.odmeny(x);
        assert.deepEqual([Number((await od.odmena(id)).k_vyplate), (await od.odmena(id)).duvod], [300, duvod]);
      }
    });

    test('vyúčtování: s IČO a bez data narození, ARES neodpovídá a schválit jde i tak', async () => {
      const x = await zakazka(VYUCTOVANI);
      const html = await stranka(naSchvaleni(x));
      const t = text(html);
      assert.ok(t.includes(`IČO ${ICO}`) && t.includes('Sídlo Vymyšlená 12, 198 76 Tajnov') && !t.includes('Datum narození'));
      assert.equal(znacka(html, 'data-zivnost'), 'Živnost se teď nepodařilo ověřit. Schválit jde i tak.');
      kam(await odesli(formular(html, naSchvaleni(x), 'data-schvalit')));
      const [o] = await od.odmeny(x);
      assert.equal(o.druh, 'vyuctovani');
    });

    test('chybí údaje, předání, nebo je brzy: stránka řekne co a tlačítko Schválit nemá, poslaný formulář neprojde', async () => {
      const PRIPADY = [
        [{ udaje: null }, 'Chybí, kam odměnu poslat: jméno, adresa, datum narození, číslo účtu.', 'udaje'],
        [{ udaje: { ucet: '', iban: '' } }, 'Chybí, kam odměnu poslat: číslo účtu.', 'udaje'],
        [{ stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } }, 'Zapište na kartě zakázky, kdy pletařka kus předala, nebo kdy ho zákazník převzal.', 'predani'],
        [{ osloveni: { predano_at: kdyPred(1), doruceno_at: null } }, 'nebo hned, jak zákazník balík převezme.', 'ceka'],
      ];
      for (const [volby, veta, co] of PRIPADY) {
        const x = await zakazka(volby);
        const html = await stranka(naSchvaleni(x));
        assert.ok(html.includes(`data-co="${co}"`) && text(html).includes(veta), text(html));
        assert.ok(!html.includes('Schválit a vystavit doklad') && !html.includes('data-ucet'));
        const { zmeneno } = await udajeKVyplate(sql, x.pl.id);
        await neproslo(await ucetni.post(naSchvaleni(x), { druh: 'doklad', zmeneno: zmeneno ?? '', ico: '', cena: '800' }), veta);
        assert.equal((await od.odmeny(x)).length, 0);
      }
      const udaje = await zakazka({ udaje: null });
      assert.ok(text(await stranka(naSchvaleni(udaje))).includes('Pletařka je vyplní v účtu na webu, nebo je zapište za ni.'));
      assert.ok((await stranka(naSchvaleni(udaje))).includes(`href="/crm/pletarky/${(await sql`SELECT public_id FROM pletarky WHERE id = ${udaje.pl.id}`)[0].public_id}#vyplata"`), 'vede na kartu pletařky');
      const rozpracovana = await zakazka({ stav: 'objednana', osloveni: { predano_at: null, doruceno_at: null } });
      const html = await stranka(naSchvaleni(rozpracovana));
      assert.ok(text(html).includes('Zakázka ještě není hotová. Odměnu půjde schválit, až pletařka kus předá.') && !html.includes('<form method="post" action="/ucetnictvi'));
    });

    test('jiný účet než posledně, poprvé změněný účet a letos už vyplaceno', async () => {
      const pl = await od.pletarka(shop);
      const drivejsi = await schvalena('doklad', { pl });
      await zaplacena(drivejsi, DNES);
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = '2800828200/2010', iban = 'CZ0000000000000000000000' WHERE pletarka_id = ${pl.id}`;
      const x = await zakazka({ pl });
      let html = await stranka(naSchvaleni(x));
      assert.equal(znacka(html, 'data-jiny-ucet'),
        'Číslo účtu je jiné než posledně, tehdy končilo 5399/0800. Než schválíte, zavolejte pletařce na číslo, které máte z dřívějška, a ověřte ho.');
      assert.ok(text(html).includes('Letos už dostala 800 Kč.'));
      assert.ok(html.includes('Schválit a vystavit doklad'), 'neblokuje');
      // Změna jen před pomlčkou: konec je stejný a jako rozdíl by nic neřekl.
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${pl.id}`;
      html = await stranka(naSchvaleni(x));
      assert.ok(znacka(html, 'data-jiny-ucet').startsWith('Číslo účtu je jiné než posledně, liší se číslicemi před pomlčkou. Než schválíte, zavolejte'));

      const poprve = await zakazka({ udaje: { ucet_zmenen_at: kdyPred(4) } });
      html = await stranka(naSchvaleni(poprve));
      assert.equal(znacka(html, 'data-zmeneny-ucet'),
        `Číslo účtu se ${ceskeDatum(pred(4))} změnilo a ještě jsme na něj nic neposílali. Než schválíte, zavolejte pletařce na číslo, které máte z dřívějška, a ověřte ho.`);
      assert.ok(!html.includes('data-jiny-ucet') && !text(html).includes('Letos už dostala'));
    });

    test('doklad, který u zakázky už je: upozorní a nabídne ho', async () => {
      const x = await zakazka();
      await od.uctenka({ number: `HOT-${od.r}`, receipt_date: pred(5), notes: `odměna ${x.p.cislo}`, amount: 800, total_amount: 800 });
      const html = await stranka(naSchvaleni(x));
      assert.ok(znacka(html, 'data-existujici-doklad').startsWith(`U téhle zakázky už je doklad HOT-${od.r} na 800 Kč. Nejde o tutéž odměnu?`));
      assert.ok(html.includes(`href="${naSchvaleni(x)}/vyplaceno?hledat=HOT-${od.r}"`) && !html.includes(`/faktura?hledat=HOT-${od.r}"`), 'účtenku nejde přiřadit jako fakturu');
      assert.ok(html.includes('Schválit a vystavit doklad'), 'neblokuje');
      assert.equal(text(html).split('Už vyplaceno').length, 2, 'tlačítko je na stránce jednou, dole by bylo podruhé');

      // Faktura jde i přiřadit. U pletařky, která fakturu posílá sama, je Přiřadit fakturu i hlavní krok.
      const sIco = await zakazka(VYUCTOVANI);
      await fakturaOd({ supplier_number: `SAMA-${od.r}` });
      const uVyuctovani = await stranka(naSchvaleni(sIco));
      assert.ok(uVyuctovani.includes(`href="${naSchvaleni(sIco)}/faktura?hledat=SAMA-${od.r}"`) && !uVyuctovani.includes(`href="${naSchvaleni(sIco)}/faktura"`));
      const sama = await zakazka(VLASTNI);
      const uVlastni = await stranka(naSchvaleni(sama));
      assert.ok(uVlastni.includes(`href="${naSchvaleni(sama)}/faktura?hledat=SAMA-${od.r}"`) && uVlastni.includes(`href="${naSchvaleni(sama)}/faktura" class="btn btn-primary"`));
    });

    test('po lhůtě: schválit jde a zaplatit se má hned, co schválit nejde, se má hned vyřídit', async () => {
      const DAVNO = { predano_at: kdyPred(45), doruceno_at: kdyPred(40) };
      const lhuta = ceskeDatum(pridejDny(pred(40), 14));
      const kSchvaleni = await stranka(naSchvaleni(await zakazka({ osloveni: DAVNO })));
      assert.ok(text(kSchvaleni).includes(`Lhůta byla do ${lhuta}, zaplaťte hned.`) && kSchvaleni.includes('Schválit a vystavit doklad'));
      assert.ok(!kSchvaleni.includes('Zaplatit do'), 'na dokladu bude dnešní den, starý by mátl');
      for (const volby of [{ udaje: null }, VLASTNI]) {
        const t = text(await stranka(naSchvaleni(await zakazka({ ...volby, osloveni: DAVNO }))));
        assert.ok(t.includes(`Lhůta byla do ${lhuta}, vyřiďte to hned.`) && !t.includes('zaplaťte hned'), t);
      }
    });

    test('platba za zrušenou odměnu téže zakázky: upozorní dřív, než odejde podruhé', async () => {
      const prvni = await schvalena();
      await zrusitOdmenu(sql, { id: prvni.id, duvod: 'Špatná částka' });
      await od.pohyb({ variable_symbol: prvni.o.vs, amount: 800, transaction_date: '2018-05-14' });
      const VETA = 'V bance je platba za zrušenou odměnu téhle zakázky: 800 Kč z 14. 5. 2018. Než pošlete novou, ověřte, jestli peníze už neodešly.';
      const html = await stranka(naSchvaleni(prvni.x));
      assert.ok(znacka(html, 'data-platby-zrusenych').startsWith(VETA));
      assert.ok(html.includes(`href="/ucetnictvi/banka?q=${prvni.o.vs}`));
      const druha = await hotova(prvni.x, await od.schval(prvni.x, { now: new Date() }));
      const detail = await stranka(druha.url);
      assert.ok(znacka(detail, 'data-platby-zrusenych').startsWith(VETA));
      assert.match(detail, /<details class="pop-odpoved" data-presto>\s*<summary[^>]*>Peníze ještě neodešly, ukázat QR kód…/, 'QR kód je sbalený');
    });

    test('výpadek při vystavení dokladu: odměna platí, žádná chyba 500 a detail řekne, co zbývá', async () => {
      const x = await zakazka();
      const res = await odesli(formular(await stranka(naSchvaleni(x)), naSchvaleni(x), 'data-schvalit'));
      const adresa = kam(res);
      const html = await stranka(adresa);
      assert.ok(text(html).includes('Odměna je schválená. E-mail s dokladem ale neodešel, podívejte se níž.'));
      assert.equal(znacka(html, 'data-odeslani'), 'Doklad zatím neodešel. One SEIL ho za pár minut zkusí poslat sám.');
      assert.ok(html.includes('data-znovu') && html.includes('data-platba'), 'zaplatit jde, poslat znovu taky');
      // Ani Zkusit znovu, dokud výpadek trvá.
      const zpet = kam(await odesli(formular(html, '/znovu')));
      assert.match(zpet, /\?error=neodeslano$/);
      assert.ok(text(await stranka(zpet)).includes('Doklad se ani teď nepodařilo odeslat. Zkuste to za chvíli, nebo ho pošlete pletařce sami.'));
    });

    test('neznámá zakázka', async () => {
      for (const id of ['999999999', '0', 'nesmysl', '-1', '1%27', '99999999999999999999']) {
        for (const konec of ['', '/faktura', '/vyplaceno']) {
          assert.equal((await ucetni.get(`${CESTA}/schvalit/${id}${konec}`)).status, 404, id + konec);
          assert.equal((await ucetni.post(`${CESTA}/schvalit/${id}${konec}`, {})).status, 404, id + konec);
        }
        assert.equal((await ucetni.post(`${CESTA}/schvalit/${id}/bez-odmeny`, { duvod: 'x' })).status, 404);
      }
    });
  });

  // ── Bez odměny ────────────────────────────────────────────────

  test('bez odměny: chce důvod, podruhé nic nezapíše a jde vrátit', async () => {
    const x = await zakazka();
    const f = formular(await stranka(naSchvaleni(x)), '/bez-odmeny');
    assert.equal(f.otevreny, false);
    assert.equal(f.potvrzeni, `Zapsat zakázku ${x.p.cislo} bez odměny? Pletařka Drahomíra Smyšlená za tuhle zakázku nic nedostane. Nic se jí neposílá.`);
    const zpet = await neproslo(await odesli(f, { duvod: ' ' }), 'Zkontrolujte vyplněná pole.');
    assert.ok(formular(zpet, '/bez-odmeny').otevreny && text(formular(zpet, '/bez-odmeny').html).includes('Napište důvod.'));

    const adresa = kam(await odesli(f, { duvod: 'kus si nechala' }));
    assert.match(adresa, /\?saved=bez$/);
    assert.match(kam(await odesli(f, { duvod: 'jiný důvod' })), /\?saved=uz$/);
    const [o, ...dalsi] = await od.odmeny(x);
    assert.deepEqual([o.stav, dalsi.length, (await od.odmena(o.id)).duvod], ['neni', 0, 'kus si nechala']);
    const html = await stranka(adresa);
    const t = text(html);
    assert.ok(t.includes('Zapsáno, zakázka je bez odměny.') && t.includes('Pletařka za tuhle zakázku nic nedostane.') && t.includes('Důvod: kus si nechala') && !t.includes('Kč'));
    bezUctu(html, 'bez odměny');

    const vratit = formular(html, '/zrusit');
    assert.equal(vratit.potvrzeni, `Vrátit zakázku ${x.p.cislo} ke schválení? Pletařka Drahomíra Smyšlená za ni potom odměnu dostane, až ji schválíte.`);
    const vraceno = kam(await odesli(vratit, { duvod: 'omyl' }));
    assert.ok(text(await stranka(vraceno)).includes('Zápis „bez odměny“ už neplatí.'));
    assert.match(kam(await odesli(vratit, { duvod: 'omyl' })), /\?saved=zruseno-driv$/);
    await stranka(naSchvaleni(x));
  });

  // ── Přiřadit fakturu ──────────────────────────────────────────

  describe('přiřadit fakturu', () => {
    test('faktura, která sedí: nabídne se první a přiřadí se jedním klepnutím, podruhé nic', async () => {
      const x = await zakazka(VLASTNI);
      const f = await fakturaOd();
      const cizi = await fakturaOd({ supplier: 'Papírnictví', supplier_ico: '45274649', amount: 100, total_amount: 100 });
      const html = await stranka(naSchvaleni(x, '/faktura'));
      const doklad = (id) => new RegExp(`<li data-doklad="faktura:${id}">[\\s\\S]*?</li>`).exec(html)[0];
      assert.ok(text(doklad(f.id)).includes('Sedí IČO Sedí jméno Sedí částka Nezaplacená'));
      assert.ok(html.indexOf(f.id) < html.indexOf('data-ostatni') && html.indexOf('data-ostatni') < html.indexOf(cizi.id), 'co nesedí v ničem, je sbalené');
      assert.ok(text(html).includes(`Vyberte fakturu, kterou pletařka za tuhle zakázku poslala. Odměna se tím schválí a zaplatíte ji potom podle faktury na účet ${UCET}. Pletařce nic neodejde.`));
      assert.ok(text(html).includes('Přijaté faktury za posledních 90 dnů') && text(html).includes('Starší doklad najdete podle čísla.'));
      const p = formular(html, '/faktura', f.id);
      assert.equal(p.potvrzeni, `Přiřadit fakturu ${f.supplier_number} na 800 Kč? Odměna pro pletařku Drahomíra Smyšlená bude schválená a zaplatíte ji podle téhle faktury. Pletařce nic neodejde.`);
      const adresa = kam(await odesli(p));
      assert.match(adresa, /\?saved=prirazeno$/);
      assert.match(kam(await odesli(p)), /\?saved=uz$/);
      assert.equal((await od.odmeny(x)).length, 1);
      const t = text(await stranka(adresa));
      assert.ok(t.includes('Faktura je přiřazená a odměna schválená. Pletařce se nic neposílalo.') && t.includes('Je na faktuře jiný účet? Neplaťte a zeptejte se pletařky.'));
      assert.ok(!t.includes('E-mail pletařce'), 'k její faktuře se nic neposílá');
    });

    test('jiné IČO nebo částka: řekne to, chce důvod a posílá zpátky přesně to, co ukázala', async () => {
      const x = await zakazka(VLASTNI);
      const f = await fakturaOd({ supplier_ico: '45274649', amount: 950, total_amount: 950 });
      const html = await stranka(naSchvaleni(x, '/faktura'));
      const p = formular(html, '/faktura', f.id);
      const li = new RegExp(`<li data-doklad="faktura:${f.id}">[\\s\\S]*?</li>`).exec(html)[0];
      assert.ok(text(li).includes('IČO na faktuře je jiné než u pletařky. Na faktuře je 950 Kč, domluvených bylo 800 Kč.'));
      assert.equal(p.otevreny, false);
      assert.deepEqual(p.pole.filter(([k]) => k === 'rozdily'), [['rozdily', 'ico'], ['rozdily', 'castka']]);
      const zpet = await neproslo(await odesli(p), 'Zkontrolujte vyplněná pole.');
      assert.ok(formular(zpet, '/faktura', f.id).otevreny && text(formular(zpet, '/faktura', f.id).html).includes('Napište důvod.'));
      // Fakturu mezitím někdo opravil: potvrzení platilo pro jinou částku.
      await sql`UPDATE accounting_invoices SET amount = 990, total_amount = 990 WHERE id = ${f.id}`;
      const jina = await neproslo(await odesli(p, { duvod: 'patří sem' }), 'Údaje se mezitím změnily. Zkontrolujte je prosím znovu.');
      assert.equal((await od.odmeny(x)).length, 0);
      const znovu = formular(jina, '/faktura', f.id);
      assert.equal(Object.fromEntries(znovu.pole).duvod, 'patří sem', 'důvod zůstal');
      kam(await odesli(znovu));
      const [o] = await od.odmeny(x);
      const r = await od.odmena(o.id);
      assert.deepEqual([Number(r.k_vyplate), r.duvod, r.invoice_id], [990, 'patří sem', f.id]);
    });

    test('bez potvrzení neprojde ani přímý požadavek; zaplacená patří do Už vyplaceno; obsazená řekne komu', async () => {
      const x = await zakazka(VLASTNI);
      const nesedi = await fakturaOd({ amount: 950, total_amount: 950 });
      await neproslo(await ucetni.post(naSchvaleni(x, '/faktura'), { id: nesedi.id }), 'Údaje se mezitím změnily.');
      const { zmeneno } = await udajeKVyplate(sql, x.pl.id);
      await neproslo(await ucetni.post(naSchvaleni(x, '/faktura'), { id: nesedi.id, zmeneno }), 'Faktura s odměnou nesedí. Jestli patří k téhle zakázce, potvrďte to a napište důvod.');
      const uhrazena = await fakturaOd({ status: 'Zaplacena', paid_date: pred(2) });
      const html = await neproslo(await ucetni.post(naSchvaleni(x, '/faktura'), { id: uhrazena.id, zmeneno }), 'Faktura už je zaplacená. Zapište ji přes Už vyplaceno.');
      assert.ok(html.includes(`href="${naSchvaleni(x)}/vyplaceno?hledat=${uhrazena.supplier_number}"`));
      const jina = await schvalena('faktura');
      await neproslo(await ucetni.post(naSchvaleni(x, '/faktura'), { id: jina.o.invoice_id, zmeneno }),
        `Faktura už patří k zakázce ${jina.x.p.cislo}. Požádejte pletařku o zvláštní fakturu na každý kus.`);
      for (const id of ['', 'neexistuje', "' OR 1=1"]) await neproslo(await ucetni.post(naSchvaleni(x, '/faktura'), { id, zmeneno }), 'Doklad nejde použít. Vyberte přijatou fakturu nebo účtenku.');
      assert.equal((await od.odmeny(x)).length, 0);
    });

    test('mezitím změněný účet: faktura se nepřiřadí a stránka ukáže nový', async () => {
      const x = await zakazka(VLASTNI);
      const f = await fakturaOd();
      const p = formular(await stranka(naSchvaleni(x, '/faktura')), '/faktura', f.id);
      await ulozUdaje(sql, x.pl.id, { ucet: JINY_UCET });
      const html = await neproslo(await odesli(p), 'Údaje se mezitím změnily. Zkontrolujte je prosím znovu.');
      assert.ok(text(html).includes(`zaplatíte ji potom podle faktury na účet ${JINY_UCET}. Pletařce nic neodejde.`));
      assert.equal((await od.odmeny(x)).length, 0);
    });

    test('pletařka bez IČO fakturu nemá, stránka to řekne a doklady nenabízí', async () => {
      const x = await zakazka();
      const html = await stranka(naSchvaleni(x, '/faktura'));
      assert.ok(znacka(html, 'data-prekazka').startsWith('Pletařka nemá IČO.') && !html.includes('data-doklad=') && !html.includes('<dt>'));
      assert.ok(!(await stranka(naSchvaleni(x))).includes(`href="${naSchvaleni(x)}/faktura"`), 'ani na stránce schválení');
    });

    test('starší faktura jde najít podle čísla, značky v hledání jsou text', async () => {
      const x = await zakazka(VLASTNI);
      const stara = await fakturaOd({ supplier_number: `STARA-${od.r}`, issue_date: pred(200) });
      assert.ok(!(await stranka(naSchvaleni(x, '/faktura'))).includes(stara.id));
      assert.ok((await stranka(naSchvaleni(x, `/faktura?hledat=stara-${od.r}`))).includes(stara.id));
      // V seznamu Přijatých faktur stojí číslo z POHODY nebo interní číslo, ne číslo od dodavatele.
      const zPohody = await fakturaOd({ number: `POH-${od.r}`, internal_number: `INT-${od.r}` });
      for (const cislo of [`POH-${od.r}`, `int-${od.r}`, zPohody.supplier_number]) {
        assert.ok((await stranka(naSchvaleni(x, `/faktura?hledat=${cislo}`))).includes(zPohody.id), cislo);
      }
      const html = await stranka(naSchvaleni(x, `/faktura?hledat=${encodeURIComponent('"><script>x</script>')}`));
      assert.ok(!html.includes('<script>x</script>') && text(html).includes('Žádný doklad s tímhle číslem'));
    });
  });

  // ── Už vyplaceno ──────────────────────────────────────────────

  describe('už vyplaceno', () => {
    test('účtenka: den je povinný, zapíše se jednou a nevznikne žádný doklad', async () => {
      const x = await zakazka();
      const u = await od.uctenka({ vendor: UDAJE.jmeno, receipt_date: pred(3) });
      const html = await stranka(naSchvaleni(x, '/vyplaceno'));
      for (const veta of [
        'Vyberte doklad, kterým už pletařka odměnu dostala.', 'Jen se zapíše, že je zaplacená. Žádný doklad nevznikne, nic se neplatí a pletařce nic neodejde.', 'Faktury a účtenky za posledních 90 dnů',
      ]) assert.ok(text(html).includes(veta), veta);
      const f = formular(html, '/vyplaceno', `value="${u.id}"`);
      assert.equal(dekoduj(/data-potvrdit-castka="([^"]*)"/.exec(f.html)[1]), `Zapsat {castka} jako vyplacenou odměnu? Pletařka Drahomíra Smyšlená už je dostala dokladem ${u.number}. Nic se neplatí ani neposílá.`);
      assert.ok(text(f.html).includes('Doklad může být za víc zakázek, napište jen díl za tuhle. Zbývá na něm 800 Kč.'));
      assert.ok(text(f.html).includes(`Doklad je z ${ceskeDatum(pred(3))}. Podle dne platby se počítá, kolik pletařka za rok dostala.`));
      assert.deepEqual([Object.fromEntries(f.pole).k_vyplate, Object.fromEntries(f.pole).dne], ['800', ''], 'den platby u účtenky nikdo neví');
      const PRIPADY = [
        [{ dne: '' }, 'Vyplňte den.'], [{ dne: pridejDny(DNES, 1) }, 'Vyplňte skutečný den, nejpozději dnešní.'], [{ dne: '2026-02-31' }, 'Vyplňte skutečný den, nejpozději dnešní.'],
        [{ dne: pred(2), k_vyplate: '' }, 'Napište, kolik pletařka dostala.'], [{ dne: pred(2), k_vyplate: 'moc' }, 'Částku napište v korunách, třeba 800 nebo 800,50.'],
      ];
      for (const [prepis, veta] of PRIPADY) {
        const zpet = formular(await neproslo(await odesli(f, prepis), 'Zkontrolujte vyplněná pole.'), '/vyplaceno', `value="${u.id}"`);
        assert.ok(zpet.otevreny && text(zpet.html).includes(veta), `${JSON.stringify(prepis)}: ${text(zpet.html)}`);
        for (const [k, v] of Object.entries(prepis)) assert.equal(Object.fromEntries(zpet.pole)[k], v);
      }
      await neproslo(await odesli(f, { dne: pred(2), k_vyplate: '800,01' }), 'Na dokladu už tolik nezbývá. Zkontrolujte částku.');
      const pred1 = await od.pocty();
      const adresa = kam(await odesli(f, { dne: pred(2) }));
      assert.match(adresa, /\?saved=vyplaceno$/);
      assert.match(kam(await odesli(f, { dne: pred(2) })), /\?saved=uz$/);
      const po = await od.pocty();
      assert.deepEqual([po.odmeny - pred1.odmeny, po.uctenky - pred1.uctenky, po.faktury - pred1.faktury], [1, 0, 0]);
      const detail = await stranka(adresa);
      const t = text(detail);
      assert.ok(t.includes('Odměna je zapsaná jako vyplacená. Nic se neplatí ani neposílá.'));
      assert.ok(t.includes(`Vyplaceno ${ceskeDatum(pred(2))}.`) && t.includes(`800 Kč dostala pletařka dokladem ${u.number}. One SEIL žádný doklad nevystavil.`));
      bezUctu(detail, 'už vyplaceno');

      const zrusit = formular(detail, '/zrusit');
      assert.equal(zrusit.potvrzeni, `Zrušit zápis, že pletařka Drahomíra Smyšlená dostala 800 Kč? Zakázka se vrátí ke schválení. Doklad ${u.number} zůstane, jen k odměně přestane patřit.`);
      assert.match(kam(await odesli(zrusit, { duvod: 'omyl' })), /\?saved=zruseno$/);
      assert.equal((await od.uctenkaPodleId(u.id)).status, 'Nezaúčtována', 'účtenka se nemění');
    });

    test('nezaplacená faktura: řekne proč a kam s ní, přímý požadavek neprojde', async () => {
      const x = await zakazka(VLASTNI);
      const f = await fakturaOd();
      const VETA = 'Faktura je nezaplacená. Jestli už peníze odešly, přiřaďte k ní platbu v Bance, nebo ji označte jako zaplacenou. Jestli ne, použijte Přiřadit fakturu.';
      const html = await stranka(naSchvaleni(x, '/vyplaceno'));
      const li = new RegExp(`<li data-doklad="faktura:${f.id}">[\\s\\S]*?</li>`).exec(html)[0];
      assert.ok(text(li).includes(VETA) && !li.includes('<form') && li.includes(`href="${naSchvaleni(x)}/faktura?hledat=${f.supplier_number}"`));
      assert.ok(li.includes(`href="/ucetnictvi/prijate-faktury/${f.public_id}"`), 'odkaz na fakturu');
      const bezIco = await zakazka();
      const uBezIco = new RegExp(`<li data-doklad="faktura:${f.id}">[\\s\\S]*?</li>`).exec(await stranka(naSchvaleni(bezIco, '/vyplaceno')))[0];
      assert.ok(text(uBezIco).endsWith('přiřaďte k ní platbu v Bance, nebo ji označte jako zaplacenou.'), 'bez IČO fakturu přiřadit nejde a stránka to nenabízí');
      const zpet = await neproslo(await ucetni.post(naSchvaleni(x, '/vyplaceno'), { typ: 'faktura', id: f.id, k_vyplate: '800', dne: pred(1) }), VETA);
      assert.equal(text(new RegExp(`<li data-doklad="faktura:${f.id}">[\\s\\S]*?</li>`).exec(zpet)[0]).split(VETA).length, 2, 'důvod je u dokladu jednou');
      assert.deepEqual([(await od.odmeny(x)).length, (await od.fakturaPodleId(f.id)).status], [0, 'Nezaplacena']);
    });

    test('faktura zaplacená z banky, s DPH: den je podle banky, díl bez DPH zvlášť', async () => {
      const x = await zakazka({ ...VLASTNI, profil: { ico: ICO, platce_dph: true }, osloveni: { potvrzeni: { cena: 1000, termin: pred(14), prizeDo: pred(50), pletarkaPlatceDph: true }, cena_prace: 1000 } });
      const f = await fakturaOd({ amount: 1000, vat_amount: 210, total_amount: 1210 });
      await od.zaplat({ invoice_id: f.id }, { dne: pred(4), castka: 1210 });
      const html = await stranka(naSchvaleni(x, '/vyplaceno'));
      const p = formular(html, '/vyplaceno', f.id);
      assert.deepEqual([Object.fromEntries(p.pole).k_vyplate, Object.fromEntries(p.pole).castka, Object.fromEntries(p.pole).dne], ['1210', '1000', undefined]);
      assert.ok(text(p.html).includes(`Peníze odešly ${ceskeDatum(pred(4))}, podle banky.`));
      const zpet = await neproslo(await odesli(p, { castka: '1300' }), 'Zkontrolujte vyplněná pole.');
      assert.ok(text(zpet).includes('Částka bez DPH musí být v korunách a nejvýš tolik, kolik pletařka dostala.'));
      assert.ok(text(await neproslo(await odesli(p, { castka: '' }), 'Zkontrolujte vyplněná pole.')).includes('Napište, kolik z toho je bez DPH.'));
      kam(await odesli(p));
      const [{ id }] = await od.odmeny(x);
      const o = await od.odmena(id);
      assert.deepEqual([Number(o.castka), Number(o.k_vyplate), o.vyplaceno_dne], [1000, 1210, pred(4)]);
    });

    test('doklad, který není', async () => {
      const x = await zakazka();
      for (const b of [{}, { typ: 'uctenka', id: '999999999' }, { typ: 'jiny', id: '1' }, { typ: 'faktura', id: 'neni' }, { typ: 'uctenka', id: "1' OR 1" }]) {
        await neproslo(await ucetni.post(naSchvaleni(x, '/vyplaceno'), { ...b, k_vyplate: '800', dne: pred(1) }), 'Doklad nejde použít. Vyberte přijatou fakturu nebo účtenku.');
      }
    });
  });

  // ── Detail: k zaplacení ───────────────────────────────────────

  describe('k zaplacení', () => {
    test('QR kód a údaje k opsání odpovídají dokladu, u všech tří druhů', async () => {
      const PRIPADY = [['doklad', {}], ['vyuctovani', {}], ['faktura', { faktura: { supplier_number: `FV-${od.r}-2027/018` } }]];
      for (const [druh, volby] of PRIPADY) {
        const o = await schvalena(druh, volby);
        const html = await stranka(o.url);
        const zprava = `Odměna ${o.o.cislo}`;
        const qr = await qrPlatbaDataUri({ iban: IBAN, amount: 800, variableSymbol: o.o.vs, message: zprava });
        assert.ok(html.includes(`<img src="${qr}"`), `${druh}: QR kód nese účet, částku, symbol a zprávu z dokladu`);
        assert.deepEqual([znacka(html, 'data-ucet'), znacka(html, 'data-vs'), znacka(html, 'data-zprava')], [UCET, o.o.vs, zprava]);
        assert.equal(znacka(html, 'data-veta'), `Zaplaťte 800 Kč do ${ceskeDatum(o.o.splatnost)}.`);
        assert.equal(znacka(html, 'data-po-zaplaceni'), 'Každou odměnu plaťte zvlášť. Zaplaťte jen jednou. Na Vyplaceno se přepne, až banka platbu zaúčtuje a One SEIL ji stáhne. Když se to ani další pracovní den nestane, přiřaďte platbu v Bance.');
        assert.equal(html.includes('data-ucet-na-fakture'), druh === 'faktura');
        assert.ok(!html.includes('data-platce') && !html.includes('data-platby-navic'));
        for (const tajne of [ceskeDatum(UDAJE.narozeni), UDAJE.ulice, '19876']) assert.ok(!html.includes(tajne), 'adresa a datum narození jsou jen na dokladu');
      }
    });

    test('po lhůtě: zaplatit hned', async () => {
      const o = await schvalena();
      await sql`UPDATE pletarky_odmeny SET splatnost = ${pred(3)} WHERE id = ${o.id}`;
      assert.equal(znacka(await stranka(o.url), 'data-veta'), `Zaplaťte 800 Kč hned, lhůta byla do ${ceskeDatum(pred(3))}.`);
    });

    test('plátce DPH: k zaplacení s daní a ověřit v registru', async () => {
      const x = await zakazka({ ...VLASTNI, profil: { ico: ICO, platce_dph: true }, osloveni: { potvrzeni: { cena: 800, termin: pred(14), prizeDo: pred(50), pletarkaPlatceDph: true } } });
      const f = await fakturaOd({ amount: 800, vat_amount: 168, total_amount: 968 });
      const o = await hotova(x, await priraditFakturu(sql, { osloveniId: x.o, invoiceId: f.id }));
      const html = await stranka(o.url);
      assert.ok(html.includes(await qrPlatbaDataUri({ iban: IBAN, amount: 968, variableSymbol: o.o.vs, message: `Odměna ${o.o.cislo}` })));
      assert.ok(text(html).includes('Zaplaťte 968 Kč do') && text(html).includes('Odměna 968 Kč (800 Kč + DPH)'));
      assert.equal(znacka(html, 'data-platce'),
        'Než zaplatíte, ověřte v registru plátců DPH, že pletařka není nespolehlivý plátce a že má zveřejněný tenhle účet. Když něco z toho nesedí, neplaťte a zeptejte se účetní.');
    });

    test('faktura bez číslic v čísle: symbol žádný, a účet, který QR kód nesvede, jde opsat', async () => {
      const o = await schvalena('faktura', { faktura: { supplier_number: 'FAKTURA' } });
      let html = await stranka(o.url);
      assert.equal(znacka(html, 'data-vs'), 'žádný, nechte prázdný');
      assert.ok(html.includes(await qrPlatbaDataUri({ iban: IBAN, amount: 800, variableSymbol: '', message: 'Odměna FAKTURA' })));
      await sql`UPDATE pletarky_odmeny SET prijemce = prijemce || '{"iban":"nesmysl"}' WHERE id = ${o.id}`;
      html = await stranka(o.url);
      assert.ok(text(html).includes('QR kód nejde vytvořit, opište údaje ručně.') && !html.includes('data:image/') && znacka(html, 'data-ucet') === UCET);
    });

    test('nesouhlas: její text a varování jsou nad QR kódem; Vyřízeno chce, co stránka ukázala', async () => {
      const o = await schvalena();
      const napis = (co) => ulozNesouhlas(sql, { shopId: shop.id, contactId: o.x.pl.contact_id, publicId: o.o.public_id, text: co });
      await napis('Nesedí částka, <b>bylo to</b> 900 Kč.');
      const html = await stranka(o.url);
      assert.equal(znacka(html, 'data-veta'), 'Pletařka píše, že v dokladu něco nesedí.');
      const poradi = ['data-nesouhlas', 'Nesedí částka, &lt;b&gt;bylo to&lt;/b&gt; 900 Kč.', 'Než zaplatíte, domluvte se s pletařkou. Když píše o jiném účtu, neměňte ho podle zprávy: změní si ho sama v účtu, nebo ho zapište až po zavolání na číslo, které máte z dřívějška.', 'Vyřízeno, doklad platí', 'data-platba'].map((co) => html.indexOf(co));
      assert.ok(poradi.every((x, i) => x > (poradi[i - 1] ?? 0)), JSON.stringify(poradi));
      assert.ok(text(html).includes('Když doklad nesedí, zrušte ho dole a schvalte odměnu znovu.'));
      const f = formular(html, '/vyrizeno');
      assert.equal(f.potvrzeni, `Platí doklad ${o.o.cislo} na 800 Kč beze změny? Zapište to, až když jste se s pletařkou Drahomíra Smyšlená domluvili. Upozornění potom zmizí a odměna půjde zaplatit.`);

      // Napsala znovu, zatímco byla stránka otevřená.
      await napis('A taky mám nový účet.');
      const zpet = kam(await nicSeNezmenilo(o, () => odesli(f)));
      assert.equal(zpet, `${o.url}?error=nesouhlas`);
      const znovu = await stranka(zpet);
      assert.ok(text(znovu).includes('Pletařka mezitím napsala znovu. Přečtěte si to.') && text(znovu).includes('A taky mám nový účet.'));
      const druhy = formular(znovu, '/vyrizeno');
      assert.equal(kam(await odesli(druhy)), `${o.url}?saved=vyrizeno`);
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(druhy))), `${o.url}?saved=vyrizeno`, 'podruhé nic');
      const po = await stranka(`${o.url}?saved=vyrizeno`);
      assert.ok(text(po).includes('Zapsáno, doklad platí.') && znacka(po, 'data-veta').startsWith('Zaplaťte 800 Kč do') && !po.includes('data-nesouhlas>'));
      assert.ok(text(po).includes('Pletařka k dokladu psala, je to vyřízené:'));
    });

    test('nesouhlas u odměny, která už je zaplacená: zpráva čeká na odpověď dál, na detailu i v přehledu', async () => {
      const o = await schvalena();
      await ulozNesouhlas(sql, { shopId: shop.id, contactId: o.x.pl.contact_id, publicId: o.o.public_id, text: 'Dohodly jsme se na 900 Kč.' });
      const vPrehledu = async () => new RegExp(`<p data-nesouhlas="${o.o.public_id}">[\\s\\S]*?</p>`).exec(await stranka(CESTA))?.[0] ?? null;
      assert.equal(await vPrehledu(), null, 'nezaplacená to říká v K výplatě');
      await zaplacena(o);
      const veta = await vPrehledu();
      assert.equal(text(veta), `Pletařka Drahomíra Smyšlená píše, že v zaplaceném dokladu ${o.o.cislo} něco nesedí. Přečíst zprávu`);
      assert.ok(veta.includes(`href="${o.url}"`));

      const html = await stranka(o.url);
      assert.equal(znacka(html, 'data-veta'), `Vyplaceno ${ceskeDatum(pred(1))}.`);
      bezUctu(html, 'zaplacená s nesouhlasem');
      assert.ok(text(html).includes('Pletařka píše, že v dokladu něco nesedí.'));
      assert.ok(text(html).includes('Dohodly jsme se na 900 Kč. Peníze už odešly. Domluvte se s pletařkou, a když doklad opravdu nesedí, zeptejte se účetní, jak ho opravit. Vyřízeno, doklad platí'));
      assert.ok(!text(html).includes('Než zaplatíte'));
      const f = formular(html, '/vyrizeno');
      assert.equal(f.potvrzeni, `Platí doklad ${o.o.cislo} na 800 Kč beze změny? Zapište to, až když jste se s pletařkou Drahomíra Smyšlená domluvili. Upozornění potom zmizí.`);
      assert.equal(kam(await odesli(f)), `${o.url}?saved=vyrizeno`);
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(f))), `${o.url}?saved=vyrizeno`, 'podruhé nic');
      const po = await stranka(`${o.url}?saved=vyrizeno`);
      assert.ok(text(po).includes('Zapsáno, doklad platí.') && text(po).includes('Pletařka k dokladu psala, je to vyřízené: Dohodly jsme se na 900 Kč.') && !po.includes('/vyrizeno"'));
      assert.equal(await vPrehledu(), null);
    });

    test('nesouhlas a k tomu jiný účet: doklad neplatí, jde jen zrušit, a zpráva zůstane ke čtení', async () => {
      const o = await schvalena();
      await ulozNesouhlas(sql, { shopId: shop.id, contactId: o.x.pl.contact_id, publicId: o.o.public_id, text: 'Mám nový účet.' });
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${o.x.pl.id}`;
      const html = await stranka(o.url);
      bezUctu(html, 'jiný účet a nesouhlas');
      assert.equal(znacka(html, 'data-veta'), VETY_NEPLATIT.ucet);
      assert.ok(text(html).includes('Mám nový účet.') && text(html).includes('Když píše o jiném účtu, neměňte ho podle zprávy'));
      assert.ok(!html.includes('/vyrizeno"') && !text(html).includes('Vyřízeno, doklad platí'), 'doklad se starým účtem neplatí');
      kam(await odesli(formular(html, '/zrusit')));
      const po = await stranka(o.url);
      assert.ok(text(po).includes('Pletařka k dokladu psala: Mám nový účet.') && !po.includes('/vyrizeno"'));
    });

    test('kde se platit nesmí, není QR kód ani číslo účtu', async () => {
      const zmenenyUcet = await schvalena();
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${zmenenyUcet.x.pl.id}`;
      const vedena = await schvalena('faktura');
      await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${pred(1)} WHERE id = ${vedena.o.invoice_id}`;
      const zBanky = await zaplacena(await schvalena());
      const jinak = await schvalena('vyuctovani');
      await zapsatPlatbu(sql, { id: jinak.id, dne: pred(1), duvod: 'v hotovosti' });
      const zrusena = await schvalena();
      await zrusitOdmenu(sql, { id: zrusena.id, duvod: 'omyl' });
      const PRIPADY = [
        [zmenenyUcet, 'Pletařka mezitím změnila číslo účtu. Ověřte ho s ní, zrušte doklad a schvalte odměnu znovu.', '/zrusit'],
        [vedena, 'Faktura je vedená jako zaplacená, platba v bance ale chybí. Než zaplatíte, ověřte, jestli peníze už neodešly.', '/zaplaceno-jinak'],
        [zBanky, `Vyplaceno ${ceskeDatum(pred(1))}.`, null],
        [jinak, `Vyplaceno ${ceskeDatum(pred(1))}.`, null],
        [zrusena, `Odměna je zrušená, podle dokladu ${zrusena.o.cislo} neplaťte.`, null],
      ];
      for (const [o, veta, hlavni] of PRIPADY) {
        const html = await stranka(o.url);
        assert.equal(znacka(html, 'data-veta'), veta);
        bezUctu(html, veta);
        assert.ok(!html.includes('data-platba') && !text(html).includes('Zaplaťte'), veta);
        assert.equal(text(html).includes('Zaplacenou odměnu už zrušit nejde. Jen když je k ní omylem přiřazená cizí platba, zrušte párování v Bance.'), o === zBanky);
        if (!hlavni) continue;
        assert.equal(formulare(html).filter((f) => f.akce === o.url + hlavni).length, 1, 'na stránce jednou');
        const nahore = html.slice(html.indexOf('data-veta'), html.indexOf('id="oOdmene"'));
        assert.match(nahore, /<summary class="btn btn-primary">/, 'čím se to vyřeší, je hned pod větou');
        assert.ok(nahore.includes(`action="${o.url}${hlavni}"`) && !formular(html, hlavni).otevreny);
      }
      const html = await stranka(vedena.url);
      assert.ok(text(html).includes('Když už pletařka peníze má, zapište to přes Zaplaceno jinak. Když peníze ještě neodešly, otevřete fakturu a změňte její stav na Nezaplacená. QR kód se tu potom objeví.'));
      assert.ok(html.includes(`href="/ucetnictvi/prijate-faktury/${(await od.fakturaPodleId(vedena.o.invoice_id)).public_id}"`));
      assert.ok(text(await stranka(vedena.url, jen)).includes('Když peníze ještě neodešly, požádejte toho, kdo má Přijaté faktury, ať změní stav faktury na Nezaplacená.'));
    });

    test('platba, která už v bance je: řekne to a QR kód je sbalený', async () => {
      const o = await schvalena();
      await od.pohyb({ variable_symbol: o.o.vs, transaction_date: '2018-05-14' });
      const html = await stranka(o.url);
      assert.equal(znacka(html, 'data-veta'), 'V bance už je za tuhle zakázku platba. Než zaplatíte, podívejte se na ni.');
      assert.ok(znacka(html, 'data-platby-navic').startsWith('V bance je platba se stejným variabilním symbolem a částkou: 800 Kč z 14. 5. 2018. K téhle odměně ale přiřazená není.'));
      assert.match(html, new RegExp(`href="/ucetnictvi/banka\\?q=${o.o.vs}(&(amp;)?ucet=\\d+)?"`));
      assert.ok(html.indexOf('data-presto') < html.indexOf('data-platba>') && !/data-presto open/.test(html));
      assert.ok(text(html).includes(`Když jsou to peníze za tuhle odměnu, přiřaďte platbu v Bance k dokladu ${o.o.cislo} a znovu neplaťte.`));
      // Odkaz opravdu najde platbu.
      const odkaz = dekoduj(/href="(\/ucetnictvi\/banka\?q=[^"]*)"/.exec(html)[1]);
      assert.ok((await (await ucetni.get(odkaz)).text()).includes(o.o.vs));
    });

    test('zaplacená dvakrát, na jiný účet a zrušená, za kterou peníze odešly', async () => {
      const dvakrat = await zaplacena(await schvalena());
      await od.pohyb({ variable_symbol: dvakrat.o.vs, transaction_date: '2018-05-14' });
      assert.ok(znacka(await stranka(dvakrat.url), 'data-platby-navic').startsWith('V bance je k téhle odměně ještě jiná platba: 800 Kč z 14. 5. 2018. Nešly peníze dvakrát, nebo se nevrátily?'));

      const jinam = await zaplacena(await schvalena());
      const ucet = (cislo) => sql`UPDATE accounting_bank_transactions SET counterparty_account = ${cislo} WHERE matched_receipt_id = ${jinam.o.receipt_id}`;
      assert.ok(!(await stranka(jinam.url)).includes('data-jiny-protiucet'), 'prázdný protiúčet nic nehlásí');
      await ucet('2800828200/2010');
      assert.equal(znacka(await stranka(jinam.url), 'data-jiny-protiucet'), 'Platba odešla na účet končící 8200/2010, na dokladu je 5399/0800. Ověřte to.');
      await ucet(JINY_UCET);
      assert.equal(znacka(await stranka(jinam.url), 'data-jiny-protiucet'), `Platba odešla na účet ${JINY_UCET}, na dokladu je ${UCET}. Ověřte to.`);
      await ucet(UCET);
      assert.ok(!(await stranka(jinam.url)).includes('data-jiny-protiucet'));

      const zrusena = await schvalena();
      await zrusitOdmenu(sql, { id: zrusena.id, duvod: 'omyl' });
      await od.pohyb({ variable_symbol: zrusena.o.vs, transaction_date: '2018-05-14' });
      assert.ok(znacka(await stranka(zrusena.url), 'data-platby-navic').startsWith('Odměna je zrušená, ale v bance je za ni platba 800 Kč z 14. 5. 2018. Než pošlete novou, ověřte, jestli peníze už neodešly.'));
    });
  });

  // ── Zaplaceno jinak ───────────────────────────────────────────

  describe('zaplaceno jinak', () => {
    test('zapíše se jednou; stejné podruhé nic nemění, jiné neprojde; jde vzít zpět', async () => {
      const o = await schvalena('vyuctovani');
      const html = await stranka(o.url);
      const f = formular(html, '/zaplaceno-jinak');
      assert.equal(f.otevreny, false);
      assert.ok(text(f.html).startsWith('Zapište, až když pletařka dostala celou částku. Třeba v hotovosti, z jiného účtu nebo jednou platbou za dvě zakázky. Obyčejná platba z banky se přiřadí sama.'));
      assert.equal(f.potvrzeni, 'Zapsat odměnu 800 Kč jako zaplacenou? Pletařka Drahomíra Smyšlená už dostala celou částku. Nic se tím neplatí ani neposílá, jen zmizí výzva k zaplacení.');
      const zpet = await nicSeNezmenilo(o, async () => neproslo(await odesli(f, { dne: pridejDny(DNES, 1), duvod: '' }), 'Zkontrolujte vyplněná pole.'));
      const znovu = formular(zpet, '/zaplaceno-jinak');
      assert.ok(znovu.otevreny && text(znovu.html).includes('Vyplňte skutečný den, nejpozději dnešní.') && text(znovu.html).includes('Napište důvod.'));

      const zapis = { dne: pred(1), duvod: 'v hotovosti při předání' };
      assert.equal(kam(await odesli(f, zapis)), `${o.url}?saved=jinak`);
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(f, zapis))), `${o.url}?saved=jinak`);
      await nicSeNezmenilo(o, async () => neproslo(await odesli(f, { ...zapis, dne: pred(2) }), 'Odměna už je zaplacená.'));
      assert.deepEqual([(await od.odmena(o.id)).vyplaceno_dne, (await od.fakturaPodleId(o.o.invoice_id)).status], [pred(1), 'Zaplacena']);
      const po = await stranka(`${o.url}?saved=jinak`);
      assert.ok(text(po).includes('800 Kč dostala pletařka jinak než platbou z banky. Zapsáno jako Zaplaceno jinak: v hotovosti při předání'));
      assert.ok(!po.includes('/zrusit"') && !po.includes('/zaplaceno-jinak"'), 'zaplacenou nejde rušit ani zapsat znovu');

      assert.ok(text(po).includes('Zapsáno, odměna je zaplacená.'));
      const vzit = formular(po, '/zaplaceno-zpet');
      assert.ok(text(vzit.html).startsWith('Jen když pletařka peníze nedostala. Odměna bude zase k zaplacení, potom půjde i zrušit.'));
      assert.equal(vzit.potvrzeni, 'Vzít zaplacení 800 Kč zpět? Odměna pro pletařku Drahomíra Smyšlená bude zase k zaplacení. Udělejte to, jen když peníze opravdu nedostala.');
      assert.equal(kam(await odesli(vzit)), `${o.url}?saved=zpet`);
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(vzit))), `${o.url}?saved=zpet`, 'podruhé nic');
      assert.ok(text(await stranka(`${o.url}?saved=zpet`)).includes('Vráceno, odměna je zase k zaplacení.'));
      assert.deepEqual([(await od.odmena(o.id)).vyplaceno_dne, (await od.fakturaPodleId(o.o.invoice_id)).status], [null, 'Nezaplacena']);
    });

    test('stará stránka: platba mezitím přišla z banky, nebo ji někdo zapsal jinak', async () => {
      const o = await schvalena();
      const f = formular(await stranka(o.url), '/zaplaceno-jinak');
      await zaplacena(o);
      const html = await nicSeNezmenilo(o, async () => neproslo(await odesli(f, { dne: pred(1), duvod: 'v hotovosti' }), 'Odměna už je zaplacená.'));
      bezUctu(html, 'zaplacená mezitím');

      const druha = await schvalena();
      const zapis = (dne) => zapsatPlatbu(sql, { id: druha.id, dne, duvod: 'v hotovosti' });
      await zapis(pred(3));
      const vzit = formular(await stranka(druha.url), '/zaplaceno-zpet');
      await vzitPlatbuZpet(sql, { id: druha.id });
      await zapis(pred(1));
      assert.equal(kam(await nicSeNezmenilo(druha, () => odesli(vzit))), `${druha.url}?error=zmeneno`, 'zapsaná je jiná platba, než jakou stránka ukázala');
      assert.ok(text(await stranka(`${druha.url}?error=zmeneno`)).includes('Údaje se mezitím změnily. Zkontrolujte je prosím znovu.'));
    });

    test('zapsaná jinak a k tomu platba z banky: vzít zpět jde a odměna zůstane vyplacená', async () => {
      const o = await schvalena();
      await zapsatPlatbu(sql, { id: o.id, dne: pred(3), duvod: 'v hotovosti' });
      await sql`UPDATE accounting_bank_transactions SET variable_symbol = ${o.o.vs} WHERE id = ${await od.zaplat({ receipt_id: o.o.receipt_id }, { dne: pred(1) })}`;
      const html = await stranka(o.url);
      assert.ok(znacka(html, 'data-platby-navic').includes('Nešly peníze dvakrát, nebo se nevrátily?'));
      const f = formular(html, '/zaplaceno-zpet');
      assert.equal(f.potvrzeni, 'Vzít zaplacení 800 Kč zpět? Odměna pro pletařku Drahomíra Smyšlená zůstane vyplacená podle platby v bance.');
      assert.ok(text(f.html).startsWith('Jen když ruční zápis nepatří sem. Odměna zůstane vyplacená podle platby v bance.'));
      const po = await stranka(kam(await odesli(f)));
      assert.ok(text(po).includes('Vráceno. Odměna je dál vyplacená, platí podle platby v bance.') && !po.includes('data-platby-navic'));
      bezUctu(po, 'zaplacená z banky');
    });

    test('u zrušené ani u odměny z Už vyplaceno nic nezapíše', async () => {
      const o = await schvalena();
      await zrusitOdmenu(sql, { id: o.id, duvod: 'omyl' });
      await nicSeNezmenilo(o, async () => neproslo(await ucetni.post(`${o.url}/zaplaceno-jinak`, { dne: pred(1), duvod: 'x' }), 'Odměna mezitím přestala platit.'));
      assert.equal(kam(await nicSeNezmenilo(o, () => ucetni.post(`${o.url}/zaplaceno-zpet`, {}))), `${o.url}?error=stav`);
      const x = await zakazka();
      const u = await od.uctenka({ receipt_date: pred(3) });
      const drive = await hotova(x, await uzVyplaceno(sql, { osloveniId: x.o, receiptId: u.id, castka: 800, kVyplate: 800, vyplacenoDne: pred(3) }));
      assert.equal(kam(await nicSeNezmenilo(drive, () => ucetni.post(`${drive.url}/zaplaceno-zpet`, { dne: pred(3) }))), `${drive.url}?error=drive`);
      assert.ok(text(await stranka(`${drive.url}?error=drive`)).includes('Odměnu zapsanou přes Už vyplaceno jde jen zrušit.'));
    });
  });

  // ── Zrušení ───────────────────────────────────────────────────

  describe('zrušení', () => {
    test('chce důvod, zruší se jednou a zakázka se vrátí ke schválení', async () => {
      const o = await schvalena();
      const f = formular(await stranka(o.url), '/zrusit');
      assert.equal(f.otevreny, false);
      assert.equal(f.potvrzeni, `Zrušit doklad ${o.o.cislo} na 800 Kč? Pletařka Drahomíra Smyšlená doklad nedostala, nic jí neodejde. Zakázka se vrátí ke schválení.`);
      assert.ok(text(f.html).startsWith('Neodešla už platba? Když ano, doklad nerušte a počkejte, až se spáruje.'));
      const zpet = await nicSeNezmenilo(o, async () => neproslo(await odesli(f, { duvod: '' }), 'Zkontrolujte vyplněná pole.'));
      assert.ok(formular(zpet, '/zrusit').otevreny && text(formular(zpet, '/zrusit').html).includes('Napište důvod.'));
      assert.equal(kam(await odesli(f, { duvod: 'špatná částka' })), `${o.url}?saved=zruseno`);
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(f, { duvod: 'znovu' }))), `${o.url}?saved=zruseno-driv`);
      assert.deepEqual([(await od.odmena(o.id)).stav, (await od.uctenkaPodleId(o.o.receipt_id)).status], ['storno', 'Storno']);
      const html = await stranka(`${o.url}?saved=zruseno`);
      assert.ok(text(html).includes('Zrušeno. Pletařce se nic neposílalo.') && text(html).includes('Důvod: špatná částka') && html.includes(`href="${naSchvaleni(o.x)}"`));
      await stranka(naSchvaleni(o.x));
    });

    test('doklad, který pletařka má: předem řekne, že jí odejde e-mail, a potom, jestli odešel', async () => {
      for (const [email, saved, veta] of [
        [null, 'zruseno-email', 'Doklad je zrušený. Pletařce odešel e-mail, že neplatí.'],
        ['pletarka@neexistuje.invalid', 'zruseno-bez-emailu', 'Doklad je zrušený, ale e-mail pletařce neodešel. Napište jí, že doklad {cislo} neplatí.'],
      ]) {
        const o = await schvalena();
        await sql`UPDATE pletarky_odmeny SET odeslano_at = NOW() WHERE id = ${o.id}`;
        const puvodni = (await sql`SELECT email FROM crm_contacts WHERE id = ${o.x.pl.contact_id}`)[0].email;
        const f = formular(await stranka(o.url), '/zrusit');
        assert.ok(f.potvrzeni.includes('Pletařce Drahomíra Smyšlená odejde e-mail, že doklad neplatí.'));
        if (email) await sql`UPDATE crm_contacts SET email = ${`${od.r}-${email}`} WHERE id = ${o.x.pl.contact_id}`;
        assert.equal(kam(await odesli(f, { duvod: 'omyl' })), `${o.url}?saved=${saved}`);
        assert.ok(text(await stranka(`${o.url}?saved=${saved}`)).includes(veta.replace('{cislo}', o.o.cislo)));
        await sql`UPDATE crm_contacts SET email = ${puvodni} WHERE id = ${o.x.pl.contact_id}`;
      }
    });

    test('stará stránka: odměna je mezitím zaplacená, zrušit nejde', async () => {
      const zBanky = await schvalena();
      const f = formular(await stranka(zBanky.url), '/zrusit');
      await zaplacena(zBanky);
      const html = await nicSeNezmenilo(zBanky, async () => neproslo(await odesli(f, { duvod: 'omyl' }), 'Odměna je zaplacená, doklad už zrušit nejde. Jen když je k ní omylem přiřazená cizí platba, zrušte párování v Bance.'));
      assert.ok(!html.includes('/zrusit"'), 'formulář už se nenabízí');
      const jinak = await schvalena();
      const g = formular(await stranka(jinak.url), '/zrusit');
      await zapsatPlatbu(sql, { id: jinak.id, dne: pred(1), duvod: 'v hotovosti' });
      await nicSeNezmenilo(jinak, async () => neproslo(await odesli(g, { duvod: 'omyl' }), 'Nejdřív vezměte zpět Zaplaceno jinak.'));
    });

    test('vlastní faktura: zůstane, jen k odměně přestane patřit', async () => {
      const o = await schvalena('faktura');
      const f = formular(await stranka(o.url), '/zrusit');
      assert.equal(f.potvrzeni, `Zrušit odměnu 800 Kč pro pletařku Drahomíra Smyšlená? Faktura ${o.o.cislo} zůstane v Přijatých fakturách, jen k odměně přestane patřit. Pletařce nic neodejde. Zakázka se vrátí ke schválení.`);
      assert.equal(kam(await odesli(f, { duvod: 'patří jinam' })), `${o.url}?saved=zruseno`);
      assert.deepEqual([(await od.fakturaPodleId(o.o.invoice_id)).status, (await od.odmena(o.id)).invoice_id], ['Nezaplacena', null]);
    });

    test('po změně účtu je důvod předvyplněný; po zrušené registraci řekne předem, že nový doklad nepůjde; POHODA', async () => {
      const ucet = await schvalena();
      await sql`UPDATE pletarky_vyplatni_udaje SET ucet = ${JINY_UCET}, iban = ${JINY_IBAN} WHERE pletarka_id = ${ucet.x.pl.id}`;
      assert.equal(Object.fromEntries(formular(await stranka(ucet.url), '/zrusit').pole).duvod, 'změna čísla účtu');

      const o = await schvalena();
      await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${o.x.pl.id}`;
      await sql`UPDATE receipts SET pohoda_exported_at = ${kdyPred(2)} WHERE id = ${o.o.receipt_id}`;
      const f = formular(await stranka(o.url), '/zrusit');
      assert.ok(text(f.html).includes('Registrace už je zrušená, nový doklad k téhle zakázce vystavit nepůjde.'));
      assert.ok(text(f.html).includes(`Doklad už šel do POHODY ${ceskeDatum(pred(2))}. Dejte vědět účetní, ať ho zruší i tam.`));
      assert.ok(!f.potvrzeni.includes('vrátí ke schválení'));
      const po = await stranka(kam(await odesli(f, { duvod: 'omyl' })));
      assert.ok(text(po).includes('Registrace už je zrušená, nový doklad k téhle zakázce vystavit nepůjde.') && !po.includes(`href="${naSchvaleni(o.x)}"`));
    });
  });

  // ── Doklad a jeho odeslání ────────────────────────────────────

  describe('doklad', () => {
    /** E-shop bez zarážky: doklad má PDF předem, server ho jen pošle. */
    let jiny;
    const PDF = Buffer.from('%PDF-1.4 zkušební doklad');
    async function sPdf({ odeslat = true } = {}) {
      jiny ??= await od.eshop();
      const o = await schvalena('doklad', { kde: jiny });
      const v = await dokoncitDoklad(sql, o.id, { pdf: async () => PDF, posli: async () => { if (!odeslat) throw new Error('Výpadek pošty'); }, znacka: async () => ({ brand: { name: 'Dílna' } }) });
      assert.equal(v.ok ?? v.chyba, odeslat ? true : 'neodeslano');
      return { ...o, soubor: (await od.uctenkaPodleId(o.o.receipt_id)).attachment_path };
    }

    test('PDF: jen s právem na Odměny, do prohlížeče se neukládá a jméno nese číslo dokladu', async () => {
      const o = await sPdf();
      const res = await ucetni.get(`${o.url}/soubor`);
      assert.deepEqual([res.status, res.headers.get('content-type'), res.headers.get('cache-control')], [200, 'application/pdf', 'private, no-store']);
      assert.match(res.headers.get('content-disposition'), new RegExp(`Doklad-o-odmene-${o.o.cislo}\\.pdf`));
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF);
      assert.ok((await stranka(o.url)).includes(`href="${o.url}/soubor"`));
      assert.equal((await bez.get(`${o.url}/soubor`)).status, 403);
      await zrusitOdmenu(sql, { id: o.id, duvod: 'omyl', posli: async () => {} });
      assert.equal((await ucetni.get(`${o.url}/soubor`)).status, 200, 'i zrušený doklad jde otevřít');
    });

    test('PDF, které není: 404 a stránka ho nenabízí', async () => {
      const bezPdf = await schvalena();
      const x = await zakazka();
      const neni = await hotova(x, await bezOdmeny(sql, { osloveniId: x.o, duvod: 'vzorek' }));
      const ztracene = await sPdf();
      await unlink(path.join(MEDIA_DIR, ztracene.soubor));
      for (const o of [bezPdf, neni, ztracene]) {
        assert.equal((await ucetni.get(`${o.url}/soubor`)).status, 404);
        assert.ok(!(await stranka(o.url)).includes(`${o.url}/soubor`));
      }
      const html = await stranka(ztracene.url);
      assert.ok(html.includes('data-pdf-znovu'), 'ztracené jde vytvořit znovu');
      assert.ok(text(html).includes('Soubor s dokladem chybí. Vytvoří se stejný, pletařce nic neodejde.'));
    });

    test('soubor mimo složku s doklady se neotevře, ani když na něj příloha faktury ukazuje', async () => {
      const cizi = path.join(tmpdir(), `odmena-${od.r}.pdf`);
      await writeFile(cizi, PDF);
      try {
        const o = await schvalena('faktura', { faktura: { attachment_path: path.relative(MEDIA_DIR, cizi) } });
        assert.ok(existsSync(path.join(MEDIA_DIR, (await od.fakturaPodleId(o.o.invoice_id)).attachment_path)), 'cesta opravdu vede k souboru');
        assert.equal((await ucetni.get(`${o.url}/soubor`)).status, 404);
        assert.ok(!(await stranka(o.url)).includes(`${o.url}/soubor`));
      } finally {
        await unlink(cizi);
      }
    });

    test('jméno stahované faktury: číslo od pletařky v něm nesmí být cesta ani uvozovky', async () => {
      const soubor = `odmena-${od.r}.pdf`;
      await writeFile(path.join(MEDIA_DIR, soubor), PDF);
      const o = await schvalena('faktura', { faktura: { supplier_number: `FV/../${od.r} "x"`, attachment_path: soubor } });
      const res = await ucetni.get(`${o.url}/soubor`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-disposition'), new RegExp(`filename="Faktura-FV-\\.\\.-${od.r}-x-\\.pdf"`));
    });

    test('Zkusit znovu: pošle to, co neodešlo, jednou', async () => {
      const o = await sPdf({ odeslat: false });
      const html = await stranka(o.url);
      assert.equal(znacka(html, 'data-odeslani'), 'Doklad neodešel. Důvod: Výpadek pošty.');
      const f = formular(html, '/znovu');
      assert.equal(f.potvrzeni, `Poslat doklad ${o.o.cislo} na 800 Kč znovu? Pletařce Drahomíra Smyšlená odejde e-mail s dokladem. Peníze se tím neplatí.`);
      assert.equal(kam(await odesli(f)), `${o.url}?saved=odeslano`);
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(f))), `${o.url}?saved=odeslano-driv`);
      const po = await stranka(`${o.url}?saved=odeslano-driv`);
      assert.ok(text(po).includes('Doklad pletařce odešel už dřív, znovu se neposílal.') && !po.includes('data-znovu'));
      await zrusitOdmenu(sql, { id: o.id, duvod: 'omyl', posli: async () => {} });
      assert.equal(kam(await nicSeNezmenilo(o, () => odesli(f))), `${o.url}?error=stav`, 'zrušený se už nepošle');
    });

    test('e-mail možná odešel: řekne to předem i u tlačítka', async () => {
      const o = await sPdf({ odeslat: false });
      await sql`UPDATE pletarky_odmeny SET chyba = '' WHERE id = ${o.id}`;
      await sql`UPDATE pletarky_odmeny SET pokus_at = NOW() - INTERVAL '1 hour' WHERE id = ${o.id}`;
      const html = await stranka(o.url);
      assert.equal(znacka(html, 'data-odeslani'), 'E-mail možná odešel. Zeptejte se pletařky, než ho pošlete znovu.');
      assert.ok(formular(html, '/znovu').potvrzeni.endsWith('E-mail možná odešel. Zeptejte se pletařky, než ho pošlete znovu.'));
      assert.ok(text(await stranka(`${o.url}?saved=schvaleno`)).includes('Odměna je schválená. E-mail s dokladem možná neodešel, podívejte se níž.'));
      assert.ok(text(new RegExp(`<tr data-k-vyplate="${o.o.public_id}"[^>]*>[\\s\\S]*?</tr>`).exec(await stranka(CESTA))[0]).includes('E-mail s dokladem možná odešel.'));
      // Právě se posílá: druhý pokus nezačne.
      await sql`UPDATE pletarky_odmeny SET pokus_at = NOW() WHERE id = ${o.id}`;
      const posila = await stranka(`${o.url}?saved=schvaleno`);
      assert.ok(text(posila).includes('Odměna je schválená. Doklad se pletařce právě posílá.') && !posila.includes('data-znovu'));
      assert.equal(znacka(posila, 'data-odeslani'), 'doklad se právě posílá, za chvíli stránku obnovte');
      assert.equal(kam(await nicSeNezmenilo(o, () => ucetni.post(`${o.url}/znovu`))), `${o.url}?error=bezi`);
      assert.ok(text(await stranka(`${o.url}?error=bezi`)).includes('Doklad se právě posílá. Zkuste to za chvíli.'));
      await nicSeNezmenilo(o, async () => neproslo(await ucetni.post(`${o.url}/zrusit`, { duvod: 'omyl' }), 'Doklad se právě posílá. Zkuste to za chvíli.'));
    });

    test('Vytvořit PDF znovu nikdy nic nepošle: neodeslaný doklad odmítne a hotové PDF nechá být', async () => {
      const neodeslany = await sPdf({ odeslat: false });
      assert.equal(kam(await nicSeNezmenilo(neodeslany, () => ucetni.post(`${neodeslany.url}/pdf-znovu`))), `${neodeslany.url}?error=zmeneno`);
      const hotovy = await sPdf();
      assert.equal(kam(await nicSeNezmenilo(hotovy, () => ucetni.post(`${hotovy.url}/pdf-znovu`))), `${hotovy.url}?saved=pdf`);
      assert.ok(text(await stranka(`${hotovy.url}?saved=pdf`)).includes('PDF dokladu je vytvořené. E-mail se neposílal.'));
    });
  });

  // ── Hlášky a adresy ───────────────────────────────────────────

  test('hláška platí jen pro stav, ve kterém odměna je; cizí kód ani text z adresy se neukáže', async () => {
    const o = await schvalena();
    for (const kod of ['zruseno', 'zruseno-email', 'jinak', 'odeslano', 'bez', '__proto__', 'constructor', '<b>x</b>', 'toString']) {
      const html = await stranka(`${o.url}?saved=${encodeURIComponent(kod)}`);
      assert.ok(!html.includes('data-hlaska') && !html.includes('<b>x</b>'), kod);
    }
    for (const kod of ['__proto__', 'constructor', 'cokoli', '<b>x</b>']) assert.equal(znacka(await stranka(`${o.url}?error=${encodeURIComponent(kod)}`), 'data-neproslo'), null, kod);
    assert.ok((await stranka(`${o.url}?saved=schvaleno`)).includes('data-hlaska'));
  });

  test('neznámá odměna je 404 ve všech adresách; číslo v adrese se přeloží na veřejné', async () => {
    const o = await schvalena();
    for (const id of ['0'.repeat(32), '999999999', 'nesmysl', "1'--"]) {
      assert.equal((await ucetni.get(`${CESTA}/${encodeURIComponent(id)}`)).status, 404, id);
      assert.equal((await ucetni.get(`${CESTA}/${encodeURIComponent(id)}/soubor`)).status, 404, id);
      for (const akce of ['vyrizeno', 'zaplaceno-jinak', 'zaplaceno-zpet', 'zrusit', 'znovu', 'pdf-znovu']) {
        assert.equal((await ucetni.post(`${CESTA}/${encodeURIComponent(id)}/${akce}`, { duvod: 'x', dne: pred(1) })).status, 404, `${id}/${akce}`);
      }
    }
    assert.equal(kam(await ucetni.get(`${CESTA}/${o.id}?saved=schvaleno`)), `${o.url}?saved=schvaleno`);
  });

  // ── Práva ─────────────────────────────────────────────────────

  describe('práva', () => {
    test('bez práva neprojde žádná stránka ani zápis, ani správci', async () => {
      const x = await zakazka();
      const f = await fakturaOd();
      const u = await od.uctenka();
      const o = await schvalena();
      const { zmeneno } = await udajeKVyplate(sql, x.pl.id);
      const cizinec = await od.clovek({}, { 'ucetnictvi.banka': true, 'ucetnictvi.uctenky': true, 'ucetnictvi.prijate-faktury': true, 'crm.pletarky': true, 'ucetnictvi.poptavky': true });
      const STRANKY = [CESTA, naSchvaleni(x), naSchvaleni(x, '/faktura'), naSchvaleni(x, '/vyplaceno'), o.url, `${o.url}/soubor`, `${CESTA}/${o.id}`];
      const ZAPISY = [
        [naSchvaleni(x), { druh: 'doklad', zmeneno, ico: '', cena: '800' }], [naSchvaleni(x, '/bez-odmeny'), { duvod: 'x' }], [naSchvaleni(x, '/faktura'), { id: f.id, zmeneno }],
        [naSchvaleni(x, '/vyplaceno'), { typ: 'uctenka', id: u.id, k_vyplate: '800', dne: pred(1) }], [`${o.url}/vyrizeno`, { videno: '' }], [`${o.url}/zaplaceno-jinak`, { dne: pred(1), duvod: 'x' }],
        [`${o.url}/zaplaceno-zpet`, {}], [`${o.url}/zrusit`, { duvod: 'x' }], [`${o.url}/znovu`, {}], [`${o.url}/pdf-znovu`, {}],
      ];
      await nicSeNezmenilo(o, async () => {
        for (const kdo of [bez, cizinec]) {
          for (const url of STRANKY) {
            const res = await kdo.get(url);
            assert.equal(res.status, 403, url);
            const telo = await res.text();
            bezUctu(telo, url);
            assert.ok(!telo.includes(o.o.cislo) && !telo.includes(UDAJE.jmeno), url);
          }
          for (const [url, telo] of ZAPISY) assert.equal((await kdo.post(url, telo)).status, 403, url);
          assert.ok(!(await (await kdo.get('/')).text()).includes(`href="${CESTA}"`), 'ani položka v menu');
        }
      });
      assert.equal((await od.odmeny(x)).length, 0);
      // Nepřihlášený skončí na přihlášení.
      const { get, post } = (await import('./pomocnici/server.js')).pozadavky('');
      for (const res of [await get(o.url), await post(`${o.url}/zrusit`, { duvod: 'x' })]) assert.ok([302, 401, 403].includes(res.status) && !String(res.headers.get('location')).includes(CESTA));
      assert.equal((await od.odmena(o.id)).stav, 'schvalena');
    });

    test('kdo má jen Odměny, zaplatí i schválí, ale nikam, kam nesmí, ho stránka neposílá', async () => {
      const x = await zakazka();
      const o = await zaplacena(await schvalena());
      await od.pohyb({ variable_symbol: o.o.vs, transaction_date: '2018-05-14' });
      for (const url of [CESTA, naSchvaleni(x), naSchvaleni(x, '/vyplaceno'), o.url, (await schvalena()).url]) {
        const main = /<main[\s\S]*<\/main>/.exec(await stranka(url, jen))[0];
        for (const cizi of ['href="/ucetnictvi/banka', 'href="/crm/', 'href="/ucetnictvi/poptavky', 'href="/ucetnictvi/uctenky', 'href="/ucetnictvi/prijate-faktury']) assert.ok(!main.includes(cizi), `${url}: ${cizi}`);
      }
      assert.match(kam(await odesli(formular(await stranka(naSchvaleni(x), jen), naSchvaleni(x), 'data-schvalit'), {}, jen)), /\?saved=schvaleno$/);
    });
  });
});
