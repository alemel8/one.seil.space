/**
 * Schéma sortimentu Dílny Vlněnky: tabulky a pole přesně tak, jak je čte
 * web Dílny (src/lib/sortiment/schema.ts v repozitáři eshop-dilnavlnenka.cz).
 *
 * Klíče tabulek a polí jsou smlouva s webem. Web skládá katalog ze záznamů
 * `{ id, pole: { <klíč>: hodnota } }` a hodnoty mají podobu REST API
 * Airtable (zaškrtávací pole jen `true`, vazby jako pole ID záznamů, volby
 * jako český text). `airtable` je ID tabulky a pole v základně, ze které se
 * do přepnutí importuje (scripts/import-sortiment-airtable.js).
 *
 * Vygenerováno 10. 12. 2026 ze schématu webu (schema.ts + schema.generated.ts).
 * Po přepnutí je zdrojem pravdy tento soubor; nové pole přidat sem i do webu.
 * Bez dlouhé pomlčky: popisy jsou převzaté a U+2014 v nich nahrazena.
 * Pole bez `airtable` (partnerská sleva) vede jen One SEIL: import
 * z Airtable je nechá, jak jsou.
 * `typ: 'vypocet'` (od 12. 12. 2026 ceny bez DPH) počítá do přepnutí vzorec
 * v Airtable a import přebírá jeho výsledek; po přepnutí je počítá One SEIL
 * (src/sortiment-vypocty.js, vypoctiDilnu).
 * `skladZeSkladu`: po přepnutí vydává API interní sklad variant ze skladu
 * One SEIL (src/sortiment-sklad.js), uložená hodnota je jen kopie z Airtable.
 * `jednoZ` u tabulky: z každé skupiny polí musí být vyplněné aspoň jedno
 * (položka balíčku je buď pevná varianta, nebo výběr odstínu z produktu).
 */

export const SCHEMA_DILNA = Object.freeze({
  nazev: 'dilna',
  popis: 'Dílna Vlněnka',
  airtable: "appvGZ7FkCrmJXYvg",
  skladZeSkladu: Object.freeze({ tabulka: 'varianty', pole: 'skladem' }),
  tabulky: [
    {
      klic: "znacky", nazev: "Značky", airtable: "tbl8TfAMgZieAHg2B",
      popis: "Výrobci a značky přízí a pomůcek. Údaje o výrobci a odpovědné osobě v EU musí web podle nařízení GPSR (EU 2023/988, čl. 19) ukázat u každé nabídky.",
      pole: [
        { klic: "nazev", nazev: "Název", typ: "text", airtable: "fldhCppWIG1mT5HDz", povinne: true, popis: "Název značky tak, jak ho ukazuje web (např. DROPS)." },
        { klic: "slug", nazev: "Slug", typ: "text", airtable: "fldTEhjYBJLEk7OOQ", povinne: true, popis: "Krátký tvar do adresy filtru: malá písmena bez diakritiky a pomlčky (drops, rico-design). Po spuštění neměnit." },
        { klic: "popis", nazev: "Popis", typ: "dlouhyText", airtable: "fldy5X9cyFLZ5Oxu1", popis: "Krátké představení značky." },
        { klic: "zeme", nazev: "Země původu", typ: "text", airtable: "fldBvEsbk2rrQIVTV", popis: "Kde značka sídlí nebo vyrábí. Jen ověřený údaj." },
        { klic: "web", nazev: "Web výrobce", typ: "url", airtable: "fldySWCYZR3X2fS7K", popis: "Oficiální stránky výrobce." },
        { klic: "logoUrl", nazev: "Logo (URL)", typ: "url", airtable: "fldvmsDVc2fntIi1y", popis: "Adresa loga z Cloudflare R2 (https://…), ne příloha Airtable." },
        { klic: "vyrobceNazev", nazev: "Výrobce – obchodní firma", typ: "text", airtable: "fldasitqejd6EG9hG", popis: "GPSR: jméno nebo obchodní firma výrobce (nebo registrovaná ochranná známka)." },
        { klic: "vyrobceAdresa", nazev: "Výrobce – poštovní adresa", typ: "dlouhyText", airtable: "fldQSem8PGJ4OzZRV", popis: "GPSR: poštovní adresa výrobce." },
        { klic: "vyrobceKontakt", nazev: "Výrobce – e-mail nebo web", typ: "text", airtable: "fldJCJ9sbGH8dbxfZ", popis: "GPSR: elektronická adresa výrobce (e-mail nebo webový formulář)." },
        { klic: "odpovednaOsobaEu", nazev: "Odpovědná osoba v EU", typ: "dlouhyText", airtable: "fldAhBGpznEUzdo44", popis: "GPSR: pokud výrobce nesídlí v EU, uveďte jméno, poštovní a elektronickou adresu odpovědné osoby v EU." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "flddpMeK7ne6C1cR7", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fldigKgd6j4GqY0Ws", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "fldFq3DyaUABTWx2U", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
    {
      klic: "materialy", nazev: "Materiály", airtable: "tblbobwWE3LjTK9jB",
      popis: "Materiály pro filtr „Materiál“ (vlna, bavlna, mohér…). Přesné složení vláken je u produktu v poli Složení.",
      pole: [
        { klic: "nazev", nazev: "Název", typ: "text", airtable: "fldkM2HddKpQvXN52", povinne: true, popis: "Název materiálu ve filtru (např. Vlna)." },
        { klic: "slug", nazev: "Slug", typ: "text", airtable: "fldR0gpPdJZrRnk8c", povinne: true, popis: "Tvar do adresy filtru (vlna, bavlna). Po spuštění neměnit." },
        { klic: "popis", nazev: "Popis", typ: "dlouhyText", airtable: "fldfnGYa0NaRvAcAV", popis: "Volitelný popis materiálu." },
        { klic: "udrzba", nazev: "Výchozí údržba", typ: "text", airtable: "fldX1zPp4gxrdvnc5", popis: "Obvyklá údržba materiálu; produkt ji může přepsat vlastním polem Údržba." },
        { klic: "poradi", nazev: "Pořadí", typ: "cislo", airtable: "fldp7LWRWLP4pOo4X", desetinnych: 0, popis: "Menší číslo = dřív. Prázdné jde na konec." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "fldN3vinSxG4PuNqN", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fldKSTJO9PkTGoWAs", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "fldBxocdTI3yONppw", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
    {
      klic: "kategorie", nazev: "Kategorie", airtable: "tblzKJKOuO3ehKAsl",
      popis: "Strom kategorií. Hlavní kategorie mají slugy prize, jehlice-a-hacky a galanterie (pevné adresy webu); podkategorie se na ně navazují polem Nadřazená kategorie.",
      pole: [
        { klic: "nazev", nazev: "Název", typ: "text", airtable: "fldtduQpiyui9JeJ7", povinne: true, popis: "Název kategorie v menu a drobečkové navigaci." },
        { klic: "slug", nazev: "Slug", typ: "text", airtable: "fldFnc7urKhnnmeXg", povinne: true, popis: "Hlavní kategorie: přesně prize, jehlice-a-hacky, galanterie. Podkategorie: např. kruhove-jehlice. Po spuštění neměnit." },
        { klic: "nadrazena", nazev: "Nadřazená kategorie", typ: "odkaz", airtable: "fldXxOatwUKnu11RI", tabulka: "kategorie", jeden: true, popis: "Jen u podkategorie: do které hlavní kategorie patří. U hlavní kategorie prázdné." },
        { klic: "poradi", nazev: "Pořadí", typ: "cislo", airtable: "fldny0g5u7GTFIWbm", desetinnych: 0, popis: "Menší číslo = dřív. Prázdné jde na konec." },
        { klic: "popis", nazev: "Popis", typ: "dlouhyText", airtable: "fldtDobz20riJhJbW", popis: "Úvodní text stránky kategorie." },
        { klic: "obrazekUrl", nazev: "Obrázek (URL)", typ: "url", airtable: "flduC0zysKc0ITmA9", popis: "Adresa obrázku z Cloudflare R2." },
        { klic: "kategorieGoogle", nazev: "Kategorie Google", typ: "text", airtable: "fld9c1OCwTX6MUHrU", popis: "Pro produktové feedy (Google Merchant). Zatím nepovinné." },
        { klic: "kategorieHeureka", nazev: "Kategorie Heureka", typ: "text", airtable: "fld47zlmbzv3rSLOP", popis: "Pro feed Heureky (CATEGORYTEXT). Zatím nepovinné." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "fldeim6fFr2YE1FGb", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fld81eUiX0bVMFbJw", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "fldPtuGVygzgPYyLy", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
    {
      klic: "produkty", nazev: "Produkty", airtable: "tblcwggSmsIAo4uj1",
      popis: "Jedna stránka produktu: řada příze (Daisy Uni Colour) nebo model pomůcky (Kruhové jehlice). Prodejné kusy (odstíny a velikosti) jsou v tabulce Varianty.",
      pole: [
        { klic: "nazev", nazev: "Název", typ: "text", airtable: "fldGfSsrpYZ7QAYdJ", povinne: true, popis: "Název bez značky (Daisy Uni Colour); značka se doplní z pole Značka." },
        { klic: "slug", nazev: "Slug", typ: "text", airtable: "fldgma49nyEgdOiX1", povinne: true, popis: "Adresa stránky /produkty/<slug>, např. drops-daisy-uni-colour. Po spuštění neměnit, rozbily by se odkazy." },
        { klic: "typ", nazev: "Typ", typ: "volba", airtable: "fldMSD16NHzKMtCUV", volby: ["Příze", "Jehlice", "Háček", "Galanterie", "Tištěný návod"], popis: "Podle typu web ukazuje parametry příze (návin, síla…) nebo velikosti pomůcky." },
        { klic: "znacka", nazev: "Značka", typ: "odkaz", airtable: "fldxN45YfC4to2fD0", tabulka: "znacky", jeden: true, popis: "Značka produktu." },
        { klic: "kategorie", nazev: "Kategorie", typ: "odkaz", airtable: "fld7DAC2edujkwiLN", tabulka: "kategorie", popis: "Kategorie nebo podkategorie. První napojená určuje drobečkovou navigaci." },
        { klic: "materialy", nazev: "Materiál", typ: "odkaz", airtable: "fldG39SLdltpvIvb9", tabulka: "materialy", popis: "Materiály pro filtr. U směsi lze napojit víc (vlna + hedvábí)." },
        { klic: "slozeni", nazev: "Složení", typ: "text", airtable: "fldU7ioXM1AZWXuJZ", popis: "Složení vláken podle etikety, např. 100 % merino vlna. U příze povinné, musí být vidět před nákupem (nařízení EU 1007/2011)." },
        { klic: "hmotnostKlubkaG", nazev: "Hmotnost klubka (g)", typ: "cislo", airtable: "fldt8yVjcoAoeOLOc", desetinnych: 0, popis: "Jen příze: hmotnost jednoho klubka v gramech." },
        { klic: "navinM", nazev: "Návin (m)", typ: "cislo", airtable: "fldEjaf2uYewvdelS", desetinnych: 0, popis: "Jen příze: metrů v jednom klubku. Počítá z něj kalkulačka spotřeby." },
        { klic: "silaPrize", nazev: "Síla příze", typ: "volba", airtable: "fldTBh33fj9sakIMO", volby: ["Lace", "Fingering", "Sport", "DK", "Worsted", "Aran", "Bulky", "Super bulky"], popis: "Jen příze: tloušťka podle Craft Yarn Council." },
        { klic: "doporuceneJehlice", nazev: "Doporučené jehlice", typ: "text", airtable: "fldomAu0zN87dyIN4", popis: "Např. 3,5-4 mm." },
        { klic: "doporucenyHacek", nazev: "Doporučený háček", typ: "text", airtable: "fldXrBw4LI9TR0Dy5", popis: "Např. 4 mm." },
        { klic: "vzorek", nazev: "Vzorek 10 × 10 cm", typ: "text", airtable: "fldX8XVrFkuc2xiNA", popis: "Např. 22 ok × 30 řad. Jen údaj z etikety." },
        { klic: "udrzba", nazev: "Údržba", typ: "text", airtable: "fldrBo5Pge2hFxXsC", popis: "Např. ruční praní 30 °C. Prázdné = výchozí údržba materiálu." },
        { klic: "popis", nazev: "Popis", typ: "dlouhyText", airtable: "fldEwHJjnDhSp7lG4", popis: "Text na stránce produktu. Odstavce oddělte prázdným řádkem. Jen pravdivé sliby." },
        { klic: "fotky", nazev: "Fotky (URL)", typ: "dlouhyText", airtable: "fldK1TeOwaolOfC72", popis: "Adresy fotek z Cloudflare R2 nebo z feedu dodavatele (https://…), každá na samostatném řádku, první je hlavní. Přílohy Airtable sem nepatří, jejich adresy po zhruba dvou hodinách vyprší a web by měl rozbité obrázky." },
        { klic: "stitky", nazev: "Štítky", typ: "viceVoleb", airtable: "fldoWNhQ6CrSW5x8s", volby: ["Novinka", "Česká výroba", "Doprodej"], popis: "Jen doložitelné štítky. Novinku web přidá sám na 30 dní od Data přidání." },
        { klic: "zakladniCena", nazev: "Základní cena", typ: "cena", airtable: "fldH7IEa2kL1L2dx6", povinne: true, popis: "Cena za kus (klubko, balení) s DPH v celých korunách. Varianta ji může přepsat vlastní cenou." },
        { klic: "sazbaDph", nazev: "Sazba DPH (%)", typ: "cislo", airtable: "fldbt5LjVyTw2o9OR", desetinnych: 0, popis: "Prázdné = 21 %. Měnit jen po poradě s účetní." },
        { klic: "poradi", nazev: "Pořadí", typ: "cislo", airtable: "fldtavLm0zROvG6Tf", desetinnych: 0, popis: "Doporučené řazení výpisu: menší číslo = výš. Prázdné jde na konec." },
        { klic: "pridano", nazev: "Datum přidání", typ: "datum", airtable: "fldQ01SKiowzLDyxz", popis: "Kdy produkt přibyl do nabídky; řídí řazení „Nejnovější“ a štítek Novinka. Prázdné = den z pole Vytvořeno. Vyplňte, když zboží zveřejňujete dlouho po založení." },
        { klic: "souvisejici", nazev: "Související produkty", typ: "odkaz", airtable: "fldL81Rxn4eg9JE2c", tabulka: "produkty", popis: "Doporučení na stránce produktu (k přízi jehlice a naopak)." },
        { klic: "bezpecnost", nazev: "Bezpečnostní informace", typ: "dlouhyText", airtable: "fldXiuRM2hwVG1q7n", popis: "GPSR: upozornění a bezpečnostní informace, pokud je výrobce uvádí." },
        { klic: "seoTitulek", nazev: "SEO titulek", typ: "text", airtable: "fldJEnnvKl7lWkfkO", popis: "Volitelný titulek stránky pro vyhledávače." },
        { klic: "seoPopis", nazev: "SEO popis", typ: "dlouhyText", airtable: "fldGpJ8v0iZEOflvx", popis: "Volitelný popis pro vyhledávače (do 160 znaků)." },
        { klic: "skupinaDodavatele", nazev: "Skupina dodavatele", typ: "text", airtable: "fld8T0W2IrAjGyRYA", popis: "ITEMGROUP_ID z feedu dodavatele, podle něj import produkt pozná. Neměnit." },
        { klic: "kategorieDodavatele", nazev: "Kategorie dodavatele", typ: "text", airtable: "flddNQcFTLevcd5nU", popis: "CATEGORYTEXT z feedu dodavatele. Jen pro přehled, web ho nečte." },
        { klic: "popisDodavatele", nazev: "Popis dodavatele", typ: "dlouhyText", airtable: "fld2ViBaNzLwzGFqQ", popis: "Původní DESCRIPTION z feedu, i s údajem o balení. Web ho nečte, zákazník vidí pole Popis." },
        { klic: "nakupCenaOd", nazev: "Nákupní cena s DPH od", typ: "cislo", airtable: "fld09bofJpjVSapHJ", desetinnych: 2, popis: "Nejnižší nákupní cena varianty podle feedu. Jen pro přehled, web ji nečte." },
        { klic: "slevaDodavatele", nazev: "Partnerská sleva (%)", typ: "cislo", desetinnych: 2, popis: "Sleva u dodavatele proti ceně ve feedu. Import z ní počítá nákupní cenu s DPH variant; prázdná = nákupní ceny import nemění. Vede ji jen One SEIL (v Airtable není), web ji nečte." },
        { klic: "vyrezMiniatury", nazev: "Výřez miniatury", typ: "text", airtable: "fldYgutaiIaNEvL9I", popis: "Který čtverec fotky ukazuje miniatura odstínu ve vzorníku: x,y,strana jako zlomky šířky fotky, např. 0.12,0.1,0.5. Vyplňuje scripts/airtable-vyrezy-miniatur.mjs, jde upravit ručně. Prázdné = celá fotka." },
        { klic: "zobrazeno", nazev: "Zobrazeno na webu", typ: "zaskrtavaci", airtable: "fld1XW837S2wEng86", povinne: true, popis: "Zaškrtnuté = je na webu a jde koupit. Nezaškrtnuté zboží web neukáže a objednávka ho odmítne." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "fldOFSFkkqOsVXpxm", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fldyXX9lkbsslSNlq", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "fldGRrP39B8mobXBl", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
    {
      klic: "varianty", nazev: "Varianty", airtable: "tblfht602pmjPq1g8",
      popis: "Prodejné kusy: jeden řádek = jedno SKU (odstín příze nebo velikost jehlic). Každá varianta má vlastní sklad. SKU se po spuštění nikdy nemění a nikdy se nepoužije znovu.",
      pole: [
        { klic: "sku", nazev: "SKU", typ: "text", airtable: "fld4wBUWMPORM8jvj", povinne: true, popis: "Neměnný kód varianty: velká písmena, číslice, pomlčka (např. DV-00012). Musí obsahovat číslici, nesmí začínat M+písmeno+číslice (One SEIL to bere jako multipack) a nikdy se nepoužije znovu, ani po smazání." },
        { klic: "produkt", nazev: "Produkt", typ: "odkaz", airtable: "fld7qWEBDDkL4R6KH", tabulka: "produkty", jeden: true, povinne: true, popis: "Ke kterému produktu varianta patří (právě jeden)." },
        { klic: "nazev", nazev: "Název varianty", typ: "text", airtable: "fldBEw1MoS7NWX1K2", povinne: true, popis: "Odstín (Přírodní) nebo velikost (4 mm / 80 cm). U jediné varianty třeba balení (10 ks)." },
        { klic: "cisloOdstinu", nazev: "Číslo odstínu", typ: "text", airtable: "fldL797SfyaRxVpA6", popis: "Číslo odstínu výrobce, jak je na etiketě." },
        { klic: "hex", nazev: "Hex", typ: "text", airtable: "fld5WY8j6iwof4PfP", popis: "Barva vzorníku na webu, např. #EFE4D2." },
        { klic: "barevnaRodina", nazev: "Barevná rodina", typ: "volba", airtable: "flddiEr9hAeXcpi19", volby: ["Bílá a smetanová", "Béžová a písková", "Hnědá", "Růžová a pudrová", "Červená a cihlová", "Oranžová", "Žlutá a hořčicová", "Zelená a šalvějová", "Modrá", "Fialová a lila", "Šedá", "Černá a antracitová", "Vícebarevná"], popis: "Pro filtr Barva. Bez ní se odstín ve filtru neobjeví." },
        { klic: "fotkaUrl", nazev: "Fotka (URL)", typ: "url", airtable: "fldKJjjss4rdoPKga", popis: "Fotka odstínu z Cloudflare R2 nebo z feedu dodavatele (https://…), ne příloha Airtable." },
        { klic: "cena", nazev: "Prodejní cena s DPH", typ: "cena", airtable: "fldJSHSVWrgXu8JXW", povinne: true, popis: "Cena na webu v celých korunách. Nastavuje ji člověk, import feedu ji nemění; novou variantu ocení cenou variant téhož produktu se stejnou nákupní cenou, jinak ji nechá skrytou bez ceny. Prázdné = základní cena produktu. Cena 0 znamená „neprodává se“." },
        { klic: "prodejCenaBezDph", nazev: "Prodejní cena bez DPH", typ: "vypocet", vysledek: "cislo", airtable: "fldyf04YyUeUUxL9f", vzorec: "prodejní cena s DPH / 1,21 (prázdná = 0)", popis: "Web čte Prodejní cenu s DPH." },
        { klic: "skladem", nazev: "Skladem (ks)", typ: "cislo", airtable: "fldiaLrRVvGG48u0i", desetinnych: 0, povinne: true, popis: "Interní sklad: kolik kusů je fyzicky u nás. Do přepnutí ho po zaplacení odepisuje web v Airtable; po přepnutí ho počítá sklad One SEIL (inventura, příjem z faktur Vlna-Hep, výdejky, nevyfakturované objednávky). Import feedu na něj nesahá." },
        { klic: "skladDodavatele", nazev: "Sklad dodavatele (ks)", typ: "cislo", airtable: "fldWZ3Wpq9UcRez2m", desetinnych: 0, popis: "Kolik kusů má podle feedu dodavatel. Když interní sklad nestačí, web prodá i tyhle kusy jako „Skladem u dodavatele“. Přepisuje ho import feedu." },
        { klic: "baleniDodavatele", nazev: "Balení u dodavatele (ks)", typ: "cislo", airtable: "fld8LsxBKRzdGezHy", desetinnych: 0, popis: "Po kolika kusech dodavatel prodává: nejmenší množství, které jde objednat. Zákazník kupuje po jednom kuse." },
        { klic: "nakupCena", nazev: "Nákupní cena bez DPH", typ: "vypocet", vysledek: "cislo", airtable: "fldBqPXlguhj46EW6", vzorec: "nákupní cena s DPH / 1,21 (prázdná = 0)", popis: "Na web se nikdy nedostane." },
        { klic: "nakupCenaDph", nazev: "Nákupní cena s DPH", typ: "cislo", airtable: "fldaYG0kgsgJDHzpq", desetinnych: 2, popis: "Cena od dodavatele za kus s DPH podle feedu. Na web se nikdy nedostane." },
        { klic: "dodaciLhuta", nazev: "Dodací lhůta dodavatele (dny)", typ: "cislo", airtable: "fldlol28xw2ICYQcz", desetinnych: 0, popis: "DELIVERY_DATE z feedu. Jen pro přehled, web ji nečte." },
        { klic: "odkazDodavatele", nazev: "Odkaz u dodavatele", typ: "url", airtable: "fldz6fqbVBiTVSE7Z", popis: "Stránka zboží u dodavatele (kam jít objednat). Na web se nikdy nedostane." },
        { klic: "fotkaDalsi", nazev: "Další fotka (URL)", typ: "url", airtable: "fldvwZVa6KE2kZCNN", popis: "Druhá fotka odstínu z feedu dodavatele, web ji přidá do galerie." },
        { klic: "ean", nazev: "EAN", typ: "text", airtable: "fldVQ8GcH1AVawOXn", popis: "Čárový kód z etikety (jako text, ať nezmizí úvodní nuly)." },
        { klic: "kodDodavatele", nazev: "Kód dodavatele", typ: "text", airtable: "fldOvWBJ179hgcaj1", popis: "Interní kód pro nákup a sklad. Na web se nikdy nedostane." },
        { klic: "hmotnostG", nazev: "Hmotnost pro dopravu (g)", typ: "cislo", airtable: "fldWgFmoP1MVF3Ftd", desetinnych: 0, popis: "Hmotnost kusu i s obalem pro Zásilkovnu. Prázdné u příze = hmotnost klubka." },
        { klic: "velikostMm", nazev: "Velikost (mm)", typ: "cislo", airtable: "fldmOkzqrq4k3ZX3y", desetinnych: 2, popis: "Jen jehlice a háčky: průměr v milimetrech." },
        { klic: "delkaCm", nazev: "Délka (cm)", typ: "cislo", airtable: "fldks5LEOJBNHydYk", desetinnych: 0, popis: "Jen kruhové jehlice: délka včetně lanka." },
        { klic: "sarze", nazev: "Šarže", typ: "text", airtable: "fldu9uuWpCGVZ5eOe", popis: "Volitelně: šarže barvení (dye lot) kusů na skladě." },
        { klic: "poradi", nazev: "Pořadí", typ: "cislo", airtable: "fld0HyD8asDDUlH6c", desetinnych: 0, popis: "Pořadí ve vzorníku: menší číslo = dřív." },
        { klic: "zobrazeno", nazev: "Zobrazeno na webu", typ: "zaskrtavaci", airtable: "fldlEqoMLu4PPpp9D", povinne: true, popis: "Zaškrtnuté = je na webu a jde koupit. Nezaškrtnuté zboží web neukáže a objednávka ho odmítne." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "fldVnYMDLWyK8xThG", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fld7kg8QEDOlllEeB", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "fldFHA5SsaugvKeL0", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
    {
      klic: "balicky", nazev: "Balíčky", airtable: "tbleNeOjo9Jqs6CNJ",
      popis: "Projektové balíčky: pevná sada položek za vlastní cenu. Obsah je v tabulce Položky balíčku; sklad se počítá z položek.",
      pole: [
        { klic: "nazev", nazev: "Název", typ: "text", airtable: "fldLlWG0j7aOBNIex", povinne: true, popis: "Název balíčku (První čepice)." },
        { klic: "slug", nazev: "Slug", typ: "text", airtable: "fldoTPlKeQCUDxIJO", povinne: true, popis: "Adresa /balicky/<slug>, např. prvni-cepice. Po spuštění neměnit." },
        { klic: "sku", nazev: "SKU", typ: "text", airtable: "fldOTtge9j0r0XtyK", povinne: true, popis: "Neměnný kód balíčku, stejná pravidla jako u variant (např. DV-B0001)." },
        { klic: "uroven", nazev: "Úroveň", typ: "volba", airtable: "fldY2FWYeOjCIYS56", volby: ["Začátečník", "Střední", "Pokročilý"], popis: "Náročnost projektu." },
        { klic: "perex", nazev: "Perex", typ: "text", airtable: "fldPe1450jnh2fBcM", popis: "Jedna věta na kartu balíčku." },
        { klic: "popis", nazev: "Popis", typ: "dlouhyText", airtable: "fld2FsQ0uDbi4g3Pn", popis: "Text na stránce balíčku. Odstavce oddělte prázdným řádkem." },
        { klic: "cas", nazev: "Časová náročnost", typ: "text", airtable: "fldYqsExD2KSQrWba", popis: "Např. 2 večery." },
        { klic: "velikosti", nazev: "Velikosti", typ: "text", airtable: "fldACgdrl0ILcJajp", popis: "Pro jaké velikosti množství příze v balíčku stačí." },
        { klic: "cena", nazev: "Cena balíčku", typ: "cena", airtable: "fldI2l0bHb8DgU3D1", povinne: true, popis: "Cena celé sady s DPH. Web ukáže i součet cen položek při nákupu zvlášť." },
        { klic: "fotky", nazev: "Fotky (URL)", typ: "dlouhyText", airtable: "fldZL9MkUE99xpAUL", popis: "Adresy fotek z Cloudflare R2 nebo z feedu dodavatele (https://…), každá na samostatném řádku, první je hlavní. Přílohy Airtable sem nepatří, jejich adresy po zhruba dvou hodinách vyprší a web by měl rozbité obrázky." },
        { klic: "coSeNaucite", nazev: "Co se naučíte", typ: "dlouhyText", airtable: "fldcoP3TLrw6dNxvH", popis: "Každá dovednost na samostatném řádku." },
        { klic: "navod", nazev: "Návod (slug)", typ: "text", airtable: "fldpqk1kPyVKES4pN", popis: "Slug návodu na webu (/navody/<slug>), pokud k balíčku patří." },
        { klic: "poradi", nazev: "Pořadí", typ: "cislo", airtable: "fldZsNyNMlq4LmiIf", desetinnych: 0, popis: "Menší číslo = dřív. Prázdné jde na konec." },
        { klic: "zobrazeno", nazev: "Zobrazeno na webu", typ: "zaskrtavaci", airtable: "fld8Rdvp2gdSwwolz", povinne: true, popis: "Zaškrtnuté = je na webu a jde koupit. Nezaškrtnuté zboží web neukáže a objednávka ho odmítne." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "fldMUKJo2TxmEWTFw", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fldc92G4PQ3JMhYww", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "fldFheHYDQ2HvZQYi", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
    {
      klic: "polozkyBalicku", nazev: "Položky balíčku", airtable: "tblCQDKL84c7po7ce",
      jednoZ: [["varianta", "produkt"]],
      popis: "Co je v balíčku. Buď pevná Varianta (konkrétní jehlice), nebo Produkt, pak si zákazník vybere odstín. Pro tři odstíny stejné příze založte tři řádky.",
      pole: [
        { klic: "oznaceni", nazev: "Označení", typ: "text", airtable: "fldWXEMStAeQhSz5Y", povinne: true, popis: "Popisek řádku pro přehled v Airtable (web ho nepoužívá)." },
        { klic: "balicek", nazev: "Balíček", typ: "odkaz", airtable: "fldJKeM5gnJdmjcxw", tabulka: "balicky", jeden: true, povinne: true, popis: "Do kterého balíčku položka patří." },
        { klic: "varianta", nazev: "Varianta", typ: "odkaz", airtable: "fldNTC1UB2tQkLh3O", tabulka: "varianty", jeden: true, popis: "Pevná položka: přesně tahle varianta. Vyplňte buď Variantu, nebo Produkt." },
        { klic: "produkt", nazev: "Produkt (výběr odstínu)", typ: "odkaz", airtable: "fldJ125cjIH01i1sD", tabulka: "produkty", jeden: true, popis: "Položka s výběrem: zákazník si vybere odstín z viditelných variant produktu. Vyplňte buď Variantu, nebo Produkt." },
        { klic: "mnozstvi", nazev: "Množství", typ: "cislo", airtable: "fld0u2kN8xkRaQNrQ", desetinnych: 0, povinne: true, popis: "Kolik kusů v jednom balíčku." },
        { klic: "poznamka", nazev: "Poznámka", typ: "text", airtable: "fldeSRA98LGSSkJlg", popis: "Krátký popisek na stránce balíčku (např. na tělo svetru)." },
        { klic: "poradi", nazev: "Pořadí", typ: "cislo", airtable: "fldSMn0yKruyn4hg2", desetinnych: 0, popis: "Menší číslo = dřív. Prázdné jde na konec." },
        { klic: "ukazka", nazev: "Ukázková data", typ: "zaskrtavaci", airtable: "fldBXgorOZKXkDHSS", popis: "Zaškrtnuté = záznam z ukázkových dat (scripts/airtable-nahrat-ukazku.mjs). Před spuštěním webu je smažte; v produkci je web stejně nezobrazí." },
        { klic: "vytvoreno", nazev: "Vytvořeno", typ: "vytvoreno", airtable: "fldd6NDdZ6U5R2UIo", popis: "Kdy záznam vznikl. Vyplňuje Airtable sám." },
        { klic: "zmeneno", nazev: "Poslední změna", typ: "zmeneno", airtable: "flddrKBNY5Z2WQ2KI", popis: "Kdy se záznam naposledy změnil. Vyplňuje Airtable sám." },
      ],
    },
  ],
});
