// Co teď s odměnou pletařky na kartě zakázky (krokOdmeny() a dalsiKrok()
// v src/pletarky-postup.js). Hlídá se:
//
//  - každý krok: věta, tlačítko a jestli je na tahu obsluha, po převzetí i u kusu
//    na cestě, a co z toho vidí ten, kdo na Odměny pletařkám nesmí;
//  - pořadí: zaplacená → jiné číslo účtu → platba k ověření → nesouhlas → platba
//    → údaje → faktura → schválení. K platbě nic nevybízí po zaplacení, po změně
//    účtu, při nesouhlasu, ani když už za zakázku v bance nějaká platba je;
//  - kdy odměna na řadě není: před schvalitOd(), bez předání, bez nároku a když
//    balík u otevřené zakázky dopravce nemá;
//  - věta do připomínky nenese částku;
//  - Hotovou z karty označí jen ten, kdo na odměny smí, a až po zaplacení.
//
// Část nad databází potřebuje místní databázi a server, nic neodesílá a po sobě
// uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-odmeny-kroky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { S_VYUCTOVANIM, odmenyKTestu } from './pomocnici/odmeny.js';
import { verejna } from './pomocnici/verejne.js';
import { ZNACKY_KROKU, dalsiKrok, krokOdmeny, nactiZakazky } from '../src/pletarky-postup.js';
import { zrusitOdmenu, zapsatPlatbu } from '../src/pletarky-odmeny.js';
import { kc } from '../src/pletarky-dohoda.js';
import { pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

const NOW = new Date('2027-03-10T10:00:00Z');
const DNES = '2027-03-10';
const den = (n) => pridejDny(DNES, n);
const kdy = (n) => new Date(`${den(n)}T10:00:00Z`);
const cesky = (d) => `${Number(d.slice(8))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}`;
const CISLO_ZASILKY = 'Z1234567890';

/** Řádek nactiZakazky(): závazně potvrzená za 1 500 Kč, kus předaný před 6 dny a převzatý před 3, údaje k výplatě vyplněné. */
const zakazka = (data = {}) => ({
  stav_poptavky: 'odeslana_zakaznikovi', stav: 'vybrana', stav_pred: null, osloveni_id: 17, pletarka_id: 'p1', podminky_odkaz: 'https://www.pletarky-test.cz/podminky',
  cena_prace: 1500, termin: den(20), plati_do: null, odpoved_at: kdy(-30), rozhodnuto_at: kdy(-29), potvrdit_samo: true,
  potvrzeni: { cena: 1500, termin: den(20), prizeDo: den(-20), pletarkaPlatceDph: false }, potvrzeno_at: kdy(-28),
  zmeny: [], prize_prijata_dne: null, upleteno_at: kdy(-8), doplnit_text: '', zasilka_cislo: '', predano_at: kdy(-6), doruceno_at: kdy(-3), duvod_zruseni: '',
  prize_zpet_at: null, ico: '', platce_dph: false, vyuctovani_zruseno_at: null, doklad: 'doklad', udaje_chybi: [], odmena: null,
  order_id: 'o1', order_number: '2700123', order_status: 'Přijata', payment_method: 'Bankovní převod', nabidka_id: 'n1', na_miru: true, doruceni: 'zakaznik',
  prijemce_pletarka_id: null, zaplaceno_at: kdy(-29), tracking_number: '', packet_status: '', packet_status_at: null, packet_checked_at: null, prevzato_at: null,
  cislo_od: null, ma_stitek: false, zpravy: [], podminky: { verze: '2027-01-05', potvrzeno: kdy(-40), prohlaseni: true, prohlaseniDo: '2028-01-28' }, ...data,
});
/** Schválená nezaplacená odměna, jak ji nese řádek zakázky. */
const odmena = (data = {}) => ({
  id: 9, public_id: '7f0c', stav: 'schvalena', druh: 'doklad', k_vyplate: 1500, splatnost: den(11), zaplaceno: null, jiny_ucet: false, vedena_zaplacena: false,
  platba_v_bance: false, nesouhlas: false, ...data,
});
const PLATCE = Object.freeze({ platce_dph: true, potvrzeni: { cena: 1234, termin: den(20), prizeDo: den(-20), pletarkaPlatceDph: true } });

/** Mezera v částkách je nezlomitelná; v testu na ní nezáleží. */
const mezery = (text) => text.replace(/\u00A0/g, ' ');
const kratce = (k) => k && { kod: k.kod, text: mezery(k.text), naliehave: k.naliehave, tlacitko: k.tlacitko?.kod ?? null };
const krok = (z, { smiOdmeny = true, now = NOW } = {}) => dalsiKrok(z, { now, smiOdmeny });

const SPLATNOST = cesky(den(11));
const JINY_UCET = 'Pletařka mezitím změnila číslo účtu. Ověřte ho s ní, zrušte doklad a schvalte odměnu znovu.';
const OVERTE = 'Faktura je vedená jako zaplacená, platba v bance ale chybí. Než zaplatíte, ověřte, jestli peníze už neodešly.';
const PLATBA_V_BANCE = 'V bance už je za tuhle zakázku platba. Než zaplatíte, podívejte se na ni.';
const NESEDI = 'Pletařka píše, že v dokladu něco nesedí.';
/** [popis, čím se řádek liší, kód, věta, tlačítko, je na tahu obsluha, věta do připomínky (když je jiná)], v pořadí, ve kterém vyhrávají. */
const KROKY = [
  ['zaplacená', { odmena: odmena({ zaplaceno: den(-1) }) }, 'odmena-zaplacena', 'Odměna je zaplacená. Označte poptávku jako Hotovou.', 'hotova', true],
  ['zapsaná přes Už vyplaceno', { odmena: odmena({ druh: 'drive', splatnost: null, zaplaceno: den(-9) }) }, 'odmena-zaplacena',
    'Odměna je zaplacená. Označte poptávku jako Hotovou.', 'hotova', true],
  ['bez odměny', { odmena: odmena({ stav: 'neni', druh: null, k_vyplate: 0, splatnost: null }) }, 'odmena-zaplacena',
    'Zakázka je bez odměny. Označte poptávku jako Hotovou.', 'hotova', true],
  ['účet se od schválení změnil', { odmena: odmena({ jiny_ucet: true }) }, 'odmena-ucet', JINY_UCET, 'odmena', true],
  ['faktura vedená jako zaplacená, platba nikde', { odmena: odmena({ druh: 'faktura', vedena_zaplacena: true }) }, 'odmena-overit', OVERTE, 'odmena', true],
  ['platba v bance, která k ní přiřazená není', { odmena: odmena({ platba_v_bance: true }) }, 'odmena-overit', PLATBA_V_BANCE, 'odmena', true],
  ['v dokladu něco nesedí', { odmena: odmena({ nesouhlas: true }) }, 'odmena-nesouhlas', `${NESEDI} Domluvte se s ní, zaplatit máte do ${SPLATNOST}.`, 'odmena', true, NESEDI],
  ['schválená', { odmena: odmena() }, 'odmena-platba', `Zaplaťte 1 500 Kč do ${SPLATNOST}. QR kód je u odměny.`, 'odmena', true,
    `Zaplaťte odměnu do ${SPLATNOST}. QR kód je u odměny.`],
  ['nevyplnila údaje', { udaje_chybi: ['jmeno', 'ucet'] }, 'odmena-udaje', 'Pletařka ještě nevyplnila, kam peníze poslat.', 'udaje-vyplaty', false],
  ['vlastní faktura', { doklad: 'faktura' }, 'odmena-faktura', 'Čekáme na její fakturu na 1 500 Kč. Až přijde, přiřaďte ji.', 'schvalit-odmenu', false,
    'Čekáme na její fakturu. Až přijde, přiřaďte ji.'],
  ['ke schválení', {}, 'odmena', `Schvalte odměnu 1 500 Kč, zaplatit ji máte do ${SPLATNOST}.`, 'schvalit-odmenu', true, `Schvalte odměnu, zaplatit ji máte do ${SPLATNOST}.`],
];
const VYRIZUJE = 'Kus je předaný. Odměnu vyřizuje ten, kdo má na starosti účetnictví.';

describe('co teď s odměnou', () => {
  for (const [popis, data, kod, text, tlacitko, naliehave, pripominka = text] of KROKY) {
    test(`${popis}: ${kod}`, () => {
      const z = zakazka(data);
      const k = krok(z);
      assert.deepEqual(kratce(k), { kod, text, naliehave, tlacitko });
      assert.deepEqual([k.zprava, k.pripominka, k.poznamka], [null, null, ''], 'pletařce ani obsluze sám nic neposílá');
      assert.equal(krokOdmeny(z, { now: NOW }).textPripominky, pripominka);
      assert.ok(!/\d[\s\u00A0]*Kč/.test(pripominka), 'připomínka svítí i na zamčeném telefonu, částka do ní nepatří');

      // Bez práva jen, že ji vyřizuje někdo jiný, nakonec že je zaplacená. Bez tlačítka, částky a dne.
      const bez = krok(z, { smiOdmeny: false });
      assert.deepEqual(kratce(bez), kod === 'odmena-zaplacena' ? { kod, text, naliehave: true, tlacitko: null }
        : { kod: 'odmena-vyrizuje', text: VYRIZUJE, naliehave: false, tlacitko: null });
      assert.deepEqual(dalsiKrok(z, { now: NOW }), bez, 'kdo se nezeptá na právo, nic navíc nedostane');
    });

    test(`${popis}: totéž u kusu, který si zákazník ještě nepřevzal`, () => {
      const z = zakazka({ predano_at: kdy(-16), doruceno_at: null, ...data });
      const od16 = { kod: 'na-ceste', naliehave: true, tlacitko: null };
      const prvni = 'Zjistěte, jestli zákazník balík převzal, a zapište ten den na kartě.';
      const naCeste = { ...z, na_miru: false };
      const splatnost = cesky(den(14));
      // Splatnost je tady z předání, schválená odměna má svou.
      const veta = kod === 'odmena' ? text.replace(SPLATNOST, splatnost) : text;
      assert.deepEqual(kratce(krok(naCeste)), { ...od16, ...(kod === 'odmena-zaplacena' ? { text: prvni } : { text: `${prvni} ${veta}`, tlacitko }) });
      assert.deepEqual(krok(naCeste).pripominka, { klic: 'nedoruceny', text: prvni }, 'připomínka o odměně nemluví');
      assert.deepEqual(kratce(krok(naCeste, { smiOdmeny: false })), { ...od16, text: prvni });
      assert.deepEqual(krok(naCeste, { smiOdmeny: false }).pripominka, { klic: 'nedoruceny', text: prvni });
    });
  }

  test('pořadí: každá dvojice naráz, vyhraje dřívější', () => {
    const [ZAPLACENA, , NENI, UCET, VEDENA, V_BANCE, NESOUHLAS, PLATBA] = KROKY.map(([, data]) => data.odmena);
    const spolu = (...odmeny) => krok(zakazka({ udaje_chybi: ['ucet'], doklad: 'faktura', odmena: Object.assign({}, ...odmeny.reverse()) })).kod;
    assert.equal(spolu({ ...PLATBA }), 'odmena-platba', 'schválené už nechybějící údaje ani druh dokladu nic nedělají');
    const vsechno = { jiny_ucet: true, vedena_zaplacena: true, platba_v_bance: true, nesouhlas: true };
    assert.equal(krok(zakazka({ odmena: { ...UCET, ...vsechno } })).kod, 'odmena-ucet');
    assert.equal(krok(zakazka({ odmena: { ...VEDENA, platba_v_bance: true, nesouhlas: true } })).text, OVERTE);
    assert.equal(krok(zakazka({ odmena: { ...V_BANCE, nesouhlas: true } })).kod, 'odmena-overit');
    assert.equal(krok(zakazka({ odmena: { ...NESOUHLAS, zaplaceno: den(-1) } })).kod, 'odmena-zaplacena', 'zaplaceno: k platbě ani k domluvě už nevybízí');
    assert.equal(krok(zakazka({ odmena: { ...ZAPLACENA, ...vsechno } })).kod, 'odmena-zaplacena');
    assert.equal(krok(zakazka({ odmena: { ...NENI, ...vsechno } })).kod, 'odmena-zaplacena');
    assert.equal(krok(zakazka({ udaje_chybi: ['ucet'], doklad: 'faktura' })).kod, 'odmena-udaje');
  });

  test('částky: podle dohody, s DPH jen plátkyni, na haléře; neznámá se nevymýšlí', () => {
    const text = (data) => mezery(krok(zakazka(data)).text);
    assert.equal(text({ zmeny: [{ cena: 1800, termin: den(30) }] }), `Schvalte odměnu 1 800 Kč, zaplatit ji máte do ${SPLATNOST}.`);
    assert.equal(text({ doklad: 'faktura', ...PLATCE }), 'Čekáme na její fakturu na 1 493,14 Kč. Až přijde, přiřaďte ji.');
    assert.equal(text({ doklad: 'faktura', ...PLATCE, platce_dph: false }), 'Čekáme na její fakturu na 1 234 Kč. Až přijde, přiřaďte ji.');
    assert.equal(text({ odmena: odmena({ druh: 'faktura', k_vyplate: 1827.1 }) }), `Zaplaťte 1 827,10 Kč do ${SPLATNOST}. QR kód je u odměny.`);
    const bezCeny = { potvrzeni: null, potvrzeno_at: null, potvrdit_samo: false, cena_prace: null, termin: null };
    assert.equal(text(bezCeny), `Schvalte odměnu, zaplatit ji máte do ${SPLATNOST}.`);
    assert.equal(text({ ...bezCeny, doklad: 'faktura' }), 'Čekáme na její fakturu. Až přijde, přiřaďte ji.');
    assert.deepEqual([1500, 1234567, 1827.1, 0.5].map((n) => mezery(kc(n))), ['1 500 Kč', '1 234 567 Kč', '1 827,10 Kč', '0,50 Kč']);
  });

  test('na cestě: odměna se přidá, až je na řadě; vracející se balík do té doby řekne odkdy', () => {
    const naCeste = (data) => zakazka({ doruceno_at: null, tracking_number: CISLO_ZASILKY, packet_checked_at: NOW, packet_status: 'departed', ...data });
    const text = (data, volby) => mezery(krok(naCeste(data), volby).text);
    const veta = `Schvalte odměnu 1 500 Kč, zaplatit ji máte do ${cesky(den(14))}.`;
    assert.equal(text({ predano_at: kdy(-15) }), 'Balík je na cestě k zákazníkovi.');
    assert.equal(krok(naCeste({ predano_at: kdy(-15) })).tlacitko, null);
    assert.equal(text({ predano_at: kdy(-16) }), `Zákazník balík nepřevzal ani po 16 dnech. ${veta}`);

    const vraci = 'Balík se od zákazníka vrací. Domluvte se s ním, a když kus pošlete znovu, zapište nové číslo zásilky.';
    assert.equal(text({ packet_status: 'returned' }), `${vraci} Odměnu dostane i tak, schválit ji půjde ${cesky(den(10))}.`);
    assert.equal(krok(naCeste({ packet_status: 'returned' })).tlacitko, null, 'schválit ještě nejde');
    assert.equal(text({ packet_status: 'returned' }, { smiOdmeny: false }), vraci);
    assert.equal(text({ packet_status: 'returned', predano_at: kdy(-16) }), `${vraci} ${veta}`);
    assert.equal(text({ packet_status: 'returned', odmena: odmena({ zaplaceno: den(-1) }) }), vraci, 'po zaplacení už nic');
    assert.equal(text({ packet_status: 'returned', odmena: odmena({ stav: 'neni', splatnost: null }) }), vraci);
    assert.equal(text({ packet_status: 'returned', predano_at: null }), vraci, 'bez dne předání není od čeho počítat');
    assert.deepEqual(krok(naCeste({ packet_status: 'returned' })).pripominka, { klic: `vraceny:${CISLO_ZASILKY}`, text: vraci });

    // Schválit jde i tak (převzetí se jen nezapsalo) a zaplatit se musí, i když je balík klidně na cestě.
    const klid = krok(naCeste({ predano_at: kdy(-2), odmena: odmena() }));
    assert.deepEqual(kratce(klid), { kod: 'na-ceste', text: `Balík je na cestě k zákazníkovi. Zaplaťte 1 500 Kč do ${SPLATNOST}. QR kód je u odměny.`, naliehave: true, tlacitko: 'odmena' });
    assert.equal(klid.pripominka, null);
  });

  test('na cestě: tlačítko kroku má přednost před tlačítkem odměny', () => {
    const neznama = krok(zakazka({ doruceno_at: null, predano_at: kdy(-16), tracking_number: CISLO_ZASILKY, packet_checked_at: NOW }));
    assert.match(neznama.text, /^Zásilkovna o zásilce Z 123 456 7890 nic neví\. Zkontrolujte číslo\. Schvalte odměnu /);
    assert.equal(neznama.tlacitko.kod, 'schvalit-odmenu');
    const zrusena = krok(zakazka({ doruceno_at: null, tracking_number: CISLO_ZASILKY, packet_status: 'cancelled', odmena: odmena() }));
    assert.equal(zrusena.tlacitko.kod, 'cislo-zasilky');
    assert.match(mezery(zrusena.text), /kdy ho zákazník převzal\. Zaplaťte 1 500 Kč do /);
  });

  test('odměna není na řadě: bez nároku, bez dne předání, před 16. dnem a u balíku, který dopravce nemá', () => {
    const NENI = [
      ['kus ještě neodešel', { stav_poptavky: 'prize_odeslana', predano_at: null, doruceno_at: null }],
      ['předaná dřív než před 16 dny', { predano_at: kdy(-15), doruceno_at: null }],
      ['otevřená bez dne předání', { predano_at: null, doruceno_at: null }],
      ['dopravce zná jen data zásilky', { predano_at: kdy(-20), doruceno_at: null, tracking_number: CISLO_ZASILKY, packet_status: 'received data' }],
      ['zásilka je zrušená', { predano_at: kdy(-20), doruceno_at: null, tracking_number: CISLO_ZASILKY, packet_status: 'cancelled' }],
      ['nevybraná', { stav: 'nevybrana' }],
      ['odstoupení pro prodlení', {
        stav: 'zrusena', stav_poptavky: 'objednana', duvod_zruseni: 'neozyva', predano_at: null, doruceno_at: null, upleteno_at: null, rozhodnuto_at: kdy(-1),
        potvrzeni: { cena: 1500, termin: den(-16), prizeDo: den(-40) },
      }],
    ];
    for (const [popis, data] of NENI) assert.equal(krokOdmeny(zakazka(data), { now: NOW }), null, popis);
    // Dopravce balík nemá, ale zákazník kus převzal: poslala ho jinak.
    assert.equal(krokOdmeny(zakazka({ tracking_number: CISLO_ZASILKY, packet_status: 'received data' }), { now: NOW }).kod, 'odmena');
  });

  test('uzavřená, zrušená a vyměněná: karta o odměně mlčí, krok odměny ale pořád je', () => {
    const UZAVRENE = [
      ['hotová', { stav_poptavky: 'hotova' }, 'odmena'],
      ['hotová bez dne předání i převzetí', { stav_poptavky: 'hotova', predano_at: null, doruceno_at: null }, 'odmena-predani'],
      ['hotová, balík podle dopravce nemá', {
        stav_poptavky: 'hotova', predano_at: kdy(-20), doruceno_at: null, tracking_number: CISLO_ZASILKY, packet_status: 'received data',
      }, 'odmena'],
      ['zrušená po předání', { stav: 'zrusena', stav_poptavky: 'zrusena', stav_pred: 'odeslana_zakaznikovi', rozhodnuto_at: kdy(-1) }, 'odmena'],
      ['zrušená s rozpleteným kusem', {
        stav: 'zrusena', stav_poptavky: 'zrusena', stav_pred: 'prize_odeslana', predano_at: null, doruceno_at: null, upleteno_at: null, rozhodnuto_at: kdy(-1), udaje_chybi: ['ucet'],
      }, 'odmena-cast'],
      ['vyměněná po dohodě', {
        stav: 'zrusena', stav_poptavky: 'prize_odeslana', stav_pred: 'prize_odeslana', duvod_zruseni: 'dohoda', predano_at: null, doruceno_at: null, rozhodnuto_at: kdy(-1),
      }, 'odmena-cast'],
      ['vyměněná, schválená odměna', { stav: 'zrusena', stav_poptavky: 'prize_odeslana', stav_pred: 'prize_odeslana', duvod_zruseni: 'chyba', odmena: odmena() }, 'odmena-platba'],
    ];
    for (const [popis, data, kod] of UZAVRENE) {
      const z = zakazka({ order_status: 'Vyřízena', ...data });
      assert.equal(krokOdmeny(z, { now: NOW })?.kod, kod, popis);
      if (popis.startsWith('hotová') || z.stav === 'zrusena') assert.equal(krok(z), null, popis);
    }
    assert.equal(krokOdmeny(zakazka(UZAVRENE[1][1]), { now: NOW }).text, 'Zapište, kdy pletařka kus předala, nebo kdy ho zákazník převzal.');
    assert.equal(krokOdmeny(zakazka(UZAVRENE[4][1]), { now: NOW }).text, 'Domluvte se na části odměny a schvalte ji.');
    // Hotová s otevřenou objednávkou mluví jen o ní.
    assert.equal(krok(zakazka({ stav_poptavky: 'hotova' })).kod, 'objednavka-nevyrizena');
  });

  test('stornovaná objednávka má přednost, i když se čeká na odměnu', () => {
    assert.equal(krok(zakazka({ order_status: 'Stornována' })).kod, 'stornovana');
  });

  test('značka do seznamu: u každého kroku odměny, který je na obsluze', () => {
    for (const [popis, data] of KROKY) {
      const k = krok(zakazka(data));
      assert.equal(Boolean(ZNACKY_KROKU[k.kod]), k.naliehave, popis);
    }
    assert.ok(!('odmena-vyrizuje' in ZNACKY_KROKU), 'kdo na odměny nesmí, se značkou neobtěžuje');
  });

  test('texty: žádná pomlčka a žádná díra', () => {
    for (const [popis, data] of KROKY) {
      for (const smiOdmeny of [true, false]) {
        const k = krok(zakazka(data), { smiOdmeny });
        for (const t of [k.text, k.tlacitko?.text ?? '', krokOdmeny(zakazka(data), { now: NOW }).textPripominky]) assert.ok(!/[\u2014\u2013]|undefined|null|NaN/.test(t), `${popis}: ${t}`);
      }
    }
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('odměna na kartě proti serveru', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop;
  const u = {};
  const nacti = async (x) => (await nactiZakazky(sql, { osloveniIds: [x.o] }))[0];
  const kodKroku = async (x) => krokOdmeny(await nacti(x), { now: NOW })?.kod;

  before(async () => {
    await serverBezi();
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    const VSE = { 'ucetnictvi.poptavky-vse': true };
    u.sPravem = await od.clovek({ is_admin: true }, { ...VSE, 'ucetnictvi.odmeny-pletarek': true });
    u.bezPrava = await od.clovek({ is_admin: true }, VSE);
  });
  after(async () => {
    await od?.uklid();
    await sql?.end();
    await closeAll();
  });

  test('zakázka ví o nesouhlasu a o čísle účtu, které se od schválení změnilo, samotné číslo ale nenese', async () => {
    const x = await od.zakazka(shop);
    const { id } = await od.schval(x);
    assert.equal(await kodKroku(x), 'odmena-platba');
    await sql`UPDATE pletarky_odmeny SET nesouhlas_text = 'Nesedí částka', nesouhlas_at = NOW() WHERE id = ${id}`;
    assert.equal(await kodKroku(x), 'odmena-nesouhlas');
    await sql`UPDATE pletarky_vyplatni_udaje SET ucet = '2000145399/0800', iban = 'CZ7908000000002000145399' WHERE pletarka_id = ${x.pl.id}`;
    assert.equal(await kodKroku(x), 'odmena-ucet');
    const z = await nacti(x);
    assert.deepEqual([z.odmena.jiny_ucet, z.odmena.nesouhlas], [true, true]);
    assert.ok(!/2000145399|Nesedí částka/.test(JSON.stringify(z)), 'jen ano, nebo ne');
    // Bez účtu v údajích není s čím porovnat, smazané údaje změna účtu nejsou.
    await sql`UPDATE pletarky_vyplatni_udaje SET ucet = '', iban = '' WHERE pletarka_id = ${x.pl.id}`;
    assert.equal((await nacti(x)).odmena.jiny_ucet, false);
    await sql`DELETE FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id}`;
    assert.equal((await nacti(x)).odmena.jiny_ucet, false);
    // Zrušená odměna: zakázka zase čeká na schválení.
    assert.equal((await zrusitOdmenu(sql, { id, duvod: 'Zkouška' })).ok, true);
    assert.equal(await kodKroku(x), 'odmena-udaje');
  });

  test('faktura vedená jako zaplacená bez platby v bance: napřed ověřit, jestli peníze neodešly', async () => {
    const x = await od.zakazka(shop, S_VYUCTOVANIM);
    const { id } = await od.schval(x);
    const { invoice_id: faktura } = await od.odmena(id);
    const oznac = (stav) => sql`UPDATE accounting_invoices SET status = ${stav} WHERE id = ${faktura}`;
    assert.equal(await kodKroku(x), 'odmena-platba');
    await oznac('Zaplacena');
    assert.equal(await kodKroku(x), 'odmena-overit');
    await oznac('Nezaplacena');
    assert.equal(await kodKroku(x), 'odmena-platba');
    // Jakmile o platbě víme, z banky nebo ze Zaplaceno jinak, není co ověřovat.
    await od.zaplat(await od.odmena(id));
    assert.equal(await kodKroku(x), 'odmena-zaplacena');
    assert.equal((await nacti(x)).odmena.vedena_zaplacena, false);

    const jinak = await od.zakazka(shop, S_VYUCTOVANIM);
    const druha = await od.schval(jinak);
    assert.equal((await zapsatPlatbu(sql, { id: druha.id, dne: DNES, duvod: 'Zkouška', now: NOW })).ok, true);
    assert.equal(await kodKroku(jinak), 'odmena-zaplacena');
    assert.equal((await nacti(jinak)).odmena.vedena_zaplacena, false);
  });

  test('platba v bance, kterou odměna za svou nemá: k druhé platbě karta nevybízí, ani po zrušení dokladu a schválení znovu', async () => {
    const x = await od.zakazka(shop);
    const { id } = await od.schval(x);
    const prvni = await od.odmena(id);
    const pohyb = await od.pohyb({ variable_symbol: prvni.vs });
    assert.equal(await kodKroku(x), 'odmena-overit', 'platba se nespárovala');
    assert.equal(krokOdmeny(await nacti(x), { now: NOW }).text, PLATBA_V_BANCE);
    assert.equal((await zrusitOdmenu(sql, { id, duvod: 'Zkouška' })).ok, true);
    assert.equal(await kodKroku(x), 'odmena', 'na platbu za zrušený doklad upozorní stránka schválení');
    const druha = await od.odmena((await od.schval(x)).id);
    assert.notEqual(druha.vs, prvni.vs);
    assert.equal(await kodKroku(x), 'odmena-overit', 'nový doklad má jiný symbol, peníze ale odešly podle starého');
    await sql`UPDATE accounting_bank_transactions SET amount = 799 WHERE id = ${pohyb}`;
    assert.equal(await kodKroku(x), 'odmena-platba', 'jiná částka k odměně nepatří');
    await sql`UPDATE accounting_bank_transactions SET amount = 800 WHERE id = ${pohyb}`;
    // Jakmile je zaplacená, řeší druhou platbu detail odměny, karta zakázku uzavře.
    await od.zaplat(druha);
    assert.equal(await kodKroku(x), 'odmena-zaplacena');
    assert.equal((await nacti(x)).odmena.platba_v_bance, false);

    // Platba za jinou zakázku téže pletařky se neplete.
    const jina = await od.zakazka(shop, { pl: x.pl });
    await od.schval(jina);
    assert.equal(await kodKroku(jina), 'odmena-platba');
  });

  test('zaplaceno i podle ručně zapsaného dne: k platbě už nic nevybízí', async () => {
    const x = await od.zakazka(shop);
    const { id } = await od.schval(x);
    assert.equal(await kodKroku(x), 'odmena-platba');
    assert.equal((await zapsatPlatbu(sql, { id, dne: DNES, duvod: 'Zkouška', now: NOW })).ok, true);
    assert.equal(await kodKroku(x), 'odmena-zaplacena');
  });

  test('Hotovou z karty označí jen ten, kdo smí na odměny, a až po zaplacení nebo bez odměny', async () => {
    const hotova = async (x, kdo) => (await kdo.post(`${await verejna(sql, `/ucetnictvi/poptavky/${x.p.id}`)}/pletarky/hotova`)).headers.get('location').split('?')[1];
    const stav = async (x) => (await sql`SELECT stav FROM poptavky WHERE id = ${x.p.id}`)[0].stav;
    const NEJDE = 'error=pletarky-zmenila-se#pletarky';
    const x = await od.zakazka(shop);
    assert.equal(await hotova(x, u.sPravem), NEJDE, 'odměna ještě schválená není');
    const { id } = await od.schval(x);
    assert.equal(await hotova(x, u.sPravem), NEJDE, 'schválená, nezaplacená');
    await od.zaplat(await od.odmena(id));
    assert.equal(await hotova(x, u.bezPrava), NEJDE, 'bez práva tlačítko na kartě není');
    assert.equal(await stav(x), 'odeslana_zakaznikovi');
    assert.equal(await hotova(x, u.sPravem), 'saved=pletarky-hotova#pletarky');
    assert.equal(await stav(x), 'hotova');
  });
});
