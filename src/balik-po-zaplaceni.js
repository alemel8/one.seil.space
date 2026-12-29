/**
 * Balík Zásilkovny hned po zaplacení převodem a ikonou na detailu objednávky.
 *
 * Požadavek majitele 16. 12. 2026: zákazník zaplatí převodem nebo QR platbou,
 * zálohová faktura je zaplacená, ale štítek Zásilkovny nevznikne. Balík dosud
 * zakládala jen expedice do skladu (Dílna Vlněnka ji nemá) a přepnutí na
 * Vyřízena. Všechny cesty teď jdou přes podejBalik:
 *
 * - **automat po zaplacení** (podejBalikyPoZaplaceni): háček po zaplacení
 *   (poZaplaceniBezChyby v src/nabidky-po-zaplaceni.js: stažení z Fio,
 *   webhook banky, ruční párování, zpětná likvidace a stav Zaplacena;
 *   přijetí nižší platby ho volá zvlášť) požádá web e-shopu o balík
 *   (POST /api/orders/podat-balik).
 *   Jen u e-shopu se zapnutým přepínačem shops.balik_po_zaplaceni (Nastavení
 *   → Eshopy → Expedice do skladu), jen platba, kterou One SEIL zapsal od
 *   jeho zapnutí (kandidatAutomatuSql) a s dnem platby nejvýš 14 dní zpátky,
 *   převod bez čísla zásilky, do skladu neodeslaný, nevyřízený a
 *   nestornovaný. Platby, které zálohovku nepokryly, se tiše přeskočí (u
 *   objednávky z nabídky to hlídá zaplaceno_at). Nejvýš 3 pokusy s odstupem
 *   30 min × pokusy; odmítnutí webem (TRVALE_HTTP) se neopakuje a nejistý
 *   výsledek (kód 'nejiste': web po pokusu o zásilku číslo nevidí, zásilka
 *   v Zásilkovně mohla vzniknout) taky ne. Obsluha dostane jeden push na
 *   objednávku a druh chyby. Z webhooku banky, tlačítka Stáhnout z Fio
 *   a zpětné likvidace běží automat na pozadí, vždy jen jeden běh naráz
 *   (podejBalikyNaPozadi). Návrh zpětné likvidace pozná předem, jestli by
 *   automat balík podal (balikPoZaplaceniSql, balikPoZaplaceniMozny), i když
 *   se už zaplacené zálohovce pohyb jen přiřadí; pro okno Zlikvidovat
 *   bankou a Spárovat v Bance to počítá balikPoPripojeniPohybu;
 * - **ikona na detailu** (POST /ucetnictvi/objednavky/:id/podat-balik,
 *   src/routes/toneracek.js): tatáž cesta bez kontroly pokrytí a bez pushe,
 *   výsledek v ?balik= (HLASKY_BALIKU);
 * - **expedice a vyřízení** (src/expedice.js, src/vyrizeni-objednavky.js):
 *   stejný zámek a záznam pokusu, důvody zadržení expedice zůstávají.
 *
 * Po nejistém výsledku (rozhodnutí majitele 16. 12. 2026) podá balík jen
 * ikona, po otázce v okně One SEIL: automat, vyřízení ani ranní expedice web
 * samy znovu nevolají, protože další žádost by v Zásilkovně založila druhou
 * zásilku. Vyřízení objednávku vyřídí bez čísla zásilky (bez vydané faktury
 * odejde e-mail s fakturou bez něj, s fakturou vyřízení e-mail nepošle),
 * expedice ji trvale zadrží s důvodem pro obsluhu. Texty radí všude totéž
 * (radaPoNejistem v src/expedice.js): když zásilka nevznikla, podá obsluha
 * balík ikonou, když vznikla, zruší ji v Zásilkovně a pak podá balík ikonou.
 * S číslem zásilky ji pak expedice do skladu pošle, i vyřízenou. Ikona
 * projde jen s pořadím pokusu, před kterým okno varovalo (formulář nese
 * nejisty_pokus): stránka otevřená dřív nebo ikona čekající na zámek za
 * pokusem, který skončil nejistě, web nezavolá.
 *
 * Nezaplacené objednávce se balík nepodá žádnou cestou: překážky počítá
 * prekazkaBalikuSql v src/expedice.js (texty PREKAZKY_BALIKU níž).
 *
 * Zakázce na míru (zakazkaPletarkySql tamtéž) podá balík jen zdroj 'rucne':
 * po zaplacení kus ještě není upletený. Pustí ho poslatZakaznikovi
 * (src/pletarky-kus.js), když obsluha přepne poptávku na Poslat zákazníkovi.
 * Balík s přízí na jméno pletařky, která zakázku už nemá (prizeJineSql),
 * nepodá nikdo.
 *
 * ## Zámek a záznam před voláním
 *
 * Web podá balík k objednávce jen jednou (podruhé vrátí uzPodano), ale dvě
 * souběžné žádosti by se na webu potkaly. Proto zámek
 * pg_advisory_xact_lock(52_010, hashtext(id)) držený transakcí na vlastním
 * spojení (jako podZamkemObjednavky) a všechno se pod ním čte znovu. Pokus
 * se zapíše PŘED voláním webu jako 'bez-odpovedi': když proces spadne nebo
 * web do 30 s neodpoví, výsledek je nejistý (balík mohl vzniknout a číslo
 * zásilky dorazí PATCHem webu za chvíli), a tak další žádost do 5 minut
 * nejde.
 *
 * Pořadí zámků: vyřízení drží zámek objednávky 52_001 a pod ním bere 52_010
 * (v téže transakci), opačně je nebere nikdo.
 *
 * Podání drží spojení s transakcí zámku a další dotazy jdou přes pool
 * (max 10 spojení, src/db.js, bez timeoutu na volné spojení). Proto nejvýš
 * MAX_SOUBEZNYCH_PODANI podání naráz v procesu; další čeká na místo bez
 * spojení. Vyřízení, které bude balík podávat, si místo bere ještě před
 * svou transakcí (sMistemPodani ve vyridObjednavku) a zámek balíku bere
 * v ní (podejBalik s `transakce`), takže ani ono na místo nečeká s drženým
 * spojením a podání při něm další spojení nezabere. Jinak by dávka
 * souběžných podání nebo vyřízení obsadila všechna spojení a čekala navždy.
 *
 * Stav žádostí je v tabulce podani_baliku (migrace 095), řádek na objednávku;
 * číslo zásilky zůstává v shop_orders.tracking_number.
 */

import { sendPushToAll } from './push.js';
import { brandForShopId } from './brand.js';
import {
  TRVALE_HTTP, bezZboziSql, formatujCisloZasilky, normalizujCisloZasilky, posledniZalohova,
  pozadejEshopOPodaniBaliku, prekazkaBalikuSql, prizeJineSql, radaPoNejistem, webhookSecretEshopu, zakazkaPletarkySql,
} from './expedice.js';
import { pokrytiZalohove, zaplacenoOdSql } from './zaplaceni-zalohove.js';
import { prazskeDatum, pridejDny } from './prazsky-cas.js';

/** První klíč dvouklíčového advisory locku: jmenný prostor „podání balíku“. */
export const ZAMEK_BALIKU = 52_010;

/** Kolikrát automat po zaplacení balík zkusí (ikona na detailu jde vždy). */
export const MAX_AUTO_POKUSU = 3;

/** Odstup automatu mezi pokusy: 30 min × počet pokusů. */
export const ODSTUP_MIN = 30;

/** Po žádosti bez odpovědi se do 5 minut nežádá znovu (balík mohl vzniknout). */
export const CEKANI_PO_TIMEOUTU_MIN = 5;

/** Automat bere jen platby s dnem platby nejvýš tolik dní zpátky. */
export const OKNO_DNI = 14;

/** Nejvýš tolik žádostí na web za jeden běh automatu. */
export const DAVKA = 10;

/**
 * Nejvýš tolik podání balíku naráz v procesu (automat, ikona, expedice,
 * vyřízení). Každé drží jedno spojení se zámkem (vyřízení to svoje
 * s místem vzatým před transakcí) a další dotazy bere z poolu (max 10),
 * takže podání obsadí nejvýš tři spojení a ostatní zůstanou dotazům.
 */
export const MAX_SOUBEZNYCH_PODANI = 3;

/**
 * Text chyby, se kterou web e-shopu odpoví 502, když po pokusu o zásilku
 * číslo zásilky v One SEIL nevidí (route podat-balik webu Toneráčku i Dílny).
 * Zásilka v Zásilkovně přitom vzniknout mohla (selhal jen zápis čísla
 * PATCHem), proto kód 'nejiste' a znovu se zkusí jen ikonou na detailu.
 */
const NEJISTA_CHYBA_WEBU = /^Balík se nepodařilo podat/;

/** Strop kandidátů jednoho běhu; nedoplacené se přeskočí a do dávky se nepočítají. */
const MAX_KANDIDATU = 500;

/** Druh záznamu v notification_log: jeden push na objednávku a kód chyby. */
export const UDALOST_PUSH = 'balik_po_zaplaceni';

const VYCHOZI_ESHOP = 'toneracek';
const MAX_CHYBA = 500;
const ZDROJE = new Set(['automat', 'expedice', 'vyrizeni', 'rucne']);

/** Překážky, které automat ohlásí pushem a dál nezkouší (chyba v datech objednávky). */
const HLASENE_PREKAZKY = new Set(['bez-vydejniho-mista', 'bez-emailu']);

/** Kdo o balík žádal, řečí obsluhy (podani_baliku.zdroj). */
export const ZDROJE_BALIKU = Object.freeze({
  __proto__: null,
  automat: 'po zaplacení',
  expedice: 'expedice do skladu',
  vyrizeni: 'vyřízení objednávky',
  rucne: 'ikonou na detailu',
});

/**
 * Proč balík nejde podat (kódy z prekazkaBalikuSql a podejBalik, od
 * 'bez-objednavky' z poslatZakaznikovi v src/pletarky-kus.js). Texty závislé
 * na objednávce skládá textPrekazky. Kódy zakázek na míru se jen zobrazují:
 * do podani_baliku.kod nejdou (CHECK migrace 095) a automat je nehlásí.
 */
export const PREKAZKY_BALIKU = Object.freeze({
  __proto__: null,
  storno: 'Objednávka je stornovaná, balík se nepodává.',
  nezaplaceno: 'Štítek až po zaplacení: objednávka zatím není zaplacená.',
  // Na detailu jen u objednávky z nabídky bez zaplaceno_at: faktura nemusela
  // vzniknout kvůli chybě, ne jen kvůli nižší platbě.
  nedoplaceno: 'Konečná faktura z nabídky zatím nevznikla (nižší platba nebo chyba při vystavení, důvod je v kartě Navázané doklady). Balík až po ní.',
  'bez-zbozi': 'Objednávka bez zboží (jen práce nebo doprava) balík nemá.',
  'neznama-platba': 'Tento způsob platby balík ze systému nepodává.',
  'bez-vydejniho-mista': 'Objednávka nemá výdejní místo Zásilkovny, balík nejde podat.',
  'bez-emailu': 'Objednávka nemá e-mail zákazníka, web e-shopu ji bez něj nenajde.',
  'neplatne-cislo': 'Číslo zásilky není číslo Zásilkovny, štítek nejde stáhnout.',
  nenalezena: 'Objednávka nenalezena.',
  'ceka-na-kus': 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.',
  'jina-pletarka': 'Balík s přízí je na jméno pletařky, která zakázku už nemá. Přízi nové pletařce pošlete štítkem z karty poptávky.',
  'bez-objednavky': 'Poptávka nemá objednávku. Zásilku zákazníkovi založte ručně a zapište její číslo.',
  'jde-pletarce': 'Balík z objednávky jde pletařce s přízí. Zásilku zákazníkovi založte ručně a zapište její číslo.',
  'neni-zakazka': 'Hotový kus v balíku z objednávky nejede. Zásilku zákazníkovi založte ručně a zapište její číslo.',
  'poptavka-uzavrena': 'Poptávka je uzavřená, balík se z ní nepodává. Když má kus ještě odejít, nejdřív změňte její stav.',
  'odesel-driv': 'Balík z objednávky už odešel dřív a hotový kus v něm není. Nejdřív zapište číslo nové zásilky.',
  'zasilka-zrusena': 'Zásilka zákazníkovi je zrušená nebo vrácená. Založte novou ručně a zapište její číslo.',
  'zmenila-se': 'Zakázka se mezitím změnila a balík se nepodal. Podívejte se, co je s ní teď.',
});

/**
 * Výsledek ikony na detailu (?balik=<kód>) jako [tón, text]; tón je třída
 * hlášky (hlaska-ok, hlaska-varovani, hlaska-chyba). {cislo} a {chyba}
 * doplní hlaskaBaliku z databáze, nikdy z adresy. Kódy překážek
 * (PREKAZKY_BALIKU) jdou jako chyba s textem překážky. 'vyrizena-nejiste'
 * posílá routa stavu objednávky: vyřízení po nejistém výsledku balík nežádalo.
 * 'nejiste-mezitim': ikona web nevolala, okno před nejistým výsledkem
 * nevarovalo (provedPodani). Po nejistém výsledku radí všechny totéž
 * (radaPoNejistem).
 */
export const HLASKY_BALIKU = Object.freeze({
  __proto__: null,
  podano: Object.freeze(['ok', 'Balík je podaný, číslo zásilky {cislo}.']),
  'uz-ma': Object.freeze(['ok', 'Balík už je podaný, číslo zásilky {cislo}.']),
  probiha: Object.freeze(['varovani', 'Balík se právě podává. Zkuste to za pár minut.']),
  'chyba-webu': Object.freeze(['chyba', 'Balík se nepodal: {chyba}. Zkuste to za chvíli znovu.']),
  'bez-odpovedi': Object.freeze(['varovani', 'Web e-shopu neodpověděl. Balík mohl vzniknout: za pár minut obnovte stránku a teprve když číslo zásilky nepřibude, podejte ho znovu.']),
  nejiste: Object.freeze(['varovani', `Web e-shopu balík nepotvrdil: {chyba}. Zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: ${radaPoNejistem(' v záhlaví')}.`]),
  'nejiste-mezitim': Object.freeze(['varovani', `Balík se nepodal, web e-shopu se nevolal: mezitím jiný pokus skončil nejistým výsledkem ({chyba}) a zásilka mohla v Zásilkovně vzniknout. Automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: ${radaPoNejistem(' v záhlaví')}.`]),
  'vyrizena-nejiste': Object.freeze(['varovani', `Objednávka je vyřízená bez čísla zásilky, e-mail s fakturou ho nenese. Web e-shopu balík nepotvrdil ({chyba}) a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: ${radaPoNejistem(' v záhlaví')}.`]),
  odmitnuto: Object.freeze(['chyba', 'Web e-shopu balík odmítl: {chyba}.']),
  nastaveni: Object.freeze(['chyba', 'E-shop nemá nastavené tajemství nebo adresu webu (Nastavení → Eshopy). Balík se nepodal.']),
});

/** Popisky stavu ikony na detailu (stavBalikuProDetail). */
export const TITULKY_BALIKU = Object.freeze({
  __proto__: null,
  podat: 'Podat balík a připravit štítek',
  probiha: 'Balík se právě podává. Za pár minut obnovte stránku.',
});

/**
 * Řádek Balík na detailu po nejistém výsledku ('nejiste', stavBalikuProDetail.upozorneni),
 * pro každý stav objednávky stejný (radaPoNejistem). Ikona je na detailu
 * v záhlaví (na telefonu je vpravo nahoře avatar).
 */
export const UPOZORNENI_NEJISTE = 'Web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. '
  + `Zkontrolujte Zásilkovnu: ${radaPoNejistem(' v záhlaví')}.`;

/**
 * Řádek Balík stornované objednávky bez čísla zásilky, jejíž poslední
 * žádost o balík skončila nejistě ('nejiste') nebo bez odpovědi webu
 * ('bez-odpovedi', i po 5 minutách cekaDo: stornované objednávce se balík
 * znovu nepodá, takže nejistotu nic dalšího nevyřeší),
 * stavBalikuProDetail.upozorneni: zásilka mohla vzniknout a storno v One
 * SEIL ji nezruší. Táž podmínka jako u okna Stornována
 * (src/stav-objednavky.js) a z rady radaPoNejistem jen zrušení vzniklé
 * zásilky.
 */
export const UPOZORNENI_STORNO_NEJISTE = 'Zásilka mohla v Zásilkovně vzniknout (poslední podání balíku nemá jistý výsledek): když vznikla, zrušte ji tam.';

/**
 * Konec otázky okna ikony po nejistém výsledku (za „Předchozí pokus … skončil
 * chybou: …“): rada radaPoNejistem bez „ikonou“, okno patří té ikoně.
 */
const OTAZKA_NEJISTE = 'Zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. '
  + 'Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík; když vznikla, zrušte ji v Zásilkovně a pak podejte balík.';

const CAS = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
});

const orez = (text) => String(text ?? '').trim().slice(0, MAX_CHYBA);
const bezTecky = (text) => String(text ?? '').trim().replace(/[.\s]+$/, '');
const okamzikZ = (now) => {
  const d = now instanceof Date ? now : new Date(now ?? Date.now());
  return Number.isNaN(d.getTime()) ? new Date() : d;
};

/** Text překážky pro konkrétní objednávku (způsob platby, neplatné číslo). */
export function textPrekazky(prekazka, order = {}) {
  const platba = String(order?.payment_method ?? '').trim();
  if (prekazka === 'nezaplaceno' && platba === 'Bankovní převod') return 'Štítek až po zaplacení: zálohová faktura není zaplacená.';
  if (prekazka === 'nezaplaceno' && platba === 'Platba kartou') return 'Štítek až po zaplacení: platba kartou zatím neprošla.';
  if (prekazka === 'neznama-platba') {
    return platba ? `Způsob platby „${platba}“ balík ze systému nepodává.` : 'Objednávka nemá způsob platby, balík ze systému nepodává.';
  }
  const cislo = String(order?.tracking_number ?? '').trim();
  if (prekazka === 'neplatne-cislo' && cislo) return `Číslo zásilky „${cislo}“ není číslo Zásilkovny, štítek nejde stáhnout.`;
  return PREKAZKY_BALIKU[prekazka] ?? '';
}

/** Kódy, které nejsou chyba: hotový kus v balíku objednávky nejede a zásilku založí člověk. */
const BALIK_RUCNE = new Set(['bez-objednavky', 'jde-pletarce', 'neni-zakazka']);

/** Rada z detailu objednávky na kartě poptávky: ikona tam není, balík podává tlačítko. */
const radaNaPoptavce = (text) => text.replace(/ikonou(?: v záhlaví)?/g, 'tlačítkem Zkusit znovu');

/**
 * Hláška k ?balik=<kód> na detailu objednávky: { ton, text, stitek } nebo
 * null pro neznámý kód. `cislo` (číslo zásilky) a `chyba` (posledni.chyba
 * ze stavBalikuProDetail) bere volající z databáze; `stitek` = ukázat odkaz
 * Otevřít štítek. `misto`: 'poptavka' radí tlačítkem místo ikony, 'seznam'
 * (poptávka, kterou uživatel po uložení už nevidí) k tomu vynechá číslo i chybu.
 */
export function hlaskaBaliku(kod, { cislo = '', chyba = '', order = {}, misto = 'detail' } = {}) {
  const klic = String(kod ?? '');
  const hlaska = HLASKY_BALIKU[klic];
  if (hlaska) {
    const [ton, detail] = hlaska;
    const poptavka = misto === 'detail' ? detail : radaNaPoptavce(detail);
    const vzor = misto === 'seznam' ? poptavka.replace(/, číslo zásilky \{cislo\}|: \{chyba\}| \(\{chyba\}\)/g, '') : poptavka;
    const zasilka = formatujCisloZasilky(normalizujCisloZasilky(cislo)) || String(cislo ?? '').trim();
    const hodnoty = {
      cislo: () => zasilka || 'zatím neznámé',
      chyba: () => bezTecky(chyba) || 'neznámá chyba',
    };
    // Jedním průchodem a funkcí: $&, $' a $` ani {…} v textu chyby z webu
    // se nenahradí, zůstanou doslova.
    const text = vzor.replace(/\{(cislo|chyba)\}/g, (_, nazev) => hodnoty[nazev]());
    return { ton, text, stitek: (klic === 'podano' || klic === 'uz-ma') && Boolean(zasilka) };
  }
  if (PREKAZKY_BALIKU[klic]) return { ton: BALIK_RUCNE.has(klic) ? 'varovani' : 'chyba', text: textPrekazky(klic, order), stitek: false };
  return null;
}

/** Výsledek podejBalik → kód do adresy detailu (?balik=). */
export function kodProAdresu(vysledek) {
  if (!vysledek) return 'chyba-webu';
  if (vysledek.vysledek === 'chyba') return vysledek.kod || 'chyba-webu';
  if (vysledek.vysledek === 'prekazka' || vysledek.vysledek === 'preskoceno') return vysledek.prekazka || 'probiha';
  return vysledek.vysledek;
}

const vysledek = (druh, pole = {}) => ({
  vysledek: druh, cislo: '', tracking: '', prekazka: '', kod: '', chyba: '', ...pole,
});
export { vysledek as vysledekPodani };

/**
 * Nejstarší den platby, kterou automat po zaplacení ještě vezme: OKNO_DNI
 * dní před pražským dnem `now`. Sdílí ho kandidatAutomatuSql a návrh zpětné
 * likvidace (balikPoZaplaceniMozny).
 */
export function nejstarsiDenPlatbyAutomatu(now = new Date()) {
  return pridejDny(prazskeDatum(now), -OKNO_DNI);
}

/**
 * Část podmínky automatu, která nezávisí na platbě ani na odstupu pokusů
 * (aliasy o, s = shops, b = podani_baliku přes LEFT JOIN): e-shop se
 * zapnutým přepínačem, převod do skladu neodeslaný, nevyřízený
 * a nestornovaný, automat ho ještě zkouší. Zakázka na míru ani příze pro
 * pletařku, která zakázku už nemá, automatu nepatří. Sdílí ji
 * kandidatAutomatuSql a balikPoZaplaceniSql.
 */
function objednavkaAutomatuSql(sql) {
  return sql`(
        s.active AND s.balik_po_zaplaceni AND s.balik_po_zaplaceni_od IS NOT NULL
    AND o.payment_method = 'Bankovní převod'
    AND o.warehouse_sent_at IS NULL
    AND o.status NOT IN ('Vyřízena', 'Stornována', 'Čeká na platbu', 'Platba se nezdařila')
    AND COALESCE(b.pokusu, 0) < ${MAX_AUTO_POKUSU}
    AND COALESCE(b.kod, '') NOT IN ('odmitnuto', 'nejiste', 'bez-vydejniho-mista', 'bez-emailu')
    AND NOT ${zakazkaPletarkySql(sql)} AND NOT ${prizeJineSql(sql)}
  )`;
}

/**
 * Podmínka automatu po zaplacení jako SQL (aliasy o, s = shops, p =
 * posledniZalohova, b = podani_baliku přes LEFT JOIN). Číslo zásilky
 * a překážky si hlídá volající.
 *
 * Platba zapsaná od zapnutí přepínače (zaplacenoOdSql
 * v src/zaplaceni-zalohove.js, totéž u potvrzení platby): poslední
 * spárovaný příjem od té chvíle, bez spárovaného příjmu (ruční stav
 * Zaplacena) zápis zálohovky od té chvíle, ale jen s dnem platby ne před
 * pražským dnem zapnutí. Jinak by stará ruční platba spustila balík po
 * jakékoli pozdější úpravě zálohovky (odeslání e-mailem, úprava, projekt),
 * protože ty přepíšou modified_at.
 *
 * Příjem přiřazený k už zaplacené zálohovce (zpětná likvidace, okno
 * Zlikvidovat bankou, Spárovat v Bance) je taky spárovaný příjem: jeho
 * matched_at je teď, den platby zůstává den úhrady dokladu. Automat tak
 * podá balík i k ruční úhradě, kterou dřív nebral (den platby před dnem
 * zapnutí). Bez nové migrace se takové přiřazení od zaplacení pohybem
 * nepozná, proto to texty u přiřazení říkají (balikPoPripojeniPohybu).
 */
function kandidatAutomatuSql(sql, now) {
  return sql`(
        ${objednavkaAutomatuSql(sql)}
    AND p.status = 'Zaplacena'
    AND p.paid_date >= ${nejstarsiDenPlatbyAutomatu(now)}::date
    AND ${zaplacenoOdSql(sql, 'p', sql`s.balik_po_zaplaceni_od`)}
    AND (b.posledni_pokus_at IS NULL
         OR b.posledni_pokus_at <= ${now}::timestamptz - make_interval(mins => (${ODSTUP_MIN}::int * b.pokusu)::int))
  )`;
}

/**
 * Vezme automat objednávku, až se její zálohovka zaplatí pohybem právě
 * teď? Pro návrh zpětné likvidace (src/zpetna-likvidace.js), který to ví
 * dřív, než zaplatí. SQL část (aliasy o, s = shops, b = podani_baliku přes
 * LEFT JOIN) je podmínka automatu bez platby (objednavkaAutomatuSql) a jeho
 * výběr kandidátů v podejBalikyPoZaplaceni: bez čísla zásilky a se zbožím
 * (objednávka z nabídky jen s prací balík nedostane). Den platby porovná
 * balikPoZaplaceniMozny. Odstup dalšího pokusu se nepočítá: automat ho
 * vezme v některém z dalších běhů. Zapsaná je taková platba vždy po
 * zapnutí přepínače, likvidace ji zapisuje teď.
 */
export function balikPoZaplaceniSql(sql) {
  return sql`(${objednavkaAutomatuSql(sql)} AND btrim(o.tracking_number) = '' AND NOT ${bezZboziSql(sql)})`;
}

/**
 * Podá automat balík po zaplacení pohybem s dnem `denPlatby` ('YYYY-MM-DD')?
 * `objednavka`: výsledek balikPoZaplaceniSql. Starší platbu automat nevezme
 * (OKNO_DNI), tu ani zpětná likvidace balík podat nenechá. U už zaplacené
 * zálohovky, které se pohyb jen přiřadí, je den platby její den úhrady
 * (paid_date), přiřazení ho nemění.
 */
export function balikPoZaplaceniMozny(objednavka, denPlatby, now = new Date()) {
  return Boolean(objednavka) && String(denPlatby ?? '') >= nejstarsiDenPlatbyAutomatu(now);
}

/**
 * Zaplacené zálohovky z `invoiceIds`, kterým by přiřazení pohybu pustilo
 * balík po zaplacení (Set jejich id). Přiřazený příjem automat bere jako
 * platbu zapsanou teď (kandidatAutomatuSql), den platby je den úhrady
 * dokladu. Pro okno Zlikvidovat bankou na detailu zálohovky a Spárovat
 * v Bance, které jinak slibují, že se přiřadí jen pohyb; návrh zpětné
 * likvidace počítá totéž z balikPoZaplaceniSql a balikPoZaplaceniMozny.
 */
export async function balikPoPripojeniPohybu(sql, invoiceIds, now = new Date()) {
  const ids = [...new Set([].concat(invoiceIds ?? []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const radky = await sql`
    SELECT i.id, i.paid_date::text AS den, COALESCE(${balikPoZaplaceniSql(sql)}, FALSE) AS objednavka
      FROM accounting_invoices i
      JOIN shop_orders o ON o.id = i.order_id
      JOIN shops s ON s.id = o.shop_id
      LEFT JOIN podani_baliku b ON b.order_id = o.id
     WHERE i.id = ANY(${ids}) AND i.type = 'proforma' AND i.status = 'Zaplacena'`;
  return new Set(radky.filter((x) => balikPoZaplaceniMozny(x.objednavka, x.den, now)).map((x) => x.id));
}

/**
 * Objednávka se vším, co podání balíku potřebuje, přečtená znovu.
 * `vyrizeni`: překážky jako při ručním vyřízení, `samo`: balík nežádá člověk
 * (prekazkaBalikuSql). `prekazka_vyrizeni` je vždy ta při ručním vyřízení
 * (detail: otázka okna Vyřízena, stavBalikuProDetail).
 */
function nactiStav(sql, orderId, now, { vyrizeni = false, samo = false } = {}) {
  return sql`
    SELECT o.id, o.shop_id, o.order_number, o.email, o.status, o.payment_method, o.tracking_number,
           o.pickup_point_id, o.pickup_point_name, o.warehouse_sent_at,
           s.slug AS shop_slug, s.name AS shop_name,
           p.id AS proforma_id, p.status AS proforma_status, p.total_amount AS proforma_castka, p.currency AS proforma_mena,
           ${prekazkaBalikuSql(sql, { vyrizeni, samo })} AS prekazka,
           ${prekazkaBalikuSql(sql, { vyrizeni: true, samo: true })} AS prekazka_vyrizeni,
           COALESCE(${kandidatAutomatuSql(sql, now)}, FALSE) AS kandidat,
           COALESCE(${balikPoZaplaceniSql(sql)}, FALSE) AS po_zaplaceni,
           EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id) AS z_nabidky,
           b.order_id IS NOT NULL AS ma_zaznam,
           COALESCE(b.pokusu, 0)::int AS pokusu, COALESCE(b.kod, '') AS kod, COALESCE(b.chyba, '') AS chyba,
           b.posledni_pokus_at, b.podano_at, COALESCE(b.zdroj, '') AS zdroj
      FROM shop_orders o
      JOIN shops s ON s.id = o.shop_id
      ${posledniZalohova(sql)}
      LEFT JOIN podani_baliku b ON b.order_id = o.id
     WHERE o.id = ${orderId}`;
}

/** Nejistý výsledek poslední žádosti, ještě v 5minutovém okně. */
function cekaNaOdpoved(o, now) {
  if (o.kod !== 'bez-odpovedi' || !o.posledni_pokus_at) return false;
  return now.getTime() - new Date(o.posledni_pokus_at).getTime() < CEKANI_PO_TIMEOUTU_MIN * 60_000;
}

/** Konec 5minutového okna po žádosti bez odpovědi (cekaNaOdpoved), mimo něj null. */
function konecCekani(o, now) {
  if (!cekaNaOdpoved(o, now)) return null;
  return new Date(new Date(o.posledni_pokus_at).getTime() + CEKANI_PO_TIMEOUTU_MIN * 60_000);
}

/** Pokus o balík, zapsaný před voláním webu. Vrací nový počet pokusů. */
async function zapisPokus(sql, orderId, { kod, chyba, zdroj, uzivatelId, now }) {
  const [r] = await sql`
    INSERT INTO podani_baliku AS b (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj, uzivatel_id)
    VALUES (${orderId}, 1, ${kod}, ${orez(chyba)}, ${now}, ${zdroj}, ${uzivatelId})
    ON CONFLICT (order_id) DO UPDATE SET
      pokusu = LEAST(b.pokusu + 1, 32767), kod = EXCLUDED.kod, chyba = EXCLUDED.chyba,
      posledni_pokus_at = EXCLUDED.posledni_pokus_at, zdroj = EXCLUDED.zdroj, uzivatel_id = EXCLUDED.uzivatel_id
    RETURNING pokusu`;
  return Number(r?.pokusu ?? 1);
}

/** Překážka v datech objednávky, kterou automat ohlásil a dál nezkouší (bez pokusu). */
async function zapisPrekazku(sql, orderId, { kod, chyba, zdroj, uzivatelId }) {
  await sql`
    INSERT INTO podani_baliku AS b (order_id, kod, chyba, zdroj, uzivatel_id)
    VALUES (${orderId}, ${kod}, ${orez(chyba)}, ${zdroj}, ${uzivatelId})
    ON CONFLICT (order_id) DO UPDATE SET kod = EXCLUDED.kod, chyba = EXCLUDED.chyba, zdroj = EXCLUDED.zdroj, uzivatel_id = EXCLUDED.uzivatel_id`;
}

/**
 * Kód neúspěšné žádosti podle odpovědi webu. 'nejiste' = web zásilku
 * zkusil založit, ale číslo zásilky v One SEIL nevidí (NEJISTA_CHYBA_WEBU):
 * mohla vzniknout, jen PATCH čísla selhal. Znovu ji pak podá jen ikona
 * (provedPodani), expedice objednávku trvale zadrží.
 */
function kodChyby(odpoved) {
  const status = Number(odpoved?.httpStatus) || 0;
  if (!status) return 'bez-odpovedi';
  if (TRVALE_HTTP.includes(status)) return 'odmitnuto';
  if (status === 502 && NEJISTA_CHYBA_WEBU.test(String(odpoved?.error ?? '').trim())) return 'nejiste';
  return 'chyba-webu';
}

function textChyby(odpoved) {
  if (odpoved?.ok) {
    return `Web e-shopu balík potvrdil${odpoved.tracking ? ` (${odpoved.tracking})` : ''}, ale číslo zásilky do One SEIL nezapsal`;
  }
  return bezTecky(odpoved?.error) || (odpoved?.httpStatus ? `HTTP ${odpoved.httpStatus}` : 'neznámá chyba');
}

/**
 * Jeden push na objednávku a kód chyby (notification_log). Jen automat:
 * ikonu, expedici i vyřízení vidí obsluha hned. Sám nikdy nevyhodí.
 */
async function ohlasNepodanyBalik(sql, log, notify, o, { kod, chyba }) {
  try {
    const klic = `${o.id}:${kod}`;
    const [uz] = await sql`SELECT 1 FROM notification_log WHERE event_type = ${UDALOST_PUSH} AND event_key = ${klic} LIMIT 1`;
    if (uz) return false;
    const duvod = bezTecky(chyba) || 'neznámá chyba';
    const text = {
      'bez-vydejniho-mista': 'Platba je přijatá, ale objednávka nemá výdejní místo Zásilkovny, balík nejde podat. Zkontrolujte objednávku v e-shopu.',
      'bez-emailu': 'Platba je přijatá, ale objednávka nemá e-mail zákazníka a web e-shopu ji bez něj nenajde. Zkontrolujte objednávku v e-shopu.',
      nastaveni: `Platba je přijatá, ale balík Zásilkovny nevznikl: ${duvod}. Doplňte tajemství nebo adresu webu v Nastavení → Eshopy a balík podejte ikonou na detailu objednávky.`,
      'bez-odpovedi': `Platba je přijatá, ale web e-shopu na žádost o balík neodpověděl (${duvod}). Balík mohl vzniknout: zkontrolujte číslo zásilky na detailu objednávky a teprve pak ho podejte ikonou.`,
      nejiste: `Platba je přijatá, ale web e-shopu balík nepotvrdil (${duvod}) a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: ${radaPoNejistem(' na detailu objednávky')}.`,
    }[kod] ?? `Platba je přijatá, ale balík Zásilkovny nevznikl: ${duvod}. Podejte ho ikonou na detailu objednávky.`;
    await sql`INSERT INTO notification_log (event_type, event_key, message) VALUES (${UDALOST_PUSH}, ${klic}, ${text.slice(0, MAX_CHYBA)})`;
    const jinyEshop = o.shop_slug && o.shop_slug !== VYCHOZI_ESHOP;
    // Nejistý výsledek: balík se podat mohl, jen to web nepotvrdil.
    const nadpis = kod === 'nejiste' ? 'Balík nepotvrzený' : 'Balík se nepodal';
    await notify({
      title: jinyEshop
        ? `${nadpis} (${o.shop_name}): objednávka #${o.order_number}`
        : `${nadpis}: objednávka #${o.order_number}`,
      body: text,
      url: `/ucetnictvi/objednavky/${encodeURIComponent(o.id)}`,
    }, 'expedice', { shopId: o.shop_id ?? null });
    return true;
  } catch (err) {
    log?.warn?.({ err, orderId: o.id, kod }, 'Push o nepodaném balíku neodešel');
    return false;
  }
}

/**
 * Požádá web e-shopu o balík Zásilkovny k jedné objednávce. Pod zámkem
 * 52_010 objednávku přečte znovu a vrátí, co se stalo:
 *
 * - `{ vysledek: 'podano', cislo, tracking }`: balík vznikl, číslo zásilky je
 *   v shop_orders.tracking_number (`cislo` normalizované, `tracking` jak je
 *   uložené);
 * - `{ vysledek: 'uz-ma', cislo, tracking }`: číslo zásilky už bylo, web se
 *   nevolal;
 * - `{ vysledek: 'probiha', kod }`: žádost právě běží (zámek bez `cekat`),
 *   nebo poslední skončila bez odpovědi před méně než 5 minutami
 *   (`kod: 'bez-odpovedi'`);
 * - `{ vysledek: 'prekazka', prekazka }`: balík podat nejde (PREKAZKY_BALIKU),
 *   web se nevolal;
 * - `{ vysledek: 'prekazka', prekazka: 'nejiste', kod: 'nejiste', chyba }`:
 *   poslední žádost skončila nejistým výsledkem a žádá jiný zdroj než ikona
 *   ('automat', 'expedice', 'vyrizeni'): zásilka mohla vzniknout, web se
 *   nevolal, `chyba` je z té žádosti a záznam zůstává;
 * - `{ vysledek: 'prekazka', prekazka: 'nejiste-mezitim', kod: 'nejiste', chyba }`:
 *   totéž u ikony ('rucne'), jejíž okno před tímhle nejistým výsledkem
 *   nevarovalo (`potvrzenyNejisty` není pořadí toho pokusu);
 * - `{ vysledek: 'chyba', kod, chyba }`: žádost se nepovedla, `kod` je
 *   'chyba-webu' | 'bez-odpovedi' | 'nejiste' | 'odmitnuto' | 'nastaveni';
 * - `{ vysledek: 'preskoceno', prekazka }`: jen automat, objednávka mezitím
 *   přestala splňovat podmínky automatu.
 *
 * Všechny tvary mají pole vysledek, cislo, tracking, prekazka, kod, chyba
 * (prázdné řetězce, kde nejsou).
 *
 * `automat` přidá podmínky automatu po zaplacení, kontrolu pokrytí
 * zálohovky a push. `cekat` počká na zámek (expedice, vyřízení, ikona),
 * jinak se souběžná žádost vrátí jako 'probiha'. `zdroj` jde do
 * podani_baliku ('automat' | 'expedice' | 'vyrizeni' | 'rucne'); u
 * 'vyrizeni' neplatí u karty překážka 'nezaplaceno' (vyřízení potvrzuje
 * platbu obsluhou, prekazkaBalikuSql). Zakázku na míru podá jen 'rucne',
 * ostatní dostanou překážku 'ceka-na-kus'. `pozadej`, `znacka` a `notify` jdou
 * podstrčit v testech. Nejvýš MAX_SOUBEZNYCH_PODANI podání naráz, další
 * počká na místo bez spojení. Chyba webu nevyhazuje; chyba databáze ano.
 *
 * `transakce` (jen vyřízení): transakce volajícího, která už drží spojení
 * a zámek 52_001. Zámek balíku se vezme v ní a pustí se s ní, podání pak
 * nebere další spojení ani místo: volající si místo vzal před transakcí
 * (sMistemPodani), jinak by na ně čekal s drženým spojením.
 *
 * `potvrzenyNejisty` (jen ikona): pořadí nejistého pokusu, před kterým
 * okno ikony varovalo (stavBalikuProDetail.nejistyPokus, pole formuláře
 * nejisty_pokus). Po nejistém výsledku ikona web zavolá, jen když sedí na
 * poslední pokus.
 *
 * `jenKdyz` (jen Poslat zákazníkovi): funkce (tx) => Boolean, zavolaná až se
 * zámkem balíku. Na místo se čeká bez zámku a zakázka se mezitím mohla změnit:
 * když nevrátí true, je překážka 'zmenila-se' a web se nevolá.
 */
export async function podejBalik(sql, log, orderId, {
  automat = false, cekat = false, zdroj, uzivatelId = null, now, transakce = null, potvrzenyNejisty = null, jenKdyz = null,
  pozadej = pozadejEshopOPodaniBaliku, znacka = brandForShopId, notify = sendPushToAll,
} = {}) {
  const id = String(orderId ?? '').trim();
  if (!id) return vysledek('prekazka', { prekazka: 'nenalezena' });
  const volby = {
    automat: Boolean(automat), now: okamzikZ(now), uzivatelId: uzivatelId ?? null, pozadej, znacka, notify,
    zdroj: ZDROJE.has(zdroj) ? zdroj : (automat ? 'automat' : 'rucne'),
    potvrzenyNejisty: String(potvrzenyNejisty ?? '').trim(),
  };
  const podej = async (tx) => {
    if (cekat) {
      await tx`SELECT pg_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${id}))`;
    } else {
      const [{ zamek }] = await tx`SELECT pg_try_advisory_xact_lock(${ZAMEK_BALIKU}, hashtext(${id})) AS zamek`;
      if (!zamek) return vysledek('probiha');
    }
    if (jenKdyz && !await jenKdyz(tx)) return vysledek('prekazka', { prekazka: 'zmenila-se' });
    // Práce jde přes pool (vlastní spojení): pokus je zapsaný hned, i když
    // volání webu trvá, a zámek drží jen transakce.
    return provedPodani(sql, log, id, volby);
  };
  if (transakce) return podej(transakce);
  return sMistemPodani(() => sql.begin(podej));
}

/** Místa pro souběžná podání (MAX_SOUBEZNYCH_PODANI), jedna sada na proces. */
const mista = { obsazeno: 0, fronta: [] };

/**
 * Pustí `fn`, až je volné místo mezi souběžnými podáními, a místo pak vždy
 * vrátí. Čekající nedrží žádné spojení; končící podání předá místo rovnou
 * dalšímu ve frontě. Kromě podejBalik ho volá vyridObjednavku kolem celé
 * své transakce, když bude balík podávat (pak podejBalik s `transakce`).
 */
export async function sMistemPodani(fn) {
  if (mista.obsazeno < MAX_SOUBEZNYCH_PODANI) mista.obsazeno += 1;
  else await new Promise((pust) => { mista.fronta.push(pust); });
  try {
    return await fn();
  } finally {
    const dalsi = mista.fronta.shift();
    if (dalsi) dalsi();
    else mista.obsazeno -= 1;
  }
}

/** Kolik podání balíku v procesu právě běží a kolik čeká na místo (pro testy). */
export function stavSoubeznychPodani() {
  return { bezi: mista.obsazeno, ceka: mista.fronta.length };
}

async function provedPodani(sql, log, id, { automat, now, uzivatelId, zdroj, potvrzenyNejisty, pozadej, znacka, notify }) {
  const [o] = await nactiStav(sql, id, now, { vyrizeni: zdroj === 'vyrizeni', samo: zdroj !== 'rucne' });
  if (!o) return vysledek('prekazka', { prekazka: 'nenalezena' });

  const ulozene = String(o.tracking_number ?? '').trim();
  const cislo = normalizujCisloZasilky(ulozene);
  if (cislo) {
    // Číslo dorazilo jinudy (web po timeoutu, Stripe, dobírka): stará chyba neplatí.
    if (o.ma_zaznam && o.kod) {
      await sql`UPDATE podani_baliku SET kod = '', chyba = '', podano_at = COALESCE(podano_at, ${now}) WHERE order_id = ${id}`;
    }
    return vysledek('uz-ma', { cislo, tracking: o.tracking_number });
  }
  if (automat && !o.kandidat) return vysledek('preskoceno', { prekazka: o.prekazka });
  // Volný text z Airtable: web by odpověděl „už podáno“ a nic by se nespravilo.
  if (ulozene) return vysledek('prekazka', { prekazka: 'neplatne-cislo' });

  if (o.prekazka) {
    if (automat && HLASENE_PREKAZKY.has(o.prekazka)) {
      const text = textPrekazky(o.prekazka, o);
      await zapisPrekazku(sql, id, { kod: o.prekazka, chyba: text, zdroj, uzivatelId });
      await ohlasNepodanyBalik(sql, log, notify, o, { kod: o.prekazka, chyba: text });
    }
    return vysledek('prekazka', { prekazka: o.prekazka });
  }
  // Po nejistém výsledku mohla zásilka v Zásilkovně vzniknout a další žádost
  // by založila druhou: znovu ji podá jen ikona na detailu (zdroj 'rucne')
  // po otázce v okně, automat, vyřízení ani expedice ne (rozhodnutí majitele
  // 16. 12. 2026). Na rozdíl od 'bez-odpovedi' to po 5 minutách nepřestane.
  if (o.kod === 'nejiste' && zdroj !== 'rucne') {
    log?.info?.({ orderId: id, order: o.order_number, zdroj }, 'Balík po nejistém výsledku podá jen ikona, web se nevolá');
    return vysledek('prekazka', { prekazka: 'nejiste', kod: 'nejiste', chyba: o.chyba });
  }
  // Ikona jen po okně, které varovalo právě před tímhle pokusem (formulář
  // nese jeho pořadí). Stránka otevřená před nejistým výsledkem, nebo ikona,
  // která čekala na zámek za pokusem, jenž tak skončil, varování neukázala:
  // web se nevolá, hláška obsluze řekne proč a okno pak varuje.
  if (o.kod === 'nejiste' && potvrzenyNejisty !== String(o.pokusu)) {
    log?.info?.({ orderId: id, order: o.order_number, pokusu: o.pokusu, potvrzenyNejisty }, 'Ikona bez varování o nejistém výsledku, web se nevolá');
    return vysledek('prekazka', { prekazka: 'nejiste-mezitim', kod: 'nejiste', chyba: o.chyba });
  }
  if (cekaNaOdpoved(o, now)) return vysledek('probiha', { kod: 'bez-odpovedi', chyba: o.chyba });

  // Automat nepodá balík k platbě, která zálohovku nepokryla (u objednávky
  // z nabídky to hlídá zaplaceno_at v prekazkaBalikuSql). Tiše: doplatek nebo
  // ruční podání vyřeší obsluha, push o nižší platbě chodí jinudy.
  if (automat && !o.z_nabidky) {
    const pokryti = await pokrytiZalohove(sql, { id: o.proforma_id, total_amount: o.proforma_castka, currency: o.proforma_mena });
    if (!pokryti.pokryto) return vysledek('prekazka', { prekazka: 'nedoplaceno' });
  }

  // Nastavení e-shopu před voláním: bez identity, tajemství nebo adresy by
  // web nikdo nezavolal a pokus by se tvářil jako výpadek webu.
  let brand = null;
  let nastaveni = '';
  try {
    brand = await znacka(o.shop_id);
    if (!brand) nastaveni = 'E-shop nemá vyplněnou identitu';
  } catch (err) {
    nastaveni = err?.message || 'E-shop nemá vyplněnou identitu';
  }
  if (!nastaveni && !(await webhookSecretEshopu(o.shop_id, log, brand))) {
    nastaveni = o.shop_slug === VYCHOZI_ESHOP ? 'SHOP_WEBHOOK_SECRET není nastaveno' : 'E-shop nemá tajemství pro podání balíku';
  }
  if (!nastaveni && !brand?.url) nastaveni = 'E-shop nemá vyplněnou adresu';
  if (nastaveni) {
    const pokusu = await zapisPokus(sql, id, { kod: 'nastaveni', chyba: nastaveni, zdroj, uzivatelId, now });
    log?.warn?.({ orderId: id, order: o.order_number, chyba: nastaveni, pokusu }, 'Balík se nepodal: chybí nastavení e-shopu');
    if (automat) await ohlasNepodanyBalik(sql, log, notify, o, { kod: 'nastaveni', chyba: nastaveni });
    return vysledek('chyba', { kod: 'nastaveni', chyba: nastaveni });
  }

  const pokusu = await zapisPokus(sql, id, { kod: 'bez-odpovedi', chyba: 'Čeká se na odpověď webu e-shopu', zdroj, uzivatelId, now });
  let odpoved;
  try {
    odpoved = await pozadej(log, brand, { id: o.id, shop_id: o.shop_id, order_number: o.order_number, email: o.email });
  } catch (err) {
    odpoved = { ok: false, error: err?.message || String(err) };
  }

  // Web zapisuje číslo zásilky PATCHem ještě před odpovědí; rozhoduje databáze.
  const [cerstva] = await sql`SELECT tracking_number FROM shop_orders WHERE id = ${id}`;
  const nove = normalizujCisloZasilky(cerstva?.tracking_number);
  if (nove) {
    await sql`UPDATE podani_baliku SET kod = '', chyba = '', podano_at = ${now} WHERE order_id = ${id}`;
    log?.info?.({ orderId: id, order: o.order_number, zasilka: nove, zdroj }, 'Balík podán');
    return vysledek('podano', { cislo: nove, tracking: cerstva.tracking_number });
  }

  const kod = kodChyby(odpoved);
  const chyba = textChyby(odpoved);
  await sql`UPDATE podani_baliku SET kod = ${kod}, chyba = ${orez(chyba)} WHERE order_id = ${id}`;
  log?.warn?.({ orderId: id, order: o.order_number, kod, chyba, pokusu, zdroj }, 'Balík se nepodal');
  // Odmítnutí a nejistý výsledek automat dál nezkouší (kandidatAutomatuSql), push hned.
  const ohlasit = kod === 'odmitnuto' || kod === 'nejiste' || pokusu >= MAX_AUTO_POKUSU;
  if (automat && ohlasit) await ohlasNepodanyBalik(sql, log, notify, o, { kod, chyba });
  return vysledek('chyba', { kod, chyba });
}

/**
 * Automat po zaplacení: projde převody zaplacené po zapnutí přepínače
 * e-shopu (s `orderId` jen tu jednu objednávku) a o balík požádá přes
 * podejBalik. Souběžný běh objednávku přeskočí (zámek bez čekání). Do
 * `davka` se počítají jen skutečné žádosti na web (výsledek podano nebo
 * chyba), nedoplacené a přeskočené ne. Sám nikdy nevyhodí.
 *
 * Vrací pole { orderId, vysledek, cislo, tracking, prekazka, kod, chyba }
 * (bez přeskočených).
 */
export async function podejBalikyPoZaplaceni(sql, log, {
  orderId = null, now, notify = sendPushToAll, pozadej, znacka, davka = DAVKA,
} = {}) {
  const okamzik = okamzikZ(now);
  let kandidati;
  try {
    kandidati = await sql`
      SELECT o.id
        FROM shop_orders o
        JOIN shops s ON s.id = o.shop_id
        ${posledniZalohova(sql)}
        LEFT JOIN podani_baliku b ON b.order_id = o.id
       WHERE ${kandidatAutomatuSql(sql, okamzik)}
         AND btrim(o.tracking_number) = ''
         AND ${prekazkaBalikuSql(sql)} IN ('', 'bez-vydejniho-mista', 'bez-emailu')
         ${orderId ? sql`AND o.id = ${String(orderId)}` : sql``}
       ORDER BY o.created_at, o.id
       LIMIT ${MAX_KANDIDATU}`;
  } catch (err) {
    log?.error?.({ err, orderId }, 'Objednávky k podání balíku po zaplacení se nepodařilo načíst');
    return [];
  }

  const vysledky = [];
  let zadosti = 0;
  // Každá žádost s časem, kdy opravdu běží: s pomalým webem trvá běh minuty
  // (10 × 30 s) a pokus zapsaný časem začátku běhu by zkrátil 5minutovou
  // ochranu po timeoutu i odstup automatu.
  const zacatek = Date.now();
  for (const { id } of kandidati) {
    if (zadosti >= davka) break;
    try {
      const v = await podejBalik(sql, log, id, {
        automat: true, zdroj: 'automat', now: new Date(okamzik.getTime() + (Date.now() - zacatek)), notify,
        ...(pozadej ? { pozadej } : {}), ...(znacka ? { znacka } : {}),
      });
      if (v.vysledek === 'preskoceno') continue;
      if (v.vysledek === 'podano' || v.vysledek === 'chyba') zadosti++;
      vysledky.push({ orderId: id, ...v });
    } catch (err) {
      zadosti++;
      log?.error?.({ err, orderId: id }, 'Balík po zaplacení se nepodařilo podat');
      vysledky.push({ orderId: id, ...vysledek('chyba', { chyba: err?.message || 'neznámá chyba' }) });
    }
  }
  if (vysledky.length) log?.info?.({ vysledky: vysledky.map((v) => [v.orderId, v.vysledek, v.kod || v.prekazka]) }, 'Balíky po zaplacení');
  return vysledky;
}

/** Běh automatu na pozadí: { dalsi: volby připlánovaného běhu | null, hotovo }. */
let naPozadi = null;

/**
 * Automat na pozadí (webhook banky, tlačítko Stáhnout z Fio, zpětná
 * likvidace), volající na web e-shopu nečeká. Naráz běží jen jeden běh:
 * požadavek během běhu si jen připlánuje jeden další hned po něm (vezme
 * i kandidáty, kteří přibyli po začátku běžícího běhu), víc požadavků se
 * slije do jednoho. Dávka webhooků tak nepustí víc běhů souběžně. Vrací
 * slib, který se splní po posledním běhu a nikdy nevyhodí (pro testy).
 */
export function podejBalikyNaPozadi(sql, log, volby = {}) {
  if (naPozadi) {
    naPozadi.dalsi = slucVolbyNaPozadi(naPozadi.dalsi, volby);
    return naPozadi.hotovo;
  }
  const beh = { dalsi: null, hotovo: null };
  naPozadi = beh;
  beh.hotovo = (async () => {
    try {
      for (let v = volby; v; v = beh.dalsi) {
        beh.dalsi = null;
        try {
          await podejBalikyPoZaplaceni(sql, log, v);
        } catch (err) {
          log?.error?.({ err, orderId: v.orderId ?? null }, 'Balík po zaplacení na pozadí selhal');
        }
      }
    } finally {
      if (naPozadi === beh) naPozadi = null;
    }
  })();
  return beh.hotovo;
}

/** Dva požadavky v jeden: jen tatáž objednávka zůstane, jinak další běh projde všechny. */
function slucVolbyNaPozadi(pripravene, nove) {
  if (!pripravene) return nove;
  const tataz = pripravene.orderId && String(pripravene.orderId) === String(nove.orderId ?? '');
  return { ...nove, orderId: tataz ? pripravene.orderId : null };
}

/**
 * Stav ikony balíku na detailu objednávky (pro šablonu detailu). `order`
 * stačí s id, všechno ostatní se čte z databáze. Vrací:
 *
 *   {
 *     stav: 'stitek' | 'podat' | 'nelze' | 'probiha',
 *     cislo,        normalizované číslo zásilky ('' bez balíku)
 *     zobrazeni,    číslo po trojicích („Z 123 456 789“)
 *     titulek,      title a aria-label ikony; u 'nelze' důvod
 *     otazka,       data-potvrdit: u 'podat' vždy, u 'stitek' jen
 *                   u nezaplacené nebo stornované objednávky, jinak '';
 *                   po chybě s ní, po nejistém výsledku i s pravidlem
 *                   a postupem (OTAZKA_NEJISTE)
 *     predchozi,    u 'podat' ta část otázky o předchozím pokusu, jinak '':
 *                   zakázka na míru má vlastní začátek (src/pletarky-kus.js)
 *     nadpis,       data-potvrdit-nadpis ('' = odvodí se z otázky)
 *     ano,          data-potvrdit-ano
 *     adresa,       'stitek': GET štítku, 'podat': POST podání, jinak ''
 *     posledni,     { kod, chyba, at, zdroj, pokusu, podanoAt } nebo null;
 *                   u 'stitek' vždy s prázdným kod a chyba
 *     prekazka,     kód překážky ('' když žádná)
 *     upozorneni,   text řádku Balík po nejistém výsledku ('nejiste')
 *                   UPOZORNENI_NEJISTE: u 'podat' místo „Zatím nepodaný“,
 *                   u 'nelze' s překážkou platby (nezaplaceno, nedoplaceno)
 *                   za důvodem, po zaplacení ho podá jen ikona; u storna
 *                   po nejistém výsledku nebo žádosti bez odpovědi (i po
 *                   konci cekaDo, jako okno Stornována)
 *                   UPOZORNENI_STORNO_NEJISTE (vzniklou zásilku zrušit);
 *                   jinak ''
 *     poZaplaceni,  automat po zaplacení objednávku vezme, až platba dorazí
 *                   (balikPoZaplaceniSql: zapnutý přepínač, převod, bez
 *                   nejistého výsledku, odmítnutí webem, chybějících údajů
 *                   a vyčerpaných pokusů); detail podle něj slibuje „Balík
 *                   se podá sám“
 *     nejistyPokus, u 'podat' po nejistém výsledku pořadí toho pokusu
 *                   (pole nejisty_pokus formuláře ikony, podejBalik
 *                   `potvrzenyNejisty`), jinak ''
 *     priVyrizeni,  co s balíkem udělá ruční vyřízení teď (provedPodani se
 *                   zdrojem 'vyrizeni', otázka okna Vyřízena v src/stav-objednavky.js):
 *                   '' číslo zásilky už je, 'podat' požádá web e-shopu,
 *                   'nelze' překážka (prekazkaVyrizeni), 'nejiste' po nejistém
 *                   výsledku web nevolá (podá jen ikona), 'probiha' předchozí
 *                   žádost ještě nemá odpověď, web nevolá do cekaDo
 *     prekazkaVyrizeni  překážka při vyřízení: karta platbu nepotřebuje,
 *                   jinak táž jako `prekazka` ('' když žádná)
 *     cekaDo,       Date konce 5minutového okna po žádosti bez odpovědi
 *                   (ikona i vyřízení do té doby web nevolají), jinak null
 *   }
 */
export async function stavBalikuProDetail(sql, order, { now } = {}) {
  const okamzik = okamzikZ(now);
  const id = String(order?.id ?? '').trim();
  const [o] = id ? await nactiStav(sql, id, okamzik) : [];
  const zaklad = {
    cislo: '', zobrazeni: '', otazka: '', predchozi: '', nadpis: '', ano: '', adresa: '', posledni: null, upozorneni: '', nejistyPokus: '',
    priVyrizeni: '', prekazkaVyrizeni: '', cekaDo: null, poZaplaceni: false,
  };
  if (!o) {
    return { ...zaklad, stav: 'nelze', titulek: PREKAZKY_BALIKU.nenalezena, prekazka: 'nenalezena', priVyrizeni: 'nelze', prekazkaVyrizeni: 'nenalezena' };
  }

  const posledni = o.ma_zaznam && (o.kod || o.posledni_pokus_at || o.podano_at)
    ? { kod: o.kod, chyba: o.chyba, at: o.posledni_pokus_at, zdroj: o.zdroj, pokusu: o.pokusu, podanoAt: o.podano_at }
    : null;
  const detail = `/ucetnictvi/objednavky/${encodeURIComponent(o.id)}`;
  const ulozene = String(o.tracking_number ?? '').trim();
  const cislo = normalizujCisloZasilky(ulozene);

  // Ruční vyřízení v pořadí provedPodani se zdrojem 'vyrizeni': s číslem
  // zásilky balík nežádá, pak neplatné číslo, překážka (karta bez potvrzené
  // platby ji nemá), nejistý výsledek (podá jen ikona) a 5 minut po žádosti
  // bez odpovědi. Ikona má překážky přísnější, proto zvlášť.
  const cekaDo = cislo ? null : konecCekani(o, okamzik);
  const prekazkaVyrizeni = cislo ? '' : ulozene ? 'neplatne-cislo' : o.prekazka_vyrizeni;
  const vyrizeni = {
    priVyrizeni: cislo ? '' : prekazkaVyrizeni ? 'nelze' : o.kod === 'nejiste' ? 'nejiste' : cekaDo ? 'probiha' : 'podat',
    prekazkaVyrizeni, cekaDo,
    // Ne o vyřízení, ale do každého výsledku stejně: vezme ho automat po zaplacení?
    poZaplaceni: Boolean(o.po_zaplaceni),
  };

  if (cislo) {
    const zobrazeni = formatujCisloZasilky(cislo);
    // Web e-shopu podá balík i nezaplacenému převodu (zákazník po neúspěšné
    // kartě přepne na převod): štítek jde, ale až po otázce.
    const nezaplaceny = o.payment_method === 'Bankovní převod' && ['nezaplaceno', 'nedoplaceno'].includes(o.prekazka);
    const otazka = nezaplaceny ? 'Objednávka ještě není zaplacená. Štítek otevřít i tak?'
      : o.prekazka === 'storno' ? 'Objednávka je stornovaná. Štítek otevřít i tak?'
      : '';
    // Číslo zásilky je, chyba posledního pokusu už neplatí (třeba timeout,
    // po kterém číslo dorazilo PATCHem webu), jako u 'uz-ma' v provedPodani.
    const podany = posledni && { ...posledni, kod: '', chyba: '' };
    return {
      ...zaklad, ...vyrizeni, stav: 'stitek', cislo, zobrazeni, titulek: `Štítek Zásilkovny ${zobrazeni}`,
      otazka, ano: otazka ? 'Otevřít štítek' : '', adresa: `${detail}/stitek`, posledni: podany, prekazka: o.prekazka,
    };
  }
  if (ulozene) {
    return { ...zaklad, ...vyrizeni, stav: 'nelze', titulek: textPrekazky('neplatne-cislo', o), posledni, prekazka: 'neplatne-cislo' };
  }
  if (o.prekazka) {
    // Nezaplacená po nejistém výsledku (třeba zrušené párování): po zaplacení
    // ho automat ani expedice nepodají, řádek Balík radí jako u 'podat'.
    const nejiste = posledni?.kod === 'nejiste' && ['nezaplaceno', 'nedoplaceno'].includes(o.prekazka);
    // Stornovaná po nejistém výsledku nebo žádosti bez odpovědi webu, i po
    // 5 minutách (další pokus už nebude), jako okno Stornována: zásilka mohla
    // vzniknout, řádek Balík řekne, ať ji zruší (bez rady podat).
    const stornoNejiste = o.prekazka === 'storno' && ['nejiste', 'bez-odpovedi'].includes(posledni?.kod);
    return {
      ...zaklad, ...vyrizeni, stav: 'nelze', titulek: textPrekazky(o.prekazka, o), posledni, prekazka: o.prekazka,
      upozorneni: nejiste ? UPOZORNENI_NEJISTE : stornoNejiste ? UPOZORNENI_STORNO_NEJISTE : '',
    };
  }
  if (cekaDo) {
    return { ...zaklad, ...vyrizeni, stav: 'probiha', titulek: TITULKY_BALIKU.probiha, posledni, prekazka: '' };
  }

  const misto = String(o.pickup_point_name ?? '').trim() || `č. ${String(o.pickup_point_id).trim()}`;
  let predchozi = '';
  if (posledni?.kod && posledni.kod !== 'bez-vydejniho-mista' && posledni.kod !== 'bez-emailu') {
    const kdy = posledni.at ? ` (${CAS.format(new Date(posledni.at))})` : '';
    predchozi = `Předchozí pokus${kdy} skončil chybou: ${bezTecky(posledni.chyba) || 'neznámá chyba'}.`;
    // Po nejistém výsledku podá balík jen tahle ikona: okno řekne proč a co dělat.
    if (posledni.kod === 'nejiste') predchozi += ` ${OTAZKA_NEJISTE}`;
    else if (posledni.kod === 'bez-odpovedi') predchozi += ' Pokud balík v Zásilkovně už vznikl, nový nezakládejte.';
  }
  const nejiste = posledni?.kod === 'nejiste';
  return {
    ...zaklad, ...vyrizeni, stav: 'podat', titulek: TITULKY_BALIKU.podat, predchozi, nadpis: 'Podat balík do Zásilkovny?',
    otazka: `Web e-shopu založí zásilku na výdejní místo ${misto}. Štítek pak otevřete touto ikonou.${predchozi && ` ${predchozi}`}`,
    ano: 'Podat balík', adresa: `${detail}/podat-balik`, posledni, prekazka: '',
    upozorneni: nejiste ? UPOZORNENI_NEJISTE : '',
    // Okno varovalo před tímhle pokusem: ikona s ním projde (provedPodani).
    nejistyPokus: nejiste ? String(o.pokusu) : '',
  };
}

/**
 * Web e-shopu zapisuje číslo zásilky PATCHem (/api/toneracek/orders/:id/tracking,
 * /api/eshop/orders/:id/tracking). Přepis jiného, už uloženého čísla se jen
 * zaloguje: chování API se nemění, ale dvě zásilky k jedné objednávce
 * (třeba souběh ikony a expedice před zámkem) jdou dohledat. Vrací true,
 * když varoval.
 */
export function zalogujPrepisCislaZasilky(log, { orderId, puvodni, nove, zdroj = '' } = {}) {
  const stare = String(puvodni ?? '').trim();
  const nova = String(nove ?? '').trim();
  if (!stare || stare === nova) return false;
  const a = normalizujCisloZasilky(stare);
  if (a && a === normalizujCisloZasilky(nova)) return false;
  log?.warn?.({ orderId, puvodni: stare, nove: nova, zdroj }, 'Web e-shopu přepsal číslo zásilky objednávky jiným');
  return true;
}
