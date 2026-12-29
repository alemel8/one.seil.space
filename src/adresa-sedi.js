/**
 * Porovnání dvou adres téže firmy, než se z jedné doplní druhá. Používá
 * hromadné doplnění z ARES (src/ares-doplneni.js) a propsání údajů firmy do
 * přijatých faktur (src/udaje-dodavatele.js): smíchaná adresa by skončila na
 * dokladu.
 */

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());
const normalizuj = (s) => text(s).toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/\s+/g, ' ');

/** Město bez čísla obvodu: „Praha 7“ i „Praha“ jsou Praha, „Brno-střed“ patří k Brnu. */
function stejneMesto(a, b) {
  const zaklad = (s) => normalizuj(s).replace(/\s+\d+$/, '');
  const x = zaklad(a), y = zaklad(b);
  return x === y || x.startsWith(`${y}-`) || y.startsWith(`${x}-`);
}

/**
 * Název ulice bez čísla domu: „Jankovcova 1522/53“ → „jankovcova“. Číslo na
 * začátku k názvu patří („28. října 1168“, „70 Sir John Rogerson's Quay“),
 * adresa jen z čísla se porovná celá.
 */
function ulice(s) {
  const [, poradi = '', zbytek] = /^(?:(\d+)\.?\s*(?=[a-z]))?(.*)$/.exec(normalizuj(s));
  const nazev = zbytek.replace(/\s*(c\. ?ev\. ?)?\d.*$/, '').replace(/[,.]$/, '').trim();
  return nazev ? `${poradi} ${nazev}` : normalizuj(s);
}

/** Sedí to, co z adresy (address, city, zip) už je, s druhou adresou? Prázdná sedí vždy. */
export function adresaSedi(adresa, druha) {
  // I s písmeny: číslice mají „EC1V 2NX“ a „SW1A 2AA“ stejné.
  const psc = (s) => normalizuj(s).replace(/[\s-]/g, '').replace(/^cz(?=\d)/, '');
  if (text(adresa.zip) && psc(adresa.zip) !== psc(druha.zip)) return false;
  if (text(adresa.city) && !stejneMesto(adresa.city, druha.city)) return false;
  if (text(adresa.address) && ulice(adresa.address) !== ulice(druha.address)) return false;
  return true;
}
