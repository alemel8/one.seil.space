/**
 * České číslo bankovního účtu: kontrola, jeden tvar a IBAN.
 *
 * Bere zápis předčíslí-číslo/banka i český IBAN, obojí i s mezerami. Kontrola
 * pozná překlep i prohozené číslice, špatný kód banky ne. Konec účtu se proto
 * všude ukazuje i s bankou, ať si chyby všimne člověk.
 *
 * Stejná pravidla i příklady v testu má web e-shopu (src/lib/cisloUctu.ts).
 * Kdyby se rozešly, platí kontrola tady: peníze odcházejí podle ní.
 */

const VAHY_PREDCISLI = [10, 5, 8, 4, 2, 1];
const VAHY_CISLA = [6, 3, 7, 9, 10, 5, 8, 4, 2, 1];

/** Součet číslic krát váhy musí být dělitelný 11. Kratší číslo se zleva doplní nulami. */
const sedi = (cislice, vahy) => {
  const cele = cislice.padStart(vahy.length, '0');
  return vahy.reduce((soucet, vaha, i) => soucet + vaha * Number(cele[i]), 0) % 11 === 0;
};

const bezNul = (cislice) => cislice.replace(/^0+/, '');

/**
 * Přečte číslo účtu. Vrací { predcisli, cislo, banka } bez nul na začátku
 * (účet bez předčíslí ho má ''), nebo null, když to český účet není nebo
 * nesedí kontrola.
 */
export function ctiUcet(text) {
  if (typeof text !== 'string') return null;
  const bezMezer = text.replace(/\s+/g, '').toUpperCase();
  const iban = /^CZ\d{22}$/.test(bezMezer);
  // V IBANu jde za kontrolními číslicemi banka, předčíslí a číslo, doplněné nulami.
  const zapis = iban ? `${bezMezer.slice(8, 14)}-${bezMezer.slice(14)}/${bezMezer.slice(4, 8)}` : bezMezer;
  const [, predcisli = '', cislo, banka] = /^(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})$/.exec(zapis) ?? [];
  if (!cislo || !sedi(predcisli, VAHY_PREDCISLI) || !sedi(cislo, VAHY_CISLA)) return null;
  // Samé nuly kontrolou projdou, číslo má aspoň dvě nenulové číslice.
  if (!/[1-9].*[1-9]/.test(cislo)) return null;
  const ucet = { predcisli: bezNul(predcisli), cislo: bezNul(cislo), banka };
  // Porovnání s dopočítaným IBANem odmítne i kontrolu 00, 01 a 99: zbytek po
  // dělení 97 by u nich vyšel, vydat je ale nejde.
  return iban && naIban(ucet) !== bezMezer ? null : ucet;
}

/** Jeden tvar bez zbytečných nul: „19-2000145399/0800“. V tomhle se účet ukládá. */
export const uprav = ({ predcisli, cislo, banka }) => `${predcisli && `${predcisli}-`}${cislo}/${banka}`;

/** IBAN bez mezer. */
export function naIban({ predcisli, cislo, banka }) {
  const ucet = `${banka}${predcisli.padStart(6, '0')}${cislo.padStart(10, '0')}`;
  // Kontrolní číslice podle mod 97, „1235“ je CZ (C = 12, Z = 35).
  const zbytek = [...`${ucet}123500`].reduce((z, cislice) => (z * 10 + Number(cislice)) % 97, 0);
  return `CZ${String(98 - zbytek).padStart(2, '0')}${ucet}`;
}

/** Poslední čtyři číslice i s bankou: „5399/0800“. V tomhle tvaru stojí konec účtu všude. */
export const konecUctu = ({ cislo, banka }) => `${cislo.slice(-4)}/${banka}`;
