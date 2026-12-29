/**
 * Automatická expedice zaplacených objednávek do skladu.
 *
 * V den expedice od nastaveného času (pražského) odejde skladu jeden e-mail
 * se všemi zaplacenými objednávkami, které ještě nedostal, a se štítky
 * Zásilkovny v příloze. Dny a čas má každý e-shop vlastní
 * (`shops.warehouse_dispatch_days`, `warehouse_dispatch_time`, migrace 056):
 * Toneráček ve všední dny v 6:00; Dílna Vlněnka expedici do skladu nemá
 * (balík u převodu jí vzniká po zaplacení, src/balik-po-zaplaceni.js).
 * Co přijde po posledním odeslání, čeká na další den expedice.
 *
 * ## Pořadí zápisů se nesmí měnit
 *
 * claim → výběr → balíky → štítky → **razítko** → odeslání → `email_sent_at`
 * → dokončení.
 *
 * Řádek běhu vzniká PŘED prací a razítko na objednávkách PŘED odesláním.
 * Kdyby se to „zjednodušilo“ na „pošli a pak zapiš“, stačil by pád procesu
 * mezi přijetím e-mailu Resendem a commitem (deploy v 06:02, SIGTERM) a sklad
 * by druhý den balil tytéž objednávky podruhé. Když odeslání selže, razítko
 * se zase odvolá – proto `warehouse_sent_by IS NULL`, ať se nesmaže ruční
 * označení obsluhy.
 *
 * ## Pražský čas se počítá, nečte
 *
 * Dockerfile nenastavuje TZ ani neinstaluje tzdata a v Coolify to nikdo
 * negarantuje, takže `new Date().getHours()` může být UTC. Okno i datum běhu
 * proto počítá `prazskyCas()` přes `Intl` (src/prazsky-cas.js).
 *
 * ## Zaplaceno se nepozná z jednoho sloupce
 *
 * Karta: Stripe webhook zapíše `shop_orders.status = 'Zaplaceno'` a e-shop
 * hned podá balík – proto u karty platí i vyplněný tracking (obsluha může
 * stav v administraci přepsat zpátky na „Přijata“). Převod: jediný spolehlivý
 * signál je zálohová faktura ve stavu „Zaplacena“; tracking u převodu nic
 * neznamená, protože e-shop podá balík i u nezaplacené objednávky, když
 * zákazník po neúspěšné kartě přepne na převod. Dobírka se platí při převzetí,
 * balík má od založení.
 *
 * ## Vydaná objednávka dodavateli (migrace 082)
 *
 * U e-shopu, jehož sklad je dodavatel zboží (`shops.expedice_objednavka`,
 * Toneráček → TOP), je e-mail skladu objednávka. K běhu proto vznikne
 * vydaná objednávka zboží (src/nakupni-doklady.js) ve stavu Objednaná
 * s položkami odeslaných objednávek. Až za bodem bez návratu (`email_sent_at`)
 * a nikdy nevyhazuje: e-mail nezdrží ani nezdvojí, chyba jde do logu
 * a pushe a objednávku jde založit tlačítkem v Nastavení → Eshopy →
 * Expedice do skladu. Jedna na běh (zámek běhu a UNIQUE).
 */

import { getDb } from './db.js';
import { brandForShopId } from './brand.js';
import { fetchPacketLabelPdf, otocStitekNaSirku } from './packeta.js';
import { sendExpediceEmail } from './email.js';
import { esc } from './email-templates.js';
import { sendPushToAll } from './push.js';
import { jenDatum, prazskyCas, prazskeDatum, ceskeDatum } from './prazsky-cas.js';
import { zalozObjednavkuDodavateli, STAVY_OTEVRENE_VO } from './nakupni-doklady.js';
import { stavPrehleduSql } from './stav-prehledu.js';

// Testy a routy objednávek ho berou odsud, kde byl dřív doma.
export { prazskyCas };

// ── Konstanty ─────────────────────────────────────────────────

/**
 * Kadence e-shopu bez vlastního nastavení: všední dny v 6:00. Tak jezdila
 * expedice pro všechny, než si ji e-shop mohl nastavit (migrace 056).
 */
export const VYCHOZI_KADENCE = Object.freeze({ dny: Object.freeze([1, 2, 3, 4, 5]), cas: '06:00' });

/**
 * Dopočtené řádky, které e-shop ukládá mezi položky objednávky (doprava,
 * dobírka, sleva za registraci). Zrcadlo `ADJUSTMENT_SKUS` v e-shopu –
 * sklad je vychystávat nemá.
 *
 * PRACE je práce pletařky na objednávce z vydané nabídky (zakázka Dílny):
 * není zboží, sklad ji nebalí a do tržeb za zboží nepatří. V e-shopu mezi
 * ADJUSTMENT_SKUS není, zákazník ji vidí jako běžnou položku. Kopie
 * seznamu je v src/marketing/kpi.js.
 */
export const PSEUDO_SKU = ['SLEVA-REG', 'DOPRAVA', 'DOBIRKA', 'PRACE'];

/** Běh visící v „probiha“ déle než tohle spadl i s procesem. */
const ZAMRZLY_BEH_MS = 30 * 60_000;

/** Kolikrát se běh po přechodné chybě zopakuje, než si řekne o obsluhu. */
const MAX_POKUSU = 6;

/** Lineární backoff mezi pokusy: 10, 20, 30… minut. */
const BACKOFF_MS = 10 * 60_000;

/**
 * HTTP stavy e-shopu, které se opakováním nespraví. Bere je i balík po
 * zaplacení (src/balik-po-zaplaceni.js): trvalé odmítnutí se neopakuje.
 */
export const TRVALE_HTTP = Object.freeze([400, 401, 403, 404, 422]);

/**
 * E-shop, který jde v automatické expedici první a jehož odkazy a pushe zůstávají
 * bez označení e-shopu (seznam objednávek ho ukazuje bez ?eshop=).
 */
const VYCHOZI_ESHOP = 'toneracek';

/**
 * Rada po nejistém výsledku podání balíku (rozhodnutí majitele 16. 12. 2026
 * „Nic samo, jen ikonou“), stejná pro všechny e-shopy i stavy objednávky:
 * balík podá vždy ikona na detailu, a když zásilka v Zásilkovně vznikla, až
 * po jejím zrušení. Zásilka odeslaná rovnou ze Zásilkovny by v One SEIL
 * zůstala bez čísla zásilky a u e-shopu s expedicí do skladu (Toneráček) by
 * ranní expedice objednávku zadržovala napořád, i vyřízenou. S číslem
 * zásilky z ikony ji další běh pošle se štítkem. Sdílí ji důvod zadržení níž
 * i texty v src/balik-po-zaplaceni.js (řádek Balík, hlášky, push automatu,
 * okno ikony stejnými slovy) a okno Vyřízena v src/stav-objednavky.js;
 * `kde` upřesní ikonu („ na detailu objednávky“ v pushi a důvodu zadržení,
 * „ v záhlaví“ v textech vykreslených na detailu, kde ikona je).
 */
export function radaPoNejistem(kde = '') {
  return `když zásilka nevznikla, podejte balík ikonou${kde}; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou`;
}

/** Začátek důvodu 'balik-nepotvrzen': co se stalo (seznam, push i detail). */
const NEPOTVRZEN = 'web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout';
/** Důvod 'balik-nepotvrzen' s celou radou; `kde` upřesní ikonu jako v radaPoNejistem. */
const nepotvrzenSRadou = (kde) => `${NEPOTVRZEN}: automat, vyřízení ani ranní expedice balík samy znovu nepodají – zkontrolujte Zásilkovnu: ${radaPoNejistem(kde)}`;

/**
 * Co se stalo, řečí obsluhy. Používá UI i push. Klíče jsou hodnoty
 * shop_orders.warehouse_hold_reason (CHECK migrace 037) a navíc
 * 'balik-nepotvrzen', jen text: duvodZadrzeni. Detail objednávky bere
 * duvodyNaDetailu (ikona je tam v záhlaví).
 */
export const DUVODY_POZASTAVENI = {
  // Každá objednávka jde dopravcem (Zásilkovna), osobní odběr e-shop nemá –
  // chybějící výdejní místo je chyba v datech, ne druh doručení.
  'bez-vydejniho-mista': 'objednávka nemá výdejní místo Zásilkovny, balík nelze podat – zkontrolujte objednávku v e-shopu',
  'balik-nepodan': 'e-shop balík nepodal (Zásilkovna nebo e-shop neodpověděl), zkusí se znovu',
  // Nejistý výsledek podání (podani_baliku.kod 'nejiste', src/balik-po-zaplaceni.js).
  'balik-nepotvrzen': nepotvrzenSRadou(' na detailu objednávky'),
  'stitek-nestazen': 'štítek se nepodařilo stáhnout ze Zásilkovny, zkusí se znovu',
  'neplatne-cislo-zasilky': 'číslo zásilky není platné číslo Zásilkovny',
};

/**
 * Texty důvodů zadržení pro detail objednávky (řádek Sklad, hláška
 * Odeslat do skladu): ikona balíku je tam v záhlaví. Když řádek Balík radu
 * po nejistém výsledku už nese (`radaVBaliku`: upozornění
 * UPOZORNENI_NEJISTE v src/balik-po-zaplaceni.js), řádek Sklad ji
 * neopakuje a odkáže na něj. Seznam i push berou DUVODY_POZASTAVENI.
 */
export function duvodyNaDetailu({ radaVBaliku = false } = {}) {
  return {
    ...DUVODY_POZASTAVENI,
    'balik-nepotvrzen': radaVBaliku
      ? `${NEPOTVRZEN} – balík podá jen ikona v záhlaví, postup je v řádku Balík`
      : nepotvrzenSRadou(' v záhlaví'),
  };
}

/**
 * Krátké texty do pushe ranní expedice („#123 – …; #124 – …“), bez středníku.
 * Po nejistém výsledku i krátký text řekne, že vzniklou zásilku je třeba
 * před podáním ikonou zrušit, jinak by k objednávce vznikla druhá.
 */
const DUVODY_KRATCE = {
  'bez-vydejniho-mista': 'bez výdejního místa',
  'balik-nepodan': 'balík se nepodal',
  'balik-nepotvrzen': 'balík nepotvrzený: zkontrolujte Zásilkovnu, vzniklou zásilku zrušte, pak balík podejte ikonou',
  'stitek-nestazen': 'štítek se nestáhl',
  'neplatne-cislo-zasilky': 'neplatné číslo zásilky',
};

/**
 * Klíč textu v DUVODY_POZASTAVENI pro zadrženou objednávku. Po nejistém
 * výsledku podání (`kodBaliku` = podani_baliku.kod 'nejiste', bez čísla
 * zásilky) zůstává v databázi 'balik-nepodan': warehouse_hold_reason hlídá
 * CHECK a weby e-shopů ho čtou v objednávce (o.*), nová hodnota by změnila
 * odpověď API. Obsluha ale dostane text, že balík podá jen ikona, s radou
 * radaPoNejistem (pro každý stav objednávky stejnou).
 */
export function duvodZadrzeni(reason, kodBaliku = '') {
  return reason === 'balik-nepodan' && kodBaliku === 'nejiste' ? 'balik-nepotvrzen' : reason;
}

// ── Čisté funkce (bez databáze, testovatelné) ─────────────────

export function jePseudoPolozka(sku) {
  return PSEUDO_SKU.includes(String(sku ?? '').trim().toUpperCase());
}

/**
 * Multipack se pozná podle SKU: v katalogu mají prefix `MC` (inkousty) nebo
 * `MT` (tonery), běžné zboží `C` nebo `T`. Sloupec `multipack_id` použít nejde
 * – je ve schématu od začátku a nikdy se neplní.
 */
export function jeMultipack(sku) {
  return /^M[A-Z]\d/i.test(String(sku ?? '').trim());
}

/**
 * Číslo zásilky na jeden tvar: bez mezer, velkými písmeny, s vedoucím „Z“.
 *
 * Je to klíč, pod kterým se objednávky slučují do jedné zásilky, i název
 * přílohy. Tvar hodnoty není zaručený – e-shop ukládá čárový kód Zásilkovny
 * doslova a u objednávek přenesených z Airtable je to volný text, co kdo
 * napsal. Co nevypadá jako číslo zásilky, vrací prázdný řetězec; volající
 * takovou objednávku pozastaví, místo aby si o štítek řekl s nesmyslem.
 */
export function normalizujCisloZasilky(raw) {
  const bezMezer = String(raw ?? '').replace(/\s+/g, '').toUpperCase();
  const kandidat = /^[A-Z]/.test(bezMezer) ? bezMezer : `Z${bezMezer}`;
  return /^[A-Z]{1,2}\d{6,}$/.test(kandidat) ? kandidat : '';
}

/** „Z864684“ → „Z 864 684“. Po trojicích zleva, zbytek se přilepí na konec. */
export function formatujCisloZasilky(norm) {
  const hodnota = String(norm ?? '');
  if (!hodnota) return '';
  const prefix = hodnota.match(/^[A-Za-z]+/)?.[0] ?? '';
  const skupiny = hodnota.slice(prefix.length).match(/\d{1,3}/g) ?? [];
  // Osamocená číslice na konci („… 789 0“) se čte hůř než čtyřmístná skupina.
  if (skupiny.length > 1 && skupiny[skupiny.length - 1].length === 1) {
    skupiny[skupiny.length - 2] += skupiny.pop();
  }
  return [prefix, ...skupiny].filter(Boolean).join(' ');
}

/**
 * Jeden řádek vychystávacího seznamu: „11208 - 2x - Canon CRG-737“.
 *
 * Když kód dodavatele chybí (objednávky před nasazením, multipacky), tiskne se
 * místo něj interní SKU a řádek si nese varování – sklad má poznat, že to není
 * kód, podle kterého vychystává.
 */
export function radekPolozky(item) {
  const kodDodavatele = String(item?.supplier_code ?? '').trim();
  const sku = String(item?.sku ?? '').trim();
  const kod = kodDodavatele || sku || '?';
  const pocet = Number(item?.quantity ?? 1) || 1;
  const nazev = String(item?.name ?? '').trim() || 'bez názvu';

  let varovani = null;
  if (!kodDodavatele && jeMultipack(sku)) varovani = 'multipack, chybí kód dodavatele';
  else if (!kodDodavatele) varovani = 'chybí kód dodavatele';
  else if (jeMultipack(sku)) varovani = 'multipack';

  return { kod, pocet, nazev, text: `${kod} - ${pocet}x - ${nazev}`, varovani };
}

/**
 * Objednávky do skupin po zásilkách. Jedna zásilka = jeden nadpis v e-mailu.
 * Objednávky bez použitelného čísla zásilky sem nepatří – volající je
 * pozastaví dřív.
 */
export function seskupPodleZasilek(objednavky, polozkyPodleObjednavky) {
  const skupiny = new Map();

  for (const objednavka of objednavky) {
    const norm = normalizujCisloZasilky(objednavka.tracking_number);
    if (!norm) continue;

    let skupina = skupiny.get(norm);
    if (!skupina) {
      skupina = { norm, zobrazeni: formatujCisloZasilky(norm), orderNumbers: [], radky: [] };
      skupiny.set(norm, skupina);
    }
    skupina.orderNumbers.push(String(objednavka.order_number ?? ''));

    const polozky = polozkyPodleObjednavky?.get?.(objednavka.id) ?? [];
    for (const item of polozky) {
      if (jePseudoPolozka(item.sku)) continue;
      skupina.radky.push(radekPolozky(item));
    }
  }

  return [...skupiny.values()];
}

// ── Kadence ──────────────────────────────────────────────────

const CAS_KADENCE = /^([01]\d|2[0-3]):([0-5]\d)/;

/**
 * Kadence e-shopu z řádku `shops`: dny jako ISO čísla (1 = pondělí) a čas
 * „HH:MM“. Sloupec TIME vrací postgres.js jako „19:00:00“. Řádek bez sloupců
 * (starý dotaz, test) dostane výchozí kadenci; prázdné pole dnů je platné
 * a znamená „jen ručně“.
 */
export function kadenceEshopu(shop) {
  const surove = shop?.warehouse_dispatch_days;
  const dny = Array.isArray(surove)
    ? [...new Set(surove.map(Number).filter(d => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
    : [...VYCHOZI_KADENCE.dny];
  const m = String(shop?.warehouse_dispatch_time ?? '').match(CAS_KADENCE);
  return { dny, cas: m ? `${m[1]}:${m[2]}` : VYCHOZI_KADENCE.cas };
}

/**
 * Dny a čas z formuláře nastavení. Vrací null, když čas nedává smysl – dny
 * mimo 1–7 se tiše zahodí (zaškrtávátka jiné hodnoty neposílají).
 */
export function kadenceZFormulare({ dny, cas }) {
  const m = String(cas ?? '').trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  const vybrane = [].concat(dny ?? []).map(d => Number(d))
    .filter(d => Number.isInteger(d) && d >= 1 && d <= 7);
  return {
    dny: [...new Set(vybrane)].sort((a, b) => a - b),
    cas: `${m[1].padStart(2, '0')}:${m[2]}`,
  };
}

const minutyCasu = (cas) => {
  const [h, m] = String(cas).split(':').map(Number);
  return h * 60 + m;
};

/**
 * Okno pro odeslání: den expedice od nastaveného času. Bez horní hranice
 * schválně – když server ležel do jedenácti, je lepší poslat v jedenáct než
 * až příští den expedice.
 */
export function jeVOkne({ den, hodina, minuta = 0 }, kadence = VYCHOZI_KADENCE) {
  return kadence.dny.includes(den) && hodina * 60 + minuta >= minutyCasu(kadence.cas);
}

const DNY_KRATCE = ['', 'po', 'út', 'st', 'čt', 'pá', 'so', 'ne'];
// „ve středu a v neděli“ – předložka podle prvního písmene dne.
const DNY_V = ['', 'v pondělí', 'v úterý', 've středu', 've čtvrtek', 'v pátek', 'v sobotu', 'v neděli'];

/** „6:00“ z „06:00“. */
const casCesky = (cas) => String(cas).replace(/^0(\d)/, '$1');

/** Popisky dnů pro zaškrtávátka v nastavení. */
export const DNY_EXPEDICE = Object.freeze([1, 2, 3, 4, 5, 6, 7].map(d => [d, DNY_KRATCE[d][0].toUpperCase() + DNY_KRATCE[d].slice(1)]));

/** Kadence řečí obsluhy: „ve všední dny v 6:00“, „ve středu a v neděli v 19:00“. */
export function popisKadence(kadence) {
  const { dny, cas } = kadence;
  if (!dny.length) return 'jen ručně, automat neposílá';
  const klic = dny.join(',');
  let kdy;
  if (klic === '1,2,3,4,5,6,7') kdy = 'každý den';
  else if (klic === '1,2,3,4,5') kdy = 've všední dny';
  else if (klic === '6,7') kdy = 'o víkendu';
  else {
    const nazvy = dny.map(d => DNY_V[d]);
    kdy = nazvy.length === 1 ? nazvy[0] : `${nazvy.slice(0, -1).join(', ')} a ${nazvy.at(-1)}`;
  }
  return `${kdy} v ${casCesky(cas)}`;
}

/**
 * Nejbližší termín automatické expedice po `now`: „st 3. 12. v 19:00“, null
 * u „jen ručně“. Dnešek, jehož čas už minul, se nepočítá – běh buď proběhl,
 * nebo právě poběží, a co se zaplatí teď, půjde až příště.
 */
export function pristiExpedice(kadence, now = new Date()) {
  if (!kadence.dny.length) return null;
  const ted = prazskyCas(now);
  const minutyTed = ted.hodina * 60 + ted.minuta;
  const [rok, mesic, den] = ted.datum.split('-').map(Number);
  for (let posun = 0; posun <= 7; posun++) {
    const denTydne = ((ted.den - 1 + posun) % 7) + 1;
    if (!kadence.dny.includes(denTydne)) continue;
    if (posun === 0 && minutyTed >= minutyCasu(kadence.cas)) continue;
    const d = new Date(Date.UTC(rok, mesic - 1, den + posun));
    return `${DNY_KRATCE[denTydne]} ${d.getUTCDate()}. ${d.getUTCMonth() + 1}. v ${casCesky(kadence.cas)}`;
  }
  return null;
}

/**
 * Co dělat s dnešním automatickým během. Čistá rozhodovací matice, aby se
 * obnova po pádu dala otestovat bez databáze.
 */
export function rozhodniBeh({ dnesni, now = new Date(), bezi = false }) {
  if (!dnesni) return { akce: 'zalozit', duvod: 'dnes ještě neběželo' };
  if (dnesni.status === 'odeslano' || dnesni.status === 'prazdno') {
    return { akce: 'nic', duvod: 'dnes už doběhlo' };
  }

  const stari = now.getTime() - new Date(dnesni.started_at).getTime();

  if (dnesni.status === 'probiha') {
    if (bezi) return { akce: 'nic', duvod: 'běh právě probíhá v tomhle procesu' };
    if (stari < ZAMRZLY_BEH_MS) return { akce: 'nic', duvod: 'běh probíhá' };
    // Zamrzlý běh, který stihl odeslat, se jen dopíše – druhý e-mail nikdy.
    if (dnesni.email_sent_at) return { akce: 'dokoncit', duvod: 'e-mail odešel, chybí jen dokončení' };
    return { akce: 'oznacit-chybu', duvod: 'Běh přerušen restartem serveru' };
  }

  if (dnesni.status === 'chyba') {
    const pokus = Number(dnesni.attempt) || 1;
    if (pokus >= MAX_POKUSU) return { akce: 'nic', duvod: 'vyčerpané pokusy, čeká se na obsluhu' };
    if (stari < pokus * BACKOFF_MS) return { akce: 'nic', duvod: 'čeká se na další pokus' };
    return { akce: 'opakovat', duvod: `pokus ${pokus + 1}` };
  }

  return { akce: 'nic', duvod: `neznámý stav ${dnesni.status}` };
}

const CZ_DATUM_CAS = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', weekday: 'short', day: 'numeric', month: 'numeric', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const CZ_DATUM = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric',
});

export function zasilkyPlural(n) {
  if (n === 1) return 'zásilka';
  if (n >= 2 && n <= 4) return 'zásilky';
  return 'zásilek';
}

/**
 * Tělo e-mailu pro sklad. Nadpisem je číslo zásilky, pod ním řádky položek –
 * přesně v tom tvaru, na který je sklad zvyklý. Pozastavené objednávky se sem
 * nepíšou, to je interní věc administrace.
 */
export function sestavEmail({ shopName, obdobiOd, obdobiDo = new Date(), skupiny }) {
  const pocet = skupiny.length;
  const subject = `Expedice ${shopName}: ${CZ_DATUM.format(obdobiDo)} (${pocet} ${zasilkyPlural(pocet)})`;

  const obdobi = obdobiOd
    ? `za období od <strong>${esc(CZ_DATUM_CAS.format(new Date(obdobiOd)))}</strong> do <strong>${esc(CZ_DATUM_CAS.format(obdobiDo))}</strong>`
    : `k <strong>${esc(CZ_DATUM_CAS.format(obdobiDo))}</strong>`;

  const bloky = skupiny.map((skupina) => {
    const radky = skupina.radky.length
      ? skupina.radky.map(r =>
          `${esc(r.text)}${r.varovani ? ` <span style="color:#b45309">(${esc(r.varovani)})</span>` : ''}`
        ).join('<br>')
      : '<span style="color:#b45309">objednávka bez položek – zkontrolujte ji v administraci</span>';

    const cisla = skupina.orderNumbers.map(n => `#${esc(n)}`).join(', ');

    return `
        <p style="margin:18px 0 4px;font-size:15px;color:#18181b"><strong>${esc(skupina.zobrazeni)}</strong>
          <span style="color:#71717a;font-size:12px">obj. ${cisla}</span></p>
        <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;color:#27272a;line-height:1.7">${radky}</div>`;
  }).join('');

  const html = `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 8px">
          posíláme objednávky k expedici ${obdobi}.
          Štítky Zásilkovny jsou v příloze, jeden soubor na zásilku.
        </p>
${bloky}
        <p style="font-size:13px;color:#64748b;margin:24px 0 0">
          Celkem ${pocet} ${zasilkyPlural(pocet)}. Zprávu generuje One SEIL automaticky.
        </p>`;

  return { subject, html };
}

// ── Práce s databází ──────────────────────────────────────────

export class ExpediceBeziError extends Error {
  constructor() {
    super('Expedice pro tenhle e-shop právě běží');
    this.name = 'ExpediceBeziError';
  }
}

/**
 * Podmínka „objednávka patří do skladu“. Jediná definice, kterou sdílí automatický
 * běh, ruční odeslání (tlačítko na detailu, hromadná akce, „Odeslat expedici
 * teď“) i seznam objednávek – kdyby si každý filtroval po svém, ikona
 * v administraci by tvrdila něco jiného než e-mail.
 *
 * Očekává alias `o` (shop_orders) a `p` (poslední zálohová faktura).
 *
 * Převod ze schválené nabídky jde do skladu až s `nabidky.zaplaceno_at`
 * (konečná faktura vznikla, src/nabidky-po-zaplaceni.js): když platby
 * zálohovku nepokryly, objednávka čeká, dokud obsluha nespáruje doplatek
 * nebo nepřijme nižší platbu. Sloupec Sklad ji pak ukáže jako nezaplacenou.
 *
 * Objednávka v otevřené vydané objednávce zboží u e-shopu, jehož sklad není
 * dodavatel (objednanoDoSkladuSql), do skladu nejde, dokud zboží nedorazí:
 * vynechá ji automat i ruční odeslání a sloupec Sklad ji ukáže jako
 * Objednáno do skladu. Toneráčku (sklad je dodavatel TOP) se to netýká.
 */
export function podminkaKExpedici(sql, shop) {
  return sql`(${zaplacenoEshopu(sql, shop)}) AND NOT ${objednanoDoSkladuSql(sql)}`;
}

/** Zaplaceno a sklad to ještě nemá, u jednoho e-shopu; bez vydaných objednávek (stav skladu). */
function zaplacenoEshopu(sql, shop) {
  // DATE sloupec z pg přijde jako Date; do dotazu patří „YYYY-MM-DD“, ať se nekonvertuje přes pásmo.
  const od = jenDatum(shop.warehouse_dispatch_since) ?? '1970-01-01';
  return podminka(sql, shop.id, od);
}

/**
 * Tatáž podmínka zaplacení pro všechny e-shopy naráz (celkový přehled objednávek):
 * e-shop a začátek expedice se berou z připojené tabulky `s` (shops), ne
 * z jednoho e-shopu předem. Slouží jen stavu skladu: automatický běh i ruční
 * odeslání jedou vždy po e-shopu (podminkaKExpedici).
 */
function zaplacenoVsech(sql) {
  return podminka(sql, sql`s.id`, sql`COALESCE(s.warehouse_dispatch_since, DATE '1970-01-01')`);
}

/**
 * Sloupec `pred_spustenim` seznamů objednávek (text „Přijata před spuštěním
 * expedice“ v src/stav-skladu.js): objednávka je starší než pražská půlnoc
 * začátku expedice `od` a podmínku zaplacení by bez něj splnila (zaplacená,
 * nebo dobírka). Stará nezaplacená tak dál píše „Nezaplaceno“. `shopId`
 * i `od` jako u podminka; bez začátku expedice '1970-01-01' = nikdy.
 */
function predSpustenimSql(sql, shopId, od) {
  return sql`(o.created_at < (${od}::date::timestamp AT TIME ZONE 'Europe/Prague')
          AND ${podminka(sql, shopId, '1970-01-01')})`;
}

/**
 * Jádro: zaplaceno a sklad to ještě nemá. `shopId` i `od` jsou hodnota, nebo
 * fragment SQL.
 *
 * Objednávka z nabídky bez řádku zboží (jen práce pletařky, doprava) do
 * skladu nejde: sklad nemá co balit. Vyřízenou ji označí obsluha, faktura
 * už existuje. Řádek bez SKU se počítá jako zboží (běžná nabídka
 * zákazníkovi ho mít smí).
 */
function podminka(sql, shopId, od) {
  return sql`
        o.shop_id = ${shopId}
    AND o.warehouse_sent_at IS NULL
    AND o.created_at >= (${od}::date::timestamp AT TIME ZONE 'Europe/Prague')
    AND o.status NOT IN ('Stornována', 'Čeká na platbu', 'Platba se nezdařila')
    AND (
         (o.payment_method = 'Platba kartou'   AND (o.status IN ('Zaplaceno', 'Vyřízena') OR o.tracking_number <> ''))
      OR (o.payment_method = 'Bankovní převod' AND p.status = 'Zaplacena')
      OR  o.payment_method = 'Dobírka'
    )
    AND (o.payment_method <> 'Bankovní převod'
         OR NOT EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id AND n.zaplaceno_at IS NULL))
    AND NOT ${bezZboziSql(sql)}`;
}

/**
 * Objednávka z nabídky bez řádku zboží (jen práce pletařky, doprava): sklad
 * nemá co balit, do expedice nejde. Alias `o`. Sdílí ji podmínka expedice
 * i sloupec `bez_zbozi` seznamů objednávek, ať sloupec Sklad u takové
 * objednávky nepíše „Nezaplaceno“. Prázdné SKU je zboží (sloupec je
 * NOT NULL, běžná nabídka zákazníkovi ho mít smí).
 */
export function bezZboziSql(sql) {
  return sql`(EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM shop_order_items i
                           WHERE i.order_id = o.id AND upper(btrim(i.sku)) <> ALL(${PSEUDO_SKU}::text[])))`;
}

/**
 * Zakázka na míru, jejíž hotový kus jede k zákazníkovi v balíku objednávky.
 * Alias `o`. Balík jí nepodá zaplacení, vyřízení ani expedice, kus ještě není
 * upletený: podá ho až poptávka (poslatZakaznikovi v src/pletarky-kus.js).
 * `na_miru` zapisuje schválení nabídky jen u e-shopu s výrobními kroky. Na
 * přepínač zakazky_z_nabidky se neptá, vypnutí rozjeté zakázky nemění.
 */
export function zakazkaPletarkySql(sql) {
  return sql`EXISTS (SELECT 1 FROM nabidky n
                      WHERE n.shop_order_id = o.id AND n.stav = 'schvalena' AND n.na_miru AND n.doruceni = 'zakaznik')`;
}

/**
 * Balík objednávky je na jméno pletařky (doruceni 'prijemce') a ta zakázku už
 * nemá: vyměnila se, výběr skončil nebo její profil zmizel (příjemce je pak
 * NULL). Příze by odešla té, která ji plést nebude. Alias `o`, jen e-shop
 * s výrobními kroky.
 */
export function prizeJineSql(sql) {
  return sql`EXISTS (SELECT 1 FROM nabidky n
                       JOIN shop_poptavky sp ON sp.shop_id = o.shop_id AND sp.vyrobni_kroky
                      WHERE n.shop_order_id = o.id AND n.stav = 'schvalena' AND n.doruceni = 'prijemce'
                        AND NOT EXISTS (SELECT 1 FROM poptavky_pletarky v
                                         WHERE v.poptavka_id = n.poptavka_id AND v.stav = 'vybrana'
                                           AND v.pletarka_id = n.prijemce_pletarka_id))`;
}

// ── Vydané objednávky zboží ve stavu skladu (rozhodnutí 16. 12. 2026) ──
//
// Alias `o`. Příznaky e-shopu se čtou v SQL podle `o.shop_id`, nikdy
// z objektu e-shopu v JS: seznam objednávek načítá e-shopy bez těchto
// sloupců a chybějící hodnota by Toneráček přepnula na e-shop bez skladu.

/**
 * E-shop bez skladu: nemá adresu skladu a jeho sklad není dodavatel
 * (`expedice_objednavka` vypnutý). Zboží zákazníkům posílá sám: objedná ho
 * vydanou objednávkou a po potvrzení dodávky (Dorazilo) ho odešle (Dílna
 * Vlněnka, Osami, ISVANA). Do skladu odtud nic nejde, stav skladu proto
 * nikdy není ceka ani blokovano.
 */
export function bezSkladuSql(sql) {
  return sql`EXISTS (SELECT 1 FROM shops s0 WHERE s0.id = o.shop_id
                       AND NOT s0.expedice_objednavka AND btrim(s0.warehouse_email) = '')`;
}

/**
 * Zboží je objednané: objednávka je v otevřené vydané objednávce zboží
 * (STAVY_OTEVRENE_VO, jako záložka Otevřené) a sklad jejího e-shopu není
 * dodavatel. Do skladu nejde (podminkaKExpedici). U Toneráčku nikdy:
 * e-mail expedice je tam objednávka u TOP.
 */
export function objednanoDoSkladuSql(sql) {
  return sql`(EXISTS (SELECT 1 FROM shops s0 WHERE s0.id = o.shop_id AND NOT s0.expedice_objednavka)
          AND ${vVydaneObjednavce(sql, sql`d0.stav = ANY(${STAVY_OTEVRENE_VO}::text[])`)})`;
}

/** Zboží dorazilo: objednávka je v Dodané vydané objednávce zboží (Dorazilo nebo ručně). */
export function dodanoDoSkladuSql(sql) {
  return vVydaneObjednavce(sql, sql`d0.stav = 'dodana'`);
}

/**
 * Vazba objednávky na vydanou objednávku zboží (migrace 082, index order_id)
 * s podmínkou nad `d0`; jen vazby, které platí (ucinnaVazbaSql).
 */
function vVydaneObjednavce(sql, stav) {
  return sql`EXISTS (SELECT 1 FROM nakupni_doklady_objednavky v0
                       JOIN nakupni_doklady d0 ON d0.id = v0.doklad_id AND d0.druh = 'vydana_objednavka'
                      WHERE v0.order_id = o.id AND ${stav} AND ${ucinnaVazbaSql(sql, 'v0')})`;
}

/**
 * Platí vazba `v` (alias řádku nakupni_doklady_objednavky) pro stav skladu
 * a pro to, co je u dodavatele (objednaneKody v src/objednat-u-dodavatele.js)?
 * Vazba s celým zbožím (kody_zbytku prázdné: ručně, z expedice Toneráčku,
 * zakládaná VO) platí vždy. Vazba jen kvůli zbytku balení (migrace 099,
 * navazZbytky a prevedZbytek) platí, dokud objednávka nepřišla o vlastní
 * balení: je aspoň jedna vazba s celým zbožím na nezrušenou VO, nebo
 * objednávka žádnou vazbu s celým zbožím nemá a vazba není smíšená (čistě
 * zbytková, `smisena` FALSE). Smíšená (`smisena`) je zbytková vazba
 * objednávky, která měla, když akce vazbu zapisovala nebo běžela, vazbu
 * s celým zbožím na nezrušenou VO (vlastniVoSql: oznacSmisene, navazZbytky,
 * prevedZbytek), ať ta VO vznikla dřív, v témže běhu, nebo později. Smíšená
 * objednávka je tak po zrušení i po smazání své VO zase K objednání a akce
 * ji vezme celou; smazání VO vezme vazbu s celým zbožím kaskádou, příznak na
 * zbytkové vazbě zůstane. Čistě zbytková dál sleduje VO zdroje. Když smíšené
 * akce nic nového neobjedná, změní jí zbytkové vazby na celé (zbytkyNaCele).
 */
export function ucinnaVazbaSql(sql, v) {
  const a = sql(v);
  return sql`(cardinality(${a}.kody_zbytku) = 0
     OR COALESCE((SELECT bool_or(dv.stav <> 'zrusena')
                    FROM nakupni_doklady_objednavky pv
                    JOIN nakupni_doklady dv ON dv.id = pv.doklad_id AND dv.druh = 'vydana_objednavka'
                   WHERE pv.order_id = ${a}.order_id AND cardinality(pv.kody_zbytku) = 0), NOT ${a}.smisena))`;
}

/**
 * Objednávka `orderId` (hodnota, nebo sloupec jako sql`v.order_id`) má vazbu
 * s celým zbožím na nezrušenou vydanou objednávku: vlastní zboží
 * u dodavatele. Její zbytkové vazby jsou pak smíšené (`smisena`, migrace 099)
 * a platí jen s takovou vazbou (ucinnaVazbaSql). Bere ho oznacSmisene
 * v src/objednat-u-dodavatele.js na konci běhu akce, navazZbytky i prevedZbytek
 * při zápisu zbytkové vazby.
 */
export function vlastniVoSql(sql, orderId) {
  return sql`EXISTS (SELECT 1 FROM nakupni_doklady_objednavky cv
                       JOIN nakupni_doklady cd ON cd.id = cv.doklad_id AND cd.druh = 'vydana_objednavka' AND cd.stav <> 'zrusena'
                      WHERE cv.order_id = ${orderId} AND cardinality(cv.kody_zbytku) = 0)`;
}

/**
 * Bez platné vazby na nezrušenou vydanou objednávku zboží: jen tehdy platí
 * značka „skladem“ (objednavky_vykryte_skladem, migrace 099). Vlastní VO
 * má před značkou vždy přednost.
 */
const bezZiveVazby = (sql) => sql`NOT ${vVydaneObjednavce(sql, sql`d0.stav <> 'zrusena'`)}`;

/**
 * Zboží je skladem: Objednat u dodavatele nenašlo nic k objednání a zapsalo
 * značku (src/objednat-u-dodavatele.js), objednávka nemá platnou vazbu na
 * nezrušenou VO. Jen u e-shopu bez skladu (stavZPodminky), storno a ostatní
 * podmínky zaplacení vyhrají jako u každého stavu.
 */
function vykrytoSklademSql(sql) {
  return sql`(EXISTS (SELECT 1 FROM objednavky_vykryte_skladem z0 WHERE z0.order_id = o.id) AND ${bezZiveVazby(sql)})`;
}

/**
 * Sloupec `skladem_at`: kdy Objednat u dodavatele zjistilo, že je zboží
 * skladem (text stavu Připraveno k odeslání v src/stav-skladu.js), jen když
 * značka platí (vykrytoSklademSql), jinak NULL.
 */
const sklademAtSql = (sql) => sql`(SELECT z1.created_at FROM objednavky_vykryte_skladem z1
                                    WHERE z1.order_id = o.id AND ${bezZiveVazby(sql)})`;

/**
 * Stav pro sloupec „Sklad“ v administraci, texty a ikony v src/stav-skladu.js.
 * Staví na téže podmínce zaplacení jako e-mail.
 */
export function skladStavSql(sql, shop) {
  return stavZPodminky(sql, zaplacenoEshopu(sql, shop));
}

/**
 * `zaplaceno` je čistá podmínka zaplacení (podminka) bez vydaných objednávek:
 * Objednáno do skladu je právě zaplacená objednávka, kterou podminkaKExpedici
 * nepustí. Pořadí větví rozhoduje:
 *
 *   odeslano     sklad ji dostal (vždy první, i u e-shopu bez skladu)
 *   vyrizeno     e-shop bez skladu, objednávka Vyřízená
 *   objednano    zaplacená v otevřené vydané objednávce (přepínač Objednávka
 *                u dodavatele vypnutý, s adresou skladu i bez ní)
 *   naskladneno  e-shop bez skladu, zaplacená, vydaná objednávka Dodaná,
 *                nebo bez nezrušené VO se značkou „skladem“ (vykrytoSklademSql)
 *   k_objednani  e-shop bez skladu, zaplacená, zatím neobjednaná
 *   blokovano    zaplacená, expedice ji zadržela
 *   ceka         zaplacená, čeká na expedici
 *   neplati      ostatní (nezaplacená, stornovaná, bez zboží, před začátkem expedice)
 *
 * Toneráček (sklad je dodavatel) má stavy i výběr expedice jako dřív. E-shop
 * s adresou skladu a vypnutým přepínačem po Dodané (nebo Zrušené) vydané
 * objednávce znovu čeká na sklad. Do `warehouse_sent_at` ani
 * `warehouse_hold_reason` se za nové stavy nic nezapisuje: na razítku stojí
 * DUZP dobírky, sledování zásilek, připomínka platby i healthcheck.
 */
function stavZPodminky(sql, zaplaceno) {
  const bezSkladu = bezSkladuSql(sql);
  return sql`CASE
      WHEN o.warehouse_sent_at IS NOT NULL THEN 'odeslano'
      WHEN ${bezSkladu} AND o.status = 'Vyřízena' THEN 'vyrizeno'
      WHEN ${objednanoDoSkladuSql(sql)} AND (${zaplaceno}) THEN 'objednano'
      WHEN ${bezSkladu} AND (${dodanoDoSkladuSql(sql)} OR ${vykrytoSklademSql(sql)}) AND (${zaplaceno}) THEN 'naskladneno'
      WHEN ${bezSkladu} AND (${zaplaceno}) THEN 'k_objednani'
      WHEN o.warehouse_hold_reason <> '' AND (${zaplaceno}) THEN 'blokovano'
      WHEN (${zaplaceno}) THEN 'ceka'
      ELSE 'neplati'
    END`;
}

/**
 * Poslední zálohová faktura objednávky (alias `p`), z ní se pozná zaplacený
 * převod; přednost má zaplacená. Sloupce nad rámec stavu potřebují automatiky
 * po zaplacení (okamžik zaplacení ze src/zaplaceni-zalohove.js, okno dne platby).
 */
export const posledniZalohova = (sql) => sql`
    LEFT JOIN LATERAL (
      SELECT id, status, paid_date, modified_at, total_amount, currency FROM accounting_invoices
      WHERE order_id = o.id AND type = 'proforma'
      ORDER BY (status = 'Zaplacena') DESC, created_at DESC
      LIMIT 1
    ) p ON TRUE`;

/**
 * Poddotaz nad shop_orders obohacený o `sklad_stav`, `bez_zbozi`,
 * `bez_skladu` (e-shop bez skladu, bezSkladuSql: texty stavu skladu
 * v src/stav-skladu.js pak sklad nezmiňují), `pred_spustenim` (zaplacená
 * přijatá před spuštěním expedice, predSpustenimSql) a `skladem_at` (platná
 * značka „skladem“, sklademAtSql) a `stav_prehledu` (zobrazený stav,
 * src/stav-prehledu.js). `where` si dodá volající (aliasy `o` a `p`).
 */
export function objednavkySeStavemSkladu(sql, shop, where) {
  const od = jenDatum(shop.warehouse_dispatch_since) ?? '1970-01-01';
  return sql`
    SELECT o.*, ${skladStavSql(sql, shop)} AS sklad_stav, ${bezZboziSql(sql)} AS bez_zbozi,
           ${bezSkladuSql(sql)} AS bez_skladu, ${predSpustenimSql(sql, shop.id, od)} AS pred_spustenim,
           ${sklademAtSql(sql)} AS skladem_at, ${stavPrehleduSql(sql)} AS stav_prehledu
    FROM shop_orders o
    ${posledniZalohova(sql)}
    ${where}`;
}

/**
 * Stav skladu objednávky, jaký by měla po přepnutí na každý ze `stavy`:
 * táž podmínka jako sloupec Sklad (skladStavSql), jen s jiným `status`
 * (řádek s přepsaným stavem přes jsonb_populate_record). Potvrzení změny
 * stavu na detailu podle něj řekne, jestli objednávka do skladu půjde
 * (src/stav-objednavky.js). Vrací { [stav]: sklad_stav }, neznámá
 * objednávka {}.
 */
export async function stavSkladuPoZmene(sql, shop, orderId, stavy) {
  const radky = await sql`
    SELECT st.status AS cil, ${skladStavSql(sql, shop)} AS sklad_stav
      FROM shop_orders o0
     CROSS JOIN unnest(${stavy}::text[]) AS st(status)
     CROSS JOIN LATERAL jsonb_populate_record(NULL::shop_orders, to_jsonb(o0) || jsonb_build_object('status', st.status)) AS o
     ${posledniZalohova(sql)}
     WHERE o0.id = ${orderId} AND o0.shop_id = ${shop.id}`;
  return Object.fromEntries(radky.map((r) => [r.cil, r.sklad_stav]));
}

/**
 * Totéž přes všechny e-shopy (celkový přehled objednávek). Stav skladu
 * počítá každé objednávce podle jejího e-shopu; `where` může sahat
 * i na alias `s` (shops).
 */
export function objednavkyVsechEshopuSeStavemSkladu(sql, where) {
  return sql`
    SELECT o.*, ${stavZPodminky(sql, zaplacenoVsech(sql))} AS sklad_stav, ${bezZboziSql(sql)} AS bez_zbozi,
           ${bezSkladuSql(sql)} AS bez_skladu,
           ${predSpustenimSql(sql, sql`s.id`, sql`COALESCE(s.warehouse_dispatch_since, DATE '1970-01-01')`)} AS pred_spustenim,
           ${sklademAtSql(sql)} AS skladem_at, ${stavPrehleduSql(sql)} AS stav_prehledu
    FROM shop_orders o
    JOIN shops s ON s.id = o.shop_id
    ${posledniZalohova(sql)}
    ${where}`;
}

/**
 * S `orderId` jen ta jedna objednávka (tlačítko „Odeslat do skladu“ na
 * detailu), s `orderIds` jen vybrané ze seznamu – a v obou případech jen
 * ty, které by šly i automaticky. Ruční odeslání tedy nepošle skladu nic, co
 * by automat zadržel jako nezaplacené, co sklad už má, ani objednávku, která
 * čeká na zboží od dodavatele.
 */
export async function najdiObjednavkyKExpedici(sql, shop, { orderId = null, orderIds = null } = {}) {
  const vyber = orderId ? sql`AND o.id = ${orderId}`
    : orderIds ? sql`AND o.id = ANY(${orderIds}::text[])`
    : sql``;
  return sql`
    SELECT * FROM (${
      objednavkySeStavemSkladu(sql, shop, sql`WHERE ${podminkaKExpedici(sql, shop)} ${vyber}`)
    }) x ORDER BY x.created_at`;
}

export async function nactiPolozky(sql, orderIds) {
  const mapa = new Map(orderIds.map(id => [id, []]));
  if (!orderIds.length) return mapa;

  const rows = await sql`
    SELECT order_id, sku, supplier_code, name, quantity
    FROM shop_order_items
    WHERE order_id = ANY(${orderIds}::text[])
    ORDER BY id`;

  for (const row of rows) mapa.get(row.order_id)?.push(row);
  return mapa;
}

/**
 * Požádá e-shop, ať podá zásilku u Zásilkovny.
 *
 * Bydlelo to v routách objednávek, protože jediným volajícím bylo přepnutí na
 * „Vyřízena“. Teď to potřebuje i automatický běh: u převodu vzniká balík až tím
 * přepnutím, takže zaplacená objednávka ráno žádný štítek nemá.
 *
 * Nikdy nevyhazuje – přepnutí stavu ani automatický běh nesmí spadnout kvůli tomu,
 * že Zásilkovna zrovna neodpovídá. Vrací i HTTP stav, aby volající poznal
 * trvalou chybu (chybí výdejní místo) od přechodné (e-shop je dole).
 *
 * Volá ji jen podejBalik (src/balik-po-zaplaceni.js): zámek objednávky,
 * záznam pokusu a kontrola, že objednávka balík dostat smí. `fetchImpl`
 * jde podstrčit v testech.
 */
export async function pozadejEshopOPodaniBaliku(log, brand, order, { fetchImpl = fetch } = {}) {
  const secret = await webhookSecretEshopu(order.shop_id ?? brand?.id, log, brand);
  if (!secret) {
    const toneracek = brand?.slug === VYCHOZI_ESHOP;
    log?.warn?.({ order: order.order_number, eshop: brand?.slug },
      toneracek
        ? 'SHOP_WEBHOOK_SECRET není nastaveno, balík se nepodal – podej ho ručně'
        : 'E-shop nemá vlastní tajemství pro podání balíku (Nastavení → Eshopy), balík se nepodal – podej ho ručně');
    return {
      ok: false,
      error: toneracek ? 'SHOP_WEBHOOK_SECRET není nastaveno' : 'E-shop nemá tajemství pro podání balíku',
    };
  }
  if (!brand?.url) return { ok: false, error: 'E-shop nemá vyplněnou adresu' };

  try {
    const res = await fetchImpl(`${brand.url}/api/orders/podat-balik`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify({ orderNumber: order.order_number, email: order.email }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      log?.error?.({ order: order.order_number, status: res.status, data },
        'E-shop odmítl podat balík');
      return { ok: false, httpStatus: res.status, error: data?.error || `HTTP ${res.status}` };
    }

    log?.info?.({ order: order.order_number, tracking: data.tracking, uzPodano: data.uzPodano },
      'Balík podán');
    return { ok: true, httpStatus: res.status, tracking: data.tracking || '', uzPodano: Boolean(data.uzPodano) };
  } catch (err) {
    log?.error?.({ err, order: order.order_number }, 'Podání balíku se nepodařilo vyžádat');
    return { ok: false, error: err.message };
  }
}

/**
 * Proč objednávce balík Zásilkovny nepodat, jako SQL výraz s kódem
 * překážky; prázdný řetězec = podat jde. Aliasy `o` (shop_orders) a `p`
 * (posledniZalohova). Sdílí ho automat po zaplacení, ikona na detailu
 * objednávky, expedice i vyřízení (podejBalik v src/balik-po-zaplaceni.js),
 * takže nezaplacená objednávka balík nedostane žádnou cestou. Texty
 * překážek jsou v PREKAZKY_BALIKU tamtéž.
 *
 * Zaplaceno se pozná jako v podmínce expedice: převod se zaplacenou
 * zálohovkou (objednávka z nabídky navíc se zaplaceno_at, jinak platby
 * zálohovku nepokryly), karta ve stavu Zaplaceno nebo Vyřízena nebo
 * s paid_at (platbu ohlásil web ze Stripe, obsluha mohla stav přepsat na
 * Přijata), dobírka vždy. Číslo zásilky si hlídá volající.
 *
 * `vyrizeni`: ruční vyřízení je výslovné potvrzení obsluhy, takže u karty
 * překážka 'nezaplaceno' neplatí (třeba Stripe webhook nedošel). Hned po
 * vyřízení má objednávka stav Vyřízena a balík by pustila ikona i expedice.
 * Převod hlídá vyřízení samo přes zálohovku.
 *
 * Zakázka na míru (zakazkaPletarkySql) balík dostane i bez zboží, jede v něm
 * hotový kus. `samo` = balík žádá automat, vyřízení nebo expedice, ne člověk:
 * u zakázky pak vrátí 'ceka-na-kus'. 'jina-pletarka' platí vždycky
 * (prizeJineSql).
 */
export function prekazkaBalikuSql(sql, { vyrizeni = false, samo = false } = {}) {
  const kartaPriVyrizeni = () => (vyrizeni ? sql`o.payment_method = 'Platba kartou'` : sql`FALSE`);
  return sql`(CASE
      WHEN o.status = 'Stornována' THEN 'storno'
      WHEN o.status IN ('Čeká na platbu', 'Platba se nezdařila') AND NOT ${kartaPriVyrizeni()} THEN 'nezaplaceno'
      WHEN ${bezZboziSql(sql)} AND NOT ${zakazkaPletarkySql(sql)} THEN 'bez-zbozi'
      WHEN o.payment_method = 'Bankovní převod' AND p.status IS DISTINCT FROM 'Zaplacena' THEN 'nezaplaceno'
      WHEN o.payment_method = 'Bankovní převod'
       AND EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id AND n.zaplaceno_at IS NULL) THEN 'nedoplaceno'
      WHEN o.payment_method = 'Platba kartou' AND o.status NOT IN ('Zaplaceno', 'Vyřízena') AND o.paid_at IS NULL
       AND NOT ${kartaPriVyrizeni()} THEN 'nezaplaceno'
      WHEN o.payment_method NOT IN ('Bankovní převod', 'Platba kartou', 'Dobírka') THEN 'neznama-platba'
      WHEN ${samo ? zakazkaPletarkySql(sql) : sql`FALSE`} THEN 'ceka-na-kus'
      WHEN ${prizeJineSql(sql)} THEN 'jina-pletarka'
      WHEN btrim(o.pickup_point_id) = '' THEN 'bez-vydejniho-mista'
      WHEN btrim(o.email) = '' THEN 'bez-emailu'
      ELSE ''
    END)`;
}

/**
 * Požádá web e-shopu o odpis skladu k objednávce z vydané nabídky
 * (zakázka Dílny): web odepíše zboží jako u své objednávky a pošle e-mail
 * „Objednat u dodavatele“. Volá ho src/nabidky-po-zaplaceni.js u převodu po
 * zaplacení zálohovky, u dobírky hned po schválení, jen u e-shopu se
 * zapnutým přepínačem shop_poptavky.zakazky_z_nabidky.
 *
 * Ověření jako podání balíku: tajemství e-shopu v hlavičce, číslo objednávky
 * a e-mail zákazníka v těle. Web odepisuje každou objednávku jen jednou,
 * opakovaný požadavek nic nezdvojí (`uzOdepsano`).
 *
 * Nikdy nevyhazuje. Vrací { ok, httpStatus, uzOdepsano } nebo { ok: false, error }.
 */
export async function pozadejEshopOOdpisSkladu(log, brand, order, { fetchImpl = fetch } = {}) {
  const secret = await webhookSecretEshopu(order.shop_id ?? brand?.id, log, brand);
  if (!secret) return { ok: false, error: 'E-shop nemá tajemství pro volání webu (Nastavení → Eshopy)' };
  if (!brand?.url) return { ok: false, error: 'E-shop nemá vyplněnou adresu' };

  try {
    const res = await fetchImpl(`${brand.url}/api/orders/odepsat-sklad`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify({ orderNumber: order.order_number, email: order.email }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      log?.error?.({ order: order.order_number, status: res.status, data }, 'E-shop odmítl odepsat sklad');
      return { ok: false, httpStatus: res.status, error: data?.error || `HTTP ${res.status}` };
    }
    log?.info?.({ order: order.order_number, uzOdepsano: Boolean(data.uzOdepsano) }, 'Sklad odepsán');
    return { ok: true, httpStatus: res.status, uzOdepsano: Boolean(data.uzOdepsano) };
  } catch (err) {
    log?.error?.({ err, order: order.order_number }, 'Odpis skladu se nepodařilo vyžádat');
    return { ok: false, error: err.message };
  }
}

/**
 * Tajemství pro volání e-shopu (hlavička x-webhook-secret).
 *
 * Toneráček jede jen na globální SHOP_WEBHOOK_SECRET jako před migrací 040;
 * `shops.webhook_secret` se u něj nečte a administrace mu ho nastavit nedá.
 * Jinak by jedno kliknutí v nastavení podepisovalo jeho balíky tajemstvím,
 * které e-shop Toneráčku nezná: podat-balik by vracel 401 a převody by se
 * vyřizovaly bez zásilky. S předanou značkou (`znacka` z brandForShopId) se
 * Toneráček na databázi vůbec neptá.
 *
 * Ostatní e-shopy mají jen vlastní tajemství. Globální je tajemství Toneráčku
 * – kdo ho zná, nechá u Toneráčku podat balík k jakékoli objednávce, i
 * nezaplacené –, takže se jinému e-shopu nikdy neposílá: bez vlastního
 * tajemství (i když se ho nepodaří načíst) se vrací '' a balík se nepodá
 * (volající to hlásí jako „podej ho ručně“, expedice objednávku zadrží).
 */
export async function webhookSecretEshopu(shopId, log, znacka = null) {
  const globalni = process.env.SHOP_WEBHOOK_SECRET || '';
  if (znacka?.slug === VYCHOZI_ESHOP && Number(znacka.id) === Number(shopId)) return globalni;
  if (!shopId) return '';

  let shop;
  try {
    [shop] = await getDb()`SELECT slug, webhook_secret FROM shops WHERE id = ${shopId}`;
  } catch (err) {
    log?.error?.({ err, shopId }, 'Tajemství e-shopu se nepodařilo načíst, balík se nepodá');
    return '';
  }
  if (!shop) return '';
  if (shop.slug === VYCHOZI_ESHOP) return globalni;
  return shop.webhook_secret || '';
}

/**
 * Zabere řádek běhu. U automatického běhu je `ON CONFLICT DO NOTHING` zámek
 * pro oba částečné indexy naráz: prázdný výsledek znamená „dnes už běželo“
 * nebo „něco právě běží“ a volající nemá co dělat.
 *
 * `orderId` jen u ručního běhu z detailu objednávky, `orderIds` u výběru ze
 * seznamu objednávek. Zámek „jeden rozběhnutý běh na e-shop“ platí i pro ně,
 * takže se nepotkají s automatickým během.
 */
export async function zalozBeh(sql, { shop, kind = 'auto', runDate, userId = null, orderId = null, orderIds = null }) {
  try {
    if (kind === 'auto') {
      const [row] = await sql`
        INSERT INTO warehouse_dispatches (shop_id, kind, run_date, status, attempt, recipient, s_objednavkou)
        VALUES (${shop.id}, 'auto', ${runDate}, 'probiha', 1, ${shop.warehouse_email}, ${Boolean(shop.expedice_objednavka)})
        ON CONFLICT DO NOTHING
        RETURNING *`;
      return row ?? null;
    }

    const [row] = await sql`
      INSERT INTO warehouse_dispatches (shop_id, kind, run_date, status, attempt, recipient, started_by, order_id, order_ids, s_objednavkou)
      VALUES (${shop.id}, 'rucni', ${runDate}, 'probiha', 1, ${shop.warehouse_email}, ${userId}, ${orderId},
              ${orderIds?.length ? sql`${orderIds}::text[]` : null}, ${Boolean(shop.expedice_objednavka)})
      RETURNING *`;
    return row;
  } catch (err) {
    if (err.code === '23505') throw new ExpediceBeziError();
    throw err;
  }
}

/** Další pokus po chybě. Compare-and-set: kdo neuspěje, nemá co dělat. */
export async function prevezmiBeh(sql, dnesni) {
  try {
    const [row] = await sql`
      UPDATE warehouse_dispatches
      SET status = 'probiha', attempt = attempt + 1, started_at = NOW(),
          error = '', email_sent_at = NULL, finished_at = NULL
      WHERE id = ${dnesni.id} AND status = 'chyba'
      RETURNING *`;
    return row ?? null;
  } catch (err) {
    if (err.code === '23505') return null;  // mezitím se rozběhl ruční běh
    throw err;
  }
}

/** Odvolá razítka, která nasadil tenhle běh. Ručního označení se nedotkne. */
async function odrazitkuj(sql, dispatchId) {
  await sql`
    UPDATE shop_orders
    SET warehouse_sent_at = NULL, warehouse_dispatch_id = NULL, modified_at = NOW()
    WHERE warehouse_dispatch_id = ${dispatchId} AND warehouse_sent_by IS NULL`;
}

async function oznacChybu(sql, dispatch, chyba) {
  await odrazitkuj(sql, dispatch.id);
  await sql`
    UPDATE warehouse_dispatches
    SET status = 'chyba', error = ${String(chyba).slice(0, 500)}, finished_at = NOW()
    WHERE id = ${dispatch.id}`;
}

/** Poslední krok běhu. Volá se i po restartu u běhu, jehož e-mail už odešel. */
export async function dokonciBeh(sql, dispatch) {
  const [row] = await sql`
    UPDATE warehouse_dispatches
    SET status = 'odeslano', finished_at = NOW()
    WHERE id = ${dispatch.id}
    RETURNING *`;
  return row ?? null;
}

/**
 * Od kdy se sbírá – začátek posledního doběhlého běhu, jinak nic. Odeslání
 * jedné objednávky z detailu ani výběru ze seznamu se nepočítá: ostatní
 * zaplacené objednávky zůstaly ležet a patří do období příštího běhu.
 */
async function zacatekObdobi(sql, shop, dispatch) {
  const [row] = await sql`
    SELECT started_at FROM warehouse_dispatches
    WHERE shop_id = ${shop.id} AND status IN ('odeslano', 'prazdno') AND id <> ${dispatch.id}
      AND order_id IS NULL AND order_ids IS NULL
    ORDER BY started_at DESC LIMIT 1`;
  return row?.started_at ?? null;
}

/**
 * Push o objednávkách, které skladu nešly. Dedupe na sedm dní podle
 * objednávky – objednávka bez výdejního místa by jinak bzučela každé ráno.
 * Text podle `duvod` položky, jinak podle `reason` (duvodNepodanehoBaliku).
 */
async function oznamPozastavene(sql, pozastavene, log, shop) {
  const nove = [];

  for (const polozka of pozastavene) {
    const [uz] = await sql`
      SELECT 1 FROM notification_log
      WHERE event_type = 'expedice_blokovana' AND event_key = ${String(polozka.order.id)}
        AND sent_at > NOW() - INTERVAL '7 days'
      LIMIT 1`;
    if (uz) continue;

    nove.push(polozka);
    const duvod = polozka.duvod ?? polozka.reason;
    await sql`
      INSERT INTO notification_log (event_type, event_key, message)
      VALUES ('expedice_blokovana', ${String(polozka.order.id)},
              ${`#${polozka.order.order_number}: ${DUVODY_POZASTAVENI[duvod] ?? duvod}`})`;
  }

  if (!nove.length) return;

  const vypis = nove.slice(0, 5)
    .map(p => `#${p.order.order_number} – ${DUVODY_KRATCE[p.duvod ?? p.reason] ?? p.reason}`)
    .join('; ');

  // U Toneráčku beze změny; u dalších e-shopů jméno v titulku a odkaz na
  // jejich seznam – jinak by push o objednávkách Dílny otevřel Toneráček.
  const jinyEshop = shop && shop.slug !== VYCHOZI_ESHOP;
  await sendPushToAll({
    title: jinyEshop
      ? `Expedice do skladu (${shop.name}): zadržené objednávky`
      : 'Expedice do skladu: zadržené objednávky',
    body: vypis + (nove.length > 5 ? ` a dalších ${nove.length - 5}` : ''),
    // E-shop jde do adresy vždy: seznam bez parametru je celkový přehled.
    url: '/ucetnictvi/objednavky?sklad=blokovano'
      + (shop ? `&eshop=${encodeURIComponent(shop.slug)}` : ''),
  }, 'expedice', { shopId: shop?.id ?? null }).catch(err => log?.warn?.({ err }, 'Push o zadržených objednávkách neodešel'));
}

/**
 * Jeden běh nad už zabraným řádkem. Vrací, co se stalo – volající to jen
 * ukáže obsluze, stav je vždycky v databázi.
 */
export async function spustExpedici(sql, log, { shop, dispatch, stahniStitek }) {
  try {
    return await provedExpedici(sql, log, { shop, dispatch, stahniStitek });
  } catch (err) {
    log?.error?.({ err, dispatchId: dispatch.id }, 'Běh expedice spadl');
    const [aktualni] = await sql`SELECT email_sent_at FROM warehouse_dispatches WHERE id = ${dispatch.id}`;
    if (aktualni?.email_sent_at) {
      // E-mail skladu odešel, spadlo až dopsání evidence. Razítka musí zůstat,
      // jinak by objednávky zítra odešly podruhé.
      await sql`UPDATE warehouse_dispatches SET status = 'odeslano', finished_at = NOW() WHERE id = ${dispatch.id}`;
      await zalozObjednavkuZExpedice(sql, log, dispatch.id);
      return { status: 'odeslano', orderCount: 0, heldCount: 0, error: err.message };
    }
    await oznacChybu(sql, dispatch, err.message);
    return { status: 'chyba', orderCount: 0, heldCount: 0, error: err.message };
  }
}

// `stahniStitek` jde podstrčit v testech (Zásilkovna se z testu nevolá).
async function provedExpedici(sql, log, { shop, dispatch, stahniStitek = fetchPacketLabelPdf }) {
  // Jedna objednávka z detailu nebo výběr ze seznamu: obsluha výsledek vidí
  // hned na stránce, push ostatním by jen bzučel – a zapsaný do
  // notification_log by na týden umlčel ten automatický, kdyby objednávka
  // zůstala zadržená.
  const vyber = Boolean(dispatch.order_id || dispatch.order_ids?.length);
  const oznam = (pozastavene) => (vyber ? null : oznamPozastavene(sql, pozastavene, log, shop));

  const objednavky = await najdiObjednavkyKExpedici(sql, shop, {
    orderId: dispatch.order_id, orderIds: dispatch.order_ids?.length ? dispatch.order_ids : null,
  });

  if (!objednavky.length) {
    await sql`
      UPDATE warehouse_dispatches
      SET status = 'prazdno', finished_at = NOW(), order_count = 0, held_count = 0
      WHERE id = ${dispatch.id}`;
    return { status: 'prazdno', orderCount: 0, heldCount: 0 };
  }

  // ── Balíky: u převodu zásilka do téhle chvíle vůbec nemusí existovat ──
  let brand = null;
  try {
    brand = await brandForShopId(shop.id);
  } catch (err) {
    log?.error?.({ err, shop: shop.slug }, 'Identita e-shopu chybí, balíky se nepodají');
  }

  const pripravene = [];
  const pozastavene = [];

  for (const order of objednavky) {
    const puvodni = String(order.tracking_number ?? '').trim();
    let norm = normalizujCisloZasilky(order.tracking_number);

    if (!norm && puvodni) {
      // Volný text z Airtable. E-shop by odpověděl „už podáno“ a nic by se nespravilo.
      pozastavene.push({ order, reason: 'neplatne-cislo-zasilky', prechodne: false });
      continue;
    }

    if (!norm && !String(order.pickup_point_id ?? '').trim()) {
      pozastavene.push({ order, reason: 'bez-vydejniho-mista', prechodne: false });
      continue;
    }

    if (!norm) {
      if (!brand) {
        pozastavene.push({ order, reason: 'balik-nepodan', prechodne: true });
        continue;
      }
      // Přes podejBalik jako automat po zaplacení a ikona na detailu: zámek
      // objednávky, záznam pokusu a číslo zásilky přečtené znovu po
      // odpovědi webu; po nejistém výsledku web nevolá (podá jen ikona).
      // Dynamický import: balik-po-zaplaceni.js importuje tenhle soubor.
      const { podejBalik } = await import('./balik-po-zaplaceni.js');
      const vysledek = await podejBalik(sql, log, order.id, { zdroj: 'expedice', cekat: true, znacka: async () => brand });

      if (vysledek.vysledek !== 'podano' && vysledek.vysledek !== 'uz-ma') {
        pozastavene.push({ order, ...duvodNepodanehoBaliku(vysledek) });
        continue;
      }
      norm = vysledek.cislo;
      order.tracking_number = vysledek.tracking;
    }

    pripravene.push({ order, norm });
  }

  // ── Štítky ──
  const prilohy = [];
  const kExpedici = [];

  for (const { order, norm } of pripravene) {
    try {
      // A6 na šířku jako štítky stažené v One SEIL. Když otočit nejde, odejde
      // tak, jak ho Zásilkovna poslala: kvůli orientaci se balík nezdrží.
      const { pdf, naSirku } = otocStitekNaSirku(Buffer.from(await stahniStitek(norm)));
      if (!naSirku) log?.warn?.({ zasilka: norm }, 'Štítek Zásilkovny nešlo otočit na šířku, PDF má jinou stavbu');
      prilohy.push({ filename: `stitek-${norm}.pdf`, content: pdf.toString('base64') });
      kExpedici.push({ order, norm });
    } catch (err) {
      log?.error?.({ err, order: order.order_number, zasilka: norm },
        'Štítek se nepodařilo stáhnout');
      pozastavene.push({ order, reason: 'stitek-nestazen', prechodne: true });
    }
  }

  await ulozPozastavene(sql, pozastavene);

  if (!kExpedici.length) {
    const prechodna = pozastavene.some(p => p.prechodne);
    if (prechodna) {
      await sql`
        UPDATE warehouse_dispatches
        SET status = 'chyba', finished_at = NOW(), order_count = 0, held_count = ${pozastavene.length},
            error = ${`Žádnou zásilku se nepodařilo připravit, zadržených objednávek: ${pozastavene.length}`}
        WHERE id = ${dispatch.id}`;
      await oznam(pozastavene);
      return { status: 'chyba', orderCount: 0, heldCount: pozastavene.length };
    }
    await sql`
      UPDATE warehouse_dispatches
      SET status = 'prazdno', finished_at = NOW(), order_count = 0, held_count = ${pozastavene.length}
      WHERE id = ${dispatch.id}`;
    await oznam(pozastavene);
    return { status: 'prazdno', orderCount: 0, heldCount: pozastavene.length };
  }

  // ── Razítko PŘED odesláním, ať pád procesu nezpůsobí druhý e-mail ──
  const ids = kExpedici.map(x => x.order.id);
  await sql.begin(async tx => {
    await tx`
      UPDATE shop_orders
      SET warehouse_sent_at     = COALESCE(warehouse_sent_at, NOW()),
          warehouse_dispatch_id = COALESCE(warehouse_dispatch_id, ${dispatch.id}),
          warehouse_hold_reason = '',
          modified_at = NOW()
      WHERE id = ANY(${ids}::text[])`;
    await tx`
      UPDATE warehouse_dispatches
      SET order_count = ${ids.length}, held_count = ${pozastavene.length}
      WHERE id = ${dispatch.id}`;
  });

  // ── E-mail ──
  const polozky = await nactiPolozky(sql, ids);
  const skupiny = seskupPodleZasilek(kExpedici.map(x => x.order), polozky);
  // Výběr nemá období – e-mail řekne „k 18. 11. 14:32“.
  const obdobiOd = vyber ? null : await zacatekObdobi(sql, shop, dispatch);
  const [issuer] = await sql`SELECT * FROM company_settings LIMIT 1`;
  const { subject, html } = sestavEmail({
    shopName: shop.name, obdobiOd, obdobiDo: new Date(), skupiny,
  });

  let resendId = '';
  try {
    const vysledek = await sendExpediceEmail({
      issuer: issuer || {}, to: shop.warehouse_email, bcc: shop.warehouse_email_bcc || undefined,
      subject, html, attachments: prilohy,
    });
    resendId = vysledek?.id || '';
  } catch (err) {
    log?.error?.({ err, dispatchId: dispatch.id }, 'Expedici se nepodařilo odeslat');
    await odrazitkuj(sql, dispatch.id);
    await sql`
      UPDATE warehouse_dispatches
      SET status = 'chyba', error = ${String(err.message).slice(0, 500)}, subject = ${subject},
          order_count = 0, finished_at = NOW()
      WHERE id = ${dispatch.id}`;
    return { status: 'chyba', orderCount: 0, heldCount: pozastavene.length, error: err.message };
  }

  // ── Bod bez návratu: od téhle chvíle se běh nikdy neposílá znovu ──
  await sql`
    UPDATE warehouse_dispatches
    SET email_sent_at = NOW(), resend_id = ${resendId}, subject = ${subject},
        recipient = ${shop.warehouse_email}
    WHERE id = ${dispatch.id}`;

  await dokonciBeh(sql, dispatch);
  log?.info?.({ dispatchId: dispatch.id, zasilek: skupiny.length, zadrzeno: pozastavene.length, resendId },
    'Expedice do skladu odeslána');

  // Za bodem bez návratu: nevyhazuje, bez příznaku běhu nic nedělá.
  const objednavka = await zalozObjednavkuZExpedice(sql, log, dispatch.id);

  await oznam(pozastavene);

  return { status: 'odeslano', orderCount: ids.length, heldCount: pozastavene.length, objednavka };
}

/**
 * Výsledek podejBalik → důvod zadržení, jak ho expedice dávala dřív: chybějící
 * výdejní místo a neplatné číslo jsou trvalé, balík odmítnutý webem
 * (TRVALE_HTTP) taky, ostatní (web dole, bez odpovědi, chybí tajemství nebo
 * adresa, žádost právě běží) se zkusí v dalším běhu. Bez e-mailu zákazníka
 * web odpovídal 400, teď se nevolá vůbec, důvod je tentýž.
 *
 * Nejistý výsledek (kód 'nejiste', v tomhle běhu i dřív) je trvalý
 * (rozhodnutí majitele 16. 12. 2026): zásilka mohla vzniknout a znovu ji
 * podá jen ikona na detailu, expedici podejBalik web nezavolá. V databázi
 * 'balik-nepodan', `duvod` je klíč textu pro obsluhu (duvodZadrzeni).
 *
 * Zakázka na míru a balík na jméno pletařky, která ji už nemá, jsou trvalé taky:
 * další běh by dopadl stejně, důvod je v řádku Balík na detailu.
 */
function duvodNepodanehoBaliku(vysledek) {
  if (['ceka-na-kus', 'jina-pletarka'].includes(vysledek.prekazka)) return { reason: 'balik-nepodan', prechodne: false };
  if (vysledek.prekazka === 'bez-vydejniho-mista') return { reason: 'bez-vydejniho-mista', prechodne: false };
  if (vysledek.prekazka === 'neplatne-cislo') return { reason: 'neplatne-cislo-zasilky', prechodne: false };
  if (vysledek.prekazka === 'bez-emailu') return { reason: 'balik-nepodan', prechodne: false };
  if (vysledek.vysledek === 'chyba' && vysledek.kod === 'odmitnuto') return { reason: 'balik-nepodan', prechodne: false };
  if (vysledek.kod === 'nejiste') return { reason: 'balik-nepodan', duvod: duvodZadrzeni('balik-nepodan', 'nejiste'), prechodne: false };
  return { reason: 'balik-nepodan', prechodne: true };
}

async function ulozPozastavene(sql, pozastavene) {
  for (const polozka of pozastavene) {
    await sql`
      UPDATE shop_orders
      SET warehouse_hold_reason = ${polozka.reason}, modified_at = NOW()
      WHERE id = ${polozka.order.id}`;
  }
}

// ── Vydaná objednávka dodavateli ─────────────────────────────

const kcRadku = (n) => `${Number(n).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;

/**
 * Řádky vydané objednávky z položek odeslaných objednávek: bez dopočtených
 * řádků (PSEUDO_SKU), kód dodavatele, jinak SKU s varováním jako v e-mailu
 * skladu (radekPolozky), nákupní cena za kus (`cost_price`). Řádky se
 * stejným kódem, názvem a cenou se sečtou, poznámka nese čísla objednávek.
 * Doklad má ceny s DPH, jen když je tak hlásí každá položka s cenou;
 * položka s opačným příznakem cenu nedostane, jen poznámku (doklad má
 * jeden přepínač DPH). `cislaObjednavek`: id → číslo objednávky.
 */
export function radkyObjednavkyDodavateli(polozky, cislaObjednavek = new Map()) {
  const zbozi = polozky.filter(p => !jePseudoPolozka(p.sku));
  const maCenu = p => p.cost_price !== null && p.cost_price !== undefined && p.cost_price !== '';
  const sCenou = zbozi.filter(maCenu);
  const cenySDph = sCenou.length > 0 && sCenou.every(p => p.cost_price_vat_included === true);

  const radky = new Map();
  for (const p of zbozi) {
    const { kod, pocet, nazev, varovani } = radekPolozky(p);
    const priznak = p.cost_price_vat_included;
    const opacna = maCenu(p) && typeof priznak === 'boolean' && priznak !== cenySDph;
    const cena = maCenu(p) && !opacna ? Number(p.cost_price).toFixed(2) : null;
    const klic = JSON.stringify([kod, nazev, cena, opacna ? `${p.cost_price}|${priznak}` : '']);
    let r = radky.get(klic);
    if (!r) {
      r = { nazev: nazev.slice(0, 300), kod: kod.slice(0, 100), pocet: 0, jednotka: 'ks', cena, objednavky: new Set(), poznamky: new Set() };
      radky.set(klic, r);
    }
    r.pocet += pocet;
    const cislo = cislaObjednavek.get(p.order_id);
    if (cislo) r.objednavky.add(`#${cislo}`);
    if (varovani) r.poznamky.add(varovani);
    if (opacna) r.poznamky.add(`nákupní cena ${priznak ? 's DPH' : 'bez DPH'} ${kcRadku(p.cost_price)}`);
  }

  return {
    cenySDph,
    polozky: [...radky.values()].map(({ objednavky, poznamky, ...r }) => ({
      ...r,
      poznamka: [...poznamky, objednavky.size ? `obj. ${[...objednavky].join(', ')}` : ''].filter(Boolean).join(' · ').slice(0, 500),
    })),
  };
}

/**
 * Vydaná objednávka k běhu, který odeslal e-mail a má příznak
 * `s_objednavkou`. Zamkne běh, existující objednávku vrátí. Položky
 * z objednávek, které běh orazítkoval (`shop_orders.warehouse_dispatch_id`),
 * dodavatel zboží e-shopu, stav Objednaná, datum odeslání e-mailu. Nikdy
 * nevyhazuje: chyba jde do logu a s `push` i obsluze. Vrací
 * { stav: 'zalozena' | 'existuje' | 'preskoceno' | 'chyba', id, cislo }.
 */
export async function zalozObjednavkuZExpedice(sql, log, dispatchId, { push = true } = {}) {
  try {
    const vysledek = await sql.begin(async tx => {
      const [b] = await tx`SELECT * FROM warehouse_dispatches WHERE id = ${dispatchId} FOR UPDATE`;
      if (!b?.s_objednavkou || !b.email_sent_at) return { stav: 'preskoceno' };
      const [uz] = await tx`SELECT id, cislo FROM nakupni_doklady WHERE warehouse_dispatch_id = ${b.id}`;
      if (uz) return { stav: 'existuje', id: uz.id, cislo: uz.cislo };

      const objednavky = await tx`
        SELECT id, order_number FROM shop_orders WHERE warehouse_dispatch_id = ${b.id} ORDER BY created_at, id`;
      if (!objednavky.length) return { stav: 'preskoceno' };
      const ids = objednavky.map(o => o.id);
      const poradi = new Map(ids.map((id, i) => [id, i]));
      const polozky = (await tx`
        SELECT id, order_id, sku, supplier_code, name, quantity, cost_price, cost_price_vat_included
          FROM shop_order_items WHERE order_id = ANY(${ids}::text[])`)
        .sort((a, c) => poradi.get(a.order_id) - poradi.get(c.order_id) || a.id - c.id);
      const { cenySDph, polozky: radky } = radkyObjednavkyDodavateli(polozky, new Map(objednavky.map(o => [o.id, o.order_number])));

      const [shop] = await tx`SELECT dodavatel_crm_company_id FROM shops WHERE id = ${b.shop_id}`;
      const datum = prazskeDatum(b.email_sent_at);
      const kdy = new Date(b.email_sent_at).toLocaleString('cs-CZ', {
        timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
      });
      const kdo = b.kind === 'auto' ? 'automat' : 'ručně';
      return {
        stav: 'zalozena',
        ...await zalozObjednavkuDodavateli(tx, {
          nazev: `Expedice do skladu ${ceskeDatum(datum)}`,
          datum, stav: 'objednana', shopId: b.shop_id, firmaId: shop?.dodavatel_crm_company_id ?? null, cenySDph,
          text: `Objednáno e-mailem expedice do skladu na ${b.recipient} ${kdy} (${kdo}).\n`
            + `Přijaté objednávky: ${objednavky.map(o => `#${o.order_number}`).join(', ')}.`,
          polozky: radky, objednavky: ids, warehouseDispatchId: b.id, uzivatelId: b.started_by,
          udalost: `Vydaná objednávka založena z expedice do skladu (${kdo}, objednávek: ${ids.length})`,
        }),
      };
    });
    if (vysledek.stav === 'zalozena') {
      log?.info?.({ dispatchId, nakup: vysledek.id, cislo: vysledek.cislo }, 'Vydaná objednávka z expedice založena');
    }
    return vysledek;
  } catch (err) {
    log?.error?.({ err, dispatchId }, 'Vydaná objednávka k expedici nevznikla');
    if (push) {
      const [b] = await sql`SELECT shop_id FROM warehouse_dispatches WHERE id = ${dispatchId}`.catch(() => []);
      await sendPushToAll({
        title: 'Vydaná objednávka k expedici nevznikla',
        body: 'E-mail skladu odešel. Objednávku dodavateli založte v Nastavení → Eshopy → Expedice do skladu.',
        url: b ? `/nastaveni/eshopy/${b.shop_id}?tab=expedice` : '/nastaveni/eshopy',
      }, 'expedice', { shopId: b?.shop_id ?? null }).catch(e => log?.warn?.({ err: e }, 'Push o vydané objednávce neodešel'));
    }
    return { stav: 'chyba', error: err.message };
  }
}

// ── Scheduler ─────────────────────────────────────────────────

let bezi = false;

async function zpracujShop(sql, log, shop) {
  const ted = new Date();
  const prazsky = prazskyCas(ted);
  if (!jeVOkne(prazsky, kadenceEshopu(shop))) return;

  const [dnesni] = await sql`
    SELECT * FROM warehouse_dispatches
    WHERE shop_id = ${shop.id} AND kind = 'auto' AND run_date = ${prazsky.datum}
    LIMIT 1`;

  const { akce, duvod } = rozhodniBeh({ dnesni, now: ted });
  if (akce === 'nic') return;

  if (akce === 'dokoncit') {
    await dokonciBeh(sql, dnesni);
    log?.warn?.({ dispatchId: dnesni.id }, 'Expedice dokončena po restartu, e-mail už byl odeslaný');
    await zalozObjednavkuZExpedice(sql, log, dnesni.id);
    return;
  }

  if (akce === 'oznacit-chybu') {
    await oznacChybu(sql, dnesni, duvod);
    log?.warn?.({ dispatchId: dnesni.id }, `Expedice: ${duvod}`);
    return;
  }

  const beh = akce === 'zalozit'
    ? await zalozBeh(sql, { shop, kind: 'auto', runDate: prazsky.datum })
    : await prevezmiBeh(sql, dnesni);
  if (!beh) return;  // jiný tik nebo ruční běh byl rychlejší

  await spustExpedici(sql, log, { shop, dispatch: beh });
}

export async function tikExpedice(log) {
  if (bezi) return;
  bezi = true;
  try {
    const sql = getDb();
    // E-shopy jdou po sobě a Packeta umí odpovídat po desítkách sekund –
    // pevné pořadí s Toneráčkem první, ať mu e-mail nezdrží jiný e-shop.
    // Bez adresy skladu se e-shop přeskakuje jako dřív (expedice vypnutá).
    const shopy = await sql`
      SELECT * FROM shops WHERE active = TRUE AND warehouse_email <> ''
      ORDER BY (slug = ${VYCHOZI_ESHOP}) DESC, id`;
    for (const shop of shopy) {
      try {
        await zpracujShop(sql, log, shop);
      } catch (err) {
        log?.error?.({ err, shop: shop.slug }, 'Automatická expedice selhala');
      }
    }
  } finally {
    bezi = false;
  }
}

export function startExpediceScheduler(log) {
  const tik = () => tikExpedice(log).catch(err => log?.error?.({ err }, 'expedice tick error'));
  setTimeout(tik, 20_000);
  setInterval(tik, 5 * 60_000);
}
