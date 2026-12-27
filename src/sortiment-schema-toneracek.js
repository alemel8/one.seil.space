/**
 * Schéma sortimentu Toneráčku: tabulky a pole, která čte web Toneráčku
 * (repozitář eshop-toneracek.cz).
 *
 * Klíče polí jsou smlouva s webem. Hodnoty mají podobu REST API Airtable,
 * odkud katalog přišel (prázdné pole chybí, zaškrtávací jen `true`, vazby
 * jako pole ID záznamů).
 *
 * Zdrojem pravdy je tento soubor; nové pole přidat sem i do webu. `popis`
 * je nápověda u pole v úpravách, slovo „neměnit“ v něm pole zamkne
 * (procNeupravit v src/sortiment-sprava.js).
 * `typ: 'vypocet'` počítá One SEIL podle `vzorec` (src/sortiment-vypocty.js):
 * ceny z nákupní ceny TOP, sklad TOP, multipacky. Nákupní cenu a sklad
 * zapisuje import TOP (src/sortiment-top.js).
 */

const ZNACKY = ['Brother', 'Canon', 'Dell', 'DYMO', 'Epson', 'HP', 'Konica Minolta', 'Kyocera', 'Lexmark', 'OKI', 'Panasonic', 'Philips', 'Ricoh', 'Samsung', 'Sharp', 'Xerox'];
const BARVY = ['Černá', 'Azurová', 'Purpurová', 'Žlutá', 'Barevná', 'Světle azurová', 'Světle purpůrová', 'Šedá', 'Foto modrá', 'Foto černá', 'Matná černá', 'Foto azurová', 'Foto purpůrová', 'Červená', 'Zelená', 'Světle černá', 'Foto barevná', 'drum', 'Fotoválec', 'Modrá'];
const TYPY_NAPLNE = ['cartridge', 'kazeta', 'toner', 'fotoválec'];
const ZNACKY_TISKAREN = ['Brother', 'Canon', 'Dell', 'Epson', 'HP', 'Konica Minolta', 'Kyocera', 'Lexmark', 'OKI', 'Panasonic', 'Ricoh', 'Samsung', 'Sharp', 'Xerox', 'Dymo', 'Olivetti', '6xxx'];

const VIDITELNOST = 'Zaškrtnuté = je na webu a jde koupit. Nezaškrtnuté web neukáže (snímek i ceny pro objednávku berou jen viditelné).';
const SLUG = 'Stará adresa z WordPressu (např. brother-tn-350): web z ní přesměruje 308 na /produkty/<SKU>. Neměnit.';

export const SCHEMA_TONERACEK = Object.freeze({
  nazev: 'toneracek',
  popis: 'Toneráček',
  tabulky: [
    {
      klic: 'produkty', nazev: 'Produkty',
      popis: 'Náplně (tonery, inkousty, fotoválce). SKU je adresa /produkty/<SKU> a neměnit ho.',
      pole: [
        { klic: 'name', nazev: 'Název', typ: 'dlouhyText', povinne: true, popis: '' },
        { klic: 'sku', nazev: 'SKU', typ: 'text', povinne: true, popis: 'Adresa /produkty/<SKU>, v objednávkách, feedech i košících. Nikdy neměnit.' },
        { klic: 'zobrazeno', nazev: 'Zobrazeno na webu', typ: 'zaskrtavaci', popis: VIDITELNOST },
        { klic: 'manufacturer', nazev: 'Výrobce', typ: 'volba', volby: ZNACKY, popis: 'Značka originální náplně; z ní web skládá adresy /znacka/<slug>.' },
        { klic: 'color', nazev: 'Barva', typ: 'volba', volby: BARVY, popis: '' },
        { klic: 'capacity', nazev: 'Kapacita', typ: 'cislo', desetinnych: 2, popis: 'Stran (tonery) nebo ml (inkousty, podle Členění).' },
        { klic: 'pricePerPage', nazev: 'Cena za stránku', typ: 'vypocet', vysledek: 'text', vzorec: 'Jen Členění „Tonery“: ROUND(cena / kapacita, 2) & " Kč / 1 x A4"', popis: '' },
        { klic: 'designation', nazev: 'Označení', typ: 'dlouhyText', popis: 'Kód originální náplně (např. TN-2420).' },
        { klic: 'serie', nazev: 'Série', typ: 'text', popis: '' },
        { klic: 'category', nazev: 'Členění', typ: 'volba', volby: ['Inkousty', 'Akční kupóny', 'Inkousty / Multipacky', 'Tonery / Multipacky', 'Tonery'], popis: 'Podle něj web volí jednotku kapacity (Inkousty = ml, jinak stran).' },
        { klic: 'image', nazev: 'Obrázek', typ: 'url', popis: 'Adresa obrázku na toneracek.cz (web ji přepíše na vlastní /img/products/…).' },
        { klic: 'description', nazev: 'Stručný popis', typ: 'dlouhyText', popis: '' },
        { klic: 'type', nazev: 'Typ náplně', typ: 'volba', volby: TYPY_NAPLNE, popis: '' },
        { klic: 'price', nazev: 'Prodejní cena s DPH', typ: 'vypocet', vysledek: 'cislo', vzorec: 'nákupní cena TOP (bez DPH) × 1,8; web zaokrouhlí na celé Kč, cena 0 = neprodává se', popis: '' },
        { klic: 'stock', nazev: 'Sklad TOP', typ: 'vypocet', vysledek: 'cisla', vzorec: 'sklad TOP podle kódu dodavatele (denní import TOP, pole čísel)', popis: 'Sklad dodavatele TOP, ne náš: Toneráček vlastní sklad nedrží.' },
        { klic: 'weight', nazev: 'Hmotnost', typ: 'cislo', desetinnych: 2, popis: 'Pro zásilku Zásilkovny.' },
        { klic: 'supplierCode', nazev: 'ID Dodavatele', typ: 'text', popis: 'Kód TOP; jde s objednávkou do One SEIL a do ranního e-mailu skladu.' },
        { klic: 'costPrice', nazev: 'Nákupní cena', typ: 'vypocet', vysledek: 'cisla', vzorec: 'cena TOP bez DPH podle kódu dodavatele (denní import TOP, pole čísel)', popis: 'Na web se nedostane, jde jen s objednávkou do One SEIL.' },
        { klic: 'multipackLinks', nazev: 'Multipacky', typ: 'odkaz', tabulka: 'multipacky', popis: '' },
        { klic: 'multipackSku', nazev: 'Multipack ID', typ: 'vypocet', vysledek: 'texty', vzorec: 'SKU napojených multipacků', popis: '' },
        { klic: 'upsell', nazev: 'Upsell', typ: 'vypocet', vysledek: 'text', vzorec: 'SKU produktů ze stejných multipacků a SKU těch multipacků, čárkou, bez vlastního SKU', popis: '' },
        { klic: 'printerLinks', nazev: 'Kompatibilní tiskárny', typ: 'odkaz', tabulka: 'tiskarny', popis: '' },
        { klic: 'slug', nazev: 'slug', typ: 'text', popis: SLUG },
        { klic: 'vytvoreno', nazev: 'Created', typ: 'vytvoreno', popis: '' },
        { klic: 'zmeneno', nazev: 'Last Modified', typ: 'zmeneno', popis: '' },
      ],
    },
    {
      klic: 'multipacky', nazev: 'Multipacky',
      popis: 'Sady náplní (MC/MT). Adresa /multipacky/<SKU>.',
      pole: [
        { klic: 'name', nazev: 'Název', typ: 'dlouhyText', povinne: true, popis: '' },
        { klic: 'sku', nazev: 'SKU', typ: 'text', povinne: true, popis: 'Adresa /multipacky/<SKU>. Nikdy neměnit.' },
        { klic: 'zobrazeno', nazev: 'Zobrazeno na webu', typ: 'zaskrtavaci', popis: VIDITELNOST },
        { klic: 'manufacturer', nazev: 'Výrobce', typ: 'volba', volby: ZNACKY.filter((z) => z !== 'DYMO'), popis: '' },
        { klic: 'colors', nazev: 'Barva', typ: 'vypocet', vysledek: 'texty', vzorec: 'barvy napojených produktů', popis: '' },
        { klic: 'image', nazev: 'Obrázek', typ: 'url', popis: '' },
        { klic: 'description', nazev: 'Stručný popis', typ: 'dlouhyText', popis: '' },
        { klic: 'type', nazev: 'Typ náplně', typ: 'volba', volby: TYPY_NAPLNE, popis: '' },
        { klic: 'price', nazev: 'Prodejní cena', typ: 'vypocet', vysledek: 'cislo', vzorec: '0,9 × součet prodejních cen napojených produktů', popis: '' },
        { klic: 'stock', nazev: 'Sklad TOP', typ: 'vypocet', vysledek: 'cislo', vzorec: 'nejmenší sklad TOP napojených produktů', popis: 'Sklad dodavatele TOP, ne náš: Toneráček vlastní sklad nedrží.' },
        { klic: 'weight', nazev: 'Hmotnost', typ: 'vypocet', vysledek: 'cislo', vzorec: 'součet hmotností napojených produktů', popis: '' },
        { klic: 'productLinks', nazev: 'Produkty', typ: 'odkaz', tabulka: 'produkty', popis: 'Náplně v sadě.' },
        { klic: 'printerLinks', nazev: 'Kompatibilní tiskárny', typ: 'vypocet', vysledek: 'odkazy', tabulka: 'tiskarny', vzorec: 'tiskárny napojených produktů (ID tiskáren, každá tolikrát, kolik náplní ji má)', popis: '' },
        { klic: 'slug', nazev: 'slug', typ: 'text', popis: SLUG },
        { klic: 'vytvoreno', nazev: 'Created', typ: 'vytvoreno', popis: '' },
        { klic: 'zmeneno', nazev: 'Last Modified', typ: 'zmeneno', popis: '' },
      ],
    },
    {
      klic: 'tiskarny', nazev: 'Kompatibilní tiskárny',
      popis: 'Modely tiskáren; web z nich skládá hledání podle tiskárny a stránky /tiskarna/<slug>.',
      pole: [
        { klic: 'name', nazev: 'Name', typ: 'vypocet', vysledek: 'text', vzorec: 'značka & " " & model', popis: '' },
        { klic: 'brand', nazev: 'Značka', typ: 'volba', volby: ZNACKY_TISKAREN, popis: '' },
        { klic: 'model', nazev: 'Model', typ: 'text', popis: '' },
        { klic: 'productLinks', nazev: 'Produkty', typ: 'odkaz', tabulka: 'produkty', popis: 'Pořadí rozhoduje o tom, které náplně web u tiskárny ukáže první.' },
        { klic: 'vytvoreno', nazev: 'Created', typ: 'vytvoreno', popis: '' },
        { klic: 'zmeneno', nazev: 'Last Modified', typ: 'zmeneno', popis: '' },
      ],
    },
  ],
});
