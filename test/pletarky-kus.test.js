// Hotový kus a jeho balík k zákazníkovi (src/pletarky-kus.js): příchod příze,
// fotky, Mám upleteno, vrácení k doplnění, Poslat zákazníkovi, číslo zásilky
// zapsané ručně, výdejní místo, balík zakázky na míru na detailu objednávky
// a dny předání a převzetí.
//
//   A) bez databáze: kdy co jde a co řekne ikona na detailu objednávky;
//   B) nad databází: stav, balík a číslo zásilky pro pletařku právě jednou, i při
//      dvojkliku, chybě webu, čísle, které dorazí později, a balíku, který
//      odešel dřív, než byl kus hotový;
//   C) nad databází od příze k hotovému kusu, z účtu i od obsluhy: kdo smí co,
//      meze dnů, posunutý termín, fotka bez polohy a bez souboru navíc, i když
//      spadne spojení.
//   Zámky a souběhy na skutečných spojeních.
//
// Kdy balík nepodá zaplacení, vyřízení a expedice, hlídá
// test/balik-po-zaplaceni.test.js, předání a doručení podle dopravce
// test/sledovani-zakazek.test.js, API test/pletarky-api.test.js, obrazovky a routy
// test/pletarky-obrazovky.test.js.
//
// Web e-shopu je falešný na 127.0.0.1 (test/pomocnici/web-eshopu.js), pošta,
// štítek ze Zásilkovny a push jsou podstrčené. Jen smyšlené údaje na doméně
// na-miru-test.cz, po sobě uklidí řádky i soubory.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-kus.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import sharp from 'sharp';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { zakazkyKTestu } from './pomocnici/na-miru.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import { NEJISTE, webEshopu } from './pomocnici/web-eshopu.js';
import { ZAMEK_BALIKU, podejBalik, stavBalikuProDetail } from '../src/balik-po-zaplaceni.js';
import {
  MAX_DOPLNIT, OTAZKA_PODANI, OTAZKA_PREPNUTI, balikZakazky, fotkaKusuProApi, fotkaZApi, kusNaKarte, lzePoslat, lzeVratitKDoplneni, lzeZapsatCislo,
  lzeZapsatPredani, lzeZmenitMisto, oznamitUpleteno, poslatZakaznikovi, pridatFotkuKusu, prizeZApi, smazatFotkuKusu, smazatFotkuZApi, upletenoZApi,
  videnaZakazka, videnyKus, vratitKDoplneni, zakazkaObjednavky, zapsatCisloZasilky, zapsatPredani, zapsatPrevzeti, zapsatPrizi,
  zmenitVydejniMisto,
} from '../src/pletarky-kus.js';
import { nactiZakazky, zpracujZakazky } from '../src/pletarky-postup.js';
import { zakazkaDetailProApi, zrusitOsloveni } from '../src/pletarky-zakazky.js';
import { vymenitPletarku } from '../src/pletarky-vraceni.js';
import { zapisUdalost } from '../src/poptavky.js';
import { zapsatDohodu } from '../src/pletarky-smlouva.js';
import { prevedFotku } from '../src/pletarky-fotky.js';
import { nastavStav, pletarkaProEshop } from '../src/pletarky.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { ceskeDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;
delete process.env.SHOP_WEBHOOK_SECRET;
delete process.env.PACKETA_API_PASSWORD;

const NOW = new Date();
const cas = (n) => new Date(NOW.getTime() + n * 86_400_000);
const den = (n) => pridejDny(prazskeDatum(NOW), n);
const CISLO = 'Z1234567890';
const VYDEJNI = 'Brno, trafika U Lípy';
const PREVZATO = { packet_status: 'departed', packet_status_at: cas(-3) };

// ── A) Bez databáze ────────────────────────────────────────────

/** Zakázka z nactiZakazky(): na míru, závazně potvrzená, upletená, balík nevznikl. */
const zakazka = (data = {}) => ({
  poptavka_id: 'p1', stav_poptavky: 'prize_odeslana', osloveni_id: 7, stav: 'vybrana', potvrzeno_at: cas(-9), upleteno_at: cas(-1),
  doplnit_text: '', predano_at: null, doruceno_at: null, prevzato_at: null, zasilka_cislo: '', na_miru: true, doruceni: 'zakaznik', order_id: 'o1',
  order_status: 'Zaplaceno',
  payment_method: 'Platba kartou', tracking_number: '', packet_status: '', packet_status_at: null, cislo_rucne: false,
  podani_kod: '', podani_chyba: '', podani_at: null, zpravy: [], stav_pred: null, ...data,
});

describe('co se zakázkou jde', () => {
  test('Poslat zákazníkovi: jen z objednané a s odeslanou přízí; ne po stornu ani s balíkem, který odešel dřív', () => {
    const jde = (data) => lzePoslat(zakazka(data));
    assert.deepEqual(['objednana', 'prize_odeslana', 'nova', 'nabidka_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova', 'zrusena'].map((s) => jde({ stav_poptavky: s })),
      [true, true, false, false, false, false, false, false]);
    assert.equal(jde({ upleteno_at: null }), true, 'o tom, že kus chybí, jen varuje');
    assert.equal(jde({ order_status: 'Stornována' }), false);
    assert.equal(jde({ tracking_number: CISLO }), true, 'balík s platným číslem ještě neodešel');
    assert.equal(jde({ tracking_number: CISLO, ...PREVZATO }), false);
    assert.equal(jde({ tracking_number: CISLO, order_status: 'Vyřízena' }), false, 'bez zpráv od dopravce rozhodne vyřízená objednávka');
    assert.equal(jde({ tracking_number: CISLO, ...PREVZATO, doruceni: 'prijemce' }), true, 'v balíku objednávky byla příze');
  });

  test('číslo ručně: nové, dokud ho balík nemá; opravit jen to, které zapsala obsluha a dopravce ho nezná', () => {
    const jde = (data) => lzeZapsatCislo(zakazka(data));
    const poslat = { stav_poptavky: 'poslat_zakaznikovi' };
    for (const [popis, data, co] of [
      ['před Poslat zákazníkovi', {}, 'nove'], ['objednaná', { stav_poptavky: 'objednana' }, 'nove'], ['Poslat zákazníkovi', poslat, 'nove'],
      ['odeslaná bez čísla', { stav_poptavky: 'odeslana_zakaznikovi' }, 'nove'],
      ['nabídka u zákazníka', { stav_poptavky: 'nabidka_odeslana' }, ''], ['hotová', { stav_poptavky: 'hotova' }, ''], ['zrušená', { stav_poptavky: 'zrusena' }, ''],
      ['storno', { ...poslat, order_status: 'Stornována' }, ''],
      ['číslo z webu', { ...poslat, tracking_number: CISLO }, ''], ['zapsané ručně', { ...poslat, tracking_number: CISLO, cislo_rucne: true }, 'oprava'],
      ['zapsané ručně, dopravce ho má', { ...poslat, tracking_number: CISLO, cislo_rucne: true, ...PREVZATO }, ''],
      ['zrušená zásilka', { ...poslat, tracking_number: CISLO, packet_status: 'cancelled' }, 'nove'], ['vrácená', { ...poslat, tracking_number: CISLO, packet_status: 'returned' }, 'nove'],
      ['balík odešel před upletením', { tracking_number: CISLO, ...PREVZATO }, 'nove'],
      ['nečitelné číslo', { tracking_number: 'viz poznámka' }, 'nove'],
      ['příze jde pletařce, kus ještě ne', { doruceni: 'prijemce' }, ''], ['příze jde pletařce', { ...poslat, doruceni: 'prijemce' }, 'nove'],
      ['oprava u příze pletařce', { ...poslat, doruceni: 'prijemce', zasilka_cislo: CISLO }, 'oprava'],
      ['zákazník už kus má', { stav_poptavky: 'odeslana_zakaznikovi', doruceni: 'prijemce', zasilka_cislo: CISLO, doruceno_at: cas(-1) }, ''],
      ['příze jde pletařce a žádná vybraná není', { ...poslat, doruceni: 'prijemce', osloveni_id: null, stav: null }, ''],
    ]) assert.equal(jde(data), co, popis);
  });

  test('vrátit k doplnění: po Mám upleteno a u Poslat zákazníkovi, dokud balík s kusem nemá číslo', () => {
    const jde = (data) => lzeVratitKDoplneni(zakazka(data));
    const poslat = { stav_poptavky: 'poslat_zakaznikovi' };
    for (const [popis, data, cekam] of [
      ['upletená', {}, true], ['upletená a objednaná', { stav_poptavky: 'objednana' }, true], ['ještě neupletená', { upleteno_at: null }, false],
      ['už vrácená, píšeme podruhé', { upleteno_at: null, doplnit_text: 'Fotka štítku.' }, true],
      ['balík z doby před upletením kus nenese', { tracking_number: CISLO, ...PREVZATO }, true],
      ['Poslat zákazníkovi, balík se nepodal', poslat, true], ['i bez oznámení', { ...poslat, upleteno_at: null }, true],
      ['s číslem zásilky', { ...poslat, tracking_number: CISLO }, false], ['zrušená zásilka', { ...poslat, tracking_number: CISLO, packet_status: 'cancelled' }, true],
      ['předaná', { ...poslat, predano_at: cas(-1) }, false], ['odeslaná', { stav_poptavky: 'odeslana_zakaznikovi' }, false],
      ['číslo vlastní zásilky', { ...poslat, doruceni: 'prijemce', zasilka_cislo: CISLO }, false], ['bez něj', { ...poslat, doruceni: 'prijemce', tracking_number: CISLO }, true],
      ['hotová', { stav_poptavky: 'hotova' }, false], ['zrušená', { stav_poptavky: 'zrusena' }, false], ['bez vybrané', { osloveni_id: null, stav: null }, false],
    ]) assert.equal(jde(data), cekam, popis);
  });

  test('předání a převzetí ručně: vybraná od Poslat zákazníkovi, i hotová; zrušená, jen když kus předala nebo dostala číslo zásilky', () => {
    const jde = (data) => lzeZapsatPredani(zakazka(data));
    assert.deepEqual(['nova', 'nabidka_odeslana', 'objednana', 'prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova', 'zrusena']
      .map((s) => jde({ stav_poptavky: s })), [false, false, false, false, true, true, true, false]);
    assert.equal(jde({ stav_poptavky: 'poslat_zakaznikovi', osloveni_id: null, stav: null }), false);

    const kod = (data) => ({ zpravy: [{ druh: 'kod', klic: CISLO, pokus_at: cas(-4), odeslano_at: cas(-4), chyba: '', ...data }] });
    // Zrušená poptávka, a výměna, po které zakázku plete, posílá nebo dokončila jiná.
    for (const stav_poptavky of ['zrusena', 'objednana', 'prize_odeslana', 'poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova']) {
      for (const [popis, data, cekam] of [
        ['nic neposlala', {}, false], ['kus předala', { predano_at: cas(-3) }, true], ['dostala číslo zásilky', kod(), true],
        ['den předání chybí, ale poptávka byla Odeslaná', { stav_pred: 'odeslana_zakaznikovi' }, true],
        ['číslo jí neodešlo', kod({ odeslano_at: null, chyba: 'Resend 422' }), false],
      ]) assert.equal(jde({ stav: 'zrusena', stav_poptavky, rozhodnuto_at: cas(-2), ...data }), cekam, `${stav_poptavky}: ${popis}`);
    }
    for (const stav of ['odeslano', 'chyba', 'nabidla', 'odmitla', 'nevybrana']) {
      assert.equal(jde({ stav, stav_poptavky: 'poslat_zakaznikovi', ...kod() }), false, stav);
    }
  });

  test('hotový kus na kartě: co jde zapsat, odkdy dokdy a kolik fotek se ještě vejde; co nejde, je null', () => {
    const naKarte = (data, fotky) => kusNaKarte(zakazka({ rozhodnuto_at: cas(-12), prize_prijata_dne: null, potvrzeni: { prizeDo: den(-2) }, ...data }), fotky, { now: NOW });
    const NIC = { kdy: null, fotky: [], prize: null, upleteno: null, doplnit: null, predano: null, prevzato: null };
    const PRIZE = { den: null, od: den(-9), do: den(0), slibeno: den(-2) };
    const PLNO = { kus: 6, stitek: 2 };
    const vracena = { upleteno_at: null, doplnit_text: 'Chybí fotka štítku.' };
    const poslat = { stav_poptavky: 'poslat_zakaznikovi' };
    const denKusu = (d = null) => ({ den: d, od: den(-12), do: den(0) });
    const videno = (data) => videnyKus(zakazka(data));
    for (const [popis, data, cekam] of [
      ['plete', { upleteno_at: null }, { prize: PRIZE, upleteno: PLNO }],
      ['příze už dorazila', { upleteno_at: null, prize_prijata_dne: den(-4) }, { prize: { ...PRIZE, den: den(-4) }, upleteno: PLNO }],
      ['rozjetá bez potvrzení: příze mohla dorazit od výběru', { upleteno_at: null, potvrzeno_at: null, potvrzeni: null }, { prize: { ...PRIZE, od: den(-12), slibeno: null }, upleteno: PLNO }],
      ['rezervace', { upleteno_at: null, potvrzeno_at: null, potvrzeni: null, stav_poptavky: 'objednana' }, {}],
      ['upletená', {}, { kdy: cas(-1), doplnit: { videno: videno({}), text: '' } }],
      ['vrácená k doplnění', vracena, { prize: PRIZE, upleteno: PLNO, doplnit: { videno: videno(vracena), text: 'Chybí fotka štítku.' } }],
      ['Poslat zákazníkovi, balík se nepodal', poslat, { kdy: cas(-1), doplnit: { videno: videno(poslat), text: '' }, predano: denKusu(), prevzato: denKusu() }],
      ['s číslem zásilky', { ...poslat, tracking_number: CISLO }, { kdy: cas(-1), predano: denKusu(), prevzato: denKusu() }],
      ['odeslaná', { stav_poptavky: 'odeslana_zakaznikovi', predano_at: cas(-3), doruceno_at: cas(-1) }, { kdy: cas(-1), predano: denKusu(den(-3)), prevzato: denKusu(den(-1)) }],
      ['hotová', { stav_poptavky: 'hotova', predano_at: cas(-3) }, { kdy: cas(-1), predano: denKusu(den(-3)), prevzato: denKusu() }],
      ['vyměněná', { stav: 'zrusena' }, { kdy: cas(-1) }],
      ['vyměněná, která kus předala: od její nabídky, den výběru přepsala výměna', { stav: 'zrusena', rozhodnuto_at: cas(-1), odpoved_at: cas(-12), predano_at: cas(-3) },
        { kdy: cas(-1), predano: denKusu(den(-3)), prevzato: denKusu() }],
    ]) assert.deepEqual(naKarte(data), { ...NIC, ...cekam }, popis);

    const fotka = (id, druh) => ({ id, public_id: String(id).padStart(32, '0'), druh, path: `neni-${id}.jpg` });
    const { fotky, upleteno } = naKarte({ upleteno_at: null }, [fotka(1, 'kus'), fotka(2, 'stitek'), fotka(3, 'kus')]);
    assert.deepEqual(fotky, [[1, 'kus', 'Hotový kus'], [2, 'stitek', 'Přišitý štítek'], [3, 'kus', 'Hotový kus']]
      .map(([id, druh, popis]) => ({ id, verejneId: String(id).padStart(32, '0'), druh, popis, missing: true })), 'cesta na disku se ven nedává');
    assert.deepEqual(upleteno, { kus: 4, stitek: 1 });
  });

  test('výdejní místo: dokud balík nevznikl a nepodává se, jen u balíku s kusem', () => {
    const jde = (data) => lzeZmenitMisto(zakazka(data), NOW);
    for (const [popis, data, cekam] of [
      ['upletená', {}, true], ['objednaná', { stav_poptavky: 'objednana' }, true], ['Poslat zákazníkovi', { stav_poptavky: 'poslat_zakaznikovi' }, true],
      ['po chybě webu', { podani_kod: 'chyba-webu', podani_at: NOW }, true], ['žádost dávno bez odpovědi', { podani_kod: 'bez-odpovedi', podani_at: cas(-1) }, true],
      ['právě se podává', { podani_kod: 'bez-odpovedi', podani_at: NOW }, false], ['s číslem', { tracking_number: CISLO }, false],
      ['zrušená zásilka', { tracking_number: CISLO, packet_status: 'cancelled' }, false], ['storno', { order_status: 'Stornována' }, false],
      ['odeslaná', { stav_poptavky: 'odeslana_zakaznikovi' }, false], ['hotová', { stav_poptavky: 'hotova' }, false],
      ['příze jde pletařce', { doruceni: 'prijemce' }, false], ['nabídka není na míru', { na_miru: false }, false],
    ]) assert.equal(jde(data), cekam, popis);
  });

  test('ikona na detailu objednávky: podá, až když je kus upletený nebo poptávka přepnutá; běžné objednávky se nedotkne', () => {
    const CEKA = 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.';
    const podat = { stav: 'podat', titulek: 'Podat balík', otazka: 'Web e-shopu založí zásilku.', predchozi: '', nadpis: 'Podat balík do Zásilkovny?', ano: 'Podat balík', adresa: '/x/podat-balik', nejistyPokus: '3', prekazka: '' };
    const nelze = { ...podat, stav: 'nelze', prekazka: 'nezaplaceno', titulek: 'Štítek až po zaplacení.', adresa: '' };
    const stitek = { ...podat, stav: 'stitek' };
    for (const z of [null, zakazka({ na_miru: false }), zakazka({ doruceni: 'prijemce' })]) {
      for (const b of [podat, nelze, stitek]) assert.equal(balikZakazky(z, b), b, 'objednávka bez hotového kusu: beze změny');
    }
    assert.equal(balikZakazky(zakazka(), stitek), stitek);

    const hotovy = balikZakazky(zakazka(), podat);
    assert.deepEqual([hotovy.stav, hotovy.otazka, hotovy.adresa, hotovy.nejistyPokus, hotovy.cekaNaKus], ['podat', OTAZKA_PREPNUTI, podat.adresa, '3', CEKA]);
    assert.equal(balikZakazky(zakazka(), { ...podat, predchozi: 'Předchozí pokus skončil chybou: x.' }).otazka, `${OTAZKA_PREPNUTI} Předchozí pokus skončil chybou: x.`);
    // Poptávka už přepnutá je: ikona jen podá balík, takže se ptá jen na něj.
    const prepnuta = balikZakazky(zakazka({ stav_poptavky: 'poslat_zakaznikovi', upleteno_at: null }), podat);
    assert.deepEqual([prepnuta.cekaNaKus, prepnuta.otazka], ['', OTAZKA_PODANI]);

    for (const [popis, data, prekazka, veta] of [
      ['před upletením', { upleteno_at: null }, 'ceka-na-kus', CEKA],
      ['odeslaná zákazníkovi', { stav_poptavky: 'odeslana_zakaznikovi' }, 'ceka-na-kus', CEKA],
      ['zrušená poptávka', { stav_poptavky: 'zrusena' }, 'poptavka-uzavrena', 'Poptávka je uzavřená, balík se z ní nepodává. Když má kus ještě odejít, nejdřív změňte její stav.'],
    ]) {
      const b = balikZakazky(zakazka(data), podat);
      assert.deepEqual([b.stav, b.prekazka, b.titulek], ['nelze', prekazka, veta], popis);
      assert.deepEqual([b.otazka, b.nadpis, b.ano, b.adresa, b.nejistyPokus], ['', '', '', '', ''], `${popis}: ikona nic neodešle`);
    }
    // Důvod, proč balík nejde podat, zůstává a věta o poptávce se jen přidá.
    assert.deepEqual([balikZakazky(zakazka(), nelze).titulek, balikZakazky(zakazka(), nelze).cekaNaKus], [nelze.titulek, CEKA]);
    assert.equal(balikZakazky(zakazka({ stav_poptavky: 'hotova' }), nelze).cekaNaKus, '');
    // Po nejistém výsledku radí detail podat balík ikonou. Dokud je vypnutá, řekne jen, ať se obsluha podívá do Zásilkovny.
    const nejiste = (b) => ({ ...b, upozorneni: 'Když zásilka nevznikla, podejte balík ikonou v záhlaví.' });
    assert.equal(balikZakazky(zakazka(), nejiste(podat)).upozorneni, nejiste(podat).upozorneni);
    for (const [popis, z, b] of [['před upletením', { upleteno_at: null }, podat], ['zrušená', { stav_poptavky: 'zrusena' }, podat], ['nezaplacená', {}, nelze]]) {
      assert.equal(balikZakazky(zakazka(z), nejiste(b)).upozorneni, 'Balík mohl v Zásilkovně vzniknout. Než ho podáte znovu, podívejte se tam.', popis);
    }
    // Po stornu a s číslem, které není ze Zásilkovny, se nepodá ani po přepnutí: nic se neslibuje.
    const storno = { ...nelze, prekazka: 'storno' };
    assert.equal(balikZakazky(zakazka({ order_status: 'Stornována' }), storno), storno);
    const neplatne = { ...nelze, prekazka: 'neplatne-cislo' };
    assert.equal(balikZakazky(zakazka({ tracking_number: 'osobně' }), neplatne), neplatne);
  });
});

// ── B) Nad databází ────────────────────────────────────────────

describe('kus k zákazníkovi nad databází', { skip: PRESKOCIT }, () => {
  let sql;
  let zk;
  let web;
  let shop;
  let zarazka;
  let obsluha;
  let poradi = 0;

  /**
   * Závazně potvrzená zakázka na míru, upletená a zaplacená kartou, web e-shopu
   * jí umí podat balík. `objednavka` a `nabidka` = sloupce navíc (null = nejsou),
   * zbytek sloupce oslovení. Vrací { p, pl, o, order, cislo (objednávky), zakaznik }.
   */
  async function pripad({ s = shop, stav = 'prize_odeslana', objednavka = {}, nabidka = {}, ...sloupce } = {}) {
    const c = `${zk.r}-${++poradi}`;
    const zakaznik = { jmeno: 'Květoslava Tajná', email: `kvetoslava-${c}@na-miru-test.cz`, telefon: '777 111 222' };
    const { p } = await zk.poptavka(s, { ...zakaznik, polozky: [] });
    await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
    const order = objednavka && `kus-o-${c}`;
    if (order) {
      await sql`INSERT INTO shop_orders ${sql({
        id: order, shop_id: s.id, order_number: `K${c}`, status: 'Zaplaceno', payment_method: 'Platba kartou', email: zakaznik.email, total_price: 4600,
        pickup_point_id: '12345', pickup_point_name: VYDEJNI, ...objednavka,
      })}`;
    }
    if (nabidka) {
      await sql`INSERT INTO nabidky ${sql({
        id: `kus-n-${c}`, cislo: `KN${c}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: order, na_miru: true, rozhodnuto_at: cas(-12), zaplaceno_at: cas(-11), ...nabidka,
      })}`;
    }
    const pl = await zk.pletarka(s);
    const o = Number(await zk.oslov(p, pl, {
      odeslano_at: cas(-14), cena_prace: 1500, termin: den(20), rozhodnuto_at: cas(-13), upleteno_at: cas(-1), potvrzeno_at: cas(-10),
      potvrzeni: sql.json({ cislo: p.cislo, cena: 1500, termin: den(20), prize: 'Merino', prizeDo: den(-1) }), ...sloupce,
    }));
    return { p, pl, o, order, cislo: `K${c}`, zakaznik };
  }

  const objednavka = async (x) => (await sql`SELECT * FROM shop_orders WHERE id = ${x.order}`)[0];
  const stav = async (x) => (await sql`SELECT stav FROM poptavky WHERE id = ${x.p.id}`)[0].stav;
  const osloveni = async (x) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${x.o}`)[0];
  const podani = async (x) => (await sql`SELECT * FROM podani_baliku WHERE order_id = ${x.order}`)[0];
  const zpravy = async (x) => (await sql`SELECT klic, pokusu, odeslano_at IS NOT NULL AS odeslana FROM pletarky_zpravy WHERE osloveni_id = ${x.o} AND druh = 'kod' ORDER BY id`).map((m) => ({ ...m }));
  const udalosti = async (x) => sql`SELECT druh, text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${x.p.id} AND druh IN ('stav', 'pletarky') ORDER BY id`;
  const zakazkaZDb = async (x) => (await nactiZakazky(sql, { poptavkaIds: [x.p.id], iNezaplacene: true }))[0];

  /** Podstrčená pošta, push, štítek a log: co odešlo pletařce, co se stáhlo a co je v logu. */
  function schranka() {
    const [odeslane, stazene, log] = [[], [], []];
    const pis = (...x) => { log.push(JSON.stringify(x)); };
    return {
      odeslane, stazene, log,
      volby: {
        uzivatelId: obsluha.id, now: NOW, log: { info: pis, warn: pis, error: pis }, push: async () => {}, cekej: async () => {},
        posli: async (z) => { odeslane.push(z); return { id: 'test' }; },
        stitek: async (cislo) => { stazene.push(cislo); return Buffer.from('%PDF'); },
      },
    };
  }
  const poslat = (x, s, volby = {}, spojeni = sql) => poslatZakaznikovi(spojeni, x.p.id, { ...s.volby, ...volby });
  const zapsat = (x, s, cislo, spojeni = sql) => zapsatCisloZasilky(spojeni, x.p.id, { ...s.volby, cislo });
  const zmenit = (x, s, mistoId = '98765', mistoNazev = 'Jihlava, papírnictví', spojeni = sql) => zmenitVydejniMisto(spojeni, x.p.id, { ...s.volby, mistoId, mistoNazev });
  const zamekPoptavky = (x) => (tx) => tx`SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`;
  const zamekBaliku = (x) => (tx) => tx`SELECT pg_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${x.order}))`;
  const noveCislo = () => `Z${String(Date.now()).slice(-7)}${String(++poradi).padStart(3, '0')}`;
  /** Nic z toho, co ví jen obsluha, nesmí do logu ani do historie poptávky. */
  async function bezUdaju(x, s) {
    const zapsano = `${s.log.join(' ')} ${JSON.stringify(await udalosti(x))}`;
    for (const udaj of ['Květoslava', 'Tajná', x.zakaznik.email, x.pl.email, 'trafika', 'Jihlava']) assert.ok(!zapsano.includes(udaj), `${udaj}: ${zapsano}`);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    zk = zakazkyKTestu(sql);
    web = await webEshopu(sql);
    shop = await zk.eshop({ vyrobni_kroky: true, pletarky_odkaz: 'https://www.na-miru-test.cz/muj-ucet/zakazky' }, web.sloupce);
    [obsluha] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active) VALUES (${`kus-${zk.r}@na-miru-test.cz`}, 'x', 'Olga', 'Obsluhová', TRUE, TRUE) RETURNING id`;
    // Plánovač testovacího serveru bere zakázky od nejstarší: na téhle čeká a k ostatním se nedostane.
    const nejstarsi = await pripad({ stav: 'poslat_zakaznikovi', objednavka: { tracking_number: noveCislo() } });
    await sql`UPDATE poptavky SET created_at = ${new Date(0)} WHERE id = ${nejstarsi.p.id}`;
    zarazka = await drzet(zamekPoptavky(nejstarsi));
  });

  after(async () => {
    if (!sql) return;
    await zarazka?.konec();
    const soubory = await sql`SELECT a.path FROM attachments a JOIN poptavky q ON q.id = a.poptavka_id WHERE q.shop_id = ${shop?.id ?? 0}`;
    await zk.uklid();
    for (const { path: soubor } of soubory) await deleteAttachment(soubor);
    await sql`DELETE FROM users WHERE id = ${obsluha?.id ?? 0}`;
    await sql.end();
    await closeAll();
    await web?.konec();
  });

  // ── Poslat zákazníkovi ───────────────────────────────────────

  test('Poslat zákazníkovi: stav, balík a číslo zásilky pro pletařku se štítkem v příloze; podruhé nic nového', async () => {
    for (const vychozi of ['objednana', 'prize_odeslana']) {
      const x = await pripad({ stav: vychozi });
      const s = schranka();
      const v = await poslat(x, s, { videno: videnaZakazka(await zakazkaZDb(x)) });
      const { tracking_number: cislo } = await objednavka(x);
      assert.deepEqual([v.vysledek, v.posunuto, v.cislo], ['podano', true, cislo], vychozi);
      assert.deepEqual([await stav(x), web.kolik(x.cislo)], ['poslat_zakaznikovi', 1]);
      const p = await podani(x);
      assert.deepEqual([p.zdroj, p.uzivatel_id, p.kod], ['rucne', obsluha.id, '']);
      const [udalost, ...dalsi] = await udalosti(x);
      assert.deepEqual([udalost.druh, udalost.detail, udalost.created_by, dalsi.length], ['stav', { z: vychozi, na: 'poslat_zakaznikovi' }, obsluha.id, 0]);
      assert.deepEqual(await zpravy(x), [{ klic: cislo, pokusu: 1, odeslana: true }]);
      assert.deepEqual([s.odeslane.map((z) => z.to), s.odeslane[0].attachments.map((a) => a.filename), s.stazene], [[x.pl.email], [`stitek-${cislo}.pdf`], [cislo]]);
      assert.ok(!JSON.stringify(s.odeslane[0].html).includes('Tajná') && !s.odeslane[0].html.includes(x.zakaznik.email), 'o zákazníkovi ví jen ze štítku');

      const znovu = await poslat(x, s);
      assert.deepEqual([znovu.vysledek, znovu.posunuto, znovu.cislo], ['uz-ma', false, cislo]);
      assert.deepEqual([web.kolik(x.cislo), s.odeslane.length, (await udalosti(x)).length], [1, 1, 1]);
      await bezUdaju(x, s);
    }
  });

  test('balík se podává až po commitu a bez zámku poptávky: nový stav platí a poptávka jde mezitím upravit', async () => {
    const x = await pripad();
    let mezitim;
    web.chovani.set(x.cislo, {
      nez: async () => { mezitim = await sql`UPDATE poptavky SET poznamka_obsluhy = 'x' WHERE id = (SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE NOWAIT) RETURNING stav`.catch((err) => err.message); },
    });
    assert.equal((await poslat(x, schranka())).vysledek, 'podano');
    assert.deepEqual([...mezitim], [{ stav: 'poslat_zakaznikovi' }]);
  });

  test('chyba balíku stav nevrátí, další pokus balík podá a stav už nemění', async () => {
    for (const [popis, chovani, kod] of [
      ['web odmítl', { status: 422, chyba: 'Objednávka nemá výdejní místo.' }, 'odmitnuto'], ['web nejede', { status: 500 }, 'chyba-webu'],
    ]) {
      const x = await pripad();
      const s = schranka();
      web.chovani.set(x.cislo, chovani);
      const v = await poslat(x, s);
      assert.deepEqual([v.vysledek, v.kod, v.posunuto, await stav(x)], ['chyba', kod, true, 'poslat_zakaznikovi'], popis);
      assert.deepEqual([(await zpravy(x)).length, s.odeslane.length], [0, 0], 'bez čísla není co poslat');
      web.chovani.delete(x.cislo);
      const znovu = await poslat(x, s);
      assert.deepEqual([znovu.vysledek, znovu.posunuto, (await udalosti(x)).length, s.odeslane.length], ['podano', false, 1, 1], popis);
    }
    // Podání samo spadlo (databáze, síť): totéž, jen se neví proč.
    const x = await pripad();
    const s = schranka();
    const v = await poslat(x, s, { podej: async () => { throw new Error(`nejde ${x.zakaznik.email}`); } });
    assert.deepEqual([v.vysledek, v.kod, v.posunuto, await stav(x)], ['chyba', 'chyba-webu', true, 'poslat_zakaznikovi']);
    assert.equal((await poslat(x, s)).vysledek, 'podano');
  });

  test('než na podání přijde řada, někdo kus vrátil k doplnění: balík se nepodá', async () => {
    const x = await pripad();
    const s = schranka();
    // Mezi přepnutím poptávky a podáním se čeká na volné místo, zámek balíku nikdo nedrží.
    const poVraceni = async (...podani) => {
      assert.equal((await vratitKDoplneni(sql, x.p.id, { ...s.volby, osloveniId: x.o, text: 'Vyfoťte prosím i rub.' })).ok, true);
      return podejBalik(...podani);
    };
    const v = await poslat(x, s, { podej: poVraceni });
    assert.deepEqual([v.vysledek, v.prekazka, await stav(x)], ['prekazka', 'zmenila-se', 'prize_odeslana']);
    assert.deepEqual([web.kolik(x.cislo), (await objednavka(x)).tracking_number, await podani(x), await zpravy(x)], [0, '', undefined, []]);
    assert.equal((await poslat(x, s)).vysledek, 'podano', 'když ho obsluha potom přece jen pustí');
  });

  test('zakázka se změnila, zatímco se stahoval štítek: číslo, které už neplatí, pletařce nepřijde', async () => {
    const poptavku = (x, na) => sql`UPDATE poptavky SET stav = ${na} WHERE id = ${x.p.id}`;
    for (const [popis, zmena, odejde] of [
      ['zrušená poptávka', (x) => poptavku(x, 'zrusena'), 0], ['vrácená na Příze odeslaná', (x) => poptavku(x, 'prize_odeslana'), 0],
      ['storno', (x) => sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${x.order}`, 0],
      ['výměna', (x) => sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${x.o}`, 0],
      ['opravené číslo', (x) => sql`UPDATE shop_orders SET tracking_number = ${noveCislo()} WHERE id = ${x.order}`, 0],
      ['beze změny', async () => {}, 1],
    ]) {
      const x = await pripad();
      const s = schranka();
      const v = await poslat(x, s, { stitek: async () => { await zmena(x); return Buffer.from('%PDF'); } });
      assert.deepEqual([v.vysledek, s.odeslane.length], ['podano', odejde], popis);
      const [m] = await sql`SELECT chyba, odeslano_at IS NOT NULL AS odeslana FROM pletarky_zpravy WHERE osloveni_id = ${x.o} AND druh = 'kod'`;
      assert.deepEqual({ ...m }, { chyba: odejde ? '' : 'zakázka se mezitím změnila', odeslana: odejde === 1 }, popis);
    }
  });

  test('adresa opravená nebo registrace zrušená, zatímco se stahoval štítek: číslo odejde na novou, nebo vůbec', async () => {
    for (const [popis, zmena, komu] of [
      ['adresa', (x) => sql`UPDATE crm_contacts c SET email = ${`nova-${x.pl.email}`} FROM pletarky p WHERE c.id = p.contact_id AND p.id = ${x.pl.id}`, (x) => [`nova-${x.pl.email}`]],
      ['registrace', (x) => sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${x.pl.id}`, () => []],
    ]) {
      const x = await pripad();
      const s = schranka();
      await poslat(x, s, { stitek: async () => { await zmena(x); return Buffer.from('%PDF'); } });
      assert.deepEqual(s.odeslane.map((z) => z.to), komu(x), popis);
    }
  });

  test('po nejistém výsledku se balík podá jen ze stránky, která před druhou zásilkou varovala', async () => {
    const x = await pripad();
    const s = schranka();
    web.chovani.set(x.cislo, NEJISTE);
    assert.deepEqual([(await poslat(x, s)).kod, await stav(x)], ['nejiste', 'poslat_zakaznikovi']);
    web.chovani.delete(x.cislo);
    for (const nejistyPokus of [null, '', '7', 'x']) {
      const v = await poslat(x, s, { nejistyPokus });
      assert.deepEqual([v.vysledek, v.prekazka], ['prekazka', 'nejiste-mezitim'], `pořadí ${nejistyPokus}`);
    }
    assert.equal(web.kolik(x.cislo), 1);
    const { nejistyPokus } = await stavBalikuProDetail(sql, { id: x.order });
    assert.equal((await poslat(x, s, { nejistyPokus })).vysledek, 'podano');
    assert.deepEqual([web.kolik(x.cislo), s.odeslane.length], [2, 1]);
  });

  test('web neodpověděl a číslo dorazilo až potom: další klepnutí nic nezaloží a pletařka ho dostane jednou', async () => {
    const x = await pripad();
    const s = schranka();
    const bezOdpovedi = (db, log, order, volby) => podejBalik(db, log, order, { ...volby, pozadej: async () => ({ ok: false, error: 'The operation was aborted due to timeout' }) });
    const v = await poslat(x, s, { podej: bezOdpovedi });
    assert.deepEqual([v.vysledek, v.kod, await stav(x)], ['chyba', 'bez-odpovedi', 'poslat_zakaznikovi']);
    assert.equal((await poslat(x, s)).vysledek, 'probiha', 'zásilka ještě může vzniknout');
    assert.deepEqual([web.kolik(x.cislo), (await zpravy(x)).length], [0, 0]);
    // Místo ani číslo se teď ručně nemění.
    assert.deepEqual([await zapsat(x, s, noveCislo()), await zmenit(x, s)], [{ chyba: 'probiha' }, { chyba: 'probiha' }]);

    await sql`UPDATE shop_orders SET tracking_number = ${CISLO} WHERE id = ${x.order}`;
    const znovu = await poslat(x, s);
    assert.deepEqual([znovu.vysledek, znovu.cislo, web.kolik(x.cislo)], ['uz-ma', CISLO, 0]);
    await zpracujZakazky(sql, { orderId: x.order, ...s.volby });
    assert.deepEqual([await zpravy(x), s.odeslane.length], [[{ klic: CISLO, pokusu: 1, odeslana: true }], 1]);
  });

  test('co Poslat zákazníkovi zastaví: nic se nezmění, web se nevolá a pletařce nic nejde', async () => {
    for (const [popis, data, volby, prekazka] of [
      ['uzavřená', { stav: 'hotova' }, {}, 'poptavka-uzavrena'], ['zrušená', { stav: 'zrusena' }, {}, 'poptavka-uzavrena'],
      ['storno', { objednavka: { status: 'Stornována' } }, {}, 'storno'], ['storno po přepnutí', { stav: 'poslat_zakaznikovi', objednavka: { status: 'Stornována' } }, {}, 'storno'],
      ['balík odešel před upletením', { objednavka: { tracking_number: CISLO, ...PREVZATO } }, {}, 'odesel-driv'],
      ['stránka ukazovala jinou pletařku', {}, { videno: '1|' }, 'zmenila-se'], ['stránka ukazovala, že je upleteno', { upleteno_at: null }, { videno: 'x' }, 'zmenila-se'],
      ['ikona před upletením', { upleteno_at: null }, { jenUpletene: true }, 'ceka-na-kus'], ['kus už jede', { stav: 'odeslana_zakaznikovi' }, {}, 'ceka-na-kus'],
      ['nabídka ještě není schválená', { stav: 'nabidka_odeslana' }, {}, 'ceka-na-kus'],
    ]) {
      const x = await pripad(data);
      const pred = [await stav(x), (await objednavka(x)).tracking_number];
      const s = schranka();
      const v = await poslat(x, s, volby);
      assert.deepEqual([v.vysledek, v.prekazka, v.posunuto], ['prekazka', prekazka, false], popis);
      assert.deepEqual([await stav(x), (await objednavka(x)).tracking_number], pred, popis);
      assert.deepEqual([web.kolik(x.cislo), s.odeslane.length, (await udalosti(x)).length, await podani(x)], [0, 0, 0, undefined], popis);
    }
    // Výběr mezitím skončil a nabídka na míru není, nebo poptávka vůbec není.
    const bez = await pripad({ stav: 'objednana', nabidka: { na_miru: false } });
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${bez.o}`;
    assert.equal((await poslat(bez, schranka())).prekazka, 'zmenila-se');
    assert.equal((await poslatZakaznikovi(sql, 'neni', schranka().volby)).prekazka, 'zmenila-se');
    // Kus už jede: číslo, které má, řekne.
    const jede = await pripad({ stav: 'odeslana_zakaznikovi', objednavka: { tracking_number: CISLO, ...PREVZATO } });
    assert.deepEqual([(await poslat(jede, schranka())).vysledek, await stav(jede)], ['uz-ma', 'odeslana_zakaznikovi']);
  });

  test('stránka před oznámením upleteno platí i po něm, stránka s ním po vrácení k doplnění ne', async () => {
    const x = await pripad({ upleteno_at: null });
    const videno = videnaZakazka(await zakazkaZDb(x));
    assert.equal(videno, `${x.o}|`);
    await sql`UPDATE poptavky_pletarky SET upleteno_at = ${cas(-1)} WHERE id = ${x.o}`;
    const sFotkami = videnaZakazka(await zakazkaZDb(x));
    assert.equal(sFotkami, `${x.o}|${cas(-1).toISOString()}`);
    for (const jine of [null, NOW]) {
      await sql`UPDATE poptavky_pletarky SET upleteno_at = ${jine} WHERE id = ${x.o}`;
      assert.equal((await poslat(x, schranka(), { videno: sFotkami })).prekazka, 'zmenila-se', 'fotky, které obsluha viděla, už neplatí');
    }
    assert.equal((await poslat(x, schranka(), { videno })).vysledek, 'podano');
  });

  test('číslo z doby před upletením, které dopravce ještě nemá, platí i pro hotový kus: nic se nezakládá', async () => {
    const x = await pripad({ objednavka: { tracking_number: CISLO } });
    const s = schranka();
    const v = await poslat(x, s);
    assert.deepEqual([v.vysledek, v.posunuto, v.cislo, web.kolik(x.cislo)], ['uz-ma', true, CISLO, 0]);
    assert.deepEqual([await stav(x), await zpravy(x)], ['poslat_zakaznikovi', [{ klic: CISLO, pokusu: 1, odeslana: true }]]);
  });

  test('poptávka vrácená zpátky a znovu Poslat zákazníkovi: balík zůstane jeden a pletařka dostane jeho číslo znovu', async () => {
    const PRIZE_ODESLANA = (x) => sql`UPDATE poptavky SET stav = 'prize_odeslana' WHERE id = ${x.p.id}`;
    for (const [popis, mezitim] of [
      ['jen stav', async () => {}],
      ['objednávka je Vyřízena, dopravce se ještě neozval', (x) => sql`UPDATE shop_orders SET status = 'Vyřízena' WHERE id = ${x.order}`],
      ['vrácená k doplnění a znovu upletená', async (x, s) => {
        assert.equal((await vratitKDoplneni(sql, x.p.id, { ...s.volby, posli: async () => ({ id: 'test' }), osloveniId: x.o, text: 'Vyfoťte prosím i rub.' })).ok, true);
        await sql`INSERT INTO attachments (path, original_name, mime, category, poptavka_id, osloveni_id) VALUES (${`neni-${x.order}.jpg`}, 'x.jpg', 'image/jpeg', 'hotovy-kus', ${x.p.id}, ${x.o})`;
        assert.equal((await oznamitUpleteno(sql, x.p.id, { ...s.volby, osloveniId: x.o })).ok, true);
      }],
    ]) {
      const x = await pripad();
      const s = schranka();
      assert.equal((await poslat(x, s)).vysledek, 'podano', popis);
      const { tracking_number: cislo } = await objednavka(x);
      await PRIZE_ODESLANA(x);
      await mezitim(x, s);
      assert.equal(lzePoslat(await zakazkaZDb(x)), true, popis);
      const v = await poslat(x, s);
      assert.deepEqual([v.vysledek, v.posunuto, v.cislo, web.kolik(x.cislo)], ['uz-ma', true, cislo, 1], popis);
      assert.deepEqual([s.odeslane.map((z) => z.attachments[0].filename), new Set(s.odeslane.map((z) => z.idempotencyKey)).size],
        [Array(2).fill(`stitek-${cislo}.pdf`), 2], popis);
      const [driv, ted, ...dalsi] = await zpravy(x);
      assert.deepEqual([driv.klic.replace(/\d+$/, 'id'), ted, dalsi], [`${cislo}|id`, { klic: cislo, pokusu: 1, odeslana: true }, []], popis);
      assert.deepEqual([(await poslat(x, s)).vysledek, s.odeslane.length], ['uz-ma', 2], `${popis}: další klepnutí nic nepošle`);
    }
  });

  test('zásilku musí založit člověk: poptávka se přepne, web se nevolá, a se zapsaným číslem dostane pletařka e-mail', async () => {
    for (const [popis, data, prekazka] of [
      ['balík jde pletařce', { nabidka: { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' } }, 'jde-pletarce'],
      ['nabídka není na míru', { nabidka: { na_miru: false } }, 'neni-zakazka'], ['bez objednávky', { objednavka: null, nabidka: null }, 'bez-objednavky'],
      ['objednávka zakázky na míru je smazaná', { objednavka: null }, 'bez-objednavky'],
      ['zásilka je zrušená', { objednavka: { tracking_number: CISLO, packet_status: 'cancelled' } }, 'zasilka-zrusena'],
    ]) {
      const x = await pripad(data);
      const s = schranka();
      const v = await poslat(x, s);
      assert.deepEqual([v.vysledek, v.prekazka, v.posunuto, await stav(x), web.kolik(x.cislo), s.odeslane.length], ['prekazka', prekazka, true, 'poslat_zakaznikovi', 0, 0], popis);
      const cislo = noveCislo();
      assert.deepEqual(await zapsat(x, s, cislo), { ok: true, bezeZmeny: false }, popis);
      assert.deepEqual([await zpravy(x), s.odeslane.length], [[{ klic: cislo, pokusu: 1, odeslana: true }], 1], popis);
      const uZakazky = prekazka === 'zasilka-zrusena';
      assert.equal((await osloveni(x)).zasilka_cislo, uZakazky ? '' : cislo, 'mimo balík objednávky patří číslo k zakázce');
      if (x.order) assert.equal((await objednavka(x)).tracking_number, uZakazky ? cislo : '', popis);
      assert.equal(s.odeslane[0].attachments?.length ?? 0, uZakazky ? 1 : 0, 'podací štítek má jen balík objednávky');
      assert.equal((await poslat(x, s)).vysledek, 'uz-ma', popis);
    }
  });

  test('balík, který odešel dřív, než byl kus hotový: jeho číslo pletařka nedostane nikdy, jen to nové', async () => {
    for (const [popis, stary] of [
      ['převzal ho dopravce', { tracking_number: CISLO, ...PREVZATO, doruceno_at: null }], ['doručený', { tracking_number: CISLO, packet_status: 'delivered', packet_status_at: cas(-2), doruceno_at: cas(-2) }],
      ['bez zpráv od dopravce, objednávka je vyřízená', { tracking_number: CISLO, status: 'Vyřízena' }],
    ]) {
      const x = await pripad({ objednavka: { label_url: 'https://stary.invalid/stitek.pdf', packet_status_text: 'Doručeno', packet_checked_at: cas(-1), ...stary } });
      const s = schranka();
      assert.equal((await poslat(x, s)).prekazka, 'odesel-driv', popis);
      await zpracujZakazky(sql, { orderId: x.order, ...s.volby });
      assert.deepEqual([await stav(x), s.odeslane.length], ['prize_odeslana', 0], popis);

      assert.deepEqual(await zapsat(x, s, CISLO), { chyba: 'neplati' }, 'staré číslo není číslo nové zásilky');
      const nove = noveCislo();
      assert.deepEqual(await zapsat(x, s, nove), { ok: true, bezeZmeny: false }, popis);
      assert.equal(s.odeslane.length, 0, 'pletařka číslo dostane, až kus smí odejít');
      const o = await objednavka(x);
      assert.deepEqual([o.tracking_number, o.label_url, o.packet_status, o.packet_status_text, o.packet_status_at, o.packet_checked_at, o.doruceno_at, o.modified_by],
        [nove, '', '', '', null, null, null, obsluha.id], 'co o staré zásilce hlásil dopravce, k nové nepatří');
      const v = await poslat(x, s);
      assert.deepEqual([v.vysledek, v.cislo, v.posunuto, web.kolik(x.cislo)], ['uz-ma', nove, true, 0], popis);
      assert.deepEqual(await zpravy(x), [{ klic: nove, pokusu: 1, odeslana: true }], popis);
    }
  });

  test('pád mezi přepnutím a podáním: další klepnutí balík podá, historie se neopakuje', async () => {
    const x = await pripad({ stav: 'poslat_zakaznikovi' });
    const s = schranka();
    const v = await poslat(x, s);
    assert.deepEqual([v.vysledek, v.posunuto, (await udalosti(x)).length, s.odeslane.length], ['podano', false, 0, 1]);
  });

  test('dvojklik, karta s ikonou a dvě obsluhy naráz: jeden balík, jeden posun a jeden e-mail', async () => {
    const x = await pripad();
    const s = schranka();
    web.chovani.set(x.cislo, { zdrzeni: 200 });
    const vysledky = await soubeh(sql, zamekPoptavky(x), [
      (db) => poslat(x, s, {}, db), (db) => poslat(x, s, {}, db), (db) => poslat(x, s, { jenUpletene: true }, db),
    ], { max: 2 });
    assert.deepEqual(vysledky.map((v) => v.vysledek).sort(), ['podano', 'uz-ma', 'uz-ma']);
    assert.equal(vysledky.filter((v) => v.posunuto).length, 1);
    const { tracking_number: cislo } = await objednavka(x);
    assert.deepEqual([web.kolik(x.cislo), (await udalosti(x)).length, await zpravy(x), s.odeslane.length], [1, 1, [{ klic: cislo, pokusu: 1, odeslana: true }], 1]);
    assert.ok(vysledky.every((v) => v.cislo === cislo));
  });

  test('výměna pletařky nebo storno těsně před klepnutím: rozhodne se až pod zámkem', async () => {
    for (const [popis, zmena, prekazka] of [
      ['výměna', (tx, x) => tx`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${x.o}`, 'zmenila-se'],
      ['storno', (tx, x) => tx`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${x.order}`, 'storno'],
      ['zrušená poptávka', (tx, x) => tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${x.p.id}`, 'poptavka-uzavrena'],
    ]) {
      const x = await pripad();
      const s = schranka();
      const videno = videnaZakazka(await zakazkaZDb(x));
      const [v] = await soubeh(sql, async (tx) => { await zamekPoptavky(x)(tx); await zmena(tx, x); }, [(db) => poslat(x, s, { videno }, db)], { max: 2 });
      assert.deepEqual([v.vysledek, v.prekazka, web.kolik(x.cislo), s.odeslane.length], ['prekazka', prekazka, 0, 0], popis);
    }
  });

  test('zakázka objednávky: i nezaplacená a bez vybrané pletařky; objednávka bez zakázky žádnou nemá', async () => {
    const x = await pripad({ nabidka: { zaplaceno_at: null } });
    assert.equal((await zakazkaObjednavky(sql, x.order)).osloveni_id, x.o);
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${x.o}`;
    const bez = await zakazkaObjednavky(sql, x.order);
    assert.deepEqual([bez.osloveni_id, bez.poptavka_id], [null, x.p.id]);
    assert.equal(await zakazkaObjednavky(sql, 'neni'), null);
  });

  // ── Číslo zásilky ručně ──────────────────────────────────────

  test('číslo ručně k balíku objednávky: zapíše se, jako by ho podal web, a pletařce odejde se štítkem', async () => {
    const x = await pripad({ stav: 'poslat_zakaznikovi' });
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj) VALUES (${x.order}, 2, 'chyba-webu', 'HTTP 502', ${cas(-1)}, 'rucne')`;
    const s = schranka();
    // Telefon, dobropis ani číslo jiného dopravce neprojdou, jen Z a deset číslic.
    for (const spatne of ['', '12 34', 'viz poznámka', 'Z12345', null, {}, '777111222', '123456', 'Z12345678901', '12345678901', 'AB123456']) {
      assert.deepEqual(await zapsat(x, s, spatne), { chyba: 'neplatne' }, String(spatne));
    }
    assert.deepEqual([(await objednavka(x)).tracking_number, (await udalosti(x)).length, s.odeslane.length], ['', 0, 0]);
    const jina = await pripad({ stav: 'poslat_zakaznikovi' });
    const male = noveCislo();
    assert.deepEqual(await zapsat(jina, schranka(), `z ${male.slice(1, 4)} ${male.slice(4, 7)} ${male.slice(7)}`), { ok: true, bezeZmeny: false });
    assert.equal((await objednavka(jina)).tracking_number, male);
    const cislo = noveCislo();
    assert.deepEqual(await zapsat(x, s, ` ${cislo.slice(1, 4)} ${cislo.slice(4)} `), { ok: true, bezeZmeny: false }, 'mezery a chybějící Z nevadí');
    const [o, p] = [await objednavka(x), await podani(x)];
    assert.deepEqual([o.tracking_number, o.modified_by, p.kod, p.chyba, p.zdroj, p.uzivatel_id, p.podano_at !== null], [cislo, obsluha.id, '', '', 'rucne', obsluha.id, true]);
    const [udalost] = await udalosti(x);
    assert.deepEqual([udalost.text.startsWith('Číslo zásilky zákazníkovi zapsané ručně: Z '), udalost.detail, udalost.created_by], [true, { akce: 'cislo-zasilky', zasilka: cislo, order_id: x.order }, obsluha.id]);
    assert.deepEqual([await zpravy(x), s.stazene, web.kolik(x.cislo)], [[{ klic: cislo, pokusu: 1, odeslana: true }], [cislo], 0]);
    assert.deepEqual(await zapsat(x, s, cislo), { ok: true, bezeZmeny: true });
    assert.deepEqual([(await udalosti(x)).length, s.odeslane.length], [1, 1], 'dvojklik nic nepřidá');
    await bezUdaju(x, s);
  });

  test('překlep v ručně zapsaném čísle jde opravit, dokud zásilku nemá dopravce; pletařka se dozví, že staré neplatí', async () => {
    const x = await pripad({ stav: 'poslat_zakaznikovi' });
    const s = schranka();
    const [spatne, spravne] = [noveCislo(), noveCislo()];
    await zapsat(x, s, spatne);
    assert.equal(lzeZapsatCislo(await zakazkaZDb(x)), 'oprava');
    assert.deepEqual(await zapsat(x, s, spravne), { ok: true, bezeZmeny: false });
    assert.deepEqual((await zpravy(x)).map((m) => m.klic), [spatne, spravne]);
    const NEPLATI = 'Číslo zásilky, které jsme vám poslali dřív, už nepoužívejte.';
    assert.deepEqual(s.odeslane.map((z) => z.html.includes(NEPLATI)), [false, true]);
    await sql`UPDATE shop_orders SET packet_status = 'departed' WHERE id = ${x.order}`;
    assert.deepEqual(await zapsat(x, s, noveCislo()), { chyba: 'zmenila-se' });
    // Číslo, které zapsal web, obsluha nepřepisuje, ani když před ním bylo ručně zapsané.
    const zWebu = await pripad({ stav: 'poslat_zakaznikovi', objednavka: { tracking_number: noveCislo() } });
    assert.deepEqual(await zapsat(zWebu, s, noveCislo()), { chyba: 'zmenila-se' });
    const potom = await pripad({ stav: 'poslat_zakaznikovi' });
    await zapsat(potom, s, noveCislo());
    await sql`UPDATE shop_orders SET tracking_number = ${noveCislo()} WHERE id = ${potom.order}`;
    assert.equal(lzeZapsatCislo(await zakazkaZDb(potom)), '');
  });

  test('číslo opravené a zase vrácené na to první: pletařce přijde znovu, aby poslední e-mail nesl číslo, které platí', async () => {
    const PRIZE_PLETARCE = { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' };
    for (const [popis, nabidka] of [['v balíku objednávky', {}], ['vlastní zásilka', PRIZE_PLETARCE]]) {
      const x = await pripad({ stav: 'poslat_zakaznikovi', nabidka });
      const s = schranka();
      const [prvni, druhe] = [noveCislo(), noveCislo()];
      for (const cislo of [prvni, druhe, prvni]) assert.deepEqual(await zapsat(x, s, cislo), { ok: true, bezeZmeny: false }, popis);
      const cisloVEmailu = (z) => /Číslo zásilky: <strong>([^<]+)</.exec(z.html)[1].replace(/&nbsp;|\s/g, '');
      assert.deepEqual(s.odeslane.map(cisloVEmailu), [prvni, druhe, prvni], popis);
      const NEPLATI = 'Číslo zásilky, které jsme vám poslali dřív, už nepoužívejte.';
      assert.deepEqual(s.odeslane.map((z) => z.html.includes(NEPLATI)), [false, true, true], popis);
      assert.equal(new Set(s.odeslane.map((z) => z.idempotencyKey)).size, 3, popis);
      assert.deepEqual((await zpravy(x)).map((m) => [m.klic.replace(/\|\d+$/, '|id'), m.odeslana]), [[`${prvni}|id`, true], [druhe, true], [prvni, true]], popis);
      assert.deepEqual([await zapsat(x, s, prvni), s.odeslane.length], [{ ok: true, bezeZmeny: true }, 3], popis);
    }
  });

  test('číslo, které už má jiná zásilka, neprojde: jiná objednávka, štítek s přízí, jiná zakázka, vlastní balík s přízí', async () => {
    const s = schranka();
    const PRIJEMCE = { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' };
    const [a, b, c, d, e] = Array.from({ length: 5 }, noveCislo);
    await pripad({ objednavka: { tracking_number: `${a.slice(0, 4)} ${a.slice(4)}`.toLowerCase() } });
    await pripad({ objednavka: { tracking_number: b.slice(1) } });
    const sPrizi = await pripad();
    await sql`
      INSERT INTO pletarky_stitky (pletarka_id, shop_id, poptavka_id, klic, odesilatel, stav, jmeno, prijmeni, email, misto_id, misto_nazev, hodnota, hmotnost, packet_id, barcode)
      VALUES (${sPrizi.pl.id}, ${shop.id}, ${sPrizi.p.id}, ${`kus-${zk.r}`}, 'na-miru-test.cz', 'vytvorena', 'M', 'S', ${sPrizi.pl.email}, '1', 'Praha', 100, 1, ${c.slice(1)}, ${c})`;
    await pripad({ stav: 'poslat_zakaznikovi', nabidka: PRIJEMCE, zasilka_cislo: d });
    const x = await pripad({ stav: 'poslat_zakaznikovi' });
    for (const [popis, cislo] of [['jiná objednávka, s mezerami a malým písmenem', a], ['jiná objednávka bez písmene', b], ['štítek s přízí', c], ['kus jiné zakázky', d]]) {
      assert.deepEqual(await zapsat(x, s, cislo), { chyba: 'obsazene' }, popis);
    }
    assert.equal((await objednavka(x)).tracking_number, '');
    const kPletarce = await pripad({ stav: 'poslat_zakaznikovi', nabidka: PRIJEMCE, objednavka: { tracking_number: e } });
    assert.deepEqual(await zapsat(kPletarce, s, e), { chyba: 'obsazene' }, 'v balíku s tímhle číslem jela příze');
    assert.equal(s.odeslane.length, 0);
  });

  test('zapsat číslo nejde u uzavřené poptávky, po stornu a bez zakázky', async () => {
    const s = schranka();
    for (const data of [{ stav: 'hotova' }, { stav: 'zrusena' }, { objednavka: { status: 'Stornována' } }, { stav: 'nabidka_odeslana' }]) {
      const x = await pripad(data);
      assert.deepEqual(await zapsat(x, s, noveCislo()), { chyba: 'zmenila-se' }, JSON.stringify(data));
      assert.equal((await objednavka(x)).tracking_number, '');
    }
    assert.deepEqual(await zapsatCisloZasilky(sql, 'neni', { cislo: CISLO }), { chyba: 'zmenila-se' });
  });

  test('balík se právě podává: ruční číslo ani výdejní místo nečekají a neprojdou', async () => {
    const x = await pripad({ stav: 'poslat_zakaznikovi' });
    const s = schranka();
    const podava = await drzet(zamekBaliku(x));
    try {
      assert.deepEqual([await zapsat(x, s, noveCislo()), await zmenit(x, s)], [{ chyba: 'probiha' }, { chyba: 'probiha' }]);
    } finally { await podava.konec(); }
    assert.deepEqual([(await objednavka(x)).tracking_number, (await objednavka(x)).pickup_point_id], ['', '12345']);
    assert.deepEqual([await zmenit(x, s), await zapsat(x, s, noveCislo())], [{ ok: true, bezeZmeny: false }, { ok: true, bezeZmeny: false }]);
  });

  test('web zapsal číslo těsně před obsluhou: jeho zůstane, ruční číslo ani místo se nezapíše', async () => {
    for (const [popis, uprav] of [['číslo', (x, s, db) => zapsat(x, s, noveCislo(), db)], ['místo', (x, s, db) => zmenit(x, s, undefined, undefined, db)]]) {
      const x = await pripad({ stav: 'poslat_zakaznikovi' });
      const s = schranka();
      const zWebu = noveCislo();
      // Zápis webu (PATCH) zámek balíku nebere, drží jen řádek objednávky.
      const [v] = await soubeh(sql, (tx) => tx`UPDATE shop_orders SET tracking_number = ${zWebu} WHERE id = ${x.order}`, [(db) => uprav(x, s, db)]);
      assert.deepEqual(v, { chyba: 'zmenila-se' }, popis);
      const o = await objednavka(x);
      assert.deepEqual([o.tracking_number, o.pickup_point_id, (await udalosti(x)).length], [zWebu, '12345', 0], popis);
    }
  });

  // ── Výdejní místo ────────────────────────────────────────────

  test('výdejní místo: zapíše se k objednávce, smaže chybu, že místo chybí, a balík tam opravdu jede', async () => {
    const x = await pripad({ objednavka: { pickup_point_id: '', pickup_point_name: '' } });
    const s = schranka();
    const bezMista = await poslat(x, s);
    assert.deepEqual([bezMista.vysledek, bezMista.prekazka, await stav(x)], ['prekazka', 'bez-vydejniho-mista', 'poslat_zakaznikovi']);
    await sql`INSERT INTO podani_baliku (order_id, kod, chyba, zdroj) VALUES (${x.order}, 'bez-vydejniho-mista', 'x', 'automat') ON CONFLICT (order_id) DO UPDATE SET kod = EXCLUDED.kod, chyba = 'x'`;
    for (const [mistoId, mistoNazev] of [['', 'Jihlava'], ['98765', ''], ['98765', '  '], ['A12', 'Jihlava'], ['1234567890123', 'Jihlava'], ['98765', 'x'.repeat(301)], [undefined, undefined]]) {
      assert.deepEqual(await zmenit(x, s, mistoId ?? null, mistoNazev ?? null), { chyba: 'neplatne' }, `${mistoId}|${String(mistoNazev).slice(0, 10)}`);
    }
    assert.deepEqual(await zmenit(x, s, ' 98765 ', '  Jihlava, papírnictví '), { ok: true, bezeZmeny: false });
    const o = await objednavka(x);
    assert.deepEqual([o.pickup_point_id, o.pickup_point_name, o.modified_by], ['98765', 'Jihlava, papírnictví', obsluha.id]);
    assert.deepEqual([(await podani(x)).kod, (await podani(x)).chyba], ['', '']);
    const zmena = (await udalosti(x)).at(-1);
    assert.deepEqual([zmena.text, zmena.detail, zmena.created_by], ['Výdejní místo pro balík zákazníkovi změněné', { akce: 'vydejni-misto', order_id: x.order }, obsluha.id]);
    assert.deepEqual(await zmenit(x, s), { ok: true, bezeZmeny: true });
    assert.equal((await udalosti(x)).length, 2, 'stejné místo podruhé v historii není');
    assert.equal((await poslat(x, s)).vysledek, 'podano');
    assert.deepEqual(await zmenit(x, s, '11111', 'Praha'), { chyba: 'zmenila-se' }, 'balík už vznikl');
    assert.equal((await objednavka(x)).pickup_point_id, '98765');
    await bezUdaju(x, s);
  });

  test('zakázka nezaplacená a bez vybrané pletařky: výdejní místo i číslo zásilky zapsat jde, pletařce nic neodejde', async () => {
    const x = await pripad({ stav: 'objednana', nabidka: { zaplaceno_at: null } });
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${x.o}`;
    const s = schranka();
    const cislo = noveCislo();
    assert.deepEqual([await zmenit(x, s), await zapsat(x, s, cislo)], [{ ok: true, bezeZmeny: false }, { ok: true, bezeZmeny: false }]);
    const o = await objednavka(x);
    assert.deepEqual([o.pickup_point_id, o.tracking_number, await stav(x), s.odeslane.length], ['98765', cislo, 'objednana', 0]);
  });

  test('výdejní místo se nemění tam, kde balík objednávky kus nenese, a po uzavření', async () => {
    const s = schranka();
    for (const [popis, data] of [
      ['balík jde pletařce', { nabidka: { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' } }],
      ['nabídka není na míru', { nabidka: { na_miru: false } }], ['storno', { objednavka: { status: 'Stornována' } }], ['hotová', { stav: 'hotova' }],
    ]) {
      const x = await pripad(data);
      assert.deepEqual(await zmenit(x, s), { chyba: 'zmenila-se' }, popis);
      assert.equal((await objednavka(x)).pickup_point_id, '12345', popis);
    }
  });

  // ── C) Od příze k hotovému kusu ──────────────────────────────

  /** Dopoledne v Praze: připomínky obsluze odcházejí jen přes den. */
  const DOPOLEDNE = new Date(`${den(0)}T09:00:00Z`);
  /** Závazně potvrzená před 10 dny (vybraná před 13), příze měla dorazit včera, kus ještě není. */
  const rozdelana = (data = {}) => pripad({ stav: 'objednana', upleteno_at: null, ...data });
  const BEZ_POTVRZENI = { potvrzeno_at: null, potvrzeni: null };
  /** Rozjetá před zavedením závazných potvrzení. */
  const rozjeta = (data = {}) => rozdelana({ stav: 'prize_odeslana', potvrdit_samo: false, ...BEZ_POTVRZENI, ...data });
  const smlouva = (data) => sql.json({ cena: 1500, termin: den(20), prize: 'Merino', prizeDo: den(-1), ...data });

  /** Profil, jak ho najde API k účtu pletařky. */
  const ucet = async (x) => {
    const [{ contact_id: id }] = await sql`SELECT contact_id FROM pletarky WHERE id = ${x.pl.id}`;
    return pletarkaProEshop(sql, shop.id, id);
  };
  /** Volby zápisu z účtu: bez uživatele. */
  const zUctu = ({ volby: { uzivatelId: _, ...volby } }) => volby;
  const detail = async (x) => zakazkaDetailProApi(sql, await ucet(x), shop.id, x.o, { now: NOW });
  const doplnky = async (x) => (await udalosti(x)).filter((u) => u.druh === 'pletarky');
  /** Připomínky obsluze, které zakázka poslala: klíče bez začátku „zakazka:<oslovení>:“. */
  const pripominky = async (x) => (await sql`SELECT event_key FROM notification_log WHERE event_key LIKE ${`zakazka:${x.o}:%`} ORDER BY event_key`)
    .map((r) => r.event_key.slice(`zakazka:${x.o}:`.length));

  const prize = (x, s, dne, volby = {}, spojeni = sql) => zapsatPrizi(spojeni, x.p.id, { ...s.volby, osloveniId: x.o, dne, ...volby });
  const prizeUcet = async (x, s, dne) => prizeZApi(sql, await ucet(x), shop.id, String(x.o), { dne }, zUctu(s));

  test('příze dorazila z účtu: den posune termín i stav poptávky, null ho zruší a stav nechá', async () => {
    const x = await rozdelana();
    const s = schranka();
    const v = await prizeUcet(x, s, den(0));
    assert.deepEqual([v.ok, v.bezeZmeny, v.zakazka.prizePrijata, v.zakazka.krok, v.zakazka.lzePrize], [true, false, den(0), 'plete', true]);
    assert.deepEqual([v.zakazka.zavazna.termin, v.zakazka.zavazna.terminPosunuty], [den(21), true], 'přišla o den později, než jsme slíbili');
    assert.equal(await stav(x), 'prize_odeslana');
    const [prvni, posun, ...dalsi] = await udalosti(x);
    assert.deepEqual([prvni.druh, prvni.text, prvni.detail, prvni.created_by],
      ['pletarky', `Příze dorazila k pletařce ${ceskeDatum(den(0))}`, { akce: 'prize-dorazila', pletarka_ids: [x.pl.id], dne: den(0), zapsala_obsluha: false }, null]);
    assert.deepEqual([posun.druh, posun.detail, posun.created_by, dalsi.length], ['stav', { z: 'objednana', na: 'prize_odeslana' }, null, 0]);
    await v.pozadi;

    assert.deepEqual([(await prizeUcet(x, s, den(0))).bezeZmeny, (await udalosti(x)).length], [true, 2], 'dvojklik nic nepřidá');
    const oprava = await prizeUcet(x, s, den(-1));
    assert.deepEqual([oprava.zakazka.prizePrijata, oprava.zakazka.zavazna.termin, oprava.zakazka.zavazna.terminPosunuty], [den(-1), den(20), false], 'přišla včas');
    const zruseno = await prizeUcet(x, s, null);
    assert.deepEqual([zruseno.zakazka.prizePrijata, zruseno.zakazka.krok, await stav(x)], [null, 'plete', 'prize_odeslana'], 'příze na cestě je dál');
    const [posledni] = (await udalosti(x)).slice(-1);
    assert.deepEqual([posledni.text, posledni.detail.dne], ['Den, kdy příze dorazila k pletařce, zrušený', null]);
    assert.deepEqual([(await prizeUcet(x, s, null)).bezeZmeny, (await udalosti(x)).length], [true, 4]);
    await bezUdaju(x, s);
  });

  test('den příchodu příze: od závazného potvrzení, bez něj od výběru, nejpozději dnes podle pražského času', async () => {
    const s = schranka();
    const potvrzena = await rozdelana();
    for (const dne of [den(-11), den(1), '', undefined, '2026-02-30', ceskeDatum(den(0)), `${den(0)}T10:00:00Z`, 5, {}, [den(0)]]) {
      assert.deepEqual(await prize(potvrzena, s, dne), { chyba: 'neplatne' }, String(dne));
    }
    assert.deepEqual([(await osloveni(potvrzena)).prize_prijata_dne, await stav(potvrzena), (await udalosti(potvrzena)).length], [null, 'objednana', 0]);
    for (const dne of [den(-10), den(0)]) assert.equal((await prize(potvrzena, s, dne)).ok, true, dne);
    // Dnešek je pražský: ve 23:30 UTC je tam už další den.
    const pozde = new Date(`${den(0)}T23:30:00Z`);
    assert.equal((await prize(potvrzena, s, den(1), { now: pozde })).ok, true);
    assert.deepEqual(await prize(potvrzena, s, den(2), { now: pozde }), { chyba: 'neplatne' });

    // Rozjetá bez potvrzení a potvrzená, až když už příze odešla: mohla dorazit dřív, ne ale před výběrem.
    for (const [popis, x] of [['rozjetá', await rozjeta()], ['příze odešla před potvrzením', await rozdelana({ stav: 'prize_odeslana', potvrzeni: smlouva({ prizeDo: null }) })]]) {
      assert.deepEqual(await prize(x, s, den(-14)), { chyba: 'neplatne' }, popis);
      assert.equal((await prize(x, s, den(-13))).ok, true, popis);
      assert.equal((await detail(x)).zavazna?.terminPosunuty ?? false, false, 'den jsme neslíbili, termín se nehýbe');
    }
    // Zakázka vrácená téže pletařce: výběr je mladší než potvrzení, platí starší z obou.
    const vracena = await rozdelana({ rozhodnuto_at: cas(-2), potvrzeni: smlouva({ prizeDo: null }) });
    assert.deepEqual([(await prize(vracena, s, den(-11))).chyba, (await prize(vracena, s, den(-10))).ok], ['neplatne', true]);
  });

  test('obsluha zapíše den příze za pletařku; den, který mezitím změnil někdo jiný, nepřepíše', async () => {
    const x = await rozdelana();
    const s = schranka();
    assert.equal((await prize(x, s, den(-2), { videno: '' })).ok, true);
    const [prvni, posun] = await udalosti(x);
    assert.deepEqual([prvni.text, prvni.detail.zapsala_obsluha, prvni.created_by, posun.created_by],
      [`Příze dorazila k pletařce ${ceskeDatum(den(-2))}, zapsala obsluha`, true, obsluha.id, obsluha.id]);

    await prizeUcet(x, s, den(-1));
    for (const dne of [null, den(-3)]) assert.deepEqual(await prize(x, s, dne, { videno: den(-2) }), { chyba: 'zmenila-se' }, 'stará stránka');
    assert.equal((await detail(x)).prizePrijata, den(-1));
    assert.deepEqual((await prize(x, s, den(-1), { videno: den(-2) })).bezeZmeny, true, 'zapsal totéž');
    assert.equal((await prize(x, s, null, { videno: den(-1) })).ok, true);
    assert.equal((await doplnky(x)).at(-1).text, 'Den, kdy příze dorazila k pletařce, zrušený, zapsala obsluha');
    // Poptávka je Objednaná, i když den je zapsaný (obsluha ji vrátila): zápis téhož dne ji posune.
    await prize(x, s, den(-1));
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${x.p.id}`;
    assert.deepEqual([(await prize(x, s, den(-1))).bezeZmeny, await stav(x)], [false, 'prize_odeslana']);
  });

  test('po změně jen ceny posune příze termín dál, z účtu i od obsluhy; domluvený nový termín ne', async () => {
    const s = schranka();
    const domluvit = async (x, cena, termin) => {
      const v = await zapsatDohodu(sql, { osloveniId: x.o, cena, termin, uzivatelId: obsluha.id, now: cas(-3), posli: s.volby.posli, log: s.volby.log });
      assert.equal(v.ok, true, JSON.stringify(v));
    };
    const plati = async (x) => { const z = (await detail(x)).zavazna; return [z.cena, z.termin, z.terminPosunuty]; };
    for (const [kdo, zapis] of [['pletařka', prizeUcet], ['obsluha', prize]]) {
      const x = await rozdelana();
      await domluvit(x, 1800, den(20));
      assert.deepEqual(await plati(x), [1800, den(20), false], kdo);
      assert.equal((await zapis(x, s, den(0))).ok, true, kdo);
      assert.deepEqual(await plati(x), [1800, den(21), true], kdo);
      const jiny = await rozdelana();
      await domluvit(jiny, 1500, den(30));
      await zapis(jiny, s, den(0));
      assert.deepEqual(await plati(jiny), [1500, den(30), false], `${kdo}: o přízi už termín ví`);
    }
  });

  // ── Fotky ────────────────────────────────────────────────────

  /** Fotka s náhodnými body: každá je jiná i po převodu, soubor jde na disku poznat podle obsahu. */
  const fotka = (format = 'jpeg') => sharp(crypto.randomBytes(48 * 32 * 3), { raw: { width: 48, height: 32, channels: 3 } }).toFormat(format).toBuffer();
  /** Kolik souborů na disku má přesně tenhle obsah (jiné testy přidávají jiné). */
  const souboru = (obsah) => (existsSync(MEDIA_DIR) ? readdirSync(MEDIA_DIR) : []).filter((jmeno) => {
    try {
      const cesta = path.join(MEDIA_DIR, jmeno);
      return statSync(cesta).size === obsah.length && readFileSync(cesta).equals(obsah);
    } catch { return false; }
  }).length;
  /** Kolikrát je na disku tahle fotka tak, jak se ukládá (převedená). */
  const ulozena = async (vstup) => souboru((await prevedFotku(vstup)).buf);
  const fotkyDb = (x) => sql`SELECT * FROM attachments WHERE osloveni_id = ${x.o} ORDER BY sort_order, id`;
  const druhy = async (x) => (await fotkyDb(x)).map((f) => f.category);

  const nahrat = (x, druh, buf, volby = {}, spojeni = sql) => pridatFotkuKusu(spojeni, x.p.id, { osloveniId: x.o, druh, buf, ...volby });
  const smazat = (x, f, spojeni = sql) => smazatFotkuKusu(spojeni, x.p.id, { osloveniId: x.o, fotka: f });
  /** Nahraje fotky daných druhů a vrátí je tak, jak přišly. */
  async function vyfotit(x, ...druhyFotek) {
    const vstupy = [];
    for (const druh of druhyFotek) {
      vstupy.push(await fotka());
      assert.deepEqual(await nahrat(x, druh, vstupy.at(-1)), { ok: true, nova: true });
    }
    return vstupy;
  }
  /**
   * Spojení, kterému spadne první transakce: `zapsano` = až po zápisu, jinak se vrátila. Další už projdou, s `vzdy` ani ty.
   * S `pozde` ji databáze potvrdí až chvíli potom, co se o chybě dozvěděl volající.
   */
  function spadne({ zapsano, vzdy = false, pozde = false }) {
    let poprve = true;
    return new Proxy(sql, {
      get(cil, klic) {
        if (klic !== 'begin' || !(poprve || vzdy)) return cil[klic];
        poprve = false;
        return (fn) => new Promise((_, odmitni) => {
          const spadlo = () => odmitni(new Error('spadlo'));
          cil.begin(async (tx) => {
            await fn(tx);
            if (!zapsano) throw new Error('spadlo');
            if (!pozde) return;
            spadlo();
            await new Promise((res) => setTimeout(res, 300));
          }).then(spadlo, spadlo);
        });
      },
    });
  }

  test('fotka z účtu: nový JPEG bez polohy a bez jména z telefonu, u zakázky a jejího druhu', async () => {
    const x = await rozdelana();
    const s = schranka();
    const vstup = await sharp(await fotka('png')).withExif({
      IFD0: { Make: 'Telefon POLOHA-49-195' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '49/1 11/1 42/1', GPSMapDatum: 'POLOHA-49-195' },
    }).png().toBuffer();
    assert.ok(vstup.includes('POLOHA-49-195'), 'fotka má polohu');
    const p = await ucet(x);
    const telo = { druh: 'kus', obsahBase64: `data:image/png;base64,${vstup.toString('base64')}`, nazev: 'u babičky doma.png' };
    const v = await fotkaZApi(sql, p, shop.id, x.o, telo, zUctu(s));
    const [f, ...dalsi] = await fotkyDb(x);
    assert.deepEqual([v.ok, v.nova, v.zakazka.fotky, dalsi.length], [true, true, [{ id: f.public_id, druh: 'kus' }], 0]);
    const { buf } = await prevedFotku(vstup);
    assert.match(f.path, /^poptavka-[0-9a-f]{16}_\d+(-\d+)?\.jpg$/);
    const naDisku = readFileSync(path.join(MEDIA_DIR, f.path));
    assert.ok(naDisku.equals(buf), 'převedená, podruhé nepřeuložená');
    assert.deepEqual([(await sharp(naDisku).metadata()).format, naDisku.includes('POLOHA'), naDisku.includes('Exif'), souboru(vstup)], ['jpeg', false, false, 0]);
    assert.deepEqual([f.poptavka_id, Number(f.osloveni_id), f.pletarka_id, f.category, f.original_name, f.mime, Number(f.size), f.sha256, f.sort_order, f.uploaded_by],
      [x.p.id, x.o, null, 'hotovy-kus', 'fotka.jpg', 'image/jpeg', buf.length, crypto.createHash('sha256').update(vstup).digest('hex'), 0, null]);

    assert.deepEqual(await nahrat(x, 'stitek', await fotka('webp'), { uzivatelId: obsluha.id }), { ok: true, nova: true });
    const [, stitek] = await fotkyDb(x);
    assert.deepEqual([stitek.category, stitek.sort_order, stitek.uploaded_by], ['hotovy-stitek', 1, obsluha.id]);
    assert.deepEqual((await detail(x)).fotky, [{ id: f.public_id, druh: 'kus' }, { id: stitek.public_id, druh: 'stitek' }]);
    assert.equal((await udalosti(x)).length, 0, 'jednotlivé fotky v historii nejsou');
    assert.ok(!s.log.join(' ').includes('babičky'));
  });

  test('stejná fotka se u kusu neuloží dvakrát, u štítku smí být taky; projde, i když je plno nebo je kus upletený', async () => {
    const x = await rozdelana();
    const [prvni] = await vyfotit(x, 'kus');
    assert.deepEqual(await nahrat(x, 'kus', prvni), { ok: true, nova: false });
    assert.deepEqual(await nahrat(x, 'stitek', prvni), { ok: true, nova: true }, 'na jedné fotce smí být kus i štítek');
    assert.deepEqual([await druhy(x), await ulozena(prvni)], [['hotovy-kus', 'hotovy-stitek'], 2]);

    await vyfotit(x, 'kus', 'kus', 'kus', 'kus', 'kus', 'stitek');
    const navic = await fotka();
    for (const druh of ['kus', 'stitek']) {
      assert.deepEqual(await nahrat(x, druh, navic), { chyba: 'fotky-plno' }, druh);
      assert.deepEqual(await nahrat(x, druh, prvni), { ok: true, nova: false }, `${druh}: opakované odeslání není chyba`);
    }
    assert.deepEqual([(await druhy(x)).length, await ulozena(navic)], [8, 0]);
    assert.equal((await oznamitUpleteno(sql, x.p.id, { osloveniId: x.o })).ok, true);
    assert.deepEqual([await nahrat(x, 'kus', prvni), await nahrat(x, 'kus', navic)], [{ ok: true, nova: false }, { chyba: 'zmenila-se' }]);
    // Jinde je to jiná fotka.
    const jina = await rozdelana();
    assert.deepEqual([await nahrat(jina, 'kus', prvni), await ulozena(prvni)], [{ ok: true, nova: true }, 3]);
  });

  test('co fotka není, neprojde a nic po sobě nenechá', async () => {
    const x = await rozdelana();
    const cela = await fotka();
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), crypto.randomBytes(200)]);
    for (const [popis, buf] of [
      ['PDF', Buffer.from('%PDF-1.4\n%%EOF\n')], ['HEIC', heic], ['prázdná', Buffer.alloc(0)], ['jen začátek JPEG', Buffer.concat([cela.subarray(0, 3), crypto.randomBytes(300)])],
      ['uříznutá', cela.subarray(0, Math.round(cela.length / 2))], ['text', Buffer.from('<svg onload="x"/>')],
    ]) assert.deepEqual(await nahrat(x, 'kus', buf), { chyba: 'obrazek-nejde' }, popis);
    for (const druh of ['', 'jine', 'hotovy-kus', 'constructor', undefined, null, 5]) assert.deepEqual(await nahrat(x, druh, cela), { chyba: 'neplatne' }, String(druh));
    assert.deepEqual(await nahrat(x, 'kus', cela, { sharp: null }), { chyba: 'obrazky-nedostupne' });
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(cela)], [0, 0]);

    const p = await ucet(x);
    const telo = (t) => fotkaZApi(sql, p, shop.id, x.o, t);
    assert.deepEqual(await telo({ druh: 'kus' }), { chyba: 'neplatna-data', chyby: { obsahBase64: 'neplatne' } });
    assert.deepEqual(await telo({ druh: 'jine', obsahBase64: '%%%' }), { chyba: 'neplatna-data', chyby: { druh: 'neplatne', obsahBase64: 'neplatne' } });
    for (const t of [null, [], 'fotka']) assert.equal((await telo(t)).chyba, 'neplatna-data', JSON.stringify(t));
    assert.deepEqual(await telo({ druh: 'jine', obsahBase64: cela.toString('base64') }), { chyba: 'neplatna-data', chyby: { druh: 'neplatne' } });
    const velka = Buffer.concat([cela, Buffer.alloc(5 * 1024 * 1024 + 1 - cela.length)]);
    assert.deepEqual(await telo({ druh: 'kus', obsahBase64: velka.toString('base64') }), { chyba: 'prilis-velke' });
  });

  test('smazání fotky: jen vlastní a do Mám upleteno, po vrácení k doplnění zase; soubor zmizí, jen když ho nic jiného nedrží', async () => {
    const x = await rozdelana();
    const s = schranka();
    const [vlastni, stitek] = await vyfotit(x, 'kus', 'stitek');
    const cizi = await rozdelana();
    await vyfotit(cizi, 'kus');
    const [[a, b], [c]] = [await fotkyDb(x), await fotkyDb(cizi)];
    for (const id of [c.public_id, 'a'.repeat(32), '', String(a.id), null]) assert.deepEqual(await smazat(x, id), { chyba: 'nenalezeno' }, String(id));
    // Soubor drží ještě něco jiného (attachment_files).
    await sql`UPDATE users SET photo = ${a.path} WHERE id = ${obsluha.id}`;
    const v = await smazatFotkuZApi(sql, await ucet(x), shop.id, x.o, a.public_id, zUctu(s));
    assert.deepEqual([v.ok, v.zakazka.fotky, await ulozena(vlastni)], [true, [{ id: b.public_id, druh: 'stitek' }], 1]);
    await sql`UPDATE users SET photo = NULL WHERE id = ${obsluha.id}`;
    await deleteAttachment(a.path);
    assert.deepEqual([await smazat(x, a.public_id), await smazat(x, b.public_id), await ulozena(stitek)], [{ chyba: 'nenalezeno' }, { ok: true }, 0]);

    await vyfotit(x, 'kus', 'stitek');
    const [d, e] = await fotkyDb(x);
    await oznamitUpleteno(sql, x.p.id, { osloveniId: x.o });
    assert.deepEqual(await smazat(x, d.public_id), { chyba: 'zmenila-se' });
    assert.equal((await vratitKDoplneni(sql, x.p.id, { ...s.volby, osloveniId: x.o, text: 'Kus prosím vyfoťte celý.' })).ok, true);
    assert.deepEqual([await smazat(x, d.public_id), (await detail(x)).fotky], [{ ok: true }, [{ id: e.public_id, druh: 'stitek' }]]);
    assert.equal((await fotkyDb(cizi)).length, 1);
  });

  test('spojení spadne při potvrzení: fotka má řádek i soubor, nebo ani jedno, při nahrání i při smazání', async () => {
    const x = await rozdelana();
    const [zapsana, vracena] = [await fotka(), await fotka()];
    await assert.rejects(nahrat(x, 'kus', zapsana, {}, spadne({ zapsano: true })), /spadlo/);
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(zapsana)], [1, 1], 'zapsala se, jen se to nevědělo');
    assert.deepEqual([await nahrat(x, 'kus', zapsana), await ulozena(zapsana)], [{ ok: true, nova: false }, 1], 'druhé nahrání ji nezdvojí');
    await assert.rejects(nahrat(x, 'kus', vracena, {}, spadne({ zapsano: false })), /spadlo/);
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(vracena)], [1, 0]);

    const [{ public_id: id }] = await fotkyDb(x);
    await assert.rejects(smazat(x, id, spadne({ zapsano: false })), /spadlo/);
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(zapsana)], [1, 1], 'smazání se vrátilo');
    await assert.rejects(smazat(x, id, spadne({ zapsano: true })), /spadlo/);
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(zapsana)], [0, 0]);

    // Databáze s transakcí ještě neskončila: úklid počká, jak to dopadne.
    const potvrzena = await fotka();
    await assert.rejects(nahrat(x, 'kus', potvrzena, {}, spadne({ zapsano: true, pozde: true })), /spadlo/);
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(potvrzena)], [1, 1]);
    const [{ public_id: dalsi }] = await fotkyDb(x);
    await assert.rejects(smazat(x, dalsi, spadne({ zapsano: true, pozde: true })), /spadlo/);
    assert.deepEqual([(await fotkyDb(x)).length, await ulozena(potvrzena)], [0, 0]);

    // Databáze pořád nejede: radši soubor navíc než řádek bez souboru, a log řekne který.
    const log = [];
    const pis = (...z) => log.push(JSON.stringify(z));
    await assert.rejects(nahrat(x, 'kus', vracena, { log: { info: pis, error: pis } }, spadne({ zapsano: false, vzdy: true })), /spadlo/);
    const [, soubor] = /"soubor":"(poptavka-[^"]+)"/.exec(log.join(' '));
    assert.equal(await ulozena(vracena), 1);
    await deleteAttachment(soubor);
  });

  test('dvě nahrání naráz: na poslední místo se vejde jedna fotka a táž se uloží jednou', async () => {
    const x = await rozdelana();
    await vyfotit(x, 'kus', 'kus', 'kus', 'kus', 'kus', 'stitek');
    for (const druh of ['kus', 'stitek']) {
      const [a, b] = [await fotka(), await fotka()];
      const v = await soubeh(sql, zamekPoptavky(x), [(db) => nahrat(x, druh, a, {}, db), (db) => nahrat(x, druh, b, {}, db)]);
      assert.deepEqual(v, [{ ok: true, nova: true }, { chyba: 'fotky-plno' }], druh);
      assert.deepEqual([await ulozena(a), await ulozena(b)], [1, 0], druh);
    }
    assert.equal((await fotkyDb(x)).length, 8);
    const jina = await rozdelana();
    const vstup = await fotka();
    const v = await soubeh(sql, zamekPoptavky(jina), [(db) => nahrat(jina, 'kus', vstup, {}, db), (db) => nahrat(jina, 'kus', vstup, {}, db)]);
    assert.deepEqual([v, (await fotkyDb(jina)).length, await ulozena(vstup)], [[{ ok: true, nova: true }, { ok: true, nova: false }], 1, 1]);
  });

  test('fotka vydaná pletařce: jen té, která zakázku má; po výměně ani cizí ne', async () => {
    const x = await rozdelana();
    await vyfotit(x, 'kus');
    const [f] = await fotkyDb(x);
    const jina = await rozdelana();
    const vydej = async (kdo, rid, fid, volby) => fotkaKusuProApi(sql, await ucet(kdo), shop.id, rid, fid, volby);
    const cela = { soubor: { buf: null, full: path.join(MEDIA_DIR, f.path), name: 'fotka.jpg', mime: 'image/jpeg' } };
    assert.deepEqual(await vydej(x, x.o, f.public_id), cela);
    const { soubor: nahled } = await vydej(x, x.o, f.public_id, { nahled: true });
    assert.deepEqual([(await sharp(nahled.buf).metadata()).format, nahled.mime], ['jpeg', 'image/jpeg']);
    assert.deepEqual(await vydej(jina, x.o, f.public_id), { chyba: 'zakazka-nenalezena' }, 'cizí zakázka');
    assert.deepEqual(await vydej(jina, jina.o, f.public_id), { chyba: 'nenalezeno' }, 'fotka cizí zakázky');
    for (const fid of ['a'.repeat(32), String(f.id), '']) assert.deepEqual(await vydej(x, x.o, fid), { chyba: 'nenalezeno' });

    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena', duvod_zruseni = 'dohoda' WHERE id = ${x.o}`;
    assert.deepEqual(await vydej(x, x.o, f.public_id), { chyba: 'nenalezeno' });
    assert.equal('fotky' in await detail(x), false, 'zúžená zakázka o fotkách nemluví');
    // Náhradnice má svoje, dřívější nevidí.
    const nova = await zk.pletarka(shop);
    const o = Number(await zk.oslov(x.p, nova, { odeslano_at: cas(-2), cena_prace: 1500, termin: den(20), rozhodnuto_at: cas(-1), potvrzeno_at: cas(-1), potvrzeni: smlouva({}) }));
    assert.deepEqual((await detail({ ...x, pl: nova, o })).fotky, []);
    assert.deepEqual(await vydej({ pl: nova }, o, f.public_id), { chyba: 'nenalezeno' });
  });

  // ── Mám upleteno ─────────────────────────────────────────────

  const hotovo = (x, volby = {}, spojeni = sql) => oznamitUpleteno(spojeni, x.p.id, { osloveniId: x.o, now: NOW, zpracuj: async () => {}, ...volby });

  test('Mám upleteno z účtu: obsluze přijde připomínka, druhé klepnutí nic nepřidá', async () => {
    const x = await rozdelana({ stav: 'prize_odeslana', doplnit_text: 'Fotka štítku.', doplnit_at: cas(-1) });
    const s = schranka();
    const pushe = [];
    const p = await ucet(x);
    const klepnout = () => upletenoZApi(sql, p, shop.id, x.o, { ...zUctu(s), now: DOPOLEDNE, push: async (_db, _poptavka, zprava) => { pushe.push(zprava.body); } });
    assert.deepEqual(await klepnout(), { chyba: 'fotky-chybi' });
    await vyfotit(x, 'kus', 'stitek', 'kus');
    const v = await klepnout();
    await v.pozadi;
    const { upleteno_at: kdy, doplnit_text: doplnit } = await osloveni(x);
    assert.deepEqual([v.ok, v.bezeZmeny, v.zakazka.upleteno, v.zakazka.krok, v.zakazka.lzeUpleteno, v.zakazka.lzePrize, v.zakazka.doplnit, doplnit],
      [true, false, kdy.toISOString(), 'kontrola', false, false, '', '']);
    const [u, ...dalsi] = await doplnky(x);
    assert.deepEqual([u.text, u.detail, u.created_by, dalsi.length], ['Pletařka má upleteno (fotek kusu 2, štítku 1)',
      { akce: 'upleteno', pletarka_ids: [x.pl.id], fotek_kusu: 2, fotek_stitku: 1, zapsala_obsluha: false }, null, 0]);
    assert.deepEqual([await pripominky(x), pushe.length, pushe[0].startsWith('Prohlédněte si fotky. Když je kus v pořádku, pošlete ho zákazníkovi, jinak ho vraťte k doplnění.')], [[`kontrola:${kdy.toISOString()}`], 1, true]);

    const znovu = await klepnout();
    await znovu.pozadi;
    assert.deepEqual([znovu.ok, znovu.bezeZmeny, znovu.zakazka.upleteno, (await doplnky(x)).length, pushe.length], [true, true, kdy.toISOString(), 1, 1]);
    assert.equal(await stav(x), 'prize_odeslana', 'stav poptávky mění až obsluha');
    await bezUdaju(x, s);
  });

  test('fotka štítku je nutná, jen když jsme štítek slíbili, a jen od pletařky; fotka kusu vždycky', async () => {
    const chybi = { chyba: 'fotky-chybi' };
    for (const [popis, zaloz, povinny] of [
      ['závazná s dnem příze', () => rozdelana(), true],
      ['příze odešla před potvrzením', () => rozdelana({ stav: 'prize_odeslana', potvrzeni: smlouva({ prizeDo: null }) }), false],
      ['rozjetá bez potvrzení', () => rozjeta(), false],
    ]) {
      const x = await zaloz();
      assert.equal((await detail(x)).stitekPovinny, povinny, popis);
      await vyfotit(x, 'stitek');
      assert.deepEqual([await hotovo(x), await hotovo(x, { uzivatelId: obsluha.id })], [chybi, chybi], `${popis}: kus chybí`);
      await sql`DELETE FROM attachments WHERE osloveni_id = ${x.o}`;
      await vyfotit(x, 'kus');
      if (povinny) assert.deepEqual(await hotovo(x), chybi, popis);
      const v = await hotovo(x, povinny ? { uzivatelId: obsluha.id } : {});
      assert.deepEqual([v.ok, v.bezeZmeny, (await osloveni(x)).upleteno_at !== null], [true, false, true], popis);
      const [u] = await doplnky(x);
      assert.deepEqual([u.text.endsWith(', zapsala obsluha'), u.detail.zapsala_obsluha, u.created_by], [povinny, povinny, povinny ? obsluha.id : null], popis);
    }
  });

  test('kdo a kdy smí hlásit práci: vybraná u závazné nebo rozjeté zakázky, i když už nespolupracuje', async () => {
    const vstup = await fotka();
    const s = schranka();
    /** Co na příchod příze, fotku a upleteno odpoví účet i zápis obsluhou. */
    const zkus = async (x) => [
      (await prize(x, s, den(-1))).chyba ?? 'ok', (await nahrat(x, 'kus', vstup)).chyba ?? 'ok', (await hotovo(x, { uzivatelId: obsluha.id })).chyba ?? 'ok',
    ];
    for (const [popis, zaloz] of [
      ['objednaná s potvrzením', () => rozdelana()], ['příze odeslaná s potvrzením', () => rozdelana({ stav: 'prize_odeslana' })], ['rozjetá bez potvrzení', () => rozjeta()],
      ['k doplnění', () => rozdelana({ stav: 'prize_odeslana', doplnit_text: 'x', doplnit_at: cas(-1) })],
    ]) {
      const x = await zaloz();
      const { lzePrize, lzeUpleteno } = await detail(x);
      assert.deepEqual([lzePrize, lzeUpleteno, await zkus(x)], [true, true, ['ok', 'ok', 'ok']], popis);
    }
    // Rozjetá, ke které už jde příze, ale na Příze odeslaná ji nikdo nepřepnul. Bez štítku na přízi nic.
    for (const sPrizi of [true, false]) {
      const x = await rozjeta({ stav: 'objednana' });
      if (sPrizi) {
        await sql`
          INSERT INTO pletarky_stitky (pletarka_id, shop_id, poptavka_id, klic, odesilatel, stav, jmeno, prijmeni, email, misto_id, misto_nazev, hodnota, hmotnost, packet_id)
          VALUES (${x.pl.id}, ${shop.id}, ${x.p.id}, ${crypto.randomUUID()}, 'na-miru-test.cz', 'vytvorena', 'M', 'S', ${x.pl.email}, '1', 'Praha', 100, 1, '1')`;
      }
      const { krok, lzePrize, lzeUpleteno } = await detail(x);
      assert.deepEqual([krok, lzePrize, lzeUpleteno], sPrizi ? ['plete', true, true] : ['ceka-potvrzeni', false, false]);
      assert.deepEqual(await zkus(x), Array(3).fill(sPrizi ? 'ok' : 'zmenila-se'));
      assert.equal(await stav(x), sPrizi ? 'prize_odeslana' : 'objednana', 'zapsaná příze poptávku posune sama');
    }
    const nespolupracuje = await rozdelana();
    await nastavStav(sql, nespolupracuje.pl.id, 'nespolupracuje');
    assert.deepEqual([(await detail(nespolupracuje)).lzeUpleteno, await zkus(nespolupracuje)], [true, ['ok', 'ok', 'ok']]);
    assert.equal((await prizeUcet(nespolupracuje, s, null)).chyba, 'zakazka-uzavrena', 'už ji ohlásila');

    const ne = ['zmenila-se', 'zmenila-se', 'zmenila-se'];
    for (const [popis, data] of [
      ['objednaná bez potvrzení', BEZ_POTVRZENI], ['Poslat zákazníkovi', { stav: 'poslat_zakaznikovi' }], ['odeslaná', { stav: 'odeslana_zakaznikovi' }],
      ['hotová', { stav: 'hotova' }], ['zrušená', { stav: 'zrusena' }],
    ]) {
      const x = await rozdelana(data);
      const { lzePrize, lzeUpleteno } = await detail(x);
      assert.deepEqual([lzePrize, lzeUpleteno, await zkus(x)], [false, false, ne], popis);
      assert.deepEqual([(await udalosti(x)).length, (await fotkyDb(x)).length, (await osloveni(x)).prize_prijata_dne], [0, 0, null], popis);
      const p = await ucet(x);
      assert.deepEqual([(await prizeUcet(x, s, den(-1))).chyba, (await fotkaZApi(sql, p, shop.id, x.o, { druh: 'kus', obsahBase64: vstup.toString('base64') })).chyba, (await upletenoZApi(sql, p, shop.id, x.o)).chyba],
        ['zakazka-uzavrena', 'zakazka-uzavrena', 'zakazka-uzavrena'], popis);
    }
    for (const stavOsloveni of ['nabidla', 'nevybrana', 'zrusena']) {
      const x = await rozdelana({ stav: 'prize_odeslana' });
      await sql`UPDATE poptavky_pletarky SET stav = ${stavOsloveni} WHERE id = ${x.o}`;
      assert.deepEqual(await zkus(x), ne, stavOsloveni);
    }
    // Karta i účet mluví o oslovení, které zakázku má: jiné číslo nic nezapíše.
    const [a, b] = [await rozdelana(), await rozdelana()];
    assert.deepEqual(await zkus({ ...a, o: b.o }), ne);
    assert.deepEqual([(await fotkyDb(a)).length + (await fotkyDb(b)).length, (await prizeZApi(sql, await ucet(a), shop.id, b.o, { dne: den(-1) })).chyba], [0, 'zakazka-nenalezena']);
    assert.equal(await ulozena(vstup), 6, 'odmítnutá fotka soubor nenechá');
  });

  test('Mám upleteno a Poslat zákazníkovi naráz: nic se neztratí v žádném pořadí', async () => {
    for (const driv of ['upleteno', 'poslat']) {
      const x = await rozdelana({ stav: 'prize_odeslana' });
      const s = schranka();
      await vyfotit(x, 'kus', 'stitek');
      const [hlas, posli] = [(db) => hotovo(x, {}, db), (db) => poslat(x, s, {}, db)];
      const v = await soubeh(sql, zamekPoptavky(x), driv === 'upleteno' ? [hlas, posli] : [posli, hlas], { max: 2 });
      const [ohlaseno, poslano] = driv === 'upleteno' ? v : [v[1], v[0]];
      assert.deepEqual([poslano.vysledek, await stav(x), web.kolik(x.cislo), s.odeslane.length], ['podano', 'poslat_zakaznikovi', 1, 1], driv);
      assert.deepEqual([ohlaseno.ok ?? ohlaseno.chyba, (await osloveni(x)).upleteno_at !== null], driv === 'upleteno' ? [true, true] : ['zmenila-se', false], driv);
    }
  });

  test('Mám upleteno naráz se smazáním, nahráním a s druhým klepnutím: rozhoduje pořadí a sedí počet fotek', async () => {
    const chybi = { chyba: 'fotky-chybi' };
    for (const driv of ['smazani', 'upleteno']) {
      const x = await rozdelana();
      await vyfotit(x, 'kus', 'stitek');
      const [{ public_id: kus }] = await fotkyDb(x);
      const [smaz, hlas] = [(db) => smazat(x, kus, db), (db) => hotovo(x, {}, db)];
      const v = await soubeh(sql, zamekPoptavky(x), driv === 'smazani' ? [smaz, hlas] : [hlas, smaz]);
      if (driv === 'smazani') assert.deepEqual([v, await druhy(x)], [[{ ok: true }, chybi], ['hotovy-stitek']]);
      else assert.deepEqual([v[0].ok, v[1], (await druhy(x)).length], [true, { chyba: 'zmenila-se' }, 2]);
    }
    for (const driv of ['nahrani', 'upleteno']) {
      const x = await rozdelana();
      await vyfotit(x, 'kus', 'stitek');
      const vstup = await fotka();
      const [nahraj, hlas] = [(db) => nahrat(x, 'kus', vstup, {}, db), (db) => hotovo(x, {}, db)];
      const v = await soubeh(sql, zamekPoptavky(x), driv === 'nahrani' ? [nahraj, hlas] : [hlas, nahraj]);
      const prosla = driv === 'nahrani';
      assert.deepEqual(prosla ? v[0] : v[1], prosla ? { ok: true, nova: true } : { chyba: 'zmenila-se' });
      assert.deepEqual([(await doplnky(x))[0].detail.fotek_kusu, (await druhy(x)).length, await ulozena(vstup)], prosla ? [2, 3, 1] : [1, 2, 0], driv);
    }
    const x = await rozdelana();
    await vyfotit(x, 'kus', 'stitek');
    const v = await soubeh(sql, zamekPoptavky(x), [(db) => hotovo(x, {}, db), (db) => hotovo(x, {}, db)]);
    assert.deepEqual([v.map((k) => k.bezeZmeny), (await doplnky(x)).length], [[false, true], 1]);
  });

  test('výměna pletařky během převodu fotky: fotka se neuloží a soubor po ní nezůstane', async () => {
    const x = await rozdelana();
    const vstup = await fotka();
    const [v] = await soubeh(sql, async (tx) => {
      await zamekPoptavky(x)(tx);
      await tx`UPDATE poptavky_pletarky SET stav = 'zrusena', duvod_zruseni = 'dohoda' WHERE id = ${x.o}`;
    }, [(db) => nahrat(x, 'kus', vstup, {}, db)]);
    assert.deepEqual([v, (await fotkyDb(x)).length, await ulozena(vstup)], [{ chyba: 'zmenila-se' }, 0, 0]);
  });

  // ── Vrácení k doplnění ───────────────────────────────────────

  const TEXT = 'Vyfoťte prosím přišitý štítek zblízka.';
  const doplnit = (x, s, volby = {}, spojeni = sql) => vratitKDoplneni(spojeni, x.p.id, { ...s.volby, osloveniId: x.o, text: TEXT, ...volby });

  test('vrácení k doplnění: fotky zůstanou, pletařka dostane text obsluhy a může hlásit znovu', async () => {
    const x = await rozdelana({ stav: 'prize_odeslana' });
    const s = schranka();
    await vyfotit(x, 'kus', 'stitek');
    await hotovo(x, { zpracuj: zpracujZakazky, ...s.volby, uzivatelId: null, now: DOPOLEDNE }).then((v) => v.pozadi);
    const { upleteno_at: poprve } = await osloveni(x);
    const videno = videnyKus(await zakazkaZDb(x));
    assert.deepEqual(await doplnit(x, s, { videno, text: `  ${TEXT}\r\nDěkujeme.  ` }), { ok: true, bezeZmeny: false, emaily: { odeslano: 1, chyby: [] } });
    const o = await osloveni(x);
    assert.deepEqual([o.upleteno_at, o.doplnit_text, o.doplnit_at !== null, await stav(x), (await fotkyDb(x)).length], [null, `${TEXT}\nDěkujeme.`, true, 'prize_odeslana', 2]);
    const [mail, ...dalsi] = s.odeslane;
    assert.deepEqual([mail.to, mail.subject.startsWith('Ještě jedna věc ke kusu'), mail.html.includes(`${TEXT}<br>Děkujeme.`), mail.html.includes(`/muj-ucet/zakazky/${x.o}"`), dalsi.length], [x.pl.email, true, true, true, 0]);
    const u = (await doplnky(x)).at(-1);
    assert.deepEqual([u.text, u.detail, u.created_by], ['Kus vrácený pletařce k doplnění', { akce: 'doplnit', pletarka_ids: [x.pl.id] }, obsluha.id]);
    const d = await detail(x);
    assert.deepEqual([d.krok, d.upleteno, d.doplnit, d.lzeUpleteno, d.fotky.length], ['doplnit', null, `${TEXT}\nDěkujeme.`, true, 2]);
    await bezUdaju(x, s);
    assert.ok(!`${s.log.join(' ')}${JSON.stringify(await udalosti(x))}`.includes('zblízka'), 'text obsluhy v logu ani v historii není');

    // Doplnila a hlásí znovu: obsluha se to dozví podruhé.
    await vyfotit(x, 'stitek');
    await hotovo(x, { zpracuj: zpracujZakazky, ...s.volby, uzivatelId: null, now: DOPOLEDNE }).then((v) => v.pozadi);
    const { upleteno_at: podruhe, doplnit_text: zbylo } = await osloveni(x);
    assert.deepEqual([podruhe > poprve, zbylo, await pripominky(x)], [true, '', [`kontrola:${poprve.toISOString()}`, `kontrola:${podruhe.toISOString()}`]]);
  });

  test('text k doplnění: 1 až 1 000 znaků, nikdy kontakt na zákazníka a jméno až po potvrzení', async () => {
    const x = await pripad();
    const s = schranka();
    const chyba = (kod) => ({ chyba: 'neplatna-data', chyby: { text: kod } });
    for (const [text, kod] of [['', 'povinne'], [' \n ', 'povinne'], [undefined, 'povinne'], [null, 'povinne'], [['x'], 'neplatne'], ['x'.repeat(MAX_DOPLNIT + 1), 'dlouhe']]) {
      assert.deepEqual(await doplnit(x, s, { text }), chyba(kod), String(text).slice(0, 5));
    }
    assert.equal(MAX_DOPLNIT, 1000);
    for (const kontakt of [x.zakaznik.email, 'Volejte 777 111 222.']) {
      assert.deepEqual(await doplnit(x, s, { text: `Napište na ${kontakt}`, potvrzeno: true }), { chyba: 'kontakt', pole: ['text'] }, kontakt);
    }
    const sJmenem = 'Paní Tajná chce vidět štítek.';
    const nalez = await doplnit(x, s, { text: sJmenem });
    assert.deepEqual([nalez.chyba, nalez.nalezy.map((n) => [n.pole, n.text]), nalez.navrh.text.includes('Tajná')], ['zkontrolujte', [['text', 'Tajná']], false]);
    assert.deepEqual([(await osloveni(x)).upleteno_at !== null, s.odeslane.length, (await udalosti(x)).length], [true, 0, 0], 'nic z toho se nezapsalo');
    assert.equal((await doplnit(x, s, { text: sJmenem, potvrzeno: true })).ok, true);
    assert.equal((await doplnit(x, s, { text: 'x'.repeat(MAX_DOPLNIT) })).ok, true, 'ještě jednou, než odpoví');
    assert.equal(s.odeslane.length, 2);
  });

  test('z Poslat zákazníkovi se poptávka vrátí na Příze odeslaná, dokud balík nemá číslo ani se nepodává', async () => {
    const s = schranka();
    const x = await pripad({ stav: 'poslat_zakaznikovi' });
    assert.equal((await doplnit(x, s, { videno: videnyKus(await zakazkaZDb(x)) })).ok, true);
    const [, posun] = await udalosti(x);
    assert.deepEqual([await stav(x), posun.druh, posun.detail, posun.created_by], ['prize_odeslana', 'stav', { z: 'poslat_zakaznikovi', na: 'prize_odeslana' }, obsluha.id]);
    assert.equal((await detail(x)).lzeUpleteno, true, 'nové fotky jde nahrát');

    const sCislem = await pripad({ stav: 'poslat_zakaznikovi', objednavka: { tracking_number: noveCislo() } });
    assert.deepEqual([await doplnit(sCislem, s), await stav(sCislem)], [{ chyba: 'zmenila-se' }, 'poslat_zakaznikovi']);
    // Web ještě neodpověděl, nebo podání drží zámek: číslo za chvíli být může.
    const ceka = await pripad({ stav: 'poslat_zakaznikovi' });
    await sql`INSERT INTO podani_baliku (order_id, kod, posledni_pokus_at, zdroj) VALUES (${ceka.order}, 'bez-odpovedi', ${NOW}, 'rucne')`;
    assert.deepEqual([await doplnit(ceka, s), await stav(ceka)], [{ chyba: 'probiha' }, 'poslat_zakaznikovi']);
    const podava = await pripad({ stav: 'poslat_zakaznikovi' });
    const zamek = await drzet(zamekBaliku(podava));
    try {
      assert.deepEqual([await doplnit(podava, s), await stav(podava)], [{ chyba: 'probiha' }, 'poslat_zakaznikovi']);
    } finally { await zamek.konec(); }
    assert.equal((await doplnit(podava, s)).ok, true);
    assert.equal(s.odeslane.length, 2);
  });

  test('vrácení k doplnění ze staré stránky neprojde a dvojklik pošle jeden e-mail', async () => {
    const x = await pripad();
    const s = schranka();
    const videno = videnyKus(await zakazkaZDb(x));
    await sql`UPDATE poptavky_pletarky SET upleteno_at = ${NOW} WHERE id = ${x.o}`;
    assert.deepEqual(await doplnit(x, s, { videno }), { chyba: 'zmenila-se' }, 'pletařka mezitím poslala jiné fotky');
    const ted = videnyKus(await zakazkaZDb(x));
    const v = await soubeh(sql, zamekPoptavky(x), [(db) => doplnit(x, s, { videno: ted }, db), (db) => doplnit(x, s, { videno: ted }, db)]);
    assert.deepEqual([v.map((k) => [k.ok, k.bezeZmeny]), s.odeslane.length, (await doplnky(x)).length], [[[true, false], [true, true]], 1, 1]);
    // Jiný text ze stránky, která o vrácení ještě neví, ne; z té, která ho ukazuje, ano.
    const jiny = 'A ještě fotku celého kusu.';
    assert.deepEqual(await doplnit(x, s, { videno: ted, text: jiny }), { chyba: 'zmenila-se' });
    assert.equal((await doplnit(x, s, { videno: videnyKus(await zakazkaZDb(x)), text: jiny })).ok, true);
    assert.equal((await osloveni(x)).doplnit_text, jiny);
    for (const data of [{ upleteno_at: null }, { stav: 'hotova' }, { stav: 'odeslana_zakaznikovi' }]) {
      const ne = await pripad(data);
      assert.deepEqual([await doplnit(ne, s), (await udalosti(ne)).length], [{ chyba: 'zmenila-se' }, 0], JSON.stringify(data));
    }
  });

  test('vrácení k doplnění a Poslat zákazníkovi naráz ze stejné stránky: projde jen první', async () => {
    for (const driv of ['doplnit', 'poslat']) {
      const x = await pripad();
      const s = schranka();
      const z = await zakazkaZDb(x);
      const [vrat, posli] = [(db) => doplnit(x, s, { videno: videnyKus(z) }, db), (db) => poslat(x, s, { videno: videnaZakazka(z) }, db)];
      const v = await soubeh(sql, zamekPoptavky(x), driv === 'doplnit' ? [vrat, posli] : [posli, vrat], { max: 2 });
      if (driv === 'doplnit') {
        assert.deepEqual([v[0].ok, v[1].prekazka, await stav(x), web.kolik(x.cislo)], [true, 'zmenila-se', 'prize_odeslana', 0]);
      } else {
        assert.deepEqual([v[0].vysledek, v[1], await stav(x), (await osloveni(x)).doplnit_text], ['podano', { chyba: 'zmenila-se' }, 'poslat_zakaznikovi', '']);
      }
      assert.equal(s.odeslane.length, 1, 'jeden e-mail, ne dva s opačným pokynem');
    }
    // I stránka načtená před Mám upleteno: kus, který obsluha mezitím vrátila, k zákazníkovi nepustí.
    const x = await rozdelana({ stav: 'prize_odeslana' });
    const videno = videnaZakazka(await zakazkaZDb(x));
    await sql`UPDATE poptavky_pletarky SET doplnit_text = ${TEXT}, doplnit_at = NOW() WHERE id = ${x.o}`;
    assert.equal((await poslat(x, schranka(), { videno })).prekazka, 'zmenila-se');
    assert.equal((await poslat(x, schranka(), { videno: videnaZakazka(await zakazkaZDb(x)) })).vysledek, 'podano', 'kdo o vrácení ví, smí ho pustit');
  });

  test('e-mail k doplnění neodejde: text zůstane zapsaný a obsluha se to dozví', async () => {
    const x = await pripad();
    const s = schranka();
    const v = await doplnit(x, s, { posli: async () => { throw new Error('Resend 422'); } });
    assert.deepEqual([v.ok, v.emaily.odeslano, v.emaily.chyby.map((c) => c.druh)], [true, 0, ['doplnit']]);
    assert.equal((await osloveni(x)).doplnit_text, TEXT);
    assert.equal((await doplnky(x)).at(-1).text, 'E-mail pletařce neodešel: Ještě jedna věc ke kusu');
  });

  // ── Dny předání a převzetí ───────────────────────────────────

  const predano = (x, s, dne, volby = {}) => zapsatPredani(sql, x.p.id, { ...s.volby, osloveniId: x.o, dne, ...volby });
  const prevzato = (x, s, dne, volby = {}) => zapsatPrevzeti(sql, x.p.id, { ...s.volby, osloveniId: x.o, dne, ...volby });
  const PRIJEMCE = { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' };

  test('obsluha zapíše předání a převzetí: poptávka je Odeslaná, účet je ukáže a podle nich se počítá odměna', async () => {
    const cislo = noveCislo();
    const x = await pripad({ stav: 'poslat_zakaznikovi', nabidka: PRIJEMCE, objednavka: { tracking_number: noveCislo() }, zasilka_cislo: cislo });
    const s = schranka();
    assert.deepEqual((await detail(x)).zasilka, { cislo, predano: null, doruceno: null }, 'číslo zapsané obsluhou, ne to s přízí');
    assert.deepEqual(await predano(x, s, den(-2), { videno: '' }), { ok: true, bezeZmeny: false });
    let d = await detail(x);
    assert.deepEqual([d.krok, d.zasilka, d.splatnost, await stav(x)],
      ['na-ceste', { cislo, predano: `${den(-2)}T12:00:00.000Z`, doruceno: null }, den(28), 'odeslana_zakaznikovi'], 'nejpozději 30 dnů od předání');
    const [prvni, posun] = await udalosti(x);
    assert.deepEqual([prvni.text, prvni.detail, prvni.created_by, posun.detail], [`Kus předaný dopravci ${ceskeDatum(den(-2))}, zapsala obsluha`,
      { akce: 'predano', pletarka_ids: [x.pl.id], dne: den(-2), zapsala_obsluha: true }, obsluha.id, { z: 'poslat_zakaznikovi', na: 'odeslana_zakaznikovi' }]);

    assert.equal((await prevzato(x, s, den(0), { videno: '' })).ok, true);
    d = await detail(x);
    assert.deepEqual([d.krok, d.zasilka.doruceno, d.splatnost], ['doruceno', NOW.toISOString(), den(14)], '14 dnů od převzetí');
    assert.equal((await doplnky(x)).at(-1).text, `Zákazník kus převzal ${ceskeDatum(den(0))}, zapsala obsluha`);
    assert.deepEqual(await prevzato(x, s, den(0), { videno: den(0) }), { ok: true, bezeZmeny: true });
    assert.equal((await prevzato(x, s, null, { videno: den(0) })).ok, true);
    d = await detail(x);
    assert.deepEqual([d.zasilka.doruceno, d.splatnost, await stav(x)], [null, den(28), 'odeslana_zakaznikovi'], 'zrušený zápis stav nevrací');
    assert.equal((await doplnky(x)).at(-1).text, 'Den převzetí kusu zákazníkem zrušený, zapsala obsluha');
    await predano(x, s, null);
    assert.deepEqual([(await osloveni(x)).predano_at, (await doplnky(x)).at(-1).text], [null, 'Den předání kusu zrušený, zapsala obsluha']);
    await bezUdaju(x, s);
  });

  test('den předání a převzetí: od výběru po dnešek; přesný čas od dopravce týž den nepřepíše a stará stránka neprojde', async () => {
    const s = schranka();
    const x = await pripad({ stav: 'odeslana_zakaznikovi' });
    for (const zapis of [predano, prevzato]) {
      for (const dne of [den(-14), den(1), '', undefined, '2026-02-30', 5]) assert.deepEqual(await zapis(x, s, dne), { chyba: 'neplatne' }, String(dne));
      assert.equal((await zapis(x, s, den(-13))).ok, true);
    }
    // Zrušená zakázka vrácená téže pletařce má výběr mladší než potvrzení.
    const vracena = await pripad({ stav: 'odeslana_zakaznikovi', rozhodnuto_at: cas(-1) });
    assert.deepEqual([(await predano(vracena, s, den(-11))).chyba, (await predano(vracena, s, den(-10))).ok], ['neplatne', true]);

    const odDopravce = await pripad({ stav: 'odeslana_zakaznikovi', predano_at: new Date(`${den(-3)}T06:15:00Z`) });
    assert.deepEqual(await predano(odDopravce, s, den(-3)), { ok: true, bezeZmeny: true });
    assert.equal((await osloveni(odDopravce)).predano_at.toISOString(), `${den(-3)}T06:15:00.000Z`);
    assert.deepEqual(await predano(odDopravce, s, null, { videno: '' }), { chyba: 'zmenila-se' }, 'stránka o předání nevěděla');
    assert.equal((await predano(odDopravce, s, den(-4), { videno: den(-3) })).ok, true);
    // Poptávka vrácená na Poslat zákazníkovi: zápis téhož dne ji zase přepne, čas dopravce zůstane.
    const zpatky = await pripad({ stav: 'poslat_zakaznikovi', predano_at: new Date(`${den(-3)}T06:15:00Z`) });
    assert.deepEqual(await predano(zpatky, s, den(-3)), { ok: true, bezeZmeny: false });
    assert.deepEqual([(await osloveni(zpatky)).predano_at.toISOString(), await stav(zpatky)], [`${den(-3)}T06:15:00.000Z`, 'odeslana_zakaznikovi']);
    for (const data of [{}, { stav: 'objednana' }, { stav: 'zrusena' }]) {
      const ne = await pripad(data);
      assert.deepEqual([await predano(ne, s, den(0)), await prevzato(ne, s, den(0)), (await udalosti(ne)).length], [{ chyba: 'zmenila-se' }, { chyba: 'zmenila-se' }, 0], JSON.stringify(data));
    }
    const jina = await pripad({ stav: 'poslat_zakaznikovi' });
    assert.deepEqual(await predano({ ...x, o: jina.o }, s, den(0)), { chyba: 'zmenila-se' });
  });

  test('předání a převzetí u skončené zakázky: zapíše se jen den; poptávka, pletařka, která ji má teď, ani pošta se nehne', async () => {
    const s = schranka();
    let volani = 0;
    const volby = { zpracuj: async () => { volani += 1; } };
    /** Zrušení jako v uložení poptávky: stav, historie a oslovení v jedné transakci. */
    const zrusit = (x) => sql.begin(async (tx) => {
      const z = await stav(x);
      await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${x.p.id}`;
      await zapisUdalost(tx, x.p.id, 'stav', 'Stav: zrušena', { z, na: 'zrusena' }, obsluha.id);
      await zrusitOsloveni(tx, x.p.id, { uzivatelId: obsluha.id });
    });
    const hotova = await pripad({ stav: 'hotova' });
    const predana = await pripad({ stav: 'odeslana_zakaznikovi' });
    await zrusit(predana);
    const [dostalaCislo, vymenena] = [await pripad(), await pripad()];
    for (const x of [dostalaCislo, vymenena]) assert.equal((await poslat(x, s)).vysledek, 'podano');
    await zrusit(dostalaCislo);
    // Zásilku někdo zrušil u dopravce, potom jde pletařka vyměnit.
    await sql`UPDATE shop_orders SET packet_status = 'cancelled' WHERE id = ${vymenena.order}`;
    assert.equal((await vymenitPletarku(sql, { poptavkaId: vymenena.p.id, osloveniId: vymenena.o, duvod: 'dohoda', ...s.volby })).ok, true);
    const nova = Number(await zk.oslov(vymenena.p, await zk.pletarka(shop), { cena_prace: 1500, termin: den(20), rozhodnuto_at: NOW }));
    s.odeslane.length = 0;

    for (const [popis, x, po] of [['hotová', hotova, 'hotova'], ['zrušená po předání', predana, 'zrusena'], ['zrušená s číslem', dostalaCislo, 'zrusena'], ['vyměněná', vymenena, 'objednana']]) {
      const drive = (await udalosti(x)).length;
      assert.deepEqual(await predano(x, s, den(-3), { videno: '', ...volby }), { ok: true, bezeZmeny: false }, popis);
      assert.deepEqual(await predano(x, s, den(-3), volby), { ok: true, bezeZmeny: true }, popis);
      assert.equal((await prevzato(x, s, den(-1), { videno: '', ...volby })).ok, true, popis);
      assert.deepEqual(await predano(x, s, den(-4), { videno: '', ...volby }), { chyba: 'zmenila-se' }, `${popis}: stará stránka`);
      assert.equal((await predano(x, s, den(-4), { videno: den(-3), ...volby })).ok, true, popis);
      assert.equal((await prevzato(x, s, null, { videno: den(-1), ...volby })).ok, true, popis);
      const { predano_at: kdy, doruceno_at: doruceno, stav: stavOsloveni } = await osloveni(x);
      assert.deepEqual([prazskeDatum(kdy), doruceno, stavOsloveni, await stav(x)], [den(-4), null, po === 'hotova' ? 'vybrana' : 'zrusena', po], popis);
      assert.deepEqual((await udalosti(x)).slice(drive).map((u) => [u.druh, u.detail.akce, u.detail.dne]),
        [['pletarky', 'predano', den(-3)], ['pletarky', 'prevzato', den(-1)], ['pletarky', 'predano', den(-4)], ['pletarky', 'prevzato', null]], popis);
      await bezUdaju(x, s);
    }
    assert.deepEqual([volani, s.odeslane.length], [0, 0], 'skončená zakázka nikam nepokračuje');
    assert.deepEqual([(await osloveni({ o: nova })).predano_at, (await osloveni({ o: nova })).stav], [null, 'vybrana'], 'zapsalo se té, která kus poslala');

    // U zrušené je v rozhodnuto_at den zrušení: bez potvrzení se počítá od její nabídky.
    const rozjeta = await pripad({ stav: 'odeslana_zakaznikovi', odpoved_at: cas(-13), potvrzeno_at: null, potvrzeni: null });
    await zrusit(rozjeta);
    assert.deepEqual([await predano(rozjeta, s, den(-14), volby), (await predano(rozjeta, s, den(-13), volby)).ok], [{ chyba: 'neplatne' }, true]);

    const bezCisla = await pripad();
    await zrusit(bezCisla);
    const drive = (await udalosti(bezCisla)).length;
    for (const zapis of [predano, prevzato]) assert.deepEqual(await zapis(bezCisla, s, den(0), volby), { chyba: 'zmenila-se' }, 'kus nepředala ani číslo nedostala');
    assert.equal((await udalosti(bezCisla)).length, drive);
    // Oslovení musí patřit k téhle poptávce.
    assert.deepEqual(await predano({ ...hotova, o: predana.o }, s, den(0), volby), { chyba: 'zmenila-se' });
  });

  test('po zápisu dne se hned zpracuje jen zakázka té objednávky a obsluha na to počká; beze změny a po chybě nic', async () => {
    const s = schranka();
    const volani = [];
    let dobehlo = 0;
    const zpracuj = async (_sql, { orderId, osloveniIds, now }) => {
      volani.push({ orderId, osloveniIds, now });
      await new Promise((res) => setTimeout(res, 20));
      dobehlo += 1;
    };
    const vBaliku = await pripad({ stav: 'poslat_zakaznikovi' });
    for (const [popis, x, zapis] of [['příze', await rozdelana(), prize], ['předání', vBaliku, predano], ['převzetí', vBaliku, prevzato]]) {
      volani.length = 0;
      dobehlo = 0;
      assert.equal((await zapis(x, s, den(0), { zpracuj })).ok, true, popis);
      assert.deepEqual([volani, dobehlo], [[{ orderId: x.order, osloveniIds: undefined, now: NOW }], 1], popis);
      assert.equal((await zapis(x, s, den(0), { zpracuj })).bezeZmeny, true, popis);
      assert.equal((await zapis(x, s, den(1), { zpracuj })).chyba, 'neplatne', popis);
      assert.equal(volani.length, 1, popis);
      // Když zakázku zpracovat nejde, zapsaný den platí dál a dožene to plánovač.
      assert.deepEqual([(await zapis(x, s, null, { zpracuj: async () => { throw new Error(`nejde ${x.pl.email}`); } })).ok, (await doplnky(x)).at(-1).detail.dne], [true, null], popis);
      await bezUdaju(x, s);
    }
  });

  test('převzetí před předáním neprojde ani u jednoho z obou dnů; týž den a smazání ano', async () => {
    const s = schranka();
    const x = await pripad({ stav: 'odeslana_zakaznikovi', predano_at: cas(-3) });
    assert.deepEqual(await prevzato(x, s, den(-4)), { chyba: 'poradi' });
    assert.deepEqual(await prevzato(x, s, den(-4), { videno: den(-1) }), { chyba: 'zmenila-se' }, 'stará stránka se dozví, že je stará');
    assert.deepEqual([(await osloveni(x)).doruceno_at, (await udalosti(x)).length], [null, 0]);
    assert.equal((await prevzato(x, s, den(-3))).ok, true);
    assert.deepEqual(await predano(x, s, den(-2)), { chyba: 'poradi' });
    assert.equal((await predano(x, s, null)).ok, true);
    assert.equal((await predano(x, s, den(-3))).ok, true);
    // Převzetí od dopravce může patřit dřívějšímu balíku objednávky: zápisu nebrání.
    const driv = await pripad({ stav: 'odeslana_zakaznikovi', objednavka: { doruceno_at: cas(-5) } });
    assert.equal((await predano(driv, s, den(-1))).ok, true);
  });
});
