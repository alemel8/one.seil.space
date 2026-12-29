// Přijaté poptávky (Účetnictví → Poptávky → Přijaté poptávky): seznam, ruční
// založení, detail s úpravami, přílohy, vazba na kontakt v CRM, založení
// vydané nabídky a smazání. Nabídky (řádky, odeslání, schválení zákazníkem
// a objednávka) mají vlastní sekci, src/routes/vydane-nabidky.js.
//
// Jádro (stavy, založení, dotazy seznamu a detailu) je v src/poptavky.js:
// sdílí ho API e-shopů i veřejný formulář statických stránek. Tady je jen
// to, co patří k obrazovkám administrace.
//
// Právo na sekci hlídá strážce matice podle cesty (ucetnictvi.poptavky).
// Které poptávky kdo vidí, hlídá tenhle plugin: seznam jen s rozsahem
// uživatele (rozsahPoptavek v src/poptavky.js) a každá routa s :id přes
// preHandler níž, poptávku mimo rozsah ohlásí jako nenalezenou. Navíc:
// hledání kontaktu v CRM (jména a e-maily kontaktů ukáže jen tomu, kdo smí
// do CRM) a založení nabídky (jen s právem Vydané nabídky).
//
// Karta Pletařky (etapa 2, jen e-shop s výrobními kroky) má routy pod
// /ucetnictvi/poptavky/:id/pletarky/…, takže na ně platí tentýž strážce
// i preHandler viditelnosti. Jádro je v src/pletarky-rozeslani.js
// (rozeslání, Poslat znovu), src/pletarky-zakazky.js (odpověď za
// pletařku, výběr), src/pletarky-vraceni.js (vrácení, výměna a návrat
// zakázky), src/pletarky-smlouva.js (platnost nabídky, jiná cena nebo termín),
// src/pletarky-postup.js (co teď, závazné potvrzení), src/pletarky-kus.js (hotový
// kus a balík zákazníkovi), src/pletarky-otazky.js (dotazy pletařek a odpovědi
// na ně) a src/pletarky-archiv.js (co z odpovědí zůstane po smazání poptávky); tady
// jsou jen formuláře, hlášky a data karty. Dotazy mají i routy
// /ucetnictvi/poptavky/:id/otazky/:qid/…, :qid je veřejné id dotazu. Co obsluha
// do karty napsala, neúspěch nezahodí: POST vykreslí detail znovu
// (vykresliDetail) se stavem 422, přesměruje jen po úspěchu. Výsledek podání
// balíku nese adresa jako kód (?balik=), text skládá hlaskaBaliku().

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getDb } from '../db.js';
import { addAttachment, removeAttachment, deleteAttachment, markMissingFiles } from '../attachments.js';
import { rezimUprav } from '../upravy.js';
import { brandReplyTo } from '../brand.js';
import { jazykNabidky } from '../email.js';
import { ceskeDatum, jenDatum, prazskeDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { jeVerejneId } from '../verejne-id.js';
import { zalozka } from '../zalozky.js';
import { sVzhledem } from '../eshop-vzhled.js';
import { escapujLike } from '../hledani.js';
import { jeOmezeny, vidiEshop } from '../rozsah-eshopu.js';
import {
  STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, KATEGORIE_PRILOH_POPTAVKY, KATEGORIE_FOTEK_KUSU, LIMITY,
  stavyProEshop, jeStav, popisStavu, normalizujPoptavku, zalozPoptavku, zapisUdalost, pushNovaPoptavka,
  poctyZalozek, poptavkyPrehled, poptavkySDotazem, souhrnyEshopu, poptavkaDetail, soucetRadku, kontaktPodleEmailu,
  radek, typSouboru,
  vidiVsechnyPoptavky, vidiPoptavkyBezOmezeni, rozsahPoptavek, poptavkaViditelna, lideProPoptavky, jmenoVyrizujiciho,
} from '../poptavky.js';
import {
  CESTA_NABIDEK, PREKAZKY_ZALOZENI, maNabidkuPostaru, nabidkyPoptavky, odesilaSe, prekazkaZalozeni, smiNabidky,
  vetyKPletarkam, zalozNabidku,
} from '../nabidky.js';
import { retezDokladu } from '../navazane-doklady.js';
import { hlaskaBaliku, kodProAdresu } from '../balik-po-zaplaceni.js';
import { podaciStitek } from '../packeta.js';
import { formatPsc } from '../ares.js';
import {
  CHYBY_ODPOVEDI, DUVODY_ZAKAZEK, ciselneId, maOtevreneOsloveni, odpovedZFormulare, poDokonceniPoptavky, poZruseniPoptavky,
  vybratPletarku, zapsatOdpoved, zrusitOsloveni,
} from '../pletarky-zakazky.js';
import {
  DUVODY_ROZESLANI, STARI_DNI, STAVY_OSLOVENI, kandidati, osloveniPoptavky, poslatZnovu, rozeslaniPoptavky, rozeslatNaPozadi,
  zamkniPoptavku, znackaProPletarky,
} from '../pletarky-rozeslani.js';
import {
  FOTKY_KUSU, MAX_PRIZE, PRED_POSLANIM, balikNeseKus, cisloKusu, dalsiKrok, nactiZakazky, poslatCisloZnovu, potvrditRucne,
} from '../pletarky-postup.js';
import {
  MAX_DOPLNIT, oznamitUpleteno, poslatZakaznikovi, prekazkaPoslani, pridatFotkuKusu, smazatFotkuKusu, vratitKDoplneni, zapsatCisloZasilky,
  zapomenCislo, zapsatPredani, zapsatObaDny, zapsatPrevzeti, zapsatPrizi, zmenitVydejniMisto,
} from '../pletarky-kus.js';
import { PREKAZKY_VYBERU, prizeJeZpatky, vratitVyber, vratitZakazku, vymenitPletarku } from '../pletarky-vraceni.js';
import { prodlouzitNabidku, zapsatDohodu } from '../pletarky-smlouva.js';
import { archivujPoptavku, smlouvaPoptavkyDo } from '../pletarky-archiv.js';
import { maNevyrizenouOdmenu } from '../pletarky-odmeny.js';
import { zivnostiOslovenych } from '../pletarky-zivnost.js';
import { zakazkaNaKarte, znackyPoptavek } from '../pletarky-karta.js';
import {
  CHYBY_OTAZEK, DUVODY_OTAZEK, MAX_ODPOVED, MAX_OTAZKA, kartaOtazek, maEmail, odpovedetNaOtazku, zapsatOtazku,
  zeptatSeZakaznika,
} from '../pletarky-otazky.js';
import { TYPY_PREDLOHY } from '../pletarky-zadani.js';
import { souborFotky, ukazkyPletarek } from '../pletarky-reference.js';
import { posliSoubor } from './documents.js';

export const CESTA = '/ucetnictvi/poptavky';

/** Jazyky poptávky (texty nabídky). Jiný jazyk z API zůstane vybraný, pole.ejs ho drží. */
export const JAZYKY = [['cs', 'Čeština'], ['en', 'Angličtina']];

/** Poptávka bez e-shopu: značka SEIL se stejným vzhledem jako e-shop bez loga. */
const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });

const MAX_TEXT = 10_000;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  kontakt: 'Vyplňte e-mail nebo telefon, jinak zákazníkovi nejde odpovědět.',
  jmeno: 'Vyplňte jméno nebo firmu zákazníka.',
  email: 'E-mail nemá platný tvar.',
  ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí).',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  datum: 'Datum musí být skutečný kalendářní den.',
  budoucnost: 'Poptávka nemůže být přijatá v budoucnosti.',
  smazatPo: 'Vyplňte, do kdy se má poptávka smazat. Bez data by nikdy nepřišla na řadu.',
  eshop: 'Vybraný e-shop už neexistuje.',
  eshopCizi: 'Poptávku jde dát jen do systému, ke kterému jste přiřazení, nebo do SEIL bez e-shopu.',
  stav: 'Neznámý stav poptávky.',
  vyrizuje: 'Vybraný člověk poptávky vyřizovat nemůže: není aktivní nebo nemá přístup k Přijatým poptávkám.',
  eshopNabidka: 'E-shop poptávky jde změnit jen bez odeslané nebo schválené nabídky: zákazník dostal nabídku za dosavadní e-shop.',
  stavJinak: 'Stav poptávky se mezitím změnil, proto se nic neuložilo. Podívejte se, jaký je teď, a uložte změny znovu.',
  soubor: 'Vyberte aspoň jeden soubor.',
  kontaktCrm: 'Vybraný kontakt v CRM už neexistuje.',
  // Stará karta Nabídka a Objednávka (formulář otevřený přes nasazení): nic se nezapsalo.
  presunuto: 'Nabídky se teď dělají ve Vydaných nabídkách. Nic se neuložilo: vytvořte nabídku tlačítkem v kartě Navázané doklady.',
  // Založení nabídky: překážky z src/nabidky.js.
  ...Object.fromEntries(Object.entries(PREKAZKY_ZALOZENI).map(([kod, text]) => [`nabidka-${kod}`, text])),
  // Karta Pletařky: rozeslání a Poslat znovu (src/pletarky-rozeslani.js), výběr
  // a odpověď (src/pletarky-zakazky.js), chyby formuláře odpovědi podle pole.
  ...Object.fromEntries(Object.entries(DUVODY_ROZESLANI).map(([kod, text]) => [`pletarky-${kod}`, text])),
  ...Object.fromEntries(Object.entries(DUVODY_ZAKAZEK).map(([kod, text]) => [`pletarky-zakazka-${kod}`, text])),
  ...Object.fromEntries(Object.entries(CHYBY_ODPOVEDI).map(([kod, text]) => [`pletarky-odpoved-${kod}`, text])),
  'pletarky-nikdo': 'Není komu rozesílat: pletařky, které spolupracují a mají potvrzený e-mail, poptávku už dostaly.',
  'pletarky-znovu-chyba': 'E-mail pletařce znovu neodešel, důvod je u pletařky. Zkuste to později, nebo jí napište sami.',
  'pletarky-vyber-email': 'Pletařka je vybraná, ale některé e-maily pletařkám neodešly (počet je v historii). Napište jim sami.',
  'pletarky-nespolupracuje': 'Pletařka už nespolupracuje nebo zrušila registraci, odpověď ani výběr se jí nezapisují.',
  // Vybrat ze staré karty: pletařka mezitím odpověď změnila.
  'pletarky-zakazka-zmenena': DUVODY_OTAZEK.zmenena,
  // Vrácení, výměna a návrat zakázky (src/pletarky-vraceni.js).
  ...Object.fromEntries(Object.entries(PREKAZKY_VYBERU).map(([kod, text]) => [`pletarky-vraceni-${kod}`, text])),
  'pletarky-vraceni-email': 'Uloženo, ale některé e-maily pletařkám neodešly (počet je v historii). Napište jim sami.',
  // Tlačítko ze staré karty: zakázka už je jinde.
  'pletarky-zmenila-se': 'Zakázka se mezitím změnila a nic se nezapsalo. Podívejte se, co je s ní teď.',
  'pletarky-termin-uplynul': 'Termín pletařky už uběhl. Domluvte nový a zapište ho.',
  'pletarky-predano': 'Kus už má dopravce. Cenu ani termín teď nejde změnit.',
  'pletarky-zmena-email': 'Nová cena a termín jsou zapsané, ale e-mail pletařce neodešel. Napište jí prosím sami.',
  // Hotový kus (src/pletarky-kus.js), když pletařka píše e-mailem.
  'pletarky-den': 'Den se nezapsal. Může být nejdřív ten, kdy pletařka zakázku dostala, a nejpozději dnešek.',
  'pletarky-poradi-dnu': 'Zákazník nemohl kus převzít dřív, než ho pletařka předala. Zkontrolujte oba dny.',
  'pletarky-fotky-chybi': 'Upleteno se nezapsalo. Přidejte aspoň jednu fotku hotového kusu.',
  'pletarky-fotky-nejde': 'Upleteno se nezapsalo, některou fotku nejde uložit, může být poškozená. Fotky, které vidíte dole u Hotového kusu, uložené jsou. Tu, která chybí, uložte znovu jako JPG, velkou zmenšete, a nahrajte ji.',
  'pletarky-fotky-velke': 'Upleteno se nezapsalo a žádná fotka se neuložila. Některá je moc velká, nejvýš může mít 20 MB.',
  'pletarky-fotky-plno': `Upleteno se nezapsalo, fotek je moc. K zakázce patří nejvýš ${FOTKY_KUSU.kus.nejvic} fotek hotového kusu a ${FOTKY_KUSU.stitek.nejvic} fotky štítku.`,
  'pletarky-fotky-nedostupne': 'Upleteno se nezapsalo, fotky teď nejde uložit. Zkuste to za chvíli.',
  'pletarky-doplnit-email': 'Kus je vrácený k doplnění, ale e-mail pletařce neodešel. Napište jí prosím sami.',
  // Balík zákazníkovi (src/pletarky-kus.js) a číslo zásilky pro pletařku.
  'pletarky-balik-probiha': 'Balík se právě podává, nic se nezměnilo. Zkuste to za pár minut.',
  'pletarky-misto-neplatne': 'Výdejní místo se nezměnilo. Vyberte ho na mapě.',
  'pletarky-cislo-bezi': 'Číslo zásilky se pletařce právě posílá, chvíli počkejte.',
  'pletarky-cislo-email': 'E-mail s číslem zásilky pletařce neodešel. Zkuste to za chvíli, nebo jí číslo napište sami.',
  // Odpověď na dotaz se uložila, ale e-mail té, která se ptala, neodešel (src/pletarky-otazky.js).
  'pletarky-dotaz-email': 'Odpověď je uložená, ale e-mail pletařce neodešel. Napište jí prosím sami.',
  'pletarky-dotaz-email-vsem': 'Odpověď je uložená, ale e-mail pletařce neodešel. Napište jí prosím sami. Ostatním e-maily odcházejí.',
};

/** ID odeslání formuláře Zapsat dotaz neplatí nebo už ho má jiný dotaz: karta dá formuláři nové, text zůstane. */
const DOTAZ_ZNOVU = {
  neplatne: 'Formulář vypršel, odešlete ho prosím znovu.',
  obsazeno: 'Tenhle formulář už jeden dotaz zapsal. Jestli váš v kartě chybí, odešlete ho znovu.',
};

/** Proč neprošlo závazné potvrzení poslané z karty (potvrditRucne v src/pletarky-postup.js). */
const CHYBY_POTVRZENI = {
  bezi: PREKAZKY_VYBERU.bezi,
  uzavrena: PREKAZKY_VYBERU.uzavrena,
  stav: PREKAZKY_VYBERU['bez-vyberu'],
  dobirka: 'Zákazník platí dobírkou. Zaškrtněte to, ať je jasné, že o tom víte.',
  termin: 'Pletařka by musela kus předat dřív, než k ní dorazí příze. Zapište dřívější den příze, nebo domluvte nový termín.',
  'termin-tesny': 'Od příze do termínu zbývá méně než 7 dnů. Zeptejte se pletařky a zaškrtněte, že termín potvrdila.',
  prize: 'Napište, jakou přízi pletařka dostane.',
  dlouhe: `Text o přízi může mít nejvýš ${MAX_PRIZE.toLocaleString('cs-CZ')} znaků.`,
  neplatne: 'Text o přízi obsahuje znaky, které nejde uložit.',
  prizeDo: 'Vyberte den, kdy příze dorazí: nejdřív dnes, nejpozději za 10 dnů.',
  kontakt: DUVODY_OTAZEK.kontakt,
};

/** Proč se kus nevrátil k doplnění (vratitKDoplneni v src/pletarky-kus.js). */
const CHYBY_DOPLNENI = {
  povinne: 'Napište, co má pletařka doplnit.',
  dlouhe: `Text může mít nejvýš ${MAX_DOPLNIT.toLocaleString('cs-CZ')} znaků.`,
  neplatne: 'Text obsahuje znaky, které nejde uložit.',
  probiha: CHYBY['pletarky-balik-probiha'],
  'zmenila-se': CHYBY['pletarky-zmenila-se'],
};

/** Proč se nezapsalo číslo zásilky z karty (zapsatCisloZasilky v src/pletarky-kus.js). */
const CHYBY_CISLA = {
  neplatne: 'Tohle není číslo zásilky ze Zásilkovny. Vypadá třeba takhle: Z 123 456 7890.',
  neplati: 'Zásilka s tímhle číslem už neplatí. Zapište číslo nové.',
  obsazene: 'Tohle číslo už má jiná zásilka. Zkontrolujte ho.',
  probiha: CHYBY['pletarky-balik-probiha'],
  'zmenila-se': CHYBY['pletarky-zmenila-se'],
};

/**
 * Hláška, ke které stránka skočí na kartu (Navázané doklady, Pletařky), se
 * ukáže v té kartě, ne nahoře: nahoře by ji po skoku nikdo neviděl.
 */
function kartaHlasky(query) {
  const kod = parametr(query.error) || parametr(query.saved);
  if (kod.startsWith('nabidka-') || kod === 'presunuto') return 'navazane';
  if (kod.startsWith('pletarky-') || parametr(query.balik)) return 'pletarky';
  return null;
}

// Pořadí, ve kterém se chyby z normalizujPoptavku() hlásí (ukáže se jedna).
const PORADI_CHYB = ['jmeno', 'kontakt', 'email', 'ico', 'dlouhe'];

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  'bez-stavu': 'Uloženo, jen stav poptávky zůstal, jak byl.',
  zalozeno: 'Poptávka založena',
  prilohy: 'Přílohy nahrány',
  priloha: 'Příloha smazána',
  kontakt: 'Kontakt v CRM změněn',
  'pletarky-rozesila': 'Rozesílání pletařkám běží na pozadí. Výsledek uvidíte tady, až stránku obnovíte.',
  'pletarky-vyber': 'Pletařka vybrána, e-maily pletařkám odešly.',
  'pletarky-vyber-predloha': 'Pletařka vybrána, e-maily odešly. Předlohu ale nešlo přiložit celou, pošlete ji vybrané pletařce sami.',
  'pletarky-odpoved': 'Odpověď pletařky zapsána',
  'pletarky-odpoved-stejna': 'Odpověď je stejná jako uložená, nic se nezměnilo',
  'pletarky-znovu': 'E-mail pletařce odeslán znovu',
  'pletarky-vraceno': 'Výběr je vrácený. Teď můžete vybrat jinou pletařku.',
  'pletarky-vymeneno': 'Pletařka je vyměněná. Teď vyberte jinou.',
  'pletarky-navrat': 'Zakázka je zpátky u stejné pletařky a závazné potvrzení platí dál.',
  'pletarky-navrat-nabidka': 'Nabídka pletařky je zase otevřená. Teď ji znovu vyberte.',
  'pletarky-prize-zpet': 'Zapsáno, příze je zpátky.',
  'pletarky-plati-dal': 'Zapsáno, nabídka platí dalších 30 dnů.',
  'pletarky-plati-dal-stejna': 'Nabídka už je prodloužená, nic se nezměnilo.',
  'pletarky-dohoda': 'Nová cena a termín jsou zapsané.',
  'pletarky-dohoda-email': 'Nová cena a termín jsou zapsané a pletařce odešel e-mail.',
  'pletarky-dohoda-stejna': 'Cena i termín jsou stejné jako uložené, nic se nezměnilo.',
  'pletarky-potvrzeni': 'Závazné potvrzení odešlo.',
  'pletarky-potvrzeni-znovu': 'Závazné potvrzení odešlo znovu.',
  'pletarky-potvrzeni-stejne': 'Závazné potvrzení už mezitím odešlo, podruhé se nic neposlalo.',
  'pletarky-prize-odeslana': 'Zapsáno, příze je odeslaná.',
  'pletarky-zruseno': 'Poptávka je zrušená.',
  'pletarky-hotova': 'Zakázka je hotová.',
  // Hotový kus (src/pletarky-kus.js).
  'pletarky-den': 'Den je zapsaný.',
  'pletarky-dny': 'Oba dny jsou zapsané.',
  'pletarky-den-zruseny': 'Zapsaný den je smazaný.',
  'pletarky-den-stejny': 'Den je stejný jako uložený, nic se nezměnilo.',
  'pletarky-upleteno': 'Zapsáno, pletařka má upleteno.',
  'pletarky-upleteno-stejne': 'Upleteno už zapsané je, nic se nezměnilo.',
  'pletarky-fotka': 'Fotka je smazaná.',
  'pletarky-doplnit': 'Kus je vrácený k doplnění a pletařce odešel e-mail.',
  'pletarky-doplnit-stejne': 'Kus už je vrácený k doplnění se stejným textem, e-mail se znovu neposlal. Jestli ho pletařka nedostala, napište jí sami.',
  'pletarky-cislo': 'Číslo zásilky je zapsané.',
  'pletarky-cislo-stejne': 'Tohle číslo už zapsané je, nic se nezměnilo.',
  'pletarky-cislo-poslano': 'E-mail s číslem zásilky pletařce odešel.',
  'pletarky-misto': 'Výdejní místo je změněné.',
  'pletarky-misto-stejne': 'Výdejní místo je stejné jako uložené, nic se nezměnilo.',
  // Dotazy pletařek (src/pletarky-otazky.js). „-stejna“ = druhé odeslání téhož (dvojklik).
  'pletarky-dotaz': 'Dotaz zapsán.',
  'pletarky-dotaz-odpoved': 'Odpověď je uložená a e-mail odešel.',
  'pletarky-dotaz-odpoved-vsem': 'Odpověď je uložená, e-maily odcházejí.',
  'pletarky-dotaz-odpoved-stejna': 'Odpověď už je uložená, podruhé se nic neposlalo.',
  'pletarky-dotaz-zakaznikovi': 'Dotaz odešel zákazníkovi. Odpověď přijde do schránky obchodu, potom ji předejte pletařce.',
};

const PROC_NELZE_SMAZAT = {
  __proto__: null,
  objednavka: 'Z poptávky vznikla objednávka a poptávka se teď řídí jí.',
  nabidkaSchvalena: 'Zákazník schválil nabídku k této poptávce a poptávka se teď řídí jí.',
  nabidkaOdeslana: 'Poptávka má odeslanou nabídku. Nejdřív ji uzavřete: zrušte ji, nebo zapište, že ji zákazník odmítl.',
  nabidkaOdesilaSe: 'Nabídka k poptávce se právě odesílá zákazníkovi. Zkuste to za chvíli.',
  odmena: 'K poptávce patří nevyřízená odměna pletařce. Nejdřív ji vyřiďte v Účetnictví → Odměny pletařkám.',
  pletarky: 'Poptávka byla rozeslána pletařkám a některá z nich na ni čeká nebo ji plete. Nejdřív ji zrušte (stav Zrušená), pletařky dostanou zprávu.',
};

/**
 * Věta k překážce smazání, nebo null, když taková není. `smlouvaDo` = do kdy
 * držíme smlouvu s pletařkou (smlouvaPoptavkyDo()), bez něj smlouva nebrání.
 */
const procNelzeSmazat = (kod, smlouvaDo) => (kod === 'smlouva'
  ? smlouvaDo && `K poptávce patří smlouva s pletařkou, držíme ji do ${ceskeDatum(smlouvaDo)}.`
  : PROC_NELZE_SMAZAT[kod] ?? null);

/**
 * Proč poptávku nejde smazat (kód pro procNelzeSmazat()), nebo null. Schválená
 * nabídka bez e-shopu je jediný záznam dohodnuté ceny pro ruční fakturu,
 * kaskáda by ji smazala; odeslanou má zákazník v poště. smlouvaDo
 * (smlouvaPoptavkyDo v src/pletarky-archiv.js): k poptávce patří smlouva
 * s pletařkou, na zrušení poptávky nezáleží. odmena (maNevyrizenouOdmenu
 * v src/pletarky-odmeny.js): pletařka za ni ještě nedostala zaplaceno. Před
 * otevreneOsloveni (maOtevreneOsloveni v src/pletarky-zakazky.js: pletařka na
 * poptávku čeká nebo ji plete), které radí poptávku zrušit: zakázka, ze které
 * je kus předaný, se neruší.
 */
export function prekazkaSmazani(p, nabidky = [], { otevreneOsloveni = false, smlouvaDo = null, odmena = false } = {}) {
  if (p.shop_order_id) return 'objednavka';
  if (nabidky.some(n => n.stav === 'schvalena')) return 'nabidkaSchvalena';
  if (smlouvaDo) return 'smlouva';
  if (odmena) return 'odmena';
  if (nabidky.some(n => n.stav === 'odeslana')) return 'nabidkaOdeslana';
  if (nabidky.some(n => odesilaSe(n))) return 'nabidkaOdesilaSe';
  if (otevreneOsloveni) return 'pletarky';
  return null;
}

/** Poptávka se schválenou nabídkou se řídí jí jako objednávkou: bez lhůty mazání. */
export function ridiSeNabidkou(p, nabidky = []) {
  return Boolean(p.shop_order_id) || nabidky.some(n => n.stav === 'schvalena');
}

/** Kód první chyby z normalizujPoptavku(), nebo null. */
function prvniChyba(chyby) {
  const kody = Object.values(chyby);
  return PORADI_CHYB.find(k => kody.includes(k)) ?? kody[0] ?? null;
}

/** Víceřádkový text formuláře: \r\n → \n, bez trim() (Uložit beze změny ho nesmí přepsat). */
function viceradkovy(hodnota) {
  return String(Array.isArray(hodnota) ? hodnota[0] : (hodnota ?? '')).replace(/\r\n?/g, '\n');
}

/**
 * E-shop jde změnit jen u poptávky zapsané ručně nebo bez e-shopu a jen
 * dokud z ní nevznikla objednávka (ta patří e-shopu poptávky) a nemá
 * odeslanou nebo schválenou nabídku (zákazník ji dostal za dosavadní e-shop).
 * Rozpracované nabídky jdou s poptávkou, e-shop berou vždy z ní.
 */
export function eshopLzeMenit(p, nabidky = []) {
  return !p.shop_order_id && (p.zdroj === 'rucne' || p.shop_id === null)
    && !nabidky.some(n => n.stav === 'odeslana' || n.stav === 'schvalena' || odesilaSe(n));
}

/** Vyřizuje odměny pletařkám? Bez toho karta ani seznam neukážou, kolik a do kdy se platí. */
const vyrizujeOdmeny = (user) => user.can('ucetnictvi.odmeny-pletarek');

export default async function poptavkyRoutes(fastify) {
  const sql = getDb();

  /**
   * Všechny e-shopy se vzhledem a s tím, jestli poptávky přijímají, jestli
   * má uživatel nějakou z nich vidět (ma_poptavky jen v jeho rozsahu) a kdo
   * je k systému přiřazený (vyrizuje_systemu).
   */
  async function vsechnyEshopy(user) {
    const radky = await sql`
      SELECT s.id, s.slug, s.name, s.url, s.active, s.logo_mark_url, s.color_primary,
             (sp.shop_id IS NOT NULL) AS ma_nastaveni, sp.vyrizuje AS vyrizuje_systemu,
             EXISTS (SELECT 1 FROM poptavky p WHERE p.shop_id = s.id AND ${rozsahPoptavek(sql, user)}) AS ma_poptavky
        FROM shops s LEFT JOIN shop_poptavky sp ON sp.shop_id = s.id
       ORDER BY s.id
    `;
    return radky.map(sVzhledem);
  }

  /**
   * Do kterých systémů smí uživatel poptávku zapsat nebo přesunout: všechny,
   * nebo ty svoje; omezený na e-shopy (src/rozsah-eshopu.js) jen v rozsahu.
   */
  const eshopyUzivatele = (user, vsechny) =>
    (vidiVsechnyPoptavky(user) ? vsechny : vsechny.filter(e => e.vyrizuje_systemu === user.id))
      .filter(e => vidiEshop(user, e.id));

  /** Systémy, kam smí zapsat nebo přesunout; null = všechny. Omezený vždy seznam. */
  const povoleneSystemy = async (user) => (vidiVsechnyPoptavky(user) && !jeOmezeny(user) ? null
    : eshopyUzivatele(user, await vsechnyEshopy(user)).map(e => e.id));

  // Kdo může poptávku vyřizovat (src/poptavky.js, stejný výběr jako člověk systému v nastavení e-shopu).
  const lideKVyberu = (vyrizujeId = null) => lideProPoptavky(sql, vyrizujeId);

  async function nactiFormular(request) {
    if (!request.isMultipart()) return { fields: request.body || {}, soubory: [] };
    const fields = {};
    const soubory = [];
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buf = await part.toBuffer();
          if (buf.length) {
            soubory.push({ pole: part.fieldname, buf, mime: typSouboru(buf) || part.mimetype || 'application/octet-stream', originalName: part.filename });
          }
        } else if (!(part.fieldname in fields)) {
          fields[part.fieldname] = part.value;
        }
      }
    } catch (err) {
      // Nedočtený zbytek formuláře zahodit: jinak spojení zůstane ucpané a další stránka se po něm přes minutu neotevře.
      request.raw.unpipe();
      request.raw.resume();
      throw err;
    }
    return { fields, soubory };
  }

  /**
   * E-shop z formuláře: '' = bez e-shopu (SEIL). `povolene` jsou id systémů,
   * do kterých smí uživatel poptávku dát (null = všechny). Vrací { shopId }
   * nebo { chyba }.
   */
  async function eshopZFormulare(hodnota, povolene = null, { bezEshopu = true } = {}) {
    const v = parametr(hodnota);
    // Omezený na e-shopy poptávku bez e-shopu nezapíše: neviděl by ji.
    if (!v) return bezEshopu ? { shopId: null } : { chyba: 'eshop' };
    if (!/^\d{1,9}$/.test(v)) return { chyba: 'eshop' };
    const [s] = await sql`SELECT id, name FROM shops WHERE id = ${Number(v)}`;
    if (!s) return { chyba: 'eshop' };
    if (povolene && !povolene.includes(s.id)) return { chyba: 'eshopCizi' };
    return { shopId: s.id, nazev: s.name };
  }

  // Poptávka mimo rozsah uživatele (cizí systém, vyřizuje ji někdo jiný) je
  // pro něj nenalezená, u každé routy s :id včetně akcí (uložit, nabídka,
  // objednávka, přílohy, smazat). Kdo vidí všechny systémy, dotaz nedělá.
  fastify.addHook('preHandler', async (request, reply) => {
    const id = request.params?.id;
    if (id === undefined || vidiPoptavkyBezOmezeni(request.user)) return;
    if (!(await poptavkaViditelna(sql, request.user, id))) {
      return reply.code(404).send('Poptávka nenalezena');
    }
  });

  async function ulozPrilohy(request, id, soubory, kategorie) {
    let ulozeno = 0;
    for (const s of soubory) {
      try {
        await addAttachment(sql, 'poptavka', id, {
          ...s, category: kategorie,
          // Náhodná část jména: osobní fotka zákazníka se nesmí dát uhodnout,
          // i když ji vydává jen /doklady/priloha s kontrolou práva.
          baseName: `poptavka-${randomBytes(8).toString('hex')}`,
          uploadedBy: request.user.id, archive: false, log: request.log,
        });
        ulozeno++;
      } catch (err) {
        request.log.error({ err, poptavka: id }, 'přílohu poptávky se nepodařilo uložit');
      }
    }
    return ulozeno;
  }

  async function hledejKontakty(q) {
    const vzor = `%${escapujLike(q)}%`;
    return sql`
      SELECT c.id, c.first_name, c.last_name, c.email, c.phone, f.name AS firma
        FROM crm_contacts c LEFT JOIN crm_companies f ON f.id = c.company_id
       WHERE c.first_name ILIKE ${vzor} OR c.last_name ILIKE ${vzor}
          OR (c.first_name || ' ' || c.last_name) ILIKE ${vzor}
          OR c.email ILIKE ${vzor} OR c.phone ILIKE ${vzor} OR f.name ILIKE ${vzor}
       ORDER BY c.last_name, c.first_name, c.id
       LIMIT 20
    `;
  }

  const adresa = (id, dotaz = '') => `${CESTA}/${encodeURIComponent(id)}${dotaz ? '?' + dotaz : ''}`;
  const naKartuPletarek = (id, dotaz) => adresa(id, dotaz) + '#pletarky';

  /**
   * Data karty Pletařky (jen e-shop s výrobními kroky): řádek rozeslání, kolik
   * pletařek by tlačítko Rozeslat oslovilo, proč by e-maily neodešly (značka
   * e-shopu), jestli je zapnutá automatika a předloha poptávky. Kolik souborů
   * předlohy pletařka automaticky nedostane, se odhaduje podle typu: posílají
   * se jen obrázky JPEG, PNG a WebP (src/pletarky-zadani.js). K tomu dotazy
   * pletařek a společná upřesnění (kartaOtazek), kam odejde dotaz
   * zákazníkovi: jeho adresa, když je platná, a schránka obchodu s kopií,
   * a zakázka vybrané, balík zákazníkovi i to, co jde s ostatními
   * (zakazkaNaKarte, `balik` = kód výsledku podání z adresy, `smiOdmeny` = kdo
   * se dívá, vyřizuje odměny pletařkám).
   */
  async function kartaPletarek(p, soubory, osloveni, { balik, smiOdmeny }) {
    const [rozeslani, kandidatu, znacka, [nastaveni], dotazy] = await Promise.all([
      rozeslaniPoptavky(sql, p.id),
      kandidati(sql, p.id, { vcetneZrusenych: true }),
      znackaProPletarky(p.shop_id),
      sql`SELECT pletarky_automaticky, zakazek_bez_ico FROM shop_poptavky WHERE shop_id = ${p.shop_id}`,
      kartaOtazek(sql, p.id),
    ]);
    const predlohy = soubory.filter(f => f.category === 'predloha');
    return {
      rozeslani,
      zakazka: await zakazkaNaKarte(sql, { poptavkaId: p.id, osloveni, limitBezIco: nastaveni?.zakazek_bez_ico, balik, smiOdmeny }),
      MAX_PRIZE, MAX_DOPLNIT,
      // Tlačítko Rozeslat pletařkám osloví i ty, jejichž oslovení je zrušené (poptávka vrácená do práce).
      kandidatu: kandidatu.length,
      kandidatuZrusenych: kandidatu.filter(k => k.znovu).length,
      znackaPletarek: znacka.duvod ? { chybi: znacka.chybi || [] } : null,
      automatikaPletarek: Boolean(nastaveni?.pletarky_automaticky),
      // rucne = automaticky nepůjde (jiný typ nebo soubor chybí na disku), chybi = z toho chybí na disku.
      predlohaPletarek: {
        pocet: predlohy.length,
        rucne: predlohy.filter(f => f.missing || !TYPY_PREDLOHY[f.mime]).length,
        chybi: predlohy.filter(f => f.missing).length,
      },
      dotazy,
      dotazZakaznikovi: {
        email: maEmail(p.email) ? p.email.trim() : '',
        kopie: znacka.brand ? brandReplyTo(znacka.brand) : '',
        anglicky: jazykNabidky(p.jazyk) === 'en',
      },
      // ID odeslání formuláře Zapsat dotaz: dvojklik zapíše dotaz jednou.
      externiIdDotazu: randomUUID(),
      LIMITY_DOTAZU: { otazka: MAX_OTAZKA, odpoved: MAX_ODPOVED },
    };
  }

  /**
   * Jména pletařek k událostem historie: událost nese jen id (detail.pletarka_ids),
   * jméno se doplní při vykreslení. Vrací { id: jméno }; smazaný profil
   * (záznam po odvolání i smazaný řádek) v mapě není a šablona napíše
   * „pletařka zrušila registraci“.
   */
  async function jmenaPletarek(udalosti) {
    const ids = [...new Set(udalosti
      .filter(u => u.druh === 'pletarky' && Array.isArray(u.detail?.pletarka_ids))
      .flatMap(u => u.detail.pletarka_ids.map(String)))];
    if (!ids.length) return {};
    const radky = await sql`
      SELECT p.id,
             NULLIF(TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')), '') AS jmeno
        FROM pletarky p
        LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
        LEFT JOIN crm_contacts c       ON c.id = p.contact_id
       WHERE p.id = ANY(${ids}) AND p.profil_smazan_at IS NULL
    `;
    return Object.fromEntries(radky.map(r => [r.id, r.jmeno || '(bez jména)']));
  }

  // ── Seznam ───────────────────────────────────────────────────
  fastify.get('/ucetnictvi/poptavky', async (request, reply) => {
    const user = request.user;
    // Omezený na e-shopy jen e-shopy svého rozsahu (dlaždice, filtr, výběr).
    const vsechny = (await vsechnyEshopy(user)).filter(e => vidiEshop(user, e.id));
    const vseVidi = vidiVsechnyPoptavky(user);
    // Dlaždice: e-shopy, které poptávky mají nebo je přijímají (záložka Poptávky
    // v nastavení e-shopu). Toneráček bez poptávek tu nemá co dělat. Kdo nevidí
    // všechny systémy, má jen svoje a ty, odkud vyřizuje nějakou poptávku.
    const kDlazdicim = vsechny.filter(e => e.ma_poptavky || (vseVidi ? e.ma_nastaveni : e.vyrizuje_systemu === user.id));
    const slug = parametr(request.query.eshop).toLowerCase();
    const shop = slug ? (vseVidi ? vsechny : kDlazdicim).find(e => e.slug === slug) ?? null : null;
    if (slug && !shop) return reply.code(404).send('E-shop nenalezen');

    const zdroj = parametr(request.query.zdroj);
    const filtry = {
      uzivatel: user,
      q: parametr(request.query.q).slice(0, 200),
      shopId: shop?.id ?? null,
      zdroj: ZDROJE_POPTAVEK.some(z => z[0] === zdroj) ? zdroj : '',
      kontakt: parametr(request.query.kontakt).slice(0, 64),
      firma: parametr(request.query.firma).slice(0, 64),
    };
    const tab = zalozka(ZALOZKY_POPTAVEK, parametr(request.query.tab));
    const dnes = prazskeDatum(new Date());

    const pocty = await poctyZalozek(sql, filtry, dnes);
    const strany = strankovani({
      cesta: CESTA, query: request.query, celkem: pocty[tab],
      zachovat: ['q', 'zdroj', 'kontakt', 'firma', 'tab'],
      pevne: shop ? { eshop: shop.slug } : {},
    });
    const [poptavky, sDotazem, souhrny, typy, kontaktFiltr, firmaFiltr] = await Promise.all([
      poptavkyPrehled(sql, filtry, { zalozka: tab, dnes, limit: strany.naStranku, offset: strany.offset }),
      poptavkySDotazem(sql, user),
      souhrnyEshopu(sql, user),
      sql`SELECT DISTINCT p.typ FROM poptavky p WHERE p.typ <> '' AND ${rozsahPoptavek(sql, user)} ORDER BY p.typ LIMIT 50`,
      filtry.kontakt ? sql`SELECT id, first_name, last_name, email FROM crm_contacts WHERE id = ${filtry.kontakt}` : [],
      filtry.firma ? sql`SELECT id, name FROM crm_companies WHERE id = ${filtry.firma}` : [],
    ]);

    const znacky = await znackyPoptavek(sql, poptavky.map(p => p.id), { smiOdmeny: vyrizujeOdmeny(user) });
    const eshopy = shop && !kDlazdicim.includes(shop) ? [...kDlazdicim, shop] : kDlazdicim;

    return reply.view('pages/accounting/poptavky.ejs', {
      pageTitle: 'Přijaté poptávky', currentPath: CESTA,
      user: request.user, poptavky, sDotazem, znacky, total: pocty[tab], strany, filtry, tab, pocty,
      STAVY_POPISKY: STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, JAZYKY,
      shop, eshopy, vsechny, SEIL, souhrny,
      // Nová poptávka: jen systémy, kam ji uživatel smí dát (a SEIL bez e-shopu).
      eshopyKVyberu: eshopyUzivatele(user, vsechny), vseVidi, bezEshopuLze: !jeOmezeny(user),
      eshopPodleId: Object.fromEntries(vsechny.map(e => [e.id, e])),
      kontaktFiltr: kontaktFiltr[0] ?? null, firmaFiltr: firmaFiltr[0] ?? null,
      typy: typy.map(t => t.typ), dnes,
      smazano: request.query.smazano === '1',
      presunuto: request.query.presunuto === '1',
      hlaskaBaliku: request.query.presunuto === '1' ? hlaskaBaliku(parametr(request.query.balik), { misto: 'seznam' }) : null,
      error: CHYBY[request.query.error] || null,
      extraCss: '<link rel="stylesheet" href="/static/css/prehledy.css">',
      extraJs: '<script src="/static/js/prehledy.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // ── Ruční založení ───────────────────────────────────────────
  // Poptávka z telefonu, e-mailu nebo osobně. Kanál jde do údajů poptávky.
  fastify.post('/ucetnictvi/poptavky/vytvorit', async (request, reply) => {
    const { fields, soubory } = await nactiFormular(request);
    const zpet = parametr(fields.zpet).startsWith(CESTA) ? parametr(fields.zpet) : CESTA;
    const chyba = (kod) => reply.redirect(`${zpet}${zpet.includes('?') ? '&' : '?'}error=${kod}`);

    const povolene = await povoleneSystemy(request.user);
    const eshop = await eshopZFormulare(fields.eshop, povolene, { bezEshopu: !jeOmezeny(request.user) });
    if (eshop.chyba) return chyba(eshop.chyba);

    const dnes = prazskeDatum(new Date());
    const den = parametr(fields.prijato) ? jenDatum(parametr(fields.prijato)) : dnes;
    if (!den) return chyba('datum');
    if (den > dnes) return chyba('budoucnost');

    const kanal = KANALY.find(k => k[0] === parametr(fields.kanal));
    const { data, chyby } = normalizujPoptavku({
      jmeno: fields.jmeno, email: fields.email, telefon: fields.telefon,
      firma: fields.firma, ico: fields.ico, typ: fields.typ, zprava: fields.zprava,
      jazyk: fields.jazyk,
      udaje: kanal ? [{ klic: 'kanal', popisek: 'Kanál', hodnota: kanal[1] }] : [],
    });
    const kod = prvniChyba(chyby);
    if (kod) return chyba(kod);

    const vysledek = await zalozPoptavku(sql, {
      ...data, shopId: eshop.shopId, zdroj: 'rucne',
      // Dnešní poptávka dostane čas zápisu, starší poledne svého dne (pořadí v seznamu).
      prijatoAt: den === dnes ? new Date() : new Date(`${den}T12:00:00Z`),
      udalost: kanal ? `Poptávka zapsána ručně (${kanal[1].toLowerCase()})` : 'Poptávka zapsána ručně',
    }, {
      prilohy: soubory.map(s => ({ ...s, category: 'predloha' })),
      // Poptávku systému dostane jeho člověk. SEIL (bez e-shopu): omezený autor ji dostane
      // jako Vyřizuje, jinak by ji hned po zápisu neviděl. Kdo vidí všechny systémy, ji
      // nechá nepřiřazenou: SEIL nemá člověka, takže zůstane nepřiřazená, dokud někdo
      // na detailu nevyplní Vyřizuje (převod v nastavení se týká jen poptávek systému).
      uzivatelId: request.user.id, log: request.log,
      nahradniVyrizujici: povolene ? request.user.id : null,
    });

    request.log.info({ poptavka: vysledek.id, cislo: vysledek.cislo, shopId: eshop.shopId, userId: request.user.id },
      'poptávka zapsána ručně');
    // Člověku systému, bez něj jednateli; kdo ji zapsal, o ní ví.
    pushNovaPoptavka(sql, vysledek, {
      shopId: eshop.shopId, eshop: eshop.nazev, kdo: data.jmeno || data.firma, typ: data.typ, krome: request.user.id, log: request.log,
    });
    return reply.redirect(adresa(vysledek.id, 'saved=zalozeno'));
  });

  // ── Detail ───────────────────────────────────────────────────
  /**
   * Detail poptávky. GET ho vykreslí podle adresy. POST formuláře karty
   * Pletařky, který neprošel, ho vykreslí rovnou s `otazka`: hlášky z adresy
   * neplatí a formulář je na kartě otevřený s hláškou a se vším, co obsluha
   * napsala. Když už ho nabídnout nejde (mezitím odpověděl kolega, poptávka se
   * uzavřela), je tam text jen ke čtení a proč. Stav odpovědi nastaví volající.
   *
   * otazka: { co: 'zapsat' | 'odpoved' | 'zakaznikovi' (formuláře dotazů)
   *   | 'zmena' (odpověď za pletařku) | 'dohoda' (jiná cena nebo termín)
   *   | 'potvrzeni' (závazné potvrzení) | 'doplnit' (kus zpátky k doplnění)
   *   | 'cislo' (číslo zásilky zákazníkovi), qid nebo oid, hodnoty (co přišlo
   *   z formuláře), chyba (věta), pole: [chybná pole], nalezy: [{ pole, druh,
   *   text }], klic (otisk nálezů pro potvrzení), kontakt, stav (co je
   *   uložené: kdo, kdy, odpoved, iOstatnim, text) }.
   */
  async function vykresliDetail(request, reply, { otazka = null } = {}) {
    const data = await poptavkaDetail(sql, request.params.id);
    if (!data) return reply.code(404).send('Poptávka nenalezena');
    const p = data.poptavka;
    const dotaz = otazka ? {} : request.query;

    const smiCrm = request.user.can('crm.kontakty');
    const hledatKontakt = smiCrm ? parametr(dotaz.hledatKontakt).slice(0, 100) : '';
    const [lide, vsechny, nalezeneKontakty, nabidky, retez] = await Promise.all([
      lideKVyberu(p.vyrizuje),
      vsechnyEshopy(request.user),
      hledatKontakt.length >= 2 ? hledejKontakty(hledatKontakt) : [],
      nabidkyPoptavky(sql, p.id),
      retezDokladu(sql, request.user, { poptavkaId: p.id }),
    ]);
    const eshop = vsechny.find(e => e.id === p.shop_id) ?? null;
    // Výběr e-shopu: kam smí uživatel poptávku přesunout, a ten její.
    const eshopyKVyberu = eshopyUzivatele(request.user, vsechny);
    if (eshop && !eshopyKVyberu.includes(eshop)) eshopyKVyberu.push(eshop);
    const soubory = markMissingFiles(data.soubory);

    // Oslovení pletařek i bez karty: s vybranou je Zhotovitel jen ke čtení,
    // i kdyby e-shop mezitím výrobní kroky vypnul. Karta jen s výrobními kroky.
    const [osloveni, jmenaVHistorii] = await Promise.all([
      p.shop_id ? osloveniPoptavky(sql, p.id) : [],
      jmenaPletarek(data.udalosti),
    ]);
    const karta = p.shop_id && p.vyrobni_kroky
      ? await kartaPletarek(p, soubory, osloveni, { balik: parametr(dotaz.balik), smiOdmeny: vyrizujeOdmeny(request.user) }) : null;
    const smiPletarky = request.user.can('crm.pletarky');
    const hlaskaKarty = otazka ? 'pletarky' : kartaHlasky(dotaz);
    const otevritOsloveni = ciselneId(parametr(dotaz.osloveni));
    const smlouvaDo = await smlouvaPoptavkyDo(sql, p);
    const proc = prekazkaSmazani(p, nabidky, {
      otevreneOsloveni: await maOtevreneOsloveni(sql, p.id), smlouvaDo, odmena: await maNevyrizenouOdmenu(sql, { poptavkaId: p.id }),
    });

    return reply.view('pages/accounting/poptavka.ejs', {
      pageTitle: `Poptávka ${p.cislo}`, currentPath: CESTA,
      user: request.user, ...data, soubory,
      osloveni, vybranaPletarka: osloveni.find(o => o.stav === 'vybrana') ?? null, jmenaPletarek: jmenaVHistorii,
      ...karta, STAVY_OSLOVENI, STARI_DNI, otevritOsloveni, otazka,
      // Vybrat ze staré karty: hláška rovnou ukáže, co pletařka odpověděla teď.
      zmenenaOdpoved: ciselneId(parametr(dotaz.vyber)),
      smiPletarky, smiNastaveniEshopu: request.user.can('nastaveni.eshopy'),
      // Fotky prací a ukázky u pletařek, které jde vybrat, jen s právem na Pletařky.
      ukazkyOslovenych: karta && smiPletarky ? await ukazkyPletarek(sql, osloveni.map(o => o.pletarka_id)) : null,
      // Co u které pletařky nesedí s nabídkou pro zákazníka.
      vetyPletarek: karta ? await vetyKPletarkam(sql, { poptavka: p, nabidky, osloveni }) : null,
      eshop, vsechny: eshopyKVyberu, SEIL, lide, JAZYKY, KATEGORIE_PRILOH_POPTAVKY, KATEGORIE_FOTEK_KUSU, ZDROJE_POPTAVEK,
      STAVY_POPISKY: STAVY_POPTAVEK,
      stavy: stavyProEshop({ vyrobni_kroky: p.vyrobni_kroky }),
      soucet: soucetRadku(data.polozky),
      eshopLzeMenit: eshopLzeMenit(p, nabidky), bezEshopuLze: !jeOmezeny(request.user),
      smiCrm, hledatKontakt, nalezeneKontakty,
      nelzeSmazat: procNelzeSmazat(proc, smlouvaDo),
      chybaSmazani: procNelzeSmazat(dotaz.smazatError, smlouvaDo),
      ulozeno: ULOZENO[dotaz.saved] || null,
      error: CHYBY[dotaz.error] || null,
      rezimUprav: rezimUprav(dotaz),
      // Hláška karty Pletařky bez karty (e-shop výrobní kroky vypnul) patří nahoru.
      kartaHlasky: hlaskaKarty === 'pletarky' && !karta ? null : hlaskaKarty,
      // Nabídky k poptávce, řetěz dokladů (karta Navázané doklady) a nabídka odeslaná postaru.
      nabidky, retez,
      ridiSeNabidkou: ridiSeNabidkou(p, nabidky),
      smiNabidky: smiNabidky(request.user),
      prekazkaNabidky: prekazkaZalozeni(p, nabidky), PREKAZKY_ZALOZENI,
      nabidkaPostaru: maNabidkuPostaru(p, nabidky),
    }, { layout: 'layouts/base.ejs' });
  }
  fastify.get('/ucetnictvi/poptavky/:id', async (request, reply) => vykresliDetail(request, reply));

  // ── Uložení (karty Zákazník a Interní) ───────────────────────
  // Přepisuje všechny sloupce formuláře naráz (docs/moduly.md, režim úprav).
  // Text od zákazníka (zpráva, údaje, souhlas) se nemění; zprávu jde upravit
  // jen u ručně zapsané poptávky, kde ji psala obsluha.
  fastify.post('/ucetnictvi/poptavky/:id', async (request, reply) => {
    const id = request.params.id;
    const [puvodni] = await sql`
      SELECT id, cislo, shop_id, zdroj, email, stav, vyrizuje, shop_order_id, crm_contact_id,
             EXISTS (SELECT 1 FROM shop_poptavky sp WHERE sp.shop_id = poptavky.shop_id AND sp.vyrobni_kroky) AS vyrobni_kroky
        FROM poptavky WHERE id = ${id}
    `;
    if (!puvodni) return reply.code(404).send('Poptávka nenalezena');
    const nabidkyPred = await sql`SELECT stav, odesila_od FROM nabidky WHERE poptavka_id = ${id}`;
    const b = request.body || {};
    const chyba = (kod) => reply.redirect(adresa(id, `error=${kod}&upravit=1`));

    const { data, chyby } = normalizujPoptavku({
      jmeno: b.jmeno, email: b.email, telefon: b.telefon, firma: b.firma, ico: b.ico,
      typ: b.typ, nazev: b.nazev, jazyk: b.jazyk,
      zprava: puvodni.zdroj === 'rucne' ? b.zprava : '',
    });
    // Poptávka z webu nemusí mít jméno (formulář chce jen e-mail) a obsluha ho
    // nemusí znát; změnu stavu kvůli tomu neodmítáme. Povinné je jen u ručního zápisu.
    delete chyby.jmeno;
    const kod = prvniChyba(chyby);
    if (kod) return chyba(kod);

    const stav = parametr(b.stav);
    if (!jeStav(stav)) return chyba('stav');
    // E-shop s výrobními kroky: kdo na výběr stavu nesáhl, stav nemění (pred_stav = jaký
    // byl při vykreslení). Mezitím ho mohlo posunout tlačítko karty, výměna pletařky nebo
    // dopravce a starší stránka by ho vrátila. Bez pole se porovná s načtením nahoře.
    // Jinde se zapíše stav z formuláře.
    const predStav = !puvodni.vyrobni_kroky ? null : b.pred_stav === undefined ? puvodni.stav : parametr(b.pred_stav);

    let shopId = puvodni.shop_id;
    if (eshopLzeMenit(puvodni, nabidkyPred)) {
      // Kdo nevidí všechny systémy, přesune poptávku jen do svého systému (nebo do SEIL);
      // e-shop, ve kterém už je, smí nechat.
      const vlastni = await povoleneSystemy(request.user);
      const povolene = vlastni === null ? null : [...vlastni, puvodni.shop_id].filter(Boolean);
      const eshop = await eshopZFormulare(b.eshop, povolene, { bezEshopu: !jeOmezeny(request.user) });
      if (eshop.chyba) return chyba(eshop.chyba);
      shopId = eshop.shopId;
    }

    // Vyřizovat smí jen ten, koho výběr nabízí (aktivní s právem Přijaté poptávky),
    // nebo ten, kdo poptávku vyřizuje teď. Přidělení dává přístup k poptávce.
    //
    // Adresa formuláře nese, kdo vyřizoval při jeho vykreslení (?pred_vyrizuje=,
    // prázdné = nikdo). Kdo na výběr nesáhl, vyřizujícího nemění: mezitím ho mohlo
    // přepsat nastavení systému (prevedPoptavkySystemu) a výběr by ho vrátil.
    // Formulář bez parametru (otevřený před nasazením) se porovná s načtením nahoře.
    const kdo = parametr(b.vyrizuje);
    const pred = typeof request.query?.pred_vyrizuje === 'string' ? request.query.pred_vyrizuje : null;
    const nesahl = pred !== null && kdo === pred;
    const lide = await lideKVyberu(puvodni.vyrizuje);
    let vyrizuje = null;
    if (!nesahl && kdo) {
      const u = lide.find(x => x.public_id === kdo);
      if (!u) return chyba('vyrizuje');
      vyrizuje = u.id;
    }
    const chceZmenit = pred !== null ? !nesahl : vyrizuje !== puvodni.vyrizuje;

    // S vybranou pletařkou formulář Zhotovitele nemá (jméno zapsal výběr) a pole
    // chybí v těle; pak se zhotovitel nemění. Pod zámkem níž se znovu ověří,
    // že vybraná pořád není, jinak by starší formulář přepsal jméno.
    const zhotovitelVeFormulari = b.zhotovitel !== undefined;
    const zhotovitel = radek(b.zhotovitel);
    const poznamka = viceradkovy(b.poznamka_obsluhy);
    if (zhotovitel.length > LIMITY.jmeno || poznamka.length > MAX_TEXT) return chyba('dlouhe');

    const hodnoty = {
      shop_id: shopId, typ: data.typ, nazev: data.nazev, stav,
      jmeno: data.jmeno, email: data.email, telefon: data.telefon,
      firma: data.firma, ico: data.ico, jazyk: data.jazyk,
      vyrizuje, zhotovitel, poznamka_obsluhy: poznamka,
    };
    if (puvodni.zdroj === 'rucne') hodnoty.zprava = data.zprava;
    // S objednávkou (a se schválenou nabídkou) se lhůta řídí objednávkou
    // a pole ve formuláři není.
    if (!ridiSeNabidkou(puvodni, nabidkyPred)) {
      const zadano = parametr(b.smazat_po);
      if (!zadano) return chyba('smazatPo');
      const smazatPo = jenDatum(zadano);
      if (!smazatPo) return chyba('datum');
      hodnoty.smazat_po = smazatPo;
    }

    // Nový e-mail: když k němu v CRM je kontakt, poptávka se k němu přiřadí.
    // Bez shody zůstává dosavadní vazba (mohla být přiřazená ručně).
    let novyKontakt = null;
    if (data.email && data.email.toLowerCase() !== (puvodni.email || '').toLowerCase()) {
      const k = await kontaktPodleEmailu(sql, data.email);
      if (k.contactId && k.contactId !== puvodni.crm_contact_id) {
        novyKontakt = k;
        hodnoty.crm_contact_id = k.contactId;
        hodnoty.crm_company_id = k.companyId;
      }
    }

    // Zápis porovnává se zamčeným řádkem, ne s načtením nahoře: mezitím mohla
    // proběhnout změna člověka systému (prevedPoptavkySystemu přepíše vyřizujícího
    // pod stejným zámkem) nebo převod na objednávku.
    const ZMIZELA = new Error('poptavka-zmizela');
    const ESHOP_NABIDKA = new Error('eshop-nabidka');
    const STAV_JINAK = new Error('stav-jinak');
    let zrusene = [];
    // Poslat zákazníkovi: co zakázku drží (stav se pak nezmění), nebo že se po zápisu podá balík.
    let prekazka = '';
    let podatBalik = false;
    let dokoncena = false;
    try {
      zrusene = await sql.begin(async tx => {
        const [ted] = await tx`
          SELECT stav, vyrizuje, shop_id, shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE
        `;
        if (!ted) throw ZMIZELA;
        // Nabídky čte až pod zámkem poptávky: zápisy nabídek ho berou první taky
        // (zamkniNabidky v src/nabidky.js), takže se mezitím nezmění.
        const nabidkyTed = await tx`SELECT stav, odesila_od FROM nabidky WHERE poptavka_id = ${id}`;
        const zapsat = { ...hodnoty };
        // Stav změnil člověk, ale mezitím i někdo jiný: ať se nejdřív podívá, na co ho mění.
        let meniStav = stav !== predStav && stav !== ted.stav;
        if (meniStav && predStav !== null && ted.stav !== predStav) throw STAV_JINAK;
        if (meniStav && stav === 'poslat_zakaznikovi') {
          const [zakazka] = await nactiZakazky(tx, { poptavkaIds: [id], iNezaplacene: true });
          prekazka = zakazka ? prekazkaPoslani(zakazka) : '';
          // Návrat z Odeslané, Hotové nebo Zrušené je oprava stavu: balík potom podá až tlačítko na kartě, které se zeptá.
          podatBalik = Boolean(zakazka) && !prekazka && PRED_POSLANIM.includes(ted.stav);
          if (prekazka) meniStav = false;
          // Zpátky z Příze odeslaná: pletařka dostane číslo znovu, stejně jako tlačítkem na kartě.
          else if (zakazka && PRED_POSLANIM.includes(ted.stav)) await zapomenCislo(tx, zakazka);
        }
        if (!meniStav) delete zapsat.stav;
        // Vyřizujícího zapíše jen ten, kdo ho ve formuláři změnil (chceZmenit výš),
        // a jen když se liší od uloženého; historie začíná u hodnoty, kterou přepíše.
        const meniVyrizujiciho = chceZmenit && vyrizuje !== ted.vyrizuje;
        if (!meniVyrizujiciho) delete zapsat.vyrizuje;
        // Mezitím z ní vznikla objednávka nebo nabídku schválil zákazník:
        // e-shop a lhůta se už řídí objednávkou či nabídkou.
        if (ridiSeNabidkou(ted, nabidkyTed)) {
          zapsat.shop_id = ted.shop_id;
          delete zapsat.smazat_po;
        } else if (zapsat.shop_id !== ted.shop_id && nabidkyTed.some(n => n.stav === 'odeslana' || odesilaSe(n))) {
          // Mezitím odešla (nebo se právě odesílá) nabídka: zákazník ji dostal za dosavadní e-shop.
          throw ESHOP_NABIDKA;
        }
        // Zhotovitele s vybranou pletařkou určuje výběr (src/pletarky-zakazky.js);
        // bez pole ve formuláři se nemění vůbec.
        const [vybrana] = zhotovitelVeFormulari
          ? await tx`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${id} AND stav = 'vybrana' LIMIT 1`
          : [];
        if (!zhotovitelVeFormulari || vybrana) delete zapsat.zhotovitel;
        await tx`
          UPDATE poptavky SET ${tx({ ...zapsat, modified_by: request.user.id })}, modified_at = NOW()
           WHERE id = ${id}
        `;
        if (meniStav) {
          await zapisUdalost(tx, id, 'stav', `Stav: ${popisStavu(ted.stav)} → ${popisStavu(stav)}`,
            { z: ted.stav, na: stav }, request.user.id);
        }
        // Od předání dopravci běží splatnost odměny. Den jde potom na kartě opravit.
        if (meniStav && stav === 'odeslana_zakaznikovi') {
          await tx`UPDATE poptavky_pletarky SET predano_at = NOW() WHERE poptavka_id = ${id} AND stav = 'vybrana' AND predano_at IS NULL`;
        }
        // Vrácená před předání: den, který předtím zapsala jen volba Odeslaná zákazníkovi, neplatí. Den od dopravce a z karty zůstane.
        if (meniStav && [...PRED_POSLANIM, 'poslat_zakaznikovi'].includes(stav)) {
          await tx`
            UPDATE poptavky_pletarky o SET predano_at = NULL
             WHERE o.poptavka_id = ${id} AND o.stav = 'vybrana' AND o.doruceno_at IS NULL
               AND EXISTS (SELECT 1 FROM poptavky_udalosti u
                            WHERE u.poptavka_id = o.poptavka_id AND u.druh = 'stav' AND u.created_at = o.predano_at
                              AND u.detail->>'na' = 'odeslana_zakaznikovi')
          `;
        }
        if (meniVyrizujiciho) {
          // Člověk, kterému ji mezitím předalo nastavení systému, ve výběru být nemusí.
          const jmeno = async (uid) => jmenoVyrizujiciho(lide.find(x => x.id === uid)
            ?? (uid ? (await tx`SELECT first_name, last_name, email FROM users WHERE id = ${uid}`)[0] : null));
          await zapisUdalost(tx, id, 'vyrizuje', `Vyřizuje: ${await jmeno(ted.vyrizuje)} → ${await jmeno(vyrizuje)}`,
            { z: ted.vyrizuje, na: vyrizuje }, request.user.id);
        }
        if (novyKontakt) {
          await zapisUdalost(tx, id, 'kontakt', 'Přiřazeno ke kontaktu v CRM podle nového e-mailu',
            { contact_id: novyKontakt.contactId }, request.user.id);
        }
        // Zrušení uzavře oslovení pletařek v téže transakci (src/pletarky-zakazky.js),
        // hotová bez vybrané pletařky taky (odmítnutá zůstanou); e-maily jim
        // odejdou až po commitu.
        if (meniStav && (stav === 'zrusena' || stav === 'hotova')) {
          dokoncena = stav === 'hotova';
          return zrusitOsloveni(tx, id, { uzivatelId: request.user.id, duvod: dokoncena ? 'hotova' : 'zruseni' });
        }
        return [];
      });
    } catch (err) {
      if (err === ZMIZELA) return reply.code(404).send('Poptávka nenalezena');
      if (err === ESHOP_NABIDKA) return chyba('eshopNabidka');
      if (err === STAV_JINAK) return chyba('stavJinak');
      throw err;
    }
    if (dokoncena) await poDokonceniPoptavky(sql, id, { log: request.log });
    if (zrusene.length) await poZruseniPoptavky(sql, id, zrusene, { log: request.log, uzivatelId: request.user.id });
    const balik = podatBalik ? kodProAdresu(await poslatZakaznikovi(sql, id, { uzivatelId: request.user.id, log: request.log })) : prekazka;
    const sBalikem = balik && `&balik=${balik}`;
    // Předaná jinému člověku nebo přesunutá do cizího systému: uživatel ji
    // už nevidí, detail by mu ukázal „nenalezena“.
    if (!vidiPoptavkyBezOmezeni(request.user) && !(await poptavkaViditelna(sql, request.user, id))) {
      request.log.info({ poptavka: id, userId: request.user.id }, 'poptávka předána mimo rozsah uživatele');
      return reply.redirect(`${CESTA}?presunuto=1${sBalikem}`);
    }
    return reply.redirect(adresa(id, `saved=${prekazka ? 'bez-stavu' : '1'}${sBalikem}`) + (balik ? '#pletarky' : ''));
  });

  // ── Vytvořit nabídku ─────────────────────────────────────────
  // Rozsah poptávky hlídá preHandler výš, k tomu je potřeba právo Vydané
  // nabídky. Pod zámkem poptávky odmítne zrušenou poptávku a poptávku
  // s objednávkou (src/nabidky.js, zalozNabidku). Dvojklik založí dvě
  // rozpracované nabídky; druhou jde zrušit.
  fastify.post('/ucetnictvi/poptavky/:id/vytvorit-nabidku', async (request, reply) => {
    const id = request.params.id;
    if (!smiNabidky(request.user)) {
      return reply.code(403).send('Nabídku vytvoří jen ten, kdo má přístup k Vydaným nabídkám.');
    }
    const vysledek = await zalozNabidku(sql, id, { uzivatelId: request.user.id, log: request.log });
    if (vysledek.nenalezena) return reply.code(404).send('Poptávka nenalezena');
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=nabidka-${vysledek.chyba}`) + '#navazane');
    return reply.redirect(`${CESTA_NABIDEK}/${encodeURIComponent(vysledek.id)}?upravit=1&saved=zalozena`, 303);
  });

  // ── Staré adresy karty Nabídka a Objednávka ──────────────────
  // Záložky a formuláře otevřené přes nasazení: nic nezapíšou, jen vrátí na
  // poptávku s hláškou. Náhled vede na náhled nejnovější nabídky.
  fastify.get('/ucetnictvi/poptavky/:id/nabidka/nahled', async (request, reply) => {
    const id = request.params.id;
    const [n] = await sql`
      SELECT id FROM nabidky WHERE poptavka_id = ${id} ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    return reply.redirect(n ? `${CESTA_NABIDEK}/${encodeURIComponent(n.id)}/nahled` : adresa(id), 302);
  });

  for (const stara of ['nabidka', 'nabidka/odeslat', 'objednavka']) {
    fastify.post(`/ucetnictvi/poptavky/:id/${stara}`, async (request, reply) => {
      request.log.info({ poptavka: request.params.id, adresa: stara, userId: request.user.id }, 'stará adresa nabídky na poptávce, nic se nezapsalo');
      return reply.redirect(adresa(request.params.id, 'error=presunuto') + '#navazane', 303);
    });
  }

  // ── Karta Pletařky ───────────────────────────────────────────
  // Formuláře karty (docs/moduly.md → Poptávky → Pletařky): POST a zpět na
  // kartu s kódem hlášky. Stavy, zámky a e-maily hlídá jádro; tady se jen
  // předem odmítne, co jde ohlásit hned (e-shop bez výrobních kroků, uzavřená
  // poptávka, neúplná značka, nikdo k oslovení, pletařka, která už
  // nespolupracuje). Oslovení cizí poptávky jádro nenajde (poptavkaId musí
  // sedět) a routa vrátí 404.

  /** Poptávka pro akce karty: { id, stav, shop_id, vyrobni_kroky, ma_vybranou }, nebo null. */
  async function poptavkaKarty(id) {
    const [p] = await sql`
      SELECT p.id, p.stav, p.shop_id, COALESCE(sp.vyrobni_kroky, FALSE) AS vyrobni_kroky,
             EXISTS (SELECT 1 FROM poptavky_pletarky o WHERE o.poptavka_id = p.id AND o.stav = 'vybrana') AS ma_vybranou
        FROM poptavky p LEFT JOIN shop_poptavky sp ON sp.shop_id = p.shop_id
       WHERE p.id = ${id}
    `;
    return p ?? null;
  }

  /** Pletařka oslovení té poptávky: { stav, profil_smazan_at }, nebo null. */
  async function pletarkaOsloveni(poptavkaId, oid) {
    const [r] = await sql`
      SELECT p.stav, p.profil_smazan_at
        FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id
       WHERE o.id = ${oid} AND o.poptavka_id = ${poptavkaId}
    `;
    return r ?? null;
  }

  /**
   * Společný začátek akcí karty: 404 bez poptávky nebo s neplatným id oslovení,
   * jinak poptávka. S jenSpolupracujici (odpověď a výběr) navíc odmítne
   * pletařku, která už nespolupracuje nebo zrušila registraci: přechod na
   * Nespolupracuje jí otevřená oslovení uzavřel (src/pletarky.js) a změna
   * odmítnutí na zájem s výběrem by zakázku poslaly někomu, kdo už pletařkou není.
   * Formuláře s textem si výrobní kroky (vyrobniKroky: false) i pletařku hlídají
   * samy, přesměrování by napsaný text zahodilo.
   */
  async function akceKarty(request, reply, { sOslovenim = true, jenSpolupracujici = false, vyrobniKroky = true } = {}) {
    const { id, oid } = request.params;
    if (sOslovenim && !ciselneId(oid)) {
      reply.code(404).send('Oslovení nenalezeno');
      return null;
    }
    const p = await poptavkaKarty(id);
    if (!p) {
      reply.code(404).send('Poptávka nenalezena');
      return null;
    }
    if (vyrobniKroky && !p.vyrobni_kroky) {
      reply.redirect(adresa(id, 'error=pletarky-bez-pletarek'));
      return null;
    }
    if (jenSpolupracujici) {
      const pletarka = await pletarkaOsloveni(p.id, ciselneId(oid));
      if (!pletarka) {
        reply.code(404).send('Oslovení nenalezeno');
        return null;
      }
      if (pletarka.profil_smazan_at || pletarka.stav !== 'spolupracuje') {
        reply.redirect(naKartuPletarek(p.id, 'error=pletarky-nespolupracuje'));
        return null;
      }
    }
    return p;
  }

  /** Text z formuláře zpátky do něj: jak ho obsluha napsala, jen bez NUL. */
  const textPole = (hodnota) => viceradkovy(hodnota).replace(/\0/g, '');

  /**
   * Čas odpovědi, který karta u oslovení ukazovala (skryté videna_odpoved,
   * prázdné = bez odpovědi). Undefined = pole nepřišlo: stránka otevřená přes
   * nasazení, nic se neporovnává.
   */
  function videnaOdpoved(telo) {
    const hodnota = telo?.videna_odpoved;
    return hodnota === undefined ? undefined : parametr(hodnota);
  }

  /** Formulář karty neprošel: detail znovu s napsaným textem (vykresliDetail). */
  function neproslo(request, reply, otazka, stav = 422) {
    reply.code(stav);
    return vykresliDetail(request, reply, { otazka });
  }

  // Rozeslat pletařkám: všem, které poptávku ještě nedostaly, na pozadí
  // (src/pletarky-rozeslani.js, rucne: bez okna 8–20 h a přepínače automatiky).
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/rozeslat', async (request, reply) => {
    const p = await akceKarty(request, reply, { sOslovenim: false });
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    if (['hotova', 'zrusena'].includes(p.stav)) return zpet('error=pletarky-uzavrena');
    if (p.ma_vybranou) return zpet('error=pletarky-vybrana');
    if ((await znackaProPletarky(p.shop_id)).duvod) return zpet('error=pletarky-znacka');
    if (!(await kandidati(sql, p.id, { vcetneZrusenych: true })).length) return zpet('error=pletarky-nikdo');
    rozeslatNaPozadi(sql, p.id, { rucne: true, uzivatelId: request.user.id, log: request.log });
    request.log.info({ poptavka: p.id, userId: request.user.id }, 'rozeslání pletařkám spuštěno z karty');
    return zpet('saved=pletarky-rozesila');
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/vybrat', async (request, reply) => {
    const p = await akceKarty(request, reply, { jenSpolupracujici: true });
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    // Karta neslibovala, že výběrem hned vznikne smlouva. Když by teď vznikla, ať to obsluha napřed vidí.
    if (request.body?.hned === '') {
      const [z] = await nactiZakazky(sql, { osloveniIds: [ciselneId(request.params.oid)] });
      if (z && dalsiKrok({ ...z, stav: 'vybrana' })?.kod === 'potvrzeni') return zpet('error=pletarky-zmenila-se');
    }
    const v = await vybratPletarku(sql, {
      osloveniId: request.params.oid, poptavkaId: p.id, uzivatelId: request.user.id, log: request.log,
      videnaOdpoved: videnaOdpoved(request.body),
    });
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    if (v.chyba === 'znacka') return zpet('error=pletarky-zakazka-znacka');
    if (v.duvod === 'zmenena') return zpet(`error=pletarky-zakazka-zmenena&vyber=${ciselneId(request.params.oid)}`);
    if (v.chyba) return zpet(`error=pletarky-zakazka-${v.duvod}`);
    if (v.emaily.chyby.length) return zpet('error=pletarky-vyber-email');
    // Vybraná, která předlohu ještě neměla, ji dostala jen celou, nebo ji pošle obsluha.
    if (v.predloha && v.predloha.prilozeno < v.predloha.pocet) return zpet('saved=pletarky-vyber-predloha');
    return zpet('saved=pletarky-vyber');
  });

  // Odpověď za pletařku (e-mailem nebo telefonem; sama odpovídá v účtu e-shopu).
  // S videna_odpoved neúspěch vykreslí kartu s napsanými hodnotami, bez něj
  // (stránka otevřená přes nasazení) přesměruje s kódem jako dřív.
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/odpoved', async (request, reply) => {
    const b = request.body || {};
    const videna = videnaOdpoved(b);
    const sTextem = videna !== undefined;
    const p = await akceKarty(request, reply, { jenSpolupracujici: !sTextem, vyrobniKroky: !sTextem });
    if (!p) return reply;
    const oid = ciselneId(request.params.oid);
    const znovu = (chyba, pole = [], stav = 422) => neproslo(request, reply, {
      co: 'zmena', oid, chyba, pole,
      hodnoty: {
        zajem: parametr(b.zajem), cena: parametr(b.cena), termin: parametr(b.termin), zprava: textPole(b.zprava),
        odpovedDne: parametr(b.odpoved_dne), platiDo: parametr(b.plati_do),
      },
    }, stav);
    if (!p.vyrobni_kroky) return znovu(CHYBY['pletarky-bez-pletarek']);
    const v = await zapsatOdpoved(sql, {
      ...odpovedZFormulare(b), videnaOdpoved: videna,
      osloveniId: oid, poptavkaId: p.id, zapsal: request.user.id, log: request.log,
    });
    if (v.chyba === 'nenalezeno') return sTextem ? znovu(DUVODY_OTAZEK.nenalezeno, [], 404) : reply.code(404).send('Oslovení nenalezeno');
    if (v.chyba && sTextem) {
      const pole = Object.keys(CHYBY_ODPOVEDI).filter(k => v.chyby?.[k]);
      if (pole.length) return znovu(pole.map(k => CHYBY_ODPOVEDI[k]).join(' '), pole);
      return znovu(v.duvod === 'nespolupracuje' ? CHYBY['pletarky-nespolupracuje'] : CHYBY[`pletarky-zakazka-${v.duvod}`]);
    }
    if (v.chyba === 'neplatna-data') {
      // První chybné pole v pořadí formuláře; formulář toho oslovení zůstane otevřený.
      const pole = Object.keys(CHYBY_ODPOVEDI).find(k => v.chyby[k]) || 'zajem';
      return reply.redirect(naKartuPletarek(p.id, `error=pletarky-odpoved-${pole}&osloveni=${oid}`));
    }
    // Pletařka mezitím přešla na Nespolupracuje (kontrola v akceKarty proběhla bez zámku).
    if (v.duvod === 'nespolupracuje') return reply.redirect(naKartuPletarek(p.id, 'error=pletarky-nespolupracuje'));
    if (v.chyba) return reply.redirect(naKartuPletarek(p.id, `error=pletarky-zakazka-${v.duvod}`));
    return reply.redirect(naKartuPletarek(p.id, v.bezeZmeny ? 'saved=pletarky-odpoved-stejna' : 'saved=pletarky-odpoved'));
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/znovu', async (request, reply) => {
    const p = await akceKarty(request, reply);
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    const v = await poslatZnovu(sql, request.params.oid, { poptavkaId: p.id, uzivatelId: request.user.id, log: request.log });
    if (v.vysledek === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    if (v.vysledek === 'odeslano') return zpet('saved=pletarky-znovu');
    if (v.vysledek === 'chyba') return zpet('error=pletarky-znovu-chyba');
    return zpet(`error=pletarky-${v.duvod || 'neni-chyba'}`);
  });

  // Živnost pletařek podle ARES (src/pletarky-zivnost.js): karta na ni nečeká,
  // doplní ji public/js/zivnost.js. Nic z odpovědi se neukládá.
  fastify.get('/ucetnictvi/poptavky/:id/pletarky/zivnost', async (request, reply) => {
    const p = await poptavkaKarty(request.params.id);
    if (!p) return reply.code(404).send({ error: 'Poptávka nenalezena' });
    return reply.send(p.vyrobni_kroky ? await zivnostiOslovenych(sql, p.id) : {});
  });

  // ── Zakázka vybrané pletařky ─────────────────────────────────
  // Rámeček Co teď a Další možnosti. Co v tu chvíli jde, spočítala karta
  // (src/pletarky-karta.js); pod zámkem to týmiž pravidly ověří jádro. Vybraná
  // může být i ta, která už nespolupracuje: zakázku dokončí, nebo se vymění.

  /** Vrácení, výměna a návrat zakázky (src/pletarky-vraceni.js): výsledek zpátky na kartu. */
  function poVraceni(reply, p, v, hlaska) {
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    if (v.chyba) return zpet(`error=pletarky-vraceni-${v.chyby ? 'duvod' : v.duvod ?? v.chyba}`);
    return zpet(v.emaily?.chyby.length ? 'error=pletarky-vraceni-email' : `saved=pletarky-${hlaska}`);
  }

  for (const [akce, proved, hlaska] of [['vratit', vratitVyber, 'vraceno'], ['vymenit', vymenitPletarku, 'vymeneno']]) {
    fastify.post(`/ucetnictvi/poptavky/:id/pletarky/:oid/${akce}`, async (request, reply) => {
      const p = await akceKarty(request, reply);
      if (!p) return reply;
      const b = request.body || {};
      return poVraceni(reply, p, await proved(sql, {
        poptavkaId: p.id, osloveniId: request.params.oid, duvod: parametr(b.duvod), napsatOstatnim: parametr(b.napsat_ostatnim) === '1',
        uzivatelId: request.user.id, log: request.log,
      }), hlaska);
    });
  }

  // Vrátit zakázku téže pletařce: se závazným potvrzením je zase vybraná, bez něj zpátky mezi nabídkami.
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/vratit-zakazku', async (request, reply) => {
    const p = await akceKarty(request, reply);
    if (!p) return reply;
    const v = await vratitZakazku(sql, { poptavkaId: p.id, osloveniId: request.params.oid, uzivatelId: request.user.id, log: request.log });
    return poVraceni(reply, p, v, v.vybrana ? 'navrat' : 'navrat-nabidka');
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/prize-zpet', async (request, reply) => {
    const p = await akceKarty(request, reply);
    if (!p) return reply;
    return poVraceni(reply, p, await prizeJeZpatky(sql, {
      poptavkaId: p.id, osloveniId: request.params.oid, uzivatelId: request.user.id, log: request.log,
    }), 'prize-zpet');
  });

  // Pletařka e-mailem nebo telefonem potvrdila, že její nabídka platí dál.
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/plati-dal', async (request, reply) => {
    const p = await akceKarty(request, reply);
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    const v = await prodlouzitNabidku(sql, { poptavkaId: p.id, osloveniId: request.params.oid, uzivatelId: request.user.id, log: request.log });
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    if (v.chyba) return zpet(`error=pletarky-${{ uzavrena: 'uzavrena', stav: 'zmenila-se' }[v.duvod] ?? v.chyba}`);
    return zpet(v.bezeZmeny ? 'saved=pletarky-plati-dal-stejna' : 'saved=pletarky-plati-dal');
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/dohoda', async (request, reply) => {
    const p = await akceKarty(request, reply, { vyrobniKroky: false });
    if (!p) return reply;
    const b = request.body || {};
    const oid = ciselneId(request.params.oid);
    const hodnoty = { cena: parametr(b.cena), termin: parametr(b.termin) };
    const znovu = (chyba, pole = [], stav = 422) => neproslo(request, reply, { co: 'dohoda', oid, hodnoty, chyba, pole }, stav);
    if (!p.vyrobni_kroky) return znovu(CHYBY['pletarky-bez-pletarek']);
    const v = await zapsatDohodu(sql, {
      poptavkaId: p.id, osloveniId: oid, ...hodnoty, uzivatelId: request.user.id, log: request.log,
      videna: b.videna_dohoda === undefined ? undefined : parametr(b.videna_dohoda),
    });
    if (v.chyba === 'nenalezeno') return znovu(PREKAZKY_VYBERU['bez-vyberu'], [], 404);
    if (v.chyby) return znovu(Object.keys(v.chyby).map(k => CHYBY_ODPOVEDI[k]).join(' '), Object.keys(v.chyby));
    if (v.chyba) {
      return znovu({
        bezi: PREKAZKY_VYBERU.bezi, stav: PREKAZKY_VYBERU['bez-vyberu'], zmenena: CHYBY['pletarky-zmenila-se'],
      }[v.duvod ?? v.chyba] ?? CHYBY[`pletarky-${v.duvod ?? v.chyba}`]);
    }
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    if (v.email === false) return zpet('error=pletarky-zmena-email');
    if (v.bezeZmeny) return zpet('saved=pletarky-dohoda-stejna');
    return zpet(v.email ? 'saved=pletarky-dohoda-email' : 'saved=pletarky-dohoda');
  });

  // Závazné potvrzení, které posílá obsluha (první i „Poslat znovu“). Přízi napsal
  // člověk, proto s kontrolou textu jako u dotazů.
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/potvrzeni', async (request, reply) => {
    const p = await akceKarty(request, reply, { vyrobniKroky: false });
    if (!p) return reply;
    const b = request.body || {};
    const oid = ciselneId(request.params.oid);
    const hodnoty = {
      prize: textPole(b.prize), prizeDo: parametr(b.prize_do),
      terminOveren: parametr(b.termin_overen) === '1', dobirka: parametr(b.dobirka) === '1',
    };
    const znovu = (chyba, stav) => neproslo(request, reply, { co: 'potvrzeni', oid, hodnoty, ...chyba }, stav);
    if (!p.vyrobni_kroky) return znovu({ chyba: CHYBY['pletarky-bez-pletarek'] });
    const v = await sPotvrzenim(b, (potvrzeno) => potvrditRucne(sql, oid, {
      poptavkaId: p.id, ...hodnoty, potvrzeno, znovu: parametr(b.znovu) === '1',
      uzivatelId: request.user.id, log: request.log,
    }));
    if (v.chyba === 'nenalezeno') return znovu({ chyba: CHYBY_POTVRZENI.stav }, 404);
    if (v.chyba === 'zkontrolujte') return znovu(chybaDotazu(v));
    if (v.chyba === 'neplatna-data') {
      const { prizeDo, prize } = v.chyby;
      return znovu({
        chyba: [prizeDo && CHYBY_POTVRZENI.prizeDo, prize && CHYBY_POTVRZENI[prize]].filter(Boolean).join(' '), pole: Object.keys(v.chyby),
      });
    }
    if (v.chyba === 'email') return znovu({ chyba: `Důvod: ${v.text}` });
    if (v.chyba) {
      const pole = { termin: ['prizeDo'], prize: ['prize'], kontakt: ['prize'] }[v.chyba] ?? [];
      return znovu({ chyba: v.text ?? CHYBY_POTVRZENI[v.duvod ?? v.chyba], pole });
    }
    return reply.redirect(naKartuPletarek(p.id, `saved=pletarky-potvrzeni${v.bezeZmeny ? '-stejne' : v.znovu ? '-znovu' : ''}`));
  });

  /**
   * Tlačítka rámečku Co teď, která jen posunou stav poptávky. Krok se spočítá
   * znovu pod zámkem: ze staré karty nejde nic posunout zpátky ani zrušit
   * poptávku, která už stornovanou objednávku nemá.
   */
  const POSUNY = [
    { cesta: 'zrusit', tlacitko: 'zrusit-poptavku', stav: 'zrusena', hlaska: 'zruseno' },
    { cesta: 'prize-odeslana', tlacitko: 'prize-odeslana', stav: 'prize_odeslana', hlaska: 'prize-odeslana' },
    { cesta: 'hotova', tlacitko: 'hotova', stav: 'hotova', hlaska: 'hotova' },
  ];
  for (const { cesta, tlacitko, stav, hlaska } of POSUNY) {
    fastify.post(`/ucetnictvi/poptavky/:id/pletarky/${cesta}`, async (request, reply) => {
      const p = await akceKarty(request, reply, { sOslovenim: false });
      if (!p) return reply;
      const uzivatelId = request.user.id;
      const zrusene = await sql.begin(async tx => {
        const ted = await zamkniPoptavku(tx, p.id);
        const [z] = ted ? await nactiZakazky(tx, { poptavkaIds: [p.id] }) : [];
        if (!z || dalsiKrok(z, { smiOdmeny: vyrizujeOdmeny(request.user) })?.tlacitko?.kod !== tlacitko) return null;
        await tx`UPDATE poptavky SET stav = ${stav}, modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${p.id}`;
        await zapisUdalost(tx, p.id, 'stav', `Stav: ${popisStavu(ted.stav)} → ${popisStavu(stav)}`, { z: ted.stav, na: stav }, uzivatelId);
        return stav === 'zrusena' ? zrusitOsloveni(tx, p.id, { uzivatelId }) : [];
      });
      if (!zrusene) return reply.redirect(naKartuPletarek(p.id, 'error=pletarky-zmenila-se'));
      request.log.info({ poptavka: p.id, stav, userId: uzivatelId }, 'stav poptávky posunut z karty Pletařky');
      if (stav === 'hotova') await poDokonceniPoptavky(sql, p.id, { log: request.log });
      if (zrusene.length) await poZruseniPoptavky(sql, p.id, zrusene, { log: request.log, uzivatelId });
      return reply.redirect(naKartuPletarek(p.id, `saved=pletarky-${hlaska}`));
    });
  }

  // ── Hotový kus ───────────────────────────────────────────────
  // Jádro src/pletarky-kus.js: co jinak zapisuje pletařka v účtu, když píše
  // e-mailem, vrácení k doplnění a dny, které nezapsalo sledování zásilek. Co
  // stránka ukazovala, nese skryté pole videno (kusNaKarte()).

  /** Poptávka a oslovení, které k ní patří: poptávka s `oid`, nebo null (odpověděno). Jestli je pořád vybrané, ověří jádro. */
  async function akceKusu(request, reply) {
    const p = await akceKarty(request, reply);
    if (!p) return null;
    const oid = ciselneId(request.params.oid);
    if (await pletarkaOsloveni(p.id, oid)) return { ...p, oid };
    reply.code(404).send('Oslovení nenalezeno');
    return null;
  }
  const videnoZPole = (hodnota) => (hodnota === undefined ? undefined : parametr(hodnota));

  // Příze dorazila dne, kus předán dne, zákazník převzal dne. Prázdný den zápis zruší,
  // chybějící pole ne: neúplný požadavek nic nesmaže.
  for (const [cesta, zapsat] of [['prize', zapsatPrizi], ['predano', zapsatPredani], ['prevzato', zapsatPrevzeti]]) {
    fastify.post(`/ucetnictvi/poptavky/:id/pletarky/:oid/${cesta}`, async (request, reply) => {
      const p = await akceKusu(request, reply);
      if (!p) return reply;
      const b = request.body || {};
      const dne = b.dne === undefined ? undefined : parametr(b.dne) || null;
      const kdo = { osloveniId: p.oid, uzivatelId: request.user.id, log: request.log };
      const ten = { dne, videno: videnoZPole(b.videno) };
      // Druhý den, který obsluha vyplnila ve vedlejším formuláři a neodeslala (public/js/kus-pletarky.js).
      const druhy = cesta !== 'prize' && dne && parametr(b.druhy_dne) ? { dne: parametr(b.druhy_dne), videno: videnoZPole(b.druhy_videno) } : null;
      const v = druhy ? await zapsatObaDny(sql, p.id, { ...kdo, ...(cesta === 'predano' ? { predano: ten, prevzato: druhy } : { predano: druhy, prevzato: ten }) })
        : await zapsat(sql, p.id, { ...kdo, ...ten });
      const dotaz = v.chyba ? `error=pletarky-${{ neplatne: 'den', poradi: 'poradi-dnu' }[v.chyba] ?? v.chyba}`
        : `saved=pletarky-d${druhy && !v.bezeZmeny ? 'ny' : `en${v.bezeZmeny ? '-stejny' : dne ? '' : '-zruseny'}`}`;
      return reply.redirect(naKartuPletarek(p.id, dotaz));
    });
  }

  // Zapsat upleteno i s fotkami z e-mailu (pole fotky_kusu a fotky_stitku). Když se některá
  // nepovede, upleteno se nezapíše, uložené fotky zůstanou a podruhé se nahrát nemusí.
  const FOTKY_Z_EMAILU = { __proto__: null, fotky_kusu: 'kus', fotky_stitku: 'stitek' };
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/upleteno', async (request, reply) => {
    const p = await akceKusu(request, reply);
    if (!p) return reply;
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    let soubory;
    try {
      ({ soubory } = await nactiFormular(request));
    } catch (err) {
      if (err?.code !== 'FST_REQ_FILE_TOO_LARGE') throw err;
      return zpet('error=pletarky-fotky-velke');
    }
    const kdo = { osloveniId: p.oid, uzivatelId: request.user.id, log: request.log };
    const chyby = [];
    for (const { pole, buf } of soubory.filter(s => FOTKY_Z_EMAILU[s.pole])) {
      const { chyba } = await pridatFotkuKusu(sql, p.id, { ...kdo, druh: FOTKY_Z_EMAILU[pole], buf });
      if (chyba) chyby.push(chyba);
    }
    const v = chyby.length ? { chyba: chyby[0] } : await oznamitUpleteno(sql, p.id, kdo);
    if (v.chyba) return zpet(`error=pletarky-${{ 'obrazek-nejde': 'fotky-nejde', 'obrazky-nedostupne': 'fotky-nedostupne' }[v.chyba] ?? v.chyba}`);
    return zpet(`saved=pletarky-upleteno${v.bezeZmeny ? '-stejne' : ''}`);
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/fotky/:fid/smazat', async (request, reply) => {
    const p = await akceKusu(request, reply);
    if (!p) return reply;
    const v = await smazatFotkuKusu(sql, p.id, { osloveniId: p.oid, fotka: request.params.fid, uzivatelId: request.user.id, log: request.log });
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Fotka nenalezena');
    return reply.redirect(naKartuPletarek(p.id, v.chyba ? `error=pletarky-${v.chyba}` : 'saved=pletarky-fotka'));
  });

  // Zmenšená fotka kusu na kartu: celá (/doklady/priloha/:pid) má i dva megabajty a bývá
  // jich osm. Strážce ověřil právo a poptávku, ne přílohu: čísla příloh jdou po sobě,
  // proto se hledá jen mezi fotkami kusu téhle poptávky.
  fastify.get('/ucetnictvi/poptavky/:id/prilohy/:pid/nahled', async (request, reply) => {
    const [f] = await sql`
      SELECT path FROM attachments
       WHERE id = ${ciselneId(request.params.pid) ?? 0} AND poptavka_id = ${request.params.id} AND category = ANY(${Object.keys(KATEGORIE_FOTEK_KUSU)})
    `;
    const soubor = f ? await souborFotky(f.path, { nahled: true }) : null;
    if (!soubor) return reply.code(404).send('Fotka nenalezena');
    // Náhled zrovna nejde udělat a jde celá: příště se to zkusí znovu.
    return posliSoubor(reply, { ...soubor, cache: soubor.buf ? 'private, max-age=86400' : 'no-store' });
  });

  // Co má pletařka doplnit, napsal člověk, proto s kontrolou textu jako u dotazů.
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/doplnit', async (request, reply) => {
    const p = await akceKarty(request, reply, { vyrobniKroky: false });
    if (!p) return reply;
    const b = request.body || {};
    const oid = ciselneId(request.params.oid);
    const hodnoty = { text: textPole(b.text) };
    const znovu = (chyba, stav) => neproslo(request, reply, { co: 'doplnit', oid, hodnoty, ...chyba }, stav);
    if (!p.vyrobni_kroky) return znovu({ chyba: CHYBY['pletarky-bez-pletarek'] });
    if (!await pletarkaOsloveni(p.id, oid)) return znovu({ chyba: CHYBY_DOPLNENI['zmenila-se'] }, 404);
    const v = await sPotvrzenim(b, (potvrzeno) => vratitKDoplneni(sql, p.id, {
      osloveniId: oid, ...hodnoty, potvrzeno, videno: videnoZPole(b.videno), uzivatelId: request.user.id, log: request.log,
    }));
    if (v.chyba === 'zkontrolujte' || v.chyba === 'kontakt') return znovu(chybaDotazu(v));
    if (v.chyba) return znovu({ chyba: CHYBY_DOPLNENI[v.chyby?.text ?? v.chyba], pole: v.chyby ? ['text'] : [] });
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    if (v.emaily.chyby.length) return zpet('error=pletarky-doplnit-email');
    return zpet(`saved=pletarky-doplnit${v.bezeZmeny ? '-stejne' : ''}`);
  });

  // ── Balík zákazníkovi ────────────────────────────────────────
  // Jádro src/pletarky-kus.js. Podání čeká na web e-shopu až půl minuty.

  // Poslat zákazníkovi i Zkusit znovu. Po nejistém výsledku podá balík jen s pořadím
  // pokusu, před kterým okno varovalo (nejisty_pokus).
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/poslat-zakaznikovi', async (request, reply) => {
    const p = await akceKarty(request, reply, { sOslovenim: false });
    if (!p) return reply;
    const b = request.body || {};
    const v = await poslatZakaznikovi(sql, p.id, {
      videno: parametr(b.videno), nejistyPokus: b.nejisty_pokus, uzivatelId: request.user.id, log: request.log,
    });
    return reply.redirect(naKartuPletarek(p.id, `balik=${kodProAdresu(v)}`));
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/cislo-zasilky', async (request, reply) => {
    const p = await akceKarty(request, reply, { sOslovenim: false, vyrobniKroky: false });
    if (!p) return reply;
    const hodnoty = { cislo: parametr(request.body?.cislo).replace(/\0/g, '') };
    const znovu = (chyba) => neproslo(request, reply, { co: 'cislo', hodnoty, chyba, pole: ['cislo'] });
    if (!p.vyrobni_kroky) return znovu(CHYBY['pletarky-bez-pletarek']);
    const v = await zapsatCisloZasilky(sql, p.id, { ...hodnoty, uzivatelId: request.user.id, log: request.log });
    if (v.chyba) return znovu(CHYBY_CISLA[v.chyba]);
    return reply.redirect(naKartuPletarek(p.id, `saved=pletarky-cislo${v.bezeZmeny ? '-stejne' : ''}`));
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/vydejni-misto', async (request, reply) => {
    const p = await akceKarty(request, reply, { sOslovenim: false });
    if (!p) return reply;
    const b = request.body || {};
    const v = await zmenitVydejniMisto(sql, p.id, {
      mistoId: parametr(b.misto_id), mistoNazev: parametr(b.misto_nazev), uzivatelId: request.user.id, log: request.log,
    });
    const dotaz = v.chyba ? `error=pletarky-${{ neplatne: 'misto-neplatne', probiha: 'balik-probiha' }[v.chyba] ?? v.chyba}`
      : `saved=pletarky-misto${v.bezeZmeny ? '-stejne' : ''}`;
    return reply.redirect(naKartuPletarek(p.id, dotaz));
  });

  fastify.post('/ucetnictvi/poptavky/:id/pletarky/:oid/poslat-cislo', async (request, reply) => {
    const p = await akceKarty(request, reply);
    if (!p) return reply;
    const v = await poslatCisloZnovu(sql, request.params.oid, { poptavkaId: p.id, log: request.log });
    if (v.chyba === 'nenalezeno') return reply.code(404).send('Oslovení nenalezeno');
    const dotaz = v.chyba === 'konflikt' ? 'error=pletarky-zmenila-se' : v.chyba ? `error=pletarky-cislo-${v.chyba}` : 'saved=pletarky-cislo-poslano';
    return reply.redirect(naKartuPletarek(p.id, dotaz));
  });

  // Štítek na výrobek k vytištění: složení, péče, číslo zakázky a výrobce. Dává se k přízi
  // a pletařka ho přišije do kusu. Stránka nic neukládá ani neposílá, složení vyplní obsluha.
  fastify.get('/ucetnictvi/poptavky/:id/stitek-vyrobku', async (request, reply) => {
    const [[p], [firma = {}], [z]] = await Promise.all([
      sql`
        SELECT p.id, p.cislo, s.name AS znacka, s.email_reply_to, s.support_email
          FROM poptavky p JOIN shop_poptavky e ON e.shop_id = p.shop_id AND e.vyrobni_kroky JOIN shops s ON s.id = p.shop_id
         WHERE p.id = ${request.params.id}
      `,
      sql`SELECT name, address, zip, city FROM company_settings LIMIT 1`,
      nactiZakazky(sql, { poptavkaIds: [request.params.id], iNezaplacene: true }),
    ]);
    if (!p) return reply.code(404).send('Štítek nenalezen');
    return reply.view('pages/accounting/stitek-vyrobku.ejs', {
      pageTitle: `Štítek na výrobek ${p.cislo}`, currentPath: CESTA, user: request.user, poptavka: p,
      // Příze ze závazného potvrzení, jinak z nabídky: název × počet, řádek na každou.
      prize: (z?.potvrzeni?.prize ?? z?.prize?.text ?? '').split('\n').map(r => r.trim()).filter(Boolean),
      firmaChybi: !(firma.name && firma.address && firma.zip && firma.city), smiFirmu: request.user.can('nastaveni.firma'),
      vyrobce: [firma.name, firma.address, [formatPsc(firma.zip), firma.city].filter(Boolean).join(' '), brandReplyTo(p)].filter(Boolean),
      extraJs: '<script src="/static/js/stitek-vyrobku.js"></script>',
    }, { layout: 'layouts/base.ejs' });
  });

  // Podací štítek balíku s hotovým kusem, A6 na šířku. Štítek objednávky leží pod
  // objednávkami, kam obsluha poptávek nemusí mít právo; tady platí právo a rozsah
  // poptávky a vydá se jen u zakázky na míru.
  fastify.get('/ucetnictvi/poptavky/:id/stitek', async (request, reply) => {
    const [z] = await nactiZakazky(sql, { poptavkaIds: [request.params.id], iNezaplacene: true });
    const cislo = z && balikNeseKus(z) ? cisloKusu(z) : '';
    if (!cislo) return reply.code(404).send('Štítek nenalezen');
    try {
      const pdf = await podaciStitek(cislo, { log: request.log });
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `inline; filename="stitek-${cislo}.pdf"`);
      return reply.send(pdf);
    } catch (err) {
      request.log.error({ err, poptavka: z.poptavka_id }, 'Štítek balíku zákazníkovi se nepodařilo stáhnout');
      return reply.code(502).send('Štítek se nepodařilo stáhnout. Zkuste to za chvíli. Když jste zásilku založili jinde než v našem účtu Zásilkovny, stáhněte ho tam.');
    }
  });

  // ── Dotazy pletařek ──────────────────────────────────────────
  // Jádro src/pletarky-otazky.js: kdo se smí ptát a komu jde odpovědět, hlídá
  // jen ono (podmínka „ve hře“), proto bez jenSpolupracujici: vybraná
  // zakázku dokončí, i když už nespolupracuje. Pole formulářů: osloveni, text
  // a externi_id (Zapsat dotaz); odpoved, komu (ji | vsem) a text_ostatnim
  // (Odpovědět); text (Zeptat se zákazníka); potvrzeno a nalezy po varování.

  /** Otisky nálezů kontroly textu: formulář si je po varování nese, aby potvrzení platilo jen pro ně. */
  const otiskyNalezu = (nalezy) => nalezy
    .map(n => createHash('sha256').update(JSON.stringify([n.pole, n.druh, n.text])).digest('hex').slice(0, 16));

  /**
   * Odešle text přes jádro. „Text je v pořádku, odeslat“ platí jen pro nálezy,
   * které karta vypsala: po další změně textu nebo příjemce může přibýt nový
   * (jméno pletařky v odpovědi pro všechny) a ten obsluha musí vidět první.
   */
  async function sPotvrzenim(telo, odesli) {
    const v = await odesli(false);
    if (v.chyba !== 'zkontrolujte' || parametr(telo.potvrzeno) !== '1') return v;
    const videne = new Set(parametr(telo.nalezy).split(' '));
    return otiskyNalezu(v.nalezy).every(o => videne.has(o)) ? odesli(true) : v;
  }

  /** Neúspěch jádra dotazů pro kartu: věta, chybná pole, nálezy a co je uložené. */
  function chybaDotazu(v) {
    if (v.chyba === 'neplatna-data') {
      const pole = Object.keys(v.chyby);
      return { pole, chyba: pole.map(k => (k === 'externiId' ? DOTAZ_ZNOVU.neplatne : CHYBY_OTAZEK[k])).join(' ') };
    }
    if (v.chyba === 'externi-id-obsazeno') return { pole: ['externiId'], chyba: DOTAZ_ZNOVU.obsazeno };
    if (v.chyba === 'zkontrolujte') {
      return { chyba: DUVODY_OTAZEK.zkontrolujte, pole: [...new Set(v.nalezy.map(n => n.pole))], nalezy: v.nalezy, klic: otiskyNalezu(v.nalezy).join(' ') };
    }
    const { chyba, duvod, pole = [], ...stav } = v;
    return { chyba: DUVODY_OTAZEK[duvod || chyba], pole, stav, kontakt: chyba === 'kontakt' };
  }

  /**
   * Společný začátek odpovědi a dotazu zákazníkovi: poptávka z adresy a tvar
   * :qid. Dotaz jiné poptávky nebo smazaný (pletařka zrušila registraci)
   * jádro nenajde a karta se vrátí se stavem 404 a s napsaným textem.
   */
  async function akceDotazu(request, reply) {
    if (!jeVerejneId(request.params.qid)) {
      reply.code(404).send('Dotaz nenalezen');
      return null;
    }
    return akceKarty(request, reply, { sOslovenim: false, vyrobniKroky: false });
  }
  const stavChyby = (v) => (v.chyba === 'nenalezeno' ? 404 : 422);

  // Zapsat dotaz…: dotaz z e-mailu nebo telefonu, jde i bez značky e-shopu.
  fastify.post('/ucetnictvi/poptavky/:id/pletarky/otazka', async (request, reply) => {
    const p = await akceKarty(request, reply, { sOslovenim: false, vyrobniKroky: false });
    if (!p) return reply;
    const b = request.body || {};
    const oid = ciselneId(parametr(b.osloveni));
    const hodnoty = { osloveni: oid, text: textPole(b.text), externiId: parametr(b.externi_id) };
    const znovu = (chyba) => neproslo(request, reply, { co: 'zapsat', hodnoty, ...chyba });
    if (!p.vyrobni_kroky) return znovu({ chyba: CHYBY['pletarky-bez-pletarek'] });
    if (!oid) return znovu({ chyba: 'Vyberte pletařku, která se ptá.', pole: ['osloveni'] });
    const v = await zapsatOtazku(sql, {
      osloveniId: oid, poptavkaId: p.id, text: hodnoty.text, externiId: hodnoty.externiId, zapsal: request.user.id, log: request.log,
    });
    if (v.chyba) return znovu(chybaDotazu(v));
    return reply.redirect(naKartuPletarek(p.id, 'saved=pletarky-dotaz'));
  });

  fastify.post('/ucetnictvi/poptavky/:id/otazky/:qid/odpoved', async (request, reply) => {
    const p = await akceDotazu(request, reply);
    if (!p) return reply;
    const b = request.body || {};
    const { qid } = request.params;
    const komu = parametr(b.komu);
    const hodnoty = { odpoved: textPole(b.odpoved), komu, textOstatnim: b.text_ostatnim === undefined ? null : textPole(b.text_ostatnim) };
    const znovu = (chyba, stav) => neproslo(request, reply, { co: 'odpoved', qid, hodnoty, ...chyba }, stav);
    if (!p.vyrobni_kroky) return znovu({ chyba: CHYBY['pletarky-bez-pletarek'] });
    const v = await sPotvrzenim(b, (potvrzeno) => odpovedetNaOtazku(sql, {
      otazka: qid, poptavkaId: p.id, odpoved: hodnoty.odpoved, proVsechny: { ji: false, vsem: true }[komu],
      textOstatnim: hodnoty.textOstatnim, potvrzeno, uzivatelId: request.user.id, log: request.log,
    }));
    if (v.chyba) return znovu(chybaDotazu(v), stavChyby(v));
    // E-maily ostatním běží na pozadí (v.pozadi), neodeslané zapíše jádro do historie.
    const zpet = (dotaz) => reply.redirect(naKartuPletarek(p.id, dotaz));
    if (v.bezeZmeny) return zpet('saved=pletarky-dotaz-odpoved-stejna');
    if (!v.email) return zpet(v.ostatnim ? 'error=pletarky-dotaz-email-vsem' : 'error=pletarky-dotaz-email');
    return zpet(v.ostatnim ? 'saved=pletarky-dotaz-odpoved-vsem' : 'saved=pletarky-dotaz-odpoved');
  });

  fastify.post('/ucetnictvi/poptavky/:id/otazky/:qid/zakaznikovi', async (request, reply) => {
    const p = await akceDotazu(request, reply);
    if (!p) return reply;
    const b = request.body || {};
    const { qid } = request.params;
    const hodnoty = { text: textPole(b.text) };
    const znovu = (chyba, stav) => neproslo(request, reply, { co: 'zakaznikovi', qid, hodnoty, ...chyba }, stav);
    if (!p.vyrobni_kroky) return znovu({ chyba: CHYBY['pletarky-bez-pletarek'] });
    const v = await sPotvrzenim(b, (potvrzeno) => zeptatSeZakaznika(sql, {
      otazka: qid, poptavkaId: p.id, text: hodnoty.text, potvrzeno, uzivatelId: request.user.id, log: request.log,
    }));
    if (v.chyba) return znovu(chybaDotazu(v), stavChyby(v));
    return reply.redirect(naKartuPletarek(p.id, 'saved=pletarky-dotaz-zakaznikovi'));
  });

  // ── Vazba na kontakt v CRM ───────────────────────────────────
  // Přiřadit jde jen existující kontakt; nový kontakt z poptávky nevzniká
  // (vznikne až objednávkou). Prázdná hodnota vazbu zruší.
  fastify.post('/ucetnictvi/poptavky/:id/kontakt', async (request, reply) => {
    const id = request.params.id;
    if (!request.user.can('crm.kontakty')) return reply.code(403).send('Přiřadit kontakt smí jen ten, kdo vidí kontakty v CRM.');
    const [p] = await sql`SELECT id, crm_contact_id FROM poptavky WHERE id = ${id}`;
    if (!p) return reply.code(404).send('Poptávka nenalezena');

    const kontaktId = parametr((request.body || {}).kontakt);
    let kontakt = null;
    if (kontaktId) {
      [kontakt] = await sql`SELECT id, company_id FROM crm_contacts WHERE id = ${kontaktId}`;
      if (!kontakt) return reply.redirect(adresa(id, 'error=kontaktCrm'));
    }
    if ((kontakt?.id ?? null) === p.crm_contact_id) return reply.redirect(adresa(id));

    await sql.begin(async tx => {
      await tx`
        UPDATE poptavky SET crm_contact_id = ${kontakt?.id ?? null}, crm_company_id = ${kontakt?.company_id ?? null},
                            modified_by = ${request.user.id}, modified_at = NOW()
         WHERE id = ${id}
      `;
      await zapisUdalost(tx, id, 'kontakt',
        kontakt ? 'Ručně přiřazeno ke kontaktu v CRM' : 'Vazba na kontakt v CRM zrušena',
        { contact_id: kontakt?.id ?? null, puvodni: p.crm_contact_id }, request.user.id);
    });
    return reply.redirect(adresa(id, 'saved=kontakt'));
  });

  // ── Přílohy ──────────────────────────────────────────────────
  fastify.post('/ucetnictvi/poptavky/:id/prilohy', async (request, reply) => {
    const id = request.params.id;
    const [p] = await sql`SELECT id FROM poptavky WHERE id = ${id}`;
    if (!p) return reply.code(404).send('Poptávka nenalezena');

    const { fields, soubory } = await nactiFormular(request);
    if (!soubory.length) return reply.redirect(adresa(id, 'error=soubor'));
    const kategorie = KATEGORIE_PRILOH_POPTAVKY[fields.category] ? fields.category : 'podklad';
    await ulozPrilohy(request, id, soubory, kategorie);
    return reply.redirect(adresa(id, 'saved=prilohy'));
  });

  fastify.post('/ucetnictvi/poptavky/:id/prilohy/:pid/smazat', async (request, reply) => {
    const id = request.params.id;
    const pid = Number(request.params.pid);
    if (!Number.isInteger(pid) || pid <= 0) return reply.code(400).send('Neplatné ID přílohy.');
    // Fotky hotového kusu patří k zakázce pletařky, ne mezi přílohy. Maže je jen smazatFotkuKusu().
    const [priloha] = await sql`
      SELECT id FROM attachments WHERE id = ${pid} AND poptavka_id = ${id} AND category <> ALL(${Object.keys(KATEGORIE_FOTEK_KUSU)})
    `;
    if (!priloha) return reply.code(404).send('Příloha nenalezena');
    await removeAttachment(sql, pid);
    request.log.info({ poptavka: id, prilohaId: pid, userId: request.user.id }, 'příloha poptávky smazána');
    return reply.redirect(adresa(id, 'saved=priloha'));
  });

  // ── Smazání ──────────────────────────────────────────────────
  // Kontrola a mazání pod zámkem poptávky a jejích nabídek (zamkniNabidky
  // pořadí): souběžné schválení nebo odeslání počká a po smazání už nic
  // nenajde. Soubory příloh až po úspěšném zápisu.
  //
  // Potom oslovení, dřív než přílohy: smazání profilu pletařky je drží taky a kvůli
  // cizímu klíči přepisuje fotky jejího kusu, opačné pořadí by se s ním zablokovalo.
  // Poptávku, kterou drží objednávka, nabídka, smlouva nebo odměna, odmítne ještě před nimi:
  // schválená nabídka může mít pletařku za příjemce balíku a smazání profilu pak čeká
  // na ni. Smlouva i odměna vznikají jen pod zámkem poptávky, takže mezitím nepřibudou,
  // a smazání profilu smlouvu nejvýš přesune do archivu. Tam jdou nejdřív i odpovědi ostatních
  // pletařek, které odsouhlasily podmínky spolupráce.
  fastify.post('/ucetnictvi/poptavky/:id/smazat', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await sql.begin(async tx => {
      const [p] = await tx`SELECT id, cislo, shop_id, shop_order_id FROM poptavky WHERE id = ${id} FOR UPDATE`;
      if (!p) return null;
      const nabidky = await tx`SELECT id, stav, odesila_od FROM nabidky WHERE poptavka_id = ${id} ORDER BY id FOR UPDATE`;
      const prekazka = prekazkaSmazani(p, nabidky, {
        smlouvaDo: await smlouvaPoptavkyDo(tx, p), odmena: await maNevyrizenouOdmenu(tx, { poptavkaId: id }),
      });
      if (prekazka) return { prekazka };
      await tx`SELECT id FROM poptavky_pletarky WHERE poptavka_id = ${id} ORDER BY id FOR UPDATE`;
      // Pletařka na poptávku čeká nebo ji plete: nejdřív zrušit (dostanou zprávu).
      if (await maOtevreneOsloveni(tx, id)) return { prekazka: 'pletarky' };
      await archivujPoptavku(tx, id);
      const soubory = (await tx`SELECT path FROM attachments WHERE poptavka_id = ${id}`).map(x => x.path);
      // Přílohy, řádky košíku, rozpracované a uzavřené nabídky, oslovení i historie
      // jdou s poptávkou (ON DELETE CASCADE).
      await tx`DELETE FROM poptavky WHERE id = ${id}`;
      // Soubor, na který ještě něco ukazuje, zůstane.
      const drzene = new Set((await tx`SELECT path FROM attachment_files WHERE path = ANY(${soubory})`).map(x => x.path));
      return { p, soubory: soubory.filter(c => !drzene.has(c)), priloh: soubory.length };
    });

    if (!vysledek) return reply.code(404).send('Poptávka nenalezena');
    if (vysledek.prekazka) return reply.redirect(adresa(id, `smazatError=${vysledek.prekazka}`));
    for (const cesta of vysledek.soubory) await deleteAttachment(cesta);
    // Do logu jen číslo a e-shop, žádné osobní údaje.
    request.log.info({ poptavka: id, cislo: vysledek.p.cislo, shopId: vysledek.p.shop_id,
      priloh: vysledek.priloh, userId: request.user.id }, 'poptávka smazána');
    return reply.redirect(`${CESTA}?smazano=1`);
  });
}
