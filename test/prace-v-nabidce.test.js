// Práce pletařky v nabídce zákazníkovi: src/prace-v-nabidce.js a co z ní dělá
// src/nabidky.js.
//
// Bez databáze:
//   • nejnižší a doporučená cena v celých korunách, i když SEIL není plátce DPH;
//   • řádky PRACE proti ceně pletařky a termín dodání;
//   • věty pro obsluhu doslova, s částkami i bez nich, a kde se vykreslí;
//   • slibované dodání dřív, než to podle pletařky vyjde.
//
// Nad databází:
//   • první nabídka dostane řádek práce a termín dodání, další jen nový termín;
//   • uložené ceny se nikdy nezmění samy;
//   • slíbený termín je ten, který měl zákazník v e-mailu.
//
// Proti serveru: věty na detailu nabídky, v náhledu, u schválení a na kartě
// poptávky, částky jen s právem Přijaté poptávky, a co se zákazník o zakázce
// na míru nedozvěděl, protože nabídka odešla před výběrem pletařky.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/prace-v-nabidce.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';
import { vykresliStranku } from './pomocnici/render.js';
import { vTransakci } from './pomocnici/migrace-obchod.js';
import { PRACE, PRIZE, zakazkyKTestu } from './pomocnici/na-miru.js';
import { REZERVA_DODANI_DNU, cenyPrace, praceVNabidce, stavPrace, terminDodani, varovaniUPletarky } from '../src/prace-v-nabidce.js';
import { PRIZE_DORAZI_DNU, REZERVA_PLETENI_DNU } from '../src/pletarky-dohoda.js';
import { PREKAZKY_ODESLANI, odeslatNabidku } from '../src/nabidky-odeslani.js';
import {
  nabidkaDetail, nabidkyPoptavky, seilPlatce, vetyKPletarkam, vetyKPraci, zakazkaNabidky, zalozNabidku, zapisUdalostNabidky,
} from '../src/nabidky.js';
import { VETA_BEZ_POUCENI } from '../src/na-miru.js';
import { osloveniPoptavky } from '../src/pletarky-rozeslani.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Odeslání v procesu testu nesmí nikdy dojít do Resendu.
delete process.env.RESEND_API_KEY;

const DNES = prazskeDatum(new Date());
const den = (n) => pridejDny(DNES, n);
/** Mezera tisíců z toLocaleString() je pevná, v textech testu stačí obyčejná. */
const text = (s) => s.replace(/\u00a0/g, ' ');
const vety = (pole) => pole.map(text);

const PRIZE_RADEK = { sku: 'Prize-1', pocet: 3, cena_za_kus: 300 };
const prace = (cena_za_kus, pocet = 1, sku = 'PRACE') => ({ sku, pocet, cena_za_kus });

// ── Cena, řádky a termín ───────────────────────────────────────

describe('cena práce', () => {
  test('nejnižší je s DPH a doporučená k ní přidá přirážku, obojí na celé koruny nahoru', () => {
    assert.deepEqual(cenyPrace(100), { nejnizsi: 121, doporucena: 121 });
    assert.deepEqual(cenyPrace(800, { prirazka: 10 }), { nejnizsi: 968, doporucena: 1065 });
    assert.deepEqual(cenyPrace(801), { nejnizsi: 970, doporucena: 970 }, '969,21');
    // 3 000 × 1,21 × 1,1 je přesně 3 993, v desetinných číslech vyjde o kousek víc.
    assert.deepEqual(cenyPrace(3000, { prirazka: 10 }), { nejnizsi: 3630, doporucena: 3993 });
    // Přirážka se počítá z přesné ceny, ne ze zaokrouhlené: 969,21 × 1,1 je 1 066,131.
    assert.equal(cenyPrace(801, { prirazka: 10 }).doporucena, 1067);
    assert.equal(cenyPrace(1, { prirazka: 0 }).nejnizsi, 2);
  });

  test('když SEIL není plátce DPH, počítá se bez ní', () => {
    assert.deepEqual(cenyPrace(801, { seilPlatce: false }), { nejnizsi: 801, doporucena: 801 });
    assert.deepEqual(cenyPrace(801, { prirazka: 10, seilPlatce: false }), { nejnizsi: 801, doporucena: 882 });
  });

  test('řádky práce: víc se sčítá i s počtem kusů, SKU bez ohledu na velikost písmen a mezery', () => {
    assert.equal(stavPrace([PRIZE_RADEK], 800), 'chybi');
    assert.equal(stavPrace([], 800), 'chybi');
    assert.equal(stavPrace([PRIZE_RADEK], null), 'chybi', 'i když cenu neřekla');
    assert.equal(stavPrace([PRIZE_RADEK, prace(967)], 800), 'pod', 'příze se do práce nepočítá');
    assert.equal(stavPrace([prace(968)], 800), 'ok');
    assert.equal(stavPrace([prace(484), prace(484, 1, ' prace ')], 800), 'ok');
    assert.equal(stavPrace([prace(484, 2)], 800), 'ok');
    assert.equal(stavPrace([prace(483, 2)], 800), 'pod');
    assert.equal(stavPrace([prace(1)], null), 'ok', 'bez ceny není s čím porovnat');
    assert.equal(stavPrace([prace(800)], 800, { seilPlatce: false }), 'ok');
    assert.equal(stavPrace([prace(799)], 800, { seilPlatce: false }), 'pod');
  });

  test('termín dodání: termín pletařky a sedm dnů k tomu, nikdy před dneškem', () => {
    assert.equal(REZERVA_DODANI_DNU, 7);
    assert.equal(terminDodani('2027-01-20', '2027-01-01'), '2027-01-27');
    assert.equal(terminDodani('2027-02-25', '2027-01-01'), '2027-03-04');
    assert.equal(terminDodani('2027-01-01', '2027-01-08'), '2027-01-08', 'dnešek projde');
    assert.equal(terminDodani('2027-01-01', '2027-01-09'), '2027-01-09', 'prošlý termín');
    assert.equal(terminDodani(null, '2027-01-01'), null);
  });
});

// ── Věty pro obsluhu ───────────────────────────────────────────

describe('věty u otevřené nabídky', () => {
  /** Vybraná: 800 Kč, termín daleko, nabídka platí do 31. 1. 2027. */
  const VYBRANA = Object.freeze({ stav: 'vybrana', cena_prace: 800, termin: '2027-06-01', plati_do: '2027-01-31', odpoved_at: null, potvrzeni: null, zmeny: [], prize_prijata_dne: null });
  const k = ({ vybrana = {}, ...data } = {}) => praceVNabidce({
    vybrana: { ...VYBRANA, ...vybrana }, radky: [PRIZE_RADEK, prace(1065)], platnost: '2027-01-15', prirazka: 10, smiCastky: true, ...data,
  });

  test('co pletařka chce: její cena, nejnižší s DPH a doporučená s přirážkou', () => {
    const v = k();
    assert.equal(text(v.cena), 'Pletařka chce 800 Kč. Nejnižší cena s DPH 968 Kč, doporučená 1 065 Kč (přirážka 10 %).');
    assert.deepEqual(v.varovani, []);
    assert.equal(text(k({ prirazka: 0 }).cena), 'Pletařka chce 800 Kč. Nejnižší cena s DPH 968 Kč, doporučená 968 Kč (přirážka 0 %).');
    assert.equal(text(k({ seilPlatce: false }).cena), 'Pletařka chce 800 Kč. Nejnižší cena 800 Kč, doporučená 880 Kč (přirážka 10 %).');
    assert.equal(k({ vybrana: { cena_prace: null } }).cena, '', 'cenu neřekla');
  });

  test('bez vybrané pletařky žádná věta', () => {
    assert.equal(praceVNabidce({ vybrana: null, radky: [], platnost: null }), null);
  });

  test('práce pod nejnižší cenou a chybějící řádek práce', () => {
    assert.deepEqual(vety(k({ radky: [prace(900)] }).varovani),
      ['Práce pletařky je v nabídce za 900 Kč, to je pod nejnižší cenou 968 Kč. Na zakázce proděláte.']);
    assert.deepEqual(vety(k({ radky: [prace(300, 2), prace(200)] }).varovani),
      ['Práce pletařky je v nabídce za 800 Kč, to je pod nejnižší cenou 968 Kč. Na zakázce proděláte.'], 'součet všech řádků práce');
    assert.deepEqual(k({ radky: [prace(900)], seilPlatce: false }).varovani, []);
    assert.deepEqual(vety(k({ radky: [prace(700)], seilPlatce: false }).varovani),
      ['Práce pletařky je v nabídce za 700 Kč, to je pod nejnižší cenou 800 Kč. Na zakázce proděláte.'], 'neplátce DPH');
    assert.deepEqual(k({ radky: [PRIZE_RADEK] }).varovani, ['V nabídce chybí řádek Práce pletařky.']);
  });

  test('kdo nesmí na Přijaté poptávky, nevidí ani jednu částku', () => {
    const v = k({ radky: [prace(900)], smiCastky: false });
    assert.deepEqual(v, { cena: '', varovani: ['Práce pletařky je v nabídce pod nejnižší cenou. Na zakázce proděláte.'] });
    const bez = praceVNabidce({ vybrana: VYBRANA, radky: [prace(900)], platnost: null });
    assert.doesNotMatch(JSON.stringify(bez), /Kč/, 'bez výslovného svolení taky ne');
  });

  test('nabídka zákazníkovi platí déle než nabídka pletařky', () => {
    const veta = 'Nabídka pletařky platí do 31. 1. 2027, nabídka zákazníkovi déle. Zkraťte platnost, nebo se s pletařkou domluvte.';
    assert.deepEqual(k({ platnost: '2027-01-31' }).varovani, [], 'týž den stačí');
    assert.deepEqual(k({ platnost: '2027-02-01' }).varovani, [veta]);
    assert.deepEqual(k({ platnost: new Date('2027-02-01T00:00:00Z') }).varovani, [veta], 'den ze sloupce databáze');
    assert.deepEqual(k({ platnost: null }).varovani, [veta], 'bez omezení platí déle');
    assert.deepEqual(k({ platnost: null, vybrana: { plati_do: null } }).varovani, [], 'pletařka nabídku neposlala');
    // Bez data platí nabídka pletařky 30 dnů od odpovědi.
    const odpoved = { plati_do: null, odpoved_at: new Date('2027-01-01T11:00:00Z') };
    assert.deepEqual(k({ platnost: '2027-01-31', vybrana: odpoved }).varovani, []);
    assert.deepEqual(k({ platnost: '2027-02-01', vybrana: odpoved }).varovani, [veta]);
  });

  test('po platbě v poslední den platnosti by pletařka termín nestihla', () => {
    assert.equal(PRIZE_DORAZI_DNU + REZERVA_PLETENI_DNU, 17);
    const veta = 'Když zákazník zaplatí až poslední den platnosti, pletařka termín 31. 1. 2027 nestihne. Domluvte s ní pozdější, nebo platnost zkraťte.';
    const s = (platnost) => k({ platnost, vybrana: { termin: '2027-01-31' } }).varovani;
    assert.deepEqual(s('2027-01-14'), [], 'zbude přesně 17 dnů');
    assert.deepEqual(s('2027-01-15'), [veta]);
    assert.deepEqual(k({ platnost: '2027-01-15', vybrana: { termin: null } }).varovani, [], 'bez termínu není co stihnout');
    assert.ok(!k({ platnost: null, vybrana: { termin: '2027-01-31' } }).varovani.includes(veta), 'bez platnosti poslední den není');
  });

  test('slibujeme dodání dřív, než to podle pletařky vyjde, nebo den, který už byl', () => {
    const s = (dodaniDo, prepis = {}) => k({ dodaniDo, dnes: '2027-01-01', ...prepis }).varovani;
    const veta = (slib, vyjde) => [`Slibujeme dodání do ${slib}, podle pletařky to ale bude až ${vyjde}. Upravte termín dodání, nebo se s ní domluvte.`];
    for (const den of ['2027-06-08', '2027-07-01']) assert.deepEqual(s(den), [], den);
    assert.deepEqual(s('2027-06-07'), veta('7. 6. 2027', '8. 6. 2027'));
    assert.deepEqual(s(new Date('2027-06-07T00:00:00Z')), veta('7. 6. 2027', '8. 6. 2027'), 'den ze sloupce databáze');
    assert.deepEqual(s('2026-12-01'), veta('1. 12. 2026', '8. 6. 2027'));
    const domluveny = { potvrzeni: { cena: 800, termin: '2027-06-01', prizeDo: '2027-01-20' }, zmeny: [{ cena: 800, termin: '2027-06-10' }] };
    assert.deepEqual(s('2027-06-08', { vybrana: domluveny }), veta('8. 6. 2027', '17. 6. 2027'), 'termín domluvený až po potvrzení');
    assert.deepEqual(s(null), [], 'bez termínu nic neslibujeme');
    assert.deepEqual(s('2027-01-02', { vybrana: { termin: null } }), [], 'pletařka termín neřekla');
  });

  test('platí cena a termín, na kterých jsme se domluvili, ne jen její nabídka', () => {
    const potvrzeni = { cena: 1000, termin: '2027-05-01', prizeDo: '2027-01-20' };
    assert.match(text(k({ vybrana: { potvrzeni } }).cena), /^Pletařka chce 1 000 Kč\. Nejnižší cena s DPH 1 210 Kč/);
    assert.match(text(k({ vybrana: { potvrzeni, zmeny: [{ cena: 1100, termin: '2027-05-10' }] } }).cena), /^Pletařka chce 1 100 Kč\./);
  });

  test('věty jdou po sobě a žádná nemá dlouhou pomlčku', () => {
    const v = k({ radky: [prace(900)], platnost: '2027-02-10', vybrana: { termin: '2027-02-11' } }).varovani;
    assert.deepEqual(vety(v).map((x) => x.split(' ').slice(0, 3).join(' ')), ['Práce pletařky je', 'Nabídka pletařky platí', 'Když zákazník zaplatí']);
    assert.ok(!v.join('').includes('\u2014'));
  });
});

describe('věty u pletařky na kartě poptávky', () => {
  const O = Object.freeze({ stav: 'vybrana', cena_prace: 800, termin: '2027-01-20', potvrzeni: null, zmeny: [], prize_prijata_dne: null });

  test('vybraná i ta, která teprve nabídla, s vyšší cenou, než kterou pokryje schválená nabídka', () => {
    const radky = [PRIZE_RADEK, prace(968)];
    assert.deepEqual(varovaniUPletarky(O, { radky }), []);
    assert.deepEqual(vety(varovaniUPletarky({ ...O, cena_prace: 900 }, { radky })),
      ['Práce pletařky je v nabídce za 968 Kč, to je pod nejnižší cenou 1 089 Kč. Na zakázce proděláte.']);
    const poPotvrzeni = { ...O, potvrzeni: { cena: 800, termin: '2027-01-20', prizeDo: '2027-01-05' }, zmeny: [{ cena: 900, termin: '2027-01-20' }] };
    assert.equal(varovaniUPletarky(poPotvrzeni, { radky }).length, 1, 'cena domluvená až po potvrzení');
    assert.deepEqual(varovaniUPletarky({ ...O, cena_prace: 900 }, { radky, seilPlatce: false }), []);
    assert.deepEqual(varovaniUPletarky({ ...O, cena_prace: 900 }, { radky: [] }), [], 'bez schválené nabídky není co porovnat');
    assert.equal(varovaniUPletarky({ ...O, stav: 'nabidla', cena_prace: 900 }, { radky }).length, 1, 'náhradnice ještě před výběrem');
  });

  test('schválená nabídka bez řádku práce: řekne to i dřív, než ji obsluha vybere', () => {
    const veta = ['Ve schválené nabídce chybí řádek Práce pletařky. Ověřte, že ji zákazník zaplatí.'];
    for (const stav of ['nabidla', 'vybrana']) {
      assert.deepEqual(varovaniUPletarky({ ...O, stav }, { radky: [PRIZE_RADEK] }), veta, stav);
      assert.deepEqual(varovaniUPletarky({ ...O, stav, cena_prace: null }, { radky: [PRIZE_RADEK] }), veta, `${stav}, cenu neřekla`);
      assert.deepEqual(varovaniUPletarky({ ...O, stav }, { radky: [] }), [], `${stav}, schválená nabídka není`);
    }
  });

  test('slíbené dodání: termín pletařky a sedm dnů přesáhnou den, který zákazník zná', () => {
    const veta = ['Zákazníkovi jsme slíbili 27. 1. 2027, napište mu.'];
    assert.deepEqual(varovaniUPletarky(O, { slibeno: '2027-01-27' }), [], 'vyjde přesně');
    assert.deepEqual(varovaniUPletarky({ ...O, termin: '2027-01-21' }, { slibeno: '2027-01-27' }), veta);
    assert.deepEqual(varovaniUPletarky({ ...O, stav: 'nabidla', termin: '2027-01-21' }, { slibeno: '2027-01-27' }), veta, 'i u té, která teprve nabídla');
    assert.deepEqual(varovaniUPletarky({ ...O, termin: '2027-01-21' }, { slibeno: null }), [], 'nic jsme neslíbili');
    assert.deepEqual(varovaniUPletarky({ ...O, termin: null }, { slibeno: '2027-01-27' }), []);
    // Příze dorazila o dva dny později než slíbila smlouva, termín se posunul.
    const posunuty = { ...O, potvrzeni: { cena: 800, termin: '2027-01-20', prizeDo: '2027-01-05' }, prize_prijata_dne: '2027-01-07' };
    assert.deepEqual(varovaniUPletarky(posunuty, { slibeno: '2027-01-27' }), veta);
  });

  test('odmítnutá, nevybraná a zrušená větu nedostane', () => {
    for (const stav of ['odeslano', 'chyba', 'odmitla', 'nevybrana', 'zrusena']) {
      assert.deepEqual(varovaniUPletarky({ ...O, stav, cena_prace: 9000, termin: '2028-01-01' }, { radky: [prace(1)], slibeno: '2027-01-27' }), [], stav);
    }
  });
});

describe('kde se věty ukážou', () => {
  const POLOZKY = [{ sku: 'PRACE', nazev: 'Práce <b>', pocet: 1, cena_za_kus: 900, poznamka: '' }];
  const radky = (prepis = {}) => vykresliStranku('../includes/radky-nabidky', { polozky: POLOZKY, soucet: 900, form: null, ...prepis });

  test('řádky nabídky: cena i varování jen s cenaPrace, tlačítko práce s nimi nesouvisí', async () => {
    const bez = await radky();
    assert.doesNotMatch(bez, /data-cena-prace|data-varovani-prace/);
    for (const cenaPrace of [null, undefined, { cena: '', varovani: [] }]) {
      assert.equal((await radky({ cenaPrace })).replace(/\s+/g, ' '), bez.replace(/\s+/g, ' '), 'nic navíc');
    }
    const html = await radky({ cenaPrace: { cena: 'Pletařka chce <800>.', varovani: ['První.', 'Druhá.'] } });
    assert.match(html, /data-cena-prace>Pletařka chce &lt;800&gt;\.<\/p>/);
    assert.match(html, /hlaska-varovani[^>]*data-varovani-prace>\s*<li>První\.<\/li><li>Druhá\.<\/li>/);
    const sTlacitkem = await radky({ form: 'f', prace: true });
    assert.match(sTlacitkem, /data-pridat-praci/);
    assert.doesNotMatch(sTlacitkem, /data-cena-prace|data-varovani-prace/, 'karta poptávky má jen tlačítko');
  });

  test('náhled: varování a věta o chybějícím termínu, jinak nic navíc', async () => {
    const nahled = (prepis = {}) => vykresliStranku('accounting/nabidka-nahled', {
      pageTitle: 'Nabídka', currentPath: '/ucetnictvi/vydane-nabidky',
      nabidka: { id: 'n1', cislo: 'Q26-0001', poptavka_id: 'pop1', poptavka_cislo: 'POP26-0012', email: 'jana@na-miru-test.cz', shop_id: 2, odeslana_at: null },
      polozky: POLOZKY, udalosti: [], odesilatel: { from: 'x', replyTo: 'x', bcc: 'x', jmeno: 'Dílna', duvod: '' }, subject: 'Nabídka', html: '<p>Ahoj</p>',
      prekazka: null, PREKAZKY_ODESLANI, ...prepis,
    });
    const bez = await nahled();
    assert.doesNotMatch(bez, /data-varovani-nabidky|data-priloha/);
    assert.equal(await nahled({ cenaPrace: null, bezTerminu: false, priloha: '' }), bez);
    assert.equal(await nahled({ cenaPrace: { cena: 'Pletařka chce 800 Kč.', varovani: [] } }), bez, 'cenu nabídka ukazuje u řádků');
    const html = await nahled({ cenaPrace: { cena: '', varovani: ['V nabídce chybí řádek Práce pletařky.'] }, bezTerminu: true, priloha: 'obchodni-podminky.pdf' });
    assert.match(html, /data-varovani-nabidky>\s*<li>V nabídce chybí řádek Práce pletařky\.<\/li><li>Bez termínu platí ze zákona 30 dnů od objednávky\.<\/li>/);
    assert.match(html, /<dt>Příloha<\/dt><dd data-priloha>obchodni-podminky\.pdf<\/dd>/);
    assert.ok(html.includes('/odeslat"'), 'varování odeslání neblokuje');
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('nabídka z poptávky', { skip: PRESKOCIT }, () => {
  let sql; let z; let dilna; let bezKroku;

  const radkyNabidky = async (id) => (await sql`SELECT sku, nazev, pocet, cena_za_kus FROM nabidky_polozky WHERE nabidka_id = ${id} ORDER BY poradi`)
    .map((x) => [x.sku, x.nazev, x.pocet, x.cena_za_kus]);
  const dodani = async (id) => jenDatum((await sql`SELECT dodani_do FROM nabidky WHERE id = ${id}`)[0].dodani_do);
  const RADEK_PRIZE = ['Prize-1', 'Příze Merino', 3, 300];
  /** Nabídka odeslaná zákazníkovi; `detail` = co měl v e-mailu. */
  const odeslana = async (id, detail) => {
    await sql`UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW() WHERE id = ${id}`;
    await zapisUdalostNabidky(sql, id, 'odeslana', 'Odeslána', detail);
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    z = zakazkyKTestu(sql);
    dilna = await z.eshop({ vyrobni_kroky: true, prirazka_prace: 10 });
    bezKroku = await z.eshop({ vyrobni_kroky: false, prirazka_prace: 10 });
  });

  after(async () => {
    if (!sql) return;
    await z.uklid();
    await sql.end();
    await closeAll();
  });

  test('první nabídka dostane řádek práce s doporučenou cenou a termín dodání', async () => {
    const { n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(30) } });
    assert.deepEqual(await radkyNabidky(n.id), [RADEK_PRIZE, ['PRACE', 'Práce pletařky', 1, 1065]]);
    assert.equal(await dodani(n.id), den(37));
  });

  test('řádek práce se nepředvyplní, když ho poptávka má, když není cena nebo nikdo není vybraný', async () => {
    const maPraci = await z.nabidka(dilna, { polozky: [PRIZE, { ...PRACE, sku: ' prace', cenaZaKus: 700 }], osloveni: { cena_prace: 800, termin: den(30) } });
    assert.deepEqual((await radkyNabidky(maPraci.n.id)).map((x) => x[3]), [300, 700], 'cena z poptávky zůstane');
    assert.equal(await dodani(maPraci.n.id), den(37));

    const bezCeny = await z.nabidka(dilna, { osloveni: { cena_prace: null, termin: null } });
    assert.deepEqual(await radkyNabidky(bezCeny.n.id), [RADEK_PRIZE]);
    assert.equal(await dodani(bezCeny.n.id), null);

    const jenNabidla = await z.nabidka(dilna, { osloveni: { stav: 'nabidla', cena_prace: 800, termin: den(30) } });
    assert.deepEqual(await radkyNabidky(jenNabidla.n.id), [RADEK_PRIZE]);
    assert.equal(await dodani(jenNabidla.n.id), null, 'bez vybrané pletařky termín není');
  });

  test('e-shop bez výrobních kroků: nabídka jako dřív, i kdyby pletařku vybranou měl', async () => {
    const { n } = await z.nabidka(bezKroku, { osloveni: { cena_prace: 800, termin: den(30) } });
    assert.deepEqual(await radkyNabidky(n.id), [RADEK_PRIZE]);
    assert.equal(await dodani(n.id), null);
  });

  test('prošlý termín: dodání nejdřív dnes', async () => {
    const { n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(-20) } });
    assert.equal(await dodani(n.id), DNES);
  });

  test('další nabídka: řádky z minula beze změny, termín znovu podle pletařky', async () => {
    const { p, o, n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(30) } });
    await sql`UPDATE nabidky SET dodani_do = ${den(90)} WHERE id = ${n.id}`;
    await sql`UPDATE poptavky_pletarky SET cena_prace = 2000, termin = ${den(40)} WHERE id = ${o}`;
    const druha = await zalozNabidku(sql, p.id);
    assert.deepEqual(await radkyNabidky(druha.id), [RADEK_PRIZE, ['PRACE', 'Práce pletařky', 1, 1065]], 'cena se nepřepočítá');
    assert.equal(await dodani(druha.id), den(47), 'ne ručně zadaný termín z minula');
    assert.deepEqual([await radkyNabidky(n.id), await dodani(n.id)], [[RADEK_PRIZE, ['PRACE', 'Práce pletařky', 1, 1065]], den(90)], 'uložená nabídka se sama nezmění');

    await sql`DELETE FROM nabidky_polozky WHERE nabidka_id = ${druha.id} AND sku = 'PRACE'`;
    const treti = await zalozNabidku(sql, p.id);
    assert.deepEqual(await radkyNabidky(treti.id), [RADEK_PRIZE], 'smazaný řádek práce se nevrací');

    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${o}`;
    assert.equal(await dodani((await zalozNabidku(sql, p.id)).id), null, 'bez vybrané se termín nekopíruje');
  });

  test('platí domluvená cena a termín, ne jen první nabídka pletařky', async () => {
    const { n } = await z.nabidka(dilna, { osloveni: {
      cena_prace: 800, termin: den(30), potvrzeno_at: new Date(), potvrzeni: sql.json({ cena: 800, termin: den(30), prizeDo: den(10) }),
      zmeny: sql.json([{ cena: 1000, termin: den(50) }]),
    } });
    assert.deepEqual((await radkyNabidky(n.id)).at(-1), ['PRACE', 'Práce pletařky', 1, 1331]);
    assert.equal(await dodani(n.id), den(57));
  });

  test('když SEIL není plátce DPH, předvyplní se cena bez ní a stejně počítají i věty', async () => {
    const { p, o } = await z.poptavka(dilna, { osloveni: { cena_prace: 800, termin: den(30) } });
    assert.equal(await seilPlatce(sql), true);
    await vTransakci(async (tx) => {
      await tx`DELETE FROM company_settings`;
      assert.equal(await seilPlatce(tx), true, 'bez nastavení firmy platí DPH');
      await tx`INSERT INTO company_settings (vat_payer) VALUES (FALSE)`;
      assert.equal(await seilPlatce(tx), false);
      const uvnitr = new Proxy(tx, { get: (cil, klic) => (klic === 'begin' ? (fn) => cil.savepoint(fn) : Reflect.get(cil, klic)) });
      const n = await zalozNabidku(uvnitr, p.id);
      const { nabidka, polozky } = await nabidkaDetail(tx, n.id);
      assert.equal(polozky.find((x) => x.sku === 'PRACE').cena_za_kus, 880);
      const zakazka = await zakazkaNabidky(tx, { nabidka, shopId: dilna.id, polozky });
      assert.equal(text((await vetyKPraci(tx, { nabidka, polozky, zakazka, smiCastky: true })).cena),
        'Pletařka chce 800 Kč. Nejnižší cena 800 Kč, doporučená 880 Kč (přirážka 10 %).');

      await tx`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW() WHERE id = ${n.id}`;
      await tx`UPDATE poptavky_pletarky SET cena_prace = 900 WHERE id = ${o}`;
      const [poptavka] = await tx`SELECT * FROM poptavky WHERE id = ${p.id}`;
      const karta = await vetyKPletarkam(tx, { poptavka, nabidky: await nabidkyPoptavky(tx, p.id), osloveni: await osloveniPoptavky(tx, p.id) });
      assert.deepEqual(vety(karta[o]), ['Práce pletařky je v nabídce za 880 Kč, to je pod nejnižší cenou 900 Kč. Na zakázce proděláte.']);
    });
  });

  test('karta poptávky: cena se měří schválenou nabídkou, termín tím, co zákazník dostal', async () => {
    const { p, o, n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(30) } });
    const kandidatka = await z.pletarka(dilna);
    const k = await z.oslov(p, kandidatka, { stav: 'nabidla', cena_prace: 5000, termin: den(31) });
    const karta = async () => {
      const [q] = await sql`SELECT * FROM poptavky WHERE id = ${p.id}`;
      const v = await vetyKPletarkam(sql, { poptavka: q, nabidky: await nabidkyPoptavky(sql, p.id), osloveni: await osloveniPoptavky(sql, p.id) });
      return [v[o] && vety(v[o]), v[k] && vety(v[k])];
    };
    const slib = `Zákazníkovi jsme slíbili ${ceskeDatum(den(37))}, napište mu.`;
    const podCenou = (nejnizsi) => `Práce pletařky je v nabídce za 1 065 Kč, to je pod nejnižší cenou ${nejnizsi} Kč. Na zakázce proděláte.`;

    await sql`UPDATE poptavky_pletarky SET cena_prace = 1000 WHERE id = ${o}`;
    assert.deepEqual(await karta(), [undefined, undefined], 'rozpracovaná nabídka zákazníkovi nic neslíbila');
    await odeslana(n.id, { na_miru: true, dodani_do: den(37) });
    assert.deepEqual(await karta(), [undefined, [slib]], 'cenu odeslané nabídky hlídá její detail');
    await sql`UPDATE nabidky SET dodani_do = ${den(90)} WHERE id = ${n.id}`;
    assert.deepEqual(await karta(), [undefined, [slib]], 'datum změněné až po odeslání zákazník nezná');
    await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), na_miru = TRUE, dodani_do = ${den(37)} WHERE id = ${n.id}`;
    assert.deepEqual(await karta(), [[podCenou('1 210')], [podCenou('6 050'), slib]], 'i u té, která teprve nabídla');
    await sql`UPDATE poptavky_pletarky SET termin = ${den(31)} WHERE id = ${o}`;
    assert.deepEqual(await karta(), [[podCenou('1 210'), slib], [podCenou('6 050'), slib]]);

    for (const stav of ['poslat_zakaznikovi', 'odeslana_zakaznikovi']) {
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
      assert.deepEqual(await karta(), [[podCenou('1 210')], [podCenou('6 050')]], `${stav}: hotový kus už jde zákazníkovi`);
    }
    for (const stav of ['hotova', 'zrusena']) {
      await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
      assert.deepEqual(await karta(), [undefined, undefined], stav);
    }
  });

  test('karta poptávky: slib je ze schválené nabídky, ne z novější odeslané, a bez data žádný', async () => {
    const { p, o, n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(30) } });
    const druha = await zalozNabidku(sql, p.id);
    const slib = async () => {
      const [q] = await sql`SELECT * FROM poptavky WHERE id = ${p.id}`;
      return (await vetyKPletarkam(sql, { poptavka: q, nabidky: await nabidkyPoptavky(sql, p.id), osloveni: await osloveniPoptavky(sql, p.id) }))[o];
    };
    await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), na_miru = TRUE, dodani_do = ${den(20)} WHERE id = ${n.id}`;
    await odeslana(druha.id, { na_miru: true, dodani_do: den(90) });
    assert.deepEqual(await slib(), [`Zákazníkovi jsme slíbili ${ceskeDatum(den(20))}, napište mu.`]);
    await sql`UPDATE nabidky SET dodani_do = NULL WHERE id = ${n.id}`;
    assert.equal(await slib(), undefined);
  });

  test('karta poptávky: termín, který zákazník v e-mailu neměl, jsme mu neslíbili', async () => {
    const { p, n } = await z.nabidka(dilna);
    const o = await z.oslov(p, await z.pletarka(dilna), { stav: 'nabidla', cena_prace: 800, termin: den(30) });
    await sql`UPDATE nabidky SET dodani_do = ${den(20)} WHERE id = ${n.id}`;
    const vety = async () => {
      const [q] = await sql`SELECT * FROM poptavky WHERE id = ${p.id}`;
      return (await vetyKPletarkam(sql, { poptavka: q, nabidky: await nabidkyPoptavky(sql, p.id), osloveni: await osloveniPoptavky(sql, p.id) }))[o];
    };
    await odeslana(n.id, {});
    assert.equal(await vety(), undefined, 'jen zboží: e-mail termín dodání neuvádí');
    await odeslana(n.id, { na_miru: true, dodani_do: den(20) });
    assert.deepEqual(await vety(), [`Zákazníkovi jsme slíbili ${ceskeDatum(den(20))}, napište mu.`], 'poslední odeslání');
    await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW() WHERE id = ${n.id}`;
    assert.deepEqual(await vety(), ['Ve schválené nabídce chybí řádek Práce pletařky. Ověřte, že ji zákazník zaplatí.'], 'schválená jako zboží termín nemá');
  });
});

// ── Proti serveru ──────────────────────────────────────────────

describe('věty na stránkách', { skip: PRESKOCIT }, () => {
  const uzivatele = [];
  const sids = [];
  let sql; let z; let dilna; let spravce; let bezPoptavek;

  async function uzivatel(klic, { admin = false, povolit = [], zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`prace-${klic}-${z.r}@na-miru-test.cz`}, 'x', 'Práce', ${klic}, ${admin}, TRUE) RETURNING id`;
    uzivatele.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    sids.push(sid);
    return { id: x.id, req: pozadavky(cookie) };
  }
  const stranka = async (kdo, cesta) => {
    const res = await kdo.req.get(await verejna(sql, cesta));
    assert.equal(res.status, 200, cesta);
    return text(await res.text());
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    z = zakazkyKTestu(sql);
    dilna = await z.eshop({ vyrobni_kroky: true, prirazka_prace: 10 });
    spravce = await uzivatel('spravce', { admin: true, povolit: ['ucetnictvi.poptavky-vse'] });
    bezPoptavek = await uzivatel('bez-poptavek', { zakazat: ['ucetnictvi.poptavky'] });
    await sql`UPDATE shop_poptavky SET vyrizuje = ${bezPoptavek.id} WHERE shop_id = ${dilna.id}`;
  });

  after(async () => {
    if (!sql) return;
    await z.uklid();
    await sql`DELETE FROM session WHERE sid = ANY(${sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
  });

  test('detail nabídky, schválení a náhled: varování vidí každý, částky jen s právem Přijaté poptávky', async () => {
    const { n } = await z.nabidka(dilna, { osloveni: { cena_prace: 777, termin: den(60) } });
    await sql`UPDATE nabidky_polozky SET cena_za_kus = 900 WHERE nabidka_id = ${n.id} AND sku = 'PRACE'`;
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}`;
    const sCastkou = 'Práce pletařky je v nabídce za 900 Kč, to je pod nejnižší cenou 941 Kč. Na zakázce proděláte.';
    const bezCastky = 'Práce pletařky je v nabídce pod nejnižší cenou. Na zakázce proděláte.';
    const uSchvaleni = (html) => html.slice(html.indexOf('data-schvaleni-varovani'));

    const detail = await stranka(spravce, cesta);
    assert.ok(detail.includes('data-cena-prace>Pletařka chce 777 Kč. Nejnižší cena s DPH 941 Kč, doporučená 1 035 Kč (přirážka 10 %).</p>'));
    assert.equal(detail.split(`<li>${sCastkou}</li>`).length - 1, 2, 'u řádků a u schválení');
    assert.ok(uSchvaleni(detail).includes(`<li>${sCastkou}</li>`));
    assert.ok((await stranka(spravce, `${cesta}/nahled`)).includes(`<li>${sCastkou}</li>`));

    const detailBez = await stranka(bezPoptavek, cesta);
    assert.equal(detailBez.split(`<li>${bezCastky}</li>`).length - 1, 2);
    const nahledBez = await stranka(bezPoptavek, `${cesta}/nahled`);
    assert.ok(nahledBez.includes(`<li>${bezCastky}</li>`));
    for (const html of [detailBez, nahledBez]) assert.equal(html.match(/Pletařka chce|777 Kč|941 Kč|1 035 Kč|data-cena-prace/), null);
  });

  test('věty o datech se řídí platností nabídky zákazníkovi', async () => {
    const { n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(20), odpoved_at: new Date(), plati_do: den(15) } });
    await sql`UPDATE nabidky SET plati_do = ${den(10)} WHERE id = ${n.id}`;
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}`;
    const nestihne = `<li>Když zákazník zaplatí až poslední den platnosti, pletařka termín ${ceskeDatum(den(20))} nestihne. Domluvte s ní pozdější, nebo platnost zkraťte.</li>`;
    const dele = `<li>Nabídka pletařky platí do ${ceskeDatum(den(15))}, nabídka zákazníkovi déle. Zkraťte platnost, nebo se s pletařkou domluvte.</li>`;
    const ktere = async (adresa) => { const html = await stranka(spravce, adresa); return [nestihne, dele].map((v) => html.includes(v)); };
    for (const adresa of [cesta, `${cesta}/nahled`]) assert.deepEqual(await ktere(adresa), [true, false], adresa);
    await sql`UPDATE nabidky SET plati_do = NULL WHERE id = ${n.id}`;
    for (const adresa of [cesta, `${cesta}/nahled`]) assert.deepEqual(await ktere(adresa), [false, true], `${adresa} bez omezení`);
  });

  test('uzavřená nabídka a nabídka bez vybrané pletařky věty nemají', async () => {
    const { n, o } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(60) } });
    await sql`DELETE FROM nabidky_polozky WHERE nabidka_id = ${n.id} AND sku = 'PRACE'`;
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}`;
    const veta = async () => (await stranka(spravce, cesta)).match(/data-cena-prace|data-varovani-prace|V nabídce chybí řádek Práce pletařky\./g);
    assert.deepEqual(await veta(), ['data-cena-prace', 'data-varovani-prace', ...Array(2).fill('V nabídce chybí řádek Práce pletařky.')]);
    await sql`UPDATE nabidky SET stav = 'zrusena' WHERE id = ${n.id}`;
    assert.equal(await veta(), null);
    await sql`UPDATE nabidky SET stav = 'rozpracovana' WHERE id = ${n.id}`;
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${o}`;
    assert.equal(await veta(), null);
  });

  test('nabídka odešla dřív, než byla pletařka vybraná: na nabídce, u schválení i v Co teď je, co zákazník neví; po vrácení výběru naopak', async () => {
    const { p, n } = await z.nabidka(dilna);
    const cesta = `/ucetnictvi/vydane-nabidky/${n.id}`;
    const OPACNE = 'Zákazník má v nabídce, že od smlouvy nejde odstoupit, zakázka na míru to ale teď není. Vyberte pletařku, nebo mu nabídku pošlete znovu.';
    const BEZ_PRACE = 'V nabídce, kterou má zákazník, chybí řádek Práce pletařky. Doplňte ho a nabídku pošlete znovu.';
    const NEODESLANA = 'Zákazník nemá termín dodání ani poučení, že od smlouvy nejde odstoupit. Pošlete mu nabídku e-mailem, i když už souhlasil.';
    const kolikrat = async (adresa, ...cim) => { const html = await stranka(spravce, adresa); return cim.map((v) => html.split(v).length - 1); };
    const stav = async () => [await kolikrat(cesta, VETA_BEZ_POUCENI, OPACNE), await kolikrat(`/ucetnictvi/poptavky/${p.id}`, VETA_BEZ_POUCENI, BEZ_PRACE)];
    const odeslat = async () => {
      // Odeslaná před chvílí by se podruhé neposlala.
      await sql`UPDATE nabidky SET odeslana_at = odeslana_at - INTERVAL '1 hour' WHERE id = ${n.id}`;
      assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    };

    await odeslat();
    assert.deepEqual(await stav(), [[0, 0], [0, 0]], 'jen zboží');
    const o = await z.oslov(p, await z.pletarka(dilna), { cena_prace: 800, termin: den(60) });
    assert.deepEqual(await stav(), [[2, 0], [0, 1]], 'nahoře a u schválení, na kartě co s tím');
    await sql`INSERT INTO nabidky_polozky (nabidka_id, poradi, nazev, sku, pocet, cena_za_kus) VALUES (${n.id}, 2, 'Práce pletařky', 'PRACE', 1, 1065)`;
    assert.deepEqual(await stav(), [[2, 0], [1, 0]], 'práci už nabídka má, zákazník ale dostal starou');
    await odeslat();
    assert.deepEqual(await stav(), [[0, 0], [0, 0]], 'po novém odeslání');

    const druha = await zalozNabidku(sql, p.id);
    assert.deepEqual(await kolikrat(`/ucetnictvi/vydane-nabidky/${druha.id}`, NEODESLANA, VETA_BEZ_POUCENI, OPACNE), [1, 0, 0]);

    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${o}`;
    await sql`DELETE FROM nabidky_polozky WHERE nabidka_id = ANY(${[n.id, druha.id]}) AND sku = 'PRACE'`;
    assert.deepEqual((await stav())[0], [0, 2], 'výběr se vrátil');
    assert.deepEqual(await kolikrat(`/ucetnictvi/vydane-nabidky/${druha.id}`, NEODESLANA, OPACNE), [0, 0], 'neodeslaná nabídka na zboží nic neříká');
  });

  test('karta poptávky řekne, že vyšší cena pletařky schválenou nabídku přesáhla', async () => {
    const { p, o, n } = await z.nabidka(dilna, { osloveni: { cena_prace: 800, termin: den(30) } });
    await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), na_miru = TRUE WHERE id = ${n.id}`;
    const cesta = `/ucetnictvi/poptavky/${p.id}`;
    assert.ok(!(await stranka(spravce, cesta)).includes('data-veta-pletarky'));
    await sql`UPDATE poptavky_pletarky SET cena_prace = 1000, termin = ${den(40)} WHERE id = ${o}`;
    const html = await stranka(spravce, cesta);
    assert.ok(html.includes('data-veta-pletarky>Práce pletařky je v nabídce za 1 065 Kč, to je pod nejnižší cenou 1 210 Kč. Na zakázce proděláte.</div>'));
    assert.ok(html.includes(`data-veta-pletarky>Zákazníkovi jsme slíbili ${ceskeDatum(den(37))}, napište mu.</div>`));
  });
});
