// Veřejné ID záznamu v adrese (migrace 081): sloupec public_id, 32 malých
// hex znaků z gen_random_uuid() bez pomlček. Vyplňuje ho databáze, aplikace
// podle něj jen hledá. Pořadové číslo (nebo jiné dosavadní id) drží vazby
// mezi tabulkami a v adrese už není; starou adresu s ním GET přesměruje
// (POST ze staré otevřené stránky projde, ať se rozepsaná úprava neztratí).
// Výjimka: users.public_id z migrace 024 má 12 znaků (src/routes/people.js).

export const VZOR_VEREJNEHO_ID = /^[0-9a-f]{32}$/;

/** Je hodnota veřejné ID (32 malých hex znaků)? */
export const jeVerejneId = (hodnota) => typeof hodnota === 'string' && VZOR_VEREJNEHO_ID.test(hodnota);

/** Dotaz adresy včetně „?“ (pro přesměrování staré adresy), nebo ''. */
export function dotazAdresy(url) {
  const s = String(url ?? '');
  const i = s.indexOf('?');
  return i < 0 ? '' : s.slice(i);
}
