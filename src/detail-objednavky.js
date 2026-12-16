// Záložky detailu přijaté objednávky a adresa detailu se záložkou.
//
// Požadavek majitele 16. 12. 2026: sekce detailu v záložkách. Základní
// informace (zákazník, položky, platba a doprava), Ekonomika (jen kdo vidí
// vydané objednávky zboží, smiEkonomiku v src/routes/toneracek.js), Doklady
// a Poznámka. Klíče záložek jsou jen tady: detail (GET), přesměrování po
// akcích (stav, poznámka, podání balíku, faktury, schválení nabídky) i push
// odkazy. Čistý modul bez databáze, importovat ho smí kdokoli.

/** Záložky v pořadí lišty: [klíč, popisek]. První je výchozí a do adresy nejde. */
export const ZALOZKY_OBJEDNAVKY = Object.freeze([
  Object.freeze(['zakladni', 'Základní informace']),
  Object.freeze(['ekonomika', 'Ekonomika']),
  Object.freeze(['doklady', 'Doklady']),
  Object.freeze(['poznamka', 'Poznámka']),
]);

export const VYCHOZI_ZALOZKA = ZALOZKY_OBJEDNAVKY[0][0];

/**
 * Záložky, které člověk vidí: Ekonomika jen s `ekonomika: true` (právo
 * k vydaným objednávkám zboží, smiEkonomiku).
 */
export function zalozkyObjednavky({ ekonomika = false } = {}) {
  return ZALOZKY_OBJEDNAVKY.filter(([klic]) => klic !== 'ekonomika' || ekonomika);
}

/**
 * Klíč záložky z adresy nebo formuláře (?tab=, skryté pole `tab`): jen
 * záložka ze `seznam`, jinak výchozí. Pole (?tab=a&tab=b) i cizí hodnota
 * padají na Základní informace.
 */
export function zalozkaObjednavky(hodnota, seznam = ZALOZKY_OBJEDNAVKY) {
  return seznam.some(([klic]) => klic === hodnota) ? hodnota : VYCHOZI_ZALOZKA;
}

/**
 * Adresa detailu objednávky se záložkou a dalšími parametry (už zakódovanými):
 *
 *   adresaObjednavky(id)                                → /ucetnictvi/objednavky/<id>
 *   adresaObjednavky(id, 'doklady', 'error=x')          → /ucetnictvi/objednavky/<id>?tab=doklady&error=x
 *   adresaObjednavky(id, 'zakladni', 'saved=1')         → /ucetnictvi/objednavky/<id>?saved=1
 *
 * Výchozí ani neznámá záložka se do adresy nedává. Veřejné ID místo id
 * dosadí onSend (src/verejne-adresy.js) i s dotazem.
 */
export function adresaObjednavky(orderId, tab = '', ...parametry) {
  const klic = zalozkaObjednavky(tab);
  const dotaz = [klic === VYCHOZI_ZALOZKA ? '' : `tab=${klic}`, ...parametry].filter(Boolean);
  return `/ucetnictvi/objednavky/${encodeURIComponent(orderId)}${dotaz.length ? `?${dotaz.join('&')}` : ''}`;
}
