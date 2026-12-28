// Živnost a plátce DPH z ARES (src/ares.js) a co z nich a z počtu zakázek ví
// karta poptávky (src/pletarky-zivnost.js).
//
//   • volná živnost ke dni: běžící, přerušená, zaniklá, žádná; stačí jedna
//     běžící, jiné druhy se nepočítají;
//   • výpadek a neznámý tvar odpovědi nevyhodí a řekne „nezjištěno“;
//   • z odpovědi (nese osoby a adresy) zůstane jen stav a den, do logu nic;
//   • mezipaměť 24 hodin, po neúspěchu 5 minut; limit 5 vteřin;
//   • v testech bez ARES_URL se na skutečný ARES nechodí, v produkci bez něj ano;
//   • karta: jen pletařky s IČO a nabídkou, nejvýš 20, po dvou najednou, věta
//     o plátci DPH jen při neshodě s profilem;
//   • výběr: stav k uložení, výpadek ho nezastaví;
//   • zakázky za 12 měsíců, i po výměně pletařky.
//
// ARES je podstrčený, na síť se nechodí. Databázová část jede v transakci,
// která se na konci vrátí. Osoby v odpovědích jsou smyšlené.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/ares-zivnost.test.js

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { nactiFirmu, nactiPlatceDph, nactiZivnost, zapomenCiselnik, zapomenOvereni } from '../src/ares.js';
import { zakazekBezIco, zivnostProVyber, zivnostiOslovenych } from '../src/pletarky-zivnost.js';
import { novyEshop, vTransakci, volbyDb } from './pomocnici/migrace-obchod.js';

const ICO = '27082440';
const NOW = new Date('2026-12-28T10:00:00Z');
const DNES = '2026-12-28';
const za = (ms) => new Date(NOW.getTime() + ms);
const MINUTA = 60_000;
const HODINA = 60 * MINUTA;

const volna = (data = {}) => ({ druhZivnosti: 'L', predmetPodnikani: 'Výroba, obchod a služby', datumVzniku: '2020-01-01', ...data });
const preruseni = (platnostOd, platnostDo) => ({ preruseniZivnosti: [{ platnostOd, ...(platnostDo ? { platnostDo } : {}) }] });
/** Výpis živnostenského rejstříku s osobou a adresou, jaké v něm bývají. */
const vypis = (...zivnosti) => ({
  icoId: ICO,
  zaznamy: [{
    primarniZaznam: true, obchodniJmeno: 'Drahomíra Smyšlená', zivnosti,
    osobaPodnikatel: { jmeno: 'Drahomíra', prijmeni: 'Smyšlená', datumNarozeni: '1961-02-03', adresaPobytu: { textovaAdresa: 'Klubíčková 7, Přízov' } },
  }],
});
const zaklad = (stavZdrojeDph) => ({ ico: ICO, obchodniJmeno: 'Drahomíra Smyšlená', seznamRegistraci: { stavZdrojeRzp: 'AKTIVNI', ...(stavZdrojeDph ? { stavZdrojeDph } : {}) } });

/** Podstrčený ARES: { 'cesta/IČO': tělo, číslo (status) nebo funkce }, jinak 404. Pamatuje si dotazy a kolik jich běželo najednou. */
function ares(trasy = {}) {
  const dotazy = [];
  let bezi = 0;
  const napodobenina = {
    dotazy, najednou: 0,
    fetchImpl: async (url) => {
      const cesta = new URL(url).pathname.replace(/^.*\/rest\//, '');
      dotazy.push(cesta);
      napodobenina.najednou = Math.max(napodobenina.najednou, ++bezi);
      try {
        await new Promise((res) => setImmediate(res));
        const t = trasy[cesta];
        if (typeof t === 'function') return t();
        if (typeof t === 'number') return new Response('{}', { status: t });
        return t === undefined ? new Response('{}', { status: 404 }) : Response.json(t);
      } finally {
        bezi--;
      }
    },
  };
  return napodobenina;
}
const rzp = (ico = ICO) => `ekonomicke-subjekty-rzp/${ico}`;
const zakladni = (ico = ICO) => `ekonomicke-subjekty/${ico}`;

beforeEach(() => zapomenOvereni());

describe('volná živnost podle ARES', () => {
  const stavPro = async (telo) => {
    zapomenOvereni();
    return (await nactiZivnost(ICO, { fetchImpl: ares({ [rzp()]: telo }).fetchImpl, now: NOW })).stav;
  };

  test('běžící, přerušená a zaniklá podle dne', async () => {
    for (const [zivnost, stav] of [
      [volna(), 'plati'],
      [volna({ datumZaniku: '2026-12-29' }), 'plati'],
      [volna({ datumZaniku: DNES }), 'zanikla'],
      [volna({ datumZaniku: '2019-05-31' }), 'zanikla'],
      [volna(preruseni('2026-12-28')), 'prerusena'],
      [volna(preruseni('2026-12-29')), 'plati'],
      [volna(preruseni('2026-01-01', '2027-06-30')), 'prerusena'],
      [volna(preruseni('2026-01-01', DNES)), 'prerusena'],
      [volna(preruseni('2026-01-01', '2026-12-27')), 'plati'],
      [volna({ preruseniZivnosti: [...preruseni('2021-01-01', '2021-12-31').preruseniZivnosti, ...preruseni('2026-11-01').preruseniZivnosti] }), 'prerusena'],
      [volna({ preruseniZivnosti: [] }), 'plati'],
      [volna({ datumZaniku: '2026-10-01', ...preruseni('2026-01-01') }), 'zanikla'],
    ]) assert.equal(await stavPro(vypis(zivnost)), stav, JSON.stringify(zivnost));
  });

  test('jen druh L; z víc živností a záznamů stačí jedna běžící', async () => {
    const jine = [{ druhZivnosti: 'R' }, { druhZivnosti: 'V' }, { druhZivnosti: 'K' }];
    const zanikla = volna({ datumZaniku: '2020-01-01' });
    const prerusena = volna(preruseni('2026-01-01'));
    assert.equal(await stavPro(vypis(...jine)), 'neni', 'řemeslná ani vázaná nestačí');
    assert.equal(await stavPro(vypis()), 'neni');
    assert.equal(await stavPro(vypis(zanikla, ...jine)), 'zanikla');
    assert.equal(await stavPro(vypis(zanikla, prerusena)), 'prerusena');
    assert.equal(await stavPro(vypis(zanikla, prerusena, volna())), 'plati');
    assert.equal(await stavPro({ zaznamy: [...vypis(zanikla).zaznamy, ...vypis(volna()).zaznamy] }), 'plati', 'druhý záznam');
    assert.equal(await stavPro(404), 'neni', 'v živnostenském rejstříku není');
  });

  test('výpadek a neznámý tvar odpovědi: nezjištěno, nevyhodí', async () => {
    for (const [co, telo] of [
      ['chyba serveru', 500], ['bez práva', 403],
      ['síť', () => { throw new TypeError('fetch failed'); }],
      ['časový limit', () => { throw new DOMException('timeout', 'TimeoutError'); }],
      ['stránka místo dat', () => new Response('<html>', { status: 200 })],
      ['prázdný objekt', {}], ['záznamy nejsou seznam', { zaznamy: 'nic' }], ['žádný záznam', { zaznamy: [] }],
      ['záznam bez živností', { zaznamy: [{ primarniZaznam: true }] }], ['živnosti nejsou seznam', { zaznamy: [{ zivnosti: { druhZivnosti: 'L' } }] }],
      ['přerušení není seznam', vypis(volna({ preruseniZivnosti: 'ano' }))], ['prázdná živnost', vypis(null)],
    ]) assert.equal(await stavPro(telo), 'nezjisteno', co);
  });

  test('neplatné IČO se na ARES neptá, jinak se ptá na živnostenský rejstřík', async () => {
    const a = ares({ [rzp()]: vypis(volna()) });
    for (const vadne of ['', null, undefined, '12345678', 'abc']) {
      assert.deepEqual(await nactiZivnost(vadne, { fetchImpl: a.fetchImpl, now: NOW }), { stav: 'nezjisteno', zjisteno: DNES }, String(vadne));
    }
    assert.deepEqual(a.dotazy, []);
    assert.deepEqual(await nactiZivnost(' 2708 2440', { fetchImpl: a.fetchImpl, now: NOW }), { stav: 'plati', zjisteno: DNES });
    assert.deepEqual(a.dotazy, [rzp()]);
  });

  test('z odpovědi zůstane jen stav a pražský den, do logu nejde nic', async (t) => {
    const zapsano = [];
    for (const druh of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, druh, (...x) => zapsano.push(x));
    const pulnoc = new Date('2026-12-28T23:30:00Z');
    const v = await nactiZivnost(ICO, { fetchImpl: ares({ [rzp()]: vypis(volna()) }).fetchImpl, now: pulnoc });
    assert.deepEqual(v, { stav: 'plati', zjisteno: '2026-12-29' });
    assert.deepEqual(await nactiZivnost(ICO, { fetchImpl: ares().fetchImpl, now: pulnoc }), v, 'ani z mezipaměti nic navíc');
    zapomenOvereni();
    await nactiZivnost(ICO, { fetchImpl: ares({ [rzp()]: 500 }).fetchImpl, now: pulnoc });
    assert.deepEqual(zapsano, []);
  });
});

describe('plátce DPH podle ARES', () => {
  test('jen s aktivní registrací; bez odpovědi nebo registrací nezjištěno', async () => {
    for (const [telo, platce] of [
      [zaklad('AKTIVNI'), true], [zaklad('NEEXISTUJICI'), false], [zaklad('HISTORICKY'), false], [zaklad(), false],
      [{ ico: ICO }, null], [404, null], [503, null], [() => { throw new TypeError('fetch failed'); }, null],
    ]) {
      zapomenOvereni();
      const a = ares({ [zakladni()]: telo });
      assert.equal(await nactiPlatceDph(ICO, { fetchImpl: a.fetchImpl, now: NOW }), platce, JSON.stringify(telo) ?? 'výpadek');
      assert.deepEqual(a.dotazy, [zakladni()]);
    }
  });
});

describe('mezipaměť, limit a pojistka testů', () => {
  test('zjištěný stav platí 24 hodin a drží den zjištění, neúspěch 5 minut', async () => {
    const a = ares({ [rzp()]: vypis(volna()), [zakladni()]: zaklad('AKTIVNI') });
    const zivnost = (kdy, z = a) => nactiZivnost(ICO, { fetchImpl: z.fetchImpl, now: kdy });
    const platce = (kdy, z = a) => nactiPlatceDph(ICO, { fetchImpl: z.fetchImpl, now: kdy });
    await zivnost(NOW);
    await platce(NOW);
    assert.deepEqual(await zivnost(za(24 * HODINA - 1)), { stav: 'plati', zjisteno: DNES }, 'den zjištění, ne dnešek');
    assert.equal(await platce(za(24 * HODINA - 1)), true);
    assert.deepEqual(a.dotazy, [rzp(), zakladni()], 'živnost a DPH se pamatují zvlášť');
    assert.deepEqual(await zivnost(za(24 * HODINA)), { stav: 'plati', zjisteno: '2026-12-29' });
    await platce(za(24 * HODINA));
    assert.equal(a.dotazy.length, 4);

    zapomenOvereni();
    const vypadek = ares({ [rzp()]: 503, [zakladni()]: 503 });
    for (const dotaz of [zivnost, platce]) {
      vypadek.dotazy.length = 0;
      await dotaz(NOW, vypadek);
      await dotaz(za(5 * MINUTA - 1), vypadek);
      assert.equal(vypadek.dotazy.length, 1, 'po neúspěchu se hned neptá znovu');
      await dotaz(za(5 * MINUTA), vypadek);
      assert.equal(vypadek.dotazy.length, 2);
    }
    assert.equal((await zivnost(za(10 * MINUTA))).stav, 'plati', 'ARES zase odpovídá');
  });

  test('živnost a DPH čekají nejvýš 5 vteřin, údaje firmy dál 10', async (t) => {
    const limity = [];
    const puvodni = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms) => { limity.push(ms); return puvodni(ms); });
    const { fetchImpl } = ares({ [rzp()]: vypis(volna()), [zakladni()]: zaklad() });
    await nactiZivnost(ICO, { fetchImpl, now: NOW });
    await nactiPlatceDph(ICO, { fetchImpl, now: NOW });
    assert.deepEqual(limity, [5000, 5000]);
    zapomenCiselnik();
    await nactiFirmu(ICO, { fetchImpl });
    assert.deepEqual(limity.slice(2), [10_000, 10_000]);
  });

  test('v testech bez ARES_URL se s výchozím fetch nikam nechodí, v produkci bez ARES_URL ano', async (t) => {
    const { NODE_ENV, ARES_URL } = process.env;
    const a = ares({ [rzp()]: vypis(volna()), [zakladni()]: zaklad('AKTIVNI') });
    t.mock.method(globalThis, 'fetch', a.fetchImpl);
    try {
      delete process.env.ARES_URL;
      process.env.NODE_ENV = 'test';
      assert.equal((await nactiZivnost(ICO)).stav, 'nezjisteno');
      assert.equal(await nactiPlatceDph(ICO), null);
      await assert.rejects(nactiFirmu(ICO), { kod: 'nedostupne' });
      assert.deepEqual(a.dotazy, []);

      process.env.NODE_ENV = 'production';
      assert.equal((await nactiZivnost(ICO)).stav, 'plati');
      assert.equal(await nactiPlatceDph(ICO), true);
      assert.deepEqual(a.dotazy, [rzp(), zakladni()]);
    } finally {
      for (const [klic, hodnota] of Object.entries({ NODE_ENV, ARES_URL })) {
        if (hodnota === undefined) delete process.env[klic];
        else process.env[klic] = hodnota;
      }
    }
  });
});

describe('karta poptávky a výběr', volbyDb, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let poradi = 0;

  /** Platné IČO: sedm číslic a kontrolní, pokaždé jiné. */
  function noveIco() {
    const sedm = String(7_000_000 + ++poradi);
    const soucet = [...sedm].reduce((s, c, i) => s + Number(c) * (8 - i), 0);
    return `${sedm}${(11 - (soucet % 11)) % 10}`;
  }
  async function eshop(tx) {
    const id = await novyEshop(tx, `ziv${r}${++poradi}`);
    await tx`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${id}, TRUE)`;
    return id;
  }
  async function pletarka(tx, shopId, data = {}) {
    const id = `ziv-${r}-${++poradi}`;
    await tx`INSERT INTO crm_contacts (id, email) VALUES (${id}, ${`${id}@pletarky-test.cz`})`;
    await tx`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered) VALUES (${id}, ${shopId}, TRUE)`;
    await tx`INSERT INTO pletarky ${tx({ id, contact_id: id, shop_id: shopId, smazat_po: '2028-12-28', zdroj: 'obsluha', ico: noveIco(), ...data })}`;
    return (await tx`SELECT id, ico FROM pletarky WHERE id = ${id}`)[0];
  }
  async function poptavka(tx, shopId, stav = 'nova') {
    const id = `ziv-p-${r}-${++poradi}`;
    await tx`INSERT INTO poptavky (id, cislo, shop_id, stav) VALUES (${id}, ${id}, ${shopId}, ${stav})`;
    return id;
  }
  const osloveni = async (tx, poptavkaId, pletarkaId, data) => String((await tx`
    INSERT INTO poptavky_pletarky ${tx({ poptavka_id: poptavkaId, pletarka_id: pletarkaId, cena_prace: 1500, termin: '2027-02-15', ...data })} RETURNING id`)[0].id);

  test('karta: jen pletařky s IČO a nabídkou, stav s větou a plátce DPH jen při neshodě s profilem', async () => {
    await vTransakci(async (tx) => {
      const shopId = await eshop(tx);
      const q = await poptavka(tx, shopId);
      const p = {};
      const o = {};
      for (const [klic, stav, profil, data] of [
        ['plati', 'nabidla'], ['prerusena', 'nabidla'], ['zanikla', 'nabidla'], ['neni', 'nabidla'], ['vypadek', 'nabidla'],
        ['oznacena', 'nabidla', { platce_dph: true }], ['neplatce', 'nabidla'], ['vybrana', 'vybrana'],
        ['bezIco', 'nabidla', { ico: '' }], ['odeslano', 'odeslano'], ['odmitla', 'odmitla'], ['nevybrana', 'nevybrana'], ['zrusena', 'zrusena'],
      ]) {
        p[klic] = await pletarka(tx, shopId, profil);
        o[klic] = await osloveni(tx, q, p[klic].id, { stav, ...data });
      }
      const jina = await poptavka(tx, shopId);
      await osloveni(tx, jina, p.odeslano.id, { stav: 'nabidla' });

      const a = ares({
        [rzp(p.plati.ico)]: vypis(volna()), [zakladni(p.plati.ico)]: zaklad('AKTIVNI'),
        [rzp(p.prerusena.ico)]: vypis(volna(preruseni('2026-01-01'))), [zakladni(p.prerusena.ico)]: zaklad('HISTORICKY'),
        [rzp(p.zanikla.ico)]: vypis(volna({ datumZaniku: '2026-01-01' })), [zakladni(p.zanikla.ico)]: zaklad(),
        [rzp(p.vypadek.ico)]: 503, [zakladni(p.vypadek.ico)]: 503,
        [rzp(p.oznacena.ico)]: vypis(volna()), [zakladni(p.oznacena.ico)]: zaklad('AKTIVNI'),
        [rzp(p.neplatce.ico)]: vypis(volna()), [zakladni(p.neplatce.ico)]: zaklad('NEEXISTUJICI'),
        [rzp(p.vybrana.ico)]: vypis(volna()), [zakladni(p.vybrana.ico)]: zaklad('AKTIVNI'),
      });
      const DPH = 'Podle ARES je plátce DPH, zaškrtněte to na kartě pletařky.';
      const cekane = {
        [o.plati]: { stav: 'plati', text: 'Volná živnost podle ARES platí.', dph: DPH },
        [o.prerusena]: { stav: 'prerusena', text: 'Volná živnost je podle ARES přerušená.', dph: null },
        [o.zanikla]: { stav: 'zanikla', text: 'Volná živnost podle ARES skončila.', dph: null },
        [o.neni]: { stav: 'neni', text: 'Podle ARES u tohoto IČO volná živnost není.', dph: null },
        [o.vypadek]: { stav: 'nezjisteno', text: 'Živnost se teď nepodařilo ověřit.', dph: null },
        [o.oznacena]: { stav: 'plati', text: 'Volná živnost podle ARES platí.', dph: null },
        [o.neplatce]: { stav: 'plati', text: 'Volná živnost podle ARES platí.', dph: null },
        [o.vybrana]: { stav: 'plati', text: 'Volná živnost podle ARES platí.', dph: DPH },
      };
      assert.deepEqual(await zivnostiOslovenych(tx, q, { fetchImpl: a.fetchImpl, now: NOW }), cekane);
      assert.ok(!a.dotazy.includes(zakladni(p.oznacena.ico)), 'označeného plátce není na co se ptát');
      assert.equal((await tx`SELECT platce_dph FROM pletarky WHERE id = ${p.plati.id}`)[0].platce_dph, false, 'profil se sám nepřepíše');

      // Po závazném potvrzení už se u vybrané nic neověřuje.
      await tx`UPDATE poptavky_pletarky SET potvrzeno_at = NOW() WHERE id = ${o.vybrana}`;
      delete cekane[o.vybrana];
      assert.deepEqual(await zivnostiOslovenych(tx, q, { fetchImpl: a.fetchImpl, now: NOW }), cekane);
      assert.deepEqual(await zivnostiOslovenych(tx, 'neexistuje', { fetchImpl: a.fetchImpl, now: NOW }), {});
    });
  });

  test('karta: nejvýš 20 pletařek a dva dotazy na ARES najednou', async () => {
    await vTransakci(async (tx) => {
      const shopId = await eshop(tx);
      const q = await poptavka(tx, shopId);
      const ids = [];
      for (let i = 0; i < 21; i++) ids.push(await osloveni(tx, q, (await pletarka(tx, shopId)).id, { stav: 'nabidla' }));
      const a = ares();
      const v = await zivnostiOslovenych(tx, q, { fetchImpl: a.fetchImpl, now: NOW });
      assert.deepEqual(Object.keys(v), ids.slice(0, 20));
      assert.deepEqual([a.najednou, a.dotazy.length], [2, 40]);
    });
  });

  test('výběr: { ico, stav, zjisteno } z mezipaměti nebo z ARES, bez IČO nic, výpadek ho nezastaví', async () => {
    await vTransakci(async (tx) => {
      const shopId = await eshop(tx);
      const q = await poptavka(tx, shopId);
      const [s, bez, vypadek] = [await pletarka(tx, shopId), await pletarka(tx, shopId, { ico: '' }), await pletarka(tx, shopId)];
      const oS = await osloveni(tx, q, s.id, { stav: 'nabidla' });
      const oBez = await osloveni(tx, q, bez.id, { stav: 'nabidla' });
      const oVypadek = await osloveni(tx, q, vypadek.id, { stav: 'nabidla' });
      const a = ares({ [rzp(s.ico)]: vypis(volna()), [rzp(vypadek.ico)]: () => { throw new TypeError('fetch failed'); } });
      const volby = { fetchImpl: a.fetchImpl, now: NOW };
      const zivnost = await zivnostProVyber(tx, oS, volby);
      assert.deepEqual(zivnost, { ico: s.ico, stav: 'plati', zjisteno: DNES });
      assert.deepEqual(await zivnostProVyber(tx, Number(oS), { ...volby, now: za(HODINA) }), zivnost);
      assert.deepEqual(a.dotazy, [rzp(s.ico)], 'podruhé z mezipaměti');
      assert.deepEqual(await zivnostProVyber(tx, oVypadek, volby), { ico: vypadek.ico, stav: 'nezjisteno', zjisteno: DNES });
      assert.equal(await zivnostProVyber(tx, oBez, volby), null);
      for (const cizi of ['999999999999', 'abc', '', null]) assert.equal(await zivnostProVyber(tx, cizi, volby), null, String(cizi));
      assert.equal(a.dotazy.length, 2);

      // Přesně to se uloží k oslovení.
      await tx`UPDATE poptavky_pletarky SET zivnost = ${tx.json(zivnost)} WHERE id = ${oS}`;
      assert.deepEqual((await tx`SELECT zivnost FROM poptavky_pletarky WHERE id = ${oS}`)[0].zivnost, zivnost);
    });
  });

  test('zakázky za 12 měsíců: vybraná ode dne výběru, zrušená jen se závazným potvrzením a ode dne potvrzení', async () => {
    await vTransakci(async (tx) => {
      const shopId = await eshop(tx);
      const pocet = async (id, now = NOW) => (await zakazekBezIco(tx, [id], { now })).get(id);
      // „Dnes“ je 28. 12. 2026: počítá se od 28. 12. 2025, dny pražské.
      for (const [popis, ceka, data, stavPoptavky] of [
        ['vybraná dnes', 1, { stav: 'vybrana', rozhodnuto_at: NOW }],
        ['vybraná u hotové poptávky', 1, { stav: 'vybrana', rozhodnuto_at: NOW }, 'hotova'],
        ['vybraná u zrušené poptávky', 0, { stav: 'vybrana', rozhodnuto_at: NOW }, 'zrusena'],
        ['první den okna, v UTC ještě předchozí', 1, { stav: 'vybrana', rozhodnuto_at: '2025-12-27T23:30:00Z' }],
        ['den před oknem', 0, { stav: 'vybrana', rozhodnuto_at: '2025-12-27T22:30:00Z' }],
        ['zrušená bez potvrzení', 0, { stav: 'zrusena', rozhodnuto_at: NOW }],
        ['zrušená s potvrzením', 1, { stav: 'zrusena', rozhodnuto_at: NOW, potvrzeno_at: '2026-10-01T10:00:00Z' }],
        ['zrušená s potvrzením u zrušené poptávky', 1, { stav: 'zrusena', rozhodnuto_at: NOW, potvrzeno_at: '2026-10-01T10:00:00Z' }, 'zrusena'],
        ['vyměněná teď, potvrzená před oknem', 0, { stav: 'zrusena', rozhodnuto_at: NOW, potvrzeno_at: '2025-11-01T10:00:00Z' }],
        ['jen nabídla', 0, { stav: 'nabidla', rozhodnuto_at: NOW }],
        ['nevybraná', 0, { stav: 'nevybrana', rozhodnuto_at: NOW }],
      ]) {
        const p = await pletarka(tx, shopId, { ico: '' });
        await osloveni(tx, await poptavka(tx, shopId, stavPoptavky), p.id, data);
        assert.equal(await pocet(p.id), ceka, popis);
      }

      const [a, b, bez] = [await pletarka(tx, shopId, { ico: '' }), await pletarka(tx, shopId, { ico: '' }), await pletarka(tx, shopId, { ico: '' })];
      for (const [p, kolik] of [[a, 3], [b, 1]]) {
        for (let i = 0; i < kolik; i++) await osloveni(tx, await poptavka(tx, shopId), p.id, { stav: 'vybrana', rozhodnuto_at: NOW });
      }
      assert.deepEqual([...await zakazekBezIco(tx, [a.id, b.id, bez.id, a.id], { now: NOW })], [[a.id, 3], [b.id, 1], [bez.id, 0]]);
      assert.equal((await zakazekBezIco(tx, [])).size, 0);
      assert.equal(await pocet(a.id, new Date('2027-12-28T10:00:00Z')), 3, 'po roce ještě ano');
      assert.equal(await pocet(a.id, new Date('2027-12-29T10:00:00Z')), 0, 'den nato už ne');
    });
  });
});
