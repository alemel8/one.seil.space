// Převzetí registrovaných pletařek z Airtable (src/pletarky-import.js, plán
// A6) bez sítě: klient scripts/lib/airtable.js dostane podvržený fetch
// a smyšlené záznamy z test/fixtures/pletarky-airtable.json. Mapování
// a sloučení běží vždy, zápis, opakování a ověření proti lokální testovací
// databázi.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/<testovací DB> \
//   node --test --test-concurrency=1 test/pletarky-import.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import {
  PLETARKY_DILNY, POLE, STAVY_PLETAREK_AIRTABLE, casSouhlasu, klicVolby, mapujPletarku, rozdelJmeno, sporneJmeno,
} from '../src/airtable-map.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { generateId } from '../src/db.js';
import { DOVEDNOSTI, KAPACITY, nastavStav, smazatPletarku, zalozPletarku } from '../src/pletarky.js';
import {
  bezOsobnichUdaju, dataPletarky, importujPletarky, nactiPletarky, overPletarky, zdrojAirtable,
} from '../src/pletarky-import.js';
import { jenDatum } from '../src/prazsky-cas.js';

const puvodniFetch = globalThis.fetch;
const puvodniKlic = process.env.AIRTABLE_API_KEY;
process.env.AIRTABLE_API_KEY = 'pat-test-jen-cteni';
const airtable = await import('../scripts/lib/airtable.js');

after(() => {
  globalThis.fetch = puvodniFetch;
  if (puvodniKlic === undefined) delete process.env.AIRTABLE_API_KEY;
  else process.env.AIRTABLE_API_KEY = puvodniKlic;
});

const P = POLE.pletarka;
const C = { dovednosti: DOVEDNOSTI, kapacity: KAPACITY };
const DNES = '2026-12-07';
const r = crypto.randomBytes(4).toString('hex');
const ZAZNAMY = JSON.parse(
  readFileSync(new URL('./fixtures/pletarky-airtable.json', import.meta.url), 'utf8').replaceAll('{r}', r),
).records;
const ID = (n) => `recPletImport${String(n).padStart(4, '0')}`;
const rec = (n) => ZAZNAMY.find((z) => z.id === ID(n));
const email = (jmeno) => `${jmeno}.${r}@pletarky-test.cz`;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ── Ukázky práce: jedinečný obsah, soubor se na disku najde podle bajtů ──
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const jedinecny = (zacatek) => Buffer.concat([zacatek, crypto.randomBytes(32)]);
const SOUBORY = new Map([
  ['/ukazka/anna-1.png', { typ: 'image/png', buf: jedinecny(PNG) }],
  ['/ukazka/bara-1.jpg', { typ: 'image/jpeg', buf: jedinecny(JPEG) }],
  ['/ukazka/cerstvy/bara-2.png', { typ: 'image/png', buf: jedinecny(PNG) }],
  ['/ukazka/hana-1.webp', { typ: 'image/webp', buf: jedinecny(WEBP) }],
]);
const soubor = (cesta) => SOUBORY.get(cesta).buf;
// Druhá ukázka Hany: nejdřív chyba serveru, pak PDF, nakonec obrázek.
const HANA_2 = {
  png: { typ: 'image/png', buf: jedinecny(PNG) },
  pdf: { typ: 'application/pdf', buf: jedinecny(Buffer.from('%PDF-1.4\n')) },
};
let hana2 = 'chyba';

/** Soubory v data/media s tímto obsahem (jiné relace tam mohou zapisovat souběžně). */
function naDisku(buf) {
  if (!existsSync(MEDIA_DIR)) return [];
  return readdirSync(MEDIA_DIR).filter((f) => {
    try {
      const cesta = path.join(MEDIA_DIR, f);
      return statSync(cesta).size === buf.length && readFileSync(cesta).equals(buf);
    } catch {
      return false;
    }
  });
}

// ── Podvržený fetch: Airtable API, odkazy na přílohy, jinam nic ──
const TABULKA = `/v0/${PLETARKY_DILNY.baze}/${PLETARKY_DILNY.pletarky}`;
const STRANKA = 4;
const volani = { seznam: [], obnova: [], stazeni: [], poruseni: [] };
const json = (telo) => new Response(JSON.stringify(telo), { status: 200, headers: { 'content-type': 'application/json' } });
const jenPole = (fields, pole) => Object.fromEntries(Object.entries(fields).filter(([k]) => pole.includes(k)));

globalThis.fetch = async (adresa, volby = {}) => {
  const u = new URL(String(adresa));
  if (u.origin === 'https://api.airtable.com') {
    if (volby.headers?.Authorization !== 'Bearer pat-test-jen-cteni') volani.poruseni.push(`bez tokenu: ${u.pathname}`);
    if (u.pathname === TABULKA) {
      volani.seznam.push(u);
      const od = Number(u.searchParams.get('offset') ?? 0);
      const pole = u.searchParams.getAll('fields[]');
      const records = ZAZNAMY.slice(od, od + STRANKA).map((z) => ({ ...z, fields: jenPole(z.fields, pole) }));
      return json(od + STRANKA < ZAZNAMY.length ? { records, offset: String(od + STRANKA) } : { records });
    }
    const z = ZAZNAMY.find((x) => u.pathname === `${TABULKA}/${x.id}`);
    if (z) {
      // Čerstvý záznam: propadlý odkaz na ukázku je v něm platný.
      volani.obnova.push(z.id);
      return json(JSON.parse(JSON.stringify(z).replaceAll('/ukazka/propadly/', '/ukazka/cerstvy/')));
    }
    volani.poruseni.push(`neznámý dotaz: ${u.pathname}`);
    return new Response('{}', { status: 404 });
  }
  if (u.hostname === 'dl.pletarky-test.invalid') {
    if (volby.headers?.Authorization) volani.poruseni.push(`token u souboru: ${u.pathname}`);
    volani.stazeni.push(u.pathname);
    // Airtable na propadlý odkaz vrací HTML stránku, ne chybu.
    if (u.pathname.startsWith('/ukazka/propadly/')) {
      return new Response('<html>Odkaz vypršel</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    const s = u.pathname === '/ukazka/hana-2.png' ? HANA_2[hana2] : SOUBORY.get(u.pathname);
    if (!s) return new Response('Chyba serveru', { status: 500 });
    return new Response(s.buf, { status: 200, headers: { 'content-type': s.typ } });
  }
  volani.poruseni.push(`síť: ${u.host}`);
  throw new Error(`Test nesmí na síť (${u.host})`);
};

const zdroj = zdrojAirtable(airtable);

/** Výpis nesmí nést jméno, e-mail, telefon, IČO ani název souboru ukázky. */
function bezOsobnichUdajuVeVypisu(vypis) {
  const text = vypis.join('\n');
  for (const zakazane of [
    /pletarky-test/i, /@/, /Testov/, /Cecílie/, /\d{3} \d{3} \d{3}/, /12 34/, /27074358|12345678/,
    /anna-svetr|ponozky\.jpg|cepice\.png|hana-cepice/,
  ]) {
    assert.doesNotMatch(text, zakazane, `ve výpisu je ${zakazane}`);
  }
}

// ── Mapování a sloučení (bez databáze) ─────────────────────────

test('načtení: jen pole importu, všechny stránky, záznamy se stejným e-mailem v jedné skupině', async () => {
  volani.seznam.length = 0;
  volani.stazeni.length = 0;
  const { zaznamy, skupiny } = await nactiPletarky(zdroj);

  assert.equal(volani.seznam.length, 3, '11 záznamů po čtyřech = tři stránky');
  for (const u of volani.seznam) {
    assert.equal(u.searchParams.get('returnFieldsByFieldId'), 'true');
    assert.deepEqual(u.searchParams.getAll('fields[]').sort(), Object.values(P).sort(), 'jen pole, která import čte');
  }
  assert.deepEqual(volani.stazeni, [], 'načtení ukázky nestahuje');
  assert.deepEqual(volani.poruseni, []);
  assert.deepEqual(zaznamy.map((z) => z.airtableId), [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 3].map(ID), 'od nejstaršího');
  assert.deepEqual(
    skupiny.map((s) => s.map((z) => z.airtableId)),
    [[1], [4], [5], [6], [7], [8], [9], [10], [11], [2, 3]].map((s) => s.map(ID)),
    'e-mail bez ohledu na velikost písmen; skupiny podle nejnovější registrace',
  );
});

test('dovednosti a kapacita: popisky na kódy, neznámé se ohlásí a zapíšou mezi ztráty', () => {
  const anna = mapujPletarku(rec(1), C);
  assert.deepEqual([anna.dovednosti, anna.kapacita, anna.ztraty, anna.upozorneni], [['svetry', 'saly'], '2-3', [], []]);

  const cecilie = mapujPletarku(rec(4), C);
  assert.deepEqual([cecilie.dovednosti, cecilie.kapacita], [['svetry'], '']);
  assert.deepEqual(cecilie.ztraty, ['dovednosti', 'kapacita']);
  assert.deepEqual(cecilie.upozorneni, [
    'Dovednost „Háčkování“ One SEIL nezná, vynechá se.',
    'Kapacitu „10 kusů“ One SEIL nezná, zůstane prázdná.',
  ]);

  // Volby jako objekty (konektor), jiná velikost písmen a mezery, krátká pomlčka, kód místo popisku.
  const jinak = mapujPletarku({ id: ID(99), fields: {
    [P.dovednosti]: [{ id: 'selA', name: ' šály a NÁKRČNÍKY ' }, 'Dětské  oblečení', 'ponozky', 'Svetry'],
    [P.kapacita]: { id: 'selB', name: '2–3 kusy' }, [P.stav]: 'Spolupracuje',
  } }, C);
  assert.deepEqual(jinak.dovednosti, ['svetry', 'ponozky', 'saly', 'detske'], 'v pořadí číselníku');
  assert.equal(jinak.kapacita, '2-3');
  assert.deepEqual([jinak.ztraty, jinak.upozorneni], [[], []]);
  assert.equal(klicVolby(' 2–3  Kusy'), '2-3 kusy');
  assert.throws(() => mapujPletarku(rec(1)), /číselníky/);
});

test('stavy: Nová, Kontaktovaná, Spolupracuje, Nespolupracuje; neznámý a chybějící jako Nová', () => {
  const stav = (hodnota) => {
    const m = mapujPletarku({ id: ID(98), fields: hodnota === undefined ? {} : { [P.stav]: hodnota } }, C);
    return [m.stav, m.overeno, m.rozhodujeOStavu];
  };
  assert.deepEqual([...STAVY_PLETAREK_AIRTABLE.keys()], ['Nová', 'Kontaktovaná', 'Spolupracuje', 'Nespolupracuje']);
  assert.deepEqual(stav('Nová'), ['spolupracuje', false, false]);
  assert.deepEqual(stav('Kontaktovaná'), ['spolupracuje', true, false]);
  assert.deepEqual(stav('Spolupracuje'), ['spolupracuje', true, true]);
  assert.deepEqual(stav('Nespolupracuje'), ['nespolupracuje', false, true]);
  assert.deepEqual(stav({ id: 'selC', name: 'Nespolupracuje' }), ['nespolupracuje', false, true], 'volba jako objekt');
  assert.deepEqual(stav('Archiv'), ['spolupracuje', false, false]);
  assert.deepEqual(stav(undefined), ['spolupracuje', false, false]);
  assert.deepEqual(
    mapujPletarku({ id: ID(98), fields: { [P.stav]: 'Archiv' } }, C).upozorneni,
    ['Stav „Archiv“ One SEIL nezná, bere se jako Nová.'],
  );

  const jeden = (n) => dataPletarky([mapujPletarku(rec(n), C)], { dnes: DNES });
  assert.deepEqual([jeden(5).stav, jeden(5).overeno], ['spolupracuje', false], 'Nová: e-mail nepotvrzený');
  assert.deepEqual([jeden(4).stav, jeden(4).overeno], ['spolupracuje', true], 'Kontaktovaná');
  assert.deepEqual([jeden(1).stav, jeden(1).overeno], ['spolupracuje', true], 'Spolupracuje');
});

test('souhlas: čas z textu „udělen …“, jinak vytvoření záznamu; text celý', () => {
  assert.equal(casSouhlasu('udělen 2026-11-07T09:30:00.000Z přes formulář na webu'), '2026-11-07T09:30:00.000Z');
  assert.equal(casSouhlasu('Souhlas udělen 2026-11-07T10:30:00+01:00'), '2026-11-07T09:30:00.000Z');
  assert.equal(casSouhlasu('udělen 2026-11-07T10:30+0100, formulář'), '2026-11-07T09:30:00.000Z');
  assert.equal(casSouhlasu('udělen 2026-11-07T09:30'), '2026-11-07T09:30:00.000Z', 'bez pásma UTC');
  assert.equal(casSouhlasu('UDĚLEN 2026-11-07T09:30:15,5Z'), '2026-11-07T09:30:15.500Z');
  for (const bez of ['telefonicky obsluze', '', null, 'udělen 2026-13-45T10:00Z', 'souhlas 2026-11-07T09:30:00Z']) {
    assert.equal(casSouhlasu(bez), null, String(bez));
  }

  const anna = dataPletarky([mapujPletarku(rec(1), C)], { dnes: DNES });
  assert.equal(anna.souhlasAt, '2026-11-07T09:30:00.000Z', 'z textu, ne vytvoření záznamu (09:30:04)');
  assert.equal(anna.souhlasText, 'udělen 2026-11-07T09:30:00.000Z přes formulář na webu');
  const cecilie = dataPletarky([mapujPletarku(rec(4), C)], { dnes: DNES });
  assert.deepEqual([cecilie.souhlasText, cecilie.souhlasAt], ['telefonicky obsluze', '2026-11-10T12:00:00.000Z']);
  assert.ok(cecilie.upozorneni.includes('V textu souhlasu není čas „udělen …“, vezme se vytvoření záznamu.'));
  assert.equal(cecilie.smazatPo, null, 'bez lhůty v Airtable ji dopočítá zápis (registrace + 2 roky)');
});

test('jméno: dělí se na poslední mezeře, sporné případy se ohlásí bez jména', () => {
  assert.deepEqual(rozdelJmeno('Dana Marie Testovací'), { jmeno: 'Dana Marie', prijmeni: 'Testovací' });
  assert.deepEqual(rozdelJmeno('  Anna   Testovací '), { jmeno: 'Anna', prijmeni: 'Testovací' });
  assert.deepEqual(rozdelJmeno('Cecílie'), { jmeno: 'Cecílie', prijmeni: '' });
  assert.deepEqual(rozdelJmeno(null), { jmeno: '', prijmeni: '' });
  assert.equal(sporneJmeno('Anna Testovací'), null);
  assert.match(sporneJmeno('Cecílie'), /^jedno slovo/);
  assert.match(sporneJmeno('Dana Marie Testovací'), /^3 slova/);
  assert.match(sporneJmeno('Ing. Eva Testovací'), /tečku nebo čárku/);
  assert.match(sporneJmeno(' '), /^chybí/);

  const dana = dataPletarky([mapujPletarku(rec(5), C)], { dnes: DNES });
  assert.deepEqual([dana.jmeno, dana.prijmeni], ['Dana Marie', 'Testovací']);
  assert.ok(dana.upozorneni.includes('Jméno: 3 slova, příjmení je jen poslední z nich.'));
  assert.doesNotMatch(dana.upozorneni.join('\n'), /Dana|Marie|Testovací/, 'hlášení bez jména');
});

test('sloučení: základem nejnovější záznam, prázdné doplní starší, ukázky a ID ze všech', () => {
  const bara = dataPletarky([rec(3), rec(2)].map((z) => mapujPletarku(z, C)), { dnes: DNES });
  assert.deepEqual(bara.airtableIds, [ID(2), ID(3)]);
  assert.equal(bara.email, email('bara'));
  assert.deepEqual([bara.stav, bara.overeno], ['nespolupracuje', true], 'novější Nespolupracuje, e-mail ze staršího Spolupracuje');
  assert.deepEqual(bara.profil, {
    dovednosti: ['cepice', 'ponozky'], kapacita: '4+', region: 'Praha', zkusenost: 'Pět let',
    o_sobe: 'Starší text o sobě', ico: '', firma_ares: '', vydejni_misto_id: '', vydejni_misto: '',
  });
  assert.deepEqual([bara.jmeno, bara.prijmeni, bara.telefon], ['Bára', 'Testovací', '+420 777 100 003']);
  assert.deepEqual([bara.poznamkaObsluhy, bara.smazatPo], ['Nespolehlivá', '2028-11-20']);
  assert.deepEqual([bara.registrovanaAt, bara.souhlasAt], ['2026-11-20T10:00:02.000Z', '2026-11-20T10:00:00.000Z']);
  assert.deepEqual(
    bara.ukazky.map((u) => [u.airtableId, u.recordId]),
    [['attPletImport002a', ID(2)], ['attPletImport003a', ID(3)]],
    'ukázka se stahuje ze svého záznamu (obnova propadlého odkazu)',
  );
  assert.deepEqual(bara.upozorneni, [
    `Sloučené záznamy se stejným e-mailem: 2, základem je nejnovější ${ID(3)}.`,
    'Starší záznamy mají jinou hodnotu (platí nejnovější): telefon, dovednosti, kapacita, poznámka.',
  ]);
  assert.deepEqual([bara.ztraty, bara.chyba], [[], null]);

  // O stavu rozhoduje nejnovější Spolupracuje nebo Nespolupracuje; Nová ani Kontaktovaná ne.
  const zaznam = (n, stav, vytvoreno) => mapujPletarku({ id: ID(n), fields: {
    [P.email]: email('slouceni'), [P.jmeno]: 'Zuzana Testovací', [P.stav]: stav, [P.vytvoreno]: vytvoreno,
  } }, C);
  const sloucene = (...stavy) => {
    const d = dataPletarky(stavy.map((s, i) => zaznam(90 + i, s, `2026-0${i + 1}-01T08:00:00.000Z`)), { dnes: DNES });
    return [d.stav, d.overeno];
  };
  assert.deepEqual(sloucene('Spolupracuje', 'Nespolupracuje'), ['nespolupracuje', true]);
  assert.deepEqual(sloucene('Nespolupracuje', 'Spolupracuje'), ['spolupracuje', true]);
  assert.deepEqual(sloucene('Nespolupracuje', 'Nová'), ['nespolupracuje', false], 'Nová o stavu nerozhoduje');
  assert.deepEqual(sloucene('Kontaktovaná', 'Nová'), ['spolupracuje', true]);
  assert.deepEqual(sloucene('Nová', 'Nová'), ['spolupracuje', false]);
  assert.deepEqual(sloucene('Nespolupracuje'), ['nespolupracuje', false]);
});

test('kontrola jako formulář: neplatný telefon a IČO se nepřevezmou, dlouhý text se zkrátí, obojí je ztráta', () => {
  const dana = dataPletarky([mapujPletarku(rec(5), C)], { dnes: DNES });
  assert.deepEqual([dana.telefon, dana.profil.ico], ['', '']);
  assert.deepEqual(dana.ztraty, ['telefon', 'IČO']);
  assert.ok(dana.upozorneni.includes('Telefon nemá tvar jako ve formuláři e-shopu, nepřevezme se.'));
  assert.ok(dana.upozorneni.includes('Pole IČO: neplatné IČO (kontrolní součet), nepřevezme se.'));

  const dlouha = dataPletarky([mapujPletarku({ id: ID(97), fields: {
    [P.email]: email('dlouha'), [P.jmeno]: 'Zuzana Testovací', [P.oSobe]: 'x'.repeat(2100), [P.vytvoreno]: '2024-01-01T08:00:00.000Z',
  } }, C)], { dnes: DNES });
  assert.equal(dlouha.profil.o_sobe.length, 2000);
  assert.deepEqual(dlouha.ztraty, ['o sobě']);
  assert.ok(dlouha.upozorneni.includes('Pole o sobě je delší než 2000 znaků, zkrátí se.'));
  assert.ok(dlouha.upozorneni.includes('Lhůta uchování (2026-01-01) už prošla, profil bude v záložce Ke smazání.'));

  assert.equal(dataPletarky([mapujPletarku(rec(8), C)]).chyba, 'nemá e-mail');
  const spatny = mapujPletarku({ id: ID(96), fields: { [P.email]: 'neni-to-e-mail' } }, C);
  assert.equal(dataPletarky([spatny]).chyba, 'e-mail nemá platný tvar');
  assert.equal(
    bezOsobnichUdaju('duplicate key (email)=(anna.x@pletarky-test.cz) tel +420 777 100 001'),
    'duplicate key (email)=(…@…) tel …',
  );
});

// ── Zápis do databáze ───────────────────────────────────────────

describe('převzetí do One SEIL', { skip: PRESKOCIT }, () => {
  const TED = new Date('2026-12-07T10:00:00.000Z');
  const HESLO = `PWDHASH:$2b$04$${'h'.repeat(53)}`;
  const EMAILY = ['anna', 'bara', 'cecilie', 'dana', 'eva', 'frantiska', 'hana', 'ivana', 'jana'].map(email);
  const ucty = {};
  const vypis = [];
  const log = (radek) => vypis.push(radek);
  let sql; let shop; let jana;

  const beh = async (volby = {}) => {
    vypis.length = 0;
    volani.stazeni.length = 0;
    return importujPletarky(sql, zdroj, { shopId: shop.id, vypis: log, ted: TED, ...volby });
  };
  const over = async () => {
    vypis.length = 0;
    return overPletarky(sql, zdroj, { shopId: shop.id, vypis: log });
  };
  const radkyVypisu = () => vypis.filter((x) => !x.startsWith('      '));

  /** Kontakt (a účet e-shopu) se smyšlenými údaji. */
  async function kontakt(jmeno, udaje, ucet) {
    const id = generateId();
    await sql`INSERT INTO crm_contacts ${sql({ id, email: email(jmeno), source: 'test-pletarky-import', ...udaje })}`;
    await sql`INSERT INTO crm_contact_shops ${sql({ contact_id: id, shop_id: shop.id, ...ucet })}`;
    return id;
  }

  /** Profil podle ID záznamu Airtable i s účtem, jak ho e-shop vidí. */
  async function profil(airtableId) {
    const [p] = await sql`
      SELECT p.*, LOWER(c.email) AS email, c.source AS kontakt_zdroj, c.phone AS kontakt_telefon,
             cs.is_registered, cs.active, cs.password_backup, cs.registered_at, cs.marketing_consent,
             cs.first_name, cs.last_name, cs.phone, cs.address, cs.city, cs.zip
        FROM pletarky p
        JOIN crm_contacts c       ON c.id = p.contact_id
        JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
       WHERE p.shop_id = ${shop.id} AND ${airtableId} = ANY(p.airtable_ids)
    `;
    return p;
  }
  const ukazky = (pletarkaId) => sql`
    SELECT path, original_name, mime, size, sha256, category, sort_order, airtable_id
      FROM attachments WHERE pletarka_id = ${pletarkaId} ORDER BY sort_order
  `;
  const pocet = async (dotaz) => (await dotaz)[0].n;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-plet-import-${r}`}, ${`Test Import ${r}`}, 'https://www.pletarky-test.cz', TRUE, '', '')
      RETURNING id, name`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;

    // Eva: registrovaný účet s heslem, bez telefonu.
    ucty.eva = await kontakt('eva', { first_name: 'Eva', last_name: 'Testovací' }, {
      is_registered: true, registered_at: new Date('2026-01-15T10:00:00Z'), password_backup: HESLO,
      first_name: 'Eva', last_name: 'Testovací', phone: '',
    });
    // Františka: registrovaný, zablokovaný účet; telefon bere z kontaktu.
    ucty.frantiska = await kontakt('frantiska', { first_name: 'Františka', last_name: 'Testovací', phone: '+420 602 000 007' }, {
      is_registered: true, active: false, password_backup: HESLO, first_name: 'Františka', last_name: 'Testovací',
    });
    // Ivana: host z objednávky (údaje jen v kontaktu), souhlas s marketingem.
    ucty.ivana = await kontakt('ivana', {
      first_name: 'Ivana', last_name: 'Testovací', phone: '+420 603 000 010', address: 'Testovací 10', city: 'Testov', zip: '100 00',
    }, { is_registered: false, marketing_consent: true });
    // Jana: profil už má z registrace přes účet e-shopu.
    ucty.jana = await kontakt('jana', { first_name: 'Jana', last_name: 'Testovací' }, {
      is_registered: true, password_backup: HESLO, first_name: 'Jana', last_name: 'Testovací', phone: '',
    });
    jana = await zalozPletarku(sql, {
      contactId: ucty.jana, shopId: shop.id, zdroj: 'formular-ucet', profil: { dovednosti: ['svetry'], kapacita: '1' },
      souhlasText: 'udělen 2026-11-19T13:00:00.000Z', souhlasAt: new Date('2026-11-19T13:00:00Z'),
    });
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ${shop?.id ?? 0}`;
    await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${EMAILY}::text[])`;
    if (shop) {
      // Převzatá ID nemají cizí klíč na e-shop, se smazáním e-shopu nezmizí.
      await sql`DELETE FROM pletarky_airtable WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    }
    for (const { path: s } of soubory) await deleteAttachment(s).catch(() => {});
    await sql.end();
  });

  test('e-shop bez výrobních kroků pletařky nemá', async () => {
    await assert.rejects(importujPletarky(sql, zdroj, { shopId: -1, vypis: log }), /není/);
    await sql`UPDATE shop_poptavky SET vyrobni_kroky = FALSE WHERE shop_id = ${shop.id}`;
    try {
      await assert.rejects(importujPletarky(sql, zdroj, { shopId: shop.id, vypis: log }), /výrobní kroky/);
      await assert.rejects(overPletarky(sql, zdroj, { shopId: shop.id, vypis: log }), /výrobní kroky/);
    } finally {
      await sql`UPDATE shop_poptavky SET vyrobni_kroky = TRUE WHERE shop_id = ${shop.id}`;
    }
  });

  test('nanečisto: vypíše, co vznikne, nic nestáhne ani nezapíše; ve výpisu jen ID, stavy a počty', async () => {
    const v = await beh();
    assert.deepEqual(v, { zaznamu: 11, pletarek: 10, novych: 8, preskoceno: 1, chyb: 1 });
    assert.deepEqual(volani.stazeni, [], 'nanečisto se ukázky nestahují');
    assert.equal(await pocet(sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE shop_id = ${shop.id}`), 1, 'jen profil, který tu už byl');
    const kontakty = await sql`SELECT LOWER(email) AS email FROM crm_contacts WHERE LOWER(email) = ANY(${EMAILY}::text[]) ORDER BY 1`;
    assert.deepEqual(kontakty.map((k) => k.email), ['eva', 'frantiska', 'ivana', 'jana'].map(email), 'žádný nový kontakt');
    for (const { buf } of SOUBORY.values()) assert.deepEqual(naDisku(buf), []);

    assert.deepEqual(radkyVypisu(), [
      `  + ${ID(1)} | spolupracuje | e-mail potvrzen | 1 ukázka | účet: nový, bez hesla`,
      `  + ${ID(4)} | spolupracuje | e-mail potvrzen | bez ukázek | účet: nový, bez hesla`,
      `  + ${ID(5)} | spolupracuje | e-mail nepotvrzen | bez ukázek | účet: nový, bez hesla`,
      `  + ${ID(6)} | spolupracuje | e-mail potvrzen | bez ukázek | účet: registrovaný, heslo beze změny`,
      `  + ${ID(7)} | spolupracuje | e-mail potvrzen | bez ukázek | účet: registrovaný, heslo beze změny, účet je zablokovaný (sleva neplatí)`,
      `  ! ${ID(8)}: nemá e-mail, nepřevezme se`,
      `  + ${ID(9)} | spolupracuje | e-mail potvrzen | 2 ukázky | účet: nový, bez hesla`,
      `  + ${ID(10)} | spolupracuje | e-mail potvrzen | bez ukázek | účet: host z objednávky → registrovaný, bez hesla`,
      `  = ${ID(11)} už je v One SEIL jako ${jana.id}; profil nevznikl z těchto záznamů, nepřevezmou se`,
      `  + ${ID(2)}, ${ID(3)} | nespolupracuje | e-mail potvrzen | 2 ukázky | účet: nový, bez hesla`,
    ]);
    assert.ok(vypis.includes('      Dovednost „Háčkování“ One SEIL nezná, vynechá se.'));
    assert.ok(vypis.includes('      Jméno: jedno slovo, celé jde do jména.'));
    bezOsobnichUdajuVeVypisu(vypis);
  });

  test('uložení: profil, účet a ukázky; existující účet si nechá heslo i telefon; záznam s nestaženou ukázkou nevznikne', async () => {
    hana2 = 'chyba';
    const v = await beh({ ulozit: true });
    assert.deepEqual(v, { zaznamu: 11, pletarek: 10, novych: 7, preskoceno: 1, chyb: 2 });
    assert.deepEqual(volani.poruseni, []);
    bezOsobnichUdajuVeVypisu(vypis);

    // Anna: nový účet bez hesla, všechna pole, ukázka beze změny s náhodným jménem souboru.
    const anna = await profil(ID(1));
    assert.deepEqual(
      [anna.zdroj, anna.stav, anna.email_overen_at?.toISOString(), anna.novy_ucet, anna.profil_smazan_at, anna.pozvanka_odeslana_at, anna.externi_id],
      ['import', 'spolupracuje', TED.toISOString(), true, null, null, null],
    );
    assert.deepEqual(
      [[...anna.dovednosti], anna.kapacita, anna.region, anna.zkusenost, anna.o_sobe, anna.ico, anna.firma_ares,
        anna.vydejni_misto_id, anna.vydejni_misto, anna.poznamka_obsluhy],
      [['svetry', 'saly'], '2-3', 'Vysočina', 'Od dětství', 'Pletu ráda.\nHlavně svetry.', '27074358', 'Testovací Pletařka',
        '12345', 'Z-BOX Testov 1', 'Domluva po telefonu'],
    );
    assert.deepEqual(
      [anna.souhlas_text, anna.souhlas_at.toISOString(), anna.registrovana_at.toISOString(), jenDatum(anna.smazat_po), anna.airtable_ids],
      ['udělen 2026-11-07T09:30:00.000Z přes formulář na webu', '2026-11-07T09:30:00.000Z', '2026-11-07T09:30:04.000Z', '2028-11-07', [ID(1)]],
    );
    assert.deepEqual(
      [anna.email, anna.is_registered, anna.active, anna.password_backup, anna.first_name, anna.last_name, anna.phone, anna.kontakt_zdroj],
      [email('anna'), true, true, '', 'Anna', 'Testovací', '+420 777 100 001', shop.name],
    );
    const [ua] = await ukazky(anna.id);
    const annaPng = soubor('/ukazka/anna-1.png');
    assert.deepEqual(
      [ua.original_name, ua.mime, ua.size, ua.sha256, ua.category, ua.airtable_id, ua.sort_order],
      ['anna-svetr.png', 'image/png', annaPng.length, sha(annaPng), 'ukazka', 'attPletImport001a', 0],
    );
    assert.match(ua.path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.png$/, 'náhodné jméno souboru');
    assert.ok(readFileSync(path.join(MEDIA_DIR, ua.path)).equals(annaPng), 'soubor beze změny');
    assert.ok(radkyVypisu().includes(`  + ${anna.id} ← ${ID(1)} | spolupracuje | e-mail potvrzen | 1 ukázka | účet: nový, bez hesla`));

    // Bára: dva záznamy v jednom profilu, propadlý odkaz se obnovil.
    const bara = await profil(ID(3));
    assert.deepEqual(
      [bara.stav, bara.email_overen_at?.toISOString(), bara.airtable_ids, bara.registrovana_at.toISOString()],
      ['nespolupracuje', TED.toISOString(), [ID(2), ID(3)], '2026-11-20T10:00:02.000Z'],
    );
    assert.deepEqual(
      [bara.region, [...bara.dovednosti], bara.kapacita, bara.poznamka_obsluhy, jenDatum(bara.smazat_po)],
      ['Praha', ['cepice', 'ponozky'], '4+', 'Nespolehlivá', '2028-11-20'],
    );
    assert.deepEqual([bara.first_name, bara.last_name, bara.phone], ['Bára', 'Testovací', '+420 777 100 003']);
    const ub = await ukazky(bara.id);
    assert.deepEqual(ub.map((u) => [u.airtable_id, u.mime, u.original_name, u.sort_order]), [
      ['attPletImport002a', 'image/jpeg', 'ponozky.jpg', 0], ['attPletImport003a', 'image/png', 'cepice.png', 1],
    ]);
    assert.match(ub[0].path, /^pletarka-[0-9a-f]{16}_\d+(-\d+)?\.jpg$/);
    assert.ok(readFileSync(path.join(MEDIA_DIR, ub[1].path)).equals(soubor('/ukazka/cerstvy/bara-2.png')));
    assert.ok(volani.obnova.includes(ID(3)), 'propadlý odkaz si klient obnovil ze záznamu');

    // Cecílie (Kontaktovaná) a Dana (Nová): potvrzení e-mailu, lhůta, jméno.
    const cecilie = await profil(ID(4));
    assert.deepEqual(
      [cecilie.email_overen_at?.toISOString(), [...cecilie.dovednosti], cecilie.kapacita, jenDatum(cecilie.smazat_po),
        cecilie.souhlas_text, cecilie.souhlas_at.toISOString(), cecilie.first_name, cecilie.last_name],
      [TED.toISOString(), ['svetry'], '', '2028-11-10', 'telefonicky obsluze', '2026-11-10T12:00:00.000Z', 'Cecílie', ''],
    );
    const dana = await profil(ID(5));
    assert.equal(dana.email_overen_at, null, 'stav Nová: e-mail potvrdí až heslo z pozvánky');
    assert.deepEqual([dana.first_name, dana.last_name, dana.phone, dana.ico], ['Dana Marie', 'Testovací', '', '']);

    // Eva: registrovaný účet, profil se připojí, heslo zůstane, prázdný telefon se doplní.
    const eva = await profil(ID(6));
    assert.deepEqual(
      [eva.contact_id, eva.novy_ucet, eva.is_registered, eva.password_backup, eva.registered_at.toISOString(), eva.first_name],
      [ucty.eva, false, true, HESLO, '2026-01-15T10:00:00.000Z', 'Eva'],
    );
    assert.equal(eva.phone, '+420 777 100 006');
    assert.ok(radkyVypisu().includes(
      `  + ${eva.id} ← ${ID(6)} | spolupracuje | e-mail potvrzen | bez ukázek | účet: registrovaný, heslo beze změny, telefon doplněn`,
    ));

    // Františka: telefon účtu (z kontaktu) se nepřepíše, zablokovaný účet zůstane zablokovaný.
    const frantiska = await profil(ID(7));
    assert.deepEqual(
      [frantiska.contact_id, frantiska.novy_ucet, frantiska.password_backup, frantiska.active, frantiska.phone, frantiska.kontakt_telefon],
      [ucty.frantiska, false, HESLO, false, null, '+420 602 000 007'],
    );

    // Ivana: host z objednávky → registrovaný účet bez hesla, vlastní údaje a souhlas s marketingem zůstanou.
    const ivana = await profil(ID(10));
    assert.deepEqual(
      [ivana.contact_id, ivana.novy_ucet, ivana.is_registered, ivana.password_backup, ivana.marketing_consent,
        ivana.first_name, ivana.last_name, ivana.phone, ivana.address, ivana.city, ivana.zip],
      [ucty.ivana, true, true, '', true, 'Ivana', 'Testovací', '+420 603 000 010', 'Testovací 10', 'Testov', '100 00'],
    );
    assert.ok(radkyVypisu().includes(
      `  + ${ivana.id} ← ${ID(10)} | spolupracuje | e-mail potvrzen | bez ukázek | účet: host z objednávky → registrovaný, bez hesla`,
    ));

    // Jana: profil z e-shopu zůstal, jak byl.
    const janiny = await sql`SELECT id, zdroj, airtable_ids FROM pletarky WHERE contact_id = ${ucty.jana}`;
    assert.deepEqual(janiny.map((p) => [p.id, p.zdroj, p.airtable_ids]), [[jana.id, 'formular-ucet', []]]);

    // Hana: druhá ukázka nešla stáhnout → nic, ani účet, a první stažená je pryč z disku.
    assert.ok(radkyVypisu().includes(
      `  ! ${ID(9)}: ukázku attPletImport009b se nepodařilo stáhnout (Přílohu attPletImport009b se nepodařilo stáhnout (500)), nepřevezme se`,
    ));
    assert.equal(await pocet(sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE LOWER(email) = ${email('hana')}`), 0);
    assert.deepEqual(naDisku(soubor('/ukazka/hana-1.webp')), [], 'stažená první ukázka se smazala');
    assert.equal(await pocet(sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE shop_id = ${shop.id}`), 8);
  });

  test('ověření: najde chybějící záznamy, ztráty i jiné údaje účtu; smazat jde jen to, co sedí', async () => {
    const v = await over();
    assert.equal(v.celkem, 11);
    assert.deepEqual(v.chybi, [ID(8), ID(9), ID(11)], 'bez e-mailu, nepřevzatý a s profilem odjinud');
    assert.deepEqual(v.sedi, [ID(1), ID(6), ID(2), ID(3)]);
    assert.deepEqual(v.lisi.map((x) => [x.airtableIds, x.pole]), [
      [[ID(4)], ['dovednosti (z Airtable nepřeneseno)', 'kapacita (z Airtable nepřeneseno)']],
      [[ID(5)], ['telefon (z Airtable nepřeneseno)', 'IČO (z Airtable nepřeneseno)']],
      [[ID(7)], ['telefon']],
      [[ID(10)], ['telefon']],
    ]);
    assert.ok(vypis.includes(`  ✗ ${ID(8)}: v One SEIL není`));
    const bara = await profil(ID(3));
    const velikosti = [soubor('/ukazka/bara-1.jpg').length, soubor('/ukazka/cerstvy/bara-2.png').length];
    assert.ok(vypis.includes(`  ✓ ${ID(2)}, ${ID(3)} = ${bara.id}: 2 ukázky (${velikosti[0]} B, ${velikosti[1]} B)`));
    bezOsobnichUdajuVeVypisu(vypis);
  });

  test('opakovaný běh: převzaté přeskočí, ukázka jiného typu záznam zastaví, po nápravě se dobere', async () => {
    hana2 = 'pdf';
    let v = await beh({ ulozit: true });
    assert.deepEqual(v, { zaznamu: 11, pletarek: 10, novych: 0, preskoceno: 8, chyb: 2 });
    assert.ok(radkyVypisu().includes(`  ! ${ID(9)}: ukázka attPletImport009b není obrázek JPEG, PNG ani WebP, nepřevezme se`));
    const bara = await profil(ID(3));
    assert.ok(radkyVypisu().includes(`  = ${ID(2)}, ${ID(3)} už je v One SEIL jako ${bara.id}`));
    assert.deepEqual(volani.stazeni.filter((c) => !c.includes('hana')), [], 'převzaté se znovu nestahují');
    assert.deepEqual([naDisku(HANA_2.pdf.buf), naDisku(soubor('/ukazka/hana-1.webp'))], [[], []]);

    hana2 = 'png';
    v = await beh({ ulozit: true });
    assert.deepEqual(v, { zaznamu: 11, pletarek: 10, novych: 1, preskoceno: 8, chyb: 1 });
    const hana = await profil(ID(9));
    const uh = await ukazky(hana.id);
    assert.deepEqual(uh.map((u) => [u.airtable_id, u.mime, u.original_name, u.sort_order]), [
      ['attPletImport009a', 'image/webp', 'hana-cepice-1.webp', 0], ['attPletImport009b', 'image/png', 'hana-cepice-2.png', 1],
    ]);
    assert.ok(readFileSync(path.join(MEDIA_DIR, uh[0].path)).equals(soubor('/ukazka/hana-1.webp')));
    assert.ok(readFileSync(path.join(MEDIA_DIR, uh[1].path)).equals(HANA_2.png.buf));

    v = await beh({ ulozit: true });
    assert.deepEqual(v, { zaznamu: 11, pletarek: 10, novych: 0, preskoceno: 9, chyb: 1 });
    assert.equal(await pocet(sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE shop_id = ${shop.id}`), 9);
    assert.equal(await pocet(sql`
      SELECT COUNT(*)::int AS n FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ${shop.id}`), 5);
    bezOsobnichUdajuVeVypisu(vypis);
  });

  test('ověření po dokončení; změna v One SEIL, změněný i chybějící soubor se poznají', async () => {
    let v = await over();
    assert.deepEqual(v.sedi, [ID(1), ID(6), ID(9), ID(2), ID(3)]);
    assert.deepEqual(v.chybi, [ID(8), ID(11)]);
    assert.equal(v.lisi.length, 4);

    const anna = await profil(ID(1));
    await sql`UPDATE pletarky SET region = 'Jinde', modified_at = created_at + interval '1 hour' WHERE id = ${anna.id}`;
    const [hanina] = await ukazky((await profil(ID(9))).id);
    const souborHany = path.join(MEDIA_DIR, hanina.path);
    const obsahHany = readFileSync(souborHany);
    writeFileSync(souborHany, Buffer.concat([obsahHany, Buffer.from('x')]));
    const [barina] = await ukazky((await profil(ID(3))).id);
    const souborBary = path.join(MEDIA_DIR, barina.path);
    const obsahBary = readFileSync(souborBary);
    unlinkSync(souborBary);
    try {
      v = await over();
      assert.deepEqual(v.sedi, [ID(6)]);
      const pole = (id) => v.lisi.find((x) => x.airtableIds.includes(id))?.pole;
      assert.deepEqual(pole(ID(1)), ['region']);
      assert.deepEqual(pole(ID(9)), ['ukázka attPletImport009a']);
      assert.deepEqual(pole(ID(3)), ['ukázka attPletImport002a'], 'chybějící soubor je rozdíl, ne pád');
      assert.ok(vypis.includes(`  ✗ ${ID(1)} = ${anna.id}: liší se region; profil se po převzetí v One SEIL měnil`));
    } finally {
      writeFileSync(souborHany, obsahHany);
      writeFileSync(souborBary, obsahBary);
    }
  });

  test('profil smazaný v One SEIL další běh znovu nezaloží, ověření ho vypíše zvlášť', async () => {
    // Převzatá ID zůstávají v pletarky_airtable, bez osobních údajů.
    const anna = await profil(ID(1));
    const bara = await profil(ID(3));
    const hana = await profil(ID(9));
    const prevzate = await sql`
      SELECT airtable_id, pletarka_id FROM pletarky_airtable WHERE shop_id = ${shop.id} ORDER BY airtable_id`;
    assert.deepEqual(prevzate.map((x) => x.airtable_id), [1, 2, 3, 4, 5, 6, 7, 9, 10].map(ID), 'bez e-mailu a profil odjinud ne');
    const k = Object.fromEntries(prevzate.map((x) => [x.airtable_id, x.pletarka_id]));
    assert.deepEqual([k[ID(1)], k[ID(2)], k[ID(3)], k[ID(9)]], [anna.id, bara.id, bara.id, hana.id]);

    // Spolupracuje: profil zmizí celý. Nespolupracuje: zůstane záznam
    // vyřazené pletařky. Nespolupracuje s uplne (obsluha po lhůtě): zmizí celý.
    assert.equal(anna.stav, 'spolupracuje');
    assert.equal((await smazatPletarku(sql, anna.id)).zachovanZaznam, false);
    assert.equal(bara.stav, 'nespolupracuje');
    assert.equal((await smazatPletarku(sql, bara.id)).zachovanZaznam, true);
    assert.deepEqual(await nastavStav(sql, hana.id, 'nespolupracuje'), { zmeneno: true });
    assert.equal((await smazatPletarku(sql, hana.id, { uplne: true })).zachovanZaznam, false);
    const [{ zbylo }] = await sql`
      SELECT COUNT(*) FILTER (WHERE pletarka_id IS NULL)::int AS zbylo FROM pletarky_airtable WHERE shop_id = ${shop.id}`;
    assert.equal(zbylo, 2, 'Anna a Hana bez profilu, ID zůstala');

    const profilu = () => pocet(sql`SELECT COUNT(*)::int AS n FROM pletarky WHERE shop_id = ${shop.id}`);
    const predBehem = await profilu();
    for (const ulozit of [false, true]) {
      const v = await beh({ ulozit });
      assert.deepEqual(v, { zaznamu: 11, pletarek: 10, novych: 0, preskoceno: 9, chyb: 1 }, ulozit ? 's uložením' : 'nanečisto');
      for (const ids of [ID(1), ID(9), `${ID(2)}, ${ID(3)}`]) {
        assert.ok(radkyVypisu().includes(`  = ${ids}: profil byl v One SEIL smazán (odvolání nebo obsluha), nepřevezme se`), ids);
      }
      assert.deepEqual(volani.stazeni, [], 'nic se nestahuje');
      bezOsobnichUdajuVeVypisu(vypis);
    }
    assert.equal(await profilu(), predBehem, 'smazaný profil znovu nevznikl');
    assert.equal(await pocet(sql`
      SELECT COUNT(*)::int AS n FROM pletarky
       WHERE shop_id = ${shop.id} AND airtable_ids && ${[ID(1), ID(2), ID(3), ID(9)]}::text[]`), 0);
    const [zaznamBary] = await sql`SELECT stav, profil_smazan_at, airtable_ids FROM pletarky WHERE id = ${bara.id}`;
    assert.deepEqual([zaznamBary.stav, zaznamBary.profil_smazan_at instanceof Date, zaznamBary.airtable_ids], ['nespolupracuje', true, []]);

    const v = await over();
    assert.deepEqual(v.smazane, [ID(1), ID(2), ID(9), ID(3)], 'smazané v One SEIL, ne mezi chybějícími');
    assert.deepEqual(v.chybi, [ID(8), ID(11)]);
    assert.ok(vypis.includes(`  − ${ID(1)}: profil byl v One SEIL smazán (odvolání nebo obsluha), nepřevezme se`));
    bezOsobnichUdajuVeVypisu(vypis);
  });
});

// ── Pozdější záznam profilu smazaného v One SEIL ───────────────

describe('pozdější záznam se stejným e-mailem jako profil smazaný v One SEIL', { skip: PRESKOCIT }, () => {
  const TED = new Date('2026-12-07T10:00:00.000Z');
  const EMAILY = ['kamila', 'lenka', 'marta'].map(email);
  const vypis = [];
  let sql; let shop;

  /** Záznam Airtable se smyšlenými údaji, stav Spolupracuje. */
  const zaznam = (id, jmeno, vytvoreno, pole = {}) => ({
    id, createdTime: vytvoreno,
    fields: {
      [P.jmeno]: 'Zuzana Testovací', [P.email]: email(jmeno), [P.dovednosti]: ['Svetry'], [P.kapacita]: '1 kus',
      [P.souhlas]: `udělen ${vytvoreno} přes formulář na webu`, [P.stav]: 'Spolupracuje', [P.vytvoreno]: vytvoreno,
      ...pole,
    },
  });
  const Z = {
    K1: zaznam(ID(21), 'kamila', '2026-11-01T08:00:00.000Z'),
    L1: zaznam(ID(22), 'lenka', '2026-11-01T09:00:00.000Z'),
    K2: zaznam(ID(23), 'kamila', '2026-11-25T08:00:00.000Z'),
    L2: zaznam(ID(24), 'lenka', '2026-11-25T09:00:00.000Z'),
  };
  /** Zdroj jen s vybranými záznamy, bez sítě. */
  const vlastniZdroj = (zaznamy, stahni = async () => { throw new Error('bez ukázek'); }) => ({
    async* pletarky() { yield* zaznamy; },
    stahni,
  });
  const beh = (zaznamy, volby = {}) => {
    vypis.length = 0;
    return importujPletarky(sql, vlastniZdroj(zaznamy, volby.stahni), {
      shopId: shop.id, vypis: (x) => vypis.push(x), ted: TED, ulozit: Boolean(volby.ulozit),
    });
  };
  const over = (zaznamy) => {
    vypis.length = 0;
    return overPletarky(sql, vlastniZdroj(zaznamy), { shopId: shop.id, vypis: (x) => vypis.push(x) });
  };
  const zapsane = async () => Object.fromEntries((await sql`
    SELECT airtable_id, pletarka_id FROM pletarky_airtable WHERE shop_id = ${shop.id} ORDER BY airtable_id`)
    .map((x) => [x.airtable_id, x.pletarka_id]));
  const profil = async (jmeno) => (await sql`
    SELECT p.id, p.stav, p.profil_smazan_at, p.airtable_ids
      FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id
     WHERE p.shop_id = ${shop.id} AND LOWER(c.email) = ${email(jmeno)}`)[0] ?? null;
  const smazany = (ids, novy = null, cas = 'zapisují se') => `  = ${ids}: profil byl v One SEIL smazán (odvolání nebo obsluha), nepřevezme se${
    novy ? `; záznamy ${novy} import nepřevzal, ${cas} jako smazané` : ''}`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-plet-pozdejsi-${r}`}, ${`Test Pozdější ${r}`}, 'https://www.pletarky-test.cz', TRUE, '', '')
      RETURNING id, name`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`
      SELECT a.path FROM attachments a JOIN pletarky p ON p.id = a.pletarka_id WHERE p.shop_id = ${shop?.id ?? 0}`;
    await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${EMAILY}::text[])`;
    if (shop) {
      // Převzatá ID nemají cizí klíč na e-shop, se smazáním e-shopu nezmizí.
      await sql`DELETE FROM pletarky_airtable WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    }
    for (const { path: s } of soubory) await deleteAttachment(s).catch(() => {});
    await sql.end();
  });

  test('zapíše se jako smazaný, ověření ho vrátí mezi smazanými a profil nevznikne ani bez staršího záznamu', async () => {
    assert.deepEqual(await beh([Z.K1, Z.L1], { ulozit: true }), { zaznamu: 2, pletarek: 2, novych: 2, preskoceno: 0, chyb: 0 });
    // Kamila (Spolupracuje) zmizí celá, z Lenky (Nespolupracuje) zůstane záznam vyřazené pletařky.
    const kamila = await profil('kamila');
    assert.equal((await smazatPletarku(sql, kamila.id)).zachovanZaznam, false);
    const lenka = await profil('lenka');
    assert.deepEqual(await nastavStav(sql, lenka.id, 'nespolupracuje'), { zmeneno: true });
    assert.equal((await smazatPletarku(sql, lenka.id)).zachovanZaznam, true);
    assert.deepEqual(await zapsane(), { [ID(21)]: null, [ID(22)]: lenka.id });

    // Do Airtable přibyla ke každé nová registrace se stejným e-mailem.
    const vsechny = [Z.K1, Z.L1, Z.K2, Z.L2];
    const ocekavano = { zaznamu: 4, pletarek: 2, novych: 0, preskoceno: 2, chyb: 0 };
    assert.deepEqual(await beh(vsechny), ocekavano);
    assert.deepEqual(vypis, [
      smazany(`${ID(21)}, ${ID(23)}`, ID(23), 'zapíšou se'), smazany(`${ID(22)}, ${ID(24)}`, ID(24), 'zapíšou se'),
    ]);
    assert.deepEqual(await zapsane(), { [ID(21)]: null, [ID(22)]: lenka.id }, 'nanečisto se nic nezapíše');

    assert.deepEqual(await beh(vsechny, { ulozit: true }), ocekavano);
    assert.deepEqual(vypis, [smazany(`${ID(21)}, ${ID(23)}`, ID(23)), smazany(`${ID(22)}, ${ID(24)}`, ID(24))]);
    assert.deepEqual(await zapsane(), { [ID(21)]: null, [ID(22)]: lenka.id, [ID(23)]: null, [ID(24)]: null });
    bezOsobnichUdajuVeVypisu(vypis);

    // Opakovaný běh už nic nezapisuje.
    assert.deepEqual(await beh(vsechny, { ulozit: true }), ocekavano);
    assert.deepEqual(vypis, [smazany(`${ID(21)}, ${ID(23)}`), smazany(`${ID(22)}, ${ID(24)}`)]);

    let v = await over(vsechny);
    assert.deepEqual([v.smazane, v.chybi, v.sedi, v.lisi], [[ID(21), ID(22), ID(23), ID(24)], [], [], []]);
    assert.ok(vypis.includes(`  − ${ID(23)}: profil byl v One SEIL smazán (odvolání nebo obsluha), nepřevezme se`));

    // Majitel smaže v Airtable starší záznamy, zůstanou jen pozdější.
    assert.deepEqual(await beh([Z.K2, Z.L2], { ulozit: true }), { zaznamu: 2, pletarek: 2, novych: 0, preskoceno: 2, chyb: 0 });
    assert.deepEqual(vypis, [smazany(ID(23)), smazany(ID(24))]);
    assert.equal(await profil('kamila'), null, 'smazaný profil znovu nevznikl');
    const zaznamLenky = await profil('lenka');
    assert.deepEqual(
      [zaznamLenky.id, zaznamLenky.stav, zaznamLenky.profil_smazan_at instanceof Date, zaznamLenky.airtable_ids],
      [lenka.id, 'nespolupracuje', true, []],
    );
    v = await over([Z.K2, Z.L2]);
    assert.deepEqual([v.smazane, v.chybi], [[ID(23), ID(24)], []]);
    bezOsobnichUdajuVeVypisu(vypis);
  });

  test('souběh: smazání zjistí až zápis, zbytek skupiny se zapíše jako smazaný a stažená ukázka zmizí', async () => {
    const obrazek = jedinecny(PNG);
    const M1 = zaznam(ID(25), 'marta', '2026-11-02T08:00:00.000Z', {
      [P.ukazka]: [{ id: 'attPletImport025a', url: 'https://dl.pletarky-test.invalid/ukazka/marta-1.png', filename: 'marta.png', size: 100, type: 'image/png' }],
    });
    const M2 = zaznam(ID(26), 'marta', '2026-11-26T08:00:00.000Z');
    // Mezi začátkem běhu a zápisem M1 převzal jiný běh a profil z něj někdo smazal.
    const stahni = async () => {
      await sql`INSERT INTO pletarky_airtable (shop_id, airtable_id, pletarka_id) VALUES (${shop.id}, ${ID(25)}, NULL)`;
      return obrazek;
    };
    assert.deepEqual(await beh([M1, M2], { ulozit: true, stahni }), { zaznamu: 2, pletarek: 1, novych: 0, preskoceno: 1, chyb: 0 });
    assert.deepEqual(vypis, [smazany(`${ID(25)}, ${ID(26)}`, ID(26))]);
    const z = await zapsane();
    assert.deepEqual([z[ID(25)], z[ID(26)]], [null, null]);
    assert.equal(await profil('marta'), null);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_contacts WHERE LOWER(email) = ${email('marta')}`)[0].n, 0, 'ani účet');
    assert.deepEqual(naDisku(obrazek), [], 'stažená ukázka se smazala');
  });
});

describe('kontakt z CRM bez účtu v e-shopu', { skip: PRESKOCIT }, () => {
  const TED = new Date('2026-12-07T10:00:00.000Z');
  const EMAIL = email('nora');
  const vypis = [];
  let sql; let shop;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-plet-kontakt-${r}`}, ${`Test Kontakt ${r}`}, 'https://www.pletarky-test.cz', TRUE, '', '')
      RETURNING id, name`;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${shop.id}, TRUE)`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ${EMAIL}`;
    if (shop) {
      await sql`DELETE FROM pletarky_airtable WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    }
    await sql.end();
  });

  test('nový účet: jméno z Airtable, prázdné příjmení a telefon z kontaktu; firma, adresa ani marketing z kontaktu ne', async () => {
    const contactId = generateId();
    await sql`
      INSERT INTO crm_contacts (id, email, first_name, last_name, phone, company_name, address, city, zip, marketing_consent, source)
      VALUES (${contactId}, ${EMAIL}, 'Kontaktová', 'Z CRM', '+420 777 333 222', 'Firma kontaktu (test)', 'Testovací 1', 'Testov',
              '11000', TRUE, 'test')`;
    const kontaktPred = { ...(await sql`SELECT * FROM crm_contacts WHERE id = ${contactId}`)[0] };
    // Jednoslovné jméno bez telefonu: příjmení i telefon v Airtable chybí.
    const zaznam = {
      id: ID(41), createdTime: '2026-11-03T08:00:00.000Z',
      fields: {
        [P.jmeno]: 'Nora', [P.email]: EMAIL, [P.dovednosti]: ['Svetry'], [P.kapacita]: '1 kus',
        [P.souhlas]: 'udělen 2026-11-03T08:00:00.000Z přes formulář na webu', [P.stav]: 'Spolupracuje',
        [P.vytvoreno]: '2026-11-03T08:00:00.000Z',
      },
    };
    const zdroj = { async* pletarky() { yield zaznam; }, stahni: async () => { throw new Error('bez ukázek'); } };
    const vysledek = await importujPletarky(sql, zdroj, { shopId: shop.id, vypis: (x) => vypis.push(x), ted: TED, ulozit: true });
    assert.deepEqual(vysledek, { zaznamu: 1, pletarek: 1, novych: 1, preskoceno: 0, chyb: 0 });
    assert.ok(vypis.some((x) => x.includes(`${ID(41)} |`) && x.includes('účet: nový ke kontaktu z CRM, bez hesla')), vypis.join('\n'));
    bezOsobnichUdajuVeVypisu(vypis);

    const [u] = await sql`
      SELECT is_registered, password_backup, first_name, last_name, phone, company_name, address, city, zip, marketing_consent
        FROM crm_contact_shops WHERE contact_id = ${contactId} AND shop_id = ${shop.id}`;
    assert.deepEqual({ ...u }, {
      is_registered: true, password_backup: '', first_name: 'Nora', last_name: 'Z CRM', phone: '+420 777 333 222',
      company_name: '', address: '', city: '', zip: '', marketing_consent: false,
    });
    assert.deepEqual({ ...(await sql`SELECT * FROM crm_contacts WHERE id = ${contactId}`)[0] }, kontaktPred, 'kontakt beze změny');
    const [p] = await sql`SELECT contact_id, novy_ucet FROM pletarky WHERE shop_id = ${shop.id}`;
    assert.deepEqual({ ...p }, { contact_id: contactId, novy_ucet: true });
  });
});
