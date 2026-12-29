// Packeta (Zásilkovna) SOAP API klient – stažení PDF štítku přímo ze serveru,
// bez spoléhání na externě vygenerovaný (a časem expirující) odkaz, a stav
// zásilky pro sledování po odeslání do skladu (src/sledovani-zasilek.js).
// WSDL: https://www.zasilkovna.cz/api/soap-php-bugfix.wsdl, endpoint https://www.zasilkovna.cz/api/soap
//
// Endpoint je schválně HTTPS, i když ho WSDL uvádí bez šifrování: v obálce
// jde apiPassword, a to nemá po síti cestovat čitelně. Ověřeno, že server
// na HTTPS odpovídá stejně.

const SOAP_ENDPOINT = 'https://www.zasilkovna.cz/api/soap';
const REST_ENDPOINT = 'https://www.zasilkovna.cz/api/rest';

/**
 * Adresa API. Testy proti běžícímu serveru (NODE_ENV=test) ji smí přesměrovat
 * na falešnou Zásilkovnu na 127.0.0.1 (PACKETA_SOAP_URL, PACKETA_REST_URL);
 * jinde se proměnná ignoruje, ať heslo nikdy neodejde jinam.
 */
export function adresaApi(druh, env = process.env) {
  const vychozi = druh === 'rest' ? REST_ENDPOINT : SOAP_ENDPOINT;
  const jina = String(env[druh === 'rest' ? 'PACKETA_REST_URL' : 'PACKETA_SOAP_URL'] ?? '').trim();
  if (!jina || env.NODE_ENV !== 'test') return vychozi;
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(jina).hostname) ? jina : vychozi;
  } catch {
    return vychozi;
  }
}

function escapeXml(s) {
  return String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

function unescapeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** Číslo zásilky jako packetId: jen číslice („Z 123 456 7890“ → „1234567890“). */
function packetIdZ(cislo) {
  const cleanId = String(cislo ?? '').replace(/\D/g, '');
  if (!cleanId) throw new Error('Neplatné číslo zásilky');
  return cleanId;
}

function hesloApi() {
  const apiPassword = process.env.PACKETA_API_PASSWORD;
  if (!apiPassword) throw new Error('PACKETA_API_PASSWORD není nastaveno v prostředí');
  return apiPassword;
}

async function soapVolani(metoda, telo, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://www.zasilkovna.cz/api/soap.wsdl2">
  <soapenv:Body>
    <tns:${metoda}>
      <apiPassword>${escapeXml(hesloApi())}</apiPassword>
${telo}
    </tns:${metoda}>
  </soapenv:Body>
</soapenv:Envelope>`;

  const res = await fetchImpl(adresaApi('soap'), {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      'SOAPAction': `http://www.zasilkovna.cz/api/soap/${metoda}`,
    },
    body: envelope,
    // Bez timeoutu čeká fetch minuty. Ranní expedice stahuje štítky
    // sekvenčně, takže jeden zaseklý hovor zdrží celý běh.
    signal: AbortSignal.timeout(timeoutMs),
  });
  const xml = await res.text();

  const fault = xml.match(/<faultstring>([\s\S]*?)<\/faultstring>/);
  if (fault) {
    // Celá odpověď jde s chybou dál: detail chyby (např. PacketIdsFault) říká,
    // která zásilka vadí, a volající podle něj může zbytek zkusit znovu.
    const err = new Error(`Packeta API: ${unescapeXml(fault[1])}`);
    err.xml = xml;
    throw err;
  }
  return xml;
}

/**
 * API klíč pro widget výběru výdejního místa (Packeta.Widget.pick). Widget
 * chce klíč, ne heslo; klíč je veřejný (e-shopy ho mají v kódu stránky).
 * Bez PACKETA_API_KEY je to prvních 16 znaků hesla: u účtu SEIL ověřeno
 * 21. 12. 2026 proti klíči ve webu Dílny. Prázdné = widget nejde otevřít
 * a formuláře nabídnou ruční zadání (views/includes/vyber-mista.ejs).
 */
export function klicWidgetu(env = process.env) {
  const klic = String(env.PACKETA_API_KEY ?? '').trim();
  if (klic) return klic;
  const heslo = String(env.PACKETA_API_PASSWORD ?? '').trim();
  return heslo.length >= 16 ? heslo.slice(0, 16) : '';
}

export async function fetchPacketLabelPdf(packetId, format = 'A6 on A6', { fetchImpl } = {}) {
  const xml = await soapVolani('packetLabelPdf', `
      <packetId>${escapeXml(packetIdZ(packetId))}</packetId>
      <format>${escapeXml(format)}</format>
      <offset>0</offset>`, { fetchImpl });

  const result = xml.match(/<packetLabelPdfResult>([\s\S]*?)<\/packetLabelPdfResult>/);
  if (!result) throw new Error('Packeta API: štítek se nepodařilo načíst (neočekávaná odpověď)');

  return Buffer.from(result[1], 'base64');
}

/**
 * Otočí štítek A6 na šířku. Zásilkovna ho vrací na výšku s textem naležato
 * (`/Rotate 0`), takže stačí změnit značku natočení stránky, obsah zůstává.
 * Náhrada má stejnou délku („ 0 /“ → „ 90/“), aby v PDF dál seděly pozice
 * objektů. Štítek, který už na šířku je, vrátí beze změny.
 *
 * `naSirku: false` = PDF má jinou stavbu, než jakou Zásilkovna posílá.
 * Vrátí se neotočené, volající to má říct obsluze.
 */
export function otocStitekNaSirku(pdf) {
  const text = pdf.toString('latin1'); // 1 znak = 1 bajt, binární obsah přežije
  const stranky = [...text.matchAll(/<<\s*\/Type\s*\/Page\b[\s\S]*?\bendobj\b/g)];
  if (stranky.length !== 1) return { pdf, naSirku: false };

  const [slovnik] = stranky[0];
  const rozmer = slovnik.match(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/);
  const natoceni = slovnik.match(/\/Rotate (\d+)/);
  if (!rozmer) return { pdf, naSirku: false };
  const [x0, y0, x1, y1] = rozmer.slice(1).map(Number);
  const otocena = Number(natoceni?.[1] ?? 0) % 180 !== 0;
  if ((x1 - x0 > y1 - y0) !== otocena) return { pdf, naSirku: true };

  const misto = slovnik.search(/\/Rotate 0 \//);
  if (misto < 0) return { pdf, naSirku: false };
  const kopie = Buffer.from(pdf);
  kopie.write('/Rotate 90/', stranky[0].index + misto, 'latin1');
  return { pdf: kopie, naSirku: true };
}

/**
 * Podací štítek jedné zásilky, A6 na šířku. Když otočit nejde, vrátí ho tak,
 * jak ho Zásilkovna poslala, a řekne to do logu. `stahni` jde podstrčit v testech.
 */
export async function podaciStitek(cislo, { stahni = fetchPacketLabelPdf, log = null } = {}) {
  const { pdf, naSirku } = otocStitekNaSirku(Buffer.from(await stahni(cislo)));
  if (!naSirku) log?.warn?.({ zasilka: cislo }, 'Štítek Zásilkovny nešlo otočit na šířku, PDF má jinou stavbu');
  return pdf;
}

/**
 * Štítky víc zásilek, každý jako samostatné PDF A6 na šířku, v pořadí čísel
 * zásilek, jak přišla. Stahuje se po jednom (nejvýš `soubezne` najednou),
 * takže vadná zásilka neshodí ostatní: skončí v `chyby`. Když se nestáhne
 * ani jeden štítek, vyhodí první chybu (špatné heslo, výpadek).
 */
export async function fetchPacketLabelsNaSirku(packetIds, { fetchImpl, soubezne = 4 } = {}) {
  const ids = [...new Set(packetIds.map(packetIdZ))];
  if (!ids.length) throw new Error('Není žádná zásilka, ke které stáhnout štítek');

  const vysledky = new Array(ids.length);
  let dalsi = 0;
  const pracuj = async () => {
    while (dalsi < ids.length) {
      const i = dalsi++;
      try {
        vysledky[i] = { id: ids[i], ...otocStitekNaSirku(await fetchPacketLabelPdf(ids[i], 'A6 on A6', { fetchImpl })) };
      } catch (err) {
        vysledky[i] = { id: ids[i], err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(soubezne, ids.length) }, pracuj));

  const stitky = vysledky.filter(v => !v.err);
  const chyby = vysledky.filter(v => v.err);
  if (!stitky.length) throw chyby[0].err;
  return { stitky, chyby };
}

// ── Vytvoření a zrušení zásilky ───────────────────────────────
// Zásilky objednávek zakládá web e-shopu (podat-balik). One SEIL zakládá jen
// zásilky, ke kterým objednávka e-shopu není: štítek pro pletařku, která
// posílá hotový výrobek zákazníkovi (src/stitky-pletarek.js).

/**
 * Chyba vytvoření zásilky. `nejiste`: odpověď nepřišla nebo nedává smysl,
 * zásilka u Zásilkovny vzniknout mohla, takže se nesmí samo zkoušet znovu.
 * Bez něj Zásilkovna požadavek odmítla a zásilka nevznikla.
 */
export class ChybaZasilky extends Error {
  constructor(zprava, { nejiste = false, pole = [] } = {}) {
    super(zprava);
    this.name = 'ChybaZasilky';
    this.nejiste = nejiste;
    this.pole = pole;
  }
}

/** Hodnota prvku z odpovědi REST API (první výskyt), bez prvku null. */
function prvek(xml, nazev) {
  const m = String(xml).match(new RegExp(`<${nazev}>([\\s\\S]*?)</${nazev}>`));
  return m ? unescapeXml(m[1]).trim() : null;
}

/**
 * Odmítnutí z REST API srozumitelně: u PacketAttributesFault vadná pole
 * (`<attributes><fault><name>addressId</name><fault>…</fault></fault>`),
 * jinak text chyby.
 */
export function chybaOdpovediRest(xml) {
  const pole = [...String(xml).matchAll(/<fault>\s*<name>([^<]*)<\/name>\s*<fault>([^<]*)<\/fault>\s*<\/fault>/g)]
    .map(m => ({ nazev: unescapeXml(m[1]).trim(), text: unescapeXml(m[2]).trim() }));
  const text = prvek(xml, 'string') || 'neznámá chyba';
  return { text, pole };
}

/**
 * Založí zásilku na výdejní místo (createPacket, REST XML jako web Dílny,
 * src/lib/zasilkovna.ts v jeho repu). Vrací { id, barcode }.
 *
 * `z`: cislo (číslo objednávky u Zásilkovny), jmeno, prijmeni, email,
 * telefon (aspoň jedno z dvou), mistoId, hodnota (Kč), hmotnost (kg),
 * odesilatel (označení odesílatele v klientské sekci). Dobírka žádná.
 */
export async function vytvorZasilku(z, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const email = String(z.email ?? '').trim();
  const telefon = String(z.telefon ?? '').replace(/\s/g, '');
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<createPacket>
  <apiPassword>${escapeXml(hesloApi())}</apiPassword>
  <packetAttributes>
    <number>${escapeXml(z.cislo)}</number>
    <name>${escapeXml(z.jmeno)}</name>
    <surname>${escapeXml(z.prijmeni)}</surname>${email ? `
    <email>${escapeXml(email)}</email>` : ''}${telefon ? `
    <phone>${escapeXml(telefon)}</phone>` : ''}
    <addressId>${escapeXml(String(z.mistoId))}</addressId>
    <cod>0</cod>
    <value>${Number(z.hodnota)}</value>
    <weight>${Number(z.hmotnost)}</weight>
    <eshop>${escapeXml(z.odesilatel)}</eshop>
    <currency>CZK</currency>
  </packetAttributes>
</createPacket>`;

  let res;
  let text;
  try {
    res = await fetchImpl(adresaApi('rest'), {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: xml,
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    // Požadavek mohl dojít a zásilka vzniknout, jen odpověď nepřišla.
    throw new ChybaZasilky(`Zásilkovna neodpověděla (${err?.name === 'TimeoutError' ? 'vypršel čas' : 'chyba spojení'}).`, { nejiste: true });
  }

  const stav = prvek(text, 'status');
  if (stav === 'fault') {
    const { text: zprava, pole } = chybaOdpovediRest(text);
    throw new ChybaZasilky(zprava, { pole });
  }
  const id = prvek(text, 'id');
  const barcode = prvek(text, 'barcode');
  if (stav !== 'ok' || !id || !/^\d+$/.test(id)) {
    throw new ChybaZasilky(`Zásilkovna vrátila neočekávanou odpověď (HTTP ${res.status}).`, { nejiste: true });
  }
  return { id, barcode: barcode || `Z${id}` };
}

/**
 * Zruší zásilku, kterou Zásilkovna ještě fyzicky nepřevzala (cancelPacket).
 * Převzatou odmítne chybou CancelNotAllowedFault: `err.nejdeZrusit`.
 */
export async function zrusZasilku(packetId, { fetchImpl } = {}) {
  try {
    await soapVolani('cancelPacket', `
      <packetId>${escapeXml(packetIdZ(packetId))}</packetId>`, { fetchImpl });
  } catch (err) {
    if (/CancelNotAllowedFault/.test(String(err?.xml ?? ''))) err.nejdeZrusit = true;
    throw err;
  }
}

/**
 * Dobírka zásilky u Zásilkovny v Kč (packetCod). Štítek se generuje až při
 * stažení, takže po změně ukáže novou částku.
 */
export async function nactiDobirku(packetId, { fetchImpl, timeoutMs = 8_000 } = {}) {
  const xml = await soapVolani('packetCod', `
      <packetId>${escapeXml(packetIdZ(packetId))}</packetId>`, { fetchImpl, timeoutMs });
  const m = xml.match(/<packetCodResult\b[^>]*>\s*([^<]*?)\s*<\/packetCodResult>/);
  const castka = m && m[1] !== '' ? Number(m[1]) : NaN;
  if (!Number.isFinite(castka)) throw new Error('Packeta API: dobírku se nepodařilo načíst (neočekávaná odpověď)');
  return castka;
}

/**
 * Změní dobírku podané zásilky (updatePacket) a čtením zpátky ověří, že ji
 * Zásilkovna opravdu má: metoda je jen ve WSDL, dokumentace ji nepopisuje.
 * Bez jisté změny vyhodí ChybaDobirky s druhem:
 *   'pozde'    zásilku už má Zásilkovna u sebe (TooLateToUpdateCodFault)
 *   'nejde'    tuhle zásilku měnit nejde (CodUpdateNotAllowedFault, metoda
 *              neexistuje, nebo změnu přijala a částka zůstala stará)
 *   'zasilka'  zásilku Zásilkovna nezná (zrušená, cizí)
 *   'nejiste'  Zásilkovna neodpověděla nebo vrátila jinou chybu
 */
export async function zmenDobirku(packetId, castka, { fetchImpl, timeoutMs = 8_000 } = {}) {
  let chyba = null;
  try {
    await soapVolani('updatePacket', `
      <packetId>${escapeXml(packetIdZ(packetId))}</packetId>
      <updateAttributes><cod>${Number(castka)}</cod></updateAttributes>`, { fetchImpl, timeoutMs });
  } catch (err) {
    const xml = String(err?.xml ?? '');
    if (/TooLateToUpdateCodFault/.test(xml)) throw new ChybaDobirky('pozde', err);
    if (/PacketIdFault/.test(xml)) throw new ChybaDobirky('zasilka', err);
    if (/CodUpdateNotAllowedFault/.test(xml) || /not a valid method|Procedure .* not present/i.test(xml)) throw new ChybaDobirky('nejde', err);
    chyba = err; // timeout, výpadek i jiná chyba: rozhodne čtení
  }
  let ted;
  try {
    ted = await nactiDobirku(packetId, { fetchImpl, timeoutMs });
  } catch (err) {
    throw new ChybaDobirky('nejiste', chyba ?? err);
  }
  if (Math.round(ted) !== Math.round(Number(castka))) throw new ChybaDobirky(chyba ? 'nejiste' : 'nejde', chyba);
  return ted;
}

export class ChybaDobirky extends Error {
  constructor(druh, puvodni = null) {
    super(`Dobírku se nepodařilo změnit (${druh})${puvodni?.message ? `: ${puvodni.message}` : ''}`);
    this.name = 'ChybaDobirky';
    this.druh = druh;
  }
}

// ── Stav zásilky ──────────────────────────────────────────────

/**
 * Stavy (`codeText`), ve kterých má Zásilkovna balík fyzicky u sebe nebo ho
 * už doručila. Od prvního z nich je objednávka „předaná dopravci“.
 *
 * Názvy podle oficiálního pluginu Zásilkovny pro WooCommerce
 * (Packetery\Core\Entity\PacketStatus). Rozhoduje se podle `codeText`, ne
 * podle čísla: textové kódy plugin Zásilkovny sám používá jako identifikátor
 * a `statusText` je lokalizovaný popis pro lidi.
 *
 * Schválně tu nejsou:
 * - `received data` – Zásilkovna má jen data od e-shopu, balík ještě nikdo
 *   nepřinesl (tak vypadá každá zásilka hned po podání),
 * - `cancelled`, `unknown` – balík nikdo nepřevzal,
 * - stavy zpáteční cesty (`posted back`, `returned`, `rejected by recipient`,
 *   `reverse packet arrived`) – balík sice převzala, ale vrací se. To je
 *   storno nebo dobropis pro člověka, ne vyřízení s fakturou.
 */
export const STAVY_PREVZATO = Object.freeze([
  'arrived',                // přijata na podacím místě / v depu
  'collected',              // vyzvednutá svozem u odesílatele
  'prepared for departure',
  'departed',
  'customs',
  'handed to carrier',      // předaná externímu dopravci (doručení na adresu, zahraničí)
  'ready for pickup',
  'delivery attempt',
  'delivered',
]);

/** Stavy, po kterých se už nic nezmění a sledování nemá smysl. */
export const STAVY_KONECNE = Object.freeze(['cancelled', 'returned']);

/** Zpáteční cesta: zásilka jde od zákazníka zpátky k odesílateli, nebo už u něj je. */
export const STAVY_ZPET = Object.freeze(['posted back', 'returned', 'rejected by recipient', 'reverse packet arrived']);

/** Stav Zásilkovny řečí obsluhy. `statusText` z API je jen záloha pro neznámé kódy. */
const POPISY_STAVU = {
  'received data':          'Zásilkovna má jen data, balík zatím nepřevzala',
  'arrived':                'Převzata na podacím místě',
  'collected':              'Převzata svozem',
  'prepared for departure': 'Připravena k odeslání',
  'departed':               'Na cestě',
  'customs':                'Celní řízení',
  'handed to carrier':      'Předána dopravci k doručení',
  'ready for pickup':       'Připravena k vyzvednutí',
  'delivery attempt':       'Neúspěšný pokus o doručení',
  'delivered':              'Doručena',
  'posted back':            'Vrací se odesílateli',
  'returned':               'Vrácena odesílateli',
  'rejected by recipient':  'Příjemce ji odmítl',
  'reverse packet arrived': 'Zpětná zásilka přijata',
  'cancelled':              'Zrušena',
  'unknown':                'Neznámý stav',
};

export function popisStavuZasilky(codeText, statusText = '') {
  const kod = String(codeText ?? '').trim().toLowerCase();
  return POPISY_STAVU[kod] || String(statusText ?? '').trim() || kod;
}

/**
 * Převzala Zásilkovna balík? `isReturning` má přednost: vracející se zásilka
 * se nevyřizuje, i kdyby kód sám vypadal jako cesta k zákazníkovi.
 */
export function jePrevzataDopravcem(stav) {
  if (!stav || stav.isReturning) return false;
  return STAVY_PREVZATO.includes(String(stav.codeText ?? '').trim().toLowerCase());
}

const PRAZSKY_POSUN = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Prague', timeZoneName: 'longOffset' });

/**
 * `dateTime` ze Zásilkovny. Bez časového pásma je to pražský čas – proto se
 * nepředává rovnou do `new Date()`, který by ho četl v pásmu kontejneru.
 */
export function okamzikZasilkovny(text) {
  const hodnota = String(text ?? '').trim();
  if (!hodnota) return null;
  if (/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(hodnota)) {
    const d = new Date(hodnota);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m = hodnota.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?/);
  if (!m) return null;
  const jakoUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  const posun = PRAZSKY_POSUN.formatToParts(new Date(jakoUtc))
    .find(p => p.type === 'timeZoneName')?.value.match(/GMT([+-])(\d\d):(\d\d)/);
  const minuty = posun ? (posun[1] === '-' ? -1 : 1) * (Number(posun[2]) * 60 + Number(posun[3])) : 0;
  return new Date(jakoUtc - minuty * 60_000);
}

/** Odpověď packetStatus → prostý objekt. Vyhozená chyba = odpověď nedává smysl. */
export function prectiStavZasilky(xml) {
  const blok = String(xml ?? '').match(/<(?:[\w-]+:)?packetStatusResult\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?packetStatusResult>/)?.[1];
  if (blok == null) throw new Error('Packeta API: stav zásilky se nepodařilo načíst (neočekávaná odpověď)');

  const pole = (nazev) => {
    const m = blok.match(new RegExp(`<(?:[\\w-]+:)?${nazev}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${nazev}>)`));
    return m?.[1] == null ? '' : unescapeXml(m[1]).trim();
  };

  const codeText = pole('codeText').toLowerCase();
  if (!codeText) throw new Error('Packeta API: odpověď neobsahuje stav zásilky');

  return {
    statusCode: Number(pole('statusCode')) || 0,
    codeText,
    statusText: pole('statusText'),
    dateTime: okamzikZasilkovny(pole('dateTime')),
    isReturning: pole('isReturning').toLowerCase() === 'true',
  };
}

/** Aktuální stav zásilky (packetStatus). */
export async function fetchPacketStatus(packetId, { fetchImpl } = {}) {
  const xml = await soapVolani('packetStatus', `
      <packetId>${escapeXml(packetIdZ(packetId))}</packetId>`, { fetchImpl });
  return prectiStavZasilky(xml);
}
