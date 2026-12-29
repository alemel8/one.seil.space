// Karta zakázky, Peněženka v účtu pletařky a e-maily o odměně si neodporují.
// Projde kombinace: kde zakázka je, předaný a převzatý kus, zásilka, druh
// dokladu, vyplněné údaje a co se s odměnou stalo. U každé porovná:
//
//  - krok odměny (krokOdmeny()) se stavem, částkou a dnem v Peněžence, a kdy
//    karta mlčí, i když jí odměna patří: jen dokud se čeká na zákazníka;
//  - kartu bez práva na odměny: žádná částka, pokyn ani tlačítko;
//  - e-mail „Kam máme poslat odměnu?“ a e-mail s číslem zásilky s tím, co
//    v Peněžence chybí a kdo posílá fakturu;
//  - e-mail po zrušení a výměně s tím, co z odměny v Peněžence zbylo;
//  - slib v detailu zakázky pro účet s tím, co je v Peněžence.
//
// Potřebuje místní databázi a server, nic neodesílá a po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-odmeny-shoda.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { DNES, ICO, JINY_UCET, NOW, S_VYUCTOVANIM, UCET, UDAJE, den, kdy, odmenyKTestu, smlouva } from './pomocnici/odmeny.js';
import { dalsiKrok, konecZakazky, krokOdmeny, narokNaOdmenu, nactiZakazky, schvalitOd, zpravaUdaje } from '../src/pletarky-postup.js';
import { SABLONY_ZPRAV, emailRozhodnuti } from '../src/pletarky-emaily.js';
import { UZAVRENE } from '../src/pletarky-podminky.js';
import { penezenkaProApi } from '../src/pletarky-penezenka.js';
import { zakazkaDetailProApi } from '../src/pletarky-zakazky.js';
import { kc } from '../src/pletarky-dohoda.js';
import { ceskeDatum } from '../src/prazsky-cas.js';

const FAKTURY = 'faktury@na-miru-test.cz';
const PLATCE = Object.freeze({ profil: { ico: ICO, platce_dph: true }, udaje: { narozeni: null } });

/** Pletařky podle dokladu, který by dostaly, a vyplněných údajů. */
const PLETARKY = { doklad: {}, 'nic nevyplnila': { udaje: null }, vyuctovani: S_VYUCTOVANIM, faktura: PLATCE };
/** Kde zakázka je. `zrusenaZ` = stav poptávky před zrušením, `duvod` = pletařku někdo vyměnil, `termin`, když není před 10 dny. */
const KDE = {
  plete: { stav: 'prize_odeslana' }, poslat: { stav: 'poslat_zakaznikovi' }, odeslana: { stav: 'odeslana_zakaznikovi' }, hotova: { stav: 'hotova' },
  'zrušená před odesláním': { stav: 'zrusena', zrusenaZ: 'poslat_zakaznikovi' }, 'zrušená odeslaná': { stav: 'zrusena', zrusenaZ: 'odeslana_zakaznikovi' },
  'vyměněná po dohodě': { stav: 'prize_odeslana', duvod: 'dohoda' }, 'vyměněná, neozývala se': { stav: 'prize_odeslana', duvod: 'neozyva' },
  'vyměněná, neozývala se ani po lhůtě': { stav: 'prize_odeslana', duvod: 'neozyva', termin: den(-30) },
};
/** Kdy kus předala a kdy si ho zákazník převzal. */
const DNY = { nepředaná: [null, null], 'předaná teď': [-3, null], 'předaná dávno': [-20, null], převzatá: [-20, -1], 'převzatá, předání nikdo nezapsal': [null, -1] };
const KUS = { nehotový: null, upletený: kdy(-22) };
/** Stav zásilky objednávky, null = objednávka není a číslo zásilky je zapsané ručně. */
const ZASILKY = { ručně: null, 'štítek bez zásilky': '', 'na cestě': 'departed', 'vrací se': 'returned', 'zrušená zásilka': 'cancelled' };
const ODMENY = {
  'nikdo nerozhodl': null, schválená: { stav: 'schvalena' }, 'schválená, jiný účet': { stav: 'schvalena', ucet: JINY_UCET },
  'schválená, nesedí': { stav: 'schvalena', nesouhlas_at: kdy(0), nesouhlas_text: 'Nesedí.' }, zaplacená: { stav: 'schvalena', vyplaceno_dne: den(-1) }, 'bez odměny': { stav: 'neni' },
};

const kombinace = Object.keys(KDE).flatMap((kde) => Object.keys(DNY).flatMap((dny) => Object.keys(KUS).flatMap((kus) => [
  ...Object.keys(ZASILKY).map((zasilka) => ({ kde, dny, kus, zasilka, odmena: 'nikdo nerozhodl' })),
  ...Object.keys(ODMENY).filter((o) => ODMENY[o]).map((odmena) => ({ kde, dny, kus, zasilka: 'ručně', odmena })),
])));

const mezery = (text) => text.replace(/\u00A0/g, ' ');
const castka = (n) => mezery(kc(n));
const vidi = (html) => mezery(html.replace(/<style[\s\S]*?<\/style>|<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')).replace(/\s+/g, ' ');

/** Co z odměny jí nechá e-mail po zrušení nebo výměně. */
const SLIBY = {
  'Odměnu vám zaplatíme celou': 'celá', 'Zaplatíme vám část odměny': 'domluva', 'platí tak, jak jsme se domluvili': 'domluva',
  'Na domluvě o odměně se tím nic nemění': 'rozhodnuto',
};

/** Kde má být zakázka v Peněžence a v jakém stavu, když karta chce tohle. */
const V_PENEZENCE = {
  'odmena-ucet': 'kVyplate/platba', 'odmena-nesouhlas': 'kVyplate/platba', 'odmena-platba': 'kVyplate/platba', 'odmena-cast': 'kVyplate/domluva',
  'odmena-udaje': 'kVyplate/udaje', 'odmena-faktura': 'kVyplate/faktura', odmena: 'kVyplate/schvaleni',
};

/** Čím si karta a Peněženka u zakázky odporují. `w` = položka v Peněžence i s názvem seznamu, null = není tam. */
function rozpory(z, w) {
  const chyby = [];
  const plati = (podminka, co) => { if (!podminka) chyby.push(co); };
  const kde = w && `${w.seznam}/${w.stav}`;
  const krok = krokOdmeny(z, { now: NOW });
  const karta = dalsiKrok(z, { now: NOW, smiOdmeny: true });
  const narok = narokNaOdmenu(z);
  const text = krok && mezery(krok.text);

  if (krok?.kod === 'odmena-zaplacena') plati(z.odmena.stav === 'neni' ? w === null : kde === 'vyplaceno/vyplacena', `zaplacená je v Peněžence ${kde}`);
  else if (krok?.kod === 'odmena-predani') plati(w?.seznam === 'kVyplate' && w.splatnost === null, `chybí předání, Peněženka má den ${w?.splatnost}`);
  else if (krok) plati(kde === V_PENEZENCE[krok.kod], `karta ${krok.kod}, Peněženka ${kde}`);
  if (krok?.kod === 'odmena-platba') plati(text.startsWith(`Zaplaťte ${castka(w.kVyplate)} do ${ceskeDatum(w.splatnost)}.`), `${text} × ${w.kVyplate}, ${w.splatnost}`);
  if (krok?.kod === 'odmena') plati(text === `Schvalte odměnu ${castka(w.castka)}${w.splatnost ? `, zaplatit ji máte do ${ceskeDatum(w.splatnost)}` : ''}.`, `${text} × ${w.castka}, ${w.splatnost}`);
  if (krok?.kod === 'odmena-faktura') plati(text.includes(`na ${castka(w.kVyplate)}.`), `${text} × ${w.kVyplate}`);

  if (!z.odmena) {
    plati(Boolean(narok) === (w?.seznam === 'kVyplate'), `nárok ${narok}, Peněženka ${kde}`);
    // Odměna jí patří, ale karta o ní mlčí: čeká se, až si zákazník kus převezme, nejdéle do 16. dne.
    if (narok && !krok) {
      const otevrena = z.stav === 'vybrana' && !UZAVRENE.includes(z.stav_poptavky);
      plati(otevrena ? karta?.kod === 'na-ceste' : schvalitOd(z) > DNES, `karta mlčí: ${karta?.kod}, Peněženka ${kde}`);
    }
    if (w?.seznam === 'rozpracovano') plati(!krok && !/odměn/i.test(karta?.text ?? ''), `ještě ji plete a karta: ${karta?.text}`);
  }

  const bez = dalsiKrok(z, { now: NOW, smiOdmeny: false });
  plati(!/Kč|chvalte|aplaťte/.test(bez?.text ?? '') && !['odmena', 'schvalit-odmenu', 'udaje-vyplaty', 'hotova'].includes(bez?.tlacitko?.kod), `bez práva: ${bez?.text}`);
  return { chyby, krok, karta };
}

describe('karta, Peněženka a e-maily říkají totéž', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop;
  /** Co se v kombinacích potkalo, ať test neprojde jen proto, že nic neporovnal. */
  const potkane = new Set();

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    od = odmenyKTestu(sql);
    await serverBezi();
    shop = await od.eshop({ penezenka_odkaz: 'https://www.na-miru-test.cz/muj-ucet/penezenka', faktury_email: FAKTURY });
  });

  after(async () => {
    try {
      await od.uklid();
    } finally {
      await sql.end();
    }
  });

  /** Založí pletařce zakázky pro všechny kombinace. Odměna vznikne, jen kde na ni byl nárok. Vrací [{ popis, z }]. */
  async function zakazky(pl, doklad) {
    const radky = kombinace.map((k, i) => ({ ...k, popis: Object.values(k).join(', '), id: `SH-${od.r}-${pl.id.slice(0, 8)}-${i}`, ...KDE[k.kde] }));
    const zrusena = (k) => Boolean(k.zrusenaZ || k.duvod);
    const den0 = (n) => (n === null ? null : kdy(n));
    const naSiti = radky.filter((k) => ZASILKY[k.zasilka] !== null);
    await sql`INSERT INTO poptavky ${sql(radky.map((k) => ({
      id: k.id, cislo: k.id, shop_id: shop.id, stav: k.stav, udaje: sql.json([{ klic: 'druh', popisek: 'Co uplést', hodnota: 'Čepice' }]),
    })))}`;
    await sql`INSERT INTO shop_orders ${sql(naSiti.map((k) => ({
      id: `O${k.id}`, shop_id: shop.id, order_number: k.id, status: 'Přijata', payment_method: 'Kartou', total_price: 1500, created_at: kdy(-41),
      tracking_number: 'Z9876543210', packet_status: ZASILKY[k.zasilka], packet_status_at: kdy(-1), packet_checked_at: kdy(0),
    })))}`;
    await sql`INSERT INTO nabidky ${sql(naSiti.map((k) => ({
      id: `N${k.id}`, cislo: `N${k.id}`, poptavka_id: k.id, stav: 'schvalena', na_miru: true, zaplaceno_at: kdy(-41), rozhodnuto_at: kdy(-42), shop_order_id: `O${k.id}`,
    })))}`;
    const osloveni = await sql`INSERT INTO poptavky_pletarky ${sql(radky.map((k) => ({
      poptavka_id: k.id, pletarka_id: pl.id, stav: zrusena(k) ? 'zrusena' : 'vybrana', duvod_zruseni: k.duvod ?? '', cena_prace: 800, termin: den(-10),
      odeslano_at: kdy(-46), odpoved_at: kdy(-45), rozhodnuto_at: zrusena(k) ? kdy(-2) : kdy(-44), potvrdit_samo: true,
      potvrzeno_at: kdy(-40), potvrzeni: sql.json(smlouva({ pletarkaPlatceDph: doklad === 'faktura', termin: k.termin ?? den(-10) }).potvrzeni),
      predano_at: den0(DNY[k.dny][0]), doruceno_at: den0(DNY[k.dny][1]), upleteno_at: KUS[k.kus], zasilka_cislo: ZASILKY[k.zasilka] === null ? 'Z1234567890' : '',
    })))} RETURNING id, poptavka_id`;
    const idcka = new Map(osloveni.map((o) => [o.poptavka_id, Number(o.id)]));
    await sql`INSERT INTO poptavky_udalosti ${sql(radky.filter((k) => k.zrusenaZ).flatMap((k) => [
      { poptavka_id: k.id, druh: 'stav', text: 'Zrušená', detail: sql.json({ z: k.zrusenaZ, na: 'zrusena' }), created_at: kdy(-2) },
      { poptavka_id: k.id, druh: 'pletarky', text: 'Poptávka zrušena', detail: sql.json({ akce: 'zruseni', vybrana: pl.id }), created_at: kdy(-2) },
    ]))}`;

    const nacti = async () => new Map((await nactiZakazky(sql, { osloveniIds: [...idcka.values()] })).map((z) => [z.cislo, z]));
    const pred = await nacti();
    const rozhodnute = radky.filter((k) => ODMENY[k.odmena] && narokNaOdmenu(pred.get(k.id)));
    await sql`INSERT INTO pletarky_odmeny ${sql(rozhodnute.map((k) => {
      const { ucet = UCET, ...odmena } = ODMENY[k.odmena];
      const neni = odmena.stav === 'neni';
      return {
        shop_id: shop.id, contact_id: pl.contact_id, pletarka_id: pl.id, osloveni_id: idcka.get(k.id), poptavka_id: k.id, poptavka_cislo: k.id, nazev: 'Čepice',
        druh: neni ? null : doklad, cislo: neni ? null : `C${k.id}`, castka: neni ? 0 : 800, k_vyplate: neni ? 0 : doklad === 'faktura' ? 968 : 800,
        splatnost: neni ? null : den(9), prijemce: sql.json({ jmeno: UDAJE.jmeno, ucet }), schvaleno_at: kdy(-1), odeslano_at: kdy(-1), pokusu: 1,
        vyplaceno_dne: null, nesouhlas_at: null, nesouhlas_text: '', ...odmena,
      };
    }))}`;
    const po = await nacti();
    return radky.filter((k) => !ODMENY[k.odmena] || narokNaOdmenu(pred.get(k.id))).map((k) => ({ popis: k.popis, z: po.get(k.id) }));
  }

  for (const [kdo, udaje] of Object.entries(PLETARKY)) {
    test(kdo, async () => {
      const pl = await od.pletarka(shop, udaje);
      const doklad = kdo === 'nic nevyplnila' ? 'doklad' : kdo;
      const seznam = await zakazky(pl, doklad);
      const penezenka = await penezenkaProApi(sql, shop, pl.contact_id);
      assert.equal(penezenka.udaje.doklad, doklad);
      const chybi = penezenka.udaje.chybi.length > 0;
      const vPenezence = new Map();
      const { rozpracovano, kVyplate, vyplaceno } = penezenka;
      for (const [nazev, polozky] of Object.entries({ rozpracovano, kVyplate, vyplaceno: vyplaceno.flatMap((r) => r.polozky) })) {
        for (const o of polozky) {
          assert.ok(!vPenezence.has(o.zakazka), `${o.zakazka} je v Peněžence dvakrát`);
          vPenezence.set(o.zakazka, { seznam: nazev, ...o });
        }
      }
      const [profil] = await sql`SELECT * FROM pletarky WHERE id = ${pl.id}`;

      const spatne = [];
      for (const [i, { popis, z }] of seznam.entries()) {
        const w = vPenezence.get(z.cislo) ?? null;
        const { chyby, krok, karta } = rozpory(z, w);
        potkane.add(krok?.kod ?? 'nic').add(w ? `${w.seznam}/${w.stav}` : 'nikde');

        // „Kam máme poslat odměnu?“ jen tehdy, když totéž chce karta i Peněženka.
        const vyzva = zpravaUdaje(z, { now: NOW });
        if (Boolean(vyzva) !== (krok?.kod === 'odmena-udaje') || (vyzva && w?.stav !== 'udaje')) chyby.push(`výzva k údajům: ${Boolean(vyzva)}, karta ${krok?.kod}, Peněženka ${w?.stav}`);
        if (karta?.zprava?.druh === 'kod') {
          potkane.add('kod');
          const mail = vidi(SABLONY_ZPRAV.kod({ brand: shop, zadani: { cislo: z.cislo }, ...karta.zprava.data }).html);
          const rekne = [/kam máme odměnu poslat/.test(mail), mail.includes(`Fakturu nám prosím pošlete na ${penezenka.fakturaKam} `), /Vyúčtování vystavíme za vás/.test(mail)];
          if (String(rekne) !== String([chybi, doklad === 'faktura', doklad === 'vyuctovani'])) chyby.push(`e-mail s číslem zásilky: ${rekne}`);
        }
        // Kdo o zakázku přišel, dozví se z e-mailu totéž, co je v Peněžence. Co už je rozhodnuté, tím neplatí jinak.
        if (z.stav === 'zrusena') {
          const mail = vidi(emailRozhodnuti(z.duvod_zruseni ? 'vymenena' : 'zrusena', {
            brand: shop, zadani: { cislo: z.cislo }, ...konecZakazky(z), ...(z.odmena ? { maOdmenu: true } : {}),
          }).html);
          const slibuje = Object.entries(SLIBY).filter(([veta]) => mail.includes(veta)).map(([, co]) => co);
          const zbylo = z.odmena ? 'rozhodnuto' : w && (w.stav === 'domluva' ? 'domluva' : 'celá');
          potkane.add(`po zrušení ${zbylo ?? 'nic'}`);
          if (String(slibuje) !== (zbylo ?? '')) chyby.push(`e-mail po zrušení: ${slibuje.join() || 'nic'}, Peněženka ${w?.stav}`);
        }
        // Detail pro účet se čte po jednom, stačí každý sedmý.
        if (i % 7 === 0) {
          const d = await zakazkaDetailProApi(sql, profil, shop.id, z.osloveni_id, { now: NOW });
          const stav = z.odmena ? (z.odmena.zaplaceno ? 'zaplacena' : z.odmena.stav) : null;
          if (d.odmenaStav !== stav) chyby.push(`detail: odmenaStav ${d.odmenaStav}, odměna ${stav}`);
          const slib = { cela: Boolean(w) && w.stav !== 'domluva', cast: w?.stav === 'domluva', dohoda: w?.stav === 'domluva', null: w === null }[d.odmena];
          if (stav === null && 'odmena' in d && !slib) chyby.push(`detail slibuje ${d.odmena}, Peněženka ${w?.stav}`);
          if (w && w.rid !== z.osloveni_id) chyby.push('Peněženka na zakázku neodkazuje');
        }
        if (chyby.length) spatne.push(`${popis}: ${chyby.join('; ')}`);
      }
      assert.ok(seznam.length > 400, `porovnaných ${seznam.length}`);
      assert.deepEqual(spatne.slice(0, 10), [], `rozporů ${spatne.length} z ${seznam.length}`);
    });
  }

  test('v kombinacích se potkal každý krok odměny a každý stav Peněženky', () => {
    assert.deepEqual([...potkane].sort(), [
      'kVyplate/domluva', 'kVyplate/faktura', 'kVyplate/platba', 'kVyplate/schvaleni', 'kVyplate/udaje', 'kod', 'nic', 'nikde', 'odmena', 'odmena-cast', 'odmena-faktura',
      'odmena-nesouhlas', 'odmena-platba', 'odmena-predani', 'odmena-ucet', 'odmena-udaje', 'odmena-zaplacena', 'po zrušení celá', 'po zrušení domluva',
      'po zrušení nic', 'po zrušení rozhodnuto', 'rozpracovano/rozpracovana', 'vyplaceno/vyplacena',
    ]);
  });
});
