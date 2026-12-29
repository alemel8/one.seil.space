// Balík Zásilkovny hned po zaplacení převodem (src/balik-po-zaplaceni.js,
// migrace 095) a podání balíku v expedici a vyřízení přes podejBalik.
//
// Část A bez databáze: texty hlášek a překážek, kód do adresy, log přepisu
// čísla zásilky, pravidlo rozsahu pro novou adresu, napojení v kódu.
// Část B s lokální databází v procesu testu a falešným webem e-shopu na
// 127.0.0.1 (http.createServer, zapisuje číslo zásilky jako PATCH webu):
// automat po zaplacení (kdy volá a kdy ne, chyby, odstup, push, timeout,
// souběh), háček po zaplacení (stažení z Fio, faktura a pak balík, na
// pozadí, chyba kroku), stav ikony na detailu, expedice do skladu (číslo
// z háčku, důvody zadržení jako v cf06bb0) a vyřízení (zámek, bez identity,
// místo pro podání před transakcí, souběžná vyřízení na poolu aplikace).
// Po nejistém výsledku (kód 'nejiste') podá balík jen ikona: expedice
// objednávku trvale zadrží a vyřízení ji vyřídí bez čísla zásilky, obojí bez
// volání webu (rozhodnutí majitele 16. 12. 2026). Rada je všude stejná:
// vzniklou zásilku zrušit v Zásilkovně a balík podat ikonou; s číslem
// zásilky ji další ranní expedice pošle se štítkem, i vyřízenou.
// Zakázka na míru (Dílna Vlněnka): zaplacení, vyřízení ani expedice balík
// nepodají, podá ho jen člověk. Příze jen na jméno pletařky, která zakázku má.
// Nikdy Toneráček, nikdy skutečný web, Zásilkovna ani Resend.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test --test-concurrency=1 test/balik-po-zaplaceni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze } from './pomocnici/server.js';
import { zakazkyKTestu } from './pomocnici/na-miru.js';
import {
  HLASKY_BALIKU, MAX_AUTO_POKUSU, MAX_SOUBEZNYCH_PODANI, PREKAZKY_BALIKU, UDALOST_PUSH, UPOZORNENI_NEJISTE, ZAMEK_BALIKU,
  hlaskaBaliku, kodProAdresu, podejBalik, podejBalikyPoZaplaceni, sMistemPodani, stavBalikuProDetail, stavSoubeznychPodani,
  textPrekazky, zalogujPrepisCislaZasilky,
} from '../src/balik-po-zaplaceni.js';
import {
  DUVODY_POZASTAVENI, TRVALE_HTTP, duvodZadrzeni, prazskyCas, pozadejEshopOPodaniBaliku, radaPoNejistem, spustExpedici, zalozBeh,
} from '../src/expedice.js';
import { poZaplaceniBezChyby } from '../src/nabidky-po-zaplaceni.js';
import { stahniZFio } from '../src/fio-banka.js';
import { vyridObjednavku } from '../src/vyrizeni-objednavky.js';
import { pravidloAdresy } from '../src/rozsah-eshopu.js';
import { zalozNabidku } from '../src/nabidky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Nic z procesu testu nesmí dojít do Resendu, Zásilkovny ani na web Toneráčku.
delete process.env.RESEND_API_KEY;
delete process.env.SHOP_WEBHOOK_SECRET;
delete process.env.PACKETA_API_PASSWORD;

const DLOUHA_POMLCKA = '\u2014';
const MIN = 60_000;
/** Odpověď 502 webu Toneráčku i Dílny, když po pokusu o zásilku číslo v One SEIL nevidí (route podat-balik). */
const NEJISTA_CHYBA = 'Balík se nepodařilo podat, podrobnosti jsou v alertu administrátorovi';
const pockej = (ms) => new Promise((hotovo) => setTimeout(hotovo, ms));

// Po nejistém výsledku podá balík jen ikona (rozhodnutí majitele 16. 12. 2026).
// Každý text pro obsluhu řekne pravidlo a tutéž radu pro všechny e-shopy a každý
// stav objednávky: když zásilka nevznikla, podat balík ikonou; když vznikla,
// zrušit ji v Zásilkovně a pak podat balík ikonou.
const SAMY_NEPODAJI = 'automat, vyřízení ani ranní expedice balík samy znovu nepodají';
const NEVZNIKLA = /[Kk]dyž zásilka nevznikla, podejte balík/;
const VZNIKLA = 'když vznikla, zrušte ji v Zásilkovně a pak podejte balík';
/**
 * Stará rada (8780e00, 39cd62e): vzniklou zásilku odeslat ze Zásilkovny
 * a objednávku vyřídit. U Toneráčku slepá ulička: vyřízená objednávka bez
 * čísla zásilky by v ranní expedici zůstala zadržená napořád.
 */
const STARA_RADA = ['odešlete', 'vyřiďte', 'nový nezakládejte', 'e-mail s fakturou odejde', 'e-mail nepošle'];
/** Řádek Balík na detailu po nejistém výsledku, pro každý stav objednávky stejný. */
const RADEK_PO_NEJISTEM = `Web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout: ${SAMY_NEPODAJI}. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`;
/** Konec otázky okna ikony po nejistém výsledku (za „Předchozí pokus … skončil chybou: …“). */
const OTAZKA_PO_NEJISTEM = `Zásilka mohla v Zásilkovně vzniknout: ${SAMY_NEPODAJI}. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík; když vznikla, zrušte ji v Zásilkovně a pak podejte balík.`;
/** Push automatu po nejistém výsledku (důvod = text chyby z webu). */
const pushPoNejistem = (duvod) => `Platba je přijatá, ale web e-shopu balík nepotvrdil (${duvod}) a zásilka mohla v Zásilkovně vzniknout: ${SAMY_NEPODAJI}. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou na detailu objednávky; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`;

// ── A) bez databáze ─────────────────────────────────────────

describe('texty a pravidla bez databáze', () => {
  test('hlášky ?balik=: číslo po trojicích, chyba z databáze, neznámý kód nic', () => {
    assert.deepEqual(hlaskaBaliku('podano', { cislo: 'Z1234567890' }), { ton: 'ok', text: 'Balík je podaný, číslo zásilky Z 123 456 7890.', stitek: true });
    assert.equal(hlaskaBaliku('uz-ma', { cislo: 'z 123 456 7890' }).text, 'Balík už je podaný, číslo zásilky Z 123 456 7890.');
    assert.deepEqual(hlaskaBaliku('chyba-webu', { chyba: 'HTTP 502.' }), { ton: 'chyba', text: 'Balík se nepodal: HTTP 502. Zkuste to za chvíli znovu.', stitek: false });
    assert.equal(hlaskaBaliku('odmitnuto', {}).text, 'Web e-shopu balík odmítl: neznámá chyba.');
    assert.equal(hlaskaBaliku('probiha').ton, 'varovani');
    assert.match(hlaskaBaliku('bez-odpovedi').text, /Balík mohl vzniknout/);
    assert.match(hlaskaBaliku('nastaveni').text, /Nastavení → Eshopy/);
    assert.deepEqual(hlaskaBaliku('nezaplaceno', { order: { payment_method: 'Bankovní převod' } }),
      { ton: 'chyba', text: 'Štítek až po zaplacení: zálohová faktura není zaplacená.', stitek: false });
    assert.equal(hlaskaBaliku('<script>'), null);
    assert.equal(hlaskaBaliku('__proto__'), null);
    assert.equal(hlaskaBaliku('podano', {}).stitek, false, 'bez čísla odkaz na štítek ne');
    assert.deepEqual(hlaskaBaliku('nejiste', { chyba: NEJISTA_CHYBA }), {
      ton: 'varovani', stitek: false,
      text: `Web e-shopu balík nepotvrdil: ${NEJISTA_CHYBA}. Zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`,
    });
    // Vyřízení po nejistém výsledku (routa stavu přesměruje s ?balik=vyrizena-nejiste):
    // informace o e-mailu bez čísla zásilky zůstává, rada je stejná jako jinde.
    assert.deepEqual(hlaskaBaliku('vyrizena-nejiste', { chyba: NEJISTA_CHYBA }), {
      ton: 'varovani', stitek: false,
      text: `Objednávka je vyřízená bez čísla zásilky, e-mail s fakturou ho nenese. Web e-shopu balík nepotvrdil (${NEJISTA_CHYBA}) a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`,
    });
  });

  test('texty po nejistém výsledku: balík samy znovu nepodají, nevznikla → ikona, vznikla → zrušit v Zásilkovně a pak ikona', () => {
    assert.equal(radaPoNejistem(' na detailu objednávky'), 'když zásilka nevznikla, podejte balík ikonou na detailu objednávky; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou');
    assert.equal(UPOZORNENI_NEJISTE, 'Web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.');
    assert.equal(UPOZORNENI_NEJISTE, RADEK_PO_NEJISTEM);
    // Důvod zadržení expedice jen jako text: v databázi zůstává 'balik-nepodan'
    // (CHECK migrace 037, weby e-shopů čtou warehouse_hold_reason v o.*).
    assert.equal(DUVODY_POZASTAVENI['balik-nepotvrzen'], 'web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají – zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou na detailu objednávky; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou');
    const hlasky = ['nejiste', 'nejiste-mezitim', 'vyrizena-nejiste'].map((kod) => hlaskaBaliku(kod, { chyba: NEJISTA_CHYBA }).text);
    const texty = [UPOZORNENI_NEJISTE, ...hlasky, DUVODY_POZASTAVENI['balik-nepotvrzen'], OTAZKA_PO_NEJISTEM, pushPoNejistem(NEJISTA_CHYBA)];
    for (const text of texty) {
      assert.ok(text.toLowerCase().includes(SAMY_NEPODAJI), `pravidlo: ${text}`);
      assert.match(text, NEVZNIKLA, `nevznikla: ${text}`);
      assert.ok(text.includes(VZNIKLA), `vznikla: ${text}`);
      // Ani vyřízení, ani odeslání ze Zásilkovny, ani slib e-mailu.
      for (const stare of STARA_RADA) assert.ok(!text.includes(stare), `bez „${stare}“: ${text}`);
    }
  });

  test('rada po nejistém výsledku je pro každý stav objednávky stejná: jediný důvod zadržení, hlášky bez ohledu na objednávku', () => {
    // Důvod zadržení expedice: jediný klíč textu, v databázi dál 'balik-nepodan'.
    assert.equal(duvodZadrzeni('balik-nepodan', 'nejiste'), 'balik-nepotvrzen');
    assert.equal(duvodZadrzeni('balik-nepodan', 'chyba-webu'), 'balik-nepodan', 'jiný kód beze změny');
    assert.equal(duvodZadrzeni('balik-nepodan'), 'balik-nepodan');
    assert.equal(duvodZadrzeni('bez-vydejniho-mista', 'nejiste'), 'bez-vydejniho-mista');
    assert.deepEqual(Object.keys(DUVODY_POZASTAVENI).filter((k) => k.startsWith('balik-nepotvrzen')), ['balik-nepotvrzen'], 'bez variant podle stavu');
    // Krátký text pushe ranní expedice (DUVODY_KRATCE): vzniklou zásilku
    // nejdřív zrušit, pak podat ikonou (bez zrušení by vznikla druhá), bez
    // variant a bez středníku, který v pushi odděluje objednávky.
    const expedice = readFileSync(new URL('../src/expedice.js', import.meta.url), 'utf8');
    const kratky = expedice.match(/^ {2}'balik-nepotvrzen': '([^']*)',$/m)?.[1] ?? '';
    assert.equal(kratky, 'balík nepotvrzený: zkontrolujte Zásilkovnu, vzniklou zásilku zrušte, pak balík podejte ikonou', 'krátký text');
    assert.ok(kratky.indexOf('vzniklou zásilku zrušte') < kratky.indexOf('podejte ikonou'), 'zrušit před podáním ikonou');
    assert.ok(!kratky.includes(';'), 'bez středníku');
    assert.ok(!expedice.includes("'balik-nepotvrzen-"), 'krátké texty bez variant');

    // Hlášky ?balik= nezávisí na stavu objednávky (vyřízená, zaplacená, přijatá).
    for (const kod of ['nejiste', 'nejiste-mezitim', 'vyrizena-nejiste']) {
      const zaklad = hlaskaBaliku(kod, { chyba: NEJISTA_CHYBA }).text;
      for (const status of ['Vyřízena', 'Přijata', 'Zaplaceno']) {
        assert.equal(hlaskaBaliku(kod, { chyba: NEJISTA_CHYBA, order: { status } }).text, zaklad, `${kod} ${status}`);
      }
    }
    // Texty, které se vykreslí na detailu, míří na ikonu „v záhlaví“ (na telefonu je vpravo nahoře avatar).
    for (const text of [UPOZORNENI_NEJISTE, HLASKY_BALIKU.nejiste[1], HLASKY_BALIKU['nejiste-mezitim'][1], HLASKY_BALIKU['vyrizena-nejiste'][1]]) {
      assert.ok(text.includes('podejte balík ikonou v záhlaví'), `v záhlaví: ${text}`);
      assert.ok(!text.includes('vpravo nahoře'), `bez „vpravo nahoře“: ${text}`);
    }
    // Ikona bez varování (okno před nejistým výsledkem nevarovalo): web se nevolal, proto jiná hláška.
    assert.deepEqual(hlaskaBaliku('nejiste-mezitim', { chyba: NEJISTA_CHYBA }), {
      ton: 'varovani', stitek: false,
      text: `Balík se nepodal, web e-shopu se nevolal: mezitím jiný pokus skončil nejistým výsledkem (${NEJISTA_CHYBA}) a zásilka mohla v Zásilkovně vzniknout. Automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`,
    });
    // Zástupné {…} a vzory náhrady v textu chyby z webu zůstanou doslova.
    assert.ok(hlaskaBaliku('nejiste', { chyba: "{chyba} {cislo} $& $'" }).text.startsWith("Web e-shopu balík nepotvrdil: {chyba} {cislo} $& $'. Zásilka"));
  });

  test('hláška nese text chyby doslova, i se vzory náhrady $& $\' $`', () => {
    const chyba = "Zásilkovna: $& a $' a $` a $$ a $1";
    assert.equal(hlaskaBaliku('chyba-webu', { chyba }).text, `Balík se nepodal: ${chyba}. Zkuste to za chvíli znovu.`);
    assert.equal(hlaskaBaliku('podano', { cislo: "$'" }).text, "Balík je podaný, číslo zásilky $'.");
  });

  test('překážky podle objednávky', () => {
    assert.equal(textPrekazky('nezaplaceno', { payment_method: 'Platba kartou' }), 'Štítek až po zaplacení: platba kartou zatím neprošla.');
    assert.equal(textPrekazky('nezaplaceno', { payment_method: 'Dobírka' }), PREKAZKY_BALIKU.nezaplaceno);
    assert.equal(textPrekazky('neznama-platba', { payment_method: 'Hotově' }), 'Způsob platby „Hotově“ balík ze systému nepodává.');
    assert.equal(textPrekazky('neplatne-cislo', { tracking_number: ' viz poznámka ' }), 'Číslo zásilky „viz poznámka“ není číslo Zásilkovny, štítek nejde stáhnout.');
    assert.equal(textPrekazky('neco-jineho'), '');
    // Faktura z nabídky nemusela vzniknout kvůli chybě, nedoplatek se netvrdí.
    const nedoplaceno = 'Konečná faktura z nabídky zatím nevznikla (nižší platba nebo chyba při vystavení, důvod je v kartě Navázané doklady). Balík až po ní.';
    assert.equal(textPrekazky('nedoplaceno', { payment_method: 'Bankovní převod' }), nedoplaceno);
    assert.deepEqual(hlaskaBaliku('nedoplaceno', { order: { payment_method: 'Bankovní převod' } }), { ton: 'chyba', text: nedoplaceno, stitek: false });
  });

  test('zakázka na míru: vlastní překážky s radou, ruční zásilka není chyba', () => {
    assert.equal(PREKAZKY_BALIKU['ceka-na-kus'], 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.');
    assert.equal(PREKAZKY_BALIKU['odesel-driv'], 'Balík z objednávky už odešel dřív a hotový kus v něm není. Nejdřív zapište číslo nové zásilky.');
    const tony = Object.fromEntries(['bez-objednavky', 'jde-pletarce', 'neni-zakazka', 'poptavka-uzavrena', 'jina-pletarka', 'ceka-na-kus', 'odesel-driv', 'zasilka-zrusena', 'zmenila-se']
      .map((kod) => [kod, hlaskaBaliku(kod).ton]));
    assert.deepEqual(tony, {
      'bez-objednavky': 'varovani', 'jde-pletarce': 'varovani', 'neni-zakazka': 'varovani', 'poptavka-uzavrena': 'chyba', 'jina-pletarka': 'chyba',
      'ceka-na-kus': 'chyba', 'odesel-driv': 'chyba', 'zasilka-zrusena': 'chyba', 'zmenila-se': 'chyba',
    });
    // Kde balík z objednávky kus nenese, text řekne, co udělat.
    for (const kod of ['bez-objednavky', 'jde-pletarce', 'neni-zakazka', 'zasilka-zrusena']) assert.match(PREKAZKY_BALIKU[kod], /ručně a zapište její číslo\.$/, kod);
  });

  test('hlášky na kartě poptávky radí tlačítkem místo ikony, v seznamu poptávek bez čísla a bez chyby', () => {
    const na = (kod, misto) => hlaskaBaliku(kod, { cislo: 'Z1234567890', chyba: NEJISTA_CHYBA, misto }).text;
    assert.equal(na('nejiste', 'poptavka'), `Web e-shopu balík nepotvrdil: ${NEJISTA_CHYBA}. Zásilka mohla v Zásilkovně vzniknout: ${SAMY_NEPODAJI}. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík tlačítkem Zkusit znovu; když vznikla, zrušte ji v Zásilkovně a pak podejte balík tlačítkem Zkusit znovu.`);
    for (const kod of Object.keys(HLASKY_BALIKU)) {
      const [detail, poptavka, seznam] = ['detail', 'poptavka', 'seznam'].map((misto) => na(kod, misto));
      assert.equal(detail, hlaskaBaliku(kod, { cislo: 'Z1234567890', chyba: NEJISTA_CHYBA }).text, `${kod}: bez místa je to detail objednávky`);
      assert.equal(poptavka, detail.replace(/ikonou( v záhlaví)?/g, 'tlačítkem Zkusit znovu'), `${kod}: jinak je stejná`);
      for (const text of [poptavka, seznam]) assert.ok(!/ikon|záhlaví/.test(text), `${kod}: ${text}`);
      // Hodnoty z databáze v seznamu nejsou, věta drží pohromadě i bez nich.
      assert.ok(!seznam.includes('Z 123') && !seznam.includes(NEJISTA_CHYBA) && !/[{}]|\s[.,]|\(\)|\.\./.test(seznam), `${kod}: ${seznam}`);
    }
    assert.equal(na('podano', 'poptavka'), 'Balík je podaný, číslo zásilky Z 123 456 7890.');
    assert.equal(na('podano', 'seznam'), 'Balík je podaný.');
    assert.equal(na('odmitnuto', 'seznam'), 'Web e-shopu balík odmítl.');
  });

  test('kód do adresy ze všech tvarů výsledku', () => {
    assert.equal(kodProAdresu({ vysledek: 'podano' }), 'podano');
    assert.equal(kodProAdresu({ vysledek: 'uz-ma' }), 'uz-ma');
    assert.equal(kodProAdresu({ vysledek: 'probiha', kod: 'bez-odpovedi' }), 'probiha');
    assert.equal(kodProAdresu({ vysledek: 'chyba', kod: 'odmitnuto' }), 'odmitnuto');
    assert.equal(kodProAdresu({ vysledek: 'chyba', kod: 'nejiste' }), 'nejiste');
    assert.equal(kodProAdresu({ vysledek: 'chyba', kod: '' }), 'chyba-webu');
    assert.equal(kodProAdresu({ vysledek: 'prekazka', prekazka: 'nezaplaceno' }), 'nezaplaceno');
    // Po nejistém výsledku vrací podejBalik mimo ikonu překážku 'nejiste' (web nevolal),
    // ikoně bez varování 'nejiste-mezitim'.
    assert.equal(kodProAdresu({ vysledek: 'prekazka', prekazka: 'nejiste', kod: 'nejiste' }), 'nejiste');
    assert.equal(kodProAdresu({ vysledek: 'prekazka', prekazka: 'nejiste-mezitim', kod: 'nejiste' }), 'nejiste-mezitim');
    for (const kod of ['podano', 'uz-ma', 'probiha', 'chyba-webu', 'bez-odpovedi', 'nejiste', 'nejiste-mezitim', 'vyrizena-nejiste', 'odmitnuto', 'nastaveni', ...Object.keys(PREKAZKY_BALIKU)]) {
      assert.ok(hlaskaBaliku(kod, { cislo: 'Z1234567', order: {} }), `hláška pro ${kod}`);
    }
  });

  test('přepis čísla zásilky: varuje jen u jiného čísla', () => {
    const varovani = [];
    const log = { warn: (o, zprava) => varovani.push([o, zprava]) };
    assert.equal(zalogujPrepisCislaZasilky(log, { orderId: 'o1', puvodni: '', nove: 'Z1234567890' }), false, 'první číslo');
    assert.equal(zalogujPrepisCislaZasilky(log, { orderId: 'o1', puvodni: 'Z1234567890', nove: 'Z1234567890' }), false);
    assert.equal(zalogujPrepisCislaZasilky(log, { orderId: 'o1', puvodni: 'Z 123 456 7890', nove: 'z1234567890' }), false, 'tentýž tvar');
    assert.equal(varovani.length, 0);
    assert.equal(zalogujPrepisCislaZasilky(log, { orderId: 'o1', puvodni: 'Z1234567890', nove: 'Z9999999999', zdroj: 'api' }), true);
    assert.equal(zalogujPrepisCislaZasilky(log, { orderId: 'o1', puvodni: 'Z1234567890', nove: '' }), true, 'smazání čísla');
    assert.deepEqual(varovani[0][0], { orderId: 'o1', puvodni: 'Z1234567890', nove: 'Z9999999999', zdroj: 'api' });
  });

  test('nová adresa má pravidlo rozsahu, trvalé HTTP stavy jsou sdílené', () => {
    assert.equal(pravidloAdresy('/ucetnictvi/objednavky/:id/podat-balik')?.druh, 'zaznam');
    assert.equal(pravidloAdresy('/ucetnictvi/objednavky/:id/podat-balik'), pravidloAdresy('/ucetnictvi/objednavky/:id/stitek'));
    assert.deepEqual([...TRVALE_HTTP], [400, 401, 403, 404, 422]);
    assert.ok(Object.isFrozen(TRVALE_HTTP));
    assert.equal(ZAMEK_BALIKU, 52_010);
  });

  test('texty bez dlouhé pomlčky', () => {
    const texty = [
      ...Object.values(HLASKY_BALIKU).map(([, t]) => t), ...Object.values(PREKAZKY_BALIKU), UPOZORNENI_NEJISTE,
      ...Object.values(DUVODY_POZASTAVENI),
    ];
    for (const t of texty) assert.ok(!t.includes(DLOUHA_POMLCKA), t);
    for (const soubor of [
      'src/balik-po-zaplaceni.js', 'migrations/095_balik_po_zaplaceni.sql', 'src/expedice.js', 'src/vyrizeni-objednavky.js',
      'src/nabidky-po-zaplaceni.js', 'src/routes/toneracek.js', 'views/pages/toneracek/order-detail.ejs', 'views/pages/toneracek/orders.ejs',
    ]) {
      assert.ok(!readFileSync(new URL(`../${soubor}`, import.meta.url), 'utf8').includes(DLOUHA_POMLCKA), soubor);
    }
  });

  test('expedice a vyřízení žádají balík jen přes podejBalik', () => {
    const expedice = readFileSync(new URL('../src/expedice.js', import.meta.url), 'utf8');
    const proved = expedice.slice(expedice.indexOf('async function provedExpedici'), expedice.indexOf('async function ulozPozastavene'));
    assert.match(proved, /podejBalik\(sql, log, order\.id, \{ zdroj: 'expedice', cekat: true/);
    assert.ok(!proved.includes('pozadejEshopOPodaniBaliku('), 'expedice web nevolá sama');
    const vyrizeni = readFileSync(new URL('../src/vyrizeni-objednavky.js', import.meta.url), 'utf8');
    // Zámek balíku v transakci vyřízení, místo vzaté před ní (souběžná vyřízení na poolu níž).
    assert.match(vyrizeni, /podejBalik\(sql, log, order\.id, \{ cekat: true, zdroj: 'vyrizeni', transakce: tx \}\)/);
    assert.match(vyrizeni, /predem\?\.podani \? sMistemPodani\(vyrid\) : vyrid\(\)/);
    assert.ok(!vyrizeni.includes('pozadejEshopOPodaniBaliku'), 'vyřízení web nevolá samo');
  });

  test('tlačítko Stáhnout z Fio pouští balíky na pozadí jako webhook banky', () => {
    // S pomalým webem e-shopu by požadavek čekal až 10 × 30 s a Cloudflare ho po 100 s utne.
    const routy = readFileSync(new URL('../src/routes/accounting.js', import.meta.url), 'utf8');
    const fio = routy.slice(routy.indexOf("fastify.post('/ucetnictvi/banka/fio'"), routy.indexOf("fastify.post('/ucetnictvi/banka/vytvorit'"));
    assert.match(fio, /stahniZFio\(sql, \{ log: request\.log, poZaplaceni: \{ baliky: 'na-pozadi' \} \}\)/);
    const webhook = routy.slice(routy.indexOf("fastify.post('/api/webhook/banka'"), routy.indexOf('/zrusit-parovani'));
    assert.match(webhook, /poZaplaceniBezChyby\(sql, request\.log, \{ baliky: 'na-pozadi' \}\)/);
  });

  test('zpětná likvidace pouští balíky na pozadí, ruční párování čeká jako dřív', () => {
    // Zpětná likvidace zaplatí naráz víc zálohovek: každé podání čeká na web e-shopu.
    const routy = readFileSync(new URL('../src/routes/accounting.js', import.meta.url), 'utf8');
    const zl = routy.slice(routy.indexOf("fastify.post('/ucetnictvi/banka/zpetna-likvidace'"), routy.indexOf("fastify.post('/ucetnictvi/banka/vytvorit'"));
    assert.match(zl, /provedLikvidaci\(sql, \{[^}]*poZaplaceni: \{ baliky: 'na-pozadi' \}/);
    const zpetna = readFileSync(new URL('../src/zpetna-likvidace.js', import.meta.url), 'utf8');
    assert.match(zpetna, /poZaplaceniBezChyby\(sql, log, \{ \.\.\.poZaplaceni, orderId, uzivatelId: userId \}\)/);
    const parovat = routy.slice(routy.indexOf("fastify.post('/ucetnictvi/banka/:id/parovat'"), routy.indexOf("fastify.post('/api/webhook/banka'"));
    assert.match(parovat, /poZaplaceniBezChyby\(sql, request\.log, \{ orderId: zalohova\.order_id, uzivatelId: request\.user\.id \}\)/);
  });
});

// ── B) s lokální databází ───────────────────────────────────

describe('balík po zaplacení proti databázi', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const TAJEMSTVI = `tajemstvi-${r}`;
  const uklid = { shops: [], orders: [], poptavky: [] };
  let sql; let ucet; let web; let zavrenyPort; let zk;
  let zap; let vyp; let sklad; let skladBezTajemstvi; let skladBezZnacky; let skladBezWebu; let bezZnacky;
  let poradi = 0;
  const logy = [];
  const log = { info() {}, warn: (o, z) => logy.push(['warn', z, o]), error: (o, z) => logy.push(['error', z, o]) };
  const pushe = [];
  const notify = async (payload, typ, volby) => { pushe.push({ ...payload, typ, shopId: volby?.shopId ?? null }); };
  const email = (kdo) => `${kdo}-${r}@balik-test.cz`;
  const dnes = prazskeDatum(new Date());
  const stitky = [];
  const stahniStitek = async (cislo) => { stitky.push(cislo); return new Uint8Array([37, 80, 68, 70]); };
  const odeslaneFaktury = [];
  const posta = async (_sql, order, faktura) => { odeslaneFaktury.push({ order: order.id, tracking: order.tracking_number, faktura: faktura.id }); };

  /** Falešný web e-shopu: POST /api/orders/podat-balik jako skutečný, číslo zásilky zapíše do databáze před odpovědí. */
  function zalozWeb() {
    const volani = [];
    const chovani = new Map();
    const obsluz = async (req, res) => {
      let telo = '';
      for await (const kus of req) telo += kus;
      let data = {};
      try { data = JSON.parse(telo || '{}'); } catch { /* prázdné */ }
      volani.push({ cesta: req.url, metoda: req.method, tajemstvi: req.headers['x-webhook-secret'], ...data });
      const odpovez = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (req.url !== '/api/orders/podat-balik' || req.method !== 'POST') return odpovez(404, { error: 'Nenalezeno' });
      if (req.headers['x-webhook-secret'] !== TAJEMSTVI) return odpovez(401, { error: 'Unauthorized' });
      const c = chovani.get(String(data.orderNumber)) ?? { status: 200 };
      if (c.zdrzeni) await new Promise((hotovo) => setTimeout(hotovo, c.zdrzeni));
      if (c.status !== 200) return odpovez(c.status, { error: c.chyba ?? `Zásilkovna vrátila ${c.status}` });
      const tracking = c.tracking ?? `Z${crypto.randomInt(1e9, 9e9)}`;
      if (c.zapsat !== false) {
        await sql`UPDATE shop_orders SET tracking_number = ${tracking}, modified_at = NOW() WHERE order_number = ${String(data.orderNumber)} AND tracking_number = ''`;
      }
      return odpovez(200, { ok: true, tracking, uzPodano: Boolean(c.uzPodano) });
    };
    // Kolik žádostí web právě vyřizuje a nejvíc naráz (špičku si test nuluje sám).
    const soubeh = { ted: 0, spicka: 0 };
    const server = http.createServer(async (req, res) => {
      soubeh.ted += 1;
      soubeh.spicka = Math.max(soubeh.spicka, soubeh.ted);
      try {
        await obsluz(req, res);
      } finally {
        soubeh.ted -= 1;
      }
    });
    return new Promise((hotovo) => server.listen(0, '127.0.0.1', () => hotovo({
      server, volani, chovani, soubeh, url: `http://127.0.0.1:${server.address().port}`,
      kolik: (order) => volani.filter((v) => v.orderNumber === order.order_number).length,
    })));
  }

  async function eshop(klic, { balik = true, od = new Date(Date.now() - 60 * MIN), sklad: adresaSkladu = '', tajemstvi = TAJEMSTVI, identita = true, url } = {}) {
    const [s] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpz-${klic}-${r}`}, ${`Balík ${klic} ${r}`}, ${url ?? web.url}, TRUE,
              ${identita ? `Balík ${klic}` : ''}, ${identita ? 'noreply@balik-test.cz' : ''}, ${tajemstvi},
              ${adresaSkladu}, '{}', ${balik}, ${balik ? od : null})
      RETURNING *`;
    uklid.shops.push(s.id);
    return s;
  }

  /** Objednávka rovnou v databázi; `zbozi: false` = jen práce a doprava, `zaplacenoKartou` = paid_at (platbu ohlásil web). */
  async function objednavka(shop, {
    platba = 'Bankovní převod', stav = 'Přijata', vydejni = '12345', mail = email('jana'), tracking = '', zbozi = true, odeslano = false,
    zaplacenoKartou = null,
  } = {}) {
    poradi += 1;
    const id = `bpz${r}${poradi}`;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, pickup_point_id, pickup_point_name,
                               tracking_number, total_price, warehouse_sent_at, first_name, last_name, paid_at)
      VALUES (${id}, ${shop.id}, ${`bpz-${r}-${poradi}`}, ${stav}, ${platba}, ${mail}, ${vydejni}, ${vydejni ? 'Brno, trafika U Lípy' : ''},
              ${tracking}, 1000, ${odeslano ? new Date() : null}, 'Jana', 'Balíková', ${zaplacenoKartou})
      RETURNING *`;
    uklid.orders.push(id);
    const polozky = zbozi ? [['C123', 'Toner', 1000]] : [['PRACE', 'Práce pletařky', 900], ['DOPRAVA', 'Doprava', 100]];
    for (const [sku, nazev, cena] of polozky) {
      await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, ${sku}, ${nazev}, 1, ${cena})`;
    }
    return o;
  }

  /** Zálohovka k objednávce; zaplacená má spárovaný příchozí pohyb (`platba` Kč) z okamžiku `kdy`. */
  async function zalohova(order, { stav = 'Zaplacena', den = dnes, castka = 1000, platba = castka, kdy = new Date() } = {}) {
    poradi += 1;
    const id = `${order.id}zf`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id, amount, total_amount, currency, issue_date, paid_date, modified_at, source)
      VALUES (${id}, 'proforma', ${`ZF${r}${poradi}`}, ${stav}, ${order.shop_id}, ${order.id}, ${castka}, ${castka}, 'CZK', ${dnes},
              ${stav === 'Zaplacena' ? den : null}, ${kdy}, 'eshop')`;
    if (stav === 'Zaplacena' && platba) {
      await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, matched_invoice_id, matched_at)
        VALUES (${ucet.id}, ${`bpz-${r}-${poradi}`}, 'credit', ${platba}, 'CZK', ${den}, ${id}, ${kdy})`;
    }
    return id;
  }

  /** Vydaná (konečná) faktura k objednávce, jak ji vystaví vyřízení nebo nabídka po zaplacení. */
  async function vydanaFaktura(order) {
    poradi += 1;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id, amount, total_amount, currency, issue_date, paid_date, source)
      VALUES (${`${order.id}fa`}, 'issued', ${`FA${r}${poradi}`}, 'Zaplacena', ${order.shop_id}, ${order.id}, 1000, 1000, 'CZK', ${dnes}, ${dnes}, 'eshop')`;
  }

  /** Zaplacený převod bez čísla zásilky (zaplacený po zapnutí přepínače). */
  async function zaplacena(shop, volby = {}) {
    const o = await objednavka(shop, volby);
    await zalohova(o, volby.zaloha);
    return o;
  }

  /** Objednávka ze schválené nabídky (zakázka Dílny). `nabidka` = sloupce nabídky navíc. */
  async function zNabidky(shop, { zbozi = true, zaplaceno = true, nabidka = {} } = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: shop.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Balík ${r}`, jmeno: 'Jana Balíková',
      email: email('nabidka'), telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: 'SVETR', nazev: 'Svetr', pocet: 1, cenaZaKus: 1000, poznamka: '' }],
    });
    uklid.poptavky.push(p.id);
    const n = await zalozNabidku(sql, p.id);
    const o = await objednavka(shop, { zbozi, mail: email('nabidka') });
    await sql`UPDATE nabidky SET ${sql({
      stav: 'schvalena', rozhodnuto_at: new Date(), shop_order_id: o.id, zaplaceno_at: zaplaceno ? new Date() : null, ...nabidka,
    })} WHERE id = ${n.id}`;
    return { o, n, p };
  }

  const zaznam = async (o) => (await sql`SELECT * FROM podani_baliku WHERE order_id = ${o.id}`)[0];
  const cislo = async (o) => (await sql`SELECT tracking_number FROM shop_orders WHERE id = ${o.id}`)[0].tracking_number;
  const pusheK = (o) => pushe.filter((p) => p.url === `/ucetnictvi/objednavky/${o.id}`);
  const automat = (o, volby = {}) => podejBalikyPoZaplaceni(sql, log, { orderId: o.id, notify, ...volby });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 8, onnotice: () => {} });
    web = await zalozWeb();
    // Port, na kterém nic neposlouchá: web e-shopu „neodpovídá“.
    const docasny = http.createServer();
    zavrenyPort = await new Promise((hotovo) => docasny.listen(0, '127.0.0.1', () => hotovo(docasny.address().port)));
    await new Promise((hotovo) => docasny.close(hotovo));

    zap = await eshop('zap');
    vyp = await eshop('vyp', { balik: false });
    sklad = await eshop('sklad', { balik: false, sklad: 'sklad@balik-test.cz' });
    skladBezTajemstvi = await eshop('sklad-bt', { balik: false, sklad: 'sklad@balik-test.cz', tajemstvi: '' });
    skladBezZnacky = await eshop('sklad-bz', { balik: false, sklad: 'sklad@balik-test.cz', identita: false });
    skladBezWebu = await eshop('sklad-bw', { balik: false, sklad: 'sklad@balik-test.cz', url: `http://127.0.0.1:${zavrenyPort}` });
    bezZnacky = await eshop('bz', { balik: false, identita: false });
    [ucet] = await sql`INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpz ${r}`}, ${`bpz${r}`}, 'CZK') RETURNING id`;
    zk = zakazkyKTestu(sql);
  });

  after(async () => {
    if (!sql) return;
    const ids = uklid.orders;
    await sql`DELETE FROM notification_log WHERE event_type IN (${UDALOST_PUSH}, 'nabidka_po_zaplaceni') AND event_key LIKE ANY(${ids.map((i) => `${i}:%`)})`;
    // Zadržené objednávky ranního běhu expedice (oznamPozastavene, klíč = id objednávky).
    await sql`DELETE FROM notification_log WHERE event_type = 'expedice_blokovana' AND event_key = ANY(${ids})`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${ucet?.id ?? 0}`;
    await sql`DELETE FROM accounting_bank_accounts WHERE id = ${ucet?.id ?? 0}`;
    if (ids.length) {
      await sql`UPDATE accounting_invoices SET proforma_invoice_id = NULL WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${ids})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${ids})`;
    }
    await sql`DELETE FROM crm_contacts WHERE email LIKE ${`%-${r}@balik-test.cz`}`;
    await zk?.uklid();
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
    await new Promise((hotovo) => web.server.close(hotovo));
  });

  // ── Automat po zaplacení ──

  test('zaplaceno po zapnutí: jedno volání, číslo zásilky uložené, podruhé nic', async () => {
    const o = await zaplacena(zap);
    const [v] = await automat(o);
    assert.equal(v.vysledek, 'podano', JSON.stringify(v));
    assert.equal(web.kolik(o), 1);
    const [volani] = web.volani.filter((x) => x.orderNumber === o.order_number);
    assert.deepEqual([volani.tajemstvi, volani.email], [TAJEMSTVI, o.email], 'tajemství e-shopu a e-mail zákazníka');
    assert.equal(v.tracking, await cislo(o));
    assert.equal(v.cislo, (await cislo(o)).toUpperCase());
    const z = await zaznam(o);
    assert.deepEqual([z.pokusu, z.kod, z.chyba, z.zdroj, z.podano_at instanceof Date], [1, '', '', 'automat', true]);

    assert.deepEqual(await automat(o), [], 's číslem zásilky už kandidát není');
    assert.equal(web.kolik(o), 1);
    assert.equal(pusheK(o).length, 0);
  });

  test('nic se nestane: platba před zapnutím, stará platba, nezaplaceno, storno, vyřízená, ve skladu, bez zboží, nabídka bez zaplaceno_at, vypnutý přepínač, nedoplaceno, jiná platba, číslo zásilky', async () => {
    const pripady = {
      'platba před zapnutím': await zaplacena(zap, { zaloha: { kdy: new Date(Date.now() - 120 * MIN) } }),
      'den platby starší 14 dní': await zaplacena(zap, { zaloha: { den: pridejDny(dnes, -15) } }),
      nezaplaceno: await zaplacena(zap, { zaloha: { stav: 'Nezaplacena' } }),
      storno: await zaplacena(zap, { stav: 'Stornována' }),
      'čeká na platbu': await zaplacena(zap, { stav: 'Čeká na platbu' }),
      vyrizena: await zaplacena(zap, { stav: 'Vyřízena' }),
      'už ve skladu': await zaplacena(zap, { odeslano: true }),
      'vypnutý přepínač': await zaplacena(vyp),
      nedoplaceno: await zaplacena(zap, { zaloha: { castka: 1000, platba: 500 } }),
      karta: await objednavka(zap, { platba: 'Platba kartou', stav: 'Zaplaceno' }),
      dobirka: await objednavka(zap, { platba: 'Dobírka' }),
      's číslem zásilky': await zaplacena(zap, { tracking: 'Z1234567890' }),
      'neplatné číslo': await zaplacena(zap, { tracking: 'viz poznámka' }),
    };
    const bezZbozi = await zNabidky(zap, { zbozi: false });
    await zalohova(bezZbozi.o);
    pripady['bez zboží'] = bezZbozi.o;
    const nezaplacenaNabidka = await zNabidky(zap, { zaplaceno: false });
    await zalohova(nezaplacenaNabidka.o);
    pripady['nabídka bez zaplaceno_at'] = nezaplacenaNabidka.o;

    for (const [nazev, o] of Object.entries(pripady)) {
      const v = await automat(o);
      assert.ok(v.every((x) => x.vysledek === 'prekazka' && x.prekazka === 'nedoplaceno'), `${nazev}: ${JSON.stringify(v)}`);
      assert.equal(web.kolik(o), 0, `${nazev}: web se nevolal`);
      assert.equal(await zaznam(o), undefined, `${nazev}: bez záznamu`);
      assert.equal(pusheK(o).length, 0, `${nazev}: bez pushe`);
    }
    // Nedoplacený převod je kandidát, ale tiše se přeskočí.
    assert.deepEqual((await automat(pripady.nedoplaceno)).map((x) => [x.vysledek, x.prekazka]), [['prekazka', 'nedoplaceno']]);
    assert.equal((await cislo(pripady['s číslem zásilky'])), 'Z1234567890', 'číslo zůstalo');
  });

  test('ruční Zaplacena bez spárovaného příjmu: starý den platby s čerstvou úpravou zálohovky ne, dnešní ano', async () => {
    // Odeslání e-mailem, úprava nebo projekt přepíšou modified_at i staré
    // ruční platbě; zapnutí přepínače (před hodinou) je dnes nebo včera.
    const stara = await zaplacena(zap, { zaloha: { den: pridejDny(dnes, -2), platba: 0 } });
    assert.deepEqual(await automat(stara), [], 'stará ruční platba nic nespustí');
    assert.equal(web.kolik(stara), 0);
    assert.equal(await zaznam(stara), undefined);

    const dnesni = await zaplacena(zap, { zaloha: { platba: 0 } });
    assert.equal((await automat(dnesni))[0]?.vysledek, 'podano', 'ruční Zaplacena dnes');
    // Spárovaný příjem od zapnutí platí i se starším dnem platby (dodatečné párování).
    const sparovana = await zaplacena(zap, { zaloha: { den: pridejDny(dnes, -2) } });
    assert.equal((await automat(sparovana))[0]?.vysledek, 'podano', 'spárovaný příjem');
    assert.equal(web.kolik(dnesni) + web.kolik(sparovana), 2);
  });

  test('HTTP 502: pokus 1 chyba-webu, před 30 minutami znovu ne, pak ano, po třech konec a jeden push', async () => {
    const o = await zaplacena(zap);
    web.chovani.set(o.order_number, { status: 502 });
    const t0 = Date.now();
    const kdy = (min) => new Date(t0 + min * MIN);

    const [v1] = await automat(o, { now: kdy(0) });
    assert.deepEqual([v1.vysledek, v1.kod, v1.chyba], ['chyba', 'chyba-webu', 'Zásilkovna vrátila 502']);
    let z = await zaznam(o);
    assert.deepEqual([z.pokusu, z.kod, z.chyba, z.podano_at], [1, 'chyba-webu', 'Zásilkovna vrátila 502', null]);
    assert.equal(pusheK(o).length, 0, 'po prvním pokusu bez pushe');

    assert.deepEqual(await automat(o, { now: kdy(29) }), [], 'před 30 minutami ne');
    assert.equal(web.kolik(o), 1);
    assert.equal((await automat(o, { now: kdy(31) }))[0].kod, 'chyba-webu');
    assert.equal(web.kolik(o), 2);
    assert.deepEqual(await automat(o, { now: kdy(31 + 59) }), [], 'druhý odstup 60 minut');
    assert.equal((await automat(o, { now: kdy(31 + 61) }))[0].kod, 'chyba-webu');
    assert.equal(web.kolik(o), 3);
    z = await zaznam(o);
    assert.equal(z.pokusu, MAX_AUTO_POKUSU);
    assert.deepEqual(await automat(o, { now: kdy(600) }), [], 'po třech pokusech konec');
    assert.equal(web.kolik(o), 3);

    const p = pusheK(o);
    assert.equal(p.length, 1, 'jeden push');
    assert.equal(p[0].title, `Balík se nepodal (${zap.name}): objednávka #${o.order_number}`);
    assert.equal(p[0].body, 'Platba je přijatá, ale balík Zásilkovny nevznikl: Zásilkovna vrátila 502. Podejte ho ikonou na detailu objednávky.');
    assert.deepEqual([p[0].typ, p[0].shopId], ['expedice', zap.id]);
  });

  test('HTTP 422: odmítnuto, hned jeden push a znovu se nezkouší', async () => {
    const o = await zaplacena(zap);
    web.chovani.set(o.order_number, { status: 422, chyba: 'Objednávka nemá výdejní místo.' });
    const [v] = await automat(o);
    assert.deepEqual([v.vysledek, v.kod, v.chyba], ['chyba', 'odmitnuto', 'Objednávka nemá výdejní místo']);
    assert.equal(pusheK(o).length, 1);
    assert.match(pusheK(o)[0].body, /nevznikl: Objednávka nemá výdejní místo\. Podejte/);
    assert.deepEqual(await automat(o, { now: new Date(Date.now() + 300 * MIN) }), []);
    assert.equal(web.kolik(o), 1);
    assert.equal((await zaznam(o)).kod, 'odmitnuto');
  });

  test('HTTP 502 „Balík se nepodařilo podat“: nejisté, hned jeden push, automat znovu nezkouší, ikona varuje a podá', async () => {
    // Web zásilku zkusil založit, ale číslo v One SEIL nevidí: v Zásilkovně
    // mohla vzniknout (selhal jen PATCH čísla) a další žádost by založila druhou.
    const o = await zaplacena(zap);
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA });
    const [v] = await automat(o);
    assert.deepEqual([v.vysledek, v.kod, v.chyba], ['chyba', 'nejiste', NEJISTA_CHYBA]);
    assert.equal(kodProAdresu(v), 'nejiste');
    const z = await zaznam(o);
    assert.deepEqual([z.kod, z.chyba, z.pokusu, z.zdroj], ['nejiste', NEJISTA_CHYBA, 1, 'automat']);
    const p = pusheK(o);
    assert.equal(p.length, 1, 'push hned po prvním pokusu');
    assert.equal(p[0].title, `Balík nepotvrzený (${zap.name}): objednávka #${o.order_number}`);
    assert.equal(p[0].body, `Platba je přijatá, ale web e-shopu balík nepotvrdil (${NEJISTA_CHYBA}) a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou na detailu objednávky; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`);
    assert.equal(p[0].body, pushPoNejistem(NEJISTA_CHYBA));
    assert.deepEqual(await automat(o, { now: new Date(Date.now() + 600 * MIN) }), [], 'automat nejistý výsledek sám neopakuje');
    assert.equal(web.kolik(o), 1);
    assert.equal(pusheK(o).length, 1);

    // Ikona jde (rozhoduje obsluha), okno i řádek Balík varují a radí podle toho, jestli zásilka vznikla.
    const s = await stavBalikuProDetail(sql, o);
    assert.equal(s.stav, 'podat');
    assert.ok(s.otazka.endsWith(` skončil chybou: ${NEJISTA_CHYBA}. ${OTAZKA_PO_NEJISTEM}`), s.otazka);
    assert.ok(s.otazka.startsWith('Web e-shopu založí zásilku na výdejní místo Brno, trafika U Lípy. Štítek pak otevřete touto ikonou. Předchozí pokus ('), s.otazka);
    assert.equal(s.upozorneni, RADEK_PO_NEJISTEM);
    web.chovani.delete(o.order_number);
    // Ikona projde jen s pořadím pokusu, před kterým okno varovalo (pole
    // nejisty_pokus): bez něj nebo s jiným pořadím web nevolá a záznam zůstane.
    assert.equal(s.nejistyPokus, '1');
    for (const potvrzenyNejisty of [undefined, null, '', '0', '2', ' x ']) {
      const bez = await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty });
      assert.deepEqual([bez.vysledek, bez.prekazka, bez.kod, bez.chyba], ['prekazka', 'nejiste-mezitim', 'nejiste', NEJISTA_CHYBA], String(potvrzenyNejisty));
      assert.equal(kodProAdresu(bez), 'nejiste-mezitim');
    }
    // Automat, expedice ani vyřízení neprojdou ani s pořadím pokusu.
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'expedice', potvrzenyNejisty: '1' })).prekazka, 'nejiste');
    assert.equal(web.kolik(o), 1, 'bez varování ikona web nevolá');
    assert.deepEqual([(await zaznam(o)).kod, (await zaznam(o)).pokusu, (await zaznam(o)).zdroj], ['nejiste', 1, 'automat'], 'záznam beze změny');
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: s.nejistyPokus })).vysledek, 'podano');
    assert.equal(web.kolik(o), 2);
    assert.equal((await stavBalikuProDetail(sql, o)).upozorneni, '', 'se štítkem bez varování');
    assert.equal((await stavBalikuProDetail(sql, o)).nejistyPokus, '');

    // 502 před pokusem o zásilku (web objednávku nenačetl) je dál přechodná chyba.
    const nenactena = await zaplacena(zap);
    web.chovani.set(nenactena.order_number, { status: 502, chyba: 'Objednávku se nepodařilo načíst: error' });
    assert.equal((await automat(nenactena))[0].kod, 'chyba-webu');
    assert.equal(pusheK(nenactena).length, 0);
    assert.equal((await stavBalikuProDetail(sql, nenactena)).upozorneni, '');
  });

  test('bez výdejního místa nebo e-mailu: web se nevolá, jeden push, dál nic', async () => {
    for (const [kod, volby, vzor] of [
      ['bez-vydejniho-mista', { vydejni: '' }, /nemá výdejní místo Zásilkovny/],
      ['bez-emailu', { mail: '' }, /nemá e-mail zákazníka/],
    ]) {
      const o = await zaplacena(zap, volby);
      const [v] = await automat(o);
      assert.deepEqual([v.vysledek, v.prekazka], ['prekazka', kod]);
      assert.equal(web.kolik(o), 0);
      const z = await zaznam(o);
      assert.deepEqual([z.kod, z.pokusu, z.posledni_pokus_at], [kod, 0, null], 'zapsáno bez pokusu');
      assert.equal(pusheK(o).length, 1);
      assert.match(pusheK(o)[0].body, vzor);
      assert.deepEqual(await automat(o, { now: new Date(Date.now() + 120 * MIN) }), [], 'ohlášené se dál nezkouší');
      assert.equal(pusheK(o).length, 1);
    }
  });

  test('chybí tajemství e-shopu: nastavení, web se nevolá, hned jeden push', async () => {
    const shop = await eshop('bt', { tajemstvi: '' });
    const o = await zaplacena(shop);
    const [v] = await automat(o);
    assert.deepEqual([v.vysledek, v.kod, v.chyba], ['chyba', 'nastaveni', 'E-shop nemá tajemství pro podání balíku']);
    assert.equal(web.volani.filter((x) => x.orderNumber === o.order_number).length, 0);
    assert.equal((await zaznam(o)).pokusu, 1);
    assert.equal(pusheK(o).length, 1);
    assert.match(pusheK(o)[0].body, /Nastavení → Eshopy/);
  });

  test('timeout: bez-odpovedi, ruční pokus do 5 minut probíhá a web nevolá, po nich projde', async () => {
    const o = await zaplacena(zap);
    const timeout = (lg, brand, order) => pozadejEshopOPodaniBaliku(lg, brand, order, {
      fetchImpl: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
    });
    const t0 = Date.now();
    const [v] = await automat(o, { pozadej: timeout, now: new Date(t0) });
    assert.deepEqual([v.vysledek, v.kod, v.chyba], ['chyba', 'bez-odpovedi', 'The operation was aborted due to timeout']);
    assert.equal((await zaznam(o)).kod, 'bez-odpovedi');
    assert.equal(pusheK(o).length, 0, 'první timeout bez pushe');

    const rucne = await podejBalik(sql, log, o.id, { zdroj: 'rucne', cekat: true, now: new Date(t0 + 2 * MIN) });
    assert.deepEqual([rucne.vysledek, rucne.kod], ['probiha', 'bez-odpovedi']);
    assert.equal(kodProAdresu(rucne), 'probiha');
    assert.equal(web.kolik(o), 0);
    const stav = await stavBalikuProDetail(sql, o, { now: new Date(t0 + 2 * MIN) });
    assert.equal(stav.stav, 'probiha');

    const pozdeji = await podejBalik(sql, log, o.id, { zdroj: 'rucne', cekat: true, now: new Date(t0 + 6 * MIN) });
    assert.equal(pozdeji.vysledek, 'podano');
    assert.equal(web.kolik(o), 1);
    const z = await zaznam(o);
    assert.deepEqual([z.pokusu, z.kod, z.zdroj], [2, '', 'rucne']);
  });

  test('web neodpovídá vůbec (spojení odmítnuto): bez-odpovedi', async () => {
    const shop = await eshop('nw', { url: `http://127.0.0.1:${zavrenyPort}` });
    const o = await zaplacena(shop);
    const [v] = await automat(o);
    assert.deepEqual([v.vysledek, v.kod], ['chyba', 'bez-odpovedi']);
    assert.ok(v.chyba, 'text chyby z fetch');
  });

  test('pomalý běh automatu: každý pokus nese čas své žádosti, ne začátku běhu', async () => {
    // Den platby za 20 dní a now o 20 dní dál: běh vezme jen tyhle dvě
    // objednávky, ostatní z testů mají den platby mimo okno 14 dní.
    const den = pridejDny(dnes, 20);
    const prvni = await zaplacena(zap, { zaloha: { den } });
    const druha = await zaplacena(zap, { zaloha: { den } });
    const pomaly = async (_lg, _brand, order) => {
      if (order.id === prvni.id) await new Promise((hotovo) => setTimeout(hotovo, 1200));
      return { ok: false, httpStatus: 502, error: 'Zásilkovna vrátila 502' };
    };
    const v = await podejBalikyPoZaplaceni(sql, log, { now: new Date(Date.now() + 20 * 24 * 60 * MIN), notify, pozadej: pomaly });
    assert.deepEqual(v.map((x) => [x.orderId, x.kod]), [[prvni.id, 'chyba-webu'], [druha.id, 'chyba-webu']]);
    const [z1, z2] = [await zaznam(prvni), await zaznam(druha)];
    // Čas začátku běhu by zkrátil 5minutovou ochranu po timeoutu i odstup
    // o dobu, kterou běh čekal na web u předchozích objednávek.
    assert.ok(z2.posledni_pokus_at - z1.posledni_pokus_at >= 1100,
      `druhý pokus až po prvním: ${z1.posledni_pokus_at.toISOString()}, ${z2.posledni_pokus_at.toISOString()}`);
  });

  test('souběh: dva podejBalik naráz zavolají web jednou', async () => {
    const bezCekani = await zaplacena(zap);
    web.chovani.set(bezCekani.order_number, { status: 200, zdrzeni: 300 });
    const dva = await Promise.all([1, 2].map(() => podejBalik(sql, log, bezCekani.id, { automat: true })));
    assert.deepEqual(dva.map((v) => v.vysledek).sort(), ['podano', 'probiha']);
    assert.equal(web.kolik(bezCekani), 1);

    const sCekanim = await zaplacena(zap);
    web.chovani.set(sCekanim.order_number, { status: 200, zdrzeni: 300 });
    const oba = await Promise.all([1, 2].map(() => podejBalik(sql, log, sCekanim.id, { cekat: true, zdroj: 'rucne' })));
    assert.deepEqual(oba.map((v) => v.vysledek).sort(), ['podano', 'uz-ma']);
    assert.equal(oba[0].cislo, oba[1].cislo);
    assert.equal(web.kolik(sCekanim), 1);
  });

  test('souběžná podání: nejvýš MAX_SOUBEZNYCH_PODANI naráz, další čekají bez spojení a nic neuvízne', async () => {
    const objednavky = [];
    for (let i = 0; i < 6; i += 1) objednavky.push(await zaplacena(vyp));
    let bezi = 0;
    let nejvic = 0;
    const pomaly = async (lg, brand, order) => {
      bezi += 1;
      nejvic = Math.max(nejvic, bezi);
      try {
        await pockej(150);
        return await pozadejEshopOPodaniBaliku(lg, brand, order);
      } finally {
        bezi -= 1;
      }
    };
    // Malý pool jako vytížená aplikace: šest transakcí se zámkem by bez
    // stropu obsadilo všech pět spojení a dotazy podání by čekaly navždy.
    const maly = postgres(lokalniDatabaze(), { max: 5, onnotice: () => {} });
    let uviznuti;
    try {
      const vysledky = await Promise.race([
        Promise.all(objednavky.map((o) => podejBalik(maly, log, o.id, { cekat: true, zdroj: 'rucne', pozadej: pomaly }))),
        new Promise((_, chyba) => { uviznuti = setTimeout(() => chyba(new Error('podání uvízla (pool bez volného spojení)')), 15_000); }),
      ]);
      assert.deepEqual(vysledky.map((v) => v.vysledek), Array(6).fill('podano'));
    } finally {
      clearTimeout(uviznuti);
      await maly.end({ timeout: 1 });
    }
    assert.equal(nejvic, MAX_SOUBEZNYCH_PODANI, 'víc naráz ne, ale strop se využije');
    assert.deepEqual(stavSoubeznychPodani(), { bezi: 0, ceka: 0 }, 'místa se vrátila');
    for (const o of objednavky) assert.equal(web.kolik(o), 1);

    // Chyba uvnitř podání (databáze) místo taky vrátí.
    const spatnySql = Object.assign(async () => { throw new Error('databáze spadla'); }, {
      begin: async () => { throw new Error('databáze spadla'); },
    });
    await assert.rejects(podejBalik(spatnySql, log, objednavky[0].id, { cekat: true }), /databáze spadla/);
    assert.deepEqual(stavSoubeznychPodani(), { bezi: 0, ceka: 0 });
  });

  test('ikona bez kontroly pokrytí: nedoplacený převod podá, nezaplacený nikdy', async () => {
    const nedoplaceny = await zaplacena(zap, { zaloha: { castka: 1000, platba: 400 } });
    assert.equal((await podejBalik(sql, log, nedoplaceny.id, { cekat: true })).vysledek, 'podano');
    const nezaplaceny = await zaplacena(vyp, { zaloha: { stav: 'Nezaplacena' } });
    const v = await podejBalik(sql, log, nezaplaceny.id, { cekat: true });
    assert.deepEqual([v.vysledek, v.prekazka], ['prekazka', 'nezaplaceno']);
    const karta = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Přijata' });
    assert.equal((await podejBalik(sql, log, karta.id, { cekat: true })).prekazka, 'nezaplaceno');
    assert.equal(web.kolik(nezaplaceny) + web.kolik(karta), 0);
    assert.equal((await podejBalik(sql, log, `neni-${r}`, { cekat: true })).prekazka, 'nenalezena');
  });

  test('karta s ohlášenou platbou (paid_at) je zaplacená i ve stavu Přijata', async () => {
    // Obsluha kartě stav Zaplaceno nastavit neumí: uložení detailu ho přepíše na Přijata, paid_at zůstane.
    const prepsana = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Přijata', zaplacenoKartou: new Date() });
    const s = await stavBalikuProDetail(sql, prepsana);
    assert.deepEqual([s.stav, s.prekazka], ['podat', '']);
    assert.equal((await podejBalik(sql, log, prepsana.id, { cekat: true, zdroj: 'rucne' })).vysledek, 'podano');
    assert.equal(web.kolik(prepsana), 1);

    const bezPlatby = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Přijata' });
    assert.deepEqual([(await stavBalikuProDetail(sql, bezPlatby)).titulek, (await podejBalik(sql, log, bezPlatby.id, { cekat: true })).prekazka],
      ['Štítek až po zaplacení: platba kartou zatím neprošla.', 'nezaplaceno']);
    const neprosla = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Platba se nezdařila', zaplacenoKartou: new Date() });
    assert.equal((await podejBalik(sql, log, neprosla.id, { cekat: true })).prekazka, 'nezaplaceno', 'Platba se nezdařila platí dál');
    assert.equal(web.kolik(bezPlatby) + web.kolik(neprosla), 0);
  });

  // ── Háček po zaplacení ──

  test('stažení z Fio spustí krok balíku', async () => {
    const o = await zaplacena(zap);
    // Stažení jde přes všechny objednávky v databázi: jiný web než falešný se nevolá nikdy.
    const cizi = [];
    const hlidany = (lg, brand, order) => {
      if (!String(brand?.url ?? '').startsWith(web.url)) {
        cizi.push(brand?.url);
        return { ok: false, error: 'cizí web se z testu nevolá' };
      }
      return pozadejEshopOPodaniBaliku(lg, brand, order);
    };
    const v = await stahniZFio(sql, { tokeny: [], log, poZaplaceni: { notify, pozadejBalik: hlidany, odesliFakturu: posta, pozadejOdpis: async () => ({ ok: true }) } });
    assert.deepEqual(cizi, []);
    assert.ok(Array.isArray(v.faktury));
    assert.equal(web.kolik(o), 1);
    assert.match(await cislo(o), /^Z\d+$/);
    assert.equal((await zaznam(o)).zdroj, 'automat');
  });

  test('objednávka z nabídky: nejdřív faktura, pak balík; poZaplaceniBezChyby vrací faktury', async () => {
    const { o } = await zNabidky(zap, { zaplaceno: false });
    await zalohova(o);
    const faktury = await poZaplaceniBezChyby(sql, log, { orderId: o.id, notify, odesliFakturu: posta });
    assert.deepEqual(faktury.map((f) => [f.orderId, f.vysledek, f.email]), [[o.id, 'vystavena', 'odeslan']]);
    assert.equal(web.kolik(o), 1, 'balík až po faktuře (zaplaceno_at)');
    assert.match(await cislo(o), /^Z\d+$/);
  });

  test('chyba kroku balíku poZaplaceniBezChyby nerozbije', async () => {
    const padajici = await zaplacena(zap);
    const vysledek = await poZaplaceniBezChyby(sql, log, {
      orderId: padajici.id, notify, odesliFakturu: posta, pozadejBalik: () => { throw new Error('web spadl'); },
    });
    assert.deepEqual(vysledek, []);
    assert.deepEqual([(await zaznam(padajici)).kod, (await zaznam(padajici)).chyba], ['bez-odpovedi', 'web spadl']);

    const bezMista = await zaplacena(zap, { vydejni: '' });
    const spadlyPush = async () => { throw new Error('push spadl'); };
    assert.deepEqual(await poZaplaceniBezChyby(sql, log, { orderId: bezMista.id, notify: spadlyPush, odesliFakturu: posta }), []);
    assert.equal((await zaznam(bezMista)).kod, 'bez-vydejniho-mista');

    const bezIdentity = await zaplacena(zap);
    const vysledek2 = await poZaplaceniBezChyby(sql, log, {
      orderId: bezIdentity.id, notify, odesliFakturu: posta, znacka: async () => { throw new Error('E-shop 1 nemá vyplněnou identitu e-mailů: url'); },
    });
    assert.deepEqual(vysledek2, []);
    assert.deepEqual([(await zaznam(bezIdentity)).kod, (await zaznam(bezIdentity)).chyba], ['nastaveni', 'E-shop 1 nemá vyplněnou identitu e-mailů: url']);
    assert.equal(web.kolik(bezIdentity), 0);
  });

  test('webhook banky: balík na pozadí, odpověď na web nečeká', async () => {
    const o = await zaplacena(zap);
    let hotovo;
    const dokonceno = new Promise((resolve) => { hotovo = resolve; });
    const pomaly = async (lg, brand, order) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const v = await pozadejEshopOPodaniBaliku(lg, brand, order);
      hotovo();
      return v;
    };
    const zacatek = Date.now();
    const faktury = await poZaplaceniBezChyby(sql, log, { orderId: o.id, notify, odesliFakturu: posta, pozadejBalik: pomaly, baliky: 'na-pozadi' });
    assert.deepEqual(faktury, []);
    assert.ok(Date.now() - zacatek < 400, 'vrátilo se dřív, než web odpověděl');
    assert.equal(await cislo(o), '');
    await dokonceno;
    for (let i = 0; i < 50 && !(await cislo(o)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(await cislo(o), /^Z\d+$/);
  });

  test('na pozadí jen jeden běh naráz: požadavek během běhu si připlánuje další a ten vezme novou platbu', async () => {
    // Předchozí test mohl běh na pozadí ještě dokončovat.
    await pockej(200);
    const prvni = await zaplacena(zap);
    let pustit;
    const pusteno = new Promise((resolve) => { pustit = resolve; });
    let zacal;
    const vPrvnim = new Promise((resolve) => { zacal = resolve; });
    let bezi = 0;
    let nejvic = 0;
    const volani = [];
    const pozadej = async (lg, brand, order) => {
      bezi += 1;
      nejvic = Math.max(nejvic, bezi);
      volani.push(order.id);
      try {
        if (order.id === prvni.id) { zacal(); await pusteno; }
        return await pozadejEshopOPodaniBaliku(lg, brand, order);
      } finally {
        bezi -= 1;
      }
    };
    const naPozadi = (o) => poZaplaceniBezChyby(sql, log, { orderId: o.id, notify, odesliFakturu: posta, pozadejBalik: pozadej, baliky: 'na-pozadi' });
    let druha;
    try {
      await naPozadi(prvni);
      await vPrvnim;
      // Dávka webhooků banky, zatímco první běh visí na webu.
      druha = await zaplacena(zap);
      assert.deepEqual(await naPozadi(druha), [], 'webhook nečeká');
      await naPozadi(druha);
      await pockej(300);
      assert.deepEqual(volani.filter((id) => id === prvni.id || id === druha.id), [prvni.id], 'druhý běh čeká, až první doběhne');
    } finally {
      pustit();
    }
    for (let i = 0; i < 100 && !(await cislo(druha)); i++) await pockej(20);
    assert.match(await cislo(prvni), /^Z\d+$/);
    assert.match(await cislo(druha), /^Z\d+$/, 'připlánovaný běh vzal platbu, která přišla během prvního');
    assert.deepEqual(volani.filter((id) => id === prvni.id || id === druha.id), [prvni.id, druha.id]);
    assert.equal(nejvic, 1, 'běhy na pozadí se nepřekrývají');
    assert.equal(web.kolik(druha), 1);
  });

  test('stažení z Fio: pokus o balík nese skutečný čas žádosti, ne začátek stažení', async () => {
    const o = await zaplacena(zap);
    const pred = Date.now();
    // now stažení 10 minut zpátky: tolik může trvat Fio (3 tokeny po 60 s) a odpis skladu před krokem balíku.
    await stahniZFio(sql, {
      tokeny: [], log, now: new Date(pred - 10 * MIN),
      poZaplaceni: { orderId: o.id, notify, odesliFakturu: posta, pozadejOdpis: async () => ({ ok: true }) },
    });
    assert.equal(web.kolik(o), 1);
    const z = await zaznam(o);
    assert.ok(z.posledni_pokus_at.getTime() >= pred - 1000, `pokus ${z.posledni_pokus_at.toISOString()}, žádost nejdřív ${new Date(pred).toISOString()}`);

    // Testy si čas kroku balíku nastaví volbou nowBaliku.
    const jina = await zaplacena(zap);
    const cas = new Date(pred + 3 * MIN);
    await poZaplaceniBezChyby(sql, log, { orderId: jina.id, notify, odesliFakturu: posta, nowBaliku: cas });
    const odchylka = (await zaznam(jina)).posledni_pokus_at.getTime() - cas.getTime();
    assert.ok(odchylka >= 0 && odchylka < 1000, `čas pokusu z nowBaliku (+ doba běhu), odchylka ${odchylka} ms`);
  });

  // ── Stav ikony na detailu ──

  test('stav ikony: štítek, podat, nelze, právě se podává', async () => {
    const sCislem = await zaplacena(vyp, { tracking: 'Z1234567890' });
    let s = await stavBalikuProDetail(sql, sCislem);
    assert.deepEqual([s.stav, s.cislo, s.zobrazeni, s.titulek, s.otazka, s.adresa],
      ['stitek', 'Z1234567890', 'Z 123 456 7890', 'Štítek Zásilkovny Z 123 456 7890', '', `/ucetnictvi/objednavky/${sCislem.id}/stitek`]);

    const nezaplacenySCislem = await zaplacena(vyp, { tracking: 'Z1234567891', zaloha: { stav: 'Nezaplacena' } });
    s = await stavBalikuProDetail(sql, nezaplacenySCislem);
    assert.deepEqual([s.stav, s.otazka, s.ano, s.prekazka], ['stitek', 'Objednávka ještě není zaplacená. Štítek otevřít i tak?', 'Otevřít štítek', 'nezaplaceno']);

    const nezaplaceny = await zaplacena(vyp, { zaloha: { stav: 'Nezaplacena' } });
    s = await stavBalikuProDetail(sql, nezaplaceny);
    assert.deepEqual([s.stav, s.titulek, s.prekazka, s.adresa], ['nelze', 'Štítek až po zaplacení: zálohová faktura není zaplacená.', 'nezaplaceno', '']);

    const kPodani = await zaplacena(vyp);
    s = await stavBalikuProDetail(sql, kPodani);
    assert.deepEqual([s.stav, s.nadpis, s.ano, s.posledni, s.adresa],
      ['podat', 'Podat balík do Zásilkovny?', 'Podat balík', null, `/ucetnictvi/objednavky/${kPodani.id}/podat-balik`]);
    assert.equal(s.otazka, 'Web e-shopu založí zásilku na výdejní místo Brno, trafika U Lípy. Štítek pak otevřete touto ikonou.');

    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${kPodani.id}, 1, 'chyba-webu', 'HTTP 502', '2026-12-16T08:41:00Z', 'automat')`;
    s = await stavBalikuProDetail(sql, kPodani);
    assert.equal(s.otazka, 'Web e-shopu založí zásilku na výdejní místo Brno, trafika U Lípy. Štítek pak otevřete touto ikonou. Předchozí pokus (16. 12. 2026 9:41) skončil chybou: HTTP 502.');
    assert.deepEqual({ ...s.posledni, at: s.posledni.at.toISOString() },
      { kod: 'chyba-webu', chyba: 'HTTP 502', at: '2026-12-16T08:41:00.000Z', zdroj: 'automat', pokusu: 1, podanoAt: null });

    await sql`UPDATE podani_baliku SET kod = 'bez-odpovedi', chyba = 'fetch failed', posledni_pokus_at = '2026-12-16T08:41:00Z' WHERE order_id = ${kPodani.id}`;
    assert.equal((await stavBalikuProDetail(sql, kPodani, { now: new Date('2026-12-16T08:44:00Z') })).stav, 'probiha');
    s = await stavBalikuProDetail(sql, kPodani, { now: new Date('2026-12-16T08:47:00Z') });
    assert.equal(s.stav, 'podat');
    assert.match(s.otazka, /skončil chybou: fetch failed\. Pokud balík v Zásilkovně už vznikl, nový nezakládejte\.$/);

    const dobirka = await objednavka(vyp, { platba: 'Dobírka' });
    assert.equal((await stavBalikuProDetail(sql, dobirka)).stav, 'podat', 'dobírka vždy');
    const karta = await objednavka(vyp, { platba: 'Platba kartou' });
    assert.equal((await stavBalikuProDetail(sql, karta)).titulek, 'Štítek až po zaplacení: platba kartou zatím neprošla.');
    const storno = await objednavka(vyp, { platba: 'Dobírka', stav: 'Stornována' });
    assert.equal((await stavBalikuProDetail(sql, storno)).titulek, 'Objednávka je stornovaná, balík se nepodává.');
    const neplatne = await zaplacena(vyp, { tracking: 'viz poznámka' });
    assert.deepEqual([(await stavBalikuProDetail(sql, neplatne)).stav, (await stavBalikuProDetail(sql, neplatne)).prekazka], ['nelze', 'neplatne-cislo']);
    const bezMista = await zaplacena(vyp, { vydejni: '' });
    assert.equal((await stavBalikuProDetail(sql, bezMista)).prekazka, 'bez-vydejniho-mista');
    assert.equal((await stavBalikuProDetail(sql, { id: `neni-${r}` })).prekazka, 'nenalezena');
  });

  test('stav pro vyřízení: co s balíkem udělá ruční vyřízení, a vyřízení se tak opravdu chová', async () => {
    // priVyrizeni pro otázku okna Vyřízena (src/stav-objednavky.js): pořadí jako provedPodani se zdrojem 'vyrizeni'.
    const T0 = '2026-12-16T08:41:00Z';
    const VOKNE = new Date('2026-12-16T08:44:00Z');
    const POOKNE = new Date('2026-12-16T08:47:00Z');
    const pro = (s) => [s.stav, s.priVyrizeni, s.prekazkaVyrizeni, s.cekaDo ? s.cekaDo.toISOString() : null];
    const vyridit = (o, now) => podejBalik(sql, log, o.id, { cekat: true, zdroj: 'vyrizeni', now });

    // Se štítkem vyřízení balík nežádá; neplatné číslo, storno a nezaplacený převod jsou překážka i pro vyřízení.
    assert.deepEqual(pro(await stavBalikuProDetail(sql, await zaplacena(vyp, { tracking: 'Z1234567894' }))), ['stitek', '', '', null]);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, await zaplacena(vyp, { tracking: 'viz poznámka' }))), ['nelze', 'nelze', 'neplatne-cislo', null]);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, await objednavka(vyp, { platba: 'Dobírka', stav: 'Stornována' }))), ['nelze', 'nelze', 'storno', null]);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, await zaplacena(vyp, { zaloha: { stav: 'Nezaplacena' } }))), ['nelze', 'nelze', 'nezaplaceno', null]);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, { id: `neni-${r}` })), ['nelze', 'nelze', 'nenalezena', null]);

    // Karta bez potvrzené platby: ikona šedá (nezaplaceno), vyřízení balík podá.
    for (const stav of ['Přijata', 'Čeká na platbu', 'Platba se nezdařila']) {
      const karta = await objednavka(vyp, { platba: 'Platba kartou', stav });
      const s = await stavBalikuProDetail(sql, karta);
      assert.deepEqual([...pro(s), s.prekazka], ['nelze', 'podat', '', null, 'nezaplaceno'], stav);
      const v = await vyridit(karta);
      assert.deepEqual([v.vysledek, web.kolik(karta)], ['podano', 1], `${stav}: vyřízení balík podalo`);
    }
    const bezMista = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Čeká na platbu', vydejni: '' });
    assert.deepEqual(pro(await stavBalikuProDetail(sql, bezMista)), ['nelze', 'nelze', 'bez-vydejniho-mista', null]);
    assert.deepEqual([(await vyridit(bezMista)).prekazka, web.kolik(bezMista)], ['bez-vydejniho-mista', 0]);

    // Nejistý výsledek: ikona podá po otázce, vyřízení web nevolá (i u karty bez platby, kde je ikona šedá).
    const nejista = await zaplacena(vyp);
    const nejistaKarta = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Čeká na platbu' });
    // Žádost bez odpovědi: do konce okna (cekaDo) ani jedno, potom obojí.
    const bezOdpovedi = await zaplacena(vyp);
    const bezOdpovediKarta = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Čeká na platbu' });
    for (const [o, kod, chyba] of [[nejista, 'nejiste', NEJISTA_CHYBA], [nejistaKarta, 'nejiste', NEJISTA_CHYBA],
      [bezOdpovedi, 'bez-odpovedi', 'fetch failed'], [bezOdpovediKarta, 'bez-odpovedi', 'fetch failed']]) {
      await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
                VALUES (${o.id}, 1, ${kod}, ${chyba}, ${T0}, 'automat')`;
    }
    assert.deepEqual(pro(await stavBalikuProDetail(sql, nejista, { now: POOKNE })), ['podat', 'nejiste', '', null]);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, nejistaKarta, { now: POOKNE })), ['nelze', 'nejiste', '', null]);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, bezOdpovedi, { now: VOKNE })), ['probiha', 'probiha', '', '2026-12-16T08:46:00.000Z']);
    assert.deepEqual(pro(await stavBalikuProDetail(sql, bezOdpovediKarta, { now: VOKNE })), ['nelze', 'probiha', '', '2026-12-16T08:46:00.000Z']);
    for (const o of [nejista, nejistaKarta]) {
      const v = await vyridit(o, POOKNE);
      assert.deepEqual([v.vysledek, v.prekazka, v.kod, web.kolik(o)], ['prekazka', 'nejiste', 'nejiste', 0], `nejisté ${o.id}`);
    }
    for (const o of [bezOdpovedi, bezOdpovediKarta]) {
      assert.deepEqual([(await vyridit(o, VOKNE)).vysledek, web.kolik(o)], ['probiha', 0], `v okně ${o.id}`);
      const s = await stavBalikuProDetail(sql, o, { now: POOKNE });
      assert.deepEqual([s.priVyrizeni, s.cekaDo], ['podat', null], `po okně ${o.id}`);
      assert.deepEqual([(await vyridit(o, POOKNE)).vysledek, web.kolik(o)], ['podano', 1], `po okně ${o.id}`);
    }
  });

  test('číslo zásilky dorazilo po timeoutu: ikona štítku bez staré chyby, podání ji smaže', async () => {
    const o = await zaplacena(vyp);
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${o.id}, 1, 'bez-odpovedi', 'The operation was aborted due to timeout', NOW(), 'automat')`;
    // Web balík založil a číslo zapsal PATCHem až po timeoutu One SEIL.
    await sql`UPDATE shop_orders SET tracking_number = 'Z1234567893' WHERE id = ${o.id}`;
    const s = await stavBalikuProDetail(sql, o);
    assert.deepEqual([s.stav, s.cislo, s.otazka], ['stitek', 'Z1234567893', '']);
    assert.deepEqual([s.posledni.kod, s.posledni.chyba, s.posledni.zdroj, s.posledni.pokusu], ['', '', 'automat', 1]);
    assert.equal((await zaznam(o)).kod, 'bez-odpovedi', 'detail záznam jen čte');

    assert.equal((await podejBalik(sql, log, o.id, { cekat: true })).vysledek, 'uz-ma');
    const z = await zaznam(o);
    assert.deepEqual([z.kod, z.chyba, z.podano_at instanceof Date], ['', '', true]);
    assert.equal(web.kolik(o), 0);
  });

  // ── Expedice do skladu ──

  /** Ruční běh expedice s jednou objednávkou (jako tlačítko na detailu). */
  async function expedice(shop, o) {
    const beh = await zalozBeh(sql, { shop, kind: 'rucni', runDate: prazskyCas().datum, orderId: o.id });
    return spustExpedici(sql, log, { shop, dispatch: beh, stahniStitek });
  }
  const duvod = async (o) => (await sql`SELECT warehouse_hold_reason, warehouse_sent_at FROM shop_orders WHERE id = ${o.id}`)[0];

  test('expedice: objednávka s číslem z háčku jde do běhu a web se znovu nevolá', async () => {
    const shop = await eshop('sklad-zap', { sklad: 'sklad@balik-test.cz' });
    const o = await zaplacena(shop);
    assert.equal((await automat(o))[0].vysledek, 'podano');
    const zasilka = await cislo(o);
    const v = await expedice(shop, o);
    assert.deepEqual([v.status, v.orderCount, v.heldCount], ['odeslano', 1, 0], JSON.stringify(v));
    assert.equal(web.kolik(o), 1, 'expedice balík nežádala');
    assert.ok(stitky.includes(zasilka.toUpperCase()));
    assert.ok((await duvod(o)).warehouse_sent_at, 'orazítkovaná');
  });

  test('expedice: bez čísla balík podá přes podejBalik a pokračuje se štítkem', async () => {
    const o = await zaplacena(sklad);
    const v = await expedice(sklad, o);
    assert.deepEqual([v.status, v.orderCount], ['odeslano', 1]);
    assert.equal(web.kolik(o), 1);
    assert.equal((await zaznam(o)).zdroj, 'expedice');
  });

  test('expedice: důvody zadržení jako dřív (trvalé a přechodné)', async () => {
    const pripady = [
      ['neplatné číslo', sklad, { tracking: 'viz poznámka' }, null, 'neplatne-cislo-zasilky', 'prazdno', 0],
      ['bez výdejního místa', sklad, { vydejni: '' }, null, 'bez-vydejniho-mista', 'prazdno', 0],
      ['bez e-mailu (web by vrátil 400)', sklad, { mail: '' }, null, 'balik-nepodan', 'prazdno', 0],
      ['HTTP 422', sklad, {}, { status: 422 }, 'balik-nepodan', 'prazdno', 1],
      ['HTTP 400', sklad, {}, { status: 400 }, 'balik-nepodan', 'prazdno', 1],
      ['HTTP 502', sklad, {}, { status: 502 }, 'balik-nepodan', 'chyba', 1],
      ['web bez odpovědi', skladBezWebu, {}, null, 'balik-nepodan', 'chyba', 0],
      ['bez tajemství', skladBezTajemstvi, {}, null, 'balik-nepodan', 'chyba', 0],
      ['bez identity e-shopu', skladBezZnacky, {}, null, 'balik-nepodan', 'chyba', 0],
    ];
    const objednavky = {};
    for (const [nazev, shop, volby, chovani, ocekavany, stavBehu, volani] of pripady) {
      const o = await zaplacena(shop, volby);
      objednavky[nazev] = o;
      if (chovani) web.chovani.set(o.order_number, chovani);
      const v = await expedice(shop, o);
      assert.deepEqual([v.status, v.orderCount, v.heldCount], [stavBehu, 0, 1], `${nazev}: ${JSON.stringify(v)}`);
      const d = await duvod(o);
      assert.deepEqual([d.warehouse_hold_reason, d.warehouse_sent_at], [ocekavany, null], nazev);
      assert.equal(web.kolik(o), volani, `${nazev}: volání webu`);
    }
    // Jako dřív: bez výdejního místa, s neplatným číslem a bez identity e-shopu se o balík ani nežádá.
    for (const nazev of ['neplatné číslo', 'bez výdejního místa', 'bez identity e-shopu']) {
      assert.equal(await zaznam(objednavky[nazev]), undefined, nazev);
    }
    assert.deepEqual([(await zaznam(objednavky['HTTP 502'])).zdroj, (await zaznam(objednavky['HTTP 502'])).kod], ['expedice', 'chyba-webu']);
    assert.equal((await zaznam(objednavky['bez tajemství'])).kod, 'nastaveni');
  });

  test('expedice: ostatní výsledky webu beze změny proti cf06bb0 (200, bez PATCH, uzPodano, 4xx, 5xx, síť, karta, dobírka)', async () => {
    const pripady = [
      // [název, e-shop, objednávka, chování webu, stav běhu, odesláno, důvod zadržení, kód záznamu, volání webu]
      ['200', sklad, {}, null, 'odeslano', 1, '', '', 1],
      ['200 bez PATCH čísla', sklad, {}, { status: 200, zapsat: false }, 'chyba', 0, 'balik-nepodan', 'chyba-webu', 1],
      ['200 uzPodano', sklad, {}, { status: 200, uzPodano: true }, 'odeslano', 1, '', '', 1],
      ...TRVALE_HTTP.map((s) => [`HTTP ${s}`, sklad, {}, { status: s }, 'prazdno', 0, 'balik-nepodan', 'odmitnuto', 1]),
      ['HTTP 500', sklad, {}, { status: 500 }, 'chyba', 0, 'balik-nepodan', 'chyba-webu', 1],
      ['HTTP 502 jiný text', sklad, {}, { status: 502, chyba: 'Objednávku se nepodařilo načíst: error' }, 'chyba', 0, 'balik-nepodan', 'chyba-webu', 1],
      ['HTTP 503', sklad, {}, { status: 503 }, 'chyba', 0, 'balik-nepodan', 'chyba-webu', 1],
      ['síť (spojení odmítnuto)', skladBezWebu, {}, null, 'chyba', 0, 'balik-nepodan', 'bez-odpovedi', 0],
      ['karta Zaplaceno', sklad, { platba: 'Platba kartou', stav: 'Zaplaceno', bezZalohy: true }, null, 'odeslano', 1, '', '', 1],
      ['dobírka', sklad, { platba: 'Dobírka', bezZalohy: true }, null, 'odeslano', 1, '', '', 1],
    ];
    for (const [nazev, shop, volby, chovani, stavBehu, odeslano, ocekavany, kod, volani] of pripady) {
      const o = volby.bezZalohy ? await objednavka(shop, volby) : await zaplacena(shop, volby);
      if (chovani) web.chovani.set(o.order_number, chovani);
      const v = await expedice(shop, o);
      assert.deepEqual([v.status, v.orderCount, v.heldCount], [stavBehu, odeslano, 1 - odeslano], `${nazev}: ${JSON.stringify(v)}`);
      const d = await duvod(o);
      assert.deepEqual([d.warehouse_hold_reason, Boolean(d.warehouse_sent_at)], [ocekavany, Boolean(odeslano)], nazev);
      assert.deepEqual([(await zaznam(o))?.kod, (await zaznam(o))?.zdroj], [kod, 'expedice'], nazev);
      assert.equal(web.kolik(o), volani, `${nazev}: volání webu`);
      if (odeslano) assert.match(await cislo(o), /^Z\d+$/, nazev);
    }
  });

  test('expedice: nejistý výsledek zadrží objednávku trvale, další běh web nevolá, po ikoně odejde', async () => {
    const o = await zaplacena(sklad);
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA });
    const prvni = await expedice(sklad, o);
    assert.deepEqual([prvni.status, prvni.orderCount, prvni.heldCount], ['prazdno', 0, 1], 'trvalé zadržení, běh se neopakuje');
    assert.deepEqual([(await duvod(o)).warehouse_hold_reason, (await zaznam(o)).kod, (await zaznam(o)).zdroj], ['balik-nepodan', 'nejiste', 'expedice']);
    web.chovani.delete(o.order_number);
    const druhy = await expedice(sklad, o);
    assert.deepEqual([druhy.status, druhy.orderCount, druhy.heldCount], ['prazdno', 0, 1]);
    assert.equal(web.kolik(o), 1, 'po nejistém výsledku expedice web znovu nevolá');
    const z = await zaznam(o);
    assert.deepEqual([z.kod, z.chyba, z.pokusu], ['nejiste', NEJISTA_CHYBA, 1], 'záznam beze změny');
    assert.equal(pusheK(o).length, 0, 'push automatu expedice neposílá');

    // Ikona po okně s varováním web zavolá (rozhoduje obsluha), s číslem zásilky ji další běh pošle.
    const s = await stavBalikuProDetail(sql, o);
    assert.equal(s.nejistyPokus, '1');
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: s.nejistyPokus })).vysledek, 'podano');
    const treti = await expedice(sklad, o);
    assert.deepEqual([treti.status, treti.orderCount], ['odeslano', 1]);
    assert.equal(web.kolik(o), 2, 'expedice po ikoně web nevolá');
    assert.deepEqual([(await duvod(o)).warehouse_hold_reason, Boolean((await duvod(o)).warehouse_sent_at)], ['', true]);
  });

  test('podmínka jenKdyz se ptá až se zámkem balíku: když neplatí, web se nevolá a nic se nezapíše', async () => {
    const o = await zaplacena(vyp);
    const zamekVolny = [];
    const jenKdyz = (plati) => async () => {
      const [{ volny }] = await sql`SELECT pg_try_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${o.id})) AS volny`;
      zamekVolny.push(volny);
      return plati;
    };
    const ne = await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', jenKdyz: jenKdyz(false) });
    assert.deepEqual([ne.vysledek, ne.prekazka, web.kolik(o), await zaznam(o)], ['prekazka', 'zmenila-se', 0, undefined]);
    const ano = await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', jenKdyz: jenKdyz(true) });
    assert.deepEqual([ano.vysledek, web.kolik(o), zamekVolny], ['podano', 1, [false, false]]);
  });

  test('ranní expedice po nejistém výsledku automatu: web nevolá, zadrží s důvodem pro obsluhu, po ikoně další běh pošle', async () => {
    // Vlastní e-shop se skladem a přepínačem: ranní běh vezme jen tuhle objednávku.
    const shop = await eshop('sklad-nej', { sklad: 'sklad@balik-test.cz' });
    const o = await zaplacena(shop);
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA });
    assert.equal((await automat(o))[0]?.kod, 'nejiste');
    web.chovani.delete(o.order_number);

    const ranni = await zalozBeh(sql, { shop, kind: 'auto', runDate: prazskyCas().datum });
    const v = await spustExpedici(sql, log, { shop, dispatch: ranni, stahniStitek });
    assert.deepEqual([v.status, v.orderCount, v.heldCount], ['prazdno', 0, 1], 'trvalé zadržení, ranní běh se neopakuje');
    assert.equal(web.kolik(o), 1, 'expedice web nevolala');
    const d = await duvod(o);
    assert.deepEqual([d.warehouse_hold_reason, d.warehouse_sent_at], ['balik-nepodan', null], 'v databázi existující důvod');
    const z = await zaznam(o);
    assert.deepEqual([z.kod, z.chyba, z.pokusu, z.zdroj], ['nejiste', NEJISTA_CHYBA, 1, 'automat'], 'záznam beze změny');
    const zpravy = await sql`SELECT message FROM notification_log WHERE event_type = 'expedice_blokovana' AND event_key = ${o.id}`;
    assert.ok(DUVODY_POZASTAVENI['balik-nepotvrzen'], 'text důvodu po nejistém výsledku');
    assert.deepEqual(zpravy.map((x) => x.message), [`#${o.order_number}: ${DUVODY_POZASTAVENI['balik-nepotvrzen']}`]);

    const { nejistyPokus } = await stavBalikuProDetail(sql, o);
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: nejistyPokus })).vysledek, 'podano');
    assert.equal(web.kolik(o), 2, 'ikona web zavolá');
    const dalsi = await expedice(shop, o);
    assert.deepEqual([dalsi.status, dalsi.orderCount], ['odeslano', 1]);
    assert.equal(web.kolik(o), 2);
    assert.deepEqual([(await duvod(o)).warehouse_hold_reason, Boolean((await duvod(o)).warehouse_sent_at)], ['', true]);
  });

  test('rada po nejistém výsledku stejná pro každý stav objednávky; vyřízenou po podání ikonou pošle další ranní expedice se štítkem', async () => {
    // Vlastní e-shop se skladem a přepínačem jako Toneráček: ranní běh vezme jen tyhle tři objednávky.
    const shop = await eshop('sklad-rada', { sklad: 'sklad@balik-test.cz' });
    const bezFaktury = await zaplacena(shop);
    // Ze schválené nabídky: faktura i e-mail s ní odešly po zaplacení.
    const { o: sFakturou } = await zNabidky(shop);
    await zalohova(sFakturou);
    await vydanaFaktura(sFakturou);
    // Vyřízená po nejistém výsledku: vyřízení balík nežádá, fakturu vystaví a e-mail pošle bez čísla zásilky.
    const vyrizena = await zaplacena(shop);
    for (const o of [bezFaktury, sFakturou, vyrizena]) {
      web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA });
      assert.equal((await automat(o))[0]?.kod, 'nejiste');
      web.chovani.delete(o.order_number);
      assert.equal(pusheK(o)[0]?.body, pushPoNejistem(NEJISTA_CHYBA), 'push automatu radí totéž');
    }
    const vyrizeni = await vyridObjednavku(sql, log, vyrizena.id, { odesliFakturu: posta });
    assert.deepEqual([vyrizeni.vysledek, vyrizeni.balik?.prekazka, vyrizeni.email], ['vyrizena', 'nejiste', 'odeslan']);
    assert.ok(odeslaneFaktury.some((f) => f.order === vyrizena.id && f.tracking === ''), 'e-mail s fakturou bez čísla zásilky');

    // Řádek Balík a okno ikony radí všem třem totéž, vyřízené taky.
    for (const o of [bezFaktury, sFakturou, vyrizena]) {
      const s = await stavBalikuProDetail(sql, o);
      assert.deepEqual([s.stav, s.nejistyPokus], ['podat', '1'], o.id);
      assert.equal(s.upozorneni, RADEK_PO_NEJISTEM, o.id);
      assert.ok(s.otazka.endsWith(` skončil chybou: ${NEJISTA_CHYBA}. ${OTAZKA_PO_NEJISTEM}`), s.otazka);
    }

    // Ranní expedice: všechny tři zadrží bez volání webu, push se stejným důvodem.
    const ranni = await zalozBeh(sql, { shop, kind: 'auto', runDate: prazskyCas().datum });
    const v = await spustExpedici(sql, log, { shop, dispatch: ranni, stahniStitek });
    assert.deepEqual([v.status, v.orderCount, v.heldCount], ['prazdno', 0, 3], JSON.stringify(v));
    for (const o of [bezFaktury, sFakturou, vyrizena]) {
      const zpravy = await sql`SELECT message FROM notification_log WHERE event_type = 'expedice_blokovana' AND event_key = ${o.id}`;
      assert.deepEqual(zpravy.map((x) => x.message), [`#${o.order_number}: ${DUVODY_POZASTAVENI['balik-nepotvrzen']}`], o.id);
      assert.equal((await duvod(o)).warehouse_hold_reason, 'balik-nepodan', `${o.id}: v databázi existující důvod`);
    }
    assert.equal(web.kolik(bezFaktury) + web.kolik(sFakturou) + web.kolik(vyrizena), 3, 'expedice web nevolala');

    // Obsluha podle rady podá vyřízené balík ikonou (vzniklou zásilku by předtím
    // zrušila v Zásilkovně): s číslem zásilky ji další ranní běh pošle se
    // štítkem, i když je už Vyřízena. Ostatní dvě zůstanou zadržené bez volání webu.
    const { nejistyPokus } = await stavBalikuProDetail(sql, vyrizena);
    const ikona = await podejBalik(sql, log, vyrizena.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: nejistyPokus });
    assert.equal(ikona.vysledek, 'podano', JSON.stringify(ikona));
    const zasilka = await cislo(vyrizena);
    assert.match(zasilka, /^Z\d+$/);
    const zitra = await zalozBeh(sql, { shop, kind: 'auto', runDate: pridejDny(prazskyCas().datum, 1) });
    assert.ok(zitra, 'další ranní běh');
    const dalsi = await spustExpedici(sql, log, { shop, dispatch: zitra, stahniStitek });
    assert.deepEqual([dalsi.status, dalsi.orderCount, dalsi.heldCount], ['odeslano', 1, 2], JSON.stringify(dalsi));
    assert.ok(stitky.includes(zasilka.toUpperCase()), 'štítek vyřízené v příloze');
    const [po] = await sql`SELECT status, warehouse_sent_at, warehouse_hold_reason, warehouse_dispatch_id FROM shop_orders WHERE id = ${vyrizena.id}`;
    assert.deepEqual([po.status, Boolean(po.warehouse_sent_at), po.warehouse_hold_reason, po.warehouse_dispatch_id], ['Vyřízena', true, '', zitra.id]);
    for (const o of [bezFaktury, sFakturou]) {
      assert.deepEqual([(await duvod(o)).warehouse_hold_reason, (await duvod(o)).warehouse_sent_at], ['balik-nepodan', null], `${o.id} dál zadržená`);
    }
    assert.equal(web.kolik(bezFaktury) + web.kolik(sFakturou) + web.kolik(vyrizena), 4, 'jen ikona web zavolala');
  });

  test('expedice: žádost bez odpovědi před chvílí = přechodné zadržení, web se nevolá', async () => {
    const o = await zaplacena(sklad);
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${o.id}, 1, 'bez-odpovedi', 'Čeká se na odpověď webu e-shopu', NOW(), 'rucne')`;
    const v = await expedice(sklad, o);
    assert.equal(v.status, 'chyba');
    assert.equal((await duvod(o)).warehouse_hold_reason, 'balik-nepodan');
    assert.equal(web.kolik(o), 0);
  });

  // ── Vyřízení ──

  test('vyřízení s číslem zásilky web nevolá', async () => {
    const o = await zaplacena(vyp, { tracking: 'Z1234567892' });
    const v = await vyridObjednavku(sql, log, o.id, { odesliFakturu: posta });
    assert.equal(v.vysledek, 'vyrizena');
    assert.equal(web.kolik(o), 0);
    assert.equal(await zaznam(o), undefined);
  });

  test('vyřízení bez čísla: balík přes podejBalik pod zámkem 52_010, číslo jde do e-mailu s fakturou', async () => {
    const o = await zaplacena(vyp);
    let pustit;
    const pusteno = new Promise((resolve) => { pustit = resolve; });
    let zamceno;
    const drzi = new Promise((resolve) => { zamceno = resolve; });
    const zamek = sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${o.id}))`;
      zamceno();
      await pusteno;
    });
    let hotovo = false;
    let vyrizeni;
    try {
      await drzi;
      vyrizeni = vyridObjednavku(sql, log, o.id, { odesliFakturu: posta }).then((v) => { hotovo = true; return v; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(hotovo, false, 'čeká na zámek balíku');
      assert.equal(web.kolik(o), 0);
    } finally {
      // Zámek se pustí vždy, jinak by neuspěšný test visel na sql.end().
      pustit();
      await zamek;
    }
    const v = await vyrizeni;
    assert.equal(v.vysledek, 'vyrizena');
    assert.equal(web.kolik(o), 1);
    const zasilka = await cislo(o);
    assert.match(zasilka, /^Z\d+$/);
    assert.equal((await zaznam(o)).zdroj, 'vyrizeni');
    assert.ok(odeslaneFaktury.some((f) => f.order === o.id && f.tracking === zasilka), 'e-mail s fakturou nese číslo zásilky');
  });

  test('vyřízení bez identity e-shopu nespadne; u karty vyřízení potvrzuje platbu a e-mail s fakturou nese číslo zásilky', async () => {
    const o = await zaplacena(bezZnacky);
    const v = await vyridObjednavku(sql, log, o.id, { odesliFakturu: posta });
    assert.equal(v.vysledek, 'vyrizena');
    assert.equal(web.kolik(o), 0);
    assert.equal((await zaznam(o)).kod, 'nastaveni');

    // Karta bez stavu Zaplaceno a bez paid_at (Stripe webhook nedošel, obsluha
    // stav přepsala): ruční vyřízení je potvrzení platby, balík se vyžádá.
    for (const stav of ['Přijata', 'Čeká na platbu']) {
      const karta = await objednavka(vyp, { platba: 'Platba kartou', stav });
      assert.equal((await vyridObjednavku(sql, log, karta.id, { odesliFakturu: posta })).vysledek, 'vyrizena', stav);
      assert.equal(web.kolik(karta), 1, `${stav}: balík vyžádaný`);
      const zasilka = await cislo(karta);
      assert.match(zasilka, /^Z\d+$/, stav);
      assert.equal((await zaznam(karta)).zdroj, 'vyrizeni');
      assert.ok(odeslaneFaktury.some((f) => f.order === karta.id && f.tracking === zasilka), `${stav}: e-mail s fakturou nese číslo zásilky`);
    }

    // Bez vyřízení nezaplacenou kartu ikona nepustí; převod bez zaplacené zálohovky vyřízení nevyřídí.
    const karta = await objednavka(vyp, { platba: 'Platba kartou', stav: 'Čeká na platbu' });
    assert.equal((await podejBalik(sql, log, karta.id, { cekat: true, zdroj: 'rucne' })).prekazka, 'nezaplaceno');
    const prevod = await zaplacena(vyp, { zaloha: { stav: 'Nezaplacena' } });
    assert.equal((await vyridObjednavku(sql, log, prevod.id, { odesliFakturu: posta })).vysledek, 'proforma-nezaplacena');
    assert.equal(web.kolik(karta) + web.kolik(prevod), 0);
  });

  /** Počká, až v procesu nepoběží žádné podání (běh na pozadí z dřívějšího testu). */
  const klidPodani = async () => {
    for (let i = 0; i < 100 && (stavSoubeznychPodani().bezi || stavSoubeznychPodani().ceka); i++) await pockej(20);
    assert.deepEqual(stavSoubeznychPodani(), { bezi: 0, ceka: 0 });
  };

  test('vyřízení bere místo pro podání před transakcí a jen tehdy, když bude balík podávat', async () => {
    await klidPodani();
    let pustit;
    const pusteno = new Promise((resolve) => { pustit = resolve; });
    // Všechna místa obsazená (třeba tři pomalá podání ikonou).
    const drzena = Array.from({ length: MAX_SOUBEZNYCH_PODANI }, () => sMistemPodani(() => pusteno));
    try {
      assert.deepEqual(stavSoubeznychPodani(), { bezi: MAX_SOUBEZNYCH_PODANI, ceka: 0 });
      const sCislem = await zaplacena(vyp, { tracking: 'Z1234567894' });
      assert.equal((await vyridObjednavku(sql, log, sCislem.id, { odesliFakturu: posta })).vysledek, 'vyrizena',
        's číslem zásilky vyřízení na místo nečeká');

      const bezCisla = await zaplacena(vyp);
      let hotovo = false;
      const vyrizeni = vyridObjednavku(sql, log, bezCisla.id, { odesliFakturu: posta }).then((v) => { hotovo = true; return v; });
      await pockej(300);
      assert.equal(hotovo, false, 'bez čísla zásilky čeká na místo');
      assert.deepEqual(stavSoubeznychPodani(), { bezi: MAX_SOUBEZNYCH_PODANI, ceka: 1 });
      // Na místo čeká před transakcí: zámek vyřízení (52_001) ještě nikdo nedrží.
      const volny = await sql.begin(async (tx) => (await tx`SELECT pg_try_advisory_xact_lock(52001, hashtext(${bezCisla.id})) AS v`)[0].v);
      assert.equal(volny, true, 'čekající vyřízení nedrží transakci se zámkem');
      assert.equal(web.kolik(bezCisla), 0);

      pustit();
      await Promise.all(drzena);
      assert.equal((await vyrizeni).vysledek, 'vyrizena');
      assert.equal(web.kolik(bezCisla), 1);
      assert.equal((await zaznam(bezCisla)).zdroj, 'vyrizeni');
    } finally {
      pustit();
      await Promise.all(drzena);
    }
    assert.deepEqual(stavSoubeznychPodani(), { bezi: 0, ceka: 0 }, 'místa se vrátila');
  });

  test('souběžná vyřízení bez čísla zásilky na poolu jako v aplikaci (max 10): nic neuvízne', async () => {
    // Transakce vyřízení drží spojení se zámkem 52_001. Kdyby s ním čekala
    // na místo pro podání, sedm vyřízení a tři podání by obsadila všech
    // deset spojení a dotazy podání by čekaly navždy (aplikace až do restartu).
    await klidPodani();
    const pocet = 12;
    const objednavky = [];
    for (let i = 0; i < pocet; i += 1) objednavky.push(await zaplacena(vyp));
    for (const o of objednavky) web.chovani.set(o.order_number, { status: 200, zdrzeni: 300 });
    const aplikace = postgres(lokalniDatabaze(), { max: 10, onnotice: () => {} });
    web.soubeh.spicka = 0;
    let nejvicCeka = 0;
    const hlidac = setInterval(() => { nejvicCeka = Math.max(nejvicCeka, stavSoubeznychPodani().ceka); }, 10);
    let uviznuti;
    try {
      const vysledky = await Promise.race([
        Promise.all(objednavky.map((o) => vyridObjednavku(aplikace, log, o.id, { odesliFakturu: posta }))),
        new Promise((_, chyba) => { uviznuti = setTimeout(() => chyba(new Error('vyřízení uvízla (pool bez volného spojení)')), 20_000); }),
      ]);
      assert.deepEqual(vysledky.map((v) => v.vysledek), Array(pocet).fill('vyrizena'));
    } finally {
      clearTimeout(uviznuti);
      clearInterval(hlidac);
      await aplikace.end({ timeout: 1 });
    }
    assert.ok(web.soubeh.spicka <= MAX_SOUBEZNYCH_PODANI, `naráz na webu ${web.soubeh.spicka}`);
    assert.ok(nejvicCeka > 0, 'vyřízení čekala na místo');
    assert.deepEqual(stavSoubeznychPodani(), { bezi: 0, ceka: 0 }, 'místa se vrátila');
    for (const o of objednavky) {
      assert.equal(web.kolik(o), 1);
      const zasilka = await cislo(o);
      assert.match(zasilka, /^Z\d+$/);
      assert.equal((await zaznam(o)).zdroj, 'vyrizeni');
      assert.ok(odeslaneFaktury.some((f) => f.order === o.id && f.tracking === zasilka), 'e-mail s fakturou nese číslo zásilky');
    }
  });

  test('vyřízení po nejistém výsledku: web nevolá ani nečeká na místo, faktura a e-mail bez čísla zásilky, výsledek nese nejiste', async () => {
    await klidPodani();
    const o = await zaplacena(vyp);
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA });
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne' })).kod, 'nejiste');
    web.chovani.delete(o.order_number);
    const pred = await zaznam(o);

    // Všechna místa pro podání obsazená: vyřízení, které balík podávat nebude, na ně nečeká.
    let pustit;
    const pusteno = new Promise((resolve) => { pustit = resolve; });
    const drzena = Array.from({ length: MAX_SOUBEZNYCH_PODANI }, () => sMistemPodani(() => pusteno));
    const vyrizeni = vyridObjednavku(sql, log, o.id, { odesliFakturu: posta });
    let v;
    try {
      v = await Promise.race([vyrizeni, pockej(3000).then(() => null)]);
    } finally {
      pustit();
      await Promise.all(drzena);
      await vyrizeni.catch(() => {});
    }
    assert.ok(v, 'vyřízení po nejistém výsledku na místo pro podání nečeká');
    assert.equal(v.vysledek, 'vyrizena');
    assert.deepEqual([v.balik?.vysledek, v.balik?.prekazka, v.balik?.kod, v.balik?.chyba], ['prekazka', 'nejiste', 'nejiste', NEJISTA_CHYBA]);
    assert.equal(web.kolik(o), 1, 'vyřízení web nevolalo');
    assert.equal(await cislo(o), '');
    assert.ok(v.faktura?.id, 'faktura vznikla');
    assert.ok(odeslaneFaktury.some((f) => f.order === o.id && f.faktura === v.faktura.id && f.tracking === ''), 'e-mail s fakturou bez čísla zásilky');
    assert.equal((await sql`SELECT status FROM shop_orders WHERE id = ${o.id}`)[0].status, 'Vyřízena');
    assert.deepEqual(await zaznam(o), pred, 'záznam pokusu beze změny');

    // Nejistý výsledek přímo při vyřízení: vyřídí se taky bez čísla, výsledek to řekne.
    const cerstva = await zaplacena(vyp);
    web.chovani.set(cerstva.order_number, { status: 502, chyba: NEJISTA_CHYBA });
    const v2 = await vyridObjednavku(sql, log, cerstva.id, { odesliFakturu: posta });
    web.chovani.delete(cerstva.order_number);
    assert.equal(v2.vysledek, 'vyrizena');
    assert.deepEqual([v2.balik?.vysledek, v2.balik?.kod, v2.balik?.chyba], ['chyba', 'nejiste', NEJISTA_CHYBA]);
    assert.equal(web.kolik(cerstva), 1);
    assert.ok(odeslaneFaktury.some((f) => f.order === cerstva.id && f.tracking === ''));
    assert.deepEqual([(await zaznam(cerstva)).kod, (await zaznam(cerstva)).zdroj], ['nejiste', 'vyrizeni']);

    // Vyřízená bez čísla zásilky: řádek Balík i okno radí totéž co u nevyřízené
    // (vzniklou zásilku zrušit v Zásilkovně, balík podat ikonou), vyřízení
    // ani e-mail nezmiňují; ikona po okně s varováním web zavolá dál.
    const s = await stavBalikuProDetail(sql, o);
    assert.equal(s.stav, 'podat');
    assert.equal(s.upozorneni, RADEK_PO_NEJISTEM);
    assert.ok(s.otazka.endsWith(` ${OTAZKA_PO_NEJISTEM}`), s.otazka);
    for (const stare of STARA_RADA) assert.ok(!s.upozorneni.includes(stare) && !s.otazka.includes(stare), stare);
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: s.nejistyPokus })).vysledek, 'podano');
    assert.equal(web.kolik(o), 2);
  });

  test('ikona bez varování po nejistém výsledku web nevolá: čekala na zámek za pokusem, který tak skončil, nebo nese starší pořadí', async () => {
    await klidPodani();
    const o = await zaplacena(zap);
    // Stránka otevřená před pokusem automatu: formulář bez pořadí nejistého pokusu.
    const stara = await stavBalikuProDetail(sql, o);
    assert.deepEqual([stara.stav, stara.nejistyPokus, stara.upozorneni], ['podat', '', '']);
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA, zdrzeni: 400 });
    const beh = automat(o);
    // Automat drží zámek a čeká na web; ikona ze staré stránky čeká na zámek za ním.
    for (let i = 0; i < 200 && web.kolik(o) === 0; i++) await pockej(10);
    assert.equal(web.kolik(o), 1, 'automat žádá');
    const ikona = await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: stara.nejistyPokus });
    assert.equal((await beh)[0]?.kod, 'nejiste');
    assert.deepEqual([ikona.vysledek, ikona.prekazka, ikona.kod, ikona.chyba], ['prekazka', 'nejiste-mezitim', 'nejiste', NEJISTA_CHYBA]);
    assert.equal(web.kolik(o), 1, 'ikona za nejistým pokusem web nevolala');

    // Okno varovalo před pokusem 1: ikona web zavolá. Skončí-li znovu nejistě,
    // druhá karta s oknem před pokusem 1 už web nezavolá, okno před pokusem 2 ano.
    const prvni = await stavBalikuProDetail(sql, o);
    assert.equal(prvni.nejistyPokus, '1');
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA_CHYBA });
    const znovu = await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: prvni.nejistyPokus });
    assert.deepEqual([znovu.vysledek, znovu.kod], ['chyba', 'nejiste']);
    assert.deepEqual([web.kolik(o), (await zaznam(o)).pokusu, (await zaznam(o)).zdroj], [2, 2, 'rucne']);
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: prvni.nejistyPokus })).prekazka, 'nejiste-mezitim');
    assert.equal(web.kolik(o), 2, 'okno varovalo před starším pokusem');
    web.chovani.delete(o.order_number);
    const druhy = await stavBalikuProDetail(sql, o);
    assert.equal(druhy.nejistyPokus, '2');
    assert.equal((await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne', potvrzenyNejisty: druhy.nejistyPokus })).vysledek, 'podano');
    assert.equal(web.kolik(o), 3);
  });

  // ── Zakázky na míru ──

  /** E-shop, který balíky po zaplacení podává a posílá do skladu; `kroky` = výrobní kroky zakázek na míru. */
  const dilna = (kroky = true) => zk.eshop({ vyrobni_kroky: kroky }, {
    url: web.url, webhook_secret: TAJEMSTVI, balik_po_zaplaceni: true, balik_po_zaplaceni_od: new Date(Date.now() - 60 * MIN),
    warehouse_email: 'sklad@balik-test.cz', warehouse_dispatch_days: '{}',
  });
  /** Zaplacená zakázka na míru; `zbozi` = v objednávce je i zboží, `platba` přepíše způsob platby. */
  async function naMiru(shop, { platba = '', ...volby } = {}) {
    const x = await zNabidky(shop, { zbozi: false, ...volby, nabidka: { na_miru: true, ...volby.nabidka } });
    await zalohova(x.o);
    if (platba) await sql`UPDATE shop_orders SET payment_method = ${platba} WHERE id = ${x.o.id}`;
    return x;
  }

  test('zakázka na míru: zaplacení, vyřízení ani expedice balík nepodají a nic nehlásí, podá ho jen člověk', async () => {
    const shop = await dilna();
    for (const [popis, volby] of [['jen práce', {}], ['i se zbožím', { zbozi: true }], ['na dobírku', { zbozi: true, platba: 'Dobírka' }]]) {
      const { o } = await naMiru(shop, volby);
      assert.deepEqual(await automat(o), [], `${popis}: automat ji nebere`);
      for (const zdroj of ['automat', 'vyrizeni', 'expedice']) {
        const v = await podejBalik(sql, log, o.id, { cekat: true, zdroj });
        assert.deepEqual([v.vysledek, v.prekazka, v.kod], ['prekazka', 'ceka-na-kus', ''], `${popis}: ${zdroj}`);
      }
      assert.deepEqual([web.kolik(o), await zaznam(o), pusheK(o).length], [0, undefined, 0], `${popis}: bez volání, bez záznamu, bez pushe`);
      const s = await stavBalikuProDetail(sql, o);
      assert.deepEqual([s.stav, s.priVyrizeni, s.prekazkaVyrizeni, s.poZaplaceni], ['podat', 'nelze', 'ceka-na-kus', false], popis);
      const v = await podejBalik(sql, log, o.id, { cekat: true, zdroj: 'rucne' });
      assert.deepEqual([v.vysledek, web.kolik(o), (await zaznam(o)).zdroj], ['podano', 1, 'rucne'], popis);
    }
    // Beze změny: objednávka z nabídky, která na míru není. Bez zboží balík nedostane, se zbožím hned po zaplacení.
    const { o: jina } = await zNabidky(shop);
    await zalohova(jina);
    assert.equal((await automat(jina))[0]?.vysledek, 'podano');
    const { o: bezZbozi } = await zNabidky(shop, { zbozi: false });
    await zalohova(bezZbozi);
    assert.equal((await podejBalik(sql, log, bezZbozi.id, { cekat: true, zdroj: 'rucne' })).prekazka, 'bez-zbozi');
    // Schválená nabídka přestane být na míru: balík se podá jako každý jiný.
    const zmenena = await naMiru(shop, { zbozi: true, nabidka: { na_miru: false } });
    assert.equal((await automat(zmenena.o))[0]?.vysledek, 'podano');
  });

  test('zakázka na míru po přijetí platby: faktura vznikne, balík ne, ani opakovaně', async () => {
    const { o } = await naMiru(await dilna(), { zaplaceno: false });
    const faktury = await poZaplaceniBezChyby(sql, log, { orderId: o.id, notify, odesliFakturu: posta });
    assert.deepEqual(faktury.map((f) => [f.orderId, f.vysledek]), [[o.id, 'vystavena']]);
    for (const volby of [{ orderId: o.id }, {}]) await poZaplaceniBezChyby(sql, log, { ...volby, notify, odesliFakturu: posta });
    assert.deepEqual([web.kolik(o), await cislo(o), await zaznam(o), pusheK(o).length], [0, '', undefined, 0]);
  });

  test('zakázka na míru se vyřídí bez balíku a expedice ji zadrží, dokud ho nepodá člověk', async () => {
    const shop = await dilna();
    const { o: vyrizovana } = await naMiru(shop);
    assert.equal((await vyridObjednavku(sql, log, vyrizovana.id, { odesliFakturu: posta })).vysledek, 'vyrizena');
    assert.deepEqual([web.kolik(vyrizovana), await cislo(vyrizovana)], [0, '']);
    assert.equal((await podejBalik(sql, log, vyrizovana.id, { cekat: true, zdroj: 'rucne' })).vysledek, 'podano', 'i vyřízené');

    const { o: doSkladu } = await naMiru(shop, { zbozi: true });
    let v = await expedice(shop, doSkladu);
    assert.deepEqual([v.status, v.orderCount, v.heldCount], ['prazdno', 0, 1], 'trvalé zadržení, další běh by dopadl stejně');
    assert.deepEqual([(await duvod(doSkladu)).warehouse_hold_reason, web.kolik(doSkladu)], ['balik-nepodan', 0]);
    assert.equal((await podejBalik(sql, log, doSkladu.id, { cekat: true, zdroj: 'rucne' })).vysledek, 'podano');
    v = await expedice(shop, doSkladu);
    assert.deepEqual([v.status, v.orderCount, web.kolik(doSkladu)], ['odeslano', 1, 1]);
  });

  test('balík s přízí jde jen pletařce, která zakázku má: po výměně, vrácení výběru ani po smazání profilu ho nepodá nikdo', async () => {
    const vybrana = { cena_prace: 1500, potvrzeni: null };
    for (const [popis, zmena, jde] of [
      ['vybraná je příjemce', async () => {}, true],
      ['výměna', async (x) => { await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${x.osloveni}`; await zk.oslov(x.p, await zk.pletarka(x.shop), vybrana); }, false],
      ['vrácený výběr', (x) => sql`UPDATE poptavky_pletarky SET stav = 'nabidla' WHERE id = ${x.osloveni}`, false],
      ['smazaný profil', async (x) => { await sql`DELETE FROM pletarky WHERE id = ${x.pl.id}`; await zk.oslov(x.p, await zk.pletarka(x.shop), vybrana); }, false],
    ]) {
      // E-shopu bez výrobních kroků se podmínka netýká, balík jde jako dřív.
      for (const kroky of [true, false]) {
        const shop = await dilna(kroky);
        const pl = await zk.pletarka(shop);
        const x = { shop, pl, ...await naMiru(shop, {
          zbozi: true, nabidka: { doruceni: 'prijemce', prijemce_pletarka_id: pl.id, prijemce_jmeno: 'Marie', prijemce_prijmeni: 'Smyšlená', prijemce_telefon: '+420608000111' },
        }) };
        x.osloveni = await zk.oslov(x.p, pl, vybrana);
        await zmena(x);
        const podaSe = jde || !kroky;
        const kde = `${popis}, výrobní kroky ${kroky}`;
        const s = await stavBalikuProDetail(sql, x.o);
        assert.deepEqual([s.stav, s.prekazka, s.prekazkaVyrizeni, s.poZaplaceni], podaSe ? ['podat', '', '', true] : ['nelze', 'jina-pletarka', 'jina-pletarka', false], kde);
        const naraz = await automat(x.o);
        assert.deepEqual(naraz.map((v) => v.vysledek), podaSe ? ['podano'] : [], kde);
        if (podaSe) continue;
        for (const zdroj of ['automat', 'vyrizeni', 'expedice', 'rucne']) {
          assert.equal((await podejBalik(sql, log, x.o.id, { cekat: true, zdroj })).prekazka, 'jina-pletarka', `${kde}: ${zdroj}`);
        }
        assert.deepEqual([web.kolik(x.o), await zaznam(x.o), pusheK(x.o).length], [0, undefined, 0], kde);
        assert.deepEqual([(await expedice(shop, x.o)).status, (await duvod(x.o)).warehouse_hold_reason], ['prazdno', 'balik-nepodan'], kde);
      }
    }
  });

  test('bez odpovědi beze změny: do 5 minut vyřízení web nevolá, po nich expedice i vyřízení ano', async () => {
    const zapis = (o, kdy) => sql`
      INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
      VALUES (${o.id}, 1, 'bez-odpovedi', 'The operation was aborted due to timeout', ${kdy}, 'automat')`;
    const pred10 = new Date(Date.now() - 10 * MIN);

    const doSkladu = await zaplacena(sklad);
    await zapis(doSkladu, pred10);
    const v = await expedice(sklad, doSkladu);
    assert.deepEqual([v.status, v.orderCount], ['odeslano', 1], JSON.stringify(v));
    assert.equal(web.kolik(doSkladu), 1);
    assert.deepEqual([(await zaznam(doSkladu)).kod, (await zaznam(doSkladu)).pokusu, (await zaznam(doSkladu)).zdroj], ['', 2, 'expedice']);

    const kVyrizeni = await zaplacena(vyp);
    await zapis(kVyrizeni, pred10);
    assert.equal((await vyridObjednavku(sql, log, kVyrizeni.id, { odesliFakturu: posta })).vysledek, 'vyrizena');
    assert.equal(web.kolik(kVyrizeni), 1);
    const zasilka = await cislo(kVyrizeni);
    assert.match(zasilka, /^Z\d+$/);
    assert.ok(odeslaneFaktury.some((f) => f.order === kVyrizeni.id && f.tracking === zasilka), 'e-mail s fakturou nese číslo zásilky');

    // Do 5 minut se nežádá (balík mohl vzniknout): vyřízení odejde bez čísla jako dřív.
    const cerstva = await zaplacena(vyp);
    await zapis(cerstva, new Date());
    assert.equal((await vyridObjednavku(sql, log, cerstva.id, { odesliFakturu: posta })).vysledek, 'vyrizena');
    assert.equal(web.kolik(cerstva), 0);
    assert.ok(odeslaneFaktury.some((f) => f.order === cerstva.id && f.tracking === ''));
    assert.equal((await zaznam(cerstva)).kod, 'bez-odpovedi');
  });
});
