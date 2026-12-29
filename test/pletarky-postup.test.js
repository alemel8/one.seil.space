// Zakázky vybraných pletařek: co teď a co má odejít (src/pletarky-postup.js).
//
// Bez databáze, nad jedním řádkem nactiZakazky():
//   • dalsiKrok(): každý krok, jeho věta, tlačítko, zpráva a připomínka,
//     pořadí kroků a zakázky rozjeté bez závazného potvrzení;
//   • krokProPletarku(): každý kód pro účet v e-shopu a jejich pořadí;
//   • odměna, konec zakázky, zásilka s kusem a co z ní potřebují e-maily, účet
//     a karta poptávky.
//
// Nad databází:
//   • nactiZakazky(): co čte a co ven nepustí;
//   • zprávy právě jednou: opakování téhož obsahu po chybě, nejvýš tři pokusy,
//     propadlý zábor, změněná adresa, dva běhy naráz, potvrzení těsně před
//     zrušením a po něm, storno vzaté zpět;
//   • číslo zásilky s podacím štítkem a „Poslat číslo znovu“;
//   • připomínky obsluze: jednou a jen od 8 do 20 h;
//   • potvrzení ručně a poslané znovu;
//   • odkud se to všechno volá, od odpovědi pletařky po zaplacení.
//
// `now` je pevné: úterý 10. 3. 2026 v 11 h. Plánovač testovacího serveru jede
// podle skutečného času a do zakázek by zasáhl, proto ho po celou dobu drží
// zarážka. Odesílatel i push jsou podstrčené, nic neodchází. Jen smyšlené
// údaje na doméně pletarky-test.cz, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/pletarky-postup.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { drzet, soubeh } from './pomocnici/soubeh.js';
import {
  MAX_PRIZE, PRIZE_DORAZI_DNU, REZERVA_PLETENI_DNU, ZNACKY_KROKU, cisloKusu, dalsiKrok, jdePoslatCislo, jeNaCeste, konecZakazky,
  krokProPletarku, lzeHlasitPraci, nactiZakazky, odeselDriv, podkladyPotvrzeni, poslatCisloZnovu, postupZakazky, potvrditRucne, prekazkaKusu, prekazkaPotvrzeni,
  prekazkaRucne, procNeniBalik, splatnostOdmeny, udajeVyberu, vetaBezPotvrzeni, zasilkaKusu, zpracujZakazky,
} from '../src/pletarky-postup.js';
import { SABLONY_ZPRAV } from '../src/pletarky-emaily.js';
import { vyporadani } from '../src/pletarky-dohoda.js';
import { VETA_BEZ_POUCENI } from '../src/na-miru.js';
import { prodlouzitNabidku, ulozSouhlas, zapsatDohodu } from '../src/pletarky-smlouva.js';
import { poZruseniPoptavky, vybratPletarku, zapsatOdpoved, zrusitOsloveni } from '../src/pletarky-zakazky.js';
import { ODSTUP_MS, tikZakazek, znackaProPletarky } from '../src/pletarky-rozeslani.js';
import { odkazDoUctu, odkazNaPodminky } from '../src/pletarky-zadani.js';
import { poZaplaceniBezChyby } from '../src/nabidky-po-zaplaceni.js';
import { schvalitNabidku, udajeObjednavkyZFormulare } from '../src/nabidky-objednavka.js';
import { zalozNabidku } from '../src/nabidky.js';
import { registrujUcetEshopu, zalozPletarku } from '../src/pletarky.js';
import { zalozPoptavku, zapisUdalost } from '../src/poptavky.js';
import { zpravaPletarce } from '../src/email.js';
import { prazskeDatum, pridejDny, pridejPracovniDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';
import { closeBrowser } from '../src/pdf.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;

const NOW = new Date('2026-03-10T10:00:00Z');
const DNES = '2026-03-10';
const den = (n) => pridejDny(DNES, n);
const kdy = (n) => new Date(`${den(n)}T10:00:00Z`);

const ODKAZ = 'https://www.pletarky-test.cz/muj-ucet/zakazky';
const PODMINKY = 'https://www.pletarky-test.cz/podminky-pletarky';
/** Znění podmínek: odsouhlasené před nabídkou a novější. */
const ZNENI = '2026-01-05';
const NOVE_ZNENI = '2026-03-01';
const CISLO_ZASILKY = 'Z1234567890';

// ── Řádek zakázky ──────────────────────────────────────────────

/** Snímek smlouvy, jak ho dalsiKrok() složí z řádku níž (bez adresy zakázky v účtu). */
const SNIMEK = Object.freeze({
  cislo: 'POP26-0042', objednavka: '2600123', cena: 1500, termin: den(40), prize: 'Merino šedá 100 g × 6', prizeDo: den(10),
  zadani: { cislo: 'POP26-0042', coUplest: 'Svetr', velikost: 'M, hrudník 96 cm', poznamka: 'Prosím volnější střih.' },
  doplneni: [], predlohy: { pocet: 0, otisky: [] }, verze: ZNENI, podminkyOdkaz: `${PODMINKY}/${ZNENI}`, pletarkaPlatceDph: false, kdo: null,
});

/** Řádek nactiZakazky(): vybraná u zaplacené zakázky, závaznému potvrzení nic nebrání. */
const zakazka = (data = {}) => ({
  poptavka_id: 'q1', cislo: 'POP26-0042', stav_poptavky: 'objednana', shop_id: 2, vyrizuje: null,
  odkaz: ODKAZ, podminky_odkaz: PODMINKY, penezenka_odkaz: '', faktury_email: '', stitek_v_emailu: true,
  osloveni_id: 17, pletarka_id: 'p1', stav: 'vybrana', cena_prace: 1500, termin: den(40), plati_do: null, odpoved_at: kdy(-5), rozhodnuto_at: kdy(-4),
  potvrdit_samo: true, potvrzeni: null, potvrzeno_at: null, zmeny: [], prize_prijata_dne: null, upleteno_at: null, doplnit_text: '', doplnit_at: null,
  zasilka_cislo: '', predano_at: null, doruceno_at: null, duvod_zruseni: '', prize_zpet_at: null, verze: ZNENI, stav_pred: null,
  pletarka_stav: 'spolupracuje', profil_smazan_at: null, ico: '', platce_dph: false, contact_id: 'k1', vyuctovani_zruseno_at: null,
  doklad: 'doklad', udaje_chybi: ['jmeno', 'adresa', 'narozeni', 'ucet'], odmena: null,
  nabidka_id: 'n1', na_miru: true, doruceni: 'zakaznik', prijemce_pletarka_id: null, zaplaceno_at: kdy(-1), nabidka_odeslana: false, nabidka_chybi: null,
  order_id: 'o1', order_number: '2600123', order_status: 'Přijata', payment_method: 'Bankovní převod', tracking_number: '',
  packet_status: '', packet_status_at: null, packet_checked_at: null, cislo_od: null, prevzato_at: null, cislo_rucne: false, podani_kod: null, podani_chyba: null, podani_at: null, ma_stitek: false, stitek_poptavky: false,
  podminky: { verze: ZNENI, potvrzeno: kdy(-20), prohlaseni: true, prohlaseniDo: '2027-02-18' }, prekazka_baliku: '',
  zadani: SNIMEK.zadani, zpravy: [], prize: { text: SNIMEK.prize, kontrola: false }, doplneni: [], predlohy: { pocet: 0, otisky: [] },
  ...data,
});
/** Závazně potvrzená dnes, příze ještě neodešla. */
const potvrzena = (data = {}) => zakazka({ potvrzeni: SNIMEK, potvrzeno_at: NOW, prize: null, doplneni: null, predlohy: null, ...data });
const zprava = (druh, klic, data = {}) => ({ id: '5', osloveni_id: '17', druh, klic, pokusu: 1, pokus_at: NOW, chyba: '', odeslano_at: null, ...data });
/** Co jde se zprávou o odměně, když pletařka nemá IČO ani vyplněné údaje a e-shop nemá Peněženku. */
const O_VYPLATE = Object.freeze({ doklad: 'doklad', udajeChybi: true, penezenka: '' });

/** Mezera v částkách je nezlomitelná; v testu na ní nezáleží. */
const mezery = (text) => text.replace(/\u00A0/g, ' ');
const kratce = (k) => k && {
  kod: k.kod, text: mezery(k.text), naliehave: k.naliehave, tlacitko: k.tlacitko?.kod ?? null,
  zprava: k.zprava && `${k.zprava.druh}:${k.zprava.klic}`, pripominka: k.pripominka?.klic ?? null,
};
const krok = (z, now = NOW) => dalsiKrok(z, { now });
/** Krok, jak ho čeká test: co neřekne, je „nic“. */
const ceka = (kod, text, data = {}) => ({ kod, text, naliehave: false, tlacitko: null, zprava: null, pripominka: null, ...data });
/** Zásilka založená až po předání: dopravce o ní ještě nic neřekl. */
const NOVE = ceka('na-ceste', 'Nové číslo zásilky je zapsané, čekáme, až balík převezme Zásilkovna. Jestli ho podává pletařka, pošlete jí číslo i štítek.');

// ── Co teď: obsluha ────────────────────────────────────────────

describe('co teď pro obsluhu', () => {
  test('stornovaná objednávka: připomínka hned, storno vzaté zpět zakázku pustí dál', () => {
    const text = 'Objednávka je stornovaná. Zrušte i poptávku, jinak pletařka plete dál.';
    const storno = ceka('stornovana', text, { naliehave: true, tlacitko: 'zrusit-poptavku', pripominka: 'stornovana' });
    assert.deepEqual(kratce(krok(zakazka({ order_status: 'Stornována' }))), storno, 'potvrzení neodejde');
    assert.deepEqual(kratce(krok(potvrzena({ order_status: 'Stornována', predano_at: kdy(-1) }))), storno);
    assert.equal(krok(zakazka({ order_status: 'Stornována' })).pripominka.text, text);
    assert.equal(krok(zakazka({ order_status: 'Přijata' })).kod, 'potvrzeni');
    assert.equal(krok(zakazka({ order_status: 'Stornována', osloveni_id: null, pletarka_id: null, stav: null })).text,
      'Objednávka je stornovaná. Zrušte i poptávku.', 'nikdo neplete');
    const upletena = krok(potvrzena({ order_status: 'Stornována', upleteno_at: kdy(-1) }));
    assert.deepEqual([upletena.text, upletena.pripominka.text], Array(2).fill('Objednávka je stornovaná. Zrušte i poptávku.'), 'kus je hotový, dál už neplete');
  });

  test('zaplacená zakázka na míru bez pletařky', () => {
    const bez = (data = {}) => zakazka({ osloveni_id: null, pletarka_id: null, stav: null, zpravy: [], podminky: null, ...data });
    assert.deepEqual(kratce(krok(bez())), ceka('bez-pletarky', 'Zakázka je zaplacená a nemá pletařku. Vyberte ji, a když není z koho, poptávku rozešlete.',
      { naliehave: true, pripominka: 'bez-pletarky' }));
    // Přepnutá na Poslat zákazníkovi: o pletařku už nejde, jen o balík. U doručení pletařce ho podat nejde, chybí kdo by pletl.
    const poslat = (data = {}) => kratce(krok(bez({ stav_poptavky: 'poslat_zakaznikovi', ...data })));
    assert.deepEqual(poslat(), ceka('balik', 'Balík zákazníkovi ještě nevznikl.', { naliehave: true, tlacitko: 'podat-balik' }));
    assert.deepEqual(poslat({ podani_kod: 'odmitnuto', podani_chyba: 'místo je zrušené' }),
      ceka('balik', 'Balík zákazníkovi se nepodal: místo je zrušené', { naliehave: true, tlacitko: 'podat-balik' }));
    assert.deepEqual(poslat({ tracking_number: CISLO_ZASILKY }), ceka('podani', 'Balík zákazníkovi je podaný, čekáme, až ho převezme dopravce.'));
    assert.equal(poslat({ doruceni: 'prijemce' }).kod, 'bez-pletarky');
    // Kus už k zákazníkovi jede, pletařku není komu vybírat.
    assert.deepEqual(kratce(krok(bez({ stav_poptavky: 'odeslana_zakaznikovi', packet_status_at: kdy(-15) }))), ceka('na-ceste', 'Balík je na cestě k zákazníkovi.'));
    assert.deepEqual(kratce(krok(bez({ stav_poptavky: 'odeslana_zakaznikovi', packet_status_at: kdy(-16) }))),
      ceka('na-ceste', 'Zákazník balík nepřevzal ani po 16 dnech.', { naliehave: true, pripominka: 'nedoruceny' }), 'bez předání se počítá od stavu zásilky');
    assert.deepEqual(kratce(krok(bez({ stav_poptavky: 'odeslana_zakaznikovi', packet_status_at: kdy(-40), prevzato_at: kdy(-38) }))),
      ceka('na-ceste', 'Zákazník balík převzal. Označte poptávku jako Hotovou.'));
    assert.deepEqual(kratce(krok(bez({ stav_poptavky: 'odeslana_zakaznikovi', doruceni: 'prijemce', packet_status_at: kdy(-40), prevzato_at: kdy(-38) }))),
      ceka('na-ceste', 'Balík je na cestě k zákazníkovi.'), 'převzatý balík s přízí o kusu nic neříká');
  });

  test('pletařka, která není vybraná, krok nemá, ani když je poptávka uzavřená', () => {
    for (const stav of ['odeslano', 'nabidla', 'nevybrana', 'zrusena']) {
      for (const stav_poptavky of ['objednana', 'hotova', 'zrusena']) assert.equal(krok(zakazka({ stav, stav_poptavky })), null, `${stav}, ${stav_poptavky}`);
    }
  });

  test('zrušená poptávka: dokud není stornovaná i objednávka, řekne to; bez připomínky a bez tlačítka', () => {
    const zrusena = (data = {}) => krok(zakazka({
      osloveni_id: null, pletarka_id: null, stav: null, zpravy: [], podminky: null, stav_poptavky: 'zrusena', ...data,
    }));
    const zaplacena = ceka('objednavka-plati', 'Objednávka 2600123 je zaplacená a pořád platí. Stornujte ji a vraťte zákazníkovi peníze.', { naliehave: true });
    const nezaplacena = ceka('objednavka-plati', 'Objednávka 2600123 pořád platí. Stornujte ji.', { naliehave: true });
    assert.deepEqual(kratce(zrusena()), zaplacena);
    assert.deepEqual(kratce(zrusena({ zaplaceno_at: null })), nezaplacena);
    assert.deepEqual(kratce(zrusena({ zaplaceno_at: null, payment_method: 'Dobírka' })), nezaplacena);
    // Vyřízená nebo doručená: kus zákazník mít může, storno a vrácení peněz by bylo omylem.
    const mozna = ceka('objednavka-plati', 'Když má zákazník kus u sebe, zkontrolujte, že pletařka dostala odměnu, a přepněte poptávku na Hotová. Když kus nemá, stornujte objednávku 2600123 a vraťte mu, co zaplatil a ještě nemá zpátky.', { naliehave: true });
    const dobirka = { payment_method: 'Dobírka', zaplaceno_at: null };
    for (const data of [{ order_status: 'Vyřízena' }, { order_status: 'Vyřízena', packet_status: 'departed' }, { order_status: 'Vyřízena', ...dobirka }, { prevzato_at: kdy(-2) }]) {
      assert.deepEqual(kratce(zrusena(data)), mozna, JSON.stringify(data));
    }
    // Vrací se, nebo je doručený balík s přízí pro pletařku: kus zákazník nemá.
    for (const packet_status of ['posted back', 'returned']) assert.deepEqual(kratce(zrusena({ order_status: 'Vyřízena', packet_status, prevzato_at: kdy(-2) })), zaplacena, packet_status);
    assert.deepEqual(kratce(zrusena({ doruceni: 'prijemce', prevzato_at: kdy(-2) })), zaplacena);
    for (const zaplaceno_at of [null, kdy(-1)]) assert.equal(zrusena({ order_status: 'Stornována', zaplaceno_at }), null);
    assert.equal(zrusena({ order_id: null, order_number: null, order_status: null, nabidka_id: null, zaplaceno_at: null }), null, 'bez objednávky');
    assert.equal(zrusena().poznamka, '');
  });

  test('hotová poptávka: dokud objednávka není vyřízená ani stornovaná, řekne to; bez připomínky a bez tlačítka', () => {
    const nevyrizena = ceka('objednavka-nevyrizena', 'Objednávka 2600123 ještě není vyřízená. Otevřete ji a přepněte na Vyřízena.', { naliehave: true });
    const hotova = (data = {}) => krok(potvrzena({ stav_poptavky: 'hotova', predano_at: kdy(-20), doruceno_at: kdy(-18), ...data }));
    assert.deepEqual(kratce(hotova()), nevyrizena);
    assert.deepEqual(kratce(hotova({ doruceni: 'prijemce', payment_method: 'Dobírka', zaplaceno_at: null })), nevyrizena, 'kus jel mimo balík objednávky');
    assert.deepEqual(kratce(hotova({ osloveni_id: null, pletarka_id: null, stav: null })), nevyrizena, 'i bez vybrané pletařky');
    // Balík se vrací: vyřízením by zákazníkovi přišlo, že je zásilka na cestě. V balíku s přízí kus není.
    const vraciSe = { ...nevyrizena, text: 'Balík objednávky 2600123 se od zákazníka vrací. Domluvte se s ním, a když kus nechce, objednávku stornujte.' };
    assert.deepEqual(kratce(hotova({ packet_status: 'returned' })), vraciSe);
    assert.deepEqual(kratce(hotova({ packet_status: 'posted back', payment_method: 'Dobírka', zaplaceno_at: null })), vraciSe);
    assert.deepEqual(kratce(hotova({ packet_status: 'returned', doruceni: 'prijemce' })), nevyrizena);
    // Nezaplacenou převodem vyřídit nejde. Objednávka připojená ručně platbu neukazuje, i když je zaplacená.
    assert.deepEqual(kratce(hotova({ zaplaceno_at: null })),
      { ...nevyrizena, text: 'Objednávka 2600123 čeká na platbu. Když zákazník zaplatil, přepněte její zálohovou fakturu na Zaplacena a objednávku na Vyřízena.' });
    assert.deepEqual(kratce(hotova({ zaplaceno_at: null, nabidka_id: null })), nevyrizena);
    for (const order_status of ['Vyřízena', 'Stornována']) assert.equal(hotova({ order_status }), null, order_status);
    assert.equal(hotova({ order_id: null, order_number: null, order_status: null, nabidka_id: null, zaplaceno_at: null }), null, 'bez objednávky');
    // Zakázce rozjeté bez závazného potvrzení už ho nikdo neposílá.
    const rozjeta = krok(zakazka({ stav_poptavky: 'hotova', potvrdit_samo: false }));
    assert.deepEqual([rozjeta.kod, rozjeta.poznamka], ['objednavka-nevyrizena', '']);
  });

  test('potvrzení čeká na nabídku a na platbu', () => {
    const bezNabidky = { nabidka_id: null, zaplaceno_at: null, order_id: null, prize: null, doplneni: null, predlohy: null };
    assert.deepEqual(kratce(krok(zakazka(bezNabidky))), ceka('nabidka', 'Pošlete zákazníkovi nabídku.'));
    const odeslana = (nabidka_chybi) => kratce(krok(zakazka({ ...bezNabidky, nabidka_odeslana: true, nabidka_chybi })));
    assert.deepEqual(odeslana(''), ceka('nabidka', 'Nabídku má zákazník, čekáme na schválení.'));
    assert.deepEqual(odeslana('prace'), ceka('nabidka', 'V nabídce, kterou má zákazník, chybí řádek Práce pletařky. Doplňte ho a nabídku pošlete znovu.'));
    assert.deepEqual(odeslana('pouceni'), ceka('nabidka', VETA_BEZ_POUCENI));

    const platba = (data = {}) => kratce(krok(zakazka({ zaplaceno_at: null, ...data })));
    const samo = 'Čekáme na platbu. Závazné potvrzení potom odejde samo.';
    assert.deepEqual(platba(), ceka('ceka-zaplaceni', samo));
    assert.equal(platba({ podminky: null }).text, `${samo} Chybí ale souhlas pletařky s podmínkami.`);
    assert.equal(platba({ plati_do: den(8) }).text, samo, 'za 8 dnů ještě není brzy');
    assert.equal(platba({ plati_do: den(7) }).text, `${samo} Nabídka pletařky platí jen do 17. 3. 2026.`);
    assert.equal(platba({ plati_do: den(0) }).text, `${samo} Nabídka pletařky platí jen do 10. 3. 2026.`);
    assert.equal(platba({ plati_do: den(-1) }).text, `${samo} Nabídka pletařky vypršela 9. 3. 2026.`);
    assert.equal(platba({ podminky: null, plati_do: den(-1) }).text, `${samo} Chybí ale souhlas pletařky s podmínkami. Nabídka pletařky vypršela 9. 3. 2026.`);
    const prosle = { verze: ZNENI, potvrzeno: kdy(-400), prohlaseni: true, prohlaseniDo: den(-1) };
    assert.equal(platba({ podminky: prosle }).text, `${samo} Chybí ale prohlášení pletařky o práci bez IČO.`);
    // Co samo neodejde, to se neslibuje.
    const rucne = 'Čekáme na platbu. Závazné potvrzení potom pošlete ručně, nejdřív je potřeba zkontrolovat přízi.';
    const kontrola = { prize: { text: '', kontrola: true } };
    assert.deepEqual(platba({ termin: den(16), podminky: null }), ceka('ceka-zaplaceni', 'Čekáme na platbu. Termín 26. 3. 2026 ale už nevychází, domluvte nový a zapište ho.'));
    for (const chybi of [{ termin: null }, { cena_prace: null }]) {
      assert.equal(platba(chybi).text, 'Čekáme na platbu. Chybí ale cena nebo termín pletařky, domluvte je a zapište.');
    }
    assert.equal(platba(kontrola).text, rucne);
    assert.equal(platba({ ...kontrola, podminky: null }).text, `${rucne} Chybí ale souhlas pletařky s podmínkami.`);
    assert.equal(platba({ podminky_odkaz: '' }).text, 'Čekáme na platbu.');
    assert.equal(platba({ pletarka_stav: 'nespolupracuje' }).text, 'Čekáme na platbu. Pletařka už nespolupracuje, závazné potvrzení samo neodejde.');
    assert.deepEqual(platba({ payment_method: 'Dobírka' }),
      ceka('ceka-zaplaceni', 'Zákazník platí dobírkou, závazné potvrzení pošlete ručně.', { naliehave: true, tlacitko: 'poslat-potvrzeni' }));
  });

  test('co po zaplacení potvrzení zdrží: věta, tlačítko, zpráva pletařce a připomínka', () => {
    const jantar = (kod, text, data) => ceka(kod, text, { naliehave: true, pripominka: kod, ...data });
    const nespolupracuje = jantar('nespolupracuje', 'Pletařka už nespolupracuje. Když zakázku dokončí, pošlete jí potvrzení ručně. Jinak ji vyměňte.',
      { tlacitko: 'poslat-potvrzeni' });
    assert.deepEqual(kratce(krok(zakazka({ pletarka_stav: 'nespolupracuje' }))), nespolupracuje);
    assert.deepEqual(kratce(krok(zakazka({ profil_smazan_at: kdy(-1) }))), nespolupracuje);
    assert.deepEqual(kratce(krok(zakazka({ podminky_odkaz: '' }))),
      jantar('nastaveni', 'V nastavení e-shopu chybí odkaz na podmínky spolupráce. Bez něj závazné potvrzení neodejde.', { tlacitko: 'nastaveni' }));

    const souhlas = jantar('souhlas', 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.', { tlacitko: 'zapsat-souhlas', zprava: 'zbyva:souhlas' });
    assert.deepEqual(kratce(krok(zakazka({ podminky: null }))), souhlas);
    const prosle = { verze: ZNENI, potvrzeno: kdy(-400), prohlaseni: true, prohlaseniDo: den(-1) };
    assert.deepEqual(kratce(krok(zakazka({ podminky: prosle }))), { ...souhlas, text: 'Zákazník zaplatil, chybí ale prohlášení pletařky o práci bez IČO.' },
      'prohlášení bez IČO platí rok, souhlas ale dala');
    assert.equal(krok(zakazka({ podminky: prosle, ico: '27082440' })).kod, 'potvrzeni', 's IČO prohlášení nepotřebuje');

    assert.deepEqual(kratce(krok(zakazka({ plati_do: den(-1) }))), ceka('platnost', 'Nabídka pletařky vypršela 9. 3. 2026. Ověřte, že platí dál.', {
      naliehave: true, tlacitko: 'prodlouzit', zprava: `zbyva:platnost:${den(-1)}`, pripominka: `platnost:${den(-1)}`,
    }));
    assert.equal(krok(zakazka({ plati_do: den(0) })).kod, 'potvrzeni', 'poslední den ještě platí');
    assert.equal(krok(zakazka({ odpoved_at: kdy(-30) })).kod, 'potvrzeni', 'bez uloženého dne 30 dnů od odpovědi');
    assert.equal(krok(zakazka({ odpoved_at: kdy(-31) })).kod, 'platnost');

    assert.equal(PRIZE_DORAZI_DNU, 10);
    assert.equal(REZERVA_PLETENI_DNU, 7);
    assert.deepEqual(kratce(krok(zakazka({ termin: den(16) }))), ceka('termin', 'Termín 26. 3. 2026 nevychází, příze dorazí až 20. 3. 2026. Domluvte nový a zapište ho.', {
      naliehave: true, tlacitko: 'dohoda', pripominka: `termin:${den(16)}`,
    }));
    assert.equal(krok(zakazka({ termin: den(17) })).kod, 'potvrzeni', 'příze 10 dnů a 7 dnů na pletení ještě vyjde');
    for (const chybi of [{ termin: null }, { cena_prace: null }]) {
      assert.equal(krok(zakazka(chybi)).text, 'Chybí cena nebo termín pletařky. Domluvte je a zapište.');
    }

    assert.deepEqual(kratce(krok(zakazka({ prize: { text: '', kontrola: true } }))),
      jantar('prize', 'Zkontrolujte, jakou přízi pletařce potvrdíme.', { tlacitko: 'poslat-potvrzeni' }));
  });

  test('„zbývá jedna věc“ dostane jen ta, která byla vybraná před zaplacením, a jen jednou', () => {
    const { data } = krok(zakazka({ podminky: null })).zprava;
    assert.deepEqual(data, {
      duvod: 'souhlas', cislo: 'POP26-0042', coUplest: 'Svetr', cena: 1500, termin: den(40), pletarkaPlatceDph: false, odkaz: `${ODKAZ}/17`, podminkyOdkaz: PODMINKY, bezIco: true,
    });
    assert.equal(krok(zakazka({ plati_do: den(-1), platce_dph: true })).zprava.data.pletarkaPlatceDph, true);
    assert.deepEqual(krok(zakazka({ plati_do: den(-1), ico: '27082440', odkaz: '' })).zprava.data, { ...data, duvod: 'platnost', odkaz: '', bezIco: false });
    for (const brani of [{ podminky: null }, { plati_do: den(-1) }]) {
      assert.equal(krok(zakazka({ ...brani, rozhodnuto_at: kdy(0) })).zprava, null, 'vybraná v zaplacené zakázce to ví z e-mailu o výběru');
      const klic = brani.plati_do ? `platnost:${den(-1)}` : 'souhlas';
      assert.equal(krok(zakazka({ ...brani, zpravy: [zprava('zbyva', klic, { odeslano_at: NOW })] })).zprava, null, 'už odešla');
      assert.equal(krok(zakazka({ ...brani, zpravy: [zprava('zbyva', klic, { chyba: 'výpadek' })] })).zprava.klic, klic, 'neodešla');
    }
    // Jestli o tom ví, řekne karta. Připomínka zůstává stejná a cizí text nenese.
    for (const [brani, klic] of [[{ podminky: null }, 'souhlas'], [{ plati_do: den(-1) }, `platnost:${den(-1)}`]]) {
      const bez = krok(zakazka(brani));
      const se = (data) => krok(zakazka({ ...brani, zpravy: [zprava('zbyva', klic, data)] }));
      assert.equal(se({ odeslano_at: kdy(-1) }).text, `${bez.text} Napsali jsme jí o tom 9. 3. 2026.`);
      assert.equal(se({ pokusu: 2, chyba: 'výpadek' }).text, bez.text, 'zkusí se znovu sama');
      const neodesla = se({ pokusu: 3, chyba: 'výpadek' });
      assert.equal(neodesla.text, `${bez.text} E-mail o tom se jí nepodařilo poslat (výpadek), napište jí sami.`);
      assert.equal(se({ pokusu: 3, pokus_at: kdy(-1) }).text, `${bez.text} E-mail o tom se jí nepodařilo poslat, napište jí sami.`);
      assert.deepEqual(neodesla.pripominka, bez.pripominka);
    }
    // Po dalším vypršení je to nová věc.
    assert.equal(krok(zakazka({ plati_do: den(-1), zpravy: [zprava('zbyva', `platnost:${den(-31)}`, { odeslano_at: NOW })] })).zprava.klic, `platnost:${den(-1)}`);
  });

  test('potvrzení se posílá: snímek smlouvy ve zprávě, po chybě proč neodešlo, po třetí připomínka', () => {
    const k = krok(zakazka());
    assert.deepEqual(kratce(k), ceka('potvrzeni', 'Závazné potvrzení se posílá.', { zprava: 'potvrzeni:' }));
    assert.deepEqual(k.zprava.data, { ...SNIMEK, odkaz: `${ODKAZ}/17`, ...O_VYPLATE });
    assert.equal(krok(zakazka({ odkaz: '' })).zprava.data.odkaz, '', 'bez účtu bez adresy');
    assert.equal(krok(zakazka({ platce_dph: true })).zprava.data.pletarkaPlatceDph, true);

    const sChybou = (data) => krok(zakazka({ zpravy: [zprava('potvrzeni', '', data)] }));
    assert.equal(sChybou({}).text, 'Závazné potvrzení se posílá.', 'první pokus běží');
    assert.deepEqual(kratce(sChybou({ pokusu: 2, chyba: 'výpadek' })),
      ceka('potvrzeni', 'Nepodařilo se odeslat: výpadek', { tlacitko: 'poslat-potvrzeni', zprava: 'potvrzeni:' }), 'ještě se zkusí samo');
    const potreti = sChybou({ pokusu: 3, chyba: 'výpadek' });
    assert.deepEqual(kratce(potreti), ceka('potvrzeni', 'Nepodařilo se odeslat: výpadek',
      { naliehave: true, tlacitko: 'poslat-potvrzeni', zprava: 'potvrzeni:', pripominka: 'potvrzeni:5' }));
    assert.equal(potreti.pripominka.text, 'Závazné potvrzení pletařce se nepodařilo odeslat. Pošlete ho znovu.', 'text chyby do upozornění nejde');
    // Třetí pokus skončil bez výsledku (proces mezitím spadl).
    assert.equal(sChybou({ pokusu: 3, pokus_at: new Date(NOW.getTime() - 9 * 60_000) }).text, 'Závazné potvrzení se posílá.');
    assert.equal(sChybou({ pokusu: 3, pokus_at: new Date(NOW.getTime() - 11 * 60_000) }).text, 'Nepodařilo se odeslat: poslední pokus skončil bez výsledku');
  });

  test('odměna: do 14 dnů od převzetí, nejpozději 30 dnů od předání; na kartě začíná převzetím', () => {
    const vyrizuje = ceka('odmena-vyrizuje', 'Kus je předaný. Odměnu vyřizuje ten, kdo má na starosti účetnictví.');
    const prevzato = { stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-6), doruceno_at: kdy(-3) };
    assert.deepEqual(kratce(krok(potvrzena(prevzato))), vyrizuje);
    assert.equal(splatnostOdmeny(potvrzena(prevzato)), den(11));
    assert.equal(splatnostOdmeny(potvrzena({ predano_at: kdy(-28), doruceno_at: kdy(-3) })), den(2), '30 dnů od předání je dřív');
    assert.equal(splatnostOdmeny(potvrzena({ doruceno_at: new Date('2026-03-10T23:30:00Z') })), den(15), 've 23:30 UTC je v Praze další den');
    assert.equal(splatnostOdmeny(potvrzena()), null);
    // Zákazník si pro balík nepřišel: zakázka zůstává na cestě, odměnu dostane i tak.
    assert.equal(krok(potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-40) })).kod, 'na-ceste');
    // Převzetí, které zná jen objednávka: platí, až když v jejím balíku jel kus.
    const jenObjednavka = { stav_poptavky: 'odeslana_zakaznikovi', prevzato_at: kdy(-3) };
    assert.deepEqual(kratce(krok(potvrzena(jenObjednavka))), vyrizuje);
    assert.equal(splatnostOdmeny(potvrzena(jenObjednavka)), den(11));
    for (const jine of [{ stav_poptavky: 'prize_odeslana' }, { doruceni: 'prijemce' }, { na_miru: false }]) {
      assert.equal(splatnostOdmeny(potvrzena({ ...jenObjednavka, ...jine })), null, JSON.stringify(jine));
    }
  });

  test('na cestě: vrácený balík a 16 dnů bez převzetí', () => {
    const jede = (data) => kratce(krok(potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-2), tracking_number: CISLO_ZASILKY, ...data })));
    const klid = ceka('na-ceste', 'Balík je na cestě k zákazníkovi.');
    const bezDne = ceka('na-ceste', 'Chybí den, kdy pletařka kus předala. Zjistěte ho a zapište na kartě, podle něj se počítá, do kdy zaplatit odměnu. Když kus ještě neodešel, vraťte poptávku na Poslat zákazníkovi.',
      { naliehave: true, pripominka: 'bez-predani' });
    assert.deepEqual(jede({}), klid);
    assert.deepEqual(jede({ predano_at: null }), klid, 'stav Odeslaná zákazníkovi stačí');
    assert.deepEqual(jede({ stav_poptavky: 'poslat_zakaznikovi' }), klid, 'předání stačí');
    assert.deepEqual(jede({ predano_at: kdy(-15) }), klid);
    for (const dnu of [16, 40]) {
      assert.deepEqual(jede({ predano_at: kdy(-dnu) }), ceka('na-ceste', 'Zákazník balík nepřevzal ani po 16 dnech.', { naliehave: true, pripominka: `nedoruceny:${CISLO_ZASILKY}` }), `${dnu}. den`);
    }
    // Nová zásilka místo vrácené a opravené číslo počítají znovu, i když den předání zůstal.
    assert.deepEqual(jede({ predano_at: kdy(-20), cislo_od: kdy(-15) }), NOVE);
    assert.deepEqual(jede({ predano_at: kdy(-20), cislo_od: kdy(-15), packet_status: 'departed' }), klid);
    assert.equal(jede({ predano_at: kdy(-20), cislo_od: kdy(-16) }).pripominka, `nedoruceny:${CISLO_ZASILKY}`);
    for (const stav of ['posted back', 'returned', 'rejected by recipient', 'reverse packet arrived']) {
      assert.deepEqual(jede({ packet_status: stav }), ceka('na-ceste', 'Balík se od zákazníka vrací. Domluvte se s ním, a když kus pošlete znovu, zapište nové číslo zásilky.', { naliehave: true, pripominka: `vraceny:${CISLO_ZASILKY}` }), stav);
    }
    // Bez čísla (kus šel jinak) se dopravce nikdo neptá, takže nikdo neví, jestli ho zákazník převzal.
    const zjistit = ceka('na-ceste', 'Zjistěte, jestli zákazník balík převzal, a zapište ten den na kartě.', { naliehave: true, pripominka: 'nedoruceny' });
    assert.deepEqual([jede({ tracking_number: '', predano_at: kdy(-15) }), jede({ tracking_number: '', predano_at: kdy(-16) })], [klid, zjistit]);
    // V balíku objednávky je příze pro pletařku, nebo zboží odeslané před jejím výběrem: o kusu nic neříká, ani od kdy má číslo.
    for (const bezKusu of [{ doruceni: 'prijemce' }, { na_miru: false }]) {
      const jiny = { ...bezKusu, packet_status: 'returned', packet_status_at: kdy(-20), prevzato_at: kdy(-30) };
      assert.deepEqual(jede({ ...jiny, predano_at: null }), bezDne, 'tuhle zásilku nesledujeme');
      assert.deepEqual(jede({ ...jiny, predano_at: kdy(-15) }), klid);
      assert.deepEqual(jede({ ...jiny, predano_at: kdy(-16), cislo_od: kdy(-1) }), zjistit);
    }
    // Den smazala obsluha, nebo ho sledování nemá odkud vzít. Dokud se dopravce nikdo nezeptal, může ho doplnit.
    for (const data of [{ packet_status: 'arrived', packet_status_at: kdy(-20) }, { packet_status: 'received data', packet_status_at: kdy(-2) }, { tracking_number: '' }]) assert.deepEqual(jede({ ...data, predano_at: null }), bezDne, JSON.stringify(data));
    assert.deepEqual(jede({ predano_at: null, osloveni_id: null, packet_status: 'arrived' }), klid, 'bez pletařky odměnu nikdo nečeká');
  });

  test('Odeslaná zákazníkovi, ale dopravce balík nemá: neříká, že je na cestě, a odměnu za neposlaný kus nechce', () => {
    const jede = (data) => kratce(krok(potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-2), tracking_number: CISLO_ZASILKY, ...data })));
    const nema = 'Zásilkovna balík zatím nemá. Zeptejte se pletařky, jestli ho podala. Když kus poslala jinak, zapište na kartě, kdy ho zákazník převzal.';
    const zrusena = ceka('na-ceste', 'Zásilkovna zásilku zrušila. Když kus ještě neodešel, smažte den předání, vraťte poptávku na Poslat zákazníkovi a zapište číslo nové zásilky, pletařce odejde samo. Když ho poslala jinak, zapište na kartě, kdy ho zákazník převzal.',
      { naliehave: true, tlacitko: 'cislo-zasilky', pripominka: `zrusena-zasilka:${CISLO_ZASILKY}` });
    for (const [dnu, pripomenout] of [[0, false], [6, false], [7, true], [16, true], [31, true]]) {
      assert.deepEqual(jede({ packet_status: 'received data', predano_at: kdy(-dnu) }),
        ceka('na-ceste', nema, pripomenout ? { naliehave: true, pripominka: `nema:${CISLO_ZASILKY}` } : {}), `${dnu}. den`);
      assert.deepEqual(jede({ packet_status: 'cancelled', predano_at: kdy(-dnu) }), zrusena, `zrušená, ${dnu}. den`);
    }
    // Číslo zapsané až po předání: týden běží od něj.
    assert.deepEqual([-6, -7].map((dnu) => jede({ packet_status: 'received data', predano_at: kdy(-12), cislo_od: kdy(dnu) }).pripominka), [null, `nema:${CISLO_ZASILKY}`]);
    assert.equal(krok(potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-31), doruceno_at: kdy(-20), tracking_number: CISLO_ZASILKY, packet_status: 'received data' })).kod,
      'odmena-vyrizuje', 'poslala ho jinak a obsluha zapsala, kdy ho zákazník převzal');
    // Bez pletařky ani u zásilky, ve které kus není, to o kusu nic neříká.
    for (const data of [{ osloveni_id: null }, { doruceni: 'prijemce' }, { na_miru: false }]) assert.equal(jede({ ...data, packet_status: 'cancelled' }).text, 'Balík je na cestě k zákazníkovi.');
  });

  test('balík zákazníkovi nemá číslo: řekne proč a nabídne další pokus, nebo zápis čísla', () => {
    const balik = (data) => kratce(krok(potvrzena({ stav_poptavky: 'poslat_zakaznikovi', upleteno_at: kdy(-1), ...data })));
    const nejde = (text, tlacitko = 'podat-balik') => ceka('balik', text, { naliehave: true, tlacitko });
    const rucne = (text) => nejde(text, 'cislo-zasilky');
    assert.deepEqual(balik({}), nejde('Balík zákazníkovi ještě nevznikl.'));
    assert.deepEqual(balik({ podani_kod: 'chyba-webu', podani_chyba: 'HTTP 502', podani_at: kdy(0) }), nejde('Balík zákazníkovi se nepodal: HTTP 502'));
    assert.deepEqual(balik({ podani_kod: 'bez-odpovedi', podani_chyba: 'x', podani_at: new Date(NOW.getTime() - 60_000) }),
      nejde('Balík zákazníkovi se právě podává. Za pár minut stránku obnovte.', null), 'dokud web neodpoví, není co zkoušet');
    const mozna = 'Balík mohl v Zásilkovně vzniknout. Než ho podáte znovu, podívejte se tam. Když tam není, zkontrolujte výdejní místo zákazníka, mohlo mezitím zaniknout.';
    assert.deepEqual(balik({ podani_kod: 'bez-odpovedi', podani_at: new Date(NOW.getTime() - 3_600_000) }), nejde(mozna));
    assert.deepEqual(balik({ podani_kod: 'nejiste', podani_at: kdy(0) }), nejde(mozna));
    // Podruhé web balík k objednávce nezaloží, novou zásilku musí založit člověk.
    assert.deepEqual(balik({ tracking_number: CISLO_ZASILKY, packet_status: 'cancelled' }),
      rucne('Zásilka zákazníkovi je zrušená nebo vrácená. Založte novou ručně a zapište její číslo.'));
    // Číslo už pletařka má: dozví se to obsluha i jinak než z karty, jednou na číslo.
    for (const [popis, data, klic] of [['odešlo', { odeslano_at: kdy(-4) }, `zrusena-zasilka:${CISLO_ZASILKY}`], ['neodešlo', { pokus_at: null }, null]]) {
      assert.equal(balik({ tracking_number: CISLO_ZASILKY, packet_status: 'cancelled', zpravy: [zprava('kod', CISLO_ZASILKY, data)] }).pripominka, klic, popis);
    }
    assert.deepEqual(balik({ order_id: null }), rucne('Poptávka nemá objednávku. Zásilku zákazníkovi založte ručně a zapište její číslo.'));
    assert.deepEqual(balik({ prekazka_baliku: 'bez-vydejniho-mista' }), nejde('Objednávka nemá výdejní místo Zásilkovny, balík nejde podat.'));
    assert.deepEqual(balik({ tracking_number: 'zavolat' }), rucne('Číslo zásilky „zavolat“ není číslo Zásilkovny, štítek nejde stáhnout.'));
    assert.deepEqual(balik({ doruceni: 'prijemce', tracking_number: CISLO_ZASILKY }), rucne('Zapište číslo zásilky zákazníkovi.'), 'číslo objednávky je balík s přízí');
    // V nabídce, která není na míru, odešlo zboží dřív, než se pletařka vybrala.
    const nejede = rucne('Hotový kus v balíku z objednávky nejede. Zásilku zákazníkovi založte ručně a zapište její číslo.');
    for (const x of [{ tracking_number: CISLO_ZASILKY }, { tracking_number: CISLO_ZASILKY, packet_status: 'cancelled' }, {}]) assert.deepEqual(balik({ na_miru: false, ...x }), nejede);
    assert.equal(procNeniBalik(potvrzena({ podani_kod: 'chyba-webu', podani_chyba: 'HTTP 502' })).text, 'Balík zákazníkovi se nepodal: HTTP 502', 'bez `now` teď');
  });

  test('balík, který odešel před upletením: hotový kus v něm není; dokud ho dopravce nemá, jeho číslo platí', () => {
    const drive = (data = {}) => potvrzena({ stav_poptavky: 'prize_odeslana', upleteno_at: kdy(-1), tracking_number: CISLO_ZASILKY, ...data });
    const odesel = [{ packet_status: 'arrived' }, { packet_status: 'delivered', prevzato_at: kdy(-20) }, { prevzato_at: kdy(-20) }, { packet_status: 'posted back' }];
    for (const data of [...odesel, { order_status: 'Vyřízena' }]) {
      const z = drive(data);
      assert.deepEqual([odeselDriv(z), cisloKusu(z), prekazkaKusu(z), jeNaCeste(z)], [true, '', 'odesel-driv', false], JSON.stringify(data));
      assert.equal(krok(z).tlacitko, null, 'poslat kus se nenabízí, posun by neprošel');
    }
    for (const data of [{}, { packet_status: 'received data' }, { order_status: 'Vyřízena', packet_status: 'received data' }]) {
      const z = drive(data);
      assert.deepEqual([odeselDriv(z), cisloKusu(z), prekazkaKusu(z)], [false, CISLO_ZASILKY, ''], JSON.stringify(data));
      assert.equal(krok(z).tlacitko.kod, 'poslat-zakaznikovi');
    }
    // Číslo, které zapsala obsluha, patří hotovému kusu. Zrušená a vrácená zásilka nikam neodjela.
    assert.deepEqual([odeselDriv(drive({ packet_status: 'arrived', cislo_rucne: true })), odeselDriv(drive({ packet_status: 'cancelled' })), odeselDriv(drive({ packet_status: 'returned' }))],
      [false, false, false]);
    assert.equal(prekazkaKusu(drive({ packet_status: 'cancelled' })), 'zasilka-zrusena');
    // S Poslat zákazníkovi je to týž balík a kus v něm jede; u uzavřené se o něj nikdo nestará.
    for (const data of odesel) assert.deepEqual([odeselDriv(drive({ stav_poptavky: 'poslat_zakaznikovi', ...data })), jeNaCeste(drive({ stav_poptavky: 'poslat_zakaznikovi', ...data }))], [false, true]);
    assert.equal(odeselDriv(drive({ stav_poptavky: 'hotova', packet_status: 'delivered' })), false);
    for (const bezKusu of [{ na_miru: false }, { doruceni: 'prijemce' }]) assert.equal(odeselDriv(drive({ ...bezKusu, packet_status: 'arrived' })), false, 'v balíku kus nikdy neměl být');
  });

  test('na cestě od chvíle, kdy balík s kusem převzal dopravce, i když to v poptávce nikdo nezapsal', () => {
    const poslano = (data) => potvrzena({ stav_poptavky: 'poslat_zakaznikovi', upleteno_at: kdy(-3), tracking_number: CISLO_ZASILKY, ...data });
    assert.deepEqual(kratce(krok(poslano({ packet_status: 'arrived', packet_status_at: kdy(-1), predano_at: kdy(-1) }))), ceka('na-ceste', 'Balík je na cestě k zákazníkovi.'));
    assert.equal(krok(poslano({ packet_status: 'arrived', packet_status_at: kdy(-1) })).pripominka.klic, 'bez-predani', 'den předání obsluha smazala');
    assert.equal(jeNaCeste(poslano({ packet_status: 'received data' })), false);
    assert.equal(jeNaCeste(poslano({ packet_status: 'cancelled', prevzato_at: kdy(-1) })), false, 'zrušená zásilka nikam nejede');
    for (const bezKusu of [{ na_miru: false }, { doruceni: 'prijemce' }]) assert.equal(jeNaCeste(poslano({ ...bezKusu, packet_status: 'arrived' })), false, 'v tom balíku kus není');
    // Vrací se od zákazníka: na cestě je, ale obsluha o tom musí vědět.
    assert.deepEqual([krok(poslano({ packet_status: 'posted back' }))].map((k) => [k.kod, k.pripominka?.klic]), [['na-ceste', `vraceny:${CISLO_ZASILKY}`]]);
    assert.equal(krokProPletarku(poslano({ packet_status: 'arrived' }), { now: NOW }), 'na-ceste');
  });

  test('číslo zásilky pletařce: zpráva kod, po ní se čeká na podání', () => {
    const cislo = { stav_poptavky: 'poslat_zakaznikovi', upleteno_at: kdy(-1), tracking_number: `${CISLO_ZASILKY} ` };
    const k = krok(potvrzena(cislo));
    assert.deepEqual(kratce(k), ceka('kod-neodesel', 'Pletařka ještě nemá číslo zásilky.', { zprava: `kod:${CISLO_ZASILKY}` }));
    assert.deepEqual(k.zprava.data, {
      cislo: 'POP26-0042', coUplest: 'Svetr', zasilka: CISLO_ZASILKY, upleteno: true, stitek: true, bezIco: true, odkaz: `${ODKAZ}/17`, jineCislo: false,
      ...O_VYPLATE, fakturaKam: '',
    });
    const penezenka = `${ODKAZ}/penezenka`;
    const sPenezenkou = krok(potvrzena({ ...cislo, ico: '27082440', doklad: 'faktura', udaje_chybi: [], penezenka_odkaz: penezenka, faktury_email: 'faktury@pletarky-test.cz' }));
    assert.deepEqual((({ doklad, udajeChybi, penezenka: kam, fakturaKam }) => [doklad, udajeChybi, kam, fakturaKam])(sPenezenkou.zprava.data),
      ['faktura', false, penezenka, 'faktury@pletarky-test.cz']);
    const sChybou = (data) => krok(potvrzena({ ...cislo, zpravy: [zprava('kod', CISLO_ZASILKY, data)] }));
    assert.deepEqual(kratce(sChybou({ chyba: 'výpadek' })), ceka('kod-neodesel', 'Číslo zásilky se zatím nepodařilo poslat: výpadek',
      { tlacitko: 'poslat-cislo', zprava: `kod:${CISLO_ZASILKY}` }));
    const potreti = sChybou({ pokusu: 3, chyba: 'výpadek' });
    assert.deepEqual([potreti.naliehave, potreti.pripominka], [true, { klic: 'kod:5', text: 'Číslo zásilky se pletařce nepodařilo poslat. Pošlete ho znovu, nebo jí ho napište sami.' }]);
    const podani = ceka('podani', 'Pletařka má číslo zásilky, čekáme, až balík podá.');
    const tyden = (text) => ceka('podani', text, { naliehave: true, pripominka: `nepodano:${CISLO_ZASILKY}` });
    for (const dnu of [0, -6]) assert.deepEqual(kratce(sChybou({ odeslano_at: kdy(dnu) })), podani);
    assert.deepEqual(kratce(sChybou({ odeslano_at: kdy(-7) })), tyden('Pletařka má číslo zásilky od 3. 3. 2026 a balík ještě nepodala. Ozvěte se jí.'));
    // Nové číslo počítá znovu, i když to staré dostala dávno.
    const poOprave = (dnu) => kratce(krok(potvrzena({ ...cislo, zpravy: [zprava('kod', 'Z9999999999', { odeslano_at: kdy(-20) }), zprava('kod', CISLO_ZASILKY, { odeslano_at: kdy(dnu) })] })));
    assert.deepEqual([poOprave(-6), poOprave(-7).pripominka], [podani, `nepodano:${CISLO_ZASILKY}`]);
    // Zásilku mimo balík objednávky nesledujeme: jestli ji podala, nevíme.
    const mimo = (dnu) => kratce(krok(potvrzena({ ...cislo, doruceni: 'prijemce', zasilka_cislo: CISLO_ZASILKY, zpravy: [zprava('kod', CISLO_ZASILKY, { odeslano_at: kdy(dnu) })] })));
    const nesledujeme = 'Pletařka má číslo zásilky. Tuhle zásilku nesledujeme: zeptejte se jí, kdy balík podala, a zapište ten den na kartě.';
    assert.deepEqual([mimo(-6), mimo(-7)], [ceka('podani', nesledujeme), tyden(nesledujeme)]);
    // Nová zásilka má nové číslo, stará zpráva o ní nic neříká. Když jí staré mohlo přijít, e-mail řekne, že neplatí.
    const sJinym = (data) => krok(potvrzena({ ...cislo, zpravy: [zprava('kod', 'Z9999999999', data)] }));
    assert.equal(sJinym({ odeslano_at: NOW }).kod, 'kod-neodesel');
    const NEJISTY = 'pošta neodpověděla, e-mail možná odešel';
    assert.deepEqual([{ odeslano_at: NOW }, {}, { chyba: NEJISTY }, { chyba: 'pletařka nemá e-mail' }, { pokus_at: null }].map((data) => sJinym(data).zprava.data.jineCislo),
      [true, true, true, false, false]);
    assert.deepEqual([k, sChybou({ chyba: 'výpadek' }), sChybou({ odeslano_at: NOW }), krok(potvrzena()), null].map(jdePoslatCislo), [true, true, true, false, false],
      'znovu jde poslat, i když už odešlo, ale jen dokud ho balík potřebuje');
    // Kus poslaný dál bez oznámení, štítek v e-mailu vypnutý; u doručení Pletařce zapsané číslo a štítek nikdy.
    assert.deepEqual((({ upleteno, stitek }) => [upleteno, stitek])(krok(potvrzena({ ...cislo, upleteno_at: null, stitek_v_emailu: false })).zprava.data), [false, false]);
    const rucni = krok(potvrzena({ ...cislo, doruceni: 'prijemce', zasilka_cislo: ' DR123 ' })).zprava;
    assert.deepEqual([rucni.klic, rucni.data.zasilka, rucni.data.stitek], ['DR123', 'DR123', false]);
    assert.equal(cisloKusu(potvrzena({ tracking_number: CISLO_ZASILKY, packet_status: 'returned' })), '', 'vrácená zásilka se nepočítá');
  });

  test('zásilka, o které Zásilkovna nic neví: od 7. dne zkontrolovat číslo, ne že ji pletařka nepodala nebo že je na cestě', () => {
    const NEVI = 'Zásilkovna o zásilce Z 123 456 7890 nic neví. Zkontrolujte číslo.';
    const zkontrolovat = (kod) => ceka(kod, NEVI, { naliehave: true, pripominka: `neznama-zasilka:${CISLO_ZASILKY}` });
    const ptameSe = { tracking_number: CISLO_ZASILKY, packet_checked_at: NOW };
    const podani = (dnu, data) => kratce(krok(potvrzena({
      stav_poptavky: 'poslat_zakaznikovi', upleteno_at: kdy(-10), ...ptameSe, zpravy: [zprava('kod', CISLO_ZASILKY, { odeslano_at: kdy(-dnu) })], ...data,
    })));
    assert.deepEqual([podani(6), podani(7)], [ceka('podani', 'Pletařka má číslo zásilky, čekáme, až balík podá.'), zkontrolovat('podani')]);
    assert.deepEqual(podani(7, { packet_status: 'unknown' }), zkontrolovat('podani'), 'neznámý stav není odpověď');
    for (const [popis, data] of [['zná jen data zásilky', { packet_status: 'received data' }], ['ještě se ho nikdo nezeptal', { packet_checked_at: null }]]) {
      assert.equal(podani(7, data).pripominka, `nepodano:${CISLO_ZASILKY}`, popis);
    }
    const jede = (data) => kratce(krok(potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', ...ptameSe, ...data })));
    const klid = ceka('na-ceste', 'Balík je na cestě k zákazníkovi.');
    for (const [popis, data, cekam] of [
      ['6. den po předání', { predano_at: kdy(-6) }, klid], ['7. den', { predano_at: kdy(-7) }, zkontrolovat('na-ceste')], ['16. den', { predano_at: kdy(-16) }, zkontrolovat('na-ceste')],
      ['bez dne předání, číslo má 6 dnů', { cislo_od: kdy(-6) }, klid], ['a 7 dnů', { cislo_od: kdy(-7) }, zkontrolovat('na-ceste')],
      ['číslo opravené po předání počítá znovu', { predano_at: kdy(-12), cislo_od: kdy(-6) }, NOVE],
      ['dopravce ji zná', { predano_at: kdy(-7), packet_status: 'departed' }, klid], ['nikdo se ho nezeptal', { predano_at: kdy(-7), packet_checked_at: null }, klid],
      ['neznámý stav', { predano_at: kdy(-7), packet_status: 'unknown' }, zkontrolovat('na-ceste')],
      ['v balíku kus není', { predano_at: kdy(-7), doruceni: 'prijemce' }, klid], ['bez pletařky', { osloveni_id: null, cislo_od: kdy(-7) }, klid],
    ]) assert.deepEqual(jede(data), cekam, popis);
    assert.deepEqual(jede({ predano_at: kdy(-30) }), zkontrolovat('na-ceste'), '30 dnů po předání pořád nevíme, kde balík je');
  });

  test('kontrola fotek: slíbeno do 2 pracovních dnů, připomínka hned a další pracovní den', () => {
    const upleteno = (cas) => potvrzena({ stav_poptavky: 'prize_odeslana', upleteno_at: new Date(cas) });
    const patek = upleteno('2026-03-06T15:00:00Z');
    const klic = 'kontrola:2026-03-06T15:00:00.000Z';
    const text = 'Prohlédněte si fotky. Když je kus v pořádku, pošlete ho zákazníkovi, jinak ho vraťte k doplnění. Pletařce jsme odpověď slíbili do 10. 3. 2026.';
    assert.deepEqual(kratce(krok(patek, new Date('2026-03-06T15:05:00Z'))), ceka('kontrola', text, { naliehave: true, tlacitko: 'poslat-zakaznikovi', pripominka: klic }));
    // Z jiného stavu než Objednaná a Příze odeslaná se na Poslat zákazníkovi nepřepíná.
    assert.deepEqual(['objednana', 'prize_odeslana', 'domlouva_se', 'nabidka_odeslana'].map((stav_poptavky) => krok({ ...patek, stav_poptavky }).tlacitko?.kod ?? null),
      ['poslat-zakaznikovi', 'poslat-zakaznikovi', null, null]);
    assert.equal(krok(patek, new Date('2026-03-08T10:00:00Z')).pripominka.klic, klic, 'v neděli ještě ne');
    assert.equal(krok(patek, new Date('2026-03-09T10:00:00Z')).pripominka.klic, `${klic}:znovu`, 'v pondělí podruhé');
    // Po doplnění oznámí hotovo znovu a připomínka přijde znovu.
    assert.notEqual(krok(upleteno('2026-03-09T09:00:00Z')).pripominka.klic, krok(upleteno('2026-03-09T09:00:01Z')).pripominka.klic);
    assert.deepEqual(['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09'].map((d) => pridejPracovniDny(d, 1)), ['2026-03-09', '2026-03-09', '2026-03-09', '2026-03-10']);
    assert.equal(pridejPracovniDny('2026-03-05', 2), '2026-03-09');
    assert.equal(pridejPracovniDny('2026-03-10', 0), '2026-03-10');
  });

  test('doplnění, příze, uběhlý termín a pletení', () => {
    assert.deepEqual(kratce(krok(potvrzena({ stav_poptavky: 'prize_odeslana', doplnit_text: 'Zapošijte prosím konce.' }))),
      ceka('doplnit', 'Čekáme na doplnění: Zapošijte prosím konce.'));
    const vracena = (dnu) => krok(potvrzena({ stav_poptavky: 'prize_odeslana', doplnit_text: 'Zapošijte prosím konce.', doplnit_at: kdy(-dnu) }));
    assert.deepEqual(kratce(vracena(6)), ceka('doplnit', 'Čekáme na doplnění: Zapošijte prosím konce.'));
    assert.deepEqual(kratce(vracena(7)), ceka('doplnit', 'Na doplnění čekáme už od 3. 3. 2026. Ozvěte se pletařce.', { naliehave: true, pripominka: `doplnit:${kdy(-7).toISOString()}` }));
    assert.notEqual(vracena(8).pripominka.klic, vracena(7).pripominka.klic, 'další vrácení se připomene znovu');
    // Znovu oznámila, že má upleteno: na řadě je obsluha.
    assert.equal(krok(potvrzena({ stav_poptavky: 'prize_odeslana', upleteno_at: kdy(-1), doplnit_at: kdy(-9) })).kod, 'kontrola');

    const poslat = 'Pošlete přízi, ať dorazí do 20. 3. 2026. Přibalte štítek na výrobek.';
    assert.deepEqual(kratce(krok(potvrzena())), ceka('poslat-prizi', poslat, { naliehave: true, tlacitko: 'stitek', pripominka: 'poslat-prizi' }));
    assert.equal(krok(potvrzena(), kdy(5)).pripominka.klic, 'poslat-prizi', '5 dnů předem ještě ne');
    assert.equal(krok(potvrzena(), kdy(6)).pripominka.klic, 'poslat-prizi:znovu', '4 dny předem podruhé');
    assert.equal(krok(potvrzena({ doruceni: 'prijemce', prijemce_pletarka_id: 'p1' })).tlacitko, null, 'balík s přízí je objednávka sama');
    assert.equal(krok(potvrzena({ doruceni: 'prijemce', prijemce_pletarka_id: 'p2' })).tlacitko.kod, 'stitek', 'po výměně je balík na jméno původní pletařky');

    const pripraven = ceka('odeslat-prizi', 'Štítek s přízí je připravený. Až přízi podáte, klepněte na Příze odeslaná.', { tlacitko: 'prize-odeslana' });
    assert.deepEqual(kratce(krok(potvrzena({ ma_stitek: true }))), pripraven);
    // Zapomenuté klepnutí by schovalo i uplynulý termín.
    const zapomenuta = { ...pripraven, naliehave: true, pripominka: 'odeslat-prizi' };
    assert.deepEqual(kratce(krok(potvrzena({ ma_stitek: true }), kdy(5))), pripraven, '5 dnů předem ještě ne');
    assert.deepEqual(kratce(krok(potvrzena({ ma_stitek: true }), kdy(6))), zapomenuta, '4 dny předem');
    assert.deepEqual(kratce(krok(potvrzena({ ma_stitek: true }), kdy(41))), zapomenuta, 'i po termínu');
    assert.deepEqual([krok(zakazka({ potvrdit_samo: false, ma_stitek: true }), kdy(41))].map((k) => [k.kod, k.naliehave, k.pripominka]),
      [['odeslat-prizi', false, null]], 'bez potvrzení den nikdo neslíbil');
    assert.deepEqual(kratce(krok(potvrzena({ doruceni: 'prijemce', prijemce_pletarka_id: 'p1', tracking_number: CISLO_ZASILKY }))), pripraven);
    assert.equal(krok(potvrzena({ doruceni: 'prijemce', prijemce_pletarka_id: 'p2', tracking_number: CISLO_ZASILKY })).kod, 'poslat-prizi', 'příze jede k jiné pletařce');
    assert.equal(krok(potvrzena({ tracking_number: CISLO_ZASILKY })).kod, 'poslat-prizi', 'číslo zásilky zákazníkovi přízi nenahradí');

    const plete = (data, now) => kratce(krok(potvrzena({ stav_poptavky: 'prize_odeslana', ...data }), now));
    assert.deepEqual(plete({}), ceka('plete', 'Pletařka plete, předat dopravci má do 19. 4. 2026.'));
    assert.equal(kratce(krok(potvrzena({ prize_prijata_dne: den(-1) }))).kod, 'plete', 'příze dorazila, i když stav nikdo nepřepnul');
    assert.equal(plete({}, kdy(40)).kod, 'plete', 'poslední den termínu');
    assert.deepEqual(plete({}, kdy(41)), ceka('po-terminu', 'Termín uběhl 19. 4. 2026. Ozvěte se pletařce.', { naliehave: true, pripominka: `po-terminu:${den(40)}` }));
    // Termín platí podle dohody: pozdější příze ho posune, zapsaná změna nahradí a připomene se znovu.
    assert.equal(plete({ prize_prijata_dne: den(15) }, kdy(41)).text, 'Pletařka plete, předat dopravci má do 24. 4. 2026.');
    assert.equal(plete({ zmeny: [{ cena: 1500, termin: den(50) }] }, kdy(51)).pripominka, `po-terminu:${den(50)}`);
    assert.equal(krok(zakazka({ stav_poptavky: 'prize_odeslana', termin: null })).text, 'Pletařka plete.');
  });

  // Data, se kterými krok nastane, v pořadí, ve kterém má vyhrát.
  const STORNO = ['stornovana', { order_status: 'Stornována' }];
  const PRED_POTVRZENIM = [
    STORNO, ['nabidka', { nabidka_id: null, zaplaceno_at: null }], ['ceka-zaplaceni', { zaplaceno_at: null }], ['nespolupracuje', { pletarka_stav: 'nespolupracuje' }],
    ['nastaveni', { podminky_odkaz: '' }], ['termin', { termin: den(16) }], ['souhlas', { podminky: null }], ['platnost', { plati_do: den(-1) }],
    ['prize', { prize: { text: '', kontrola: true } }], ['potvrzeni', {}],
  ];
  const kZakaznikovi = { stav_poptavky: 'poslat_zakaznikovi', tracking_number: CISLO_ZASILKY };
  const PO_POTVRZENI = [
    STORNO, ['odmena-vyrizuje', { doruceno_at: kdy(-3) }], ['na-ceste', { predano_at: kdy(-2) }], ['balik', { ...kZakaznikovi, tracking_number: '' }],
    ['kod-neodesel', { ...kZakaznikovi, zpravy: [] }], ['podani', { ...kZakaznikovi, zpravy: [zprava('kod', CISLO_ZASILKY, { odeslano_at: NOW })] }],
    ['kontrola', { upleteno_at: kdy(-1) }], ['doplnit', { doplnit_text: 'Zapošijte prosím konce.' }],
    ['poslat-prizi', { stav_poptavky: 'objednana', ma_stitek: false }], ['odeslat-prizi', { stav_poptavky: 'objednana', ma_stitek: true }],
    ['po-terminu', { stav_poptavky: 'prize_odeslana', zmeny: [{ cena: 1500, termin: den(-1) }] }], ['plete', { stav_poptavky: 'prize_odeslana' }],
  ];
  /** Každá dvojice naráz: vyhraje dřívější krok. */
  function overPoradi(kroky, radek, popis) {
    kroky.forEach(([kod, data], i) => {
      assert.equal(krok(radek(data))?.kod, kod, `${popis}: ${kod}`);
      for (const [pozdejsi, d] of kroky.slice(i + 1)) assert.equal(krok(radek({ ...d, ...data })).kod, kod, `${popis}: ${kod} má přednost před ${pozdejsi}`);
    });
  }

  test('pořadí: platí první shoda', () => {
    overPoradi(PRED_POTVRZENIM, zakazka, 'před potvrzením');
    overPoradi(PO_POTVRZENI, potvrzena, 'po potvrzení');
  });

  test('po potvrzení už překážky potvrzení nic neznamenají', () => {
    for (const [kod, data] of PRED_POTVRZENIM.slice(3)) assert.equal(krok(potvrzena(data)).kod, 'poslat-prizi', kod);
  });

  test('zakázka rozjetá bez potvrzení: kroky výroby a nad nimi, že ho jde poslat ručně', () => {
    const rozjeta = (data = {}) => zakazka({ potvrdit_samo: false, ...data });
    overPoradi(PO_POTVRZENI, rozjeta, 'rozjetá');
    const veta = 'Zakázka běžela už před zavedením závazných potvrzení. Poslat ho můžete ručně.';
    for (const [kod, data] of PO_POTVRZENI) {
      const k = krok(rozjeta(data));
      assert.equal(k.poznamka, ['stornovana', 'odmena-vyrizuje', 'na-ceste'].includes(kod) ? '' : veta, kod);
      assert.notEqual(k.zprava?.druh, 'potvrzeni');
    }
    for (const [kod, data] of PRED_POTVRZENIM.slice(3)) assert.equal(krok(rozjeta(data)).kod, 'poslat-prizi', `${kod}: samo nic neodejde`);
    assert.deepEqual(kratce(krok(rozjeta())), ceka('poslat-prizi', 'Pošlete přízi. Přibalte štítek na výrobek.', { naliehave: true, tlacitko: 'stitek' }),
      'den příchodu příze nikdo neslíbil, není od čeho počítat připomínky');

    // Nabídnout ruční potvrzení jen tam, kde ho jde poslat.
    for (const data of [{ podminky_odkaz: '' }, { nabidka_id: null, zaplaceno_at: null }, { zaplaceno_at: null }]) assert.equal(krok(rozjeta(data)).poznamka, '');
    assert.equal(krok(rozjeta({ zaplaceno_at: null, payment_method: 'Dobírka' })).poznamka, veta);
    // Přízi obsluha odeslala dřív, než potvrzení odešlo.
    const vyroba = zakazka({ stav_poptavky: 'prize_odeslana' });
    assert.equal(krok(vyroba).kod, 'plete');
    assert.equal(krok(vyroba).poznamka, 'Závazné potvrzení neodešlo. Poslat ho můžete ručně.');
    for (const z of [zakazka(), potvrzena(), zakazka({ podminky: null })]) assert.equal(krok(z).poznamka, '');
  });

  test('texty: žádná dlouhá pomlčka, žádná díra a připomínka nikdy nenese cizí text', () => {
    const CIZI = 'Volejte Janě 777 123 456';
    const radky = [
      ...PRED_POTVRZENIM.map(([, d]) => zakazka(d)), ...PO_POTVRZENI.map(([, d]) => potvrzena(d)), ...PO_POTVRZENI.map(([, d]) => zakazka({ potvrdit_samo: false, ...d })),
      potvrzena({ doplnit_text: CIZI }), potvrzena({ doplnit_text: CIZI, doplnit_at: kdy(-7) }), potvrzena({ stav_poptavky: 'poslat_zakaznikovi', podani_kod: 'chyba-webu', podani_chyba: CIZI }),
      zakazka({ zpravy: [zprava('potvrzeni', '', { pokusu: 3, chyba: CIZI })] }),
      potvrzena({ ...kZakaznikovi, zpravy: [zprava('kod', CISLO_ZASILKY, { pokusu: 3, chyba: CIZI })] }),
      zakazka({ prize: { text: CIZI, kontrola: true } }),
      potvrzena({ stav_poptavky: 'hotova' }), ...[NOW, null].map((zaplaceno_at) => zakazka({ osloveni_id: null, stav: null, stav_poptavky: 'zrusena', zaplaceno_at })),
    ];
    for (const z of radky) {
      const k = krok(z);
      for (const t of [k.text, k.poznamka, k.pripominka?.text ?? '']) assert.ok(!/\u2014|undefined|null|NaN/.test(t), t);
      assert.ok(!k.pripominka?.text.includes('777'), k.kod);
      assert.ok(!k.pripominka?.klic.includes('777'), k.kod);
      if (k.pripominka) assert.ok(k.naliehave, `${k.kod}: připomíná se jen to, co je na obsluze`);
    }
  });

  test('značka do seznamu: krátká u každého kroku, kde je na tahu obsluha', () => {
    const bezPletarky = zakazka({ osloveni_id: null, pletarka_id: null, stav: null });
    const odmena = (data) => ({ odmena: { stav: 'schvalena', k_vyplate: 1500, splatnost: den(5), zaplaceno: null, jiny_ucet: false, nesouhlas: false, ...data } });
    const kroky = [
      ...PRED_POTVRZENIM.map(([, d]) => zakazka(d)), ...PO_POTVRZENI.map(([, d]) => potvrzena(d)), bezPletarky,
      { ...bezPletarky, stav_poptavky: 'zrusena' }, potvrzena({ stav_poptavky: 'hotova' }),
      zakazka({ zaplaceno_at: null, payment_method: 'Dobírka' }), zakazka({ zpravy: [zprava('potvrzeni', '', { pokusu: 3, chyba: 'výpadek' })] }),
      potvrzena({ predano_at: kdy(-20) }), potvrzena({ ma_stitek: true, potvrzeni: { ...SNIMEK, prizeDo: den(4) } }), potvrzena({ ...kZakaznikovi, zpravy: [zprava('kod', CISLO_ZASILKY, { pokusu: 3, chyba: 'výpadek' })] }),
      potvrzena({ ...kZakaznikovi, zpravy: [zprava('kod', CISLO_ZASILKY, { odeslano_at: kdy(-7) })] }), potvrzena({ doplnit_text: 'Zapošijte prosím konce.', doplnit_at: kdy(-7) }),
      ...[{ udaje_chybi: [] }, odmena(), odmena({ jiny_ucet: true }), odmena({ vedena_zaplacena: true }), odmena({ nesouhlas: true }),
        odmena({ zaplaceno: DNES })].map((data) => potvrzena({ doruceno_at: kdy(-3), ...data })),
    ].map((z) => dalsiKrok(z, { now: NOW, smiOdmeny: true })).filter((k) => k.naliehave);
    assert.deepEqual([...new Set(kroky.map((k) => k.kod))].sort(), Object.keys(ZNACKY_KROKU).sort(), 'každý naléhavý krok má značku a žádná nezbývá');
    for (const [kod, znacka] of Object.entries(ZNACKY_KROKU)) assert.ok(znacka.length > 0 && znacka.length <= 25 && !/[.\u2014]/.test(znacka), `${kod}: ${znacka}`);
  });
});

// ── Co teď: pletařka ───────────────────────────────────────────

describe('co teď pro pletařku', () => {
  const kod = (z, now = NOW) => krokProPletarku(z, { now });

  test('před potvrzením: co může udělat ona, jinak čeká', () => {
    const nezaplaceno = (data = {}) => zakazka({ zaplaceno_at: null, ...data });
    assert.equal(kod(nezaplaceno()), 'rezervace');
    assert.equal(kod(zakazka()), 'ceka-potvrzeni');
    // Souhlas a prodloužení může udělat jen ona, vidí je už před zaplacením.
    for (const radek of [nezaplaceno, zakazka]) {
      assert.equal(kod(radek({ podminky: null })), 'souhlas');
      assert.equal(kod(radek({ podminky: null, podminky_odkaz: '' })), kod(radek()), 'podmínky nejsou kde odsouhlasit');
      assert.equal(kod(radek({ plati_do: den(-1) })), 'platnost');
      assert.equal(kod(radek({ termin: den(-1) })), 'termin', 'termín z nabídky uběhl');
      assert.equal(kod(radek({ termin: den(-1), podminky: null, plati_do: den(-1) })), 'termin', 'nejdřív je potřeba nový termín');
      assert.equal(kod(radek({ podminky: null, plati_do: den(-1) })), 'souhlas');
    }
    assert.equal(kod(zakazka({ termin: den(16) })), 'termin', 'po zaplacení už nevychází');
    assert.equal(kod(nezaplaceno({ termin: den(16) })), 'rezervace', 'před zaplacením se ještě neví, kdy příze půjde');
    // Co řeší jen obsluha, jí účet neřekne.
    for (const data of [{ prize: { text: '', kontrola: true } }, { podminky_odkaz: '' }, { pletarka_stav: 'nespolupracuje' }]) assert.equal(kod(zakazka(data)), 'ceka-potvrzeni');
  });

  test('po potvrzení: od příze po převzetí', () => {
    for (const [ceka2, data] of [
      ['zavazna', {}], ['zavazna', { ma_stitek: true }], ['plete', { stav_poptavky: 'prize_odeslana' }], ['plete', { prize_prijata_dne: den(0) }],
      ['doplnit', { stav_poptavky: 'prize_odeslana', doplnit_text: 'Zapošijte konce.' }],
      ['kontrola', { stav_poptavky: 'prize_odeslana', upleteno_at: NOW }], ['kontrola', { upleteno_at: NOW, doplnit_text: 'x' }],
      ['schvaleno', { stav_poptavky: 'poslat_zakaznikovi', upleteno_at: NOW }],
      ['schvaleno', { stav_poptavky: 'poslat_zakaznikovi', doruceni: 'prijemce', tracking_number: CISLO_ZASILKY }],
      ['schvaleno', { stav_poptavky: 'poslat_zakaznikovi', na_miru: false, tracking_number: CISLO_ZASILKY }],
      ['poslat', { stav_poptavky: 'poslat_zakaznikovi', tracking_number: CISLO_ZASILKY }],
      ['poslat', { stav_poptavky: 'poslat_zakaznikovi', doruceni: 'prijemce', zasilka_cislo: 'DR123' }],
      ['na-ceste', { stav_poptavky: 'poslat_zakaznikovi', predano_at: NOW }], ['na-ceste', { stav_poptavky: 'odeslana_zakaznikovi' }],
      ['na-ceste', { stav_poptavky: 'odeslana_zakaznikovi', doruceni: 'prijemce', prevzato_at: kdy(-20) }],
      ['doruceno', { stav_poptavky: 'odeslana_zakaznikovi', predano_at: kdy(-3), doruceno_at: NOW }],
      ['doruceno', { stav_poptavky: 'odeslana_zakaznikovi', prevzato_at: NOW }], ['plete', { stav_poptavky: 'prize_odeslana', prevzato_at: NOW }],
      ['hotovo', { stav_poptavky: 'hotova', doruceno_at: NOW }],
    ]) assert.equal(kod(potvrzena(data)), ceka2, JSON.stringify(data));
    // Rozhodnutá překážka potvrzení se už nevrací.
    assert.equal(kod(potvrzena({ podminky: null, plati_do: den(-1), termin: den(-1) })), 'zavazna');
  });

  test('zrušená: jen se závazným potvrzením je o čem mluvit', () => {
    assert.equal(kod(potvrzena({ stav: 'zrusena' })), 'zruseno');
    assert.equal(kod(zakazka({ stav: 'zrusena' })), null);
    assert.equal(kod(zakazka({ stav_poptavky: 'zrusena' })), 'zruseno');
    for (const stav of ['odeslano', 'nabidla', 'odmitla', 'nevybrana', 'chyba']) assert.equal(kod(zakazka({ stav })), null, stav);
  });

  test('rozjetá bez potvrzení: o souhlas nežádá a závaznou se nestane', () => {
    const rozjeta = (data = {}) => zakazka({ potvrdit_samo: false, podminky: null, plati_do: den(-1), termin: den(-1), ...data });
    assert.equal(kod(rozjeta()), 'ceka-potvrzeni');
    assert.equal(kod(rozjeta({ ma_stitek: true })), 'plete', 'příze k ní jde');
    assert.equal(kod(rozjeta({ stav_poptavky: 'prize_odeslana' })), 'plete');
    assert.equal(kod(rozjeta({ stav_poptavky: 'poslat_zakaznikovi', tracking_number: CISLO_ZASILKY })), 'poslat');
    assert.equal(kod(zakazka({ stav_poptavky: 'prize_odeslana', podminky: null })), 'plete', 'přízi dostala dřív než potvrzení');
  });

  test('když účet řekne, ať plete, jde k zakázce zapsat příze i upleteno', () => {
    const PRIJEMCE = { doruceni: 'prijemce', prijemce_pletarka_id: 'p1', tracking_number: CISLO_ZASILKY };
    const stavy = ['objednana', 'prize_odeslana'].flatMap((stav_poptavky) => [{}, { ma_stitek: true }, PRIJEMCE, { ...PRIJEMCE, prijemce_pletarka_id: 'p2' }]
      .map((data) => ({ stav_poptavky, ...data })));
    for (const data of stavy) {
      const rozjeta = zakazka({ potvrdit_samo: false, ...data });
      assert.equal(lzeHlasitPraci(rozjeta), kod(rozjeta) === 'plete', `rozjetá ${JSON.stringify(data)}`);
      assert.equal(lzeHlasitPraci(potvrzena(data)), true, `potvrzená ${JSON.stringify(data)}`);
      assert.equal(lzeHlasitPraci(zakazka(data)), data.stav_poptavky === 'prize_odeslana', `na potvrzení se čeká ${JSON.stringify(data)}`);
    }
  });
});

// ── Co z kroku berou ostatní ───────────────────────────────────

describe('pravidla pro kartu a e-maily', () => {
  test('věta předem u zaplacené zakázky bez potvrzení řekne důvod', () => {
    const veta = (data, now = NOW) => vetaBezPotvrzeni(zakazka(data), { now });
    const ZACATEK = 'Závazné potvrzení ještě neodešlo: ';
    for (const [data, duvod] of [
      [{}, 'právě se posílá'], [{ podminky: null }, 'chybí souhlas pletařky s podmínkami'], [{ plati_do: den(-1) }, 'nabídka pletařky vypršela 9. 3. 2026'],
      [{ podminky: { verze: ZNENI, potvrzeno: kdy(-400), prohlaseni: true, prohlaseniDo: den(-1) } }, 'chybí prohlášení pletařky o práci bez IČO'],
      [{ termin: den(16) }, 'termín 26. 3. 2026 nevychází'], [{ termin: null }, 'chybí cena nebo termín pletařky'],
      [{ pletarka_stav: 'nespolupracuje' }, 'pletařka už nespolupracuje'], [{ podminky_odkaz: '' }, 'v nastavení e-shopu chybí odkaz na podmínky spolupráce'],
      [{ prize: { text: '', kontrola: true } }, 'zkontrolujte, jakou přízi pletařce potvrdíme'],
      [{ potvrdit_samo: false }, 'zakázka běžela už před zavedením závazných potvrzení'],
      [{ stav_poptavky: 'prize_odeslana' }, 'pošlete ho ručně'],
      [{ zpravy: [zprava('potvrzeni', '', { chyba: 'x' })] }, 'nepodařilo se ho odeslat'],
      [{ zpravy: [zprava('potvrzeni', '', { pokusu: 3, pokus_at: kdy(-1) })] }, 'nepodařilo se ho odeslat'],
    ]) assert.equal(veta(data), `${ZACATEK}${duvod}.`);
    for (const nic of [{ zaplaceno_at: null }, { potvrzeno_at: NOW }, { stav: 'nabidla' }]) assert.equal(veta(nic), '');
  });

  test('překážka potvrzení je stejná i u nabídky před výběrem', () => {
    assert.equal(prekazkaPotvrzeni(zakazka({ stav: 'nabidla' }), { now: NOW }), null);
    assert.equal(prekazkaPotvrzeni(zakazka({ stav: 'nabidla', podminky: null, plati_do: den(-1) }), { now: NOW }), 'souhlas');
    assert.equal(prekazkaPotvrzeni(zakazka({ podminky: null, plati_do: den(-1) }), { now: NOW, krome: ['souhlas'] }), 'platnost');
  });

  test('e-mail o výběru: co ještě chybí', () => {
    assert.deepEqual(udajeVyberu(zakazka(), { now: NOW }), {
      podminkyOdkaz: PODMINKY, zaplaceno: true, platiDo: den(25), vyprsela: false, chybiSouhlas: false, bezIco: true,
    });
    assert.deepEqual(udajeVyberu(zakazka({ zaplaceno_at: null, plati_do: den(-1), podminky: null, ico: '27082440' }), { now: NOW }), {
      podminkyOdkaz: PODMINKY, zaplaceno: false, platiDo: den(-1), vyprsela: true, chybiSouhlas: true, bezIco: false,
    });
  });

  test('konec zakázky: potvrzení, číslo zásilky, předání, hotový kus a příze podle stavu před zrušením', () => {
    const konec = (data) => konecZakazky(zakazka({ stav: 'zrusena', stav_poptavky: 'zrusena', rozhodnuto_at: NOW, stav_pred: 'objednana', ...data }));
    const nic = { potvrzeno: false, duvod: '', poLhute: false, kod: false, predano: false, upleteno: false, prize: false };
    assert.deepEqual(konec({}), nic);
    const smlouva = { potvrzeni: SNIMEK, potvrzeno_at: kdy(-30) };
    assert.deepEqual(konec(smlouva), { ...nic, potvrzeno: true });
    assert.deepEqual(konec({ ma_stitek: true }), { ...nic, prize: true });
    assert.deepEqual(konec({ prize_prijata_dne: den(-3) }), { ...nic, prize: true });
    assert.deepEqual(konec({ stav_pred: 'prize_odeslana' }), { ...nic, prize: true });
    assert.deepEqual(konec({ stav_pred: 'odeslana_zakaznikovi' }), { ...nic, prize: true, predano: true });
    assert.deepEqual(konec({ stav_pred: 'hotova' }), { ...nic, predano: true }, 'den předání nikdo nezapsal');
    assert.deepEqual(konec({ predano_at: kdy(-1) }), { ...nic, predano: true });
    assert.deepEqual(konec({ doruceno_at: kdy(-1) }), { ...nic, predano: true }, 'zákazník ho má, takže ho předala');
    assert.deepEqual(konec({ upleteno_at: kdy(-1) }), { ...nic, upleteno: true });
    for (const [popis, m, kod] of [
      ['odešlo', { odeslano_at: NOW }, true], ['neodešlo', { chyba: 'výpadek' }, false], ['ještě se neposílalo', { pokusu: 0, pokus_at: null }, false],
      ['právě se posílá', {}, true], ['pošta neodpověděla', { chyba: 'pošta neodpověděla, e-mail možná odešel' }, true],
    ]) assert.equal(konec({ zpravy: [zprava('kod', CISLO_ZASILKY, m)] }).kod, kod, popis);
    assert.equal(konec({ zpravy: [zprava('potvrzeni', '', { odeslano_at: NOW })] }).kod, false, 'jiná zpráva');
    // Vybraná ještě před zrušením: rozhoduje stav poptávky teď.
    assert.deepEqual(konecZakazky(zakazka({ stav_poptavky: 'prize_odeslana' })), { ...nic, prize: true });
    // Odstoupit pro prodlení smíme až po 14 dnech od termínu.
    const termin = { ...smlouva, potvrzeni: { ...SNIMEK, termin: den(-14) }, duvod_zruseni: 'neozyva' };
    assert.deepEqual(konec(termin), { ...nic, potvrzeno: true, duvod: 'neozyva' });
    const po = konec({ ...termin, potvrzeni: { ...SNIMEK, termin: den(-15) } });
    assert.equal(po.poLhute, true);
    assert.deepEqual(vyporadani(po), { odmena: null, vratitPrizi: false });
    assert.deepEqual(vyporadani(konec(termin)), { odmena: 'cast', vratitPrizi: false });
  });

  test('pruh kroků: co je hotové, kde zakázka je a co ji čeká', () => {
    const pruh = (z) => postupZakazky(z).map((k) => ({ hotovo: 'x', ted: '>', ceka: '.' }[k.stav])).join('');
    assert.deepEqual(postupZakazky(zakazka()).map((k) => k.nazev), ['Rezervace', 'Závazně potvrzeno', 'Příze', 'Upleteno', 'Balík', 'Doručeno']);
    for (const [z, ceka, popis] of [
      [zakazka({ zaplaceno_at: null }), 'x>....', 'vybraná před zaplacením'],
      [zakazka(), 'x>....', 'zaplaceno, potvrzení neodešlo'],
      [potvrzena(), 'xx>...', 'závazně potvrzená'],
      [potvrzena({ ma_stitek: true }), 'xx>...', 'vydaný štítek ještě není odeslaná příze'],
      [potvrzena({ stav_poptavky: 'prize_odeslana' }), 'xxx>..', 'příze odeslaná'],
      [potvrzena({ prize_prijata_dne: den(-1) }), 'xxx>..', 'příze u ní, i když stav nikdo nepřepnul'],
      [potvrzena({ stav_poptavky: 'prize_odeslana', upleteno_at: kdy(-1) }), 'xxxx>.', 'upleteno'],
      [potvrzena({ stav_poptavky: 'poslat_zakaznikovi' }), 'xxxx>.', 'kus smí odeslat'],
      [potvrzena({ stav_poptavky: 'odeslana_zakaznikovi' }), 'xxxxx>', 'na cestě'],
      [potvrzena({ stav_poptavky: 'poslat_zakaznikovi', predano_at: kdy(-1) }), 'xxxxx>', 'předaný dopravci'],
      [potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', prevzato_at: kdy(-1) }), 'xxxxxx', 'převzatý podle objednávky'],
      [potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', doruceni: 'prijemce', prevzato_at: kdy(-1) }), 'xxxxx>', 'převzatý balík s přízí doručení kusu není'],
      [potvrzena({ stav_poptavky: 'odeslana_zakaznikovi', doruceno_at: kdy(-1) }), 'xxxxxx', 'zapsané převzetí'],
      [potvrzena({ stav_poptavky: 'prize_odeslana', doruceno_at: kdy(-1) }), 'xxxxxx', 'zapsané převzetí, i když upletení ani předání nikdo nezapsal'],
      [zakazka({ potvrdit_samo: false, stav_poptavky: 'prize_odeslana' }), 'x.x>..', 'rozjetá bez potvrzení: potvrzeno není, plete se'],
      [zakazka({ potvrdit_samo: false }), 'x>....', 'rozjetá, příze ještě neodešla'],
    ]) assert.equal(pruh(z), ceka, popis);
  });

  test('zásilka pro pletařku: jen ta, ve které kus jede, až smí k zákazníkovi; balík s přízí nikdy', () => {
    const zasilka = (data) => zasilkaKusu(potvrzena({ stav_poptavky: 'poslat_zakaznikovi', tracking_number: `${CISLO_ZASILKY} `, ...data }));
    const ceka = (cislo, predano = null, doruceno = null) => ({ cislo, predano, doruceno });
    assert.deepEqual(zasilka({}), ceka(CISLO_ZASILKY));
    const [predano, prevzato] = [kdy(-4), kdy(-2)];
    for (const stav of ['odeslana_zakaznikovi', 'hotova']) {
      assert.deepEqual(zasilka({ stav_poptavky: stav, predano_at: predano, doruceno_at: prevzato }), ceka(CISLO_ZASILKY, predano, prevzato), stav);
    }
    // Rozjetá zakázka: číslo vzniklo hned po zaplacení a kus ještě nikdo nepustil.
    for (const stav of ['objednana', 'prize_odeslana', 'zrusena']) {
      for (const data of [{}, { packet_status: 'arrived' }, { upleteno_at: predano }]) assert.equal(zasilka({ stav_poptavky: stav, ...data }), null, `${stav} ${JSON.stringify(data)}`);
    }
    // Převzetí, které zná jen objednávka.
    assert.deepEqual(zasilka({ stav_poptavky: 'odeslana_zakaznikovi', prevzato_at: prevzato }), ceka(CISLO_ZASILKY, null, prevzato));

    // V balíku objednávky je příze pro pletařku, nebo zboží odeslané před jejím výběrem: jen to, co zapsala obsluha.
    for (const bezKusu of [{ doruceni: 'prijemce' }, { na_miru: false }, { order_id: null }]) {
      for (const data of [{}, { packet_status: 'delivered', prevzato_at: prevzato }, { stav_poptavky: 'odeslana_zakaznikovi', predano_at: predano }]) {
        assert.equal(zasilka({ ...bezKusu, ...data }), null, JSON.stringify({ ...bezKusu, ...data }));
      }
      const rucne = { ...bezKusu, zasilka_cislo: ' DR123 ' };
      assert.deepEqual(zasilka({ ...rucne, prevzato_at: prevzato }), ceka('DR123'), 'převzatý balík s přízí doručení kusu není');
      assert.deepEqual(zasilka({ ...rucne, stav_poptavky: 'odeslana_zakaznikovi', predano_at: predano, doruceno_at: prevzato }), ceka('DR123', predano, prevzato));
      assert.equal(zasilka({ ...rucne, stav_poptavky: 'prize_odeslana' }), null);
    }

    // Zrušená zásilka neplatí. Kus, který pletařka podala a vrátil se, měl pořád tohle číslo.
    for (const stav of ['cancelled', 'returned']) assert.equal(zasilka({ packet_status: stav }), null, stav);
    assert.deepEqual(zasilka({ stav_poptavky: 'odeslana_zakaznikovi', packet_status: 'returned', predano_at: predano }), ceka(CISLO_ZASILKY, predano));
    // Není to číslo zásilky, nebo zakázku má už jiná.
    for (const data of [{ tracking_number: '' }, { tracking_number: 'zavolat' }, { stav: 'zrusena', potvrzeno_at: predano }]) assert.equal(zasilka(data), null, JSON.stringify(data));
  });

  test('ruční potvrzení: kdy ho karta nabídne, kdy ne a čím formulář předvyplní', () => {
    const proc = (data, now = NOW) => prekazkaRucne(zakazka(data), { now });
    const podklady = (data, now = NOW) => podkladyPotvrzeni(zakazka(data), { now });
    const ZAKLAD = { prize: SNIMEK.prize, prizeKontrola: false, prizeOd: DNES, prizeDo: den(10), terminTesny: false, dobirka: false };
    assert.equal(proc({}), null);
    assert.deepEqual(podklady({}), ZAKLAD);
    // Co obsluha smí přejít, nebo vyřeší ve formuláři.
    assert.deepEqual(podklady({ pletarka_stav: 'nespolupracuje' }), ZAKLAD);
    assert.deepEqual(podklady({ potvrdit_samo: false, stav_poptavky: 'prize_odeslana', termin: den(5) }), { ...ZAKLAD, prizeDo: null }, 'příze už odešla, den není co slibovat');
    assert.deepEqual(podklady({ termin: den(16) }), { ...ZAKLAD, terminTesny: true });
    assert.deepEqual(podklady({ termin: den(17) }), ZAKLAD);
    assert.deepEqual(podklady({ termin: den(4) }), { ...ZAKLAD, prizeDo: den(4), terminTesny: true }, 'příze nejpozději v den termínu');
    assert.deepEqual(podklady({ prize: { text: 'Vlna pro … × 2', kontrola: true } }), { ...ZAKLAD, prize: 'Vlna pro … × 2', prizeKontrola: true });
    assert.deepEqual(podklady({ zaplaceno_at: null, payment_method: 'Dobírka' }), { ...ZAKLAD, dobirka: true });
    // Co formulář nevyřeší: nejdřív je potřeba něco jiného.
    for (const [data, kod] of [
      [{ podminky_odkaz: '' }, 'nastaveni'], [{ podminky: null }, 'souhlas'], [{ plati_do: den(-1) }, 'platnost'], [{ termin: den(-1) }, 'termin'],
      [{ termin: null }, 'termin'], [{ cena_prace: null }, 'termin'], [{ zaplaceno_at: null }, 'ceka-zaplaceni'], [{ nabidka_id: null, zaplaceno_at: null }, 'nabidka'],
      [{ stav_poptavky: 'hotova' }, 'stav'], [{ stav: 'nabidla' }, 'stav'], [{ potvrzeno_at: NOW }, 'stav'], [{ order_status: 'Stornována' }, 'stav'],
      [{ zpravy: [zprava('potvrzeni', '')] }, 'stav'],
    ]) {
      assert.equal(proc(data), kod, JSON.stringify(data));
      assert.equal(podklady(data), null, JSON.stringify(data));
    }
    // Zábor, který propadl nebo skončil chybou, ručnímu poslání nebrání.
    for (const data of [{ chyba: 'výpadek' }, { pokus_at: new Date(NOW.getTime() - 11 * 60_000) }]) assert.equal(proc({ zpravy: [zprava('potvrzeni', '', data)] }), null);
    assert.equal(proc({ zpravy: [zprava('zbyva', 'souhlas')] }), null, 'jiná zpráva, která se právě posílá');
  });
});

// ── Nad databází ───────────────────────────────────────────────

describe('zakázky nad databází', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ZAKAZNIK = Object.freeze({ jmeno: 'Jana Nováková', email: 'zakaznice.novakova@pletarky-test.cz', telefon: '+420 777 123 456', firma: '', ico: '' });
  const MERINO = Object.freeze({ sku: 'VL-MERINO', nazev: 'Merino šedá 100 g', pocet: 6 });
  const PRACE = Object.freeze({ sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1 });
  const MINUTA = 60_000;
  const NOVA_CENA = 1800;
  const emaily = [];
  const shopIds = [];
  const uzivatele = [];
  const shop = {};
  let sql;
  let obsluha;
  let poradi = 0;
  /**
   * Nejstarší zakázka, zamčená až do posledního testu. Plánovač serveru by měl
   * co poslat každé odsud a bere je od nejstarší: na téhle čeká a k ostatním,
   * které mezitím načetl, se dostane, až už nejsou.
   */
  let zarazka;

  async function eshop(klic, { kroky = true, identita = true, podminky = PODMINKY, penezenka = '' } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-post-${klic}-${r}`}, ${`Test Postup ${klic} ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${identita ? `Dílna ${r}` : ''}, ${identita ? `dilna-${r}@pletarky-test.cz` : ''}, ${identita ? `obchod-${r}@pletarky-test.cz` : ''})
      RETURNING *`;
    shopIds.push(s.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_odkaz, podminky_odkaz, penezenka_odkaz) VALUES (${s.id}, ${kroky}, ${`${ODKAZ}/`}, ${podminky}, ${penezenka})`;
    shop[klic] = s;
  }

  /** Nová spolupracující pletařka bez IČO se souhlasem před 20 dny (`souhlas` = znění, null = bez něj): { id, email }. */
  async function pletarka({ s = shop.b, souhlas = ZNENI, ...profil } = {}) {
    const email = `post-${r}-${++poradi}@pletarky-test.cz`;
    emaily.push(email);
    const p = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, s, { email, jmeno: 'Drahomíra', prijmeni: 'Smyšlená', telefon: '+420 608 000 111' });
      return zalozPletarku(tx, { contactId: ucet.contactId, shopId: s.id, zdroj: 'obsluha', emailOverenAt: kdy(-60), registrovanaAt: kdy(-60), smazatPo: null, profil });
    });
    if (souhlas) {
      await sql`
        INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi, prohlaseni)
        VALUES (${p.id}, ${souhlas}, ${kdy(-20)}, 'ucet', TRUE, TRUE)`;
    }
    return { ...p, email };
  }

  const poptavka = (s = shop.b, data = {}) => zalozPoptavku(sql, {
    shopId: s.id, zdroj: 'eshop', externiId: crypto.randomUUID(), prijatoAt: kdy(-7), predlohaPletarkam: false,
    typ: 'Upletení', nazev: `Svetr: ${ZAKAZNIK.jmeno}`, ...ZAKAZNIK, zprava: 'Prosím volnější střih.',
    udaje: [
      { klic: 'druh', popisek: 'Co uplést', hodnota: 'Svetr' }, { klic: 'velikost', popisek: 'Velikost', hodnota: 'M, hrudník 96 cm' },
      { klic: 'prize', popisek: 'Příze', hodnota: 'cokoli šedé' }, { klic: 'termin', popisek: 'Termín', hodnota: 'do Velikonoc' },
    ],
    polozky: [], ...data,
  }, { prilohy: [] });

  /** Oslovení přímo v tabulce, výchozí vybraná s nabídkou 1 500 Kč na termín za 40 dnů. Vrací id. */
  async function osloveni(p, pl, sloupce = {}) {
    const [o] = await sql`
      INSERT INTO poptavky_pletarky ${sql({
        poptavka_id: p.id, pletarka_id: pl.id, stav: 'vybrana', cena_prace: 1500, termin: den(40),
        odeslano_at: kdy(-6), odpoved_at: kdy(-5), rozhodnuto_at: kdy(-4), podminky_verze: ZNENI, ...sloupce,
      })} RETURNING id`;
    return Number(o.id);
  }

  /**
   * Vybraná v zaplacené zakázce na míru, závaznému potvrzení nic nebrání: týž
   * řádek jako zakazka() výš. Sloupce navíc jdou do oslovení, `poptavka`,
   * `nabidka` a `objednavka` do svých tabulek. Vrací { p, pl, o, n, order, cislo }.
   */
  async function zadana({ s = shop.b, pl = null, souhlas = ZNENI, profil = {}, polozky = [MERINO, PRACE], poptavka: q = {}, nabidka = {}, objednavka = {}, ...sloupce } = {}) {
    const p = await poptavka(s);
    await sql`UPDATE poptavky SET ${sql({ stav: 'objednana', ...q })} WHERE id = ${p.id}`;
    const c = `${r}-${++poradi}`;
    const [order, n, cislo] = [`post-o-${c}`, `post-n-${c}`, `P${c}`];
    await sql`INSERT INTO shop_orders ${sql({
      id: order, shop_id: s.id, order_number: cislo, status: 'Přijata', payment_method: 'Bankovní převod', email: ZAKAZNIK.email, total_price: 4600, ...objednavka,
    })}`;
    await sql`INSERT INTO nabidky ${sql({
      id: n, cislo: `N${c}`, poptavka_id: p.id, stav: 'schvalena', shop_order_id: order, na_miru: true, rozhodnuto_at: kdy(-2), zaplaceno_at: kdy(-1), ...nabidka,
    })}`;
    if (polozky.length) await sql`INSERT INTO nabidky_polozky ${sql(polozky.map((x, i) => ({ nabidka_id: n, poradi: i, ...x })))}`;
    const kdo = pl ?? await pletarka({ s, souhlas, ...profil });
    return { p, pl: kdo, o: await osloveni(p, kdo, sloupce), n, order, cislo };
  }
  /** Závazně potvrzená dnes, bez zprávy o tom. */
  const zadanaPotvrzena = (data = {}) => zadana({ potvrzeni: sql.json(SNIMEK), potvrzeno_at: NOW, ...data });
  /** Závazně potvrzená, hotový kus smí k zákazníkovi a balík objednávky má číslo zásilky. */
  const sCislem = (data = {}) => zadanaPotvrzena({
    upleteno_at: kdy(-1), poptavka: { stav: 'poslat_zakaznikovi' }, objednavka: { tracking_number: CISLO_ZASILKY }, ...data,
  });

  const radek = async (id) => (await sql`SELECT * FROM poptavky_pletarky WHERE id = ${id}`)[0];
  const zpravy = (o) => sql`SELECT * FROM pletarky_zpravy WHERE osloveni_id = ${o} ORDER BY id`;
  const udalosti = async (p, druh = 'pletarky') => (await sql`
    SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = ${druh} ORDER BY id`).map((u) => [mezery(u.text), u.detail, u.created_by]);
  const pripominky = async (klic) => (await sql`
    SELECT event_key, message FROM notification_log WHERE event_type = 'pletarky_zakazka' AND event_key LIKE ${`${klic}:%`} ORDER BY id`).map((x) => [x.event_key.slice(klic.length + 1), mezery(x.message)]);
  const krokZakazky = async (o, now = NOW) => krok((await nactiZakazky(sql, { osloveniIds: [o] }))[0], now);
  /** Zapsaná zpráva: kolikátý pokus byl a jak dopadl. */
  const pokusy = async (o) => (await zpravy(o)).map((m) => [m.druh, m.klic, m.pokusu, m.chyba, m.odeslano_at !== null]);
  const posunZabor = (o, zpet) => sql`UPDATE pletarky_zpravy SET pokus_at = clock_timestamp() - ${zpet}::interval WHERE osloveni_id = ${o}`;

  /** Podstrčený odesílatel, push, štítek a log: co odešlo pletařce, co obsluze, co se stáhlo a co je v logu. `pred` běží místo odeslání. */
  function schranka({ pred = async () => {} } = {}) {
    const odeslane = [];
    const pushe = [];
    const stazene = [];
    const zapsano = [];
    const zapis = (uroven) => (...x) => zapsano.push([uroven, ...x]);
    return {
      odeslane, pushe, stazene, zapsano,
      volby: {
        now: NOW,
        posli: async (z) => {
          const parametry = zpravaPletarce(z);
          odeslane.push(parametry);
          await pred(parametry, odeslane.length);
          return { id: 'test' };
        },
        push: async (_sql, q, { body }) => { pushe.push([q.cislo, mezery(body)]); },
        stitek: async (cislo) => { stazene.push(cislo); return Buffer.from('%PDF'); },
        log: { info: zapis('info'), warn: zapis('warn'), error: zapis('error') },
        cekej: async () => {},
      },
    };
  }
  const zpracuj = (o, s, volby = {}, spojeni = sql) => zpracujZakazky(spojeni, { osloveniIds: [o], ...s.volby, ...volby });
  /** Zpracování pro souhlas, prodloužení a dohodu, které ho volají samy. */
  const sVolbami = (s) => (db, volby) => zpracujZakazky(db, { ...volby, ...s.volby });
  const zamekPoptavky = (p) => (tx) => tx`SELECT id FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
  const vypadek = async (e) => { throw new Error(`Resend error: adresa ${e.to} odmítnuta`); };
  const predmety = (s) => s.odeslane.map((e) => e.subject);

  /** Zrušení poptávky jako v routě detailu: stav, historie a oslovení v jedné transakci. */
  const zrusVTransakci = async (tx, p) => {
    const [{ stav }] = await tx`SELECT stav FROM poptavky WHERE id = ${p.id} FOR UPDATE`;
    await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${p.id}`;
    await zapisUdalost(tx, p.id, 'stav', 'Stav: zrušena', { z: stav, na: 'zrusena' }, obsluha);
    return zrusitOsloveni(tx, p.id, { uzivatelId: obsluha });
  };
  const zrus = (p) => sql.begin((tx) => zrusVTransakci(tx, p));

  /** V tom, co zůstane zapsané, není nic, podle čeho se dá někdo najít. */
  function bezOsob(co, pl, popis) {
    const t = JSON.stringify(co);
    for (const udaj of ['Drahomíra', 'Smyšlená', '608 000 111', pl.email, 'Nováková', ZAKAZNIK.email, '777 123 456']) assert.ok(!t.includes(udaj), `${popis}: obsahuje ${udaj}`);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 6, onnotice: () => {} });
    await eshop('b');
    await eshop('bezKroku', { kroky: false });
    await eshop('bezPodminek', { podminky: '' });
    await eshop('neuplna', { identita: false });
    const [u] = await sql`
      INSERT INTO users (email, password_hash, is_active, is_admin, first_name, last_name)
      VALUES (${`post-obsluha-${r}@pletarky-test.cz`}, 'x', TRUE, FALSE, 'Olga', 'Obsluhová') RETURNING id`;
    uzivatele.push(u.id);
    obsluha = u.id;
    const nejstarsi = await zadana({ poptavka: { created_at: new Date(0) } });
    zarazka = await drzet(zamekPoptavky(nejstarsi.p));
  });

  after(async () => {
    if (!sql) return;
    await zarazka?.konec();
    const zakazky = await sql`SELECT o.id, q.id AS poptavka_id FROM poptavky q LEFT JOIN poptavky_pletarky o ON o.poptavka_id = q.id WHERE q.shop_id = ANY(${shopIds})`;
    const objednavky = (await sql`SELECT id FROM shop_orders WHERE shop_id = ANY(${shopIds})`).map((x) => x.id);
    await sql`
      DELETE FROM notification_log
       WHERE event_type = 'pletarky_zakazka'
         AND split_part(event_key, ':', 2) = ANY(${zakazky.flatMap((x) => [String(x.id), x.poptavka_id])})`;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM poptavky WHERE shop_id = ANY(${shopIds})`;
    if (objednavky.length) {
      await sql`UPDATE accounting_invoices SET proforma_invoice_id = NULL WHERE order_id = ANY(${objednavky})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${objednavky})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${objednavky})`;
    }
    if (emaily.length) await sql`DELETE FROM crm_contacts WHERE LOWER(email) = ANY(${emaily})`;
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@pletarky-test.cz`}`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${shopIds})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shopIds})`;
    if (uzivatele.length) await sql`DELETE FROM users WHERE id = ANY(${uzivatele})`;
    await sql.end();
    await closeAll();
    await closeBrowser();
  });

  // ── Čtení ────────────────────────────────────────────────────

  test('nactiZakazky(): řádek je týž, nad kterým se výš zkoušejí pravidla', async () => {
    const { p, pl, o, n, order, cislo } = await zadana();
    const radky = await nactiZakazky(sql, { osloveniIds: [o] });
    assert.deepEqual(radky, [zakazka({
      poptavka_id: p.id, cislo: p.cislo, shop_id: shop.b.id, osloveni_id: o, pletarka_id: pl.id, nabidka_id: n, order_id: order, order_number: cislo,
      zadani: { ...SNIMEK.zadani, cislo: p.cislo }, contact_id: pl.contact_id,
    })]);
    const [bez] = await nactiZakazky(sql, { osloveniIds: [(await zadanaPotvrzena()).o] });
    assert.deepEqual([bez.prize, bez.doplneni, bez.predlohy], [null, null, null], 'co je ve snímku, se podruhé nečte');
    assert.deepEqual(bez.potvrzeni, SNIMEK);
  });

  test('nactiZakazky(): příze z nabídky bez práce, dopravy a slev; co se z ní nepozná, má nejdřív vidět obsluha', async () => {
    const prize = async (polozky) => (await nactiZakazky(sql, { osloveniIds: [(await zadana({ polozky })).o] }))[0].prize;
    assert.deepEqual(await prize([
      { sku: 'doprava', nazev: 'Zásilkovna', pocet: 1 }, { sku: ' VL-1 ', nazev: '  Merino\n šedá ', pocet: 6 }, PRACE,
      { sku: 'VL-2', nazev: 'Jehlice 4 mm', pocet: 1 }, { sku: 'SLEVA-REG', nazev: 'Sleva', pocet: 1 }, { sku: 'DOBIRKA', nazev: 'Dobírka', pocet: 1 },
    ]), { text: 'Merino šedá × 6\nJehlice 4 mm × 1', kontrola: false });
    assert.deepEqual(await prize([PRACE]), { text: '', kontrola: true }, 'nabídka bez příze');
    assert.deepEqual(await prize([]), { text: '', kontrola: true });
    assert.deepEqual(await prize([MERINO, { sku: ' ', nazev: 'Vlastní vlna', pocet: 2 }]),
      { text: 'Merino šedá 100 g × 6\nVlastní vlna × 2', kontrola: true }, 'řádek bez SKU zůstane vidět, ale potvrdí ho člověk');
    const sJmenem = await prize([{ sku: 'VL-1', nazev: 'Merino pro paní Nováková', pocet: 6 }]);
    assert.equal(sJmenem.kontrola, true);
    assert.ok(!sJmenem.text.includes('Nováková'), sJmenem.text);
  });

  test('nactiZakazky(): upřesnění, předlohy, štítek, balík a znění podmínek', async () => {
    const { p, pl, o, order } = await zadana({ podminky_verze: null, poptavka: { stav: 'poslat_zakaznikovi' } });
    const cizi = await osloveni(p, await pletarka(), { stav: 'nevybrana' });
    const dotaz = (data) => sql`INSERT INTO poptavky_otazky ${sql({ poptavka_id: p.id, ...data })}`;
    await dotaz({ osloveni_id: o, text: 'Jaký výstřih?', z_uctu: true, odpoved: 'Do véčka.', odpoved_at: kdy(-3) });
    await dotaz({ text: 'Délka rukávů', odpoved: '55 cm', odpoved_at: kdy(-4) });
    await dotaz({ osloveni_id: o, text: 'Zeptala se Jana Nováková, kdy to bude?', odpoved: 'V dubnu.', odpoved_at: kdy(-2) });
    await dotaz({ osloveni_id: o, text: 'Ještě bez odpovědi?', z_uctu: true });
    await dotaz({ osloveni_id: cizi, text: 'Dotaz jiné pletařky?', z_uctu: true, odpoved: 'Ano.', odpoved_at: kdy(-3) });
    const priloha = (data) => sql`INSERT INTO attachments ${sql({ path: `test-post-${r}-${++poradi}`, category: 'predloha', poptavka_id: p.id, ...data })}`;
    await priloha({ sha256: 'bb', sort_order: 2 });
    await priloha({ sha256: 'aa', sort_order: 1 });
    await priloha({ sha256: 'cc', sort_order: 0, category: 'jine' });
    await sql`INSERT INTO podani_baliku ${sql({ order_id: order, pokusu: 1, kod: 'chyba-webu', chyba: 'HTTP 502', posledni_pokus_at: NOW, zdroj: 'automat' })}`;

    const nacti = async () => (await nactiZakazky(sql, { osloveniIds: [o] }))[0];
    const z = await nacti();
    assert.deepEqual(z.doplneni.map((d) => [d.dotaz.replace(/Zeptala se .*…/, 'Zeptala se …'), d.odpoved]),
      [['Délka rukávů', '55 cm'], ['Jaký výstřih?', 'Do véčka.'], ['Zeptala se …, kdy to bude?', 'V dubnu.']],
      'společné a její zodpovězené od nejstaršího, jméno zákazníka ne');
    assert.deepEqual(z.predlohy, { pocet: 2, otisky: ['aa', 'bb'] });
    assert.equal(z.verze, ZNENI, 'bez znění u nabídky platí poslední odsouhlasené');
    assert.deepEqual([z.podani_kod, z.podani_chyba, z.podani_at], ['chyba-webu', 'HTTP 502', NOW]);
    assert.equal(z.prekazka_baliku, 'nezaplaceno', 'co balíku brání: hotovému kusu ne, že je objednávka bez zboží');
    await sql`UPDATE poptavky SET stav = 'objednana' WHERE id = ${p.id}`;
    assert.equal((await nacti()).prekazka_baliku, '', 'čte se jen u Poslat zákazníkovi');
    bezOsob(z, pl, 'řádek zakázky');

    const stitek = async (data) => (await sql`INSERT INTO pletarky_stitky ${sql({
      klic: crypto.randomUUID(), jmeno: 'X', prijmeni: 'Y', email: 'x@pletarky-test.cz', misto_id: '1', misto_nazev: 'Brno', hodnota: 100, hmotnost: 1, stav: 'vytvorena', packet_id: '1',
      poptavka_id: p.id, pletarka_id: pl.id, ...data,
    })} RETURNING id`)[0].id;
    const jina = await poptavka();
    await stitek({ poptavka_id: jina.id });
    await stitek({ poptavka_id: null });
    for (const stav of ['zrusena', 'zahozena']) await stitek({ stav });
    // [štítek pro ni, štítek k poptávce, ať je pro kohokoli]
    const stitky = async () => { const x = await nacti(); return [x.ma_stitek, x.stitek_poptavky]; };
    assert.deepEqual(await stitky(), [false, false], 'cizí, zrušený ani zahozený štítek přízi nenese');
    for (const stav of ['podava_se', 'vytvorena', 'nejista']) {
      const id = await stitek({ stav });
      assert.deepEqual(await stitky(), [true, true], stav);
      await sql`UPDATE pletarky_stitky SET pletarka_id = ${(await pletarka()).id} WHERE id = ${id}`;
      assert.deepEqual(await stitky(), [false, true], `${stav}, pro jinou pletařku`);
      await sql`DELETE FROM pletarky_stitky WHERE id = ${id}`;
    }
  });

  test('nactiZakazky(): koho vrátí podle oslovení, objednávky, poptávky a bez výběru', async () => {
    const a = await zadana();
    const zavrena = await zadana({ poptavka: { stav: 'hotova' } });
    const nabidla = await zadana({ stav: 'nabidla', rozhodnuto_at: null });
    const nezaplacena = await zadana({ stav: 'nabidla', rozhodnuto_at: null, nabidka: { zaplaceno_at: null } });
    const neNaMiru = await zadana({ stav: 'nabidla', rozhodnuto_at: null, nabidka: { na_miru: false } });
    const bezKroku = await zadana({ s: shop.bezKroku });
    const ids = async (dotaz) => (await nactiZakazky(sql, dotaz)).map((z) => [z.poptavka_id, z.osloveni_id]);
    const vse = [a, zavrena, nabidla, nezaplacena, neNaMiru, bezKroku];

    assert.deepEqual(await ids({ osloveniIds: vse.map((x) => x.o) }), [a, zavrena, nabidla, nezaplacena, neNaMiru].map((x) => [x.p.id, x.o]), 'v jakémkoli stavu, jen e-shopy s výrobními kroky');
    assert.deepEqual(await ids({ osloveniIds: [] }), [], 'nic není všechno');
    assert.deepEqual(await ids({ poptavkaIds: [] }), []);
    assert.deepEqual(await ids({ orderId: a.order }), [[a.p.id, a.o]]);
    assert.deepEqual(await ids({ orderId: bezKroku.order }), []);
    assert.deepEqual(await ids({ poptavkaIds: vse.map((x) => x.p.id) }), [[a.p.id, a.o], [zavrena.p.id, zavrena.o], [nabidla.p.id, null]],
      'vybraná, nebo zaplacená na míru bez vybrané');
    const vsechny = new Set((await ids()).map(([p]) => p));
    assert.deepEqual(vse.map((x) => vsechny.has(x.p.id)), [true, false, true, false, false, false], 'bez výběru jen otevřené');

    const [bez] = await nactiZakazky(sql, { orderId: nabidla.order });
    assert.deepEqual([bez.osloveni_id, bez.pletarka_id, bez.stav, bez.podminky, bez.zpravy, bez.prize, bez.predlohy], [null, null, null, null, [], null, null]);
    // Druhá schválená nabídka je novější zakázka téže poptávky.
    await sql`INSERT INTO nabidky ${sql({ id: `post-n2-${r}`, cislo: `N2-${r}`, poptavka_id: a.p.id, stav: 'odeslana' })}`;
    const [z] = await nactiZakazky(sql, { osloveniIds: [a.o] });
    assert.deepEqual([z.nabidka_id, z.nabidka_odeslana, z.nabidka_chybi], [a.n, true, null], 'bez záznamu o odeslání se nic netvrdí');
  });

  test('nactiZakazky(): co chybí v nabídce, kterou má zákazník, podle posledního odeslání', async () => {
    const p = await poptavka();
    const o = await osloveni(p, await pletarka());
    const chybi = async () => (await nactiZakazky(sql, { osloveniIds: [o] }))[0].nabidka_chybi;
    assert.equal(await chybi(), null, 'žádnou nemá');
    const id = `post-n3-${r}`;
    await sql`INSERT INTO nabidky ${sql({ id, cislo: `N3-${r}`, poptavka_id: p.id, stav: 'odeslana' })}`;
    const radekNabidky = (x) => sql`INSERT INTO nabidky_polozky ${sql({ nabidka_id: id, poradi: 0, ...x })}`;
    const odesli = (detail, pred = 0) => sql`
      INSERT INTO nabidky_udalosti (nabidka_id, druh, text, detail, created_at) VALUES (${id}, 'odeslana', 'Odesláno', ${sql.json(detail)}, NOW() - ${pred} * INTERVAL '1 minute')`;
    await radekNabidky(MERINO);
    await odesli({}, 5);
    assert.equal(await chybi(), 'prace', 'jen příze');
    await radekNabidky({ ...PRACE, sku: ' prace ' });
    assert.equal(await chybi(), 'pouceni', 'odešla dřív jako běžné zboží');
    assert.equal((await krokZakazky(o)).text, VETA_BEZ_POUCENI);
    await odesli({ na_miru: true });
    assert.equal(await chybi(), '');
  });

  // ── Zprávy právě jednou ──────────────────────────────────────

  test('po zaplacení odejde závazné potvrzení jednou a s ním se uloží snímek smlouvy, znění a historie', async () => {
    const { p, pl, o, cislo } = await zadana({ podminky_verze: null });
    const s = schranka();
    await zpracuj(o, s);
    const snimek = { ...SNIMEK, cislo: p.cislo, objednavka: cislo, zadani: { ...SNIMEK.zadani, cislo: p.cislo } };
    const [m, ...dalsi] = await zpravy(o);
    assert.equal(dalsi.length, 0);
    assert.deepEqual([m.druh, m.klic, m.pokusu, m.chyba], ['potvrzeni', '', 1, '']);
    assert.deepEqual(m.data, { ...snimek, odkaz: `${ODKAZ}/${o}`, ...O_VYPLATE });
    const x = await radek(o);
    assert.deepEqual(x.potvrzeni, snimek, 've smlouvě adresa účtu ani výplata není');
    assert.equal(x.potvrzeno_at.getTime(), m.odeslano_at.getTime());
    assert.equal(x.podminky_verze.toISOString().slice(0, 10), ZNENI, 'nabídka bez znění ho dostane');

    // E-mail je složený jen ze zapsaných dat a jde na adresu z profilu.
    const [e] = s.odeslane;
    const { brand } = await znackaProPletarky(shop.b.id);
    assert.deepEqual([e.to, e.subject, e.html], [pl.email, `Závazné potvrzení: Svetr (${p.cislo})`, SABLONY_ZPRAV.potvrzeni({ brand, ...m.data }).html]);
    const otisk = crypto.createHash('sha256').update(pl.email).digest('hex').slice(0, 12);
    assert.equal(e.idempotencyKey, `pletarka-zprava-${m.id}-${otisk}`);
    assert.deepEqual(await udalosti(p), [['Závazné potvrzení pletařce odesláno: 1 500 Kč za práci, termín 19. 4. 2026',
      { akce: 'potvrzeni', pletarka_ids: [pl.id], podminky: ZNENI, znovu: false }, null]]);

    await zpracuj(o, s);
    await zpracuj(o, s);
    assert.equal(s.odeslane.length, 1, 'podruhé už ne');
    assert.equal((await krokZakazky(o)).kod, 'poslat-prizi');
    assert.deepEqual(s.pushe, [[p.cislo, 'Pošlete přízi, ať dorazí do 20. 3. 2026. Přibalte štítek na výrobek.']]);
    bezOsob([s.zapsano, s.pushe, await udalosti(p), x.potvrzeni], pl, 'log, upozornění, historie a snímek');
  });

  test('s Peněženkou: potvrzení i číslo zásilky připomenou, kam odměnu poslat; poslané znovu už ne, když to mezitím vyplnila', async () => {
    const penezenka = `${ODKAZ}/penezenka`;
    await eshop('penezenka', { penezenka });
    const vyplnila = (pl) => sql`INSERT INTO pletarky_vyplatni_udaje ${sql({ pletarka_id: pl.id, jmeno: 'Marie Smyšlená', ulice: 'Vymyšlená 12', mesto: 'Tajnov', psc: '19876', narozeni: '1979-11-23', ucet: '2000145399/0800', iban: 'CZ7908000000002000145399' })}`;
    const s = schranka();
    const chce = () => s.odeslane.at(-1).html.includes(`href="${penezenka}"`);

    const { pl, o } = await zadana({ s: shop.penezenka });
    await zpracuj(o, s);
    assert.equal(chce(), true);
    const { potvrzeni } = await radek(o);
    assert.deepEqual(['doklad', 'udajeChybi', 'penezenka', 'odkaz'].filter((klic) => klic in potvrzeni), [], 'co platilo pro výplatu, do smlouvy nepatří');
    const znovu = () => potvrditRucne(sql, o, { ...s.volby, znovu: true, uzivatelId: obsluha });
    assert.equal((await znovu()).ok, true);
    assert.equal(chce(), true, 'ještě nevyplnila');
    await vyplnila(pl);
    assert.equal((await znovu()).ok, true);
    assert.equal(chce(), false);

    const kus = await sCislem({ s: shop.penezenka });
    await zpracuj(kus.o, s);
    assert.equal(chce(), true);
    await vyplnila(kus.pl);
    assert.deepEqual(await poslatCisloZnovu(sql, kus.o, s.volby), { ok: true });
    assert.equal(chce(), false);
  });

  test('znění u nabídky se potvrzením nemění, i když pletařka odsouhlasila novější', async () => {
    const { pl, o } = await zadana();
    await sql`INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, vlastnictvi, prohlaseni) VALUES (${pl.id}, ${NOVE_ZNENI}, ${kdy(-1)}, 'ucet', TRUE, TRUE)`;
    await zpracuj(o, schranka());
    const x = await radek(o);
    assert.deepEqual([x.podminky_verze.toISOString().slice(0, 10), x.potvrzeni.verze, x.potvrzeni.podminkyOdkaz], [ZNENI, ZNENI, `${PODMINKY}/${ZNENI}`]);

    const behem = await zadana({ podminky_verze: null });
    await zpracuj(behem.o, schranka({ pred: () => sql`UPDATE poptavky_pletarky SET podminky_verze = ${NOVE_ZNENI} WHERE id = ${behem.o}` }));
    const y = await radek(behem.o);
    assert.deepEqual([y.podminky_verze.toISOString().slice(0, 10), y.potvrzeni.verze], [NOVE_ZNENI, ZNENI], 'co je u nabídky zapsané, se nepřepíše');
  });

  test('po chybě odejde totéž se stejným klíčem, nejvýš třikrát; pak to jednou připomene obsluze', async () => {
    const { p, pl, o, n } = await zadana();
    const s = schranka({ pred: vypadek });
    await zpracuj(o, s);
    let [m] = await zpravy(o);
    assert.deepEqual([m.pokusu, m.odeslano_at], [1, null]);
    assert.match(m.chyba, /^Resend error: adresa .* odmítnuta$/);
    assert.equal((await radek(o)).potvrzeno_at, null, 'co neodešlo, neplatí');
    assert.equal((await krokZakazky(o)).text, `Nepodařilo se odeslat: ${m.chyba}`);
    bezOsob([m.chyba, s.zapsano], pl, 'chyba a log');

    // Nabídka se mezitím změnila, opakování pošle, co je zapsané.
    await sql`UPDATE nabidky_polozky SET nazev = 'Úplně jiná příze' WHERE nabidka_id = ${n} AND sku = ${MERINO.sku}`;
    await zpracuj(o, s, { now: new Date(NOW.getTime() + 5 * MINUTA) });
    await zpracuj(o, s, { now: new Date(NOW.getTime() + 10 * MINUTA) });
    assert.equal(s.odeslane.length, 3);
    assert.equal(new Set(s.odeslane.map((e) => JSON.stringify([e.to, e.subject, e.html, e.idempotencyKey]))).size, 1);
    assert.deepEqual(await pokusy(o), [['potvrzeni', '', 3, m.chyba, false]]);
    assert.deepEqual(s.pushe, []);

    await zpracuj(o, s);
    await zpracuj(o, s);
    assert.equal(s.odeslane.length, 3, 'počtvrté už samo ne');
    assert.deepEqual(s.pushe, [[p.cislo, 'Závazné potvrzení pletařce se nepodařilo odeslat. Pošlete ho znovu.']]);
    assert.deepEqual(await pripominky(`zakazka:${o}`), [[`potvrzeni:${m.id}`, 'Závazné potvrzení pletařce se nepodařilo odeslat. Pošlete ho znovu.']]);

    // Ručně: nová zpráva s tím, co platí teď, a s novým klíčem.
    const rucne = schranka();
    assert.deepEqual(await potvrditRucne(sql, o, { uzivatelId: obsluha, ...rucne.volby }), { ok: true, znovu: false, bezeZmeny: false });
    [m] = await zpravy(o);
    assert.equal(m.data.prize, 'Úplně jiná příze × 6');
    assert.notEqual(rucne.odeslane[0].idempotencyKey, s.odeslane[0].idempotencyKey);
    assert.deepEqual(await pokusy(o), [['potvrzeni', '', 1, '', true]]);
  });

  test('dva běhy naráz pošlou jeden e-mail', async () => {
    const { p, o } = await zadana();
    const s = schranka();
    await soubeh(sql, zamekPoptavky(p), [(spojeni) => zpracuj(o, s, {}, spojeni), (spojeni) => zpracuj(o, s, {}, spojeni)]);
    assert.equal(s.odeslane.length, 1);
    assert.deepEqual(await pokusy(o), [['potvrzeni', '', 1, '', true]]);
    assert.equal((await udalosti(p)).length, 1);
  });

  test('běh během odesílání nic neposílá; zábor propadne až po 10 minutách a pošle se zapsané', async () => {
    const { o } = await zadana();
    const druhy = schranka();
    const s = schranka({ pred: async (e, kolikaty) => { if (kolikaty === 1) await vypadek(e); await zpracuj(o, druhy); } });
    await zpracuj(o, s);
    await zpracuj(o, s);
    assert.deepEqual([s.odeslane.length, druhy.odeslane.length], [2, 0], 'ani během opakování po chybě');

    // Proces skončil uprostřed odesílání: zpráva je zabraná a nikdo neřekl, jak dopadla.
    const spadla = await zadana();
    const data = { ...SNIMEK, prize: 'Zapsaná příze × 1', odkaz: '' };
    await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, data, pokusu) VALUES (${spadla.o}, 'potvrzeni', ${sql.json(data)}, 1)`;
    await posunZabor(spadla.o, '9 minutes 50 seconds');
    const po = schranka();
    await zpracuj(spadla.o, po);
    assert.deepEqual(await potvrditRucne(sql, spadla.o, po.volby), { chyba: 'bezi' });
    assert.equal(po.odeslane.length, 0, 'pořád se může posílat');
    await posunZabor(spadla.o, '10 minutes 1 second');
    await zpracuj(spadla.o, po);
    assert.equal(po.odeslane.length, 1);
    assert.ok(po.odeslane[0].html.includes('Zapsaná příze × 1'));
    assert.equal((await radek(spadla.o)).potvrzeni.prize, 'Zapsaná příze × 1');
    assert.deepEqual(await pokusy(spadla.o), [['potvrzeni', '', 2, '', true]]);
  });

  test('ručně jde propadlé potvrzení nahradit; jiná zpráva, která se právě posílá, mu nebrání', async () => {
    const s = schranka();
    for (const [druh, zabor] of [['potvrzeni', '10 minutes 1 second'], ['zbyva', '1 second']]) {
      const { o } = await zadana();
      await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, data, pokusu) VALUES (${o}, ${druh}, '{}', 1)`;
      await posunZabor(o, zabor);
      assert.deepEqual(await potvrditRucne(sql, o, s.volby), { ok: true, znovu: false, bezeZmeny: false }, druh);
    }
    assert.equal(s.odeslane.length, 2);
  });

  test('odeslaná zpráva se podruhé nezabere, ani když u oslovení chybí potvrzení', async () => {
    const { o } = await zadana();
    await sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, data, pokusu, pokus_at, odeslano_at) VALUES (${o}, 'potvrzeni', ${sql.json(SNIMEK)}, 1, NOW() - INTERVAL '1 hour', NOW())`;
    const s = schranka();
    await zpracuj(o, s);
    assert.equal(s.odeslane.length, 0);
  });

  test('výsledek propadlého pokusu nepřepíše nový: pozdní chyba ho neuvolní, pozdní úspěch nic nezdvojí', async () => {
    for (const prvniProjde of [false, true]) {
      const { p, o } = await zadana();
      let pust;
      const brana = new Promise((res) => { pust = res; });
      let bezi;
      const druhyBezi = new Promise((res) => { bezi = res; });
      const druhy = schranka({ pred: async () => { bezi(); await brana; } });
      let druhyBeh;
      const prvni = schranka({
        pred: async () => {
          await posunZabor(o, '11 minutes');
          druhyBeh = zpracuj(o, druhy);
          await Promise.race([druhyBezi, druhyBeh]);
          if (!prvniProjde) throw new Error('výpadek');
        },
      });
      await zpracuj(o, prvni);
      assert.deepEqual(await pokusy(o), [['potvrzeni', '', 2, '', false]], 'druhý pokus pořád běží');
      const treti = schranka();
      await zpracuj(o, treti);
      assert.equal(treti.odeslane.length, 0);
      pust();
      await druhyBeh;
      assert.deepEqual([prvni, druhy].map((x) => x.odeslane.length), [1, 1]);
      assert.equal(prvni.odeslane[0].idempotencyKey, druhy.odeslane[0].idempotencyKey, 'podruhé pletařce nepřijde');
      assert.deepEqual(await pokusy(o), [['potvrzeni', '', 2, '', true]]);
      assert.equal((await udalosti(p)).length, 1);
    }
  });

  test('opravená adresa dostane nový klíč; bez adresy a bez identity e-shopu se řekne proč', async () => {
    const { pl, o } = await zadana();
    const s = schranka({ pred: async (e, kolikaty) => { if (kolikaty === 1) await vypadek(e); } });
    await zpracuj(o, s);
    const nova = `post-${r}-opravena@pletarky-test.cz`;
    emaily.push(nova);
    await sql`UPDATE crm_contacts SET email = ${nova} WHERE id = ${pl.contact_id}`;
    await zpracuj(o, s);
    const klice = s.odeslane.map((e) => e.idempotencyKey);
    assert.equal(s.odeslane[1].to, nova);
    assert.notEqual(klice[0], klice[1]);
    assert.equal(klice[0].replace(/-\w+$/, ''), klice[1].replace(/-\w+$/, ''), 'pořád táž zpráva');

    const bezAdresy = await zadana();
    await sql`UPDATE crm_contacts SET email = '' WHERE id = ${bezAdresy.pl.contact_id}`;
    const neuplna = await zadana({ s: shop.neuplna });
    for (const [z, chyba] of [[bezAdresy, 'pletařka nemá e-mail'], [neuplna, 'e-shop nemá vyplněnou identitu e-mailů']]) {
      const x = schranka();
      await zpracuj(z.o, x);
      assert.equal(x.odeslane.length, 0);
      assert.deepEqual(await pokusy(z.o), [['potvrzeni', '', 1, chyba, false]]);
    }
    await sql`UPDATE crm_contacts SET email = ${bezAdresy.pl.email} WHERE id = ${bezAdresy.pl.contact_id}`;
  });

  test('neodeslané potvrzení s jinou cenou nebo starší než den se složí znovu; vyčerpané už jen ručně', async () => {
    const { o } = await zadana();
    const s = schranka({ pred: vypadek });
    await zpracuj(o, s);
    const ids = [(await zpravy(o))[0].id];
    for (const [cena, termin] of [[1500, den(45)], [NOVA_CENA, den(45)]]) {
      await sql`UPDATE poptavky_pletarky SET cena_prace = ${cena}, termin = ${termin} WHERE id = ${o}`;
      await zpracuj(o, s);
      const [m, ...dalsi] = await zpravy(o);
      assert.deepEqual([dalsi.length, ids.includes(m.id), m.pokusu, m.data.cena, m.data.termin, m.data.prizeDo], [0, false, 1, cena, termin, den(10)]);
      ids.push(m.id);
    }
    const druha = { id: ids.at(-1) };

    await sql`UPDATE pletarky_zpravy SET created_at = NOW() - INTERVAL '23 hours 59 minutes' WHERE osloveni_id = ${o}`;
    await zpracuj(o, s, { now: kdy(1) });
    assert.deepEqual((await zpravy(o)).map((m) => [m.id, m.pokusu, m.data.prizeDo]), [[druha.id, 2, den(10)]], 'do dne totéž');
    await sql`UPDATE pletarky_zpravy SET created_at = NOW() - INTERVAL '24 hours 1 minute' WHERE osloveni_id = ${o}`;
    await zpracuj(o, s, { now: kdy(1) });
    const [treti] = await zpravy(o);
    assert.notEqual(treti.id, druha.id);
    assert.deepEqual([treti.pokusu, treti.data.prizeDo], [1, den(11)], 'den příze počítá od nového odeslání');

    await sql`UPDATE pletarky_zpravy SET pokusu = 3, created_at = NOW() - INTERVAL '3 days' WHERE osloveni_id = ${o}`;
    const potom = schranka();
    await zpracuj(o, potom, { now: kdy(4) });
    assert.equal(potom.odeslane.length, 0, 'po třetím neúspěchu ji už pošle jen obsluha');
    assert.equal((await zpravy(o))[0].id, treti.id);

    // Právě odesílané se neskládá znovu, ani když se nabídka změnila.
    await sql`UPDATE pletarky_zpravy SET pokusu = 1, chyba = '', pokus_at = clock_timestamp() WHERE osloveni_id = ${o}`;
    await sql`UPDATE poptavky_pletarky SET cena_prace = 1900 WHERE id = ${o}`;
    await zpracuj(o, potom, { now: kdy(4) });
    assert.deepEqual([(await zpravy(o))[0].id, potom.odeslane.length], [treti.id, 0]);
  });

  // ── Zrušení a storno ─────────────────────────────────────────

  test('potvrzení odeslané těsně před zrušením platí a obsluha to ví', async () => {
    for (const uzavri of [
      ({ p }) => zrus(p), ({ p }) => sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${p.id}`,
      ({ o }) => sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${o}`,
    ]) {
      const z = await zadana();
      const { p, o } = z;
      const s = schranka({ pred: () => uzavri(z) });
      await zpracuj(o, s);
      const x = await radek(o);
      assert.deepEqual([x.potvrzeni?.cena, x.potvrzeno_at !== null], [1500, true]);
      assert.deepEqual(s.pushe, [[p.cislo, 'Potvrzení odešlo těsně před zrušením, napište pletařce.']]);
      assert.equal((await udalosti(p)).filter(([t]) => t.startsWith('Závazné potvrzení')).length, 1);
    }
  });

  test('zrušení dřív než potvrzení: neodejde nic', async () => {
    const { p, o } = await zadana();
    const s = schranka();
    await soubeh(sql, (tx) => zrusVTransakci(tx, p), [(spojeni) => zpracuj(o, s, {}, spojeni)]);
    assert.deepEqual([s.odeslane, s.pushe, [...await zpravy(o)]], [[], [], []]);
    assert.equal((await radek(o)).potvrzeno_at, null);
  });

  test('zrušení jen u oslovení: běh na něj počká a rozhodne podle něj', async () => {
    const { o } = await zadana();
    const s = schranka();
    await soubeh(sql, (tx) => tx`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${o}`, [(spojeni) => zpracuj(o, s, {}, spojeni)]);
    assert.deepEqual([s.odeslane, s.pushe, [...await zpravy(o)]], [[], [], []]);
  });

  test('storno objednávky potvrzení zastaví, vzaté zpět ho pustí', async () => {
    const { p, o, order } = await zadana({ objednavka: { status: 'Stornována' } });
    const s = schranka();
    await zpracuj(o, s);
    assert.deepEqual([s.odeslane, [...await zpravy(o)]], [[], []]);
    assert.deepEqual(s.pushe, [[p.cislo, 'Objednávka je stornovaná. Zrušte i poptávku, jinak pletařka plete dál.']]);
    await sql`UPDATE shop_orders SET status = 'Přijata' WHERE id = ${order}`;
    await zpracuj(o, s);
    assert.equal(s.odeslane.length, 1);
    // Druhé storno už potvrzené zakázky: připomínka jednou za zakázku, krok platí pokaždé.
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ${order}`;
    await zpracuj(o, s);
    assert.deepEqual([(await krokZakazky(o)).kod, s.pushe.length], ['stornovana', 1]);
  });

  test('uzavřená poptávka s otevřenou objednávkou: krok má, ale nikomu nic neodejde a nepřipomene se', async () => {
    const zrusena = await zadanaPotvrzena();
    await zrus(zrusena.p);
    const hotova = await zadanaPotvrzena({ poptavka: { stav: 'hotova' }, predano_at: kdy(-20), doruceno_at: kdy(-18) });
    for (const [x, kod] of [[zrusena, 'objednavka-plati'], [hotova, 'objednavka-nevyrizena']]) {
      const [z] = await nactiZakazky(sql, { poptavkaIds: [x.p.id], iNezaplacene: true });
      assert.deepEqual([krok(z).kod, krok(z).text.includes(` ${x.cislo} `)], [kod, true]);
      const s = schranka();
      for (const dotaz of [{ orderId: x.order }, { osloveniIds: [x.o] }]) await zpracujZakazky(sql, { ...dotaz, ...s.volby });
      assert.deepEqual([s.odeslane, s.pushe, [...await zpravy(x.o)], await pripominky(x.o), await pripominky(x.p.id)], [[], [], [], [], []], kod);
    }
  });

  // ── Připomínky ───────────────────────────────────────────────

  test('připomínka obsluze jednou a jen od 8 do 20 h, zpráva pletařce kdykoli', async () => {
    const v = (cas) => ({ now: new Date(`2026-03-10T${cas}Z`) });
    const text = 'Objednávka je stornovaná. Zrušte i poptávku, jinak pletařka plete dál.';
    const { p, o } = await zadana({ objednavka: { status: 'Stornována' } });
    const s = schranka();
    for (const cas of ['06:59:59', '19:00:00', '02:00:00']) await zpracuj(o, s, v(cas));
    assert.deepEqual([s.pushe, await pripominky(`zakazka:${o}`)], [[], []], '7:59, 20:00 a 3:00 v Praze');
    await zpracuj(o, s, v('07:00:00'));
    await zpracuj(o, s, v('07:05:00'));
    assert.deepEqual(s.pushe, [[p.cislo, text]]);
    assert.deepEqual(await pripominky(`zakazka:${o}`), [['stornovana', text]]);

    const vecer = await zadana({ objednavka: { status: 'Stornována' } });
    await zpracuj(vecer.o, s, v('18:59:59'));
    assert.deepEqual(s.pushe.map(([cislo]) => cislo), [p.cislo, vecer.p.cislo]);

    const noc = await zadana();
    const vNoci = schranka();
    await zpracuj(noc.o, vNoci, v('02:00:00'));
    await zpracuj(noc.o, vNoci, v('02:05:00'));
    assert.deepEqual([vNoci.odeslane.length, vNoci.pushe.length], [1, 0]);
    await zpracuj(noc.o, vNoci, v('07:00:00'));
    assert.deepEqual([vNoci.odeslane.length, vNoci.pushe.length], [1, 1], 'ráno připomene přízi');

    // E-mail i připomínka k témuž: v noci odejde jen e-mail.
    const oboji = await zadana({ souhlas: null });
    const t = schranka();
    await zpracuj(oboji.o, t, v('02:00:00'));
    assert.deepEqual([t.odeslane.length, t.pushe, await pripominky(`zakazka:${oboji.o}`)], [1, [], []]);
    await zpracuj(oboji.o, t, v('07:00:00'));
    assert.deepEqual([t.odeslane.length, t.pushe.length], [1, 1]);
  });

  test('co nemá teď co poslat, na zámek nečeká', async () => {
    const plete = await zadanaPotvrzena({ poptavka: { stav: 'prize_odeslana' } });
    const azRano = await zadana({ objednavka: { status: 'Stornována' } });
    const bezSablony = await zadanaPotvrzena({ poptavka: { stav: 'poslat_zakaznikovi' }, objednavka: { tracking_number: CISLO_ZASILKY } });
    const { potvrzeni } = SABLONY_ZPRAV;
    for (const [z, volby] of [[plete, {}], [azRano, { now: new Date('2026-03-10T02:00:00Z') }], [bezSablony, { sablony: { potvrzeni } }]]) {
      const zamek = await drzet(zamekPoptavky(z.p));
      try {
        const beh = zpracuj(z.o, schranka(), volby).then(() => 'hotovo');
        assert.equal(await Promise.race([beh, new Promise((res) => { setTimeout(res, 3000, 'čeká na zámek'); })]), 'hotovo');
      } finally {
        await zamek.konec();
      }
    }
  });

  test('dva běhy naráz připomenou jednou', async () => {
    const { p, o } = await zadana({ objednavka: { status: 'Stornována' } });
    const s = schranka();
    await soubeh(sql, zamekPoptavky(p), [(spojeni) => zpracuj(o, s, {}, spojeni), (spojeni) => zpracuj(o, s, {}, spojeni)]);
    assert.equal(s.pushe.length, 1);
    assert.equal((await pripominky(`zakazka:${o}`)).length, 1);
  });

  test('zaplacená zakázka bez pletařky: připomínka u poptávky; vybraná během čekání ji nepotřebuje', async () => {
    const { p, o, order } = await zadana({ stav: 'nabidla', rozhodnuto_at: null });
    const s = schranka();
    const podleObjednavky = (spojeni = sql) => zpracujZakazky(spojeni, { orderId: order, ...s.volby });
    await soubeh(sql, async (tx) => {
      await zamekPoptavky(p)(tx);
      await tx`UPDATE poptavky_pletarky SET stav = 'vybrana', rozhodnuto_at = ${NOW} WHERE id = ${o}`;
    }, [podleObjednavky]);
    assert.deepEqual([s.odeslane, s.pushe], [[], []], 'co s ní, rozhodne další běh');
    await sql`UPDATE poptavky_pletarky SET stav = 'nabidla', rozhodnuto_at = NULL WHERE id = ${o}`;
    await podleObjednavky();
    await podleObjednavky();
    const text = 'Zakázka je zaplacená a nemá pletařku. Vyberte ji, a když není z koho, poptávku rozešlete.';
    assert.deepEqual([s.odeslane, s.pushe], [[], [[p.cislo, text]]]);
    assert.deepEqual(await pripominky(`poptavka:${p.id}`), [['bez-pletarky', text]]);
  });

  // ── Co potvrzení zdrží a co ho zase pustí ────────────────────

  test('chybí souhlas: „zbývá jedna věc“ a připomínka jednou, po souhlasu potvrzení odejde samo', async () => {
    const { p, pl, o } = await zadana({ souhlas: null, podminky_verze: null });
    const s = schranka();
    await zpracuj(o, s);
    await zpracuj(o, s);
    assert.deepEqual(predmety(s), [`Zákazník zaplatil, zbývá jedna věc: Svetr (${p.cislo})`]);
    assert.ok(s.odeslane[0].html.includes('jakmile odsouhlasíte'));
    assert.deepEqual(s.pushe, [[p.cislo, 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.']]);
    assert.equal((await radek(o)).potvrzeno_at, null, 'tahle zpráva smlouvu nezakládá');
    assert.deepEqual(await udalosti(p), []);

    const v = await ulozSouhlas(sql, { id: pl.id }, { verze: NOVE_ZNENI, podminky: true, vlastnictvi: true, prohlaseni: true }, { zdroj: 'ucet', now: NOW, zpracuj: sVolbami(s) });
    assert.equal(v.ok, true);
    await v.pozadi;
    assert.equal(predmety(s)[1], `Závazné potvrzení: Svetr (${p.cislo})`);
    const x = await radek(o);
    assert.deepEqual([x.podminky_verze.toISOString().slice(0, 10), x.potvrzeni.verze], [NOVE_ZNENI, NOVE_ZNENI]);
  });

  test('vybraná až v zaplacené zakázce „zbývá jedna věc“ nedostane, připomínku obsluha ano', async () => {
    const { p, o } = await zadana({ souhlas: null, rozhodnuto_at: kdy(0) });
    const s = schranka();
    await zpracuj(o, s);
    assert.deepEqual([s.odeslane, s.pushe.length, [...await zpravy(o)]], [[], 1, []]);
    assert.equal((await krokZakazky(o)).kod, 'souhlas', p.cislo);
  });

  test('prošlá nabídka: po prodloužení potvrzení odejde, po dalším vypršení se připomene znovu', async () => {
    const { p, pl, o } = await zadana({ plati_do: den(-1), rozhodnuto_at: kdy(-4) });
    const s = schranka();
    await zpracuj(o, s);
    assert.deepEqual(await pokusy(o), [['zbyva', `platnost:${den(-1)}`, 1, '', true]]);
    assert.deepEqual(s.pushe, [[p.cislo, 'Nabídka pletařky vypršela 9. 3. 2026. Ověřte, že platí dál.']]);
    // Další den vyprší znovu: nový den, nová zpráva i připomínka.
    await sql`UPDATE poptavky_pletarky SET plati_do = ${den(0)} WHERE id = ${o}`;
    await zpracuj(o, s, { now: kdy(1) });
    assert.deepEqual((await pokusy(o)).map(([, klic]) => klic), [`platnost:${den(-1)}`, `platnost:${den(0)}`]);
    assert.equal(s.pushe.length, 2);

    const v = await prodlouzitNabidku(sql, { osloveniId: o, pletarkaId: pl.id, now: NOW, zpracuj: sVolbami(s) });
    assert.deepEqual([v.ok, v.platiDo], [true, den(30)]);
    await v.pozadi;
    assert.equal(predmety(s).at(-1), `Závazné potvrzení: Svetr (${p.cislo})`);
  });

  test('termín nevychází: po domluvě nového odejde potvrzení s ním; během odesílání se dohoda nezapíše', async () => {
    const { p, o } = await zadana({ termin: den(16) });
    let behem = null;
    const dohodni = (cena, zpracujPotom) => zapsatDohodu(sql, { osloveniId: o, cena, termin: den(50), uzivatelId: obsluha, now: NOW, zpracuj: zpracujPotom });
    const s = schranka({ pred: async () => { behem = [await dohodni(1900, async () => {}), await potvrditRucne(sql, o, { now: NOW })]; } });
    await zpracuj(o, s);
    assert.deepEqual([s.odeslane, s.pushe], [[], [[p.cislo, 'Termín 26. 3. 2026 nevychází, příze dorazí až 20. 3. 2026. Domluvte nový a zapište ho.']]]);
    assert.equal((await dohodni(NOVA_CENA, sVolbami(s))).ok, true);
    assert.equal(s.odeslane.length, 1);
    assert.deepEqual(behem, [{ chyba: 'bezi' }, { chyba: 'bezi' }]);
    const { potvrzeni } = await radek(o);
    assert.deepEqual([potvrzeni.cena, potvrzeni.termin], [NOVA_CENA, den(50)]);
  });

  test('bez adresy podmínek a s příplatkem, co se nepozná, potvrzení neodejde a obsluha ví proč', async () => {
    const bezPodminek = await zadana({ s: shop.bezPodminek, souhlas: null });
    const s = schranka();
    await zpracuj(bezPodminek.o, s);
    assert.deepEqual([s.odeslane, s.pushe], [[], [[bezPodminek.p.cislo, 'V nastavení e-shopu chybí odkaz na podmínky spolupráce. Bez něj závazné potvrzení neodejde.']]]);
    const vlastni = await zadana({ polozky: [MERINO, { sku: '', nazev: 'Vlastní vlna', pocet: 1 }] });
    const t = schranka();
    await zpracuj(vlastni.o, t);
    assert.deepEqual([t.odeslane, t.pushe], [[], [[vlastni.p.cislo, 'Zkontrolujte, jakou přízi pletařce potvrdíme.']]]);
  });

  test('zakázka rozjetá před zavedením potvrzení: samo neodejde nic, ručně ano', async () => {
    for (const data of [{ potvrdit_samo: false }, { poptavka: { stav: 'prize_odeslana' } }]) {
      const { p, pl, o } = await zadana(data);
      const s = schranka();
      await zpracuj(o, s);
      assert.deepEqual([s.odeslane, s.pushe, [...await zpravy(o)]], [[], [], []]);
      assert.deepEqual(await potvrditRucne(sql, o, { poptavkaId: p.id, uzivatelId: obsluha, ...s.volby }), { ok: true, znovu: false, bezeZmeny: false });
      assert.deepEqual([predmety(s), (await radek(o)).potvrzeni.kdo], [[`Závazné potvrzení: Svetr (${p.cislo})`], obsluha]);
      assert.deepEqual((await udalosti(p)).map(([, detail, kdo]) => [detail.pletarka_ids, kdo]), [[[pl.id], obsluha]]);
    }
  });

  test('druh bez šablony se nezapisuje ani nezabírá', async () => {
    const { o } = await sCislem();
    const { potvrzeni } = SABLONY_ZPRAV;
    const bez = schranka();
    await zpracuj(o, bez, { sablony: { potvrzeni } });
    assert.deepEqual([bez.odeslane, [...await zpravy(o)], (await krokZakazky(o)).zprava.druh], [[], [], 'kod']);
    const sPripominkou = await zadana({ souhlas: null });
    await zpracuj(sPripominkou.o, bez, { sablony: { potvrzeni } });
    assert.deepEqual([bez.odeslane, bez.pushe.length, [...await zpravy(sPripominkou.o)]], [[], 1, []], 'ani když ji čeká připomínka');
  });

  test('chyba jedné zakázky ostatní nezastaví; mezi e-maily je pauza', async () => {
    const storno = { objednavka: { status: 'Stornována' } };
    const [jenPripominka, a, b, c] = [await zadana(storno), await zadana(storno), await zadana(), await zadana()];
    const s = schranka();
    const pauzy = [];
    await zpracujZakazky(sql, {
      ...s.volby, osloveniIds: [jenPripominka.o, a.o, b.o, c.o], cekej: async (ms) => { pauzy.push(ms); },
      push: async (...x) => { if (x[1].cislo === a.p.cislo) throw new Error(`push ${a.pl.email}`); await s.volby.push(...x); },
    });
    assert.deepEqual(s.odeslane.map((e) => e.to), [b.pl.email, c.pl.email]);
    assert.deepEqual(s.pushe.map(([cislo]) => cislo), [jenPripominka.p.cislo]);
    assert.deepEqual(pauzy, [ODSTUP_MS], 'jen mezi nimi');
    const chyby = s.zapsano.filter(([uroven]) => uroven === 'error');
    assert.deepEqual(chyby.map(([, x]) => [x.poptavka, x.osloveni]), [[a.p.id, a.o]]);
    bezOsob(chyby, a.pl, 'chyba v logu');
  });

  // ── Číslo zásilky ────────────────────────────────────────────

  test('číslo zásilky odejde jednou i s podacím štítkem, stahuje se až při odesílání a nic přitom nedrží', async () => {
    const { p, pl, o } = await sCislem();
    const s = schranka();
    const stitek = async (cislo) => {
      s.stazene.push(cislo);
      // Zásilkovna odpovídá dlouho: poptávka, oslovení ani zpráva na ni nesmí čekat zamčené.
      await sql`
        SELECT 1 FROM poptavky q JOIN poptavky_pletarky x ON x.poptavka_id = q.id JOIN pletarky_zpravy m ON m.osloveni_id = x.id
         WHERE x.id = ${o} FOR UPDATE NOWAIT`;
      return Buffer.from('%PDF podací štítek');
    };
    await zpracuj(o, s, { stitek });
    await zpracuj(o, s, { stitek });
    assert.deepEqual(await pokusy(o), [['kod', CISLO_ZASILKY, 1, '', true]]);
    assert.deepEqual([s.odeslane.length, s.stazene], [1, [CISLO_ZASILKY]]);
    const [e] = s.odeslane;
    const [m] = await zpravy(o);
    const { brand } = await znackaProPletarky(shop.b.id);
    assert.deepEqual([e.to, e.subject, e.html], [pl.email, `Kus můžete poslat: Svetr (${p.cislo})`, SABLONY_ZPRAV.kod({ brand, ...m.data }).html]);
    assert.deepEqual(e.attachments, [{ filename: `stitek-${CISLO_ZASILKY}.pdf`, content: Buffer.from('%PDF podací štítek').toString('base64') }]);
    assert.equal((await krokZakazky(o)).kod, 'podani');
    assert.deepEqual([s.pushe, await udalosti(p)], [[], []]);
    bezOsob([m.data, e.html, e.subject, s.zapsano], pl, 'zpráva, e-mail a log');
  });

  test('štítek se nestáhne: e-mail bez něj neodejde, každý pokus má vlastní klíč a po třetím ví obsluha', async () => {
    const { p, o } = await sCislem();
    const s = schranka();
    const nejde = async () => { throw new Error('Packeta API vrátilo HTTP 503'); };
    const duvod = 'podací štítek se nepodařilo stáhnout (Packeta API vrátilo HTTP 503)';
    await zpracuj(o, s, { stitek: nejde });
    assert.equal((await krokZakazky(o)).text, `Číslo zásilky se zatím nepodařilo poslat: ${duvod}`);
    for (let i = 0; i < 3; i++) await zpracuj(o, s, { stitek: nejde });
    assert.deepEqual([s.odeslane, await pokusy(o)], [[], [['kod', CISLO_ZASILKY, 3, duvod, false]]]);
    assert.deepEqual(s.pushe, [[p.cislo, 'Číslo zásilky se pletařce nepodařilo poslat. Pošlete ho znovu, nebo jí ho napište sami.']]);

    // PDF může být pokaždé trochu jiné a pošta by stejný klíč s jiným obsahem odmítla.
    const jiny = await sCislem();
    const t = schranka({ pred: async (e, kolikaty) => { if (kolikaty === 1) await vypadek(e); } });
    for (let i = 0; i < 3; i++) await zpracuj(jiny.o, t);
    assert.deepEqual(t.odeslane.map((e) => /-(\d+)$/.exec(e.idempotencyKey)?.[1]), ['1', '2']);
    assert.equal(new Set(t.odeslane.map((e) => e.idempotencyKey.replace(/\d+$/, ''))).size, 1, 'pořád táž zpráva');
  });

  test('štítek jen u balíku objednávky a jen když ho e-shop v e-mailu chce', async () => {
    const s = schranka();
    const rucni = await sCislem({ nabidka: { na_miru: false }, zasilka_cislo: 'Z5555555555' });
    await zpracuj(rucni.o, s);
    assert.deepEqual(await pokusy(rucni.o), [['kod', 'Z5555555555', 1, '', true]], 'číslo zapsané obsluhou, ne to z objednávky');
    await sql`UPDATE shop_poptavky SET stitek_v_emailu = FALSE WHERE shop_id = ${shop.b.id}`;
    try {
      await zpracuj((await sCislem()).o, s);
    } finally {
      await sql`UPDATE shop_poptavky SET stitek_v_emailu = TRUE WHERE shop_id = ${shop.b.id}`;
    }
    assert.deepEqual([s.odeslane.map((e) => e.attachments), s.stazene], [[undefined, undefined], []]);
    assert.ok(s.odeslane.every((e) => !e.html.includes('příloze')));
  });

  test('nové číslo zásilky je nový e-mail a řekne, že staré neplatí; zrušené ani převzaté číslo neodejde', async () => {
    const { o, order } = await sCislem();
    const s = schranka();
    await zpracuj(o, s);
    await sql`UPDATE shop_orders SET packet_status = 'cancelled' WHERE id = ${order}`;
    await zpracuj(o, s);
    assert.equal(s.odeslane.length, 1, 'zrušenou zásilku nikdo nepodá');
    await sql`UPDATE shop_orders SET tracking_number = 'Z5555555555', packet_status = '' WHERE id = ${order}`;
    await zpracuj(o, s);
    assert.deepEqual(await pokusy(o), [['kod', CISLO_ZASILKY, 1, '', true], ['kod', 'Z5555555555', 1, '', true]]);
    assert.deepEqual(s.odeslane.map((e) => e.html.includes('už nepoužívejte')), [false, true]);

    // Číslo z doby před upletením, balík pod ním už dopravce má.
    const stara = await sCislem({ objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'arrived' } });
    const t = schranka();
    await zpracuj(stara.o, t);
    assert.deepEqual([t.odeslane, [...await zpravy(stara.o)]], [[], []]);
  });

  test('číslo zásilky, které se mezitím změnilo, se podruhé neposílá: dřívější zpráva s chybou zůstane stát', async () => {
    const { o, order } = await sCislem();
    const s = schranka({ pred: async (e, kolikaty) => { if (kolikaty === 1) await vypadek(e); } });
    await zpracuj(o, s);
    await sql`UPDATE shop_orders SET tracking_number = 'Z5555555555' WHERE id = ${order}`;
    for (let i = 0; i < 2; i++) await zpracuj(o, s);
    assert.deepEqual((await pokusy(o)).map(([, klic, pokusu, , odeslano]) => [klic, pokusu, odeslano]), [[CISLO_ZASILKY, 1, false], ['Z5555555555', 1, true]]);
    assert.equal(s.odeslane.length, 2);
    assert.ok(!s.odeslane[1].html.includes('nepoužívejte'), 'to staré jí nepřišlo');
  });

  test('poslat číslo znovu: týž řádek, nový klíč, dnešní údaje; neúspěch nic nezapomene', async () => {
    const { p, pl, o } = await sCislem();
    const s = schranka();
    const znovu = (x = s) => poslatCisloZnovu(sql, o, { poptavkaId: p.id, ...x.volby });
    await zpracuj(o, s);
    const [prvni] = await zpravy(o);
    await sql`UPDATE pletarky SET ico = '12345678' WHERE id = ${pl.id}`;
    assert.deepEqual(await znovu(), { ok: true });
    const [druha, ...dalsi] = await zpravy(o);
    assert.deepEqual([dalsi.length, druha.id, druha.pokusu, druha.chyba, druha.odeslano_at > prvni.odeslano_at], [0, prvni.id, 2, '', true]);
    assert.deepEqual(s.odeslane.map((e) => /-(\d+)$/.exec(e.idempotencyKey)?.[1]), ['1', '2'], 'pod stejným klíčem by e-mail podruhé neodešel');
    assert.deepEqual(s.odeslane.map((e) => e.html.includes('Fakturu nám prosím pošlete')), [false, true], 'IČO mezitím doplnila');
    assert.deepEqual(s.odeslane.map((e) => e.attachments.length), [1, 1]);

    const v = await znovu(schranka({ pred: vypadek }));
    assert.equal(v.chyba, 'email');
    assert.match(v.text, /^Resend error/);
    bezOsob(v, pl, 'text chyby');
    const [potom] = await zpravy(o);
    assert.deepEqual([potom.odeslano_at, potom.pokusu, (await krokZakazky(o)).kod], [druha.odeslano_at, 3, 'podani'], 'že ho už má, platí dál');
    // Samo se po neúspěšném „znovu“ neposílá nic, číslo už dostala.
    await zpracuj(o, s);
    assert.equal(s.odeslane.length, 2);
    assert.deepEqual(await znovu(), { ok: true });
    assert.equal((await zpravy(o)).length, 1);
  });

  test('poslat číslo znovu: po třetím neúspěchu, po nejistém výsledku a dřív, než ho poslal plánovač', async () => {
    const NEJISTA = async () => { throw Object.assign(new Error('x'), { resendName: 'application_error', statusCode: null }); };
    for (const pred of [vypadek, NEJISTA]) {
      const { p, o } = await sCislem();
      const spatne = schranka({ pred });
      for (let i = 0; i < 4; i++) await zpracuj(o, spatne);
      assert.equal(spatne.odeslane.length, 3);
      const s = schranka();
      assert.deepEqual(await poslatCisloZnovu(sql, o, { poptavkaId: p.id, ...s.volby }), { ok: true });
      assert.deepEqual(await pokusy(o), [['kod', CISLO_ZASILKY, 4, '', true]]);
      assert.ok(!s.odeslane[0].html.includes('nepoužívejte'), 'pořád táž zásilka');
    }
    const { p, o } = await sCislem();
    assert.deepEqual(await poslatCisloZnovu(sql, o, { poptavkaId: p.id, ...schranka().volby }), { ok: true });
    assert.deepEqual(await pokusy(o), [['kod', CISLO_ZASILKY, 1, '', true]]);
  });

  test('poslat číslo znovu: během odesílání ani dvojklikem ne; jindy, než ho pletařka potřebuje, taky ne', async () => {
    const { p, o } = await sCislem();
    const s = schranka();
    const znovu = (x, spojeni = sql) => poslatCisloZnovu(spojeni, o, { poptavkaId: p.id, ...x.volby });
    let behem = null;
    await zpracuj(o, schranka({ pred: async () => { behem = await znovu(s); } }));
    assert.deepEqual([behem, s.odeslane], [{ chyba: 'bezi' }, []]);
    // Podruhé poslané: ani další běh, ani druhé klepnutí mezitím nic nepošle.
    let pust;
    const brana = new Promise((res) => { pust = res; });
    const pomalu = schranka({ pred: (_e, kolikaty) => (kolikaty === 1 ? brana : null) });
    const vysledky = await soubeh(sql, zamekPoptavky(p), [
      (spojeni) => znovu(pomalu, spojeni),
      (spojeni) => znovu(pomalu, spojeni).then(async (v) => { await zpracuj(o, s, {}, spojeni); return v; }).finally(pust),
    ]);
    assert.deepEqual([vysledky, pomalu.odeslane.length, s.odeslane.length], [[{ ok: true }, { chyba: 'bezi' }], 1, 0]);

    const jina = await sCislem();
    const plete = await zadanaPotvrzena({ poptavka: { stav: 'prize_odeslana' }, objednavka: { tracking_number: CISLO_ZASILKY } });
    const pryc = await sCislem({ objednavka: { tracking_number: CISLO_ZASILKY, packet_status: 'arrived' } });
    const zrusena = await sCislem({ poptavka: { stav: 'zrusena' }, stav: 'zrusena' });
    const bezCisla = await sCislem({ objednavka: {} });
    for (const [z, chyba] of [[plete, 'konflikt'], [pryc, 'konflikt'], [zrusena, 'konflikt'], [bezCisla, 'konflikt']]) {
      assert.deepEqual(await poslatCisloZnovu(sql, z.o, { poptavkaId: z.p.id, ...s.volby }), { chyba });
    }
    for (const id of [null, 'x', '0', 999_999_999]) assert.deepEqual(await poslatCisloZnovu(sql, id, s.volby), { chyba: 'nenalezeno' }, String(id));
    assert.deepEqual(await poslatCisloZnovu(sql, o, { poptavkaId: jina.p.id, ...s.volby }), { chyba: 'nenalezeno' }, 'karta jiné poptávky');
    assert.equal(s.odeslane.length, 0);
  });

  // ── Potvrzení ručně ──────────────────────────────────────────

  test('ručně: čemu nejde pomoct ani ručně, řekne proč a nic nepošle', async () => {
    const s = schranka();
    const rucne = (id, data = {}) => potvrditRucne(sql, id, { ...s.volby, ...data });
    const { p, o } = await zadana();
    const jina = await zadana({ poptavka: { stav: 'zrusena' }, stav: 'zrusena' });
    for (const id of [null, 'x', '0', 999_999_999, (await zadana({ s: shop.bezKroku })).o]) assert.deepEqual(await rucne(id), { chyba: 'nenalezeno' }, String(id));
    assert.deepEqual(await rucne(o, { poptavkaId: jina.p.id }), { chyba: 'nenalezeno' }, 'karta jiné poptávky');
    assert.deepEqual(await rucne(jina.o), { chyba: 'konflikt', duvod: 'uzavrena' });
    assert.deepEqual(await rucne((await zadana({ stav: 'nabidla' })).o), { chyba: 'konflikt', duvod: 'stav' });

    for (const [duvod, data, text] of [
      ['stornovana', { objednavka: { status: 'Stornována' } }, 'Objednávka je stornovaná. Zrušte i poptávku, jinak pletařka plete dál.'],
      ['nabidka', { nabidka: { stav: 'odeslana', shop_order_id: null, zaplaceno_at: null } }, 'Nabídku má zákazník, čekáme na schválení.'],
      ['ceka-zaplaceni', { nabidka: { zaplaceno_at: null } }, 'Čekáme na platbu. Závazné potvrzení potom odejde samo.'],
      ['ceka-zaplaceni', { potvrdit_samo: false, nabidka: { zaplaceno_at: null } }, 'Čekáme na platbu.'],
      ['nastaveni', { s: shop.bezPodminek }, 'V nastavení e-shopu chybí odkaz na podmínky spolupráce. Bez něj závazné potvrzení neodejde.'],
      ['souhlas', { souhlas: null }, 'Zákazník zaplatil, chybí ale souhlas pletařky s podmínkami.'],
      ['platnost', { plati_do: den(-1) }, 'Nabídka pletařky vypršela 9. 3. 2026. Ověřte, že platí dál.'],
    ]) {
      const z = await zadana(data);
      assert.deepEqual(await rucne(z.o, { terminOveren: true, dobirka: true, prize: 'Merino × 6' }), { chyba: 'prekazka', duvod, text }, duvod);
      assert.equal((await zpravy(z.o)).length, 0, duvod);
    }
    assert.deepEqual([s.odeslane, [...await zpravy(o)]], [[], []], p.cislo);
  });

  test('ručně jde přesně to, co karta nabídne: předvyplněný formulář projde a bez zaškrtnutí ne', async () => {
    for (const [popis, data, nabidnout] of [
      ['nic nebrání', {}, true],
      ['těsný termín', { termin: den(16) }, true],
      ['termín dřív, než příze obvykle dorazí', { termin: den(3) }, true],
      ['termín dnes', { termin: den(0) }, true],
      ['uběhlý termín', { termin: den(-1) }, false],
      ['bez termínu', { termin: null }, false],
      ['bez ceny', { cena_prace: null }, false],
      ['prošlá nabídka', { plati_do: den(-1) }, false],
      ['bez souhlasu', { souhlas: null }, false],
      ['nezaplaceno', { nabidka: { zaplaceno_at: null } }, false],
      ['dobírka', { nabidka: { zaplaceno_at: null }, objednavka: { payment_method: 'Dobírka' } }, true],
      ['stornovaná', { objednavka: { status: 'Stornována' } }, false],
      ['nespolupracuje', { profil: { stav: 'nespolupracuje' } }, true],
      ['rozjetá', { potvrdit_samo: false, poptavka: { stav: 'prize_odeslana' } }, true],
      ['příze se z nabídky nepozná', { polozky: [PRACE, { sku: '', nazev: 'Vlastní vlna', pocet: 2 }] }, true],
      ['e-shop bez odkazu na podmínky', { s: shop.bezPodminek }, false],
      ['uzavřená poptávka', { poptavka: { stav: 'hotova' } }, false],
    ]) {
      const { o } = await zadana(data);
      const [z] = await nactiZakazky(sql, { osloveniIds: [o] });
      const f = podkladyPotvrzeni(z, { now: NOW });
      assert.equal(f !== null, nabidnout, popis);
      const s = schranka();
      const posli = (pole) => potvrditRucne(sql, o, { ...s.volby, uzivatelId: obsluha, ...pole });
      // Všechno, co formulář umí poslat.
      const plny = { prize: f?.prizeKontrola ? 'Merino × 6' : f?.prize ?? 'Merino × 6', prizeDo: f?.prizeDo ?? DNES, terminOveren: true, dobirka: true };
      if (!f) {
        assert.ok(['prekazka', 'konflikt', 'termin'].includes((await posli(plny)).chyba), popis);
        assert.equal(s.odeslane.length, 0, popis);
        continue;
      }
      if (f.terminTesny) assert.deepEqual(await posli({ ...plny, terminOveren: false }), { chyba: 'termin-tesny' }, popis);
      if (f.dobirka) assert.deepEqual(await posli({ ...plny, dobirka: false }), { chyba: 'dobirka' }, popis);
      assert.deepEqual(await posli({ ...plny, terminOveren: f.terminTesny, dobirka: f.dobirka }), { ok: true, znovu: false, bezeZmeny: false }, popis);
      assert.equal((await radek(o)).potvrzeni.prizeDo, f.prizeDo, popis);
      assert.equal(podkladyPotvrzeni((await nactiZakazky(sql, { osloveniIds: [o] }))[0], { now: NOW }), null, `${popis}: podruhé už ne`);
    }
  });

  test('ručně: těsný termín, dřívější příze, dobírka a pletařka, která přestala spolupracovat', async () => {
    const s = schranka();
    const rucne = (id, data = {}) => potvrditRucne(sql, id, { ...s.volby, uzivatelId: obsluha, ...data });
    const OK = { ok: true, znovu: false, bezeZmeny: false };

    const tesny = await zadana({ termin: den(16) });
    assert.deepEqual(await rucne(tesny.o), { chyba: 'termin-tesny' });
    assert.deepEqual(await rucne(tesny.o, { terminOveren: 'ano' }), { chyba: 'termin-tesny' }, 'políčko musí být opravdu zaškrtnuté');
    assert.deepEqual(await rucne(tesny.o, { terminOveren: true }), OK);
    assert.equal((await radek(tesny.o)).potvrzeni.prizeDo, den(10));
    const drive = await zadana({ termin: den(16) });
    assert.deepEqual(await rucne(drive.o, { prizeDo: den(9) }), OK, 'přízi pošleme dřív, na pletení zbude 7 dnů');
    assert.equal((await radek(drive.o)).potvrzeni.prizeDo, den(9));

    for (const termin of [den(9), null]) {
      const { o } = await zadana({ termin });
      assert.deepEqual(await rucne(o, { terminOveren: true }), { chyba: 'termin' }, 'příze by přišla až po termínu, nebo termín není');
    }
    const naPosledni = await zadana({ termin: den(10) });
    assert.deepEqual(await rucne(naPosledni.o, { terminOveren: true }), OK, 'příze v den termínu ještě projde');
    assert.deepEqual(await rucne((await zadana({ cena_prace: null })).o, { terminOveren: true }), { chyba: 'termin' });

    const { o } = await zadana();
    for (const prizeDo of [den(-1), den(11), '2026-02-30', 'zítra']) assert.deepEqual(await rucne(o, { prizeDo }), { chyba: 'neplatna-data', chyby: { prizeDo: 'neplatne' } }, prizeDo);
    assert.deepEqual(await rucne(o, { prizeDo: den(0) }), OK);

    const dobirka = await zadana({ nabidka: { zaplaceno_at: null }, objednavka: { payment_method: 'Dobírka' } });
    assert.deepEqual(await rucne(dobirka.o), { chyba: 'dobirka' });
    assert.deepEqual(await rucne(dobirka.o, { dobirka: 'ano' }), { chyba: 'dobirka' });
    assert.deepEqual(await rucne(dobirka.o, { dobirka: true }), OK);

    const byvala = await zadana();
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${byvala.pl.id}`;
    await zpracuj(byvala.o, s);
    assert.equal((await radek(byvala.o)).potvrzeno_at, null, 'sama ne');
    assert.deepEqual(await rucne(byvala.o), OK);
  });

  test('ručně: příze napsaná obsluhou projde stejnou kontrolou jako odpověď na dotaz', async () => {
    const s = schranka();
    const { o } = await zadana({ polozky: [PRACE, { sku: '', nazev: 'Vlastní vlna', pocet: 2 }] });
    const rucne = (data = {}, id = o) => potvrditRucne(sql, id, { ...s.volby, uzivatelId: obsluha, ...data });
    assert.deepEqual(await rucne(), { chyba: 'prize' }, 'z nabídky ji nejde poznat');
    for (const prize of ['', '  \n ']) assert.deepEqual(await rucne({ prize }), { chyba: 'prize' });
    assert.deepEqual(await rucne({ prize: 'x'.repeat(MAX_PRIZE + 1) }), { chyba: 'neplatna-data', chyby: { prize: 'dlouhe' } });
    assert.deepEqual(await rucne({ prize: 12 }), { chyba: 'neplatna-data', chyby: { prize: 'neplatne' } });
    for (const prize of [`Merino, dotazy na ${ZAKAZNIK.email}`, 'Merino, volat 777 123 456']) {
      assert.deepEqual(await rucne({ prize, potvrzeno: true }), { chyba: 'kontakt', pole: ['prize'] }, 'kontakt zákazníka neprojde nikdy');
    }
    const nalez = await rucne({ prize: 'Merino pro Janu Nováková × 2' });
    assert.equal(nalez.chyba, 'zkontrolujte');
    assert.ok(nalez.nalezy.length > 0 && typeof nalez.navrh === 'object', JSON.stringify(nalez));
    assert.deepEqual([s.odeslane, [...await zpravy(o)]], [[], []]);

    assert.equal((await rucne({ prize: ' Merino šedá × 6\nVlastní vlna × 2 ' })).ok, true);
    assert.equal((await radek(o)).potvrzeni.prize, 'Merino šedá × 6\nVlastní vlna × 2');
    const druha = await zadana();
    assert.deepEqual(await rucne({ prize: '' }, druha.o), { chyba: 'prize' }, 'pole, které obsluha smazala, se samo nedoplní');
    assert.equal((await rucne({ prize: 'Merino pro Janu Nováková × 2', potvrzeno: true }, druha.o)).ok, true, 'nález obsluha viděla');
    // Co je v nabídce, zákazník sám schválil: nedotčený předvyplněný text se neptá, přepsaný ano.
    const treti = await zadana({ polozky: [{ sku: 'VL-1', nazev: 'Merino z vlna-test.cz', pocet: 6 }] });
    assert.equal((await rucne({ prize: 'Merino z vlna-test.cz × 5' }, treti.o)).chyba, 'zkontrolujte');
    assert.equal((await rucne({ prize: 'Merino z vlna-test.cz × 6' }, treti.o)).ok, true);
    // S vynechaným údajem zákazníka se ukáže i nedotčený: pletařka by nepoznala, co přijde.
    const ctvrta = await zadana({ polozky: [{ sku: 'VL-2', nazev: 'Vlna pro Nováková', pocet: 2 }] });
    assert.equal((await rucne({ prize: 'Vlna pro … × 2' }, ctvrta.o)).chyba, 'zkontrolujte');
    assert.equal((await rucne({ prize: 'Vlna pro … × 2', potvrzeno: true }, ctvrta.o)).ok, true);
  });

  test('ručně nahradí neodeslané, neúspěch řekne; potvrzené pošle znovu jen na „Poslat znovu“', async () => {
    const { p, pl, o } = await zadana();
    const s = schranka({ pred: vypadek });
    await zpracuj(o, s);
    const [prvni] = await zpravy(o);
    const v = await potvrditRucne(sql, o, { ...s.volby, prizeDo: den(5), uzivatelId: obsluha });
    assert.equal(v.chyba, 'email');
    assert.match(v.text, /^Resend error/);
    bezOsob(v, pl, 'text chyby');
    const [druha, ...dalsi] = await zpravy(o);
    assert.deepEqual([dalsi.length, druha.id !== prvni.id, druha.data.kdo, druha.data.prizeDo, druha.pokusu], [0, true, obsluha, den(5), 1]);

    // Další pokus už udělá plánovač, pod jménem toho, kdo ho poslal.
    const t = schranka();
    await zpracuj(o, t);
    const smlouva = await radek(o);
    assert.deepEqual([smlouva.potvrzeni.prizeDo, smlouva.potvrzeni.kdo], [den(5), obsluha]);
    assert.deepEqual((await udalosti(p)).map(([, , kdo]) => kdo), [obsluha]);

    // Druhé klepnutí na totéž: potvrzení mezitím odešlo.
    assert.deepEqual(await potvrditRucne(sql, o, { ...t.volby, uzivatelId: obsluha }), { ok: true, znovu: false, bezeZmeny: true });
    assert.equal(t.odeslane.length, 1);

    // Poslat znovu: z uloženého snímku, i když se mezitím změnila cena, nabídka i zadání.
    await sql`UPDATE poptavky_pletarky SET zmeny = ${sql.json([{ kdy: NOW.toISOString(), kdo: obsluha, cena: NOVA_CENA, termin: den(60) }])} WHERE id = ${o}`;
    await sql`UPDATE poptavky SET zprava = 'Úplně jiné přání' WHERE id = ${p.id}`;
    for (const poradiZpravy of ['2', '3']) {
      assert.deepEqual(await potvrditRucne(sql, o, { ...t.volby, znovu: true, uzivatelId: obsluha }), { ok: true, znovu: true, bezeZmeny: false });
      assert.equal((await zpravy(o)).at(-1).klic, poradiZpravy);
    }
    // Původní potvrzení, jen k němu připíše, na čem jsme se domluvili potom.
    const [poprve, podruhe, potreti] = t.odeslane.map((e) => mezery(e.html.replace(/<[^>]+>/g, '')));
    const zmena = 'Potom jsme se domluvili na změně. Teď platí: cena 1 800 Kč, předat dopravci nejpozději 9. 5. 2026.';
    assert.ok(podruhe.includes(zmena));
    assert.deepEqual([podruhe, podruhe.replace(zmena, '').replace(/\s+/g, '')], [potreti, poprve.replace(/\s+/g, '')]);
    assert.equal(new Set(t.odeslane.map((e) => e.idempotencyKey)).size, 3, 'a pokaždé dorazí');
    const potom = await radek(o);
    assert.deepEqual([potom.potvrzeni, potom.potvrzeno_at], [smlouva.potvrzeni, smlouva.potvrzeno_at], 'smlouva se nepřepisuje');
    assert.deepEqual((await udalosti(p)).map(([text, detail]) => [text.split(':')[0], detail.znovu]),
      [['Závazné potvrzení pletařce odesláno', false], ['Závazné potvrzení pletařce odesláno znovu', true], ['Závazné potvrzení pletařce odesláno znovu', true]]);
    // „Poslat znovu“ u nepotvrzené je obyčejné potvrzení. V historii je u každého ten, kdo ho poslal.
    const nepotvrzena = await zadana();
    assert.deepEqual(await potvrditRucne(sql, nepotvrzena.o, { ...t.volby, znovu: true }), { ok: true, znovu: false, bezeZmeny: false });
    assert.equal((await potvrditRucne(sql, nepotvrzena.o, { ...t.volby, znovu: true, uzivatelId: obsluha })).znovu, true);
    assert.equal(t.odeslane.at(-1).html, t.odeslane.at(-2).html, 'beze změny je to týž e-mail');
    assert.deepEqual((await udalosti(nepotvrzena.p)).map(([, , kdo]) => kdo), [null, obsluha]);
  });

  test('pošta e-mail přijala a ohlásila chybu: karta to řekne a totéž poslané ručně jde pod stejným klíčem', async () => {
    const { pl, o } = await zadana();
    const chybaPosty = (statusCode) => Object.assign(new Error('Resend error: Internal server error'), { resendName: 'internal_server_error', statusCode });
    const s = schranka({ pred: async (_e, kolikaty) => { if (kolikaty === 1) throw chybaPosty(500); if (kolikaty === 2) throw chybaPosty(null); } });
    await zpracuj(o, s);
    assert.equal((await krokZakazky(o)).text, 'Nepodařilo se odeslat: pošta neodpověděla, e-mail možná odešel');
    const { prize, prizeDo } = podkladyPotvrzeni((await nactiZakazky(sql, { osloveniIds: [o] }))[0], { now: NOW });
    const rucne = () => potvrditRucne(sql, o, { ...s.volby, prize, prizeDo, uzivatelId: obsluha });
    // Kam poslat odměnu, vyplnila mezitím. Smlouva je pořád táž.
    await sql`INSERT INTO pletarky_vyplatni_udaje ${sql({ pletarka_id: pl.id, jmeno: 'Marie Smyšlená', ulice: 'Vymyšlená 12', mesto: 'Tajnov', psc: '19876', narozeni: '1979-11-23', ucet: '2000145399/0800', iban: 'CZ7908000000002000145399' })}`;
    assert.equal((await rucne()).chyba, 'email', 'spojení vypršelo i podruhé');
    assert.deepEqual(await rucne(), { ok: true, znovu: false, bezeZmeny: false });
    assert.equal(s.odeslane.length, 3);
    assert.equal(new Set(s.odeslane.map((e) => JSON.stringify([e.idempotencyKey, e.html]))).size, 1, 'pletařce přijde jen jednou');
    assert.equal((await radek(o)).potvrzeni.kdo, obsluha);
  });

  test('po nejistém pokusu s jiným obsahem odejde nové potvrzení', async () => {
    const { o } = await zadana();
    const s = schranka({ pred: async (_e, kolikaty) => { if (kolikaty === 1) throw Object.assign(new Error('x'), { resendName: 'application_error', statusCode: null }); } });
    await zpracuj(o, s);
    assert.equal((await potvrditRucne(sql, o, { ...s.volby, prizeDo: den(5), uzivatelId: obsluha })).ok, true);
    assert.notEqual(s.odeslane[1].idempotencyKey, s.odeslane[0].idempotencyKey);
    assert.equal((await radek(o)).potvrzeni.prizeDo, den(5));
  });

  test('ruční potvrzení zakázce, které už příze odešla: den ani štítek neslibuje', async () => {
    const { o } = await zadana({ potvrdit_samo: false, poptavka: { stav: 'prize_odeslana' } });
    const s = schranka();
    assert.equal((await potvrditRucne(sql, o, { ...s.volby, uzivatelId: obsluha })).ok, true);
    assert.equal((await radek(o)).potvrzeni.prizeDo, null);
    const t = mezery(s.odeslane[0].html.replace(/<[^>]+>/g, ' '));
    assert.ok(t.includes('Přízi jsme vám už poslali.'));
    for (const neni of ['dorazí', 'přibalíme', 'null']) assert.ok(!t.includes(neni), neni);
  });

  test('vrácená platba: převod, jehož zálohová faktura už zaplacená není, se nepotvrdí, dokud ji někdo nezaplatí', async () => {
    const { p, pl, o, order } = await zadana({ souhlas: null });
    const faktura = `post-f-${r}-${++poradi}`;
    await sql`INSERT INTO accounting_invoices ${sql({ id: faktura, number: faktura, type: 'proforma', status: 'Nezaplacena', order_id: order, shop_id: shop.b.id, total_amount: 4600 })}`;
    const s = schranka();
    assert.equal((await krokZakazky(o)).kod, 'ceka-zaplaceni');
    const souhlas = await ulozSouhlas(sql, { id: pl.id }, { verze: ZNENI, podminky: true, vlastnictvi: true, prohlaseni: true }, { zdroj: 'ucet', now: NOW, zpracuj: sVolbami(s) });
    await souhlas.pozadi;
    assert.deepEqual([s.odeslane, (await radek(o)).potvrzeno_at], [[], null]);
    // Bez vybrané pletařky ji nemá kdo shánět, dokud zaplacená není.
    const vyber = (stav) => sql`UPDATE poptavky_pletarky SET stav = ${stav} WHERE id = ${o}`;
    await vyber('nabidla');
    assert.deepEqual(await nactiZakazky(sql, { poptavkaIds: [p.id] }), []);
    await sql`UPDATE accounting_invoices SET status = 'Zaplacena' WHERE id = ${faktura}`;
    assert.equal(krok((await nactiZakazky(sql, { poptavkaIds: [p.id] }))[0]).kod, 'bez-pletarky');
    await vyber('vybrana');
    await zpracuj(o, s);
    assert.ok((await radek(o)).potvrzeno_at);
  });

  test('stažení z banky a webhook na zakázky pletařek nečekají, vyřídí je plánovač', async () => {
    const { o } = await zadana();
    // Nejstarší zakázku drží zarážka: kdyby se na zakázky čekalo, nedoběhne to.
    const hotovo = poZaplaceniBezChyby(sql, null, {
      now: NOW, baliky: 'na-pozadi', notify: async () => {}, pozadejBalik: async () => ({ ok: false, error: 'zkouška' }),
    }).then(() => 'hotovo');
    const limit = new Promise((res) => { setTimeout(res, 3000, 'čeká').unref(); });
    assert.equal(await Promise.race([hotovo, limit]), 'hotovo');
    assert.deepEqual([...await zpravy(o)], []);
  });

  test('ručně dvakrát naráz a ručně s automatem: jeden e-mail', async () => {
    for (const druhy of ['rucne', 'automat']) {
      const { p, o } = await zadana();
      const s = schranka();
      const rucne = (spojeni) => potvrditRucne(spojeni, o, { ...s.volby, uzivatelId: obsluha });
      const vysledky = await soubeh(sql, zamekPoptavky(p), [rucne, druhy === 'rucne' ? rucne : (spojeni) => zpracuj(o, s, {}, spojeni)]);
      assert.equal(s.odeslane.length, 1, druhy);
      assert.deepEqual(vysledky[0], { ok: true, znovu: false, bezeZmeny: false });
      if (druhy === 'rucne') assert.ok(vysledky[1].chyba === 'bezi' || vysledky[1].bezeZmeny === true, JSON.stringify(vysledky[1]));
      assert.equal((await udalosti(p)).length, 1);
    }
  });

  // ── Odkud se to volá ─────────────────────────────────────────

  test('po zaplacení: potvrzení odejde nakonec, připomínka jde lidem s právem Poptávky s odkazem na kartu', async () => {
    const [a, b] = [await zadana(), await zadana({ polozky: [PRACE] })];
    const zapsano = [];
    const log = { info() {}, warn: (...x) => zapsano.push(x), error: (...x) => zapsano.push(x) };
    const oznameni = [];
    const notify = async (payload, pref) => { oznameni.push([payload, pref]); };
    await poZaplaceniBezChyby(sql, log, { orderId: a.order, now: NOW, notify });
    assert.ok((await radek(a.o)).potvrzeno_at);
    assert.deepEqual([[...await zpravy(b.o)], oznameni], [[], []], 'jen ta objednávka');
    // Volbu si krok s balíkem bere, když začíná: obsluha v tu chvíli o zakázce ještě nic nedostala.
    let predBalikem = null;
    await poZaplaceniBezChyby(sql, log, { orderId: b.order, now: NOW, notify, get pozadejBalik() { predBalikem = oznameni.length; return undefined; } });
    assert.equal(predBalikem, 0, 'balík zákazníkovi nečeká na zakázku');
    assert.deepEqual(oznameni, [[
      { title: `Pletařky – ${b.p.cislo}`, body: 'Zkontrolujte, jakou přízi pletařce potvrdíme.', url: `/ucetnictvi/poptavky/${b.p.id}` }, 'nova_poptavka',
    ]]);
    bezOsob([zapsano, oznameni], b.pl, 'log a upozornění');
  });

  test('celá cesta: nabídka bez znění, souhlas, tatáž nabídka, výběr, schválení zákazníkem, platba a závazné potvrzení', async () => {
    // Odpověď i nabídka se řídí skutečným časem.
    const dnes = prazskeDatum(new Date());
    const termin = pridejDny(dnes, 40);
    await sql`
      INSERT INTO invoice_number_series (name, prefix, shop_id, entity_type, format, current_number, padding, active)
      VALUES (${`Postup ${r}`}, '', ${shop.b.id}, 'objednavka', ${`s${r}NNNN`}, 0, 4, TRUE)`;
    const p = await poptavka(shop.b, { polozky: [{ ...MERINO, cenaZaKus: 100, poznamka: '' }, { ...PRACE, cenaZaKus: 2300, poznamka: '' }] });
    const pl = await pletarka({ souhlas: null });
    const o = await osloveni(p, pl, { stav: 'odeslano', cena_prace: null, termin: null, odpoved_at: null, rozhodnuto_at: null, podminky_verze: null });
    const tise = async () => ({ odeslano: 1, selhalo: 0, duvod: '' });
    const s = schranka();
    const { log, posli } = s.volby;
    const verze = pridejDny(dnes, -3);

    // Jak to jde z účtu: web nejdřív pošle nabídku, podmínky ho zastaví, po souhlasu ji pošle znovu.
    const nabidni = (podminky) => zapsatOdpoved(sql, { osloveniId: o, pletarkaId: pl.id, zajem: true, cena: 1500, termin, podminky, push: tise });
    assert.deepEqual(await nabidni(verze), { chyba: 'podminky' });
    const prvni = await nabidni();
    assert.deepEqual([prvni.ok, prvni.zmena, prvni.osloveni.podminky_verze], [true, false, null], 'starší web znění neposílá');
    const souhlas = await ulozSouhlas(sql, { id: pl.id }, { verze, podminky: true, vlastnictvi: true, prohlaseni: true }, { zdroj: 'ucet', log });
    await souhlas.pozadi;
    const tataz = await nabidni(verze);
    assert.deepEqual([tataz.ok, tataz.bezeZmeny, tataz.osloveni.podminky_verze], [true, false, verze], 'tatáž nabídka dostane znění');
    assert.equal((await vybratPletarku(sql, { osloveniId: o, uzivatelId: obsluha, posli, log })).ok, true);
    assert.equal((await krokZakazky(o, new Date())).text, 'Pošlete zákazníkovi nabídku.');

    const n = await zalozNabidku(sql, p.id);
    const formular = {
      jmeno: 'Jana', prijmeni: 'Nováková', firma: '', ico: '', dic: '', telefon: '777 123 456', ulice: 'Dlouhá 1', mesto: 'Brno', psc: '602 00', stat: '',
      vydejni_misto_id: '12345', vydejni_misto_nazev: 'Brno (trafika)', platba: 'transfer', email: `zakaznik-${r}@pletarky-test.cz`,
    };
    const schvalena = await schvalitNabidku(sql, n.id, udajeObjednavkyZFormulare(formular).udaje, { log });
    assert.equal(schvalena.ok, true, JSON.stringify(schvalena));
    assert.equal((await krokZakazky(o, new Date())).text, 'Čekáme na platbu. Závazné potvrzení potom odejde samo.');
    await poZaplaceniBezChyby(sql, log, { orderId: schvalena.orderId, notify: tise, odesliFakturu: tise });
    assert.equal((await radek(o)).potvrzeno_at, null, 'zákazník ještě nezaplatil');

    await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = ${dnes} WHERE order_id = ${schvalena.orderId} AND type = 'proforma'`;
    await poZaplaceniBezChyby(sql, log, { orderId: schvalena.orderId, notify: tise, odesliFakturu: tise });
    const x = await radek(o);
    assert.ok(x.potvrzeno_at, 'odešlo samo');
    assert.deepEqual(x.potvrzeni, {
      cislo: p.cislo, objednavka: schvalena.orderNumber, cena: 1500, termin, prize: 'Merino šedá 100 g × 6', prizeDo: pridejDny(dnes, 10),
      zadani: { ...SNIMEK.zadani, cislo: p.cislo }, doplneni: [], predlohy: { pocet: 0, otisky: [] },
      verze, podminkyOdkaz: `${PODMINKY}/${verze}`, pletarkaPlatceDph: false, kdo: null,
    });
    assert.equal(x.podminky_verze.toISOString().slice(0, 10), verze);
    assert.deepEqual(await pokusy(o), [['potvrzeni', '', 1, '', true]]);
    bezOsob(x.potvrzeni, pl, 'snímek smlouvy');
  });

  // ── E-maily o výběru a zrušení ───────────────────────────────

  const text = (e) => mezery(e.html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')).replace(/\s+/g, ' ');

  test('e-mail o výběru ví, jestli zákazník zaplatil, dokdy nabídka platí a jestli chybí souhlas', async () => {
    const vyber = async (data) => {
      const { o, p } = await zadana({ stav: 'nabidla', rozhodnuto_at: null, ...data });
      const s = schranka();
      assert.equal((await vybratPletarku(sql, { osloveniId: o, uzivatelId: obsluha, now: NOW, posli: s.volby.posli, log: s.volby.log, odstupMs: 0 })).ok, true);
      assert.deepEqual(predmety(s), [`Vybrali jsme vás: Svetr (${p.cislo})`]);
      return text(s.odeslane[0]);
    };
    const nezaplacena = await vyber({ nabidka: { zaplaceno_at: null } });
    assert.ok(nezaplacena.includes('Závazná bude, až ji zákazník zaplatí') && nezaplacena.includes('Vaše nabídka platí do 4. 4. 2026'), nezaplacena);
    assert.ok(!nezaplacena.includes('Odsouhlasit podmínky'));
    const zaplacena = await vyber({ souhlas: null, plati_do: den(-1) });
    for (const veta of ['Zákazník už zaplatil.', 'Odsouhlasit podmínky', 'potvrďte prosím, že vaše nabídka pořád platí', 'nemáte IČO']) assert.ok(zaplacena.includes(veta), veta);
    assert.ok(!(await vyber({ souhlas: null, profil: { ico: '27082440' } })).includes('nemáte IČO'));
    assert.ok((await vyber({ s: shop.bezPodminek, souhlas: null })).includes('Potom se vám ozveme a domluvíme, jak k vám dorazí příze.'), 'bez podmínek jako dosud');
  });

  test('zrušení zakázky: podle potvrzení, čísla zásilky, předání, hotového kusu, příze a odměny', async () => {
    const zrusena = async (data, pred = async () => {}) => {
      const z = await zadana(data);
      await pred(z);
      const zrusene = await zrus(z.p);
      const s = schranka();
      const v = await poZruseniPoptavky(sql, z.p.id, zrusene, { posli: s.volby.posli, log: s.volby.log, uzivatelId: obsluha, odstupMs: 0 });
      assert.deepEqual([v.odeslano, v.chyby], [1, []]);
      const [{ id, pletarkaId, puvodni, ...konec }] = zrusene;
      return [konec, text(s.odeslane[0])];
    };
    const smlouva = { potvrzeni: sql.json(SNIMEK), potvrzeno_at: NOW };
    const CAST = 'Zaplatíme vám část odměny podle toho, jakou část kusu máte hotovou, za dokončený kus celou.';
    const CELA = 'Odměnu vám zaplatíme celou.';
    const PRIZE = 'Přízi a rozpracovaný kus nám prosím pošlete zpět na naše náklady.';
    const KUS = 'Kus zákazníkovi už neposílejte, pošlete ho na naše náklady nám.';
    const UPLETENY = 'Kus a zbytek příze nám prosím pošlete na naše náklady.';
    const VYRIZENO = 'Na domluvě o odměně se tím nic nemění.';
    const vse = [CAST, CELA, PRIZE, KUS, 'Pokud už pletete nebo vám přišla příze', UPLETENY, VYRIZENO];
    const over = async (popis, [konec, t], cekaKonec, vety) => {
      assert.deepEqual(konec, cekaKonec, popis);
      assert.deepEqual(vse.filter((v) => t.includes(v)), vety, `${popis}: ${t}`);
    };
    const nic = { potvrzeno: false, kod: false, predano: false, upleteno: false, prize: false };
    await over('bez potvrzení', await zrusena({}), nic, [vse[4]]);
    await over('potvrzená, příze neodešla', await zrusena(smlouva), { ...nic, potvrzeno: true }, [CAST]);
    await over('potvrzená, plete', await zrusena({ ...smlouva, poptavka: { stav: 'prize_odeslana' } }), { ...nic, potvrzeno: true, prize: true }, [CAST, PRIZE]);
    const sCislem = ({ o }) => sql`INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data, pokusu, pokus_at, odeslano_at) VALUES (${o}, 'kod', ${CISLO_ZASILKY}, '{}', 1, NOW(), NOW())`;
    await over('má číslo zásilky', await zrusena({ ...smlouva, poptavka: { stav: 'poslat_zakaznikovi' } }, sCislem), { ...nic, potvrzeno: true, prize: true, kod: true }, [CELA, KUS]);
    await over('předala', await zrusena({ ...smlouva, predano_at: NOW, poptavka: { stav: 'odeslana_zakaznikovi' } }, sCislem),
      { ...nic, potvrzeno: true, prize: true, kod: true, predano: true }, [CELA]);
    await over('hotová, předání nikdo nezapsal', await zrusena({ ...smlouva, poptavka: { stav: 'hotova' } }), { ...nic, potvrzeno: true, predano: true }, [CELA]);
    await over('má upleteno, zatím nic neposlala', await zrusena({ ...smlouva, upleteno_at: NOW, poptavka: { stav: 'prize_odeslana' } }),
      { ...nic, potvrzeno: true, prize: true, upleteno: true }, [CELA, UPLETENY]);
    // Odměnu už má schválenou, nebo je domluvené, že žádná nebude: nic dalšího neslibujeme.
    for (const odmena of [{ stav: 'schvalena', druh: 'doklad', castka: 1500, k_vyplate: 1500 }, { stav: 'neni', castka: 0, k_vyplate: 0 }]) {
      const vyrizena = ({ p, pl, o }) => sql`INSERT INTO pletarky_odmeny ${sql({
        shop_id: shop.b.id, contact_id: pl.contact_id, pletarka_id: pl.id, osloveni_id: o, poptavka_id: p.id, ...odmena,
      })}`;
      await over(`odměna ${odmena.stav}`, await zrusena({ ...smlouva, predano_at: NOW, poptavka: { stav: 'odeslana_zakaznikovi' } }, vyrizena),
        { ...nic, potvrzeno: true, prize: true, predano: true, maOdmenu: true }, [VYRIZENO]);
    }

    // Ostatních v téže poptávce se smlouva netýká.
    const z = await zadana(smlouva);
    const druha = await pletarka();
    const jeji = await osloveni(z.p, druha, { stav: 'nabidla', rozhodnuto_at: null });
    assert.deepEqual((await zrus(z.p)).find((x) => x.id === jeji), { id: jeji, pletarkaId: druha.id, puvodni: 'nabidla' });
  });

  test('e-shop, který výrobní kroky vypnul: výběr i zrušení jako dosud, bez účtu a podmínek, i když adresy zůstaly vyplněné', async () => {
    const { p, pl, o } = await zadana({ s: shop.bezKroku, stav: 'nabidla', rozhodnuto_at: null });
    const s = schranka();
    const volby = { uzivatelId: obsluha, posli: s.volby.posli, log: s.volby.log, odstupMs: 0 };
    assert.equal((await vybratPletarku(sql, { osloveniId: o, now: NOW, ...volby })).ok, true);
    const zrusene = await zrus(p);
    assert.deepEqual(zrusene, [{ id: o, pletarkaId: pl.id, puvodni: 'vybrana' }]);
    assert.equal((await poZruseniPoptavky(sql, p.id, zrusene, volby)).odeslano, 1);
    assert.deepEqual(predmety(s), [`Zakázka je vaše: Svetr (${p.cislo})`, `Zakázka byla zrušena: Svetr (${p.cislo})`]);
    assert.ok(text(s.odeslane[1]).includes('Pokud jste už začala plést'));
    assert.deepEqual([await odkazDoUctu(sql, shop.bezKroku.id), await odkazNaPodminky(sql, shop.bezKroku.id)], ['', '']);
    assert.deepEqual([await odkazDoUctu(sql, shop.b.id), await odkazNaPodminky(sql, shop.b.id)], [ODKAZ, PODMINKY], 'bez lomítka na konci');
  });

  // Poslední: bere všechny otevřené zakázky, i tu, která drží plánovač serveru.
  test('plánovač: doručí, co nedoběhlo, i bez určené zakázky; druhý tik souběžně nic nedělá', async () => {
    await zarazka.konec();
    const { pl, o } = await zadana();
    const zavrena = await zadana({ poptavka: { stav: 'zrusena' } });
    // Právě vybraná: e-mail o výběru teprve odchází a potvrzení ho nesmí předběhnout. Zpracuje ji výběr sám.
    const vybranaPred = (ms) => zadana({ rozhodnuto_at: new Date(NOW.getTime() - ms) });
    const [cerstva, dvouminutova] = [await vybranaPred(2 * MINUTA - 1), await vybranaPred(2 * MINUTA)];
    const druhyLog = [];
    const zapis = (...x) => druhyLog.push(x);
    const s = schranka({ pred: async () => { await tikZakazek({ info: zapis, warn: zapis, error: zapis }, { sql: null }); } });
    const { log, ...volby } = s.volby;
    await tikZakazek(log, { sql, ...volby });
    assert.equal(s.odeslane.filter((e) => e.to === pl.email).length, 1);
    assert.ok((await radek(o)).potvrzeno_at);
    assert.deepEqual(druhyLog, [], 'první tik ještě běžel');
    assert.equal((await zpravy(zavrena.o)).length, 0);
    assert.deepEqual([(await zpravy(cerstva.o)).length, (await zpravy(dvouminutova.o)).length], [0, 1]);
    const poVyberu = schranka();
    await zpracuj(cerstva.o, poVyberu);
    assert.equal(poVyberu.odeslane.length, 1);
    await tikZakazek({ info: zapis, warn: zapis, error: zapis }, { sql: null });
    assert.equal(druhyLog.length, 1, 'po něm už další jede, chybu jen zapíše');

    // Oba tiky jedou v jednom plánovači a chyba jednoho druhý nezastaví.
    const zdroj = readFileSync(new URL('../src/pletarky-rozeslani.js', import.meta.url), 'utf8');
    const planovac = zdroj.slice(zdroj.indexOf('export function startRozeslaniScheduler'));
    assert.match(planovac, /await tikRozeslani\(log\)\.catch\([\s\S]*await tikZakazek\(log\)\.catch\(/);
  });
});
