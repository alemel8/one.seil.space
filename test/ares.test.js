// ARES (src/ares.js) bez sítě: kontrolní číslice IČO, převod záznamu na
// sloupce crm_companies (adresa v Praze, v obci bez ulic, s číslem evidenčním,
// nestandardizovaná), spisová značka z výpisu OR, DIČ skupiny pro DPH, stav
// subjektu, číselník právních forem a chování nactiFirmu při chybách ARES.
// Záznamy jsou výřezy skutečných odpovědí ARES (prosinec 2026).
//
//   node --test test/ares.test.js

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  AresChyba, adresaSidla, formatPsc, mapaPravnichForem, nactiFirmu, normalizujIco,
  prevedZAres, spisovaZnacka, statusChyby, zapomenCiselnik,
} from '../src/ares.js';

const PRAHA = {
  ico: '27082440', obchodniJmeno: 'Alza.cz a.s.', dic: 'CZ27082440', pravniForma: '121', datumVzniku: '2003-08-26',
  sidlo: {
    kodStatu: 'CZ', nazevStatu: 'Česká republika', nazevObce: 'Praha', nazevMestskehoObvodu: 'Praha 7',
    nazevMestskeCastiObvodu: 'Praha 7', nazevUlice: 'Jankovcova', cisloDomovni: 1522, cisloOrientacni: 53,
    nazevCastiObce: 'Holešovice', psc: 17000, typCisloDomovni: 1, standardizaceAdresy: true,
    textovaAdresa: 'Jankovcova 1522/53, Holešovice, 17000 Praha 7',
  },
  seznamRegistraci: { stavZdrojeRos: 'AKTIVNI', stavZdrojeVr: 'AKTIVNI', stavZdrojeDph: 'AKTIVNI' },
};
const VR = {
  icoId: '27082440',
  zaznamy: [{ primarniZaznam: true, spisovaZnacka: [{ datumZapisu: '2003-08-26', soud: 'MSPH', oddil: 'B', vlozka: 8573 }] }],
};
const OBEC = {
  ico: '00226211', obchodniJmeno: 'Obec Nedašova Lhota', dic: 'CZ00226211', pravniForma: '801',
  sidlo: {
    kodStatu: 'CZ', nazevStatu: 'Česká republika', nazevObce: 'Nedašova Lhota', nazevCastiObce: 'Nedašova Lhota',
    cisloDomovni: 10, typCisloDomovni: 1, psc: 76332, textovaAdresa: 'č.p. 10, 76332 Nedašova Lhota',
  },
  seznamRegistraci: { stavZdrojeRos: 'AKTIVNI', stavZdrojeVr: 'NEEXISTUJICI' },
};
const CISELNIK = {
  ciselniky: [{
    kodCiselniku: 'PravniForma',
    polozkyCiselniku: [
      { kod: '121', nazev: [{ kodJazyka: 'cs', nazev: 'Akciová společnost' }], platnostDo: '9999-09-09' },
      { kod: '801', nazev: [{ kodJazyka: 'cs', nazev: 'Obec nebo městská část hlavního města Prahy' }], platnostDo: '9999-09-09' },
      { kod: '801', nazev: [{ kodJazyka: 'cs', nazev: 'Obec (obecní úřad)' }], platnostDo: '2001-12-31' },
      { kod: '999', nazev: [{ kodJazyka: 'en', nazev: 'Only English' }] },
    ],
  }],
};

describe('IČO', () => {
  test('osm číslic s platnou kontrolní číslicí', () => {
    assert.equal(normalizujIco('27082440'), '27082440');
    assert.equal(normalizujIco(' 2708 2440 '), '27082440', 'mezery se zahodí');
    assert.equal(normalizujIco('CZ27082440'), '27082440', 'DIČ místo IČO');
    assert.equal(normalizujIco('6947'), '00006947', 'kratší se doplní nulami zleva');
    assert.equal(normalizujIco(45317054), '45317054');
  });

  test('překlep v číslici, prázdno i dlouhé číslo neprojdou', () => {
    assert.equal(normalizujIco('27082441'), null, 'kontrolní číslice nesedí');
    assert.equal(normalizujIco('12345678'), null);
    assert.equal(normalizujIco(''), null);
    assert.equal(normalizujIco(null), null);
    assert.equal(normalizujIco('123456789'), null, 'devět číslic');
    assert.equal(normalizujIco('abc'), null);
  });

  test('zbytek 0 a 1 dává kontrolní číslici 1 a 0', () => {
    // Vážený součet 00064581 je 77 (zbytek 0 → 1), 27082440 je 133 (zbytek 1 → 0); obě IČO ARES zná.
    assert.equal(normalizujIco('00064581'), '00064581');
    assert.equal(normalizujIco('00064580'), null);
    assert.equal(normalizujIco('27082440'), '27082440');
    assert.equal(normalizujIco('27082441'), null);
  });
});

describe('převod záznamu ARES', () => {
  test('firma v Praze: obvod jako obec, PSČ s mezerou, spisová značka z OR', () => {
    assert.deepEqual(prevedZAres(PRAHA, { vr: VR, pravniFormy: new Map([['121', 'Akciová společnost']]) }), {
      ico: '27082440', name: 'Alza.cz a.s.', dic: 'CZ27082440',
      address: 'Jankovcova 1522/53', city: 'Praha 7', zip: '170 00', country: 'Česká republika',
      legal_form: 'Akciová společnost', founded_date: '2003-08-26',
      registration_info: 'B 8573 vedená u Městského soudu v Praze', company_status: 'Aktivní',
    });
  });

  test('obec bez ulic: název části obce před číslem, bez data vzniku a spisové značky', () => {
    const u = prevedZAres(OBEC);
    assert.equal(u.address, 'Nedašova Lhota 10', 'ARES píše jen „č.p. 10“');
    assert.equal(u.city, 'Nedašova Lhota');
    assert.equal(u.zip, '763 32');
    assert.equal(u.founded_date, '');
    assert.equal(u.registration_info, '');
    assert.equal(u.legal_form, 'Obec nebo městská část hlavního města Prahy', 'záložní číselník zná 801');
  });

  test('člen skupiny pro DPH dostane DIČ skupiny', () => {
    const u = prevedZAres({ ...PRAHA, dic: undefined, dicSkDph: 'CZ699001182' });
    assert.equal(u.dic, 'CZ699001182');
    assert.equal(prevedZAres({ ...PRAHA, dic: null }).dic, '', 'neplátce DIČ nemá');
  });

  test('stav: zaniklá podle data zániku, neaktivní bez aktivní registrace', () => {
    assert.equal(prevedZAres({ ...PRAHA, datumZaniku: '2020-01-01' }).company_status, 'Zaniklá');
    assert.equal(prevedZAres({ ...PRAHA, seznamRegistraci: { stavZdrojeRos: 'HISTORICKY', stavZdrojeVr: 'NEEXISTUJICI' } }).company_status, 'Neaktivní');
    assert.equal(prevedZAres({ ...PRAHA, seznamRegistraci: undefined }).company_status, 'Neaktivní');
  });

  test('číselník bez kódu: záložní název má přednost před kódem', () => {
    assert.equal(prevedZAres(PRAHA, { pravniFormy: new Map([['112', 'Společnost s ručením omezeným']]) }).legal_form, 'Akciová společnost');
  });

  test('332 v číselníku ARES chybí: název ze záložního seznamu', () => {
    const formy = new Map([['331', 'Příspěvková organizace']]); // stažený číselník bez 332
    assert.equal(prevedZAres({ ...PRAHA, pravniForma: '332' }, { pravniFormy: formy }).legal_form, 'Státní příspěvková organizace');
  });

  test('neznámý kód právní formy zůstane kódem', () => {
    assert.equal(prevedZAres({ ...PRAHA, pravniForma: '998' }).legal_form, '998');
    assert.equal(prevedZAres({ ...PRAHA, pravniForma: undefined }).legal_form, '');
  });

  test('číslo evidenční, orientační s písmenem, obvod mimo Prahu', () => {
    assert.deepEqual(adresaSidla({ nazevObce: 'Lhota', nazevCastiObce: 'Zálesí', cisloDomovni: 7, typCisloDomovni: 2, psc: 12345, nazevStatu: 'Česká republika' }),
      { address: 'Zálesí č. ev. 7', city: 'Lhota', zip: '123 45', country: 'Česká republika' });
    assert.equal(adresaSidla({ nazevObce: 'Brno', nazevMestskehoObvodu: 'Brno-střed', nazevUlice: 'Údolní', cisloDomovni: 53, cisloOrientacni: 7, cisloOrientacniPismeno: 'a', psc: 60200 }).address, 'Údolní 53/7a');
    assert.equal(adresaSidla({ nazevObce: 'Brno', nazevMestskehoObvodu: 'Brno-střed', nazevUlice: 'Údolní', cisloDomovni: 53 }).city, 'Brno', 'mimo Prahu obec, ne obvod');
  });

  test('nestandardizovaná adresa: PSČ a obec z posledního úseku textu', () => {
    assert.deepEqual(adresaSidla({ nazevStatu: 'Slovenská republika', textovaAdresa: 'Mlynské nivy 5, 82109 Bratislava' }),
      { address: 'Mlynské nivy 5', city: 'Bratislava', zip: '821 09', country: 'Slovenská republika' });
    assert.deepEqual(adresaSidla({ nazevStatu: 'Německo', textovaAdresa: 'Hauptstraße 1, D-10115 Berlin' }),
      { address: 'Hauptstraße 1, D-10115 Berlin', city: '', zip: '', country: 'Německo' }, 'cizí PSČ zůstane v textu');
    assert.deepEqual(adresaSidla(undefined), { address: '', city: '', zip: '', country: '' });
  });

  test('PSČ: pět číslic s mezerou, cokoli jiného beze změny', () => {
    assert.equal(formatPsc(11000), '110 00');
    assert.equal(formatPsc('110 00'), '110 00');
    assert.equal(formatPsc('D-10115'), 'D-10115');
    assert.equal(formatPsc(null), '');
  });

  test('spisová značka: vymazaná neplatí, z platných nejnovější, neznámý soud kódem', () => {
    assert.equal(spisovaZnacka(null), '');
    assert.equal(spisovaZnacka({ zaznamy: [{ primarniZaznam: true, spisovaZnacka: [
      { soud: 'KSBR', oddil: 'C', vlozka: 1, datumZapisu: '2001-01-01', datumVymazu: '2010-01-01' },
      { soud: 'KSOS', oddil: 'C', vlozka: 2, datumZapisu: '2010-01-01' },
      { soud: 'KSBR', oddil: 'C', vlozka: 3, datumZapisu: '2015-05-05' },
    ] }] }), 'C 3 vedená u Krajského soudu v Brně');
    assert.equal(spisovaZnacka({ zaznamy: [{ spisovaZnacka: [{ soud: 'XY', oddil: 'Pr', vlozka: 9 }] }] }), 'Pr 9 vedená u XY');
    assert.equal(spisovaZnacka({ zaznamy: [{ primarniZaznam: true, spisovaZnacka: [{ soud: 'MSPH', oddil: 'B', vlozka: 1, datumVymazu: '2020-01-01' }] }] }), '', 'jen vymazaná = žádná');
  });

  test('číselník: platí položka s nejpozdějším koncem platnosti, jen české názvy', () => {
    const mapa = mapaPravnichForem(CISELNIK);
    assert.equal(mapa.get('801'), 'Obec nebo městská část hlavního města Prahy');
    assert.equal(mapa.get('121'), 'Akciová společnost');
    assert.equal(mapa.has('999'), false);
    assert.equal(mapaPravnichForem({}).size, 0);
  });
});

describe('nactiFirmu', () => {
  beforeEach(() => zapomenCiselnik());

  /** Falešný fetch: cesta → odpověď (objekt = JSON 200, číslo = status, funkce = vlastní). */
  function falesnyFetch(trasy) {
    const volani = [];
    const fetchImpl = async (url, opts = {}) => {
      const cesta = new URL(url).pathname.replace(/^.*\/rest/, '');
      volani.push(`${opts.method || 'GET'} ${cesta}`);
      const t = trasy[cesta];
      if (typeof t === 'function') return t();
      if (typeof t === 'number') return new Response('{}', { status: t });
      if (t === undefined) return new Response('{}', { status: 404 });
      return Response.json(t);
    };
    return { fetchImpl, volani };
  }

  test('firma v OR: základní záznam, výpis OR a číselník; raw je jen základní záznam', async () => {
    const { fetchImpl, volani } = falesnyFetch({
      '/ekonomicke-subjekty/27082440': PRAHA,
      '/ekonomicke-subjekty-vr/27082440': VR,
      '/ciselniky-nazevniky/vyhledat': CISELNIK,
    });
    const { udaje, raw } = await nactiFirmu('2708 2440', { fetchImpl });
    assert.equal(udaje.registration_info, 'B 8573 vedená u Městského soudu v Praze');
    assert.equal(udaje.legal_form, 'Akciová společnost');
    assert.deepEqual(raw, PRAHA, 'výpis OR se jmény statutárů se neukládá');
    assert.deepEqual(volani.sort(), ['GET /ekonomicke-subjekty-vr/27082440', 'GET /ekonomicke-subjekty/27082440', 'POST /ciselniky-nazevniky/vyhledat']);
  });

  test('subjekt mimo OR se na výpis neptá; číselník se podruhé nestahuje', async () => {
    const { fetchImpl, volani } = falesnyFetch({ '/ekonomicke-subjekty/00226211': OBEC, '/ciselniky-nazevniky/vyhledat': CISELNIK });
    await nactiFirmu('00226211', { fetchImpl });
    await nactiFirmu('00226211', { fetchImpl });
    assert.deepEqual(volani, ['GET /ekonomicke-subjekty/00226211', 'POST /ciselniky-nazevniky/vyhledat', 'GET /ekonomicke-subjekty/00226211']);
  });

  test('výpadek výpisu OR a číselníku firmu nezastaví', async () => {
    const { fetchImpl } = falesnyFetch({
      '/ekonomicke-subjekty/27082440': PRAHA,
      '/ekonomicke-subjekty-vr/27082440': 500,
      '/ciselniky-nazevniky/vyhledat': () => { throw new TypeError('fetch failed'); },
    });
    const { udaje } = await nactiFirmu('27082440', { fetchImpl });
    assert.equal(udaje.registration_info, '');
    assert.equal(udaje.legal_form, 'Akciová společnost', 'záložní číselník');
  });

  test('neplatné IČO se na ARES vůbec neptá', async () => {
    const { fetchImpl, volani } = falesnyFetch({});
    await assert.rejects(nactiFirmu('12345678', { fetchImpl }), (err) => err instanceof AresChyba && err.kod === 'neplatne');
    assert.deepEqual(volani, []);
  });

  test('chyby ARES mají kód a HTTP status', async () => {
    const nenalezeno = await nactiFirmu('27082440', falesnyFetch({})).catch(e => e);
    assert.equal(nenalezeno.kod, 'nenalezeno');
    assert.equal(statusChyby(nenalezeno), 404);

    const chyba = await nactiFirmu('27082440', falesnyFetch({ '/ekonomicke-subjekty/27082440': 503 })).catch(e => e);
    assert.equal(chyba.kod, 'nedostupne');
    assert.match(chyba.message, /503/);
    assert.equal(statusChyby(chyba), 502);

    const vyprselo = await nactiFirmu('27082440', falesnyFetch({
      '/ekonomicke-subjekty/27082440': () => { throw new DOMException('timeout', 'TimeoutError'); },
    })).catch(e => e);
    assert.equal(vyprselo.kod, 'nedostupne');
    assert.equal(vyprselo.message, 'ARES neodpověděl včas');

    const html = await nactiFirmu('27082440', falesnyFetch({
      '/ekonomicke-subjekty/27082440': () => new Response('<html>', { status: 200 }),
    })).catch(e => e);
    assert.equal(html.kod, 'nedostupne', 'nečitelná odpověď');

    assert.equal(statusChyby(new AresChyba('neplatne', 'x')), 400);
    assert.equal(statusChyby(new Error('jiná')), 502);
  });
});
