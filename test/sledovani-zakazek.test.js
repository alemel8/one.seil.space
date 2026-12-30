// Sledování balíků s hotovým kusem (src/sledovani-zasilek.js) a zápis předání
// a doručení k zakázce na míru (zapsatStavZasilky v src/pletarky-kus.js).
//
// Potřebuje databázi, běžící server ne. Zásilkovna je podstrčená a na čísla,
// která test nezaložil, odpoví chybou. Hlídá hlavně:
//   – na které zakázky se dopravce ptá a jak dlouho, a že na objednávku, která
//     zakázkou není, nepřibyl žádný dotaz a dávka zůstala jedna;
//   – že předání a doručení se zapíše právě jednou, jen u Poslat zákazníkovi
//     a Odeslaná zákazníkovi, a ruční zápis obsluhy nepřepíše;
//   – že objednávka, jejíž kus dopravce převzal, se vyřídí sama a jednou: bez druhé
//     faktury, bez e-mailu a zásoba se vydá jednou; běžné objednávky jako dřív;
//   – že stav jiné zásilky (číslo mezitím přepsané) ani chyba u jedné zakázky
//     nic nepokazí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/sledovani-zakazek.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { zakazkyKTestu } from './pomocnici/na-miru.js';
import { sledovaniPoJednom, soubeh } from './pomocnici/soubeh.js';
import { INTERVAL_DORUCENI_MIN, doplnZakazky, najdiZakazkyKVyrizeni, najdiZakazkyPletarek, tikSledovaniZasilek } from '../src/sledovani-zasilek.js';
import { vyridObjednavku } from '../src/vyrizeni-objednavky.js';
import * as S from '../src/sklad.js';
import { formatujCisloZasilky } from '../src/expedice.js';
import { zapsatCisloZasilky, zapsatPredani, zapsatStavZasilky } from '../src/pletarky-kus.js';
import { dalsiKrok, krokProPletarku, nactiZakazky, splatnostOdmeny, zpracujZakazky } from '../src/pletarky-postup.js';
import { ceskeDatum, prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { oznamitNaCeste } from '../src/pletarky-na-ceste.js';
import { emailKusNaCeste, zpravaKusNaCeste } from '../src/email.js';
import { closeAll } from '../src/db.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;
delete process.env.PACKETA_API_PASSWORD;

const ZNACKA_ESHOPU = Object.freeze({
  name: 'Dílna Test', url: 'https://www.na-miru-test.cz', email_from_name: 'Dílna Test', email_from_address: 'dilna@na-miru-test.cz',
  email_reply_to: 'obchod@na-miru-test.cz', support_email: '', support_phone: '', support_phone_link: '', tagline: '', claim: '',
  logo_mark_url: '', logo_wordmark_url: '', color_primary: '#334155', color_primary_dark: '#1e293b', color_primary_light: '#475569', color_on_primary_soft: '#cbd5e1',
});
const DEN = 86_400_000;
const den = (n) => pridejDny(prazskeDatum(new Date()), n);
/** Dopoledne v Praze: připomínky obsluze odcházejí jen přes den. */
const NOW = new Date(`${den(0)}T09:00:00Z`);
const cas = (n) => new Date(NOW.getTime() + n * DEN);
const minut = (n) => new Date(NOW.getTime() + n * 60_000);
const POSLAT = 'poslat_zakaznikovi';
const ODESLANA = 'odeslana_zakaznikovi';

describe('sledování balíků s hotovým kusem', { skip: PRESKOCIT }, () => {
  let sql;
  let zk;
  let shop;
  let uvolnit;
  let poradi = 0;

  const noveCislo = () => `Z${String(Date.now()).slice(-7)}${String(++poradi).padStart(3, '0')}`;

  /** Objednávka s číslem zásilky, bez nabídky. `podani` = sloupce podani_baliku (null = řádek není). */
  async function objednavka({ podani = { podano_at: cas(-1) }, ...sloupce } = {}) {
    const id = `sled-o-${zk.r}-${++poradi}`;
    const [o] = await sql`INSERT INTO shop_orders ${sql({
      id, shop_id: shop.id, order_number: `S${zk.r}${poradi}`, status: 'Zaplaceno', payment_method: 'Platba kartou', email: `sled-${poradi}-${zk.r}@na-miru-test.cz`,
      total_price: 4600, pickup_point_id: '12345', tracking_number: noveCislo(), created_at: cas(-20), ...sloupce,
    })} RETURNING id, tracking_number AS cislo`;
    if (podani) await sql`INSERT INTO podani_baliku ${sql({ order_id: id, ...podani })}`;
    return { ...o };
  }

  /**
   * Zakázka na míru se závazně potvrzenou pletařkou, u Poslat zákazníkovi a s číslem
   * zásilky. `nabidka` = sloupce navíc, `osloveni` null = nikdo není vybraný, zbytek
   * jsou sloupce objednávky. Vrací { p, pl, o, id (objednávky), cislo }.
   */
  async function zakazka({ stav = POSLAT, nabidka = {}, osloveni = {}, ...sloupce } = {}) {
    const obj = await objednavka(sloupce);
    const { p } = await zk.poptavka(shop, { polozky: [] });
    await sql`UPDATE poptavky SET stav = ${stav} WHERE id = ${p.id}`;
    await sql`INSERT INTO nabidky ${sql({
      id: `sled-n-${zk.r}-${++poradi}`, cislo: `SN${zk.r}${poradi}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: obj.id, na_miru: true,
      rozhodnuto_at: cas(-12), zaplaceno_at: cas(-11), ...nabidka,
    })}`;
    if (!osloveni) return { p, o: null, ...obj };
    const pl = await zk.pletarka(shop);
    const o = await zk.oslov(p, pl, {
      odeslano_at: cas(-14), cena_prace: 1500, termin: den(20), rozhodnuto_at: cas(-13), potvrzeno_at: cas(-10), upleteno_at: cas(-2),
      potvrzeni: sql.json({ cislo: p.cislo, cena: 1500, termin: den(20), prize: 'Merino', prizeDo: den(-1) }), ...osloveni,
    });
    return { p, pl, o: Number(o), ...obj };
  }

  const radekObjednavky = async (x) => (await sql`SELECT * FROM shop_orders WHERE id = ${x.id}`)[0];
  const osloveni = async (x) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${x.o}`)[0];
  const stav = async (x) => (await sql`SELECT stav FROM poptavky WHERE id = ${x.p.id}`)[0].stav;
  const udalosti = async (x) => (await sql`SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${x.p.id} AND druh IN ('stav', 'pletarky') ORDER BY id`).map((u) => ({ ...u }));
  const casy = async (x) => {
    const { predano_at: predano, doruceno_at: doruceno } = await osloveni(x);
    return [predano?.toISOString() ?? null, doruceno?.toISOString() ?? null];
  };
  const zakazkaZDb = async (x) => (await nactiZakazky(sql, { poptavkaIds: [x.p.id] }))[0];

  /**
   * Jeden tik s podstrčenou Zásilkovnou: `stavy` = číslo → odpověď (stav, chyba nebo
   * funkce, která ji vrátí). Vrací výsledek tiku, na co se ptal, a co bylo po zápisu
   * předané ke zpracování. Čas posledního dotazu se u těch čísel vynuluje.
   */
  async function tik(stavy, volby = {}) {
    await sql`UPDATE shop_orders SET packet_checked_at = NULL WHERE shop_id = ${shop.id} AND tracking_number = ANY(${Object.keys(stavy)})`;
    const [dotazy, zpracovano, vyrizeno, naCeste, log] = [[], [], [], [], []];
    const pis = (...x) => { log.push(JSON.stringify(x)); };
    const v = await tikSledovaniZasilek({ info: pis, warn: pis, error: pis }, {
      sql, now: NOW,
      nactiStav: async (cislo) => {
        if (!Object.hasOwn(stavy, cislo)) throw new Error('cizí zásilka');
        dotazy.push(cislo);
        const odpoved = typeof stavy[cislo] === 'function' ? await stavy[cislo]() : stavy[cislo];
        if (odpoved instanceof Error) throw odpoved;
        return odpoved;
      },
      vyrid: async (_sql, _log, id) => { vyrizeno.push(id); return { vysledek: 'nic' }; },
      notify: async () => {},
      zpracuj: async (_sql, { orderId }) => { zpracovano.push(orderId); },
      naCeste: async (_sql, x) => { naCeste.push(x); },
      ...volby,
    });
    return { ...v, dotazy, zpracovano, vyrizeno, naCeste, log: log.join(' ') };
  }

  const hlaseni = (codeText, dateTime, isReturning = false) => ({ codeText, statusText: `popis ${codeText}`, dateTime, isReturning });
  const PREVZATA = new Date(`${den(-2)}T14:20:00Z`);
  const DORUCENA = new Date(`${den(-1)}T08:05:00Z`);

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    uvolnit = await sledovaniPoJednom(sql);
    zk = zakazkyKTestu(sql);
    shop = await zk.eshop({ vyrobni_kroky: true, pletarky_odkaz: 'https://www.na-miru-test.cz/muj-ucet/zakazky' });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM notification_log WHERE event_type = 'vyrizeni_po_prevzeti' AND event_key LIKE ${`sled-o-${zk?.r}-%`}`;
    await zk?.uklid();
    await uvolnit?.();
    await sql.end();
    await closeAll();
  });

  // ── Na co se ptát ────────────────────────────────────────────

  test('na které zakázky se dopravce ptá: s číslem, nedoručené, bez konečného stavu a nejvýš šedesát dní', async () => {
    const DLOUHO = { created_at: cas(-150) };
    const zprava = (x, druh, created) => sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data, created_at) VALUES (${x.o}, ${druh}, ${x.cislo}, ${sql.json({})}, ${created})`;
    const ano = {
      'balík z webu': await zakazka(),
      'číslo dorazilo po výpadku odpovědi, nebo ho nikdo nepodával': await zakazka({ podani: null }),
      'podání skončilo bez odpovědi': await zakazka({ ...DLOUHO, podani: { posledni_pokus_at: cas(-3), kod: 'nejiste' } }),
      'těsně do šedesáti dní': await zakazka({ ...DLOUHO, podani: { podano_at: cas(-59) } }),
      'zbývá na cestě po hodině': await zakazka({ packet_status: 'departed', packet_checked_at: minut(-INTERVAL_DORUCENI_MIN) }),
      'veze se zpátky': await zakazka({ packet_status: 'posted back' }),
      'vyřízená objednávka': await zakazka({ status: 'Vyřízena' }),
      'bez vybrané pletařky': await zakazka({ osloveni: null }),
      'podaná před kusem': await zakazka({ stav: 'prize_odeslana' }),
    };
    const rozjeta = await zakazka({ ...DLOUHO, podani: { podano_at: cas(-120) } });
    await zprava(rozjeta, 'kod', cas(-2));
    ano['číslo z doby po zaplacení, pletařka ho dostala předevčírem'] = rozjeta;

    const stara = await zakazka({ ...DLOUHO, podani: { podano_at: cas(-120) } });
    await zprava(stara, 'kod', cas(-61));
    const jinaZprava = await zakazka({ ...DLOUHO, podani: { podano_at: cas(-120) } });
    await zprava(jinaZprava, 'potvrzeni', cas(-2));
    const ne = {
      'všechno starší než šedesát dní': stara,
      'čerstvá je jen zpráva, ve které číslo není': jinaZprava,
      'bez podání i bez zprávy a stará': await zakazka({ ...DLOUHO, podani: null }),
      'bez čísla': await zakazka({ tracking_number: '' }),
      'doručená': await zakazka({ packet_status: 'delivered', doruceno_at: cas(-1) }),
      'zrušená zásilka': await zakazka({ packet_status: 'cancelled' }),
      'vrácená': await zakazka({ packet_status: 'returned' }),
      'dotaz před chvílí': await zakazka({ packet_checked_at: minut(-INTERVAL_DORUCENI_MIN + 1) }),
      'v balíku je příze pro pletařku': await zakazka({
        nabidka: { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' },
      }),
      'nabídka není na míru': await zakazka({ nabidka: { na_miru: false } }),
      'běžná objednávka': await objednavka(),
      'běžná vyřízená': await objednavka({ status: 'Vyřízena' }),
    };
    const vybrane = new Set((await najdiZakazkyPletarek(sql, { now: NOW, davka: 1000 })).map((z) => z.id));
    for (const [popis, x] of Object.entries(ano)) assert.ok(vybrane.has(x.id), `má se ptát: ${popis}`);
    for (const [popis, x] of Object.entries(ne)) assert.ok(!vybrane.has(x.id), `nemá se ptát: ${popis}`);
    // Napřed ty, na které se nikdo neptal, a nikdy víc, než se vejde do dávky.
    assert.deepEqual((await najdiZakazkyPletarek(sql, { now: NOW, davka: 1000 })).at(-1).id, ano['zbývá na cestě po hodině'].id);
    assert.equal((await najdiZakazkyPletarek(sql, { now: NOW, davka: 2 })).length, 2);
    assert.equal((await najdiZakazkyPletarek(sql, { now: NOW, davka: 0 })).length, 0);
  });

  test('dávka zůstává jedna: zakázky se vejdou jen do toho, co zbylo, a na běžnou objednávku se dopravce neptá navíc', async () => {
    const x = await zakazka();
    const bezna = await objednavka({ status: 'Vyřízena' });
    const zeSkladu = [];
    for (let i = 0; i < 40; i++) zeSkladu.push(await objednavka({ warehouse_sent_at: cas(-1), podani: null }));
    const stavy = Object.fromEntries([x, bezna, ...zeSkladu].map((o) => [o.cislo, hlaseni('received data', PREVZATA)]));
    const prvni = await tik(stavy);
    assert.ok(prvni.dotazy.length <= 40);
    assert.ok(!prvni.dotazy.includes(x.cislo), 'dávku zabraly objednávky ze skladu');
    // Další tik: na ně se půl hodiny nikdo neptá, takže na zakázku místo je.
    await sql`UPDATE shop_orders SET packet_checked_at = ${NOW} WHERE id = ANY(${zeSkladu.map((o) => o.id)})`;
    const druhy = await tik({ [x.cislo]: hlaseni('received data', PREVZATA), [bezna.cislo]: hlaseni('received data', PREVZATA) });
    assert.deepEqual(druhy.dotazy, [x.cislo]);
    assert.equal((await radekObjednavky(bezna)).packet_checked_at, null, 'běžná objednávka zůstala, jak byla');
  });

  // ── Předání a doručení ───────────────────────────────────────

  test('převzetí dopravcem: předání, Odeslaná zákazníkovi a hned další krok; doručení potom jen doplní den', async () => {
    const x = await zakazka();
    let videl;
    const prvni = await tik({ [x.cislo]: hlaseni('arrived', PREVZATA) }, {
      zpracuj: (_sql, { orderId }) => (videl = Promise.all([orderId, stav(x), casy(x)])),
    });
    assert.deepEqual(prvni.dotazy, [x.cislo]);
    assert.deepEqual(await casy(x), [PREVZATA.toISOString(), null]);
    assert.equal(await stav(x), ODESLANA);
    assert.deepEqual(await videl, [x.id, ODESLANA, [PREVZATA.toISOString(), null]], 'co má odejít, se zjišťuje až po zápisu');
    const o = await radekObjednavky(x);
    assert.deepEqual([o.packet_status, o.packet_status_text, o.packet_status_at.toISOString(), o.packet_checked_at.toISOString(), o.doruceno_at],
      ['arrived', 'popis arrived', PREVZATA.toISOString(), NOW.toISOString(), null]);
    const hlasi = (akce, text, dne) => ({
      text: `${text} ${ceskeDatum(dne)}, hlásí Zásilkovna`, detail: { akce, zasilka: x.cislo, od_dopravce: true, dne, pletarka_ids: [x.pl.id] }, created_by: null,
    });
    const historie = [
      hlasi('predano', 'Kus předaný dopravci', den(-2)),
      { text: 'Stav: Poslat zákazníkovi → Odeslaná zákazníkovi', detail: { z: POSLAT, na: ODESLANA }, created_by: null },
    ];
    assert.deepEqual(await udalosti(x), historie);
    assert.equal(krokProPletarku(await zakazkaZDb(x), { now: NOW }), 'na-ceste');
    // Do hodiny se znovu neptá.
    assert.equal((await najdiZakazkyPletarek(sql, { now: minut(59), davka: 1000 })).some((z) => z.id === x.id), false);

    assert.deepEqual((await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) })).zpracovano, [x.id]);
    assert.deepEqual(await casy(x), [PREVZATA.toISOString(), DORUCENA.toISOString()], 'předání zůstalo');
    assert.equal((await radekObjednavky(x)).doruceno_at.toISOString(), DORUCENA.toISOString());
    assert.deepEqual(await udalosti(x), [...historie, hlasi('prevzato', 'Zákazník kus převzal', den(-1))]);
    assert.equal(krokProPletarku(await zakazkaZDb(x), { now: NOW }), 'doruceno');
    assert.deepEqual((await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) })).dotazy, [], 'doručená se už nesleduje');
  });

  // ── E-mail zákazníkovi, že je kus na cestě ───────────────────

  /** Skutečné oznámení s podstrčenou poštou. `cekej` počká, až doběhne na pozadí. */
  function posta(posli) {
    const poslano = [];
    const behy = [];
    const volby = { znacka: async () => ({ brand: ZNACKA_ESHOPU }), posli: async (z) => { poslano.push(z); await posli?.(z); } };
    return {
      poslano,
      naCeste: (...x) => { const beh = oznamitNaCeste(x[0], x[1], { ...x[2], ...volby }); behy.push(beh); return beh; },
      cekej: () => Promise.all(behy.splice(0)),
    };
  }
  const oCeste = async (x) => (await udalosti(x)).filter((u) => u.detail.akce?.startsWith('na-ceste')).map((u) => [u.detail.akce, u.detail.zasilka]);

  test('kus na cestě: zákazník dostane jeden e-mail na číslo zásilky, po výpadku pošty se zkusí znovu', async () => {
    const x = await zakazka();
    let spadne = true;
    const p = posta(() => { if (spadne) throw new Error(`Resend error: ${x.id}@tajne.cz`); });
    const { log } = await tik({ [x.cislo]: hlaseni('arrived', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), ['neodeslano']);
    await tik({ [x.cislo]: hlaseni('departed', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), ['neodeslano']);
    assert.deepEqual(await oCeste(x), [['na-ceste-chyba', x.cislo]], 'nezdar je v historii jednou');
    spadne = false;
    await tik({ [x.cislo]: hlaseni('departed', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), ['odeslano']);
    await tik({ [x.cislo]: hlaseni('ready for pickup', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), [null], 'podruhé nic');
    assert.deepEqual(await oCeste(x), [['na-ceste-chyba', x.cislo], ['na-ceste', x.cislo]]);
    assert.equal(p.poslano.length, 3);
    assert.equal(new Set(p.poslano.map((z) => JSON.stringify(z))).size, 1, 'opakování pošle totéž se stejným klíčem');
    const o = await radekObjednavky(x);
    const [z] = p.poslano;
    assert.deepEqual([z.objednavka, z.zasilka, z.idempotencyKey], [{ cislo: o.order_number, email: o.email }, formatujCisloZasilky(x.cislo), `kus-na-ceste-${x.id}-${x.cislo}`]);
    assert.ok(!log.includes('@'), log);

    // Nová zásilka téže zakázky je nový balík.
    const druhe = noveCislo();
    await sql`UPDATE shop_orders SET tracking_number = ${druhe} WHERE id = ${x.id}`;
    await tik({ [druhe]: hlaseni('arrived', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), ['odeslano']);
  });

  test('kus na cestě: komu e-mail nejde', async () => {
    const p = posta();
    const nic = {
      'první zpráva je až o doručení': [await zakazka(), hlaseni('delivered', DORUCENA)],
      'dopravce má jen data': [await zakazka(), hlaseni('received data', PREVZATA)],
      'vrací se': [await zakazka(), hlaseni('departed', PREVZATA, true)],
      'kus v balíku ještě není': [await zakazka({ stav: 'prize_odeslana' }), hlaseni('arrived', PREVZATA)],
      'v balíku je příze pletařce': [await zakazka({ nabidka: { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' } }), hlaseni('arrived', PREVZATA)],
      'není na míru': [await zakazka({ nabidka: { na_miru: false } }), hlaseni('arrived', PREVZATA)],
    };
    for (const [proc, [x, hlasi]] of Object.entries(nic)) {
      await tik({ [x.cislo]: hlasi }, { naCeste: p.naCeste });
      assert.deepEqual((await p.cekej()).filter(Boolean), [], proc);
    }
    const storno = await zakazka({ status: 'Stornována' });
    await tik({ [storno.cislo]: hlaseni('arrived', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), [null], 'stornovaná');

    // Převzatá dávno: zakázky rozjeté před nasazením a pošta, která nešla celý den.
    const davno = await zakazka();
    await tik({ [davno.cislo]: hlaseni('arrived', PREVZATA) });
    await sql`UPDATE poptavky_udalosti SET created_at = NOW() - INTERVAL '21 hours' WHERE poptavka_id = ${davno.p.id}`;
    await tik({ [davno.cislo]: hlaseni('departed', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), [null], 'po dvaceti hodinách');
    assert.equal(p.poslano.length, 0);

    const bez = await zakazka({ email: '' });
    await tik({ [bez.cislo]: hlaseni('arrived', PREVZATA) }, { naCeste: p.naCeste });
    assert.deepEqual(await p.cekej(), ['bez-emailu']);
    assert.deepEqual(await oCeste(bez), [['na-ceste-chyba', bez.cislo]]);
  });

  test('kus na cestě: znění česky a anglicky, bez pomlček a bez zmínky o pletařce', () => {
    const vstup = { brand: ZNACKA_ESHOPU, issuer: { name: 'Test s.r.o.' }, objednavka: { cislo: 'DV2612001', email: 'zakaznik@na-miru-test.cz' }, zasilka: 'Z 123 4567 890' };
    const text = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const cs = emailKusNaCeste({ ...vstup, jazyk: 'cs' });
    assert.equal(cs.subject, 'Váš kus je na cestě (objednávka DV2612001)');
    for (const v of ['Dobrý den,', 'je hotový a Zásilkovna ho už převzala', 'Z 123 4567 890', 'odpovězte na tento e-mail']) assert.ok(text(cs.html).includes(v), v);
    assert.ok(cs.html.includes('https://tracking.packeta.com/cs/Z1234567890"'));
    const en = emailKusNaCeste({ ...vstup, jazyk: 'en' });
    assert.equal(en.subject, 'Your piece is on its way (order DV2612001)');
    assert.ok(en.html.includes('<html lang="en">') && en.html.includes('https://tracking.packeta.com/en/Z1234567890"') && !/Sledov|Číslo/.test(text(en.html)));
    for (const { subject, html } of [cs, en]) assert.ok(!/[–—]|pletař|knitter/i.test(subject + text(html)), text(html));

    const z = zpravaKusNaCeste({ ...vstup, jazyk: 'cs', idempotencyKey: 'k' });
    assert.deepEqual([z.audience, z.to, z.replyTo, z.idempotencyKey], ['customer', 'zakaznik@na-miru-test.cz', 'obchod@na-miru-test.cz', 'k']);
    assert.throws(() => zpravaKusNaCeste({ ...vstup, brand: null }), /značka/);
    assert.throws(() => zpravaKusNaCeste({ ...vstup, objednavka: { cislo: '1', email: 'a@b.cz, c@d.cz' } }), /jedinou/);
  });

  test('první zpráva je až o doručení, nebo je bez času: zapíše se, co se ví', async () => {
    const x = await zakazka();
    await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) });
    assert.deepEqual([await casy(x), await stav(x)], [[DORUCENA.toISOString(), DORUCENA.toISOString()], ODESLANA]);
    const bezCasu = await zakazka();
    await tik({ [bezCasu.cislo]: hlaseni('collected', null) });
    assert.deepEqual(await casy(bezCasu), [NOW.toISOString(), null]);
  });

  test('den předání a převzetí je pražský: těsně po půlnoci patří k novému dni i splatnost odměny', async () => {
    const x = await zakazka();
    const poPulnoci = new Date(`${den(-2)}T23:30:00Z`);
    await tik({ [x.cislo]: hlaseni('delivered', poPulnoci) });
    assert.equal(prazskeDatum((await osloveni(x)).doruceno_at), den(-1));
    assert.equal(splatnostOdmeny(await zakazkaZDb(x)), pridejDny(den(-1), 14));
  });

  test('co předání není: dopravce má jen data, zásilka je zrušená nebo se vrací', async () => {
    for (const [popis, odpoved, kod = odpoved.codeText] of [
      ['jen data', hlaseni('received data', PREVZATA)], ['zrušená', hlaseni('cancelled', PREVZATA)], ['neznámý stav', hlaseni('unknown', PREVZATA)],
      ['vrácená', hlaseni('returned', DORUCENA)], ['cestou zpátky', hlaseni('departed', DORUCENA, true), 'posted back'],
      ['doručená zpátky odesílateli', hlaseni('delivered', DORUCENA, true), 'posted back'], ['zrušená cestou zpátky', hlaseni('cancelled', DORUCENA, true)],
    ]) {
      const x = await zakazka();
      await tik({ [x.cislo]: odpoved });
      assert.deepEqual([await casy(x), await stav(x), (await udalosti(x)).length], [[null, null], POSLAT, 0], popis);
      const o = await radekObjednavky(x);
      assert.deepEqual([o.packet_status, o.doruceno_at], [kod, null], `${popis}: k objednávce se zapíše`);
    }
    // Zásilka, kterou dopravce měl a teď ji veze zpátky: předání platí dál, zákazník kus nemá.
    const x = await zakazka({ stav: ODESLANA, osloveni: { predano_at: PREVZATA } });
    for (const kod of ['departed', 'posted back', 'arrived']) {
      await tik({ [x.cislo]: hlaseni(kod, DORUCENA, true) });
      assert.deepEqual([await casy(x), await stav(x)], [[PREVZATA.toISOString(), null], ODESLANA]);
      assert.equal(dalsiKrok(await zakazkaZDb(x), { now: NOW }).pripominka?.klic, `vraceny:${x.cislo}`, `${kod}: obsluha se dozví, že se vrací, a karta to říká pořád`);
    }
  });

  test('jen u Poslat zákazníkovi a Odeslaná zákazníkovi: dřív kus v balíku není a uzavřená poptávka se nemění', async () => {
    for (const s of ['objednana', 'prize_odeslana', 'hotova', 'zrusena']) {
      const x = await zakazka({ stav: s });
      await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) });
      assert.deepEqual([await casy(x), await stav(x), (await udalosti(x)).length], [[null, null], s, 0], s);
      assert.equal((await radekObjednavky(x)).packet_status, 'delivered', `${s}: k objednávce se zapíše`);
    }
    // Do Odeslaná zákazníkovi ji přepnula obsluha, dopravce doplní, co ví.
    const rucne = await zakazka({ stav: ODESLANA });
    await tik({ [rucne.cislo]: hlaseni('ready for pickup', PREVZATA) });
    assert.deepEqual([await casy(rucne), (await udalosti(rucne)).map((u) => u.detail.akce)], [[PREVZATA.toISOString(), null], ['predano']]);
  });

  test('bez vybrané pletařky se posune jen stav poptávky', async () => {
    const x = await zakazka({ osloveni: null });
    const jina = await zk.pletarka(shop);
    const nevybrana = await zk.oslov(x.p, jina, { stav: 'nevybrana', odeslano_at: cas(-14) });
    assert.deepEqual((await tik({ [x.cislo]: hlaseni('departed', PREVZATA) })).zpracovano, [x.id]);
    assert.equal(await stav(x), ODESLANA);
    assert.deepEqual(await casy({ o: nevybrana }), [null, null]);
  });

  test('co zapsala obsluha, dopravce nepřepíše', async () => {
    const [predano, doruceno] = [new Date(`${den(-4)}T12:00:00Z`), new Date(`${den(-3)}T12:00:00Z`)];
    const x = await zakazka({ stav: ODESLANA, osloveni: { predano_at: predano, doruceno_at: doruceno } });
    await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) });
    assert.deepEqual(await casy(x), [predano.toISOString(), doruceno.toISOString()]);
  });

  test('den od dopravce jen jednou na číslo: co obsluha potom smaže nebo vrátí, platí', async () => {
    const nic = { now: NOW, zpracuj: async () => {} };
    const den0 = (x, dne) => zapsatPredani(sql, x.p.id, { osloveniId: x.o, dne, ...nic });
    const znovu = async (x) => { await tik({ [x.cislo]: hlaseni('ready for pickup', DORUCENA) }); return [(await casy(x))[0], await stav(x)]; };
    // Den zapsal dopravce, nebo ho měla obsluha zapsaný ještě před ním. Smaže ho až potom.
    for (const [popis, predem] of [['den od dopravce', null], ['den od obsluhy', den(-5)]]) {
      const x = await zakazka();
      if (predem) await den0(x, predem);
      await tik({ [x.cislo]: hlaseni('arrived', PREVZATA) });
      assert.deepEqual(await den0(x, null), { ok: true, bezeZmeny: false }, popis);
      assert.deepEqual(await znovu(x), [null, ODESLANA], popis);
      assert.equal(dalsiKrok(await zakazkaZDb(x), { now: NOW }).pripominka?.klic, 'bez-predani', `${popis}: bez dne neběží splatnost, obsluha to ví`);
    }
    // Vrácený stav taky zůstane, i s dnem, který návrat smazal, dokud se nezmění číslo zásilky.
    for (const predano of [PREVZATA, null]) {
      const vraceny = await zakazka();
      await tik({ [vraceny.cislo]: hlaseni('arrived', PREVZATA) });
      await sql`UPDATE poptavky SET stav = ${POSLAT} WHERE id = ${vraceny.p.id}`;
      await sql`UPDATE poptavky_pletarky SET predano_at = ${predano} WHERE id = ${vraceny.o}`;
      assert.deepEqual(await znovu(vraceny), [predano?.toISOString() ?? null, POSLAT]);
      const cislo = noveCislo();
      await sql`UPDATE shop_orders SET tracking_number = ${cislo}, packet_status = '' WHERE id = ${vraceny.id}`;
      assert.deepEqual(await znovu({ ...vraceny, cislo }), [(predano ?? DORUCENA).toISOString(), ODESLANA], 'nové číslo je nový balík');
    }
    // Omyl opravený dřív, než balík dopravce převzal: den doplní on.
    const omyl = await zakazka();
    await den0(omyl, den(-3));
    await den0(omyl, null);
    assert.deepEqual(await znovu(omyl), [DORUCENA.toISOString(), ODESLANA]);
  });

  test('zakázka na dobírku a zakázka ze skladu: předání se zapíše, ať ji najde kterékoli hledání, a dopravce se ptá jednou', async () => {
    const dobirka = await zakazka({ payment_method: 'Dobírka', status: 'Vyřízena' });
    const v = await tik({ [dobirka.cislo]: hlaseni('delivered', DORUCENA) });
    assert.deepEqual([v.dotazy, v.dobirky, v.doruceno], [[dobirka.cislo], 1, 1]);
    assert.deepEqual([await casy(dobirka), await stav(dobirka)], [[DORUCENA.toISOString(), DORUCENA.toISOString()], ODESLANA]);

    const zeSkladu = await zakazka({ warehouse_sent_at: cas(-3) });
    const s = await tik({ [zeSkladu.cislo]: hlaseni('arrived', PREVZATA) });
    assert.deepEqual([s.dotazy, s.vyrizeno], [[zeSkladu.cislo], [zeSkladu.id]], 'objednávka se vyřídí jako dřív');
    assert.deepEqual([await casy(zeSkladu), await stav(zeSkladu)], [[PREVZATA.toISOString(), null], ODESLANA]);
  });

  test('po doručení je na řadě odměna: připomene ji tikOdmen(), sledování obsluze, zákazníkovi ani pletařce nic neposílá', async () => {
    const x = await zakazka({ stav: ODESLANA });
    const [odeslane, pushe] = [[], []];
    let hotovo;
    await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) }, {
      zpracuj: (db, volby) => (hotovo = zpracujZakazky(db, {
        ...volby, posli: async (z) => { odeslane.push(z); return { id: 'test' }; }, push: async (_opravneni, zprava) => { pushe.push(zprava); },
      })),
    });
    await hotovo;
    assert.equal(dalsiKrok(await zakazkaZDb(x), { now: NOW, smiOdmeny: true }).kod, 'odmena-udaje');
    assert.deepEqual([...await sql`SELECT event_key FROM notification_log WHERE event_key LIKE ${`zakazka:${x.o}:%`}`], []);
    assert.deepEqual([odeslane, pushe], [[], []]);
  });

  test('zásilka, o které dopravce nic neví: od 7. dne to říká karta i připomínka, po opravě čísla se počítá znovu', async () => {
    const x = await zakazka({ podani: { podano_at: cas(-8), zdroj: 'rucne' } });
    await sql`INSERT INTO poptavky_udalosti (poptavka_id, druh, text, detail) VALUES (${x.p.id}, 'pletarky', 'Číslo', ${sql.json({ akce: 'cislo-zasilky', zasilka: x.cislo, order_id: x.id })})`;
    const dostala = (cislo, kdy) => sql`INSERT INTO pletarky_zpravy ${sql({ osloveni_id: x.o, druh: 'kod', klic: cislo, data: sql.json({}), pokusu: 1, pokus_at: kdy, odeslano_at: kdy })}`;
    const krok = async () => {
      const k = dalsiKrok(await zakazkaZDb(x), { now: NOW });
      return [k.kod, k.text, k.naliehave, k.pripominka?.klic ?? null];
    };
    const nezna = (cislo) => tik({ [cislo]: new Error('Packeta API: PacketIdFault') });
    await dostala(x.cislo, cas(-8));
    assert.deepEqual(await krok(), ['podani', `Pletařka má číslo zásilky od ${ceskeDatum(den(-8))} a balík ještě nepodala. Ozvěte se jí.`, true, `nepodano:${x.cislo}`],
      'dopravce se ještě nikdo nezeptal');
    await nezna(x.cislo);
    assert.deepEqual(await krok(), ['podani', `Zásilkovna o zásilce ${formatujCisloZasilky(x.cislo)} nic neví. Zkontrolujte číslo.`, true, `neznama-zasilka:${x.cislo}`]);
    const cislo = noveCislo();
    assert.deepEqual(await zapsatCisloZasilky(sql, x.p.id, { cislo, now: NOW, zpracuj: async () => {} }), { ok: true, bezeZmeny: false });
    await dostala(cislo, NOW);
    await nezna(cislo);
    assert.deepEqual(await krok(), ['podani', 'Pletařka má číslo zásilky, čekáme, až balík podá.', false, null]);
  });

  test('číslo zapsané až po předání: všechny lhůty běží od něj, ne od předání té první zásilky', async () => {
    const krok = async (x, n) => { const k = dalsiKrok(await zakazkaZDb(x), { now: cas(n) }); return [k.kod, k.pripominka?.klic ?? null]; };
    // Od kdy ho objednávka má: to poslední, co se o něm ví.
    const od = [];
    for (const data of [{ podani: null }, { podani: { podano_at: cas(-3) } }, { podani: { podano_at: cas(-9), posledni_pokus_at: cas(-4) } }, { tracking_number: '' }]) {
      od.push((await zakazkaZDb(await zakazka(data))).cislo_od);
    }
    assert.deepEqual(od, [cas(-20), cas(-3), cas(-4), null]);

    const x = await zakazka({ stav: ODESLANA, packet_status: 'returned', osloveni: { predano_at: cas(-10) } });
    assert.deepEqual(await krok(x, 0), ['na-ceste', `vraceny:${x.cislo}`]);
    const cislo = noveCislo();
    assert.deepEqual(await zapsatCisloZasilky(sql, x.p.id, { cislo, now: NOW, zpracuj: async () => {} }), { ok: true, bezeZmeny: false });
    for (const [popis, odpoved, dnu, klic] of [
      ['dopravce ho nezná', new Error('Packeta API: PacketIdFault'), 7, `neznama-zasilka:${cislo}`], ['balík zatím nemá', hlaseni('received data', NOW), 7, `nema:${cislo}`],
      ['balík má', hlaseni('arrived', NOW), 16, `nedoruceny:${cislo}`],
    ]) {
      await tik({ [cislo]: odpoved });
      assert.deepEqual([await krok(x, dnu - 1), await krok(x, dnu)], [['na-ceste', null], ['na-ceste', klic]], popis);
    }
  });

  test('dopravce balík nemá: obsluze se to připomene i potom, co zapsala předání, a u každého čísla jednou', async () => {
    const x = await zakazka({ packet_status: 'received data', packet_checked_at: NOW });
    await sql`INSERT INTO pletarky_zpravy ${sql({ osloveni_id: x.o, druh: 'kod', klic: x.cislo, data: sql.json({}), pokusu: 1, pokus_at: cas(-7), odeslano_at: cas(-7) })}`;
    const pushe = [];
    const zpracuj = (db, volby) => zpracujZakazky(db, { ...volby, push: async (_db, _poptavka, { body }) => { pushe.push(body.split('.')[0]); } });
    const kolo = async (n) => { await zpracuj(sql, { orderId: x.id, now: cas(n) }); return pushe.splice(0); };
    assert.deepEqual([await kolo(0), await kolo(1)], [[`Pletařka má číslo zásilky od ${ceskeDatum(den(-7)).split('.')[0]}`], []]);
    assert.deepEqual(await zapsatPredani(sql, x.p.id, { osloveniId: x.o, dne: den(0), now: NOW, zpracuj }), { ok: true, bezeZmeny: false });
    assert.deepEqual([await kolo(6), await kolo(7), await kolo(8)], [[], ['Zásilkovna balík zatím nemá'], []]);
  });

  // ── Vyřízení objednávky ──────────────────────────────────────

  /** Zakázka, jak vypadá po zaplacení: převod, zaplacená zálohová faktura a vydaná konečná. */
  async function zaplacena(data = {}) {
    const x = await zakazka({ payment_method: 'Bankovní převod', status: 'Přijata', ...data });
    for (const type of ['proforma', 'issued']) {
      await sql`INSERT INTO accounting_invoices ${sql({ id: `sled-f-${zk.r}-${++poradi}`, type, number: `SF${zk.r}${poradi}`, status: 'Zaplacena', order_id: x.id, shop_id: shop.id })}`;
    }
    return x;
  }

  /** Jak je na tom objednávka: [stav, vyřídil ji automat, co se nepovedlo, kolik má vydaných faktur]. */
  async function vyrizeni(x) {
    const o = await radekObjednavky(x);
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM accounting_invoices WHERE order_id = ${x.id} AND type = 'issued'`;
    return [o.status, o.auto_fulfilled_at !== null, o.auto_fulfill_error, n];
  }
  const CEKA = ['Přijata', false, '', 1];
  const VYRIZENA = ['Vyřízena', true, '', 1];

  /**
   * Tik se skutečným vyřízením, nebo s podstrčeným `vyrid`; objednávky jiných testů nechá
   * být. Vrací navíc ptalSe(x) = kolikrát se zeptal dopravce, komu šla faktura e-mailem
   * a co přišlo obsluze.
   */
  async function tikVyridi(stavy = {}, { vyrid = null } = {}) {
    const [dotazy, emaily, pushe] = [[], [], []];
    const skutecne = (db, log, id, opts) => vyridObjednavku(db, log, id, { ...opts, odesliFakturu: async (_sql, o) => { emaily.push(o.id); } });
    const v = await tik(stavy, {
      nactiStav: async (cislo) => {
        dotazy.push(cislo);
        if (!Object.hasOwn(stavy, cislo)) throw new Error('cizí zásilka');
        return stavy[cislo];
      },
      vyrid: async (db, log, id, opts) => (id.startsWith(`sled-o-${zk.r}-`) ? (vyrid ?? skutecne)(db, log, id, opts) : { vysledek: 'nic' }),
      notify: async (zprava) => { pushe.push(zprava); },
    });
    return { ...v, ptalSe: (x) => dotazy.filter((cislo) => cislo === x.cislo).length, emaily, pushe };
  }
  /** Od posledního dotazu nebo pokusu o vyřízení uplynula hodina. */
  const zaHodinu = (x) => sql`UPDATE shop_orders SET packet_checked_at = ${minut(-INTERVAL_DORUCENI_MIN)} WHERE id = ${x.id}`;

  test('dopravce převzal balík s hotovým kusem: objednávka se vyřídí sama, bez druhé faktury a bez e-mailu, a doručení se sleduje dál', async () => {
    const x = await zaplacena();
    await tikVyridi({ [x.cislo]: hlaseni('received data', PREVZATA) });
    assert.deepEqual([await vyrizeni(x), await stav(x)], [CEKA, POSLAT], 'dopravce má jen data');
    const prvni = await tikVyridi({ [x.cislo]: hlaseni('arrived', PREVZATA) });
    assert.deepEqual([await vyrizeni(x), await stav(x)], [VYRIZENA, ODESLANA]);
    assert.deepEqual([prvni.ptalSe(x), prvni.vyrizene, prvni.problemy, prvni.emaily, prvni.pushe], [1, [(await radekObjednavky(x)).order_number], 0, [], []]);
    const druhy = await tikVyridi({ [x.cislo]: hlaseni('delivered', DORUCENA) });
    assert.deepEqual([druhy.ptalSe(x), druhy.vyrizene, druhy.emaily], [1, [], []]);
    assert.deepEqual([await vyrizeni(x), await casy(x)], [VYRIZENA, [PREVZATA.toISOString(), DORUCENA.toISOString()]]);
  });

  test('vyřídí se i rovnou doručená, odeslaná rukou, už Hotová a bez vybrané pletařky', async () => {
    for (const [popis, data, kod, potom] of [
      ['rovnou doručená', {}, 'delivered', ODESLANA], ['odeslaná rukou', { stav: ODESLANA }, 'departed', ODESLANA],
      ['Hotová', { stav: 'hotova' }, 'delivered', 'hotova'], ['bez pletařky', { osloveni: null }, 'collected', ODESLANA],
    ]) {
      const x = await zaplacena(data);
      const v = await tikVyridi({ [x.cislo]: hlaseni(kod, DORUCENA) });
      assert.deepEqual([await vyrizeni(x), await stav(x), v.emaily, v.pushe], [VYRIZENA, potom, [], []], popis);
    }
  });

  test('sama se nevyřídí: stornovaná, vrácená z Vyřízena, zrušená, vracející se a dřívější balík, i když ho zákazník převzal', async () => {
    for (const [popis, data, kody = ['arrived', 'delivered'], vraciSe = false] of [
      ['stornovaná', { stav: ODESLANA, status: 'Stornována' }],
      ['vyřídil ji automat a člověk ji vrátil', { stav: ODESLANA, auto_fulfilled_at: cas(-1) }],
      ['zrušená poptávka', { stav: 'zrusena' }],
      ['vrací se', { stav: ODESLANA }, ['departed', 'delivered'], true],
      ['zrušená zásilka', { stav: ODESLANA }, ['cancelled']],
      ['kus se teprve plete', { stav: 'objednana' }],
      ['kus je teprve na přízi', { stav: 'prize_odeslana' }],
    ]) {
      const x = await zaplacena(data);
      const predtim = await vyrizeni(x);
      for (const kod of kody) {
        const v = await tikVyridi({ [x.cislo]: hlaseni(kod, DORUCENA, vraciSe) });
        assert.deepEqual([v.ptalSe(x), await vyrizeni(x), v.pushe], [1, predtim, []], `${popis}: ${kod}`);
        await zaHodinu(x);
        assert.deepEqual([(await tikVyridi()).vyrizene, await vyrizeni(x)], [[], predtim], `${popis}: ${kod}, za hodinu`);
      }
    }
  });

  test('objednávku, ze které už dřív odešel jiný balík, vyřídí až balík s kusem, nebo Odeslaná zákazníkovi od obsluhy', async () => {
    const drive = () => zaplacena({ stav: 'prize_odeslana', packet_status: 'delivered', doruceno_at: cas(-10), packet_checked_at: cas(-10) });
    const x = await drive();
    const cislo = noveCislo();
    assert.deepEqual(await zapsatCisloZasilky(sql, x.p.id, { cislo, now: NOW, zpracuj: async () => {} }), { ok: true, bezeZmeny: false });
    await sql`UPDATE poptavky SET stav = ${POSLAT} WHERE id = ${x.p.id}`;
    await tikVyridi({ [cislo]: hlaseni('received data', PREVZATA) });
    assert.deepEqual(await vyrizeni(x), CEKA);
    await tikVyridi({ [cislo]: hlaseni('arrived', PREVZATA) });
    assert.deepEqual([await vyrizeni(x), await stav(x)], [VYRIZENA, ODESLANA]);

    // Kus odešel jinak. Na doručený balík se dopravce neptá a jeho dny se k zakázce nezapíšou.
    const rucne = await drive();
    assert.deepEqual([(await tikVyridi()).vyrizene, await vyrizeni(rucne)], [[], CEKA]);
    await sql`UPDATE poptavky SET stav = ${ODESLANA} WHERE id = ${rucne.p.id}`;
    const v = await tikVyridi();
    assert.deepEqual([v.ptalSe(rucne), await vyrizeni(rucne), await casy(rucne)], [0, VYRIZENA, [null, null]]);
  });

  test('vyřízení se nepovede: důvod je u objednávky, přijde jedno upozornění a za hodinu se zkusí znovu, i když balík mezitím dorazil', async () => {
    const spadne = { vyrid: async () => { throw Object.assign(new Error('databáze neodpovídá'), { detail: 'Failing row contains (Jana Zákaznice)' }); } };
    const NEVYRIZENA = ['Přijata', false, 'Vyřízení spadlo: databáze neodpovídá', 1];
    const x = await zaplacena();
    const prvni = await tikVyridi({ [x.cislo]: hlaseni('delivered', DORUCENA) }, spadne);
    assert.deepEqual([await vyrizeni(x), prvni.vyrizene, prvni.problemy], [NEVYRIZENA, [], 1]);
    assert.deepEqual([await stav(x), await casy(x)], [ODESLANA, [DORUCENA.toISOString(), DORUCENA.toISOString()]], 'zakázka je zapsaná');
    const cisloObjednavky = (await radekObjednavky(x)).order_number;
    assert.deepEqual(prvni.pushe.map((z) => [z.body, z.url]), [[`#${cisloObjednavky} – databáze neodpovídá`, `/ucetnictvi/objednavky/${x.id}`]]);
    assert.ok(prvni.log.includes('databáze neodpovídá') && !prvni.log.includes('Zákaznice'), prvni.log);
    // Do hodiny nic, potom další pokus. Dopravce se na doručený balík už neptá, upozornění je jedno za týden.
    const hned = await tikVyridi({}, spadne);
    assert.deepEqual([hned.problemy, hned.pushe], [0, []]);
    await zaHodinu(x);
    const druhy = await tikVyridi({}, spadne);
    assert.deepEqual([druhy.ptalSe(x), druhy.problemy, druhy.pushe, await vyrizeni(x)], [0, 1, [], NEVYRIZENA]);
    assert.equal((await tikVyridi({}, spadne)).problemy, 0, 'zase až za hodinu');
    // Poptávka vrácená na Poslat zákazníkovi čeká na kus, teprve potom se objednávka vyřídí.
    await sql`UPDATE poptavky SET stav = ${POSLAT} WHERE id = ${x.p.id}`;
    await zaHodinu(x);
    assert.deepEqual([(await tikVyridi()).vyrizene, await vyrizeni(x)], [[], NEVYRIZENA]);
    await sql`UPDATE poptavky SET stav = ${ODESLANA} WHERE id = ${x.p.id}`;
    const treti = await tikVyridi();
    assert.deepEqual([treti.ptalSe(x), treti.vyrizene, treti.emaily, await vyrizeni(x)], [0, [cisloObjednavky], [], VYRIZENA]);
  });

  test('balík na cestě, u kterého se vyřízení nepovedlo: znovu se zkusí s dalším dotazem na dopravce a jen jednou za tik', async () => {
    const [naCeste, zeSkladu] = [await zaplacena(), await zaplacena({ warehouse_sent_at: cas(-3) })];
    const stavy = { [naCeste.cislo]: hlaseni('arrived', PREVZATA), [zeSkladu.cislo]: hlaseni('arrived', PREVZATA) };
    const pokusy = [];
    const spadne = { vyrid: async (_sql, _log, id) => { pokusy.push(id); throw new Error('databáze neodpovídá'); } };
    await tikVyridi(stavy, spadne);
    assert.deepEqual(pokusy.splice(0).sort(), [naCeste.id, zeSkladu.id].sort());
    await tikVyridi({}, spadne);
    assert.deepEqual(pokusy, [], 'bez nového dotazu na dopravce ne');
    const druhy = await tikVyridi(stavy);
    assert.deepEqual([druhy.vyrizene.length, druhy.problemy, await vyrizeni(naCeste), await vyrizeni(zeSkladu)], [2, 0, VYRIZENA, VYRIZENA]);
  });

  test('bez vydané faktury jako u běžné objednávky: dobírce vznikne s vyřízením a zákazník ji dostane jednou, nezaplacený převod počká na obsluhu', async () => {
    const dobirka = await zakazka({ payment_method: 'Dobírka', status: 'Přijata' });
    const prvni = await tikVyridi({ [dobirka.cislo]: hlaseni('arrived', PREVZATA) });
    assert.deepEqual([await vyrizeni(dobirka), prvni.emaily, prvni.pushe], [VYRIZENA, [dobirka.id], []]);
    const druhy = await tikVyridi({ [dobirka.cislo]: hlaseni('delivered', DORUCENA) });
    assert.deepEqual([druhy.ptalSe(dobirka), await vyrizeni(dobirka), druhy.emaily], [1, VYRIZENA, []]);

    const prevod = await zakazka({ payment_method: 'Bankovní převod', status: 'Přijata' });
    const v = await tikVyridi({ [prevod.cislo]: hlaseni('arrived', PREVZATA) });
    assert.deepEqual([await vyrizeni(prevod), v.emaily, v.pushe.length],
      [['Přijata', false, 'Zálohová faktura není zaplacená, objednávka zůstala nevyřízená', 0], [], 1]);
  });

  test('co se vyřídí dodatečně: doručené zakázky na míru, jejichž kus odešel, nejvýš jednou za hodinu a šedesát dní od doručení', async () => {
    const dorucena = { stav: ODESLANA, packet_status: 'delivered', doruceno_at: cas(-3), packet_checked_at: minut(-INTERVAL_DORUCENI_MIN) };
    const PRIJEMCE = { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' };
    const ano = {
      'Odeslaná zákazníkovi': await zakazka(dorucena),
      'Hotová': await zakazka({ ...dorucena, stav: 'hotova' }),
      'bez vybrané pletařky': await zakazka({ ...dorucena, osloveni: null }),
      'těsně do šedesáti dní': await zakazka({ ...dorucena, doruceno_at: cas(-59) }),
    };
    const naCeste = await zakazka({ ...dorucena, packet_status: 'departed', doruceno_at: null });
    const vracena = await zakazka({ ...dorucena, stav: POSLAT, packet_status: 'departed', doruceno_at: null });
    const ne = {
      'na cestě, dopravce se na ni zeptá znovu': naCeste,
      'Poslat zákazníkovi': await zakazka({ ...dorucena, stav: POSLAT }),
      'kus se teprve plete': await zakazka({ ...dorucena, stav: 'prize_odeslana' }),
      'zrušená poptávka': await zakazka({ ...dorucena, stav: 'zrusena' }),
      'stornovaná': await zakazka({ ...dorucena, status: 'Stornována' }),
      'vyřízená': await zakazka({ ...dorucena, status: 'Vyřízena' }),
      'vyřídil ji automat a člověk ji vrátil': await zakazka({ ...dorucena, auto_fulfilled_at: cas(-2) }),
      'zkusilo se to před chvílí': await zakazka({ ...dorucena, packet_checked_at: minut(-INTERVAL_DORUCENI_MIN + 1) }),
      'starší než šedesát dní': await zakazka({ ...dorucena, doruceno_at: cas(-61) }),
      'vrací se': await zakazka({ ...dorucena, packet_status: 'posted back' }),
      'v balíku byla příze pro pletařku': await zakazka({ ...dorucena, nabidka: PRIJEMCE }),
      'nabídka není na míru': await zakazka({ ...dorucena, nabidka: { na_miru: false } }),
      'běžná objednávka': await objednavka({ packet_status: 'delivered', doruceno_at: cas(-3), packet_checked_at: cas(-3) }),
      'běžná dobírka': await objednavka({ payment_method: 'Dobírka', packet_status: 'delivered', doruceno_at: cas(-3), packet_checked_at: cas(-3) }),
    };
    const najdi = async (volby) => new Set((await najdiZakazkyKVyrizeni(sql, { now: NOW, davka: 1000, ...volby })).map((z) => z.id));
    const vybrane = await najdi();
    for (const [popis, x] of Object.entries(ano)) assert.ok(vybrane.has(x.id), `má se vyřídit: ${popis}`);
    for (const [popis, x] of Object.entries(ne)) assert.ok(!vybrane.has(x.id), `nemá se vyřídit: ${popis}`);
    // O převzetí se dopravce zmínil teď: vyřídí se i nedoručená, ale pořád jen ta, jejíž kus odešel.
    const ted = await najdi({ prevzate: [naCeste, vracena, ...Object.values(ne)].map((x) => x.id) });
    assert.deepEqual([ted.has(naCeste.id), ted.has(vracena.id)], [true, false]);
    for (const [popis, x] of Object.entries(ne)) {
      if (x !== naCeste) assert.equal(ted.has(x.id), ['zkusilo se to před chvílí', 'starší než šedesát dní'].includes(popis), popis);
    }
    // Texty detailu a seznamu (doplnZakazky) slibují vyřízení tomu, co se vyřídí nebo ještě může, a ničemu, co už ne.
    const slib = async (x) => {
      const o = { id: x.id, na_miru: true };
      await doplnZakazky(sql, [o]);
      return [o.nese_kus, o.poptavka_zrusena];
    };
    const ceka = await zakazka({ stav: 'prize_odeslana', tracking_number: '', podani: null });
    for (const [popis, x] of [...Object.entries(ano), ['na cestě', naCeste], ['kus se teprve plete, bez čísla zásilky', ceka]]) assert.deepEqual(await slib(x), [true, false], popis);
    const mimoBalik = await zakazka({ stav: 'hotova', tracking_number: '', podani: null });
    for (const [popis, x] of [['Hotová, kus odešel mimo balík', mimoBalik], ...['starší než šedesát dní', 'v balíku byla příze pro pletařku'].map((p) => [p, ne[p]])]) {
      assert.deepEqual(await slib(x), [false, false], popis);
    }
    assert.deepEqual(await slib(ne['zrušená poptávka']), [false, true]);
    const bezna = { id: ne['zrušená poptávka'].id, na_miru: false };
    await doplnZakazky(sql, [bezna]);
    assert.deepEqual(Object.keys(bezna), ['id', 'na_miru'], 'co není na míru, zůstane beze změny');
    // Ať je nevyřizuje tik dalších testů.
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ANY(${Object.values(ano).map((x) => x.id)})`;
  });

  test('příze z objednávky se ze skladu vydá až s vyřízením a jednou', async () => {
    const puvodni = shop;
    shop = await zk.eshop({ vyrobni_kroky: true });
    const tx = (fn) => S.transakceSkladu(sql, fn);
    const sku = `SLED-${zk.r}`.toUpperCase();
    const karty = [];
    const doklady = [];
    try {
      await sql`INSERT INTO shop_sklad (shop_id, rezim, sledovat_od) VALUES (${shop.id}, 'ostry', ${cas(-30)})`;
      karty.push((await tx((t) => S.zalozKartu(t, { kod: sku, nazev: 'Příze' }))).id);
      await tx((t) => S.pridejVazbu(t, { shopId: shop.id, sku, kartaId: karty[0] }));
      doklady.push((await tx((t) => S.prijem(t, { radky: [{ kartaId: karty[0], pocet: 10, cena: 10 }] }))).id);
      const x = await zaplacena();
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${x.id}, ${sku}, 'Příze', 3, 100)`;
      await tx(async (t) => {
        await S.zamkniObjednavku(t, x.id);
        await S.zacniSledovat(t, { id: x.id, shop_id: shop.id, created_at: cas(-20) }, 'dorovnani');
      });
      const sklad = async () => {
        await tx((t) => S.srovnejObjednavku(t, x.id));
        return [
          (await sql`SELECT stav, mnozstvi FROM sklad_rezervace WHERE order_id = ${x.id}`).map((r) => [r.stav, r.mnozstvi]),
          (await sql`SELECT mnozstvi FROM sklad_pohyby WHERE order_id = ${x.id}`).map((p) => p.mnozstvi),
        ];
      };
      assert.deepEqual(await sklad(), [[['aktivni', 3]], []], 'kus se teprve plete');
      await tikVyridi({ [x.cislo]: hlaseni('arrived', PREVZATA) });
      assert.deepEqual([await vyrizeni(x), await sklad()], [VYRIZENA, [[['vydana', 3]], [-3]]]);
      await tikVyridi({ [x.cislo]: hlaseni('delivered', DORUCENA) });
      assert.deepEqual(await sklad(), [[['vydana', 3]], [-3]], 'doručení ani další srovnání nic nevydá');
    } finally {
      await sql`DELETE FROM shop_sklad WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM obchod_problemy WHERE shop_id = ${shop.id} OR sklad_polozka_id = ANY(${karty})`;
      await sql`DELETE FROM sklad_rezervace WHERE order_id IN (SELECT order_id FROM sklad_objednavky WHERE shop_id = ${shop.id})`;
      await sql`DELETE FROM sklad_potreby WHERE order_id IN (SELECT order_id FROM sklad_objednavky WHERE shop_id = ${shop.id})`;
      await sql`DELETE FROM sklad_objednavky WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${karty})`;
      await sql`DELETE FROM sklad_doklady WHERE id = ANY(${doklady})`;
      await sql`DELETE FROM sklad_vazby WHERE shop_id = ${shop.id}`;
      await sql`DELETE FROM sklad_polozky WHERE id = ANY(${karty})`;
      shop = puvodni;
    }
  });

  // ── Souběh a chyby ───────────────────────────────────────────

  test('pošta, která neodpovídá, sledování nezdrží', async () => {
    const [prvni, druha] = [await zakazka(), await zakazka()];
    const v = await Promise.race([
      tik({ [prvni.cislo]: hlaseni('received data', PREVZATA), [druha.cislo]: hlaseni('arrived', PREVZATA) }, { zpracuj: () => new Promise(() => {}) }),
      new Promise((_, ne) => { setTimeout(() => ne(new Error('tik čeká na poštu')), 5_000).unref(); }),
    ]);
    assert.deepEqual([v.dotazy.length, await stav(druha)], [2, ODESLANA]);
    assert.ok(!(await tik({ [druha.cislo]: hlaseni('departed', DORUCENA) })).preskoceno, 'další tik běží');
  });

  test('obsluha přepsala číslo, zatímco dopravce odpovídal: stav staré zásilky se nikam nezapíše a ptá se na novou', async () => {
    for (const [popis, sloupce] of [['balík od pletařky', {}], ['ze skladu', { warehouse_sent_at: cas(-3) }]]) {
      const x = await zakazka({ ...sloupce, podani: { podano_at: cas(-1), zdroj: 'rucne' } });
      await sql`INSERT INTO poptavky_udalosti (poptavka_id, druh, text, detail) VALUES (${x.p.id}, 'pletarky', 'Číslo', ${sql.json({ akce: 'cislo-zasilky', zasilka: x.cislo, order_id: x.id })})`;
      const nove = noveCislo();
      const v = await tik({
        [x.cislo]: async () => {
          const zapis = await zapsatCisloZasilky(sql, x.p.id, { cislo: nove, now: NOW, zpracuj: async () => {} });
          assert.deepEqual(zapis, { ok: true, bezeZmeny: false }, popis);
          return hlaseni('delivered', DORUCENA);
        },
      });
      assert.deepEqual([v.dotazy, v.vyrizeno, v.zpracovano], [[x.cislo], [], []], popis);
      const o = await radekObjednavky(x);
      assert.deepEqual([o.tracking_number, o.packet_status, o.packet_status_at, o.doruceno_at], [nove, '', null, null], popis);
      assert.deepEqual([await casy(x), await stav(x)], [[null, null], POSLAT], popis);
      await tik({ [nove]: hlaseni('arrived', PREVZATA) });
      assert.deepEqual([await casy(x), await stav(x)], [[PREVZATA.toISOString(), null], ODESLANA], popis);
    }
  });

  test('obsluha a dopravce naráz: platí, kdo byl první, a poptávka se přepne jednou', async () => {
    const zapis = async (db, id, s, now) => { await db`UPDATE shop_orders SET packet_status = ${s.codeText}, packet_checked_at = ${now} WHERE id = ${id}`; };
    const nic = async () => {};
    for (const obsluhaPrvni of [true, false]) {
      const x = await zakazka();
      const obsluha = (db) => zapsatPredani(db, x.p.id, { osloveniId: x.o, dne: den(-5), now: NOW, zpracuj: nic, naCeste: nic });
      const dopravce = (db) => zapsatStavZasilky(db, x.id, { cislo: x.cislo, stav: hlaseni('arrived', PREVZATA), zapis, now: NOW, zpracuj: nic, naCeste: nic });
      const vysledky = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`, obsluhaPrvni ? [obsluha, dopravce] : [dopravce, obsluha]);
      assert.equal(vysledky[obsluhaPrvni ? 1 : 0], true, 'stav zásilky se k objednávce zapíše vždycky');
      // Obsluha, která stránku viděla bez předání, den zapíše i po dopravci: říká, kdy kus opravdu předala.
      assert.deepEqual((await casy(x))[0], `${den(-5)}T12:00:00.000Z`, `obsluha první: ${obsluhaPrvni}`);
      assert.equal((await udalosti(x)).filter((u) => u.detail.na === ODESLANA).length, 1);
    }
    // Stránka, která o předání od dopravce nevěděla, ho nepřepíše.
    const x = await zakazka();
    const [prvni, druha] = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`, [
      (db) => zapsatStavZasilky(db, x.id, { cislo: x.cislo, stav: hlaseni('arrived', PREVZATA), zapis, now: NOW, zpracuj: nic, naCeste: nic }),
      (db) => zapsatPredani(db, x.p.id, { osloveniId: x.o, dne: den(-5), videno: '', now: NOW, zpracuj: nic, naCeste: nic }),
    ]);
    assert.deepEqual([prvni, druha], [true, { chyba: 'zmenila-se' }]);
    assert.deepEqual(await casy(x), [PREVZATA.toISOString(), null]);
  });

  test('poptávka mezitím přešla na Poslat zákazníkovi, nebo se uzavřela: rozhodne stav pod zámkem', async () => {
    const x = await zakazka({ stav: 'prize_odeslana' });
    await tik({ [x.cislo]: async () => { await sql`UPDATE poptavky SET stav = ${POSLAT} WHERE id = ${x.p.id}`; return hlaseni('arrived', PREVZATA); } });
    assert.deepEqual([await casy(x), await stav(x)], [[PREVZATA.toISOString(), null], ODESLANA]);
    const zavrena = await zakazka();
    await tik({ [zavrena.cislo]: async () => { await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${zavrena.p.id}`; return hlaseni('arrived', PREVZATA); } });
    assert.deepEqual([await casy(zavrena), await stav(zavrena)], [[null, null], 'zrusena']);
  });

  test('v balíku objednávky kus není: jde v něm příze pletařce, nebo nabídka není na míru; zapíše se jen k objednávce', async () => {
    const zapis = async (db, id, s, now) => { await db`UPDATE shop_orders SET packet_status = ${s.codeText}, packet_checked_at = ${now} WHERE id = ${id}`; };
    const PRIJEMCE = { doruceni: 'prijemce', prijemce_jmeno: 'M', prijemce_prijmeni: 'S', prijemce_telefon: '+420608000111' };
    for (const [popis, nabidka] of [['příze pletařce', PRIJEMCE], ['nabídka není na míru', { na_miru: false }]]) {
      const x = await zakazka({ nabidka });
      const zpracovano = [];
      const zapsano = await zapsatStavZasilky(sql, x.id, {
        cislo: x.cislo, stav: hlaseni('delivered', DORUCENA), zapis, now: NOW, zpracuj: async (_sql, { orderId }) => { zpracovano.push(orderId); },
      });
      assert.deepEqual([zapsano, (await radekObjednavky(x)).packet_status], [true, 'delivered'], popis);
      assert.deepEqual([await casy(x), await stav(x), await udalosti(x), zpracovano], [[null, null], POSLAT, [], []], popis);
    }
  });

  test('objednávka mezitím přestala patřit k nabídce: stav se zapíše jen k ní', async () => {
    const x = await zakazka();
    await tik({ [x.cislo]: async () => { await sql`UPDATE nabidky SET shop_order_id = NULL WHERE shop_order_id = ${x.id}`; return hlaseni('arrived', PREVZATA); } });
    assert.deepEqual([(await radekObjednavky(x)).packet_status, await casy(x), await stav(x)], ['arrived', [null, null], POSLAT]);
  });

  test('chyba dopravce nebo zápisu u jedné zakázky ostatní nezdrží, zkusí se za hodinu a do logu nejde nic osobního', async () => {
    const [bezOdpovedi, bezZapisu, dobra] = [await zakazka(), await zakazka(), await zakazka()];
    // Zápis zakázky padá tak, jak by spadl při poruše databáze: chyba nese i data řádku.
    const vadna = `sled_vadna_${zk.r}`;
    await sql.unsafe(`CREATE FUNCTION ${vadna}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'zapis selhal' USING DETAIL = 'Failing row contains (Jana Zákaznice, zakaznice@na-miru-test.cz)'; END $$`);
    await sql.unsafe(`CREATE TRIGGER ${vadna} BEFORE UPDATE OF predano_at ON poptavky_pletarky FOR EACH ROW WHEN (NEW.id = ${bezZapisu.o}) EXECUTE FUNCTION ${vadna}()`);
    try {
      const v = await tik({
        [bezOdpovedi.cislo]: new Error('Packeta API: timeout'), [bezZapisu.cislo]: hlaseni('arrived', PREVZATA), [dobra.cislo]: hlaseni('arrived', PREVZATA),
      });
      assert.equal(v.zakazky >= 3, true);
      assert.deepEqual([await casy(dobra), await stav(dobra)], [[PREVZATA.toISOString(), null], ODESLANA]);
      for (const x of [bezOdpovedi, bezZapisu]) {
        const o = await radekObjednavky(x);
        assert.deepEqual([o.packet_status, o.packet_checked_at.toISOString(), await stav(x), await casy(x)], ['', NOW.toISOString(), POSLAT, [null, null]]);
      }
      assert.ok(v.log.includes('zapis selhal'));
      assert.ok(!v.log.includes('Zákaznice') && !v.log.includes('@na-miru-test.cz'), v.log);
    } finally {
      await sql.unsafe(`DROP FUNCTION ${vadna}() CASCADE`);
    }
    // Za hodinu se zkusí znovu.
    assert.ok((await najdiZakazkyPletarek(sql, { now: minut(INTERVAL_DORUCENI_MIN), davka: 1000 })).some((z) => z.id === bezZapisu.id));
  });
});
