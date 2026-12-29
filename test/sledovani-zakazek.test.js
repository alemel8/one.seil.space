// Sledování balíků s hotovým kusem (src/sledovani-zasilek.js) a zápis předání
// a doručení k zakázce na míru (zapsatStavZasilky v src/pletarky-kus.js).
//
// Potřebuje databázi, běžící server ne. Zásilkovna je podstrčená a na čísla,
// která test nezaložil, odpoví chybou. Hlídá hlavně:
//   – na které zakázky se dopravce ptá a jak dlouho, a že na objednávku, která
//     zakázkou není, nepřibyl žádný dotaz a dávka zůstala jedna;
//   – že předání a doručení se zapíše právě jednou, jen u Poslat zákazníkovi
//     a Odeslaná zákazníkovi, a ruční zápis obsluhy nepřepíše;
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
import { DORUCENI_KUSU_DNI, INTERVAL_DORUCENI_MIN, najdiZakazkyPletarek, tikSledovaniZasilek } from '../src/sledovani-zasilek.js';
import { zapsatCisloZasilky, zapsatPredani, zapsatStavZasilky } from '../src/pletarky-kus.js';
import { krokProPletarku, nactiZakazky, splatnostOdmeny, zpracujZakazky } from '../src/pletarky-postup.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;
delete process.env.PACKETA_API_PASSWORD;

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
    const [dotazy, zpracovano, vyrizeno, log] = [[], [], [], []];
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
      ...volby,
    });
    return { ...v, dotazy, zpracovano, vyrizeno, log: log.join(' ') };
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
    await zk?.uklid();
    await uvolnit?.();
    await sql.end();
    await closeAll();
  });

  // ── Na co se ptát ────────────────────────────────────────────

  test('na které zakázky se dopravce ptá: s číslem, nedoručené, bez konečného stavu a nejvýš šedesát dní', async () => {
    const DLOUHO = { created_at: cas(-150) };
    const kod = (x, created) => sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data, created_at) VALUES (${x.o}, 'kod', ${x.cislo}, ${sql.json({})}, ${created})`;
    const ano = {
      'balík z webu': await zakazka(),
      'číslo dorazilo po výpadku odpovědi, nebo ho nikdo nepodával': await zakazka({ podani: null }),
      'podání skončilo bez odpovědi': await zakazka({ ...DLOUHO, podani: { posledni_pokus_at: cas(-3), kod: 'nejiste' } }),
      'těsně do šedesáti dní': await zakazka({ ...DLOUHO, podani: { podano_at: cas(-DORUCENI_KUSU_DNI + 1) } }),
      'zbývá na cestě po hodině': await zakazka({ packet_status: 'departed', packet_checked_at: minut(-INTERVAL_DORUCENI_MIN) }),
      'veze se zpátky': await zakazka({ packet_status: 'posted back' }),
      'vyřízená objednávka': await zakazka({ status: 'Vyřízena' }),
      'bez vybrané pletařky': await zakazka({ osloveni: null }),
      'podaná před kusem': await zakazka({ stav: 'prize_odeslana' }),
    };
    const rozjeta = await zakazka({ ...DLOUHO, podani: { podano_at: cas(-120) } });
    await kod(rozjeta, cas(-2));
    ano['číslo z doby po zaplacení, pletařka ho dostala předevčírem'] = rozjeta;

    const stara = await zakazka({ ...DLOUHO, podani: { podano_at: cas(-120) } });
    await kod(stara, cas(-DORUCENI_KUSU_DNI - 1));
    const ne = {
      'všechno starší než šedesát dní': stara,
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
      zpracuj: async (_sql, { orderId }) => { videl = [orderId, await stav(x), await casy(x)]; },
    });
    assert.deepEqual(prvni.dotazy, [x.cislo]);
    assert.deepEqual(await casy(x), [PREVZATA.toISOString(), null]);
    assert.equal(await stav(x), ODESLANA);
    assert.deepEqual(videl, [x.id, ODESLANA, [PREVZATA.toISOString(), null]], 'co má odejít, se zjišťuje až po zápisu');
    const o = await radekObjednavky(x);
    assert.deepEqual([o.packet_status, o.packet_status_text, o.packet_status_at.toISOString(), o.packet_checked_at.toISOString(), o.doruceno_at],
      ['arrived', 'popis arrived', PREVZATA.toISOString(), NOW.toISOString(), null]);
    assert.deepEqual(await udalosti(x), [{ text: 'Stav: Poslat zákazníkovi → Odeslaná zákazníkovi', detail: { z: POSLAT, na: ODESLANA }, created_by: null }]);
    assert.equal(krokProPletarku(await zakazkaZDb(x), { now: NOW }), 'na-ceste');
    // Do hodiny se znovu neptá.
    assert.equal((await najdiZakazkyPletarek(sql, { now: minut(59), davka: 1000 })).some((z) => z.id === x.id), false);

    assert.deepEqual((await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) })).zpracovano, [x.id]);
    assert.deepEqual(await casy(x), [PREVZATA.toISOString(), DORUCENA.toISOString()], 'předání zůstalo');
    assert.equal((await radekObjednavky(x)).doruceno_at.toISOString(), DORUCENA.toISOString());
    assert.equal((await udalosti(x)).length, 1);
    assert.equal(krokProPletarku(await zakazkaZDb(x), { now: NOW }), 'doruceno');
    assert.deepEqual((await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) })).dotazy, [], 'doručená se už nesleduje');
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
    for (const [popis, odpoved] of [
      ['jen data', hlaseni('received data', PREVZATA)], ['zrušená', hlaseni('cancelled', PREVZATA)], ['neznámý stav', hlaseni('unknown', PREVZATA)],
      ['vrácená', hlaseni('returned', DORUCENA)], ['cestou zpátky', hlaseni('departed', DORUCENA, true)], ['doručená zpátky odesílateli', hlaseni('delivered', DORUCENA, true)],
    ]) {
      const x = await zakazka();
      await tik({ [x.cislo]: odpoved });
      assert.deepEqual([await casy(x), await stav(x), (await udalosti(x)).length], [[null, null], POSLAT, 0], popis);
      const o = await radekObjednavky(x);
      assert.deepEqual([o.packet_status, o.doruceno_at], [odpoved.codeText, null], `${popis}: k objednávce se zapíše`);
    }
    // Zásilka, kterou dopravce měl a teď ji veze zpátky: předání platí dál, zákazník kus nemá.
    const x = await zakazka({ stav: ODESLANA, osloveni: { predano_at: PREVZATA } });
    await tik({ [x.cislo]: hlaseni('posted back', DORUCENA, true) });
    assert.deepEqual([await casy(x), await stav(x)], [[PREVZATA.toISOString(), null], ODESLANA]);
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
    assert.deepEqual([await casy(rucne), (await udalosti(rucne)).length], [[PREVZATA.toISOString(), null], 0]);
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

  test('po doručení přijde obsluze připomínka zaplatit odměnu, zákazníkovi ani pletařce nic', async () => {
    const x = await zakazka({ stav: ODESLANA });
    const [odeslane, pushe] = [[], []];
    await tik({ [x.cislo]: hlaseni('delivered', DORUCENA) }, {
      zpracuj: (db, volby) => zpracujZakazky(db, {
        ...volby, posli: async (z) => { odeslane.push(z); return { id: 'test' }; }, push: async (_opravneni, zprava) => { pushe.push(zprava); },
      }),
    });
    const pripominky = await sql`SELECT event_key FROM notification_log WHERE event_key LIKE ${`zakazka:${x.o}:%`}`;
    assert.deepEqual(pripominky.map((r) => r.event_key), [`zakazka:${x.o}:odmena`]);
    assert.deepEqual(odeslane, []);
  });

  // ── Souběh a chyby ───────────────────────────────────────────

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
      const obsluha = (db) => zapsatPredani(db, x.p.id, { osloveniId: x.o, dne: den(-5), now: NOW, zpracuj: nic });
      const dopravce = (db) => zapsatStavZasilky(db, x.id, { cislo: x.cislo, stav: hlaseni('arrived', PREVZATA), zapis, now: NOW, zpracuj: nic });
      const vysledky = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`, obsluhaPrvni ? [obsluha, dopravce] : [dopravce, obsluha]);
      assert.equal(vysledky[obsluhaPrvni ? 1 : 0], true, 'stav zásilky se k objednávce zapíše vždycky');
      // Obsluha, která stránku viděla bez předání, den zapíše i po dopravci: říká, kdy kus opravdu předala.
      assert.deepEqual((await casy(x))[0], `${den(-5)}T12:00:00.000Z`, `obsluha první: ${obsluhaPrvni}`);
      assert.equal((await udalosti(x)).filter((u) => u.detail.na === ODESLANA).length, 1);
    }
    // Stránka, která o předání od dopravce nevěděla, ho nepřepíše.
    const x = await zakazka();
    const [prvni, druha] = await soubeh(sql, (tx) => tx`SELECT id FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`, [
      (db) => zapsatStavZasilky(db, x.id, { cislo: x.cislo, stav: hlaseni('arrived', PREVZATA), zapis, now: NOW, zpracuj: nic }),
      (db) => zapsatPredani(db, x.p.id, { osloveniId: x.o, dne: den(-5), videno: '', now: NOW, zpracuj: nic }),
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
