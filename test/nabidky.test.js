// Vydané nabídky bez serveru (src/nabidky.js): tabulka stavů a akcí včetně
// Po platnosti, parser řádků, zábor odesílání, porovnání se snímkem
// odeslání, překážky založení a pravidla poptávky (smazání, lhůta, e-shop).
//
//   node --test test/nabidky.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AKCE, STAVY_NABIDEK, KONECNE_STAVY, OTEVRENE_STAVY, ZALOZKY_NABIDEK, PREKAZKY_ZALOZENI, ZABOR_MS,
  smiAkci, jePoPlatnosti, zobrazenyStav, popisStavuNabidky, odesilaSe, radkyNabidky, celeCislo,
  snimekRadku, zmenaDodani, zmenaOdOdeslani, prekazkaZalozeni, maNabidkuPostaru, podminkaNabidek,
} from '../src/nabidky.js';
import { eshopLzeMenit, prekazkaSmazani, ridiSeNabidkou } from '../src/routes/poptavky.js';
import { LIMITY } from '../src/poptavky.js';
import { tonStavu } from '../src/stavy.js';

test('tabulka akcí odpovídá plánu etapy 2a', () => {
  const ocekavane = {
    upravit:   ['rozpracovana', 'odeslana'],
    odeslat:   ['rozpracovana', 'odeslana'],
    schvalit:  ['rozpracovana', 'odeslana'],
    odmitnout: ['odeslana'],
    zrusit:    ['rozpracovana', 'odeslana'],
  };
  assert.deepEqual(Object.keys(AKCE).sort(), Object.keys(ocekavane).sort());
  for (const [akce, stavy] of Object.entries(ocekavane)) {
    for (const [stav] of STAVY_NABIDEK) {
      assert.equal(smiAkci(stav, akce), stavy.includes(stav), `${akce} ve stavu ${stav}`);
    }
  }
  for (const stav of KONECNE_STAVY) {
    for (const akce of Object.keys(AKCE)) assert.equal(smiAkci(stav, akce), false, `${akce} v konečném stavu ${stav}`);
  }
  assert.equal(smiAkci('rozpracovana', 'neznama'), false);
  assert.deepEqual([...OTEVRENE_STAVY, ...KONECNE_STAVY].sort(), STAVY_NABIDEK.map(s => s[0]).sort());
});

test('Po platnosti: jen odeslaná s platností před dneškem', () => {
  const dnes = '2026-12-07';
  assert.equal(jePoPlatnosti({ stav: 'odeslana', plati_do: '2026-12-06' }, dnes), true);
  assert.equal(jePoPlatnosti({ stav: 'odeslana', plati_do: '2026-12-07' }, dnes), false, 'poslední den ještě platí');
  assert.equal(jePoPlatnosti({ stav: 'odeslana', plati_do: null }, dnes), false, 'bez data neplatí nikdy');
  assert.equal(jePoPlatnosti({ stav: 'rozpracovana', plati_do: '2026-01-01' }, dnes), false);
  assert.equal(jePoPlatnosti({ stav: 'schvalena', plati_do: '2026-01-01' }, dnes), false);
  // Sloupec DATE přichází z postgres.js jako Date o půlnoci UTC.
  assert.equal(jePoPlatnosti({ stav: 'odeslana', plati_do: new Date('2026-12-06T00:00:00Z') }, dnes), true);
  assert.equal(zobrazenyStav({ stav: 'odeslana', plati_do: '2026-12-06' }, dnes), 'po_platnosti');
  assert.equal(zobrazenyStav({ stav: 'odeslana', plati_do: '2026-12-08' }, dnes), 'odeslana');
  assert.equal(popisStavuNabidky('po_platnosti'), 'Po platnosti');
  assert.equal(popisStavuNabidky('schvalena'), 'Schválená');
});

test('odznak stavu nabídky má vlastní mapu a nemění ostatní', () => {
  assert.equal(tonStavu('rozpracovana', 'nabidka'), 'varovani');
  assert.equal(tonStavu('odeslana', 'nabidka'), 'info');
  assert.equal(tonStavu('po_platnosti', 'nabidka'), 'varovani');
  assert.equal(tonStavu('schvalena', 'nabidka'), 'ok');
  assert.equal(tonStavu('odmitnuta', 'nabidka'), 'chyba');
  assert.equal(tonStavu('zrusena', 'nabidka'), 'neutral');
  // Bez druhu beze změny (stejný klíč u poptávky nebo upomínky).
  assert.equal(tonStavu('zrusena'), tonStavu('zrusena', undefined));
});

test('zábor odesílání trvá minutu', () => {
  const ted = new Date('2026-12-07T10:00:00Z');
  assert.equal(odesilaSe({ odesila_od: null }, ted), false);
  assert.equal(odesilaSe({ odesila_od: new Date(ted - 10_000) }, ted), true);
  assert.equal(odesilaSe({ odesila_od: new Date(ted - ZABOR_MS) }, ted), false, 'po minutě se bere jako opuštěný');
});

test('parser řádků nabídky', () => {
  const r = radkyNabidky({
    polozka_0_nazev: ' Příze Merino ', polozka_0_sku: 'PRIZE-1', polozka_0_pocet: '3', polozka_0_cena: '1 250',
    polozka_1_nazev: '', polozka_1_cena: '999',
    polozka_10_nazev: 'Doprava', polozka_10_sku: 'DOPRAVA', polozka_10_pocet: '', polozka_10_cena: '89',
    polozka_2_nazev: 'Sleva', polozka_2_cena: '-100', polozka_2_poznamka: 'věrnostní',
  });
  assert.deepEqual(r.polozky, [
    { sku: 'PRIZE-1', nazev: 'Příze Merino', pocet: 3, cenaZaKus: 1250, poznamka: '' },
    { sku: '', nazev: 'Sleva', pocet: 1, cenaZaKus: -100, poznamka: 'věrnostní' },
    { sku: 'DOPRAVA', nazev: 'Doprava', pocet: 1, cenaZaKus: 89, poznamka: '' },
  ], 'řádek bez názvu se maže, pořadí podle čísla, prázdný počet = 1');
  assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_cena: '12.5' }).chyba, 'polozky');
  assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_pocet: '0' }).chyba, 'polozky');
  assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_cena: '20000000' }).chyba, 'polozky');
  assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_cena: '-1' }).chyba, 'soucet');
  assert.equal(radkyNabidky({ polozka_0_nazev: 'A'.repeat(LIMITY.polozkaNazev + 1) }).chyba, 'dlouhe');
  const mnoho = Object.fromEntries(Array.from({ length: LIMITY.polozek + 1 }, (_, i) => [`polozka_${i}_nazev`, `R${i}`]));
  assert.equal(radkyNabidky(mnoho).chyba, 'polozek');
  assert.deepEqual(radkyNabidky({}).polozky, []);
  assert.deepEqual(radkyNabidky({
    polozka_0_nazev: 'Práce pletařky', polozka_0_sku: 'prace', polozka_0_cena: '2500',
    polozka_1_nazev: 'Doprava', polozka_1_sku: ' Doprava ', polozka_1_cena: '89',
    polozka_2_nazev: 'Příze', polozka_2_sku: 'Prize-1', polozka_2_cena: '300',
  }).polozky.map((x) => x.sku), ['PRACE', 'DOPRAVA', 'Prize-1'], 'PRACE a DOPRAVA velkými, ostatní SKU beze změny');
  assert.equal(celeCislo('1 234'), 1234);
  assert.equal(celeCislo('-50'), -50);
  assert.equal(celeCislo('1,5'), null);
});

test('změna od posledního odeslání: řádky i součet proti snímku', () => {
  const polozky = [
    { sku: 'PRIZE-1', nazev: 'Příze', pocet: 3, cena_za_kus: 350, poznamka: 'x' },
    { sku: 'DOPRAVA', nazev: 'Doprava', pocet: 1, cena_za_kus: 89, poznamka: '' },
  ];
  const snimek = { radky: snimekRadku(polozky), soucet: 1139 };
  assert.equal(zmenaOdOdeslani(polozky, null), false, 'bez odeslání žádná změna');
  assert.equal(zmenaOdOdeslani(polozky, snimek), false);
  assert.equal(zmenaOdOdeslani([{ ...polozky[0], poznamka: 'jiná' }, polozky[1]], snimek), false, 'poznámka cenu nemění');
  assert.equal(zmenaOdOdeslani([{ ...polozky[0], cena_za_kus: 360 }, polozky[1]], snimek), true);
  assert.equal(zmenaOdOdeslani([polozky[0]], snimek), true, 'smazaný řádek');
  assert.equal(zmenaOdOdeslani([polozky[1], polozky[0]], snimek), true, 'jiné pořadí je jiná nabídka');
  // Snímek z JSONB: čísla můžou přijít jako řetězce.
  assert.equal(zmenaOdOdeslani(polozky, { radky: snimek.radky.map(r => ({ ...r, cena: String(r.cena) })), soucet: '1139' }), false);
});

test('změna od posledního odeslání: termín dodání proti snímku', () => {
  const polozky = [{ sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1, cena_za_kus: 968, poznamka: '' }];
  const snimek = { radky: snimekRadku(polozky), soucet: 968 };
  const zmena = (dodaniDo, s) => [zmenaDodani(dodaniDo, s), zmenaOdOdeslani(polozky, s, dodaniDo)];
  assert.deepEqual(zmena('2027-01-20', { ...snimek, dodani_do: '2027-01-20' }), [false, false]);
  // Sloupec DATE přichází jako Date o půlnoci UTC.
  assert.deepEqual(zmena(new Date('2027-01-20T00:00:00Z'), { ...snimek, dodani_do: '2027-01-20' }), [false, false]);
  assert.deepEqual(zmena('2027-01-21', { ...snimek, dodani_do: '2027-01-20' }), [true, true]);
  assert.deepEqual(zmena(null, { ...snimek, dodani_do: '2027-01-20' }), [true, true], 'smazaný termín');
  assert.deepEqual(zmena('2027-01-20', { ...snimek, dodani_do: null }), [true, true], 'zákazník dostal nabídku bez termínu');
  assert.deepEqual(zmena(null, { ...snimek, dodani_do: null }), [false, false]);
  // Snímek bez termínu: odeslaná dřív, než v nabídkách byl, jiný e-shop nebo jen zboží.
  assert.deepEqual(zmena('2027-01-20', snimek), [false, false]);
  assert.deepEqual(zmena('2027-01-20', null), [false, false], 'bez odeslání žádná změna');
  assert.equal(zmenaOdOdeslani([{ ...polozky[0], cena_za_kus: 1 }], { ...snimek, dodani_do: '2027-01-20' }, '2027-01-20'), true, 'řádky hlídá dál');
});

test('překážky založení a nabídka postaru', () => {
  assert.equal(prekazkaZalozeni({ stav: 'nova', shop_order_id: null }), null);
  assert.equal(prekazkaZalozeni({ stav: 'zrusena', shop_order_id: null }), 'zrusena');
  assert.equal(prekazkaZalozeni({ stav: 'objednana', shop_order_id: 'o1' }), 'objednavka');
  // Schválená nabídka bez e-shopu (SEIL) objednávku nemá; další nabídka by vedla k druhé faktuře.
  assert.equal(prekazkaZalozeni({ stav: 'objednana', shop_order_id: null }, [{ stav: 'schvalena' }]), 'schvalena');
  assert.equal(prekazkaZalozeni({ stav: 'nova', shop_order_id: null }, [{ stav: 'odmitnuta' }, { stav: 'zrusena' }]), null);
  for (const kod of ['zrusena', 'objednavka', 'schvalena']) assert.ok(PREKAZKY_ZALOZENI[kod]);
  assert.equal(maNabidkuPostaru({ nabidka_odeslana_at: new Date() }, []), true);
  assert.equal(maNabidkuPostaru({ nabidka_odeslana_at: new Date() }, [{ id: 'n1' }]), false, 'po založení nové nabídky karta postaru zmizí');
  assert.equal(maNabidkuPostaru({ nabidka_odeslana_at: null }, []), false);
});

test('poptávka a její nabídky: smazání, lhůta a změna e-shopu', () => {
  const p = { shop_order_id: null, zdroj: 'rucne', shop_id: 2 };
  assert.equal(prekazkaSmazani(p, []), null);
  assert.equal(prekazkaSmazani(p, [{ stav: 'rozpracovana' }, { stav: 'odmitnuta' }, { stav: 'zrusena' }]), null);
  assert.equal(prekazkaSmazani(p, [{ stav: 'odeslana' }]), 'nabidkaOdeslana');
  assert.equal(prekazkaSmazani(p, [{ stav: 'odeslana' }, { stav: 'schvalena' }]), 'nabidkaSchvalena');
  assert.equal(prekazkaSmazani({ ...p, shop_order_id: 'o1' }, []), 'objednavka');
  // Nevyřízená odměna pletařce: přednost má jen to, s čím smazat nepůjde nikdy. Zrušit poptávku ani nabídku by nepomohlo.
  const odmena = { odmena: true, otevreneOsloveni: true };
  assert.equal(prekazkaSmazani(p, [], odmena), 'odmena');
  assert.equal(prekazkaSmazani(p, [{ stav: 'odeslana' }], odmena), 'odmena');
  assert.equal(prekazkaSmazani(p, [{ stav: 'schvalena' }], odmena), 'nabidkaSchvalena');
  assert.equal(prekazkaSmazani(p, [], { ...odmena, smlouvaDo: '2036-12-31' }), 'smlouva');
  assert.equal(prekazkaSmazani({ ...p, shop_order_id: 'o1' }, [], odmena), 'objednavka');
  assert.equal(prekazkaSmazani(p, [], { otevreneOsloveni: true }), 'pletarky');
  // Rozpracovaná nabídka, která se právě odesílá: e-mail možná už odešel.
  const odesila = { stav: 'rozpracovana', odesila_od: new Date() };
  assert.equal(prekazkaSmazani(p, [odesila]), 'nabidkaOdesilaSe');
  assert.equal(prekazkaSmazani(p, [{ stav: 'rozpracovana', odesila_od: new Date(Date.now() - 2 * 60_000) }]), null, 'opuštěný zábor nebrání');

  assert.equal(ridiSeNabidkou(p, [{ stav: 'odeslana' }]), false);
  assert.equal(ridiSeNabidkou(p, [{ stav: 'schvalena' }]), true, 'schválená SEIL nabídka zruší lhůtu jako objednávka');
  assert.equal(ridiSeNabidkou({ ...p, shop_order_id: 'o1' }, []), true);

  assert.equal(eshopLzeMenit(p), true);
  assert.equal(eshopLzeMenit(p, [{ stav: 'rozpracovana' }]), true, 'rozpracovaná jde s poptávkou');
  assert.equal(eshopLzeMenit(p, [{ stav: 'odeslana' }]), false);
  assert.equal(eshopLzeMenit(p, [{ stav: 'schvalena' }]), false);
  assert.equal(eshopLzeMenit(p, [odesila]), false, 'během odesílání e-shop nejde změnit');
  assert.equal(eshopLzeMenit({ zdroj: 'eshop', shop_id: 2, shop_order_id: null }), false);
  assert.equal(eshopLzeMenit({ zdroj: 'formular', shop_id: null, shop_order_id: null }), true);
  assert.equal(eshopLzeMenit({ zdroj: 'rucne', shop_id: 2, shop_order_id: 'o1' }), false);
});

test('podmínka seznamu chce uživatele a hledá i číslice telefonu', () => {
  const zachyceno = [];
  const sql = (strings, ...hodnoty) => { const x = { text: strings.join('?'), hodnoty }; zachyceno.push(x); return x; };
  assert.throws(() => podminkaNabidek(sql, {}), /chybí uživatel/);
  const kde = podminkaNabidek(sql, { uzivatel: { id: 7, is_admin: true, access: {} }, q: '+420 777 12', shopId: 3 });
  assert.equal(kde.length, 3, 'rozsah, hledání, e-shop');
  const hledani = kde[1];
  assert.match(hledani.text, /n\.cislo ILIKE/);
  assert.match(hledani.text, /p\.cislo ILIKE/);
  assert.ok(hledani.hodnoty.includes('%42077712%'), 'číslice telefonu');
  assert.deepEqual(ZALOZKY_NABIDEK.map(z => z[0]), ['otevrene', 'po-platnosti', 'schvalene', 'odmitnute', 'vse']);
});
