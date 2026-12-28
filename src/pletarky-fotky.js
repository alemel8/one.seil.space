// Fotky pletařek: převod nahraného obrázku a náhled pro stránku. O databázi
// ani o tom, kam se soubor uloží, tu nic není.
//
// Fotka se nikdy neukládá tak, jak přišla: z každé vznikne nový JPEG bez
// metadat, takže v něm nezůstane poloha, kde byla vyfocená, ani údaje
// o telefonu. Když převod nejde (chybí sharp, obrázek nejde přečíst), neuloží
// se nic, k originálu se nevrací.
//
// Na stejném serveru běží Toneráček, proto převod i náhled čekají ve společné
// frontě fotek (podZamkemFotek, src/katalog-fotky.js) a běží po jednom. Frontu
// si obě funkce berou samy: volající je do ní nebalí (fronta ve frontě by se
// zasekla) a nevolá je uvnitř transakce, spojení do databáze by po celou dobu
// převodu drželo zámky. Dotazy do databáze ani zápis souboru do fronty nepatří.

import { podZamkemFotek, sharpProFotky } from './katalog-fotky.js';

/** Delší strana uložené fotky. */
const HRANA_FOTKY = 2400;
/** Limit proti obrázku, který se z malého souboru rozbalí do obrovského (48 Mpx z telefonu projde). */
const MAX_PIXELU_FOTKY = 50_000_000;
/** Víc času obrázek nedostane, ve frontě na něj čekají další. */
const LIMIT_SEKUND = 15;

const VOLBY = Object.freeze({ failOn: 'error', limitInputPixels: MAX_PIXELU_FOTKY });

/**
 * Zmenšený JPEG: otočený podle EXIF, na bílém podkladu, bez zvětšování.
 * Metadata sharp do výstupu nedá, když se o ně neřekne (withMetadata()).
 */
const zmensenyJpeg = (sharp, vstup, hrana, quality) => sharp(vstup, VOLBY)
  .timeout({ seconds: LIMIT_SEKUND })
  .rotate()
  .resize({ width: hrana, height: hrana, fit: 'inside', withoutEnlargement: true })
  .flatten({ background: '#ffffff' })
  .jpeg({ quality, mozjpeg: true })
  .toBuffer();

/**
 * Nahraný obrázek jako nový JPEG bez metadat. Velikost souboru a typ podle
 * prvních bajtů hlídá volající. `sharp` jde předat (test bez knihovny);
 * undefined = načíst.
 *
 * Vrací { buf }, nebo { chyba }: 'obrazek-nejde' (poškozený, neznámý typ,
 * přes MAX_PIXELU_FOTKY nebo převod trval moc dlouho), 'obrazky-nedostupne'
 * (chybí sharp).
 */
export function prevedFotku(buf, { sharp } = {}) {
  return podZamkemFotek(async () => {
    const knihovna = sharp === undefined ? await sharpProFotky() : sharp;
    if (!knihovna) return { chyba: 'obrazky-nedostupne' };
    try {
      return { buf: await zmensenyJpeg(knihovna, buf, HRANA_FOTKY, 82) };
    } catch {
      return { chyba: 'obrazek-nejde' };
    }
  });
}

/**
 * Náhled souboru z disku (plná cesta) jako JPEG s delší stranou nejvýš
 * `hrana` px. Null, když nejde udělat (chybí soubor nebo sharp, soubor není
 * obrázek): volající pošle celý soubor.
 */
export function nahledFotky(soubor, hrana, { sharp } = {}) {
  return podZamkemFotek(async () => {
    const knihovna = sharp === undefined ? await sharpProFotky() : sharp;
    if (!knihovna) return null;
    try {
      return await zmensenyJpeg(knihovna, soubor, hrana, 78);
    } catch {
      return null;
    }
  });
}
