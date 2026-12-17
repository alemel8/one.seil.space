/**
 * Schéma sortimentu Toneráčku: tabulky a pole, která čte web Toneráčku
 * (src/lib/airtable.ts v repozitáři eshop-toneracek.cz: PRODUCT_FIELDS,
 * MULTIPACK_FIELDS, PRINTER_FIELDS, staré slugy a viditelnost).
 *
 * Klíče polí jsou smlouva s webem: jsou to klíče jeho map polí, takže web
 * převede záznam `{ id, pole }` zpátky na ID polí Airtable a zbytek kódu
 * zůstane. Hodnoty mají podobu REST API Airtable.
 *
 * `typ: 'vypocet'` počítá do přepnutí Airtable (vzorec, lookup, rollup)
 * a import přebírá jeho výsledek. Po přepnutí je počítá One SEIL podle
 * `vzorec` (etapa P2: ceny z nákupní ceny TOP, sklad TOP, multipacky).
 * Pole „SKU řada“, ceny D15 a Registrovaní, ceny konkurence a tabulky
 * Dodavatelé, SKU a Návrhy produktů web nečte: jdou jen do archivu.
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
  airtable: 'appCbWGm1qExXCRqQ',
  tabulky: [
    {
      klic: 'produkty', nazev: 'Produkty', airtable: 'tbl79vovxHhBA7pmw',
      popis: 'Náplně (tonery, inkousty, fotoválce). SKU je adresa /produkty/<SKU> a neměnit ho.',
      pole: [
        { klic: 'name', nazev: 'Název', typ: 'dlouhyText', airtable: 'fldNU5a9ftUowThJf', povinne: true, popis: '' },
        { klic: 'sku', nazev: 'SKU', typ: 'text', airtable: 'fldWwTW6XQqbCwH8j', povinne: true, popis: 'Adresa /produkty/<SKU>, v objednávkách, feedech i košících. Nikdy neměnit.' },
        { klic: 'zobrazeno', nazev: 'Zobrazeno na webu', typ: 'zaskrtavaci', airtable: 'fldtgoNvtOxptABgF', popis: VIDITELNOST },
        { klic: 'manufacturer', nazev: 'Výrobce', typ: 'volba', airtable: 'fldvhhQwq4DDy2cVJ', volby: ZNACKY, popis: 'Značka originální náplně; z ní web skládá adresy /znacka/<slug>.' },
        { klic: 'color', nazev: 'Barva', typ: 'volba', airtable: 'fldFl4CxxByPgLFuF', volby: BARVY, popis: '' },
        { klic: 'capacity', nazev: 'Kapacita', typ: 'cislo', desetinnych: 2, airtable: 'fld7dx3lGjY15L8oi', popis: 'Stran (tonery) nebo ml (inkousty, podle Členění).' },
        { klic: 'pricePerPage', nazev: 'Cena za stránku', typ: 'vypocet', vysledek: 'text', airtable: 'flde59Ce2q3TW8BbO', vzorec: 'Jen Členění „Tonery“: ROUND(cena / kapacita, 2) & " Kč / 1 x A4"', popis: '' },
        { klic: 'designation', nazev: 'Označení', typ: 'dlouhyText', airtable: 'fldSIfHGL9YNyKCto', popis: 'Kód originální náplně (např. TN-2420).' },
        { klic: 'serie', nazev: 'Série', typ: 'text', airtable: 'fldVnnqc20GFv0aW8', popis: '' },
        { klic: 'category', nazev: 'Členění', typ: 'volba', airtable: 'fldlzcgpj7vDXUWio', volby: ['Inkousty', 'Akční kupóny', 'Inkousty / Multipacky', 'Tonery / Multipacky', 'Tonery'], popis: 'Podle něj web volí jednotku kapacity (Inkousty = ml, jinak stran).' },
        { klic: 'image', nazev: 'Obrázek', typ: 'url', airtable: 'fldgAyjyoGTWbuwf4', popis: 'Adresa obrázku na toneracek.cz (web ji přepíše na vlastní /img/products/…).' },
        { klic: 'description', nazev: 'Stručný popis', typ: 'dlouhyText', airtable: 'fldUvNfP8bjeQqrDz', popis: '' },
        { klic: 'type', nazev: 'Typ náplně', typ: 'volba', airtable: 'fld2Sc6Ew5Yl5qBn1', volby: TYPY_NAPLNE, popis: '' },
        { klic: 'price', nazev: 'Prodejní cena s DPH', typ: 'vypocet', vysledek: 'cislo', airtable: 'fld7CAJkAP1WE7SCK', vzorec: 'nákupní cena TOP (bez DPH) × 1,8; web zaokrouhlí na celé Kč, cena 0 = neprodává se', popis: '' },
        { klic: 'stock', nazev: 'Sklad TOP', typ: 'vypocet', vysledek: 'cisla', airtable: 'fldNUsyFxLjFOBC7u', vzorec: 'sklad TOP podle kódu dodavatele (denní import TOP, pole čísel)', popis: 'Sklad dodavatele TOP, ne náš: Toneráček vlastní sklad nedrží.' },
        { klic: 'weight', nazev: 'Hmotnost', typ: 'cislo', desetinnych: 2, airtable: 'fldMJXrnx73XiP0Y4', popis: 'Pro zásilku Zásilkovny.' },
        { klic: 'supplierCode', nazev: 'ID Dodavatele', typ: 'text', airtable: 'fldCmLHPL30bq7pvO', popis: 'Kód TOP; jde s objednávkou do One SEIL a do ranního e-mailu skladu.' },
        { klic: 'costPrice', nazev: 'Nákupní cena', typ: 'vypocet', vysledek: 'cisla', airtable: 'fldgR3jqpDPCyzQWj', vzorec: 'cena TOP bez DPH podle kódu dodavatele (denní import TOP, pole čísel)', popis: 'Na web se nedostane, jde jen s objednávkou do One SEIL.' },
        { klic: 'multipackLinks', nazev: 'Multipacky', typ: 'odkaz', tabulka: 'multipacky', airtable: 'flddqf6ZXik8U8GI6', popis: '' },
        { klic: 'multipackSku', nazev: 'Multipack ID', typ: 'vypocet', vysledek: 'texty', airtable: 'fldEuDYOR7tLPFNzl', vzorec: 'SKU napojených multipacků (lookup)', popis: '' },
        { klic: 'upsell', nazev: 'Upsell', typ: 'vypocet', vysledek: 'text', airtable: 'fld9nA2LObU06LhYV', vzorec: 'SKU produktů ze stejných multipacků a SKU těch multipacků, čárkou, bez vlastního SKU', popis: '' },
        { klic: 'printerLinks', nazev: 'Kompatibilní tiskárny', typ: 'odkaz', tabulka: 'tiskarny', airtable: 'fldNm8GQ1YUi3Iage', popis: '' },
        { klic: 'slug', nazev: 'slug', typ: 'text', airtable: 'fldFJIn8sWuzfBJR1', popis: SLUG },
        { klic: 'vytvoreno', nazev: 'Created', typ: 'vytvoreno', airtable: 'fldbPITB4oVm5ZJmw', popis: '' },
        { klic: 'zmeneno', nazev: 'Last Modified', typ: 'zmeneno', airtable: 'fldaCrdxn9hcU2WiV', popis: '' },
      ],
    },
    {
      klic: 'multipacky', nazev: 'Multipacky', airtable: 'tblgCHtz6xflIK1TN',
      popis: 'Sady náplní (MC/MT). Adresa /multipacky/<SKU>.',
      pole: [
        { klic: 'name', nazev: 'Název', typ: 'dlouhyText', airtable: 'fldWnhfdOjS8EwTgw', povinne: true, popis: '' },
        { klic: 'sku', nazev: 'SKU', typ: 'text', airtable: 'fld5Z51awGoVK9jFA', povinne: true, popis: 'Adresa /multipacky/<SKU>. Nikdy neměnit.' },
        { klic: 'zobrazeno', nazev: 'Zobrazeno na webu', typ: 'zaskrtavaci', airtable: 'flde2Nuy7xQZdl3d4', popis: VIDITELNOST },
        { klic: 'manufacturer', nazev: 'Výrobce', typ: 'volba', airtable: 'fldEKtVAZUBnGFOs0', volby: ZNACKY.filter((z) => z !== 'DYMO'), popis: '' },
        { klic: 'colors', nazev: 'Barva', typ: 'vypocet', vysledek: 'texty', airtable: 'fldPSzScy3ia5MFRP', vzorec: 'barvy napojených produktů (lookup)', popis: '' },
        { klic: 'image', nazev: 'Obrázek', typ: 'url', airtable: 'fldEWqch3LxP3AGfg', popis: '' },
        { klic: 'description', nazev: 'Stručný popis', typ: 'dlouhyText', airtable: 'fld3YZkTH1hYY33aQ', popis: '' },
        { klic: 'type', nazev: 'Typ náplně', typ: 'volba', airtable: 'fldblobI5VW5d3dUi', volby: TYPY_NAPLNE, popis: '' },
        { klic: 'price', nazev: 'Prodejní cena', typ: 'vypocet', vysledek: 'cislo', airtable: 'fldSqvgbiwcsGAODP', vzorec: '0,9 × součet prodejních cen napojených produktů (rollup)', popis: '' },
        { klic: 'stock', nazev: 'Sklad TOP', typ: 'vypocet', vysledek: 'cislo', airtable: 'fldi57BCJB9GCFcl3', vzorec: 'nejmenší sklad TOP napojených produktů (rollup)', popis: 'Sklad dodavatele TOP, ne náš: Toneráček vlastní sklad nedrží.' },
        { klic: 'weight', nazev: 'Hmotnost', typ: 'vypocet', vysledek: 'cislo', airtable: 'fldJYBOfyFuRuph3f', vzorec: 'součet hmotností napojených produktů (rollup)', popis: '' },
        { klic: 'productLinks', nazev: 'Produkty', typ: 'odkaz', tabulka: 'produkty', airtable: 'fldK1rvkjBO66urKI', popis: 'Náplně v sadě.' },
        { klic: 'printerLinks', nazev: 'Kompatibilní tiskárny', typ: 'vypocet', vysledek: 'odkazy', tabulka: 'tiskarny', airtable: 'fld5Lp8QHC8iTPJTG', vzorec: 'tiskárny napojených produktů (lookup: ID tiskáren, každá tolikrát, kolik náplní ji má)', popis: '' },
        { klic: 'slug', nazev: 'slug', typ: 'text', airtable: 'fld8NzZa5o18M6aaM', popis: SLUG },
        { klic: 'vytvoreno', nazev: 'Created', typ: 'vytvoreno', airtable: 'fldfGitTybS2kYpFN', popis: '' },
        { klic: 'zmeneno', nazev: 'Last Modified', typ: 'zmeneno', airtable: 'fld6piKvENDXswdLn', popis: '' },
      ],
    },
    {
      klic: 'tiskarny', nazev: 'Kompatibilní tiskárny', airtable: 'tbl5b02hfBUmydlZn',
      popis: 'Modely tiskáren; web z nich skládá hledání podle tiskárny a stránky /tiskarna/<slug>.',
      pole: [
        { klic: 'name', nazev: 'Name', typ: 'vypocet', vysledek: 'text', airtable: 'fldecdqQucHnKXheN', vzorec: 'značka & " " & model', popis: '' },
        { klic: 'brand', nazev: 'Značka', typ: 'volba', airtable: 'fldhm4i9C7WzuqXmx', volby: ZNACKY_TISKAREN, popis: '' },
        { klic: 'model', nazev: 'Model', typ: 'text', airtable: 'fldZLEWQ7Ac88L9mP', popis: '' },
        { klic: 'productLinks', nazev: 'Produkty', typ: 'odkaz', tabulka: 'produkty', airtable: 'fldZck7rlqRU0mbWU', popis: 'Pořadí rozhoduje o tom, které náplně web u tiskárny ukáže první.' },
        { klic: 'vytvoreno', nazev: 'Created', typ: 'vytvoreno', airtable: 'fldzDzZ5zzOWxkbgZ', popis: '' },
        { klic: 'zmeneno', nazev: 'Last Modified', typ: 'zmeneno', airtable: 'fldAdQ2Q6V3J1VLCL', popis: '' },
      ],
    },
  ],
});
