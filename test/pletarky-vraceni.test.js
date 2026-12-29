// Vrácení výběru, výměna pletařky, návrat zrušené zakázky a příze zpátky
// (src/pletarky-vraceni.js) a výběr, který jim předchází (vybratPletarku
// v src/pletarky-zakazky.js).
//
// Bez databáze:
//   • co karta u vybrané nabídne, před čím varuje a co tomu brání.
//
// Nad databází:
//   • výběr: živnost u oslovení, zakázka na míru, lhůta profilu a e-mail
//     o výběru vždycky dřív než závazné potvrzení;
//   • vrácení: ostatní se otevřou dřív, než se změní vybraná, a podle toho, jak
//     odpověděly; překážky v pořadí; komu se napíše;
//   • výměna: smlouva u původní zůstane, poptávka je zpátky na Objednaná a jinou
//     jde vybrat hned; co původní řekne e-mail;
//   • návrat téže pletařce se závazným potvrzením i bez něj; příze zpátky;
//   • co pletařka k zakázce zapsala a vyfotila: se smlouvou zůstane, mezi
//     nabídkami začíná znovu;
//   • souběhy: výběr × vrácení, výběr × souhlas, vrácení × Nespolupracuje, výměna
//     × zrušení poptávky, výměna × odesílané potvrzení, výměna × návrat, štítek
//     × vrácení i výměna, výběr jiné × návrat, dvojklik.
//
// Čas je skutečný: den rozhodnutí píše databáze. Odesílatel, push, ARES
// i Zásilkovna jsou podstrčené, nic neodchází. Plánovač testovacího serveru drží
// zarážka jako v test/pletarky-postup.test.js. Jen smyšlené údaje na doméně
// pletarky-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-vraceni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import { fotkyKTestu } from './pomocnici/fotky-kusu.js';
import {
  DUVODY_VRACENI, DUVODY_VYMENY, PREKAZKY_VYBERU, lzeVratitZakazku, moznostiVyberu, prizeJeZpatky, vratitVyber, vratitZakazku, vymenitPletarku,
} from '../src/pletarky-vraceni.js';
import { cekaSeNaPrizi, nactiZakazky, narokNaOdmenu, zpracujZakazky } from '../src/pletarky-postup.js';
import { prodlouzitNabidku, ulozSouhlas } from '../src/pletarky-smlouva.js';
import { poZruseniPoptavky, vybratPletarku, zakazkaDetailProApi, zrusitOsloveni } from '../src/pletarky-zakazky.js';
import { znackaProPletarky } from '../src/pletarky-rozeslani.js';
import { nastavStav, pletarkaProEshop, registrujUcetEshopu, zalozPletarku } from '../src/pletarky.js';
import { udajeStitkuZFormulare, vytvorStitek } from '../src/stitky-pletarek.js';
import { pridejMesice, zalozPoptavku, zapisUdalost } from '../src/poptavky.js';
import { zapomenOvereni } from '../src/ares.js';
import { zpravaPletarce } from '../src/email.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;

const NOW = new Date();
const DNES = prazskeDatum(NOW);
const den = (n) => pridejDny(DNES, n);
const kdy = (n) => new Date(NOW.getTime() + n * 86_400_000);

const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';
const PODMINKY = 'https://www.pletarky-test.cz/podminky-pletarky';
const ZNENI = den(-60);
const CISLO_ZASILKY = 'Z1234567890';
const ICO = '27082440';

// ── Co karta nabídne ───────────────────────────────────────────

/** Řádek nactiZakazky(), jen co o výběru rozhoduje: vybraná u poptávky, na které ještě nic nestojí. */
const zakazka = (data = {}) => ({
  stav_poptavky: 'nova', stav: 'vybrana', pletarka_id: 'p1', cena_prace: 1500, termin: den(40), potvrzeni: null, potvrzeno_at: null, zmeny: [],
  prize_prijata_dne: null, upleteno_at: null, doplnit_text: '', zasilka_cislo: '', predano_at: null, doruceno_at: null, duvod_zruseni: '',
  rozhodnuto_at: kdy(-4), zpravy: [], odmena: null, pletarka_stav: 'spolupracuje', profil_smazan_at: null,
  nabidka_id: null, na_miru: null, doruceni: null, prijemce_pletarka_id: null, nabidka_odeslana: false,
  order_id: null, tracking_number: null, packet_status: null, podani_kod: null, podani_at: null, ma_stitek: false, stitek_poptavky: false,
  ...data,
});
const POTVRZENA = Object.freeze({ potvrzeno_at: kdy(-1), potvrzeni: { cena: 1500, termin: den(40), prizeDo: den(9) } });
const OBJEDNANA = Object.freeze({ stav_poptavky: 'objednana', nabidka_id: 'n1', na_miru: true, doruceni: 'zakaznik', order_id: 'o1' });
/** Číslo zásilky pro zákazníka už jí odešlo. */
const S_CISLEM = Object.freeze({ zpravy: [{ druh: 'kod', odeslano_at: kdy(-1), pokus_at: kdy(-1), chyba: '' }] });

describe('co jde s výběrem', () => {
  const moznosti = (data) => moznostiVyberu(zakazka(data), { now: NOW });
  const co = (data) => moznosti(data).akce;

  test('výběr jde vrátit, dokud na něm nic nestojí; potom už jen pletařku vyměnit', () => {
    assert.deepEqual(moznosti({}), {
      akce: 'vratit', duvody: { omyl: 'Vybrali jsme ji omylem', 'vzala-zpet': 'Nabídku vzala zpět' }, varovani: [], varovaniDuvodu: {},
    });
    for (const stav of ['domlouva_se', 'nabidka_odeslana', 'objednana']) assert.equal(co({ stav_poptavky: stav }), 'vratit', stav);
    for (const [popis, data] of Object.entries({
      objednávka: { order_id: 'o1' }, 'schválená nabídka': { nabidka_id: 'n1' }, 'odeslaná příze': { stav_poptavky: 'prize_odeslana' },
      'hotový kus': { stav_poptavky: 'poslat_zakaznikovi' }, štítek: { stitek_poptavky: true }, 'závazné potvrzení': POTVRZENA,
      'zákazník kus převzal': { doruceno_at: kdy(-1) }, odměna: { odmena: { id: 1 } },
    })) assert.equal(co(data), 'vymenit', popis);
    assert.equal(co({ predano_at: kdy(-1) }), null, 'předaný kus nejde vrátit ani vyměnit');
  });

  test('výměna má důvod ze seznamu; vzít nabídku zpět jde jen do závazného potvrzení', () => {
    const { 'vzala-zpet': vzala, ...ostatni } = DUVODY_VYMENY;
    assert.deepEqual(ostatni, { vratila: 'Zakázku vrátila', neozyva: 'Neozývá se', dohoda: 'Ukončili jsme to po dohodě', chyba: 'Naše chyba' });
    assert.deepEqual(moznosti(OBJEDNANA).duvody, { ...ostatni, 'vzala-zpet': 'Nabídku vzala zpět' });
    assert.equal(vzala, 'Nabídku vzala zpět');
    assert.deepEqual(moznosti({ ...OBJEDNANA, ...POTVRZENA }).duvody, ostatni);
  });

  test('nejde ani jedno: uzavřená poptávka, jiná než vybraná a kus, který už jede k zákazníkovi', () => {
    const NIC = { akce: null, duvody: {}, varovani: [], varovaniDuvodu: {} };
    for (const stav of ['hotova', 'zrusena']) assert.deepEqual(moznosti({ ...OBJEDNANA, stav_poptavky: stav }), NIC, stav);
    for (const stav of ['odeslano', 'chyba', 'nabidla', 'odmitla', 'nevybrana', 'zrusena']) assert.deepEqual(moznosti({ ...OBJEDNANA, stav }), NIC, stav);

    const sCislem = { ...OBJEDNANA, tracking_number: CISLO_ZASILKY };
    const { proc, ...bezVety } = moznosti(sCislem);
    assert.deepEqual(bezVety, NIC);
    assert.match(proc, /^Pletařku teď nejde vyměnit .+ Napřed zásilku zrušte v Zásilkovně/, 'řekne, jak z toho ven');
    assert.deepEqual(moznosti({ ...sCislem, packet_status: 'departed', cislo_rucne: true }), NIC, 'balík na cestě už zrušit nejde');
    assert.equal(co({ ...sCislem, packet_status: 'cancelled' }), 'vymenit', 'zrušená zásilka nikam nejede');
    const podava = (min) => ({ ...OBJEDNANA, podani_kod: 'bez-odpovedi', podani_at: new Date(NOW.getTime() - min * 60_000) });
    assert.equal(co(podava(1)), null, 'balík se právě podává');
    assert.equal(co(podava(60)), 'vymenit', 'podání už nikdo nečeká');
    // V tomhle balíku hotový kus není: jde v něm příze pletařce, nebo odešel ještě před výběrem.
    assert.equal(co({ ...sCislem, doruceni: 'prijemce', prijemce_pletarka_id: 'p1' }), 'vymenit');
    assert.equal(co({ ...podava(1), doruceni: 'prijemce' }), 'vymenit');
    assert.equal(co({ ...sCislem, na_miru: false }), 'vymenit');
    assert.equal(co({ ...sCislem, packet_status: 'departed' }), 'vymenit', 'balík odešel před upletením, hotový kus v něm není');
    assert.equal(co({ ...sCislem, packet_status: 'departed', cislo_rucne: true }), null, 'číslo zapsané ručně patří hotovému kusu');

    for (const data of [{ stav_poptavky: 'odeslana_zakaznikovi' }, { predano_at: kdy(-1) }, { zasilka_cislo: CISLO_ZASILKY }]) {
      assert.deepEqual(moznosti({ ...OBJEDNANA, ...data }), NIC, JSON.stringify(data));
    }
    assert.equal(co({ ...OBJEDNANA, zasilka_cislo: ' ' }), 'vymenit', 'prázdné číslo není zásilka');
    assert.equal(co({ ...OBJEDNANA, stav_poptavky: 'poslat_zakaznikovi' }), 'vymenit', 'hotový kus bez čísla má pořád u sebe');
  });

  test('varování: nabídka u zákazníka, štítek, odeslaná příze a balík na jméno původní', () => {
    const varovani = (data) => moznosti(data).varovani;
    assert.deepEqual(varovani({ nabidka_odeslana: true }), ['Nabídku má zákazník u sebe. Vyberte jinou pletařku dřív, než ji schválí.']);
    assert.equal(co({ nabidka_odeslana: true }), 'vratit', 'neblokuje');
    assert.deepEqual(varovani(OBJEDNANA), []);

    const stitek = 'K zakázce má vydaný štítek Zásilkovny. Jestli jste balík ještě nepodali, napřed štítek zrušte na kartě pletařky.';
    const prize = 'Příze už k ní odešla. V e-mailu ji požádáme, ať ji pošle zpět.';
    const naJmeno = 'Balík s přízí je na jméno původní pletařky, přízi nové pošlete sami.';
    assert.deepEqual(varovani({ ...OBJEDNANA, ma_stitek: true, stitek_poptavky: true }), [stitek]);
    assert.deepEqual(varovani({ ...OBJEDNANA, stitek_poptavky: true }), [], 'štítek má jiná pletařka');
    assert.deepEqual(varovani({ ...OBJEDNANA, ma_stitek: true, stitek_poptavky: true, stav_poptavky: 'prize_odeslana' }), [prize], 'příze už jela, štítek se rušit nemá');
    assert.deepEqual(varovani({ ...OBJEDNANA, prize_prijata_dne: den(-1) }), [prize]);
    assert.deepEqual(varovani({ ...OBJEDNANA, doruceni: 'prijemce', prijemce_pletarka_id: 'p1' }), [naJmeno]);
    assert.deepEqual(varovani({ ...OBJEDNANA, doruceni: 'prijemce', prijemce_pletarka_id: 'p1', tracking_number: CISLO_ZASILKY }), [prize, naJmeno]);
    const kus = 'Kus už má upletený. V e-mailu ji požádáme, ať ho i se zbytkem příze pošle nám.';
    assert.deepEqual(varovani({ ...OBJEDNANA, stav_poptavky: 'prize_odeslana', upleteno_at: kdy(-1) }), [kus]);
    assert.deepEqual(varovani({ ...OBJEDNANA, stav_poptavky: 'poslat_zakaznikovi', ...S_CISLEM }), [kus], 'číslo zásilky dostane jen za hotový kus');
    assert.deepEqual(varovani({ ...OBJEDNANA, stav_poptavky: 'prize_odeslana', ...S_CISLEM, doplnit_text: 'Chybí foto.' }), [prize], 'vrácený k doplnění hotový není');
    assert.deepEqual(varovani({ ...OBJEDNANA, stav_poptavky: 'poslat_zakaznikovi', ma_stitek: true, stitek_poptavky: true, doruceno_at: kdy(-1) }), [], 'kus má zákazník, nic po ní nechceme');
  });

  test('se závazným potvrzením řekne, co e-mail slíbí o odměně, a u té, která se neozývá, od kdy jde odstoupit podle platného termínu', () => {
    const duvodu = (data) => moznosti({ ...OBJEDNANA, ...POTVRZENA, ...data }).varovaniDuvodu;
    const smlouva = (termin) => ({ potvrzeni: { cena: 1500, termin, prizeDo: den(-30) } });
    const slibime = 'V e-mailu jí slíbíme část odměny podle toho, kolik má hotové, za dokončený kus celou.';
    const domluva = 'V e-mailu bude, že odměna za hotovou část platí podle vaší domluvy. Domluvte se s ní dřív, než to potvrdíte.';
    const vzdy = { vratila: domluva, dohoda: domluva, chyba: slibime };
    const cekame = (n) => ({ ...vzdy, neozyva: `Podle podmínek můžete odstoupit až od ${ceskeDatum(den(n))}. ${slibime}` });
    assert.deepEqual(duvodu({}), cekame(55));
    assert.deepEqual(duvodu(smlouva(den(-14))), cekame(1), 'poslední den čekání');
    assert.deepEqual(duvodu(smlouva(den(-15))), vzdy, 'od dneška smíme a odměnu e-mail neslíbí');
    assert.deepEqual(duvodu({ ...smlouva(den(-15)), zmeny: [{ cena: 1500, termin: den(-10) }] }), cekame(5), 'rozhoduje domluvený termín');
    assert.deepEqual(duvodu({ potvrzeno_at: null, potvrzeni: null }), {}, 'bez potvrzení smlouva není');

    const celou = 'Kus už má upletený, v e-mailu jí slíbíme celou odměnu.';
    const upleteno = { upleteno_at: kdy(-1) };
    assert.deepEqual(duvodu(upleteno), {
      vratila: domluva, dohoda: domluva, chyba: celou, neozyva: `Podle podmínek můžete odstoupit až od ${ceskeDatum(den(55))}. ${celou}`,
    });
    assert.deepEqual(duvodu({ ...upleteno, ...smlouva(den(-15)) }), { vratila: domluva, dohoda: domluva, chyba: celou }, 'po odstoupení e-mail nic neslíbí');

    // S číslem zásilky nebo převzatým kusem je odměna celá při každém důvodu, i po lhůtě a bez potvrzení.
    const vsude = { vratila: celou, neozyva: celou, dohoda: celou, chyba: celou };
    assert.deepEqual(duvodu({ ...S_CISLEM, ...smlouva(den(-15)) }), vsude);
    assert.deepEqual(duvodu(S_CISLEM), { ...vsude, neozyva: `Podle podmínek můžete odstoupit až od ${ceskeDatum(den(55))}. ${celou}` });
    assert.deepEqual(duvodu({ ...S_CISLEM, doplnit_text: 'Chybí foto.' }), cekame(55), 'vrácený k doplnění hotový není');
    assert.deepEqual(duvodu({ potvrzeno_at: null, potvrzeni: null, doruceno_at: kdy(-1) }), { ...vsude, 'vzala-zpet': celou });
    assert.deepEqual(duvodu({ doruceno_at: kdy(-1), odmena: { id: 1 } }), {}, 'o odměně už je rozhodnuto');
  });

  test('zrušenou zakázku jde vrátit téže pletařce, dokud ji nemá jiná', () => {
    const lze = (data, maVybranou = false) => lzeVratitZakazku(zakazka({ stav: 'zrusena', ...data }), maVybranou);
    assert.equal(lze({}), true);
    assert.equal(lze(POTVRZENA), true);
    assert.equal(lze({}, true), false, 'zakázku má jiná');
    for (const stav of ['hotova', 'zrusena']) assert.equal(lze({ stav_poptavky: stav }), false, stav);
    for (const stav of ['odeslano', 'chyba', 'nabidla', 'odmitla', 'vybrana', 'nevybrana']) assert.equal(lze({ stav }), false, stav);
    assert.equal(lze({ cena_prace: null, termin: null }), false, 'nic nenabídla');
    const BEZ_ODMENY = { odmena: { id: 1, stav: 'neni' } };
    for (const [popis, data] of Object.entries({ předala: { predano_at: kdy(-1) }, 'zákazník převzal': { doruceno_at: kdy(-1) }, 'bez odměny': BEZ_ODMENY })) {
      assert.deepEqual([lze(data), lze({ ...data, ...POTVRZENA })], [false, true], `${popis}: jen se smlouvou`);
    }
    const SCHVALENA = { odmena: { id: 1, stav: 'schvalena' } };
    assert.deepEqual([lze(SCHVALENA), lze({ ...SCHVALENA, ...POTVRZENA })], [false, false], 'schválená odměna: ani se smlouvou');
    // Smlouvu dokončí i ta, která už nespolupracuje. Nabídku od ní nepřijmeme.
    assert.equal(lze({ pletarka_stav: 'nespolupracuje' }), false);
    assert.equal(lze({ pletarka_stav: 'nespolupracuje', ...POTVRZENA }), true);
    assert.equal(lze({ profil_smazan_at: kdy(-1), ...POTVRZENA }), false, 'účet už nemá');
  });

  test('texty pro kartu bez dlouhé pomlčky, každý důvod vrácení i výměny má svůj', () => {
    const texty = [...Object.values(PREKAZKY_VYBERU), ...Object.values(DUVODY_VRACENI), ...Object.values(DUVODY_VYMENY)];
    for (const t of texty) assert.ok(t && !t.includes('\u2014'), t);
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('výběr, vrácení a výměna nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ZAKAZNIK = Object.freeze({ jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '+420 777 123 456', firma: '', ico: '' });
  const MERINO = Object.freeze({ sku: 'VL-MERINO', nazev: 'Merino šedá 100 g', pocet: 6 });
  const PRACE = Object.freeze({ sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1 });
  const VYBRANO = kdy(-4);
  const BEZ_ODPOVEDI = Object.freeze({ stav: 'odeslano', cena_prace: null, termin: null, odpoved_at: null, podminky_verze: null });
  const ZAPLACENA = Object.freeze({ poptavka: { stav: 'objednana' }, nabidka: { zaplaceno_at: kdy(-1) }, objednavka: {} });
  const emaily = [];
  const shopIds = [];
  const uzivatele = [];
  const shop = {};
  let sql;
  let fotky;
  let obsluha;
  let poradi = 0;
  let zarazka;

  async function eshop(klic, { kroky = true } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-vrac-${klic}-${r}`}, ${`Test Vrácení ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${`Dílna ${r}`}, ${`dilna-${r}@pletarky-test.cz`}, ${`obchod-${r}@pletarky-test.cz`})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_odkaz, podminky_odkaz) VALUES (${s.id}, ${kroky}, ${ODKAZ}, ${PODMINKY})`;
    shop[klic] = s;
  }

  /** Nová spolupracující pletařka bez IČO, výchozí se souhlasem před 20 dny: { id, email, prijmeni }. */
  async function pletarka({ s = shop.b, souhlas = true, prijmeni = 'Smyšlená', ...profil } = {}) {
    const email = `vrac-${r}-${++poradi}@pletarky-test.cz`;
    emaily.push(email);
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno: 'Drahomíra', prijmeni, telefon: '+420 608 000 111' });
      return zalozPletarku(tx, { contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', emailOverenAt: kdy(-60), registrovanaAt: kdy(-60), smazatPo: den(30), profil });
    });
    if (souhlas) {
      await sql`
        INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi, prohlaseni)
        VALUES (${p.id}, ${ZNENI}, ${kdy(-20)}, 'ucet', TRUE, TRUE)`;
    }
    return { ...p, email, prijmeni };
  }

  const poptavka = (s = shop.b) => zalozPoptavku(sql, {
    shopId: s.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: kdy(-7), predlohaPletarkam: false,
    typ: 'Upletení', nazev: `Svetr: ${ZAKAZNIK.jmeno}`, ...ZAKAZNIK, zprava: '', udaje: [{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }], polozky: [],
  }, { prilohy: [] });

  /** Oslovení přímo v tabulce, výchozí nabídka 1 500 Kč na termín za 40 dnů, která platí ještě 25 dnů. Vrací id. */
  async function osloveni(p, pl, sloupce = {}) {
    const [o] = await sql`
      INSERT INTO poptavky_pletarky ${sql({
        poptavka_id: p.id, pletarka_id: pl.id, stav: 'nabidla', cena_prace: 1500, termin: den(40),
        odeslano_at: kdy(-6), odpoved_at: kdy(-5), podminky_verze: ZNENI, ...sloupce,
      })} RETURNING id`;
    return Number(o.id);
  }

  /** Další pletařka u téže poptávky: { pl, o }. */
  const dalsi = async (p, sloupce = {}, profil = {}) => {
    const pl = await pletarka({ s: p.s, ...profil });
    return { pl, o: await osloveni(p, pl, sloupce) };
  };
  /** Ta, kterou výběr uzavřel spolu s vybranou z pripad(). */
  const nevybrana = (p, sloupce = {}, profil = {}) => dalsi(p, { stav: 'nevybrana', rozhodnuto_at: VYBRANO, ...sloupce }, profil);

  /**
   * Poptávka s vybranou pletařkou. `nabidka` a `objednavka` = sloupce schválené
   * nabídky na míru a objednávky ({} = výchozí, null = nejsou), `poptavka`
   * sloupce poptávky, `profil` pletařky, zbytek sloupce oslovení. Vrací { p, pl, o, n, order }.
   */
  async function pripad({ s = shop.b, profil = {}, poptavka: q = {}, nabidka = null, objednavka = null, ...sloupce } = {}) {
    const p = { ...await poptavka(s), s };
    const pl = await pletarka({ s, ...profil });
    await sql`UPDATE poptavky SET ${sql({ stav: 'domlouva_se', zhotovitel: `Drahomíra ${pl.prijmeni}`, ...q })} WHERE id = ${p.id}`;
    const c = `${r}-${++poradi}`;
    const [order, n] = [objednavka && `vrac-o-${c}`, nabidka && `vrac-n-${c}`];
    if (order) {
      await sql`INSERT INTO shop_orders ${sql({
        id: order, shop_id: s.id, order_number: `V${c}`, status: 'Přijata', payment_method: 'Bankovní převod', email: ZAKAZNIK.email, total_price: 4600, ...objednavka,
      })}`;
    }
    if (n) {
      await sql`INSERT INTO nabidky ${sql({
        id: n, cislo: `N${c}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: order, na_miru: true, rozhodnuto_at: kdy(-2), ...nabidka,
      })}`;
      await sql`INSERT INTO nabidky_polozky ${sql([MERINO, PRACE].map((x, i) => ({ nabidka_id: n, poradi: i, ...x })))}`;
    }
    return { p, pl, o: await osloveni(p, pl, { stav: 'vybrana', rozhodnuto_at: VYBRANO, ...sloupce }), n, order };
  }
  /** Snímek smlouvy, výchozí se zněním podmínek, kterým se řídí. */
  const snimek = (data = {}) => sql.json({
    cislo: 'POP26-0042', objednavka: '2600123', cena: 1500, termin: den(40), prize: 'Merino šedá 100 g × 6', prizeDo: den(6),
    zadani: { cislo: 'POP26-0042', coUplest: 'Svetr', velikost: '', poznamka: '' }, doplneni: [], predlohy: { pocet: 0, otisky: [] },
    verze: ZNENI, podminkyOdkaz: `${PODMINKY}/${ZNENI}`, pletarkaPlatceDph: false, kdo: null, ...data,
  });
  /** Zaplacená zakázka se závazným potvrzením. */
  const potvrzena = ({ smlouva = {}, ...data } = {}) => pripad({ ...ZAPLACENA, potvrzeni: snimek(smlouva), potvrzeno_at: kdy(-1), ...data });

  const radek = async (o) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${o}`)[0];
  /** Co o oslovení rozhoduje: stav, cena, termín, platnost, jestli je rozhodnuto a důvod zrušení. */
  const stav = async (o) => {
    const x = await radek(o);
    return [x.stav, x.cena_prace, jenDatum(x.termin), jenDatum(x.plati_do), x.rozhodnuto_at !== null, x.duvod_zruseni];
  };
  const stavy = async (...oo) => (await sql`SELECT id, stav FROM poptavky_pletarky WHERE id = ANY(${oo})`)
    .sort((a, b) => oo.indexOf(Number(a.id)) - oo.indexOf(Number(b.id))).map((x) => x.stav);
  const zaznam = async (p) => (await sql`SELECT stav, zhotovitel, modified_by FROM poptavky WHERE id = ${p.id}`)[0];
  const udalosti = async (p, druh = 'pletarky') => (await sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = ${druh} ORDER BY id`).map((u) => [u.text, u.detail, u.created_by]);
  const zprava = (o, druh, data = {}) => sql`
    INSERT INTO pletarky_zpravy ${sql({ osloveni_id: o, druh, klic: 'x', pokusu: 1, pokus_at: kdy(-1), data: sql.json({ cena: 1500 }), ...data })}`;
  const zpravy = async (o) => (await sql`SELECT druh FROM pletarky_zpravy WHERE osloveni_id = ${o} ORDER BY id`).map((x) => x.druh);
  /** Odměna, která u zakázky platí. */
  const odmena = (z) => sql`
    INSERT INTO pletarky_odmeny (shop_id, contact_id, pletarka_id, osloveni_id, poptavka_id, stav, druh, castka, k_vyplate)
    SELECT shop_id, contact_id, id, ${z.o}, ${z.p.id}, 'schvalena', 'drive', 1500, 1500 FROM pletarky WHERE id = ${z.pl.id}`;

  /** Fotky zakázky: má je databáze i disk? Každá dvojice [řádek, soubor]. */
  const kdeJsou = (ff) => Promise.all(ff.map(async (f) => [await fotky.vDatabazi(f), fotky.naDisku(f)]));
  const stitek = async (p, pl, sloupce = {}) => (await sql`
    INSERT INTO pletarky_stitky ${sql({
      pletarka_id: pl.id, shop_id: p.s.id, poptavka_id: p.id, klic: crypto.randomUUID(), odesilatel: 'pletarky-test.cz', stav: 'vytvorena',
      jmeno: 'Drahomíra', prijmeni: 'Smyšlená', email: pl.email, misto_id: '12345', misto_nazev: 'Praha 7, Dělnická 1', hodnota: 1250, hmotnost: 1,
      packet_id: String(++poradi), ...sloupce,
    })} RETURNING id`)[0].id;
  /** Celá poptávka tak, jak ji akce, která neprošla, musí nechat. */
  const otisk = async (p) => [
    await sql`SELECT stav, zhotovitel, modified_at FROM poptavky WHERE id = ${p.id}`,
    await sql`SELECT * FROM poptavky_pletarky WHERE poptavka_id = ${p.id} ORDER BY id`,
    await sql`SELECT id, druh FROM poptavky_udalosti WHERE poptavka_id = ${p.id} ORDER BY id`,
    await sql`SELECT z.id FROM pletarky_zpravy z JOIN poptavky_pletarky o ON o.id = z.osloveni_id WHERE o.poptavka_id = ${p.id} ORDER BY z.id`,
  ].map((x) => [...x]);

  /** Podstrčený odesílatel, push a log. `pred` běží místo odeslání a smí vyhodit. */
  function schranka({ pred = async () => {} } = {}) {
    const odeslane = [];
    const zapsano = [];
    const pauzy = [];
    const zapis = (uroven) => (...x) => zapsano.push([uroven, ...x]);
    return {
      odeslane, zapsano, pauzy,
      volby: {
        now: NOW, uzivatelId: obsluha,
        posli: async (z) => {
          const parametry = zpravaPletarce(z);
          await pred(parametry, odeslane.length + 1);
          odeslane.push(parametry);
          return { id: 'test' };
        },
        log: { info: zapis('info'), warn: zapis('warn'), error: zapis('error') },
        cekej: async (ms) => { pauzy.push([odeslane.length, ms]); },
      },
    };
  }
  const push = async () => {};
  const vyber = (z, s, volby = {}, spojeni = sql) => vybratPletarku(spojeni, { poptavkaId: z.p?.id ?? null, osloveniId: z.o, ...s.volby, push, ...volby });
  const vrat = (z, duvod, s = schranka(), volby = {}, spojeni = sql) => vratitVyber(spojeni, { poptavkaId: z.p.id, osloveniId: z.o, duvod, ...s.volby, ...volby });
  const vymen = (z, duvod, s = schranka(), volby = {}, spojeni = sql) => vymenitPletarku(spojeni, { poptavkaId: z.p.id, osloveniId: z.o, duvod, ...s.volby, ...volby });
  const navrat = (z, s = schranka(), volby = {}, spojeni = sql) => vratitZakazku(spojeni, { poptavkaId: z.p.id, osloveniId: z.o, ...s.volby, ...volby });
  const konflikt = (duvod) => ({ chyba: 'konflikt', duvod });

  /** Kdo co dostal: „příjmení: předmět bez zakázky“. */
  const dostaly = (s, ...lide) => s.odeslane.map((e) => `${lide.find((pl) => pl.email === e.to)?.prijmeni ?? '?'}: ${e.subject.split(':')[0]}`);
  /** Text e-mailu bez značek, jak ho pletařka přečte. */
  const text = (e) => e.html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|\u00A0/g, ' ').replace(/\s+/g, ' ').replace(/ ([.,:?!)])/g, '$1').replace(/\( /g, '(');
  const mail = (s, i = 0) => text(s.odeslane[i]);

  /** V tom, co zůstane zapsané, není nic, podle čeho se dá někdo najít. */
  function bezOsob(coVse, popis) {
    const t = JSON.stringify(coVse);
    for (const udaj of ['Drahomíra', 'Smyšlen', '608 000 111', '@pletarky-test.cz', 'Nováková', '777 123 456']) assert.ok(!t.includes(udaj), `${popis}: obsahuje ${udaj}`);
  }
  /** Pletařka se z e-mailu nedozví, kdo je zákazník. */
  function bezZakaznika(s) {
    for (const e of s.odeslane) for (const udaj of ['Nováková', ZAKAZNIK.email, '777 123 456']) assert.ok(!`${e.subject}${e.html}`.includes(udaj), `${e.subject}: ${udaj}`);
  }

  const zamekPoptavky = (p) => (tx) => tx`SELECT id FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
  /** Zrušení poptávky jako v uložení záznamu: stav, historie a oslovení v jedné transakci. */
  const zrusPoptavku = (p, spojeni = sql) => spojeni.begin(async (tx) => {
    const [{ stav: z }] = await tx`SELECT stav FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
    await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
    await zapisUdalost(tx, p.id, 'stav', 'Stav: zrušena', { z, na: 'zrusena' }, obsluha);
    return zrusitOsloveni(tx, p.id, { uzivatelId: obsluha });
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    fotky = fotkyKTestu(sql);
    await eshop('b');
    await eshop('bezKroku', { kroky: false });
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin, first_name, last_name)
      VALUES (${`vrac-obsluha-${r}@pletarky-test.cz`}, 'x', TRUE, FALSE, 'Olga', 'Obsluhová') RETURNING id`;
    uzivatele.push(u.id);
    obsluha = u.id;
    const nejstarsi = await pripad({ ...ZAPLACENA, poptavka: { stav: 'objednana', created_at: new Date(0) } });
    zarazka = await drzet(zamekPoptavky(nejstarsi.p));
  });

  after(async () => {
    if (!sql) return;
    await zarazka?.konec();
    await fotky.uklid();
    const zakazky = await sql`SELECT o.id, q.id AS poptavka_id FROM poptavky q LEFT JOIN poptavky_pletarky o ON o.poptavka_id = q.id WHERE q.shop_id = ANY(${shopIds})`;
    await sql`
      DELETE FROM notification_log
       WHERE event_type = 'pletarky_zakazka'
         AND split_part(event_key, ':', 2) = ANY(${zakazky.flatMap((x) => [String(x.id), x.poptavka_id])})`;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM pletarky_stitky WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM shop_orders WHERE shop_id = ANY(${shopIds})`;
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
    await closeAll();
  });

  // ── Výběr ────────────────────────────────────────────────────

  test('výběr uloží k oslovení živnost podle ARES; ptá se dřív, než poptávku zamkne, a výpadek ho nezastaví', async () => {
    const zivnost = async (profil, fetchImpl, now = NOW) => {
      const z = await pripad({ stav: 'nabidla', rozhodnuto_at: null, profil });
      const s = schranka();
      assert.equal((await vyber(z, s, { now, fetchImpl: (url) => fetchImpl(url, z.p) })).ok, true);
      return (await radek(z.o)).zivnost;
    };
    let dotazu = 0;
    const plati = async (_url, p) => {
      dotazu += 1;
      // Zamčenou poptávku by NOWAIT nepustil a z ARES by bylo „nezjištěno“.
      await sql`SELECT 1 FROM poptavky WHERE id = ${p.id} FOR UPDATE NOWAIT`;
      return Response.json({ zaznamy: [{ zivnosti: [{ druhZivnosti: 'L', predmetPodnikani: 'Výroba, obchod a služby', datumVzniku: '2020-01-01' }] }] });
    };
    zapomenOvereni();
    assert.deepEqual(await zivnost({ ico: ICO }, plati), { ico: ICO, stav: 'plati', zjisteno: DNES });
    assert.equal(dotazu, 1);
    assert.equal(await zivnost({}, plati), null, 'bez IČO není co ověřit');
    assert.equal(dotazu, 1);
    zapomenOvereni();
    assert.equal((await zivnost({ ico: ICO }, plati, kdy(3))).zjisteno, den(3), 'den, kdy se ptal');
    zapomenOvereni();
    assert.deepEqual(await zivnost({ ico: ICO }, async () => { throw new TypeError('fetch failed'); }), { ico: ICO, stav: 'nezjisteno', zjisteno: DNES });
    zapomenOvereni();
  });

  test('schválená nabídka je po výběru zakázka na míru, jen když její balík ještě nemá číslo; jiná nabídka se nemění', async () => {
    const naMiru = async ({ nabidka = {}, objednavka = {}, podani = null, s = shop.b }) => {
      const z = await pripad({ s, nabidka: { na_miru: false, ...nabidka }, objednavka, stav: 'nabidla', rozhodnuto_at: null });
      if (podani !== null) {
        await sql`INSERT INTO podani_baliku ${sql({
          order_id: z.order, pokusu: 1, kod: 'bez-odpovedi', posledni_pokus_at: new Date(NOW.getTime() - podani * 60_000), zdroj: 'automat',
        })}`;
      }
      assert.equal((await vyber(z, schranka())).ok, true);
      return (await sql`SELECT na_miru FROM nabidky WHERE id = ${z.n}`)[0].na_miru;
    };
    assert.equal(await naMiru({}), true, 'objednávka bez čísla zásilky');
    assert.equal(await naMiru({ objednavka: null }), true, 'schválená bez objednávky');
    assert.equal(await naMiru({ objednavka: { tracking_number: CISLO_ZASILKY } }), false, 'balík odešel dřív, hotový kus v něm není');
    assert.equal(await naMiru({ objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'cancelled' } }), true, 'zrušená zásilka se podá znovu');
    assert.equal(await naMiru({ podani: 1 }), false, 'balík se právě podává');
    assert.equal(await naMiru({ podani: 60 }), true);
    assert.equal(await naMiru({ nabidka: { stav: 'odeslana', rozhodnuto_at: null }, objednavka: null }), false, 'neschválená se určí až schválením');
    assert.equal(await naMiru({ s: shop.bezKroku }), false, 'e-shop bez výrobních kroků zakázky na míru nemá');

    const neproslo = await pripad({ nabidka: { na_miru: false }, objednavka: {}, ...BEZ_ODPOVEDI, rozhodnuto_at: null });
    assert.deepEqual(await vyber(neproslo, schranka()), konflikt('bez-nabidky'));
    assert.equal((await sql`SELECT na_miru FROM nabidky WHERE id = ${neproslo.n}`)[0].na_miru, false);
  });

  test('výběr posune lhůtu profilu na dva roky ode dneška, jen se souhlasem s podmínkami', async () => {
    const lhuta = async (souhlas) => {
      const z = await pripad({ stav: 'nabidla', rozhodnuto_at: null, profil: { souhlas } });
      assert.equal((await vyber(z, schranka())).ok, true);
      return jenDatum((await sql`SELECT smazat_po FROM pletarky WHERE id = ${z.pl.id}`)[0].smazat_po);
    };
    assert.equal(await lhuta(true), pridejMesice(DNES, 24));
    assert.equal(await lhuta(false), den(30));
  });

  test('zaplacená zakázka: napřed e-maily o výběru, po pauze závazné potvrzení, i když e-mail o výběru neodejde', async () => {
    const zalozena = async () => {
      const z = await pripad({ ...ZAPLACENA, stav: 'nabidla', rozhodnuto_at: null, profil: { prijmeni: 'Vybraná' } });
      return { ...z, jina: await dalsi(z.p, {}, { prijmeni: 'Druhá' }) };
    };
    const z = await zalozena();
    const s = schranka();
    const v = await vyber(z, s, { odstupMs: 7 });
    assert.deepEqual([v.ok, v.emaily], [true, { odeslano: 2, chyby: [] }]);
    assert.deepEqual(dostaly(s, z.pl, z.jina.pl), ['Vybraná: Vybrali jsme vás', 'Druhá: Zakázku jsme zadali jinde', 'Vybraná: Závazné potvrzení']);
    assert.deepEqual(s.pauzy, [[1, 7], [2, 7]], 'pauza i před potvrzením');
    assert.ok(mail(s).includes('Zákazník už zaplatil. Závazné potvrzení s cenou, termínem a přízí vám pošleme zvlášť.'), mail(s));
    assert.notEqual((await radek(z.o)).potvrzeno_at, null);
    bezZakaznika(s);

    // Výběr platí i bez e-mailu a závazné potvrzení na něm nestojí.
    const bez = await zalozena();
    const vadna = schranka({ pred: async (e) => { if (e.subject.startsWith('Vybrali')) throw new Error(`Resend error: ${e.to}`); } });
    assert.equal((await vyber(bez, vadna)).emaily.chyby.length, 1);
    assert.deepEqual(dostaly(vadna, bez.pl, bez.jina.pl), ['Druhá: Zakázku jsme zadali jinde', 'Vybraná: Závazné potvrzení']);
    // Ani na tom, že posílání e-mailů spadne celé. Zpracuje se týmiž volbami.
    const spadlo = await zalozena();
    const { volby } = schranka();
    const dal = { now: kdy(1), odstupMs: 7, znacka: (id) => znackaProPletarky(id), cekej: async () => { throw new Error('přerušeno'); } };
    const zpracovano = [];
    const po = await vyber(spadlo, { volby }, { ...dal, zpracuj: async (_sql, x) => { zpracovano.push(x); } });
    assert.deepEqual([po.ok, po.emaily.chyby.map((c) => c.druh)], [true, ['vybrana']]);
    assert.deepEqual(zpracovano, [{ osloveniIds: [spadlo.o], posli: volby.posli, push, log: volby.log, ...dal }]);

    // Nezaplacená: jen e-mail o výběru, potvrzení počká na platbu.
    const ceka = await pripad({ poptavka: { stav: 'objednana' }, nabidka: {}, objednavka: {}, stav: 'nabidla', rozhodnuto_at: null, profil: { prijmeni: 'Vybraná' } });
    const bezPlatby = schranka();
    await vyber(ceka, bezPlatby);
    assert.deepEqual([dostaly(bezPlatby, ceka.pl), bezPlatby.pauzy], [['Vybraná: Vybrali jsme vás'], []]);
  });

  // ── Vrácení výběru ───────────────────────────────────────────

  test('vybraná omylem: ostatní se otevřou podle toho, jak odpověděly, a s jejich nabídkou do včerejška', async () => {
    const z = await pripad({
      plati_do: den(25), zivnost: sql.json({ ico: ICO, stav: 'plati', zjisteno: DNES }), potvrdit_samo: false,
      upleteno_at: kdy(-2), doplnit_text: 'Zašít konce.', doplnit_at: kdy(-1),
    });
    const nabidla = await nevybrana(z.p, { plati_do: den(20) });
    const bezOdpovedi = await nevybrana(z.p, { ...BEZ_ODPOVEDI, stav: 'nevybrana' });
    const odmitla = await nevybrana(z.p, { ...BEZ_ODPOVEDI, stav: 'nevybrana', odpoved_at: kdy(-5) });
    const nespolupracuje = await nevybrana(z.p, { plati_do: den(20) });
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${nespolupracuje.pl.id}`;
    const smazana = await nevybrana(z.p);
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${smazana.pl.id}`;
    // Uzavřel je někdo jiný: dřívější výběr (o mikrosekundu), odmítnutí a nedoručený e-mail.
    const drivejsi = await nevybrana(z.p, { plati_do: den(20) });
    await sql`UPDATE poptavky_pletarky SET rozhodnuto_at = rozhodnuto_at + INTERVAL '1 microsecond' WHERE id = ${drivejsi.o}`;
    const sama = await dalsi(z.p, { ...BEZ_ODPOVEDI, stav: 'odmitla', odpoved_at: kdy(-5) });
    const chyba = await dalsi(z.p, { ...BEZ_ODPOVEDI, stav: 'chyba' });
    // Stejný čas, ale zrušená, nebo u jiné poptávky.
    const zrusena = await dalsi(z.p, { stav: 'zrusena', rozhodnuto_at: VYBRANO });
    const jinde = await nevybrana({ ...await poptavka(), s: shop.b });
    // Zákazník mezitím zaplatil a zase stornoval: „zbývá jedna věc“ už dostala, potvrzení se třikrát nepovedlo poslat.
    await zprava(z.o, 'zbyva', { odeslano_at: kdy(-1) });
    await zprava(z.o, 'potvrzeni', { pokusu: 3, chyba: 'Resend error: 500' });
    const jeji = [await fotky.pridej(z.o), await fotky.pridej(z.o, 'stitek')];
    const cizi = [await fotky.pridej(drivejsi.o)];

    const s = schranka();
    const v = await vrat(z, 'omyl', s, { napsatOstatnim: true });
    assert.deepEqual(v, { ok: true, otevreno: 5, emaily: { odeslano: 3, chyby: [] } });
    const [nabidka, termin, vcera] = [1500, den(40), den(-1)];
    assert.deepEqual(await stav(z.o), ['nabidla', nabidka, termin, den(25), false, ''], 'vybraná je zpátky mezi nabídkami, platnost beze změny');
    assert.deepEqual(await stav(nabidla.o), ['nabidla', nabidka, termin, vcera, false, '']);
    assert.deepEqual(await stav(bezOdpovedi.o), ['odeslano', null, null, null, false, '']);
    assert.deepEqual(await stav(odmitla.o), ['odmitla', null, null, null, false, '']);
    assert.deepEqual(await stav(nespolupracuje.o), ['zrusena', nabidka, termin, vcera, false, '']);
    assert.deepEqual(await stav(smazana.o), ['zrusena', nabidka, termin, vcera, false, '']);
    assert.deepEqual(await stav(drivejsi.o), ['nevybrana', nabidka, termin, den(20), true, ''], 'jiný čas rozhodnutí');
    assert.deepEqual(await stavy(sama.o, chyba.o, zrusena.o, jinde.o), ['odmitla', 'chyba', 'zrusena', 'nevybrana']);
    const vybrana = await radek(z.o);
    assert.deepEqual([vybrana.zivnost, vybrana.potvrdit_samo, await zpravy(z.o)], [null, true, []], 'příští výběr začne znovu');
    assert.deepEqual([vybrana.upleteno_at, vybrana.doplnit_text, vybrana.doplnit_at], [null, '', null]);
    assert.deepEqual([await kdeJsou(jeji), await kdeJsou(cizi)], [[[false, false], [false, false]], [[true, true]]], 'jen její fotky, i s řádkem');

    assert.deepEqual(await zaznam(z.p), { stav: 'domlouva_se', zhotovitel: '', modified_by: obsluha });
    assert.deepEqual(await udalosti(z.p), [[
      'Výběr pletařky vrácený: vybrali jsme ji omylem, ostatních znovu otevřeno 5',
      { akce: 'vraceni', duvod: 'omyl', pletarka_ids: [z.pl.id], otevreno: 5 }, obsluha,
    ]]);
    assert.deepEqual(s.odeslane.map((e) => e.to).sort(), [z.pl.email, nabidla.pl.email, bezOdpovedi.pl.email].sort(), 'jen vybrané a těm, které o ni můžou stát');
    bezOsob([await udalosti(z.p), s.zapsano], 'historie a log');
    bezZakaznika(s);
  });

  test('vybraná omylem se to dozví vždy, ostatní jen se zaškrtnutím; co mají udělat, záleží na tom, jestli nabídly', async () => {
    const zaloz = async () => {
      const z = await pripad({ profil: { prijmeni: 'Vybraná' } });
      return { ...z, a: await nevybrana(z.p, {}, { prijmeni: 'Nabídla' }), b: await nevybrana(z.p, { ...BEZ_ODPOVEDI, stav: 'nevybrana' }, { prijmeni: 'Mlčela' }) };
    };
    const z = await zaloz();
    const s = schranka();
    await vrat(z, 'omyl', s, { napsatOstatnim: true });
    assert.deepEqual(dostaly(s, z.pl, z.a.pl, z.b.pl), ['Vybraná: Zakázka zatím není zadaná', 'Nabídla: Zakázka je zase volná', 'Mlčela: Zakázka je zase volná']);
    assert.ok(mail(s, 0).includes('jsme vám přiřadili omylem, omlouváme se. Zatím ji nemá nikdo.'), mail(s, 0));
    assert.ok(mail(s, 1).includes('potvrďte v účtu, že vaše nabídka platí dál'), mail(s, 1));
    assert.ok(s.odeslane[1].html.includes(`href="${ODKAZ}/${z.a.o}"`));
    assert.ok(mail(s, 2).includes('nabídněte v účtu cenu za práci a termín'), mail(s, 2));

    for (const napsatOstatnim of [undefined, false, '1', 1]) {
      const bez = await zaloz();
      const jen = schranka();
      const v = await vrat(bez, 'omyl', jen, { napsatOstatnim });
      assert.deepEqual([v.otevreno, dostaly(jen, bez.pl, bez.a.pl, bez.b.pl)], [2, ['Vybraná: Zakázka zatím není zadaná']], String(napsatOstatnim));
    }
  });

  test('nabídku vzala zpět: zakázku má odmítnutou ke dni, kdy ji vzala zpět, z nabídky nezbude nic a nepíše se jí nic', async () => {
    const z = await pripad({ plati_do: den(25), zprava: 'Ráda upletu, bez zadní kapsy.', zivnost: sql.json({ ico: ICO, stav: 'plati', zjisteno: DNES }) });
    const jina = await nevybrana(z.p);
    const s = schranka();
    assert.deepEqual(await vrat(z, 'vzala-zpet', s), { ok: true, otevreno: 1, emaily: { odeslano: 0, chyby: [] } });
    assert.deepEqual(await stav(z.o), ['odmitla', null, null, null, false, '']);
    const o = await radek(z.o);
    assert.deepEqual([o.zivnost, o.zprava, o.podminky_verze], [null, '', null]);
    assert.ok(Date.now() - o.odpoved_at < 60_000, 'den nabídky by byl v archivu dnem odmítnutí');
    assert.deepEqual(await stavy(jina.o), ['nabidla']);
    assert.deepEqual((await udalosti(z.p)).map(([t, d]) => [t, d.duvod]), [['Výběr pletařky vrácený: nabídku vzala zpět, ostatních znovu otevřeno 1', 'vzala-zpet']]);
    assert.equal((await zaznam(z.p)).zhotovitel, '');
    assert.equal(s.odeslane.length, 0);

    // Vybraná ze starší doby bez odpovědi: i tak je to odmítnutí, ne „ještě neodpověděla“.
    const stara = await pripad({ ...BEZ_ODPOVEDI, stav: 'vybrana' });
    await vrat(stara, 'vzala-zpet');
    assert.notEqual((await radek(stara.o)).odpoved_at, null);
    assert.equal((await udalosti(stara.p))[0][0], 'Výběr pletařky vrácený: nabídku vzala zpět', 'nikdo jiný se neotevřel');
  });

  test('vybraná ze starší doby bez ceny a ta, která mezitím přestala spolupracovat, se mezi nabídky nevrátí', async () => {
    const bezOdpovedi = await pripad({ ...BEZ_ODPOVEDI, stav: 'vybrana' });
    const skoncila = await pripad();
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${skoncila.pl.id}`;
    for (const [z, ceka] of [[bezOdpovedi, 'odeslano'], [skoncila, 'zrusena']]) {
      const s = schranka();
      assert.equal((await vrat(z, 'omyl', s)).ok, true);
      assert.deepEqual([(await stav(z.o))[0], s.odeslane.length], [ceka, 1], 'o omylu se dozví i ona');
    }
  });

  test('po vrácení jde vybrat jinou: její nabídka už neplatí a závazné potvrzení počká, až ji prodlouží', async () => {
    const z = await pripad({ profil: { prijmeni: 'Vybraná' } });
    const jina = { p: z.p, ...await nevybrana(z.p, { plati_do: den(20) }, { prijmeni: 'Druhá' }) };
    const vUctu = async () => {
      const d = await zakazkaDetailProApi(sql, await pletarkaProEshop(sql, shop.b.id, jina.pl.contact_id), shop.b.id, jina.o, { now: NOW });
      return [d.rozhodnuto, d.lzeOdpovedet, d.nabidkaPlatiDo, d.lzeProdlouzit, d.zadani?.coUplest];
    };
    assert.deepEqual(await vUctu(), [true, undefined, null, false, undefined], 'vybraná je jiná: jen výsledek');
    await vrat(z, 'omyl');
    assert.deepEqual(await vUctu(), [false, true, den(-1), true, 'Svetr'], 'zase celá zakázka a její nabídka čeká na potvrzení, že platí dál');
    const s = schranka();
    assert.equal((await vyber(jina, s)).ok, true);
    assert.deepEqual(dostaly(s, z.pl, jina.pl), ['Druhá: Vybrali jsme vás', 'Vybraná: Zakázku jsme zadali jinde']);
    assert.ok(mail(s).includes('potvrďte prosím, že vaše nabídka pořád platí'), mail(s));
    assert.equal((await zaznam(z.p)).zhotovitel, 'Drahomíra Druhá');

    // Zákazník potom nabídku schválil a zaplatil.
    const c = `${r}-${++poradi}`;
    await sql`INSERT INTO nabidky ${sql({ id: `vrac-n-${c}`, cislo: `N${c}`, poptavka_id: z.p.id, stav: 'schvalena', na_miru: true, rozhodnuto_at: new Date(), zaplaceno_at: new Date() })}`;
    await sql`INSERT INTO nabidky_polozky ${sql([MERINO, PRACE].map((x, i) => ({ nabidka_id: `vrac-n-${c}`, poradi: i, ...x })))}`;
    const po = schranka();
    const { uzivatelId: _kdo, ...zpracovani } = po.volby;
    await zpracujZakazky(sql, { osloveniIds: [jina.o], ...zpracovani, push });
    assert.deepEqual([dostaly(po, jina.pl), (await radek(jina.o)).potvrzeno_at], [['Druhá: Zákazník zaplatil, zbývá jedna věc'], null]);
    const { pozadi } = await prodlouzitNabidku(sql, {
      osloveniId: jina.o, pletarkaId: jina.pl.id, now: NOW, zpracuj: (db, volby) => zpracujZakazky(db, { ...volby, ...zpracovani, push }), log: po.volby.log,
    });
    await pozadi;
    assert.deepEqual(dostaly(po, jina.pl).slice(1), ['Druhá: Závazné potvrzení']);
  });

  test('výběr nejde vrátit, když na něm něco stojí: první překážka v pořadí a nic se nezmění', async () => {
    const z = await potvrzena({ poptavka: { stav: 'hotova' } });
    await sql`UPDATE poptavky SET shop_order_id = ${z.order} WHERE id = ${z.p.id}`;
    await nevybrana(z.p);
    const s = await stitek(z.p, z.pl);
    const brani = async (duvod) => {
      const pred = await otisk(z.p);
      const post = schranka();
      assert.deepEqual(await vrat(z, 'omyl', post, { napsatOstatnim: true }), konflikt(duvod));
      assert.deepEqual([await otisk(z.p), post.odeslane.length], [pred, 0], duvod);
      assert.ok(PREKAZKY_VYBERU[duvod], duvod);
    };
    await brani('uzavrena');
    await sql`UPDATE poptavky SET stav = 'prize_odeslana' WHERE id = ${z.p.id}`;
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${z.o}`;
    await brani('bez-vyberu');
    await sql`UPDATE poptavky_pletarky SET stav = 'vybrana' WHERE id = ${z.o}`;
    await brani('objednavka');
    // Objednávka přímo u poptávky bez nabídky brání taky.
    await sql`UPDATE nabidky SET shop_order_id = NULL WHERE id = ${z.n}`;
    await brani('objednavka');
    await sql`UPDATE poptavky SET shop_order_id = NULL WHERE id = ${z.p.id}`;
    await brani('schvalena');
    await sql`UPDATE nabidky SET stav = 'odeslana' WHERE id = ${z.n}`;
    await brani('vyroba');
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${z.p.id}`;
    await brani('stitek');
    await sql`UPDATE pletarky_stitky SET stav = 'zrusena' WHERE id = ${s}`;
    await brani('potvrzeno');
    await sql`UPDATE poptavky_pletarky SET potvrzeno_at = NULL, potvrzeni = NULL, predano_at = NOW() WHERE id = ${z.o}`;
    await brani('predano');
    await sql`UPDATE poptavky_pletarky SET predano_at = NULL, doruceno_at = NOW() WHERE id = ${z.o}`;
    await brani('predano');
    await sql`UPDATE poptavky_pletarky SET doruceno_at = NULL WHERE id = ${z.o}`;
    await odmena(z);
    await brani('predano');
    await sql`UPDATE pletarky_odmeny SET stav = 'storno' WHERE osloveni_id = ${z.o}`;
    assert.deepEqual([(await vrat(z, 'omyl')).ok, await stavy(z.o)], [true, ['nabidla']], 'nic už nebrání');
  });

  test('štítek k poptávce brání vrácení, dokud platí, i když ho má jiná pletařka', async () => {
    const zkus = async (stavStitku, { cizi = false, jinaPoptavka = false } = {}) => {
      const z = await pripad();
      const jina = cizi ? (await nevybrana(z.p)).pl : z.pl;
      await stitek(jinaPoptavka ? (await pripad()).p : z.p, jina, { stav: stavStitku });
      const v = await vrat(z, 'omyl');
      return v.ok ? 'jde' : v.duvod;
    };
    for (const platny of ['podava_se', 'vytvorena', 'nejista']) assert.equal(await zkus(platny), 'stitek', platny);
    for (const neplatny of ['zrusena', 'zahozena']) assert.equal(await zkus(neplatny), 'jde', neplatny);
    assert.equal(await zkus('vytvorena', { cizi: true }), 'stitek');
    assert.equal(await zkus('vytvorena', { jinaPoptavka: true }), 'jde');
  });

  test('vrátit ani vyměnit nejde, když se závazné potvrzení právě odesílá; po chybě a po deseti minutách ano', async () => {
    const pred = (min) => new Date(Date.now() - min * 60_000);
    const vrácení = await pripad();
    const vymena = await pripad(ZAPLACENA);
    for (const [z, udelej] of [[vrácení, (post) => vrat(vrácení, 'omyl', post)], [vymena, (post) => vymen(vymena, 'chyba', post)]]) {
      await zprava(z.o, 'potvrzeni', { pokus_at: pred(1) });
      const puvodni = await otisk(z.p);
      assert.deepEqual(await udelej(schranka()), { chyba: 'bezi' });
      assert.deepEqual(await otisk(z.p), puvodni);
    }
    await sql`UPDATE pletarky_zpravy SET chyba = 'Resend error: 500' WHERE osloveni_id = ${vrácení.o}`;
    await sql`UPDATE pletarky_zpravy SET pokus_at = ${pred(11)} WHERE osloveni_id = ${vymena.o}`;
    assert.equal((await vrat(vrácení, 'omyl')).ok, true);
    assert.equal((await vymen(vymena, 'chyba')).ok, true);
    assert.ok(PREKAZKY_VYBERU.bezi);
  });

  test('vrácení i výměna: cizí poptávka, neplatné číslo, e-shop bez výrobních kroků a neznámý důvod', async () => {
    const z = await pripad(ZAPLACENA);
    const jina = await pripad();
    const bez = await pripad({ s: shop.bezKroku });
    const pred = [await otisk(z.p), await otisk(jina.p), await otisk(bez.p)];
    const s = schranka();
    for (const akce of [vratitVyber, vymenitPletarku]) {
      const duvod = 'vzala-zpet';
      assert.deepEqual(await akce(sql, { poptavkaId: jina.p.id, osloveniId: z.o, duvod, ...s.volby }), { chyba: 'nenalezeno' }, 'oslovení cizí poptávky');
      for (const osloveniId of ['x', null, 0, undefined, '99999999999999999999', 2 ** 40]) {
        assert.deepEqual(await akce(sql, { poptavkaId: z.p.id, osloveniId, duvod, ...s.volby }), { chyba: 'nenalezeno' }, String(osloveniId));
      }
      assert.deepEqual(await akce(sql, { osloveniId: bez.o, duvod, ...s.volby }), { chyba: 'nenalezeno' }, 'e-shop zakázky pletařek nemá');
      for (const neznamy of [undefined, null, '', 'nemoc', 'toString', 'constructor', ['omyl'], ['chyba'], { duvod: 'omyl' }]) {
        assert.deepEqual(await akce(sql, { poptavkaId: z.p.id, osloveniId: z.o, duvod: neznamy, ...s.volby }),
          { chyba: 'neplatna-data', chyby: { duvod: 'neplatne' } }, JSON.stringify(neznamy));
      }
    }
    // Důvod jedné akce druhá nezná.
    assert.equal((await vrat(jina, 'chyba', s)).chyba, 'neplatna-data');
    assert.equal((await vymen(z, 'omyl', s)).chyba, 'neplatna-data');
    assert.deepEqual([await otisk(z.p), await otisk(jina.p), await otisk(bez.p)], pred);
    assert.equal(s.odeslane.length, 0);
    assert.ok(PREKAZKY_VYBERU.duvod && PREKAZKY_VYBERU.nenalezeno);
  });

  test('e-mail, který neodešel, je v historii a vrátí se obsluze; vrácení platí', async () => {
    const z = await pripad();
    const s = schranka({ pred: async (e) => { throw new Error(`Resend error: adresa ${e.to} odmítnuta`); } });
    const v = await vrat(z, 'omyl', s);
    assert.deepEqual([v.ok, v.emaily.odeslano, v.emaily.chyby.map((c) => [c.osloveniId, c.druh])], [true, 0, [[z.o, 'omylem']]]);
    assert.deepEqual((await udalosti(z.p)).at(-1).slice(0, 2),
      ['E-mail pletařce neodešel: Zakázka zatím není zadaná', { akce: 'email', druh: 'omylem', pletarka_ids: [z.pl.id], chyby: 1 }]);
    assert.deepEqual(await stavy(z.o), ['nabidla']);
    bezOsob([await udalosti(z.p), s.zapsano], 'historie a log');

    // Spadne i samo posílání: vrácení platí a obsluha ví, komu nic nepřišlo.
    const spadlo = await pripad();
    const po = await vrat(spadlo, 'omyl', schranka(), { znacka: async () => { throw new Error('spojení se přerušilo'); } });
    assert.deepEqual(po, { ok: true, otevreno: 0, emaily: { odeslano: 0, chyby: [{ osloveniId: spadlo.o, pletarkaId: spadlo.pl.id, druh: 'omylem', chyba: 'spojení se přerušilo' }] } });
    assert.deepEqual(await stavy(spadlo.o), ['nabidla']);
  });

  // ── Výměna ───────────────────────────────────────────────────

  test('výměna: smlouva u původní zůstane, poptávka je zpátky na Objednaná a jinou jde vybrat hned', async () => {
    const zmeny = [{ kdy: kdy(-1).toISOString(), kdo: 1, cena: 1700, termin: den(45) }];
    const z = await potvrzena({ profil: { prijmeni: 'Původní' }, poptavka: { stav: 'prize_odeslana' }, zmeny: sql.json(zmeny) });
    const jina = { p: z.p, ...await nevybrana(z.p, { plati_do: den(20) }, { prijmeni: 'Druhá' }) };
    const pred = await radek(z.o);
    const [nabidka] = await sql`SELECT * FROM nabidky WHERE id = ${z.n}`;
    const s = schranka();
    assert.deepEqual(await vymen(z, 'vratila', s), { ok: true, otevreno: 1, emaily: { odeslano: 1, chyby: [] } });

    const po = await radek(z.o);
    assert.deepEqual(po, { ...pred, stav: 'zrusena', duvod_zruseni: 'vratila', rozhodnuto_at: po.rozhodnuto_at }, 'smlouva, domluvené změny i nabídka zůstaly');
    assert.ok(Math.abs(Date.now() - po.rozhodnuto_at) < 60_000, 'rozhodnuto teď');
    assert.deepEqual(await stav(jina.o), ['nabidla', 1500, den(40), den(-1), false, ''], 'ostatní se našly ještě podle starého času');
    assert.deepEqual(await zaznam(z.p), { stav: 'objednana', zhotovitel: '', modified_by: obsluha });
    assert.deepEqual(await udalosti(z.p, 'stav'), [['Stav: Příze odeslaná → Objednaná', { z: 'prize_odeslana', na: 'objednana' }, obsluha]]);
    assert.deepEqual(await udalosti(z.p), [[
      'Pletařka vyměněná: zakázku vrátila, ostatních znovu otevřeno 1', { akce: 'vymena', duvod: 'vratila', pletarka_ids: [z.pl.id], otevreno: 1 }, obsluha,
    ]]);
    assert.equal((await nactiZakazky(sql, { osloveniIds: [z.o] }))[0].stav_pred, 'prize_odeslana', 'účet i karta poznají, že jí příze odešla');
    // Zákazníka se výměna netýká: cena zůstává a nic mu nejde.
    assert.deepEqual((await sql`SELECT * FROM nabidky WHERE id = ${z.n}`)[0], nabidka);
    assert.deepEqual(dostaly(s, z.pl, jina.pl), ['Původní: Zakázku zadáme jinde']);
    assert.ok(mail(s).includes('smlouvu ukončujeme dohodou. Prosíme, dál na ní nepracujte.'), mail(s));
    assert.ok(mail(s).includes('Odměna za hotovou část platí tak, jak jsme se domluvili.'));
    assert.ok(mail(s).includes('Přízi a rozpracovaný kus nám prosím pošlete zpět na naše náklady.'));
    bezOsob([await udalosti(z.p), s.zapsano], 'historie a log');
    bezZakaznika(s);

    const druha = schranka();
    assert.equal((await vyber(jina, druha)).ok, true);
    assert.deepEqual([(await zaznam(z.p)).zhotovitel, await stavy(z.o, jina.o)], ['Drahomíra Druhá', ['zrusena', 'vybrana']]);
    assert.deepEqual(dostaly(druha, z.pl, jina.pl), ['Druhá: Vybrali jsme vás'], 'původní už další e-mail nedostane');
  });

  test('výměna podle důvodu: co původní řekne e-mail o smlouvě, odměně a přízi', async () => {
    const PRIZE = 'Přízi a rozpracovaný kus nám prosím pošlete zpět na naše náklady.';
    const KUS = 'Kus a zbytek příze nám prosím pošlete na naše náklady.';
    const CAST = 'Zaplatíme vám část odměny podle toho, jakou část kusu máte hotovou';
    const obsah = async (z, duvod) => {
      const s = schranka();
      const v = await vymen(z, duvod, s);
      assert.deepEqual([v.ok, v.emaily.odeslano], [true, 1], duvod);
      assert.equal((await radek(z.o)).duvod_zruseni, duvod);
      return { t: mail(s), html: s.odeslane[0].html };
    };
    const ma = (t, ano, ne) => {
      for (const x of ano) assert.ok(t.includes(x), `chybí „${x}“: ${t}`);
      for (const x of ne) assert.ok(!t.includes(x), `nemá tam být „${x}“: ${t}`);
    };

    // Po 14 dnech od termínu od smlouvy odstupujeme, podle znění, kterým se řídí.
    const poLhute = await obsah(await potvrzena({ smlouva: { termin: den(-15) }, prize_prijata_dne: den(-30) }), 'neozyva');
    ma(poLhute.t, ['nebyl předaný ani do 14 dnů po termínu, a proto od smlouvy odstupujeme (bod 8.2 podmínek).', PRIZE], ['odměn', 'Odměn']);
    assert.ok(poLhute.html.includes(`href="${PODMINKY}/${ZNENI}"`), 'znění ze smlouvy, ne dnešní');
    const pred = await obsah(await potvrzena({ smlouva: { termin: den(-14) }, poptavka: { stav: 'objednana' } }), 'neozyva');
    ma(pred.t, ['rušíme.', CAST], ['odstupujeme', PRIZE]);
    ma((await obsah(await potvrzena(), 'chyba')).t, ['Je to naše chyba, omlouváme se.', CAST], [PRIZE]);
    ma((await obsah(await potvrzena({ poptavka: { stav: 'poslat_zakaznikovi' } }), 'dohoda')).t, ['ukončujeme dohodou', 'Odměna za hotovou část platí tak, jak jsme se domluvili.', PRIZE], [CAST]);

    // Bez závazného potvrzení smlouva není: o odměně ani odstoupení nic.
    for (const duvod of Object.keys(DUVODY_VYMENY)) {
      const { t } = await obsah(await pripad(ZAPLACENA), duvod);
      ma(t, ['Prosíme, dál na ní nepracujte.', duvod === 'vzala-zpet' ? 'podle vaší zprávy nabídka už neplatí' : 'zadáme jinde.'], ['smlouv', 'dměn', PRIZE]);
    }

    // Vydaný štítek: příze k ní mohla odejít.
    const seStitkem = await pripad(ZAPLACENA);
    await stitek(seStitkem.p, seStitkem.pl);
    ma((await obsah(seStitkem, 'vratila')).t, [PRIZE], []);
    // Číslo zásilky už dostala: kus je hotový, odměnu dostane celou.
    const sCislem = await potvrzena({ poptavka: { stav: 'poslat_zakaznikovi' } });
    await zprava(sCislem.o, 'kod', { odeslano_at: kdy(-1) });
    ma((await obsah(sCislem, 'chyba')).t, ['Odměnu vám zaplatíme celou.', KUS], [CAST, PRIZE]);
    // Má upleteno a číslo ještě ne: taky celou, a hotový kus patří nám.
    const upletla = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, upleteno_at: kdy(-1) });
    ma((await obsah(upletla, 'chyba')).t, ['Odměnu vám zaplatíme celou.', KUS], [CAST, PRIZE]);
    const [konec] = await nactiZakazky(sql, { osloveniIds: [upletla.o] });
    assert.deepEqual([narokNaOdmenu(konec), cekaSeNaPrizi(konec)], ['cela', true], 'odměna i karta počítají s tím, co jí slíbil e-mail');
    const vUctu = await zakazkaDetailProApi(sql, await pletarkaProEshop(sql, shop.b.id, upletla.pl.contact_id), shop.b.id, upletla.o);
    assert.deepEqual([vUctu.duvodZruseni, vUctu.odmena, vUctu.vratitPrizi], ['vymena', 'cela', true], 'a účet na webu taky');
  });

  test('výměna: ostatním jen se zaškrtnutím, stav poptávky se vrací jen z výroby', async () => {
    const pripady = [
      [{ ...ZAPLACENA, poptavka: { stav: 'poslat_zakaznikovi' } }, 'objednana', ['Stav: Poslat zákazníkovi → Objednaná']],
      [ZAPLACENA, 'objednana', []],
      [{ poptavka: { stav: 'nabidka_odeslana' }, nabidka: {}, objednavka: null }, 'nabidka_odeslana', []],
    ];
    for (const [data, ceka, historie] of pripady) {
      const z = await pripad({ ...data, profil: { prijmeni: 'Původní' } });
      const jina = await nevybrana(z.p, {}, { prijmeni: 'Druhá' });
      const s = schranka();
      assert.equal((await vymen(z, 'chyba', s, { napsatOstatnim: true })).ok, true);
      assert.deepEqual([(await zaznam(z.p)).stav, (await udalosti(z.p, 'stav')).map(([t]) => t)], [ceka, historie]);
      assert.deepEqual(dostaly(s, z.pl, jina.pl), ['Původní: Zakázku zadáme jinde', 'Druhá: Zakázka je zase volná']);
    }
    for (const napsatOstatnim of [undefined, '1']) {
      const z = await potvrzena({ profil: { prijmeni: 'Původní' } });
      const jina = await nevybrana(z.p, {}, { prijmeni: 'Druhá' });
      const s = schranka();
      assert.equal((await vymen(z, 'chyba', s, { napsatOstatnim })).otevreno, 1);
      assert.deepEqual(dostaly(s, z.pl, jina.pl), ['Původní: Zakázku zadáme jinde'], String(napsatOstatnim));
    }
  });

  test('výměna nejde, dokud jde výběr vrátit, a ani potom, co kus odešel; nabídku po potvrzení vzít zpět nejde', async () => {
    const brani = async (z, duvod, ceka) => {
      const pred = await otisk(z.p);
      const s = schranka();
      assert.deepEqual(await vymen(z, duvod, s, { napsatOstatnim: true }), ceka);
      assert.deepEqual([await otisk(z.p), s.odeslane.length], [pred, 0], JSON.stringify(ceka));
      if (ceka.duvod) assert.ok(PREKAZKY_VYBERU[ceka.duvod], ceka.duvod);
    };
    await brani(await pripad(), 'chyba', konflikt('vratit'));
    await brani(await potvrzena({ poptavka: { stav: 'zrusena' } }), 'chyba', konflikt('uzavrena'));
    await brani(await potvrzena({ stav: 'zrusena' }), 'chyba', konflikt('bez-vyberu'));
    await brani(await potvrzena({ objednavka: { tracking_number: CISLO_ZASILKY } }), 'chyba', konflikt('balik'));
    const podava = await potvrzena();
    await sql`INSERT INTO podani_baliku ${sql({ order_id: podava.order, pokusu: 1, kod: 'bez-odpovedi', posledni_pokus_at: NOW, zdroj: 'automat' })}`;
    await brani(podava, 'chyba', konflikt('balik'));
    await brani(await potvrzena({ poptavka: { stav: 'odeslana_zakaznikovi' } }), 'chyba', konflikt('odeslana'));
    await brani(await potvrzena({ predano_at: kdy(-1) }), 'chyba', konflikt('odeslana'));
    await brani(await potvrzena({ zasilka_cislo: CISLO_ZASILKY }), 'chyba', konflikt('odeslana'));
    await brani(await potvrzena(), 'vzala-zpet', { chyba: 'neplatna-data', chyby: { duvod: 'neplatne' } });

    // V balíku objednávky je příze pro pletařku, ne hotový kus.
    const prijemce = await potvrzena({
      nabidka: { doruceni: 'prijemce', prijemce_jmeno: 'Drahomíra', prijemce_prijmeni: 'Smyšlená', prijemce_telefon: '+420 608 000 111', zaplaceno_at: kdy(-1) },
      objednavka: { tracking_number: CISLO_ZASILKY },
    });
    await sql`UPDATE nabidky SET prijemce_pletarka_id = ${prijemce.pl.id} WHERE id = ${prijemce.n}`;
    const s = schranka();
    assert.equal((await vymen(prijemce, 'chyba', s)).ok, true);
    assert.ok(mail(s).includes('Přízi a rozpracovaný kus nám prosím pošlete zpět'), 'příze k ní jela balíkem objednávky');
    // Balík vznikl hned po zaplacení a dopravce ho převzal: kus v něm není a měnit jde dál.
    const odeslany = await potvrzena({ objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'departed' } });
    assert.equal((await vymen(odeslany, 'chyba', schranka())).ok, true);

    // Zrušený balík, jehož číslo pletařka má: e-mail řekne, ať ho už nepoužívá, i když o jeho odeslání nevíme jistě.
    const NEPOUZIVEJTE = 'Číslo zásilky, které jsme vám poslali, už nepoužívejte.';
    for (const [data, vetou] of [[{ odeslano_at: kdy(-1) }, true], [{ pokus_at: kdy(-1), chyba: 'pošta neodpověděla, e-mail možná odešel' }, true], [{ pokus_at: kdy(-1), chyba: 'výpadek' }, false]]) {
      const zruseny = await potvrzena({ poptavka: { stav: 'poslat_zakaznikovi' }, objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'cancelled' } });
      await zprava(zruseny.o, 'kod', { klic: CISLO_ZASILKY, ...data });
      const posta = schranka();
      assert.equal((await vymen(zruseny, 'chyba', posta)).ok, true);
      assert.equal(mail(posta).includes(NEPOUZIVEJTE), vetou, JSON.stringify(data));
    }
  });

  // ── Návrat zakázky ───────────────────────────────────────────

  test('výměna omylem: se závazným potvrzením je zase vybraná, smlouva beze změny a čekající jsou nevybrané ve stejném čase', async () => {
    const z = await potvrzena({
      profil: { prijmeni: 'Původní' }, zivnost: sql.json({ ico: ICO, stav: 'plati', zjisteno: DNES }),
      prize_prijata_dne: den(-1), upleteno_at: kdy(-1), doplnit_text: 'Zašít konce.', doplnit_at: kdy(-1),
    });
    const vyfocene = [await fotky.pridej(z.o), await fotky.pridej(z.o, 'stitek')];
    const nabidla = await nevybrana(z.p, {}, { prijmeni: 'Druhá' });
    const mlcela = await nevybrana(z.p, { ...BEZ_ODPOVEDI, stav: 'nevybrana' }, { prijmeni: 'Třetí' });
    const drive = await nevybrana(z.p, { rozhodnuto_at: kdy(-9) }, { prijmeni: 'Čtvrtá' });
    const odmitla = await dalsi(z.p, { ...BEZ_ODPOVEDI, stav: 'odmitla', odpoved_at: kdy(-5) }, { prijmeni: 'Pátá' });
    const lide = [z.pl, nabidla.pl, mlcela.pl, drive.pl, odmitla.pl];
    await zprava(z.o, 'potvrzeni', { odeslano_at: kdy(-1) });
    const pred = await radek(z.o);
    await vymen(z, 'chyba');
    assert.deepEqual(await stavy(z.o, nabidla.o, mlcela.o, drive.o, odmitla.o), ['zrusena', 'nabidla', 'odeslano', 'nevybrana', 'odmitla']);

    const s = schranka();
    assert.deepEqual(await navrat(z, s), { ok: true, vybrana: true, emaily: { odeslano: 3, chyby: [] } });
    const po = await radek(z.o);
    assert.deepEqual(po, { ...pred, rozhodnuto_at: po.rozhodnuto_at });
    assert.deepEqual(await kdeJsou(vyfocene), [[true, true], [true, true]]);
    assert.deepEqual(await zaznam(z.p), { stav: 'objednana', zhotovitel: 'Drahomíra Původní', modified_by: obsluha });
    assert.deepEqual(await stavy(z.o, nabidla.o, mlcela.o, drive.o, odmitla.o), ['vybrana', 'nevybrana', 'nevybrana', 'nevybrana', 'odmitla']);
    assert.deepEqual(await zpravy(z.o), ['potvrzeni'], 'potvrzení už odešlo, znovu nemá');
    assert.deepEqual((await udalosti(z.p)).at(-1), [
      'Zakázka vrácená téže pletařce, platí dál závazné potvrzení', { akce: 'navrat', pletarka_ids: [z.pl.id], potvrzeno: true }, obsluha,
    ]);
    assert.deepEqual(dostaly(s, ...lide), ['Původní: Zakázka pokračuje', 'Druhá: Zakázku jsme zadali jinde', 'Třetí: Zakázku jsme zadali jinde'], 'kdo na ni nečekal, nic nedostane');
    assert.ok(mail(s).includes('platí dál podle závazného potvrzení. Předchozí e-mail o zrušení prosím neberte v úvahu'), mail(s));
    bezOsob([await udalosti(z.p), s.zapsano], 'historie a log');
    bezZakaznika(s);

    // Další výměna najde všechny, které teď nejsou vybrané.
    assert.equal((await vymen(z, 'neozyva')).otevreno, 3);
    assert.deepEqual(await stavy(nabidla.o, mlcela.o, drive.o), ['nabidla', 'odeslano', 'nabidla']);
  });

  test('návrat bez závazného potvrzení: jen zpátky mezi nabídky, nic se neposílá a po novém výběru odejde potvrzení samo', async () => {
    const z = await pripad({
      ...ZAPLACENA, profil: { prijmeni: 'Původní' }, zivnost: sql.json({ ico: ICO, stav: 'plati', zjisteno: DNES }), potvrdit_samo: false,
      prize_prijata_dne: den(-3), upleteno_at: kdy(-2), doplnit_text: 'Zašít konce.', doplnit_at: kdy(-1),
    });
    const vyfocene = [await fotky.pridej(z.o), await fotky.pridej(z.o, 'stitek')];
    const jina = await nevybrana(z.p, {}, { prijmeni: 'Druhá' });
    // Potvrzení se třikrát nepovedlo poslat a „zbývá jedna věc“ už dostala.
    await zprava(z.o, 'potvrzeni', { pokusu: 3, chyba: 'Resend error: 500' });
    await zprava(z.o, 'zbyva', { odeslano_at: kdy(-1) });
    await vymen(z, 'vratila');
    assert.deepEqual(await kdeJsou(vyfocene), [[true, true], [true, true]], 'výměna fotky nemaže, obsluha je u původní vidí');
    const s = schranka();
    const neposila = { znacka: async () => { throw new Error('nemá co poslat'); } };
    assert.deepEqual(await navrat(z, s, neposila), { ok: true, vybrana: false, emaily: { odeslano: 0, chyby: [] } });
    assert.deepEqual(s.zapsano.map((x) => x.at(-1)), ['Zakázka vrácená téže pletařce']);
    assert.deepEqual(await stav(z.o), ['nabidla', 1500, den(40), null, false, '']);
    const o = await radek(z.o);
    assert.deepEqual([o.zivnost, o.potvrdit_samo, await zpravy(z.o)], [null, true, []], 'jako nabídka, kterou ještě nikdo nevybral');
    assert.deepEqual([o.prize_prijata_dne, o.upleteno_at, o.doplnit_text, o.doplnit_at], [null, null, '', null]);
    assert.deepEqual(await kdeJsou(vyfocene), [[false, false], [false, false]]);
    assert.deepEqual([await stavy(jina.o), (await zaznam(z.p)).zhotovitel, s.odeslane.length], [['nabidla'], '', 0], 'nikdo není vybraný');
    assert.deepEqual((await udalosti(z.p)).at(-1).slice(0, 2), [
      'Zakázka vrácená téže pletařce, zase čeká její nabídka, smazané fotky kusu: 2', { akce: 'navrat', pletarka_ids: [z.pl.id], potvrzeno: false },
    ]);
    const znovu = schranka();
    await vyber(z, znovu);
    assert.deepEqual(dostaly(znovu, z.pl, jina.pl), ['Původní: Vybrali jsme vás', 'Druhá: Zakázku jsme zadali jinde', 'Původní: Závazné potvrzení']);
  });

  test('poptávka zrušená překlikem: po návratu do práce jde zakázka zpátky téže pletařce, i s tím, co k ní bylo zapsané', async () => {
    const z = await potvrzena({
      profil: { prijmeni: 'Původní' }, prize_prijata_dne: den(-1), upleteno_at: kdy(-1), doplnit_at: kdy(-1),
      zasilka_cislo: CISLO_ZASILKY, predano_at: kdy(-1), doruceno_at: kdy(0),
    });
    const vyfocene = [await fotky.pridej(z.o)];
    const pred = await radek(z.o);
    await zrusPoptavku(z.p);
    assert.deepEqual(await navrat(z), konflikt('uzavrena'));
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${z.p.id}`;
    const s = schranka();
    assert.equal((await navrat(z, s)).vybrana, true);
    assert.deepEqual([await stavy(z.o), dostaly(s, z.pl)], [['vybrana'], ['Původní: Zakázka pokračuje']]);
    const po = await radek(z.o);
    assert.deepEqual([po, await kdeJsou(vyfocene)], [{ ...pred, rozhodnuto_at: po.rozhodnuto_at }, [[true, true]]]);
  });

  test('výměna omylem, když přízi už má: návrat vrátí i stav poptávky; bez odeslané příze, po vrácené a po zrušené poptávce ne', async () => {
    for (const [pred, nazev] of [['prize_odeslana', 'Příze odeslaná'], ['poslat_zakaznikovi', 'Poslat zákazníkovi']]) {
      const z = await potvrzena({ poptavka: { stav: pred } });
      await vymen(z, 'chyba');
      assert.equal((await zaznam(z.p)).stav, 'objednana');
      assert.equal((await navrat(z)).vybrana, true);
      assert.deepEqual([(await zaznam(z.p)).stav, await udalosti(z.p, 'stav')], [pred, [
        [`Stav: ${nazev} → Objednaná`, { z: pred, na: 'objednana' }, obsluha],
        [`Stav: Objednaná → ${nazev}`, { z: 'objednana', na: pred }, obsluha],
      ]]);
    }

    const seStitkem = await potvrzena();
    await stitek(seStitkem.p, seStitkem.pl);
    await vymen(seStitkem, 'chyba');
    const vracena = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    await vymen(vracena, 'chyba');
    assert.equal((await prizeJeZpatky(sql, { poptavkaId: vracena.p.id, osloveniId: vracena.o, uzivatelId: obsluha })).ok, true);
    // Zrušenou poptávku vrátila do práce obsluha a její volba platí.
    const zrusena = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    await zrusPoptavku(zrusena.p);
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${zrusena.p.id}`;
    for (const [popis, z] of Object.entries({ 'jen štítek, balík nikdo nepodal': seStitkem, 'příze je zpátky': vracena, 'zrušená poptávka': zrusena })) {
      assert.deepEqual([(await navrat(z)).vybrana, (await zaznam(z.p)).stav], [true, 'objednana'], popis);
    }
  });

  test('co zakázku drží, se obsluze připomene znovu i po návratu a novém výběru téže pletařky', async () => {
    const z = await pripad({ ...ZAPLACENA, profil: { souhlas: false } });
    const pripominky = [];
    const s = schranka();
    const { uzivatelId: _kdo, ...volby } = s.volby;
    // V poledne: v noci se nepřipomíná.
    const zpracuj = (db, data) => zpracujZakazky(db, {
      ...data, ...volby, now: new Date(`${DNES}T11:00:00Z`), push: async (_sql, _p, { body }) => { pripominky.push(body); },
    });
    const text = 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.';
    await zpracuj(sql, { osloveniIds: [z.o] });
    await zpracuj(sql, { osloveniIds: [z.o] });
    assert.deepEqual(pripominky, [text]);
    await vymen(z, 'dohoda');
    assert.equal((await navrat(z)).vybrana, false);
    assert.equal((await vyber(z, s, { zpracuj })).ok, true);
    assert.deepEqual(pripominky, [text, text]);
  });

  test('návrat nejde: jiná vybraná, jiný stav, bez nabídky, nespolupracuje; se smlouvou i ta, která přestala spolupracovat', async () => {
    const zrusena = (data = {}) => pripad({ ...ZAPLACENA, stav: 'zrusena', ...data });
    const brani = async (z, ceka) => {
      const pred = await otisk(z.p);
      const s = schranka();
      assert.deepEqual(await navrat(z, s), ceka);
      assert.deepEqual([await otisk(z.p), s.odeslane.length], [pred, 0], JSON.stringify(ceka));
      if (ceka.duvod) assert.ok(PREKAZKY_VYBERU[ceka.duvod], ceka.duvod);
    };
    const obsazena = await zrusena();
    await dalsi(obsazena.p, { stav: 'vybrana', rozhodnuto_at: NOW });
    await brani(obsazena, konflikt('vybrana'));
    await brani(await zrusena({ poptavka: { stav: 'hotova' } }), konflikt('uzavrena'));
    await brani(await pripad(ZAPLACENA), konflikt('stav'));
    await brani(await zrusena({ stav: 'nabidla' }), konflikt('stav'));
    await brani(await zrusena({ ...BEZ_ODPOVEDI, stav: 'zrusena' }), konflikt('stav'));
    await brani(await zrusena({ predano_at: kdy(-3) }), konflikt('predano'));
    await brani(await zrusena({ doruceno_at: kdy(-2) }), konflikt('predano'));
    const vyplacena = await zrusena();
    await odmena(vyplacena);
    await brani(vyplacena, konflikt('predano'));
    const skoncila = await zrusena();
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${skoncila.pl.id}`;
    await brani(skoncila, konflikt('pletarka'));
    const odesila = await zrusena();
    await zprava(odesila.o, 'potvrzeni', { pokus_at: new Date() });
    await brani(odesila, { chyba: 'bezi' });
    await brani(await zrusena({ s: shop.bezKroku }), { chyba: 'nenalezeno' });
    assert.deepEqual(await vratitZakazku(sql, { poptavkaId: skoncila.p.id, osloveniId: odesila.o }), { chyba: 'nenalezeno' });
    assert.deepEqual(await vratitZakazku(sql, { osloveniId: 'x' }), { chyba: 'nenalezeno' });

    const seSmlouvou = await potvrzena({ stav: 'zrusena', duvod_zruseni: 'chyba', predano_at: kdy(-3) });
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${seSmlouvou.pl.id}`;
    assert.equal((await navrat(seSmlouvou)).vybrana, true);
    assert.equal((await radek(seSmlouvou.o)).duvod_zruseni, '');
  });

  // ── Příze zpátky ─────────────────────────────────────────────

  test('příze je zpátky: po výměně i u zrušené poptávky, podruhé beze změny; po návratu zakázky se na ni čeká znovu', async () => {
    const z = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, prize_prijata_dne: den(-3) });
    const zpatky = (volby = {}) => prizeJeZpatky(sql, { poptavkaId: z.p.id, osloveniId: z.o, uzivatelId: obsluha, log: schranka().volby.log, ...volby });
    assert.deepEqual(await zpatky(), konflikt('prize'), 'vybraná ji má u sebe právem');
    await vymen(z, 'dohoda');
    const ceka = async (o) => cekaSeNaPrizi((await nactiZakazky(sql, { osloveniIds: [o] }))[0]);
    assert.equal(await ceka(z.o), true);
    assert.deepEqual(await zpatky(), { ok: true, bezeZmeny: false });
    assert.equal(await ceka(z.o), false);
    const kdyZpatky = (await radek(z.o)).prize_zpet_at;
    assert.ok(kdyZpatky);
    assert.deepEqual((await udalosti(z.p)).at(-1), ['Příze od pletařky je zpátky', { akce: 'prize-zpet', pletarka_ids: [z.pl.id] }, obsluha]);
    const historie = (await udalosti(z.p)).length;
    assert.deepEqual(await zpatky(), { ok: true, bezeZmeny: true });
    assert.deepEqual([(await radek(z.o)).prize_zpet_at, (await udalosti(z.p)).length], [kdyZpatky, historie], 'druhé klepnutí nic nepřepsalo');

    // Zakázku dostala zpátky a příze k ní půjde znovu.
    assert.equal((await navrat(z)).vybrana, true);
    const o = await radek(z.o);
    assert.deepEqual([o.prize_zpet_at, o.prize_prijata_dne], [null, null]);

    // Příze, která u ní zůstala, se návratem nemění.
    const nechala = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, prize_prijata_dne: den(-3) });
    await vymen(nechala, 'chyba');
    await navrat(nechala);
    assert.equal(jenDatum((await radek(nechala.o)).prize_prijata_dne), den(-3));

    const zrusena = await potvrzena({ poptavka: { stav: 'prize_odeslana' } });
    const nedostala = await dalsi(zrusena.p, { ...BEZ_ODPOVEDI, stav: 'chyba' });
    await zrusPoptavku(zrusena.p);
    assert.deepEqual([await stavy(zrusena.o, nedostala.o), await ceka(zrusena.o), await ceka(nedostala.o)], [['zrusena', 'zrusena'], true, false],
      'přízi měla jen vybraná, i když zrušené jsou ve stejném čase');
    assert.deepEqual(await prizeJeZpatky(sql, { poptavkaId: zrusena.p.id, osloveniId: zrusena.o }), { ok: true, bezeZmeny: false }, 'i u uzavřené poptávky');
    const bezPrize = await potvrzena();
    await vymen(bezPrize, 'chyba');
    assert.deepEqual(await prizeJeZpatky(sql, { poptavkaId: bezPrize.p.id, osloveniId: bezPrize.o }), konflikt('prize'), 'příze k ní nešla');
    assert.ok(PREKAZKY_VYBERU.prize);
    assert.deepEqual(await prizeJeZpatky(sql, { poptavkaId: bezPrize.p.id, osloveniId: z.o }), { chyba: 'nenalezeno' });
    assert.deepEqual(await prizeJeZpatky(sql, { osloveniId: null }), { chyba: 'nenalezeno' });
  });

  // ── Souběhy ──────────────────────────────────────────────────

  test('výběr × vrácení u téže pletařky: projde, kdo je na řadě, druhý to pozná', async () => {
    const z = await pripad({ stav: 'nabidla', rozhodnuto_at: null });
    const [vybrala, vratila] = await soubeh(sql, zamekPoptavky(z.p), [(db) => vyber(z, schranka(), {}, db), (db) => vrat(z, 'omyl', schranka(), {}, db)]);
    assert.deepEqual([vybrala.ok, vratila.ok, await stavy(z.o)], [true, true, ['nabidla']]);
    assert.equal((await zaznam(z.p)).zhotovitel, '');

    const opacne = await soubeh(sql, zamekPoptavky(z.p), [(db) => vrat(z, 'omyl', schranka(), {}, db), (db) => vyber(z, schranka(), {}, db)]);
    assert.deepEqual([opacne[0], opacne[1].ok, await stavy(z.o)], [konflikt('bez-vyberu'), true, ['vybrana']]);
  });

  test('výběr jiné × vrácení: vybrat jde až po vrácení; omluva se vynechá té, kterou mezitím uzavřel nový výběr', async () => {
    const z = await pripad({ profil: { prijmeni: 'Vybraná' } });
    const jina = { p: z.p, ...await nevybrana(z.p, {}, { prijmeni: 'Druhá' }) };
    const drive = await soubeh(sql, zamekPoptavky(z.p), [(db) => vyber(jina, schranka(), {}, db), (db) => vrat(z, 'omyl', schranka(), {}, db)]);
    assert.deepEqual([drive[0], drive[1].ok, await stavy(z.o, jina.o)], [konflikt('vybrana'), true, ['nabidla', 'nabidla']]);

    // Vrácení po commitu drží e-mail, než výběr jiné doběhne.
    const znovu = await pripad({ profil: { prijmeni: 'Vybraná' } });
    const dalsiJina = { p: znovu.p, ...await nevybrana(znovu.p, {}, { prijmeni: 'Druhá' }) };
    const [post, postVyberu] = [schranka(), schranka()];
    const uzavreni = Promise.withResolvers();
    const [vratila, vybrala] = await soubeh(sql, zamekPoptavky(znovu.p), [
      async (db) => {
        // Než se e-mail pošle, zeptá se odesílatel na značku e-shopu: tam počká.
        return vrat(znovu, 'omyl', post, { napsatOstatnim: true, znacka: async (id) => { await uzavreni.promise; return znackaProPletarky(id); } }, db);
      },
      async (db) => { try { return await vyber(dalsiJina, postVyberu, {}, db); } finally { uzavreni.resolve(); } },
    ]);
    assert.deepEqual([vratila.ok, vybrala.ok, await stavy(znovu.o, dalsiJina.o)], [true, true, ['nevybrana', 'vybrana']]);
    assert.deepEqual([post.odeslane.length, vratila.emaily], [0, { odeslano: 0, chyby: [] }], '„zatím ji nemá nikdo“ už není pravda');
    assert.deepEqual(dostaly(postVyberu, znovu.pl, dalsiJina.pl), ['Druhá: Vybrali jsme vás', 'Vybraná: Zakázku jsme zadali jinde']);
  });

  test('výměna a hned návrat, návrat a hned výměna: e-mail, který už neplatí, neodejde', async () => {
    // Po zápisu se odesílatel ptá na značku e-shopu: v té chvíli proběhne druhá akce celá.
    const mezitim = (druha) => ({ znacka: async (id) => { await druha(); return znackaProPletarky(id); } });
    const z = await potvrzena({ profil: { prijmeni: 'Původní' } });
    const jina = await nevybrana(z.p, {}, { prijmeni: 'Druhá' });
    const [a, b] = [schranka(), schranka()];
    const vymenila = await vymen(z, 'chyba', a, { napsatOstatnim: true, ...mezitim(() => navrat(z, b)) });
    assert.deepEqual([vymenila.emaily, a.odeslane.length, await stavy(z.o, jina.o)], [{ odeslano: 0, chyby: [] }, 0, ['vybrana', 'nevybrana']]);
    assert.deepEqual(dostaly(b, z.pl, jina.pl), ['Původní: Zakázka pokračuje', 'Druhá: Zakázku jsme zadali jinde']);
    await vymen(z, 'chyba');
    const [c, d] = [schranka(), schranka()];
    const vratila = await navrat(z, c, mezitim(() => vymen(z, 'chyba', d)));
    assert.deepEqual([vratila.emaily, c.odeslane.length, await stavy(z.o, jina.o)], [{ odeslano: 0, chyby: [] }, 0, ['zrusena', 'nabidla']]);
    assert.deepEqual(dostaly(d, z.pl, jina.pl), ['Původní: Zakázku zadáme jinde']);
  });

  test('vrácení počká i na změnu oslovení, která poptávku nezamkla', async () => {
    const z = await pripad();
    const [vratila] = await soubeh(sql, (tx) => tx`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${z.o}`, [(db) => vrat(z, 'omyl', schranka(), {}, db)]);
    assert.deepEqual([vratila, await stavy(z.o)], [konflikt('bez-vyberu'), ['zrusena']]);
  });

  test('dvojklik na vrácení, výměnu i návrat: druhé klepnutí nic nezmění', async () => {
    const vraceni = await pripad();
    const vymena = await potvrzena();
    const [a, b] = [schranka(), schranka()];
    const prvni = await soubeh(sql, zamekPoptavky(vraceni.p), [(db) => vrat(vraceni, 'omyl', a, {}, db), (db) => vrat(vraceni, 'omyl', b, {}, db)]);
    assert.deepEqual([prvni[0].ok, prvni[1], a.odeslane.length, b.odeslane.length, (await udalosti(vraceni.p)).length], [true, konflikt('bez-vyberu'), 1, 0, 1]);
    const [c, d] = [schranka(), schranka()];
    const druhe = await soubeh(sql, zamekPoptavky(vymena.p), [(db) => vymen(vymena, 'chyba', c, {}, db), (db) => vymen(vymena, 'vratila', d, {}, db)]);
    assert.deepEqual([druhe[0].ok, druhe[1], c.odeslane.length, d.odeslane.length], [true, konflikt('bez-vyberu'), 1, 0]);
    assert.equal((await radek(vymena.o)).duvod_zruseni, 'chyba', 'platí první důvod');
    const treti = await soubeh(sql, zamekPoptavky(vymena.p), [(db) => navrat(vymena, c, {}, db), (db) => navrat(vymena, d, {}, db)]);
    assert.deepEqual([treti[0].ok, treti[1], c.odeslane.length, d.odeslane.length], [true, konflikt('stav'), 2, 0]);
  });

  test('výběr × souhlas v zaplacené zakázce: závazné potvrzení odejde právě jednou v každém pořadí', async () => {
    const zalozena = () => pripad({ ...ZAPLACENA, stav: 'nabidla', rozhodnuto_at: null, podminky_verze: null, profil: { souhlas: false, prijmeni: 'Vybraná' } });
    const souhlas = async (z, s, db = sql) => {
      const { uzivatelId: _kdo, ...zpracovani } = s.volby;
      const v = await ulozSouhlas(db, { id: z.pl.id }, { verze: ZNENI, podminky: true, vlastnictvi: true, prohlaseni: true }, {
        zdroj: 'ucet', now: NOW, zpracuj: (spojeni, volby) => zpracujZakazky(spojeni, { ...volby, ...zpracovani, push }), log: s.volby.log,
      });
      await v.pozadi;
      return v;
    };
    const potvrzeni = (s) => s.odeslane.filter((e) => e.subject.startsWith('Závazné potvrzení')).length;
    const ma = async (z, s, popis) => {
      assert.deepEqual([potvrzeni(s), (await radek(z.o)).potvrzeno_at !== null, await zpravy(z.o)], [1, true, ['potvrzeni']], popis);
      assert.equal(s.odeslane.filter((e) => e.subject.startsWith('Vybrali')).length, 1, popis);
    };

    // Souhlas celý během výběru, který čeká na poptávku: vybraná ještě není, potvrdí ji výběr.
    const a = await zalozena();
    const sa = schranka();
    const drzi = await drzet(zamekPoptavky(a.p));
    try {
      const behem = vyber(a, sa);
      assert.equal((await souhlas(a, sa)).ok, true);
      assert.equal(sa.odeslane.length, 0, 'nevybrané se nic neposílá');
      await drzi.pustit();
      assert.equal((await behem).ok, true);
    } finally {
      await drzi.konec();
    }
    await ma(a, sa, 'souhlas dřív');

    // Výběr celý během souhlasu, který čeká na profil: potvrdí ji až souhlas.
    const b = await zalozena();
    const sb = schranka();
    const [dala, vybrala] = await soubeh(sql, (tx) => tx`SELECT id FROM pletarky WHERE id = ${b.pl.id} FOR UPDATE`, [
      (db) => souhlas(b, sb, db),
      async (db) => {
        const v = await vyber(b, sb);
        assert.equal(potvrzeni(sb), 0, 'bez souhlasu ještě ne');
        // Pomocník čeká, až i druhá práce uvázne na zámku.
        await db`SELECT id FROM pletarky WHERE id = ${b.pl.id} FOR SHARE`;
        return v;
      },
    ]);
    assert.deepEqual([dala.ok, vybrala.ok], [true, true]);
    await ma(b, sb, 'výběr dřív');

    // Souhlas mezi e-mailem o výběru a zpracováním po něm: potvrdí ho souhlas, výběr už ne.
    const c = await zalozena();
    const sc = schranka();
    assert.equal((await vyber(c, sc, { cekej: async () => { await souhlas(c, sc); } })).ok, true);
    await ma(c, sc, 'souhlas uprostřed');
  });

  test('vrácení × Nespolupracuje: nabídka pletařky, která skončila, se neotevře v žádném pořadí', async () => {
    const zalozena = async () => {
      const z = await pripad();
      const jina = await nevybrana(z.p);
      // Její jiná otevřená zakázka: na ní změna stavu uvázne, když už drží profil.
      const jinde = await osloveni(await poptavka(), jina.pl);
      return { ...z, jina, jinde };
    };
    const skonci = (z, db) => nastavStav(db, z.jina.pl.id, 'nespolupracuje', { uzivatelId: obsluha });

    const a = await zalozena();
    const [skoncila, vratila] = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky_pletarky WHERE id = ${a.jinde} FOR UPDATE`,
      [(db) => skonci(a, db), (db) => vrat(a, 'omyl', schranka(), { napsatOstatnim: true }, db)]);
    assert.deepEqual([skoncila.zruseno, vratila.otevreno, vratila.emaily.odeslano, await stavy(a.o, a.jina.o)], [1, 1, 1, ['nabidla', 'zrusena']], 'skončila dřív');

    const b = await zalozena();
    const opacne = await soubeh(sql, zamekPoptavky(b.p), [
      (db) => vrat(b, 'omyl', schranka(), {}, db),
      async (db) => { await db`SELECT 1 FROM poptavky WHERE id = ${b.p.id} FOR SHARE`; return skonci(b, db); },
    ]);
    assert.deepEqual([opacne[0].ok, opacne[1].zruseno, await stavy(b.o, b.jina.o)], [true, 2, ['nabidla', 'zrusena']], 'skončila potom');
  });

  test('výměna × zrušení poptávky: původní dostane jeden e-mail', async () => {
    const zalozena = async () => {
      const z = await potvrzena({ poptavka: { stav: 'prize_odeslana' }, profil: { prijmeni: 'Původní' } });
      return { ...z, jina: await nevybrana(z.p, {}, { prijmeni: 'Druhá' }) };
    };
    const zrus = async (z, s, db) => poZruseniPoptavky(db, z.p.id, await zrusPoptavku(z.p, db), s.volby);

    const a = await zalozena();
    const sa = schranka();
    const [, vymenila] = await soubeh(sql, zamekPoptavky(a.p), [(db) => zrus(a, sa, db), (db) => vymen(a, 'chyba', sa, {}, db)]);
    assert.deepEqual([vymenila, dostaly(sa, a.pl, a.jina.pl), await stavy(a.o, a.jina.o)], [konflikt('uzavrena'), ['Původní: Zakázka byla zrušena'], ['zrusena', 'nevybrana']]);
    assert.equal((await radek(a.o)).duvod_zruseni, '');

    const b = await zalozena();
    const sb = schranka();
    await soubeh(sql, zamekPoptavky(b.p), [(db) => vymen(b, 'chyba', sb, {}, db), (db) => zrus(b, sb, db)]);
    assert.deepEqual([dostaly(sb, b.pl, b.jina.pl).sort(), await stavy(b.o, b.jina.o)], [['Druhá: Poptávka už není aktuální', 'Původní: Zakázku zadáme jinde'], ['zrusena', 'zrusena']]);
    assert.equal((await radek(b.o)).duvod_zruseni, 'chyba', 'zrušení důvod nepřepsalo');
  });

  test('výměna × závazné potvrzení: co se odesílá, se dokončí a výměna počká; po výměně už neodejde', async () => {
    const zpracuj = (z, s, db = sql) => {
      const { uzivatelId: _kdo, ...volby } = s.volby;
      return zpracujZakazky(db, { osloveniIds: [z.o], ...volby, push });
    };
    const a = await pripad({ ...ZAPLACENA, profil: { prijmeni: 'Původní' } });
    let behem;
    const sa = schranka({ pred: async () => { behem = await vymen(a, 'chyba'); } });
    await zpracuj(a, sa);
    assert.deepEqual([behem, await stavy(a.o), dostaly(sa, a.pl)], [{ chyba: 'bezi' }, ['vybrana'], ['Původní: Závazné potvrzení']]);
    const potom = schranka();
    assert.equal((await vymen(a, 'chyba', potom)).ok, true);
    assert.ok(mail(potom).includes('Zaplatíme vám část odměny'), 'smlouva už platila');

    const b = await pripad(ZAPLACENA);
    const [sb, sVymenou] = [schranka(), schranka()];
    await soubeh(sql, zamekPoptavky(b.p), [(db) => vymen(b, 'chyba', sVymenou, {}, db), (db) => zpracuj(b, sb, db)]);
    assert.deepEqual([sb.odeslane.length, sVymenou.odeslane.length, (await radek(b.o)).potvrzeno_at, await zpravy(b.o)], [0, 1, null, []]);
  });

  test('štítek × vrácení a výměna: vydaný štítek vrácení zastaví, vyměněné pletařce se žádný nevydá', async () => {
    const spravce = { id: null, is_admin: true, access: { 'ucetnictvi.poptavky-vse': true }, can: () => true };
    const vydej = async (z, db) => {
      const pozadavky = [];
      const v = await vytvorStitek(db, {
        pletarkaId: z.pl.id, user: spravce, env: { PACKETA_API_PASSWORD: 'testovaci-heslo-0123456789' },
        udaje: udajeStitkuZFormulare({
          klic: crypto.randomUUID(), jmeno: 'Drahomíra', prijmeni: 'Smyšlená', email: z.pl.email, telefon: '', misto_id: '12345', misto_nazev: 'Praha 7, Dělnická 1',
          hodnota: '1250', hmotnost: '0,8', poptavka_id: z.p.id,
        }).udaje,
        fetchImpl: async (url) => {
          pozadavky.push(url);
          return new Response('<?xml version="1.0" encoding="utf-8"?><response><status>ok</status><result><id>1234567890</id><barcode>Z1234567890</barcode><barcodeText>Z 1234567890</barcodeText></result></response>');
        },
      });
      return { ...v, pozadavku: pozadavky.length };
    };
    const heslo = process.env.PACKETA_API_PASSWORD;
    process.env.PACKETA_API_PASSWORD = 'testovaci-heslo-0123456789';
    try {
      const a = await pripad();
      const [vydala, vratila] = await soubeh(sql, zamekPoptavky(a.p), [(db) => vydej(a, db), (db) => vrat(a, 'omyl', schranka(), {}, db)]);
      assert.deepEqual([vydala.ok, vratila, await stavy(a.o)], [true, konflikt('stitek'), ['vybrana']]);

      const b = await pripad();
      const [vratila2, vydala2] = await soubeh(sql, zamekPoptavky(b.p), [(db) => vrat(b, 'omyl', schranka(), {}, db), (db) => vydej(b, db)]);
      assert.deepEqual([vratila2.ok, vydala2], [true, { chyba: 'zakazka', pozadavku: 0 }], 'Zásilkovna se nevolala');

      const c = await pripad(ZAPLACENA);
      const jina = { p: c.p, ...await nevybrana(c.p) };
      const [vymenila, vybrala, vydala3] = await soubeh(sql, zamekPoptavky(c.p), [
        (db) => vymen(c, 'chyba', schranka(), {}, db), (db) => vyber(jina, schranka(), {}, db), (db) => vydej(c, db),
      ]);
      assert.deepEqual([vymenila.ok, vybrala.ok, vydala3], [true, true, { chyba: 'zakazka', pozadavku: 0 }], 'zakázku má jiná');
      assert.equal((await sql`SELECT 1 FROM pletarky_stitky WHERE poptavka_id = ANY(${[b.p.id, c.p.id]})`).length, 0, 'po odmítnutém štítku nezůstal řádek');
    } finally {
      if (heslo === undefined) delete process.env.PACKETA_API_PASSWORD; else process.env.PACKETA_API_PASSWORD = heslo;
    }
  });

  test('výběr jiné × návrat původní: vybraná je vždycky jen jedna', async () => {
    const zalozena = async () => {
      const z = await potvrzena();
      const jina = { p: z.p, ...await nevybrana(z.p) };
      await vymen(z, 'chyba');
      return { ...z, jina };
    };
    const a = await zalozena();
    const prvni = await soubeh(sql, zamekPoptavky(a.p), [(db) => vyber(a.jina, schranka(), {}, db), (db) => navrat(a, schranka(), {}, db)]);
    assert.deepEqual([prvni[0].ok, prvni[1], await stavy(a.o, a.jina.o)], [true, konflikt('vybrana'), ['zrusena', 'vybrana']]);
    const b = await zalozena();
    const druhy = await soubeh(sql, zamekPoptavky(b.p), [(db) => navrat(b, schranka(), {}, db), (db) => vyber(b.jina, schranka(), {}, db)]);
    assert.deepEqual([druhy[0].vybrana, druhy[1], await stavy(b.o, b.jina.o)], [true, konflikt('vybrana'), ['vybrana', 'nevybrana']]);
  });
});
