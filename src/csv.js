/**
 * Buňky exportu CSV pro Excel, LibreOffice i Numbers: každá hodnota
 * v uvozovkách, uvnitř zdvojené uvozovky, oddělovač středník, na začátku
 * souboru BOM (stejný tvar jako exporty vydaných a přijatých faktur
 * v src/routes/invoices.js; export účtenek má jiný).
 *
 * ## Text zvenku jako vzorec
 *
 * Jméno, e-mail nebo telefon zákazníka přichází z pokladny e-shopu a může
 * začínat znakem, který tabulka po otevření souboru vezme jako začátek vzorce
 * (=, +, -, @, tabulátor, CR): „=HYPERLINK(…)“ by v buňce byl odkaz, ne
 * jméno. `bezVzorce` takovou hodnotu předsadí apostrofem (doporučení OWASP
 * proti CSV injection), tabulka ji pak bere jako text. Telefon „+420 …“ tak
 * zůstane celý, jinak by z něj Excel udělal číslo bez plusu nebo chybu.
 * Excel apostrof při otevření skryje, LibreOffice Calc ho ukáže.
 * Částky se tím neposílají: záporná částka by přestala být číslem.
 */

const ZACATEK_VZORCE = /^[=+\-@\t\r]/;

/** Text, který tabulka nevezme jako vzorec. */
export function bezVzorce(hodnota) {
  const text = String(hodnota ?? '');
  return ZACATEK_VZORCE.test(text) ? `'${text}` : text;
}

/** Jedna buňka: hodnota v uvozovkách, uvozovky uvnitř zdvojené. */
export function bunkaCsv(hodnota) {
  return `"${String(hodnota ?? '').replace(/"/g, '""')}"`;
}

/** Řádek ze seznamu hodnot, oddělený středníkem. */
export function radekCsv(hodnoty) {
  return hodnoty.map(bunkaCsv).join(';');
}
