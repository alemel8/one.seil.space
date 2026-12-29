// CRM → Pletařky: seznam se záložkami a filtry, ruční založení, detail
// v režimu tužka → pole → Uložit, ukázky práce a práce z účtu, ruční
// potvrzení e-mailu, pozvánka k nastavení hesla, smazání profilu a Archiv smluv.
//
// Jádro (číselníky, dotazy, zápisy) je v src/pletarky.js, práce z účtu
// v src/pletarky-reference.js, pozvánka v src/pletarky-pozvanka.js, archiv
// v src/pletarky-archiv.js. Tady je jen to, co patří k obrazovkám.
//
// Právo crm.pletarky hlídá strážce matice podle cesty (src/access.js). Celé
// ukázky a fotky prací se stahují přes /doklady/priloha se stejným právem,
// na stránkách jsou jejich zmenšené náhledy (…/prilohy/:aid/nahled).
// Osobní údaje: do logu jen id (pletařka, kontakt, e-shop, příloha, práce,
// záznam archivu, uživatel), nikdy jméno, e-mail, telefon ani text práce.
//
// Štítky Zásilkovny pro balík od e-shopu pletařce (příze, materiál)
// (migrace 101, src/stitky-pletarek.js), jsou karta na detailu.
//
// Souhlas s Podmínkami spolupráce dává pletařka v účtu e-shopu. Když ho pošle
// e-mailem, zapíše ho obsluha v kartě Podmínky spolupráce (src/pletarky-smlouva.js).
//
// Údaje k výplatě (adresa, datum narození, číslo účtu, src/pletarky-odmeny.js)
// vidí a zapisuje jen ten, kdo má právo na Odměny pletařkám. Do logu, adresy ani
// hlášky nejdou.
//
// Detail ukazuje i historii oslovení poptávkami (etapa 2, migrace 066), ale
// jen tomu, kdo má právo k Poptávkám, a jen poptávky v jeho rozsahu
// (rozsahPoptavek v src/poptavky.js, jako seznam poptávek). Záznam vyřazené
// pletařky (profil smazaný) ji nemá: historie poptávky u ní místo jména píše
// „pletařka zrušila registraci“, jméno záznamu se k poptávkám nesmí dohledat.

import path from 'node:path';
import { existsSync } from 'node:fs';
import { getDb } from '../db.js';
import { MEDIA_DIR } from '../attachments.js';
import { rezimUprav } from '../upravy.js';
import { jenDatum, prazskeDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { jeVerejneId } from '../verejne-id.js';
import { zalozka } from '../zalozky.js';
import { PRAVO_POPTAVKY, rozsahPoptavek, typSouboru } from '../poptavky.js';
import { STAVY_OSLOVENI } from '../pletarky-rozeslani.js';
import { podminkyVCrm } from '../pletarky-karta.js';
import { posliZmenuUctu, procOdmenaNejde, udajeKVyplate, ulozUdaje } from '../pletarky-odmeny.js';
import { ulozSouhlas } from '../pletarky-smlouva.js';
import { chybiUdaje, druhDokladu } from '../pletarky-vyplata.js';
import { DRUHY_ARCHIVU, pocetArchivu, seznamArchivu, smazatZArchivu, zustaneVArchivu } from '../pletarky-archiv.js';
import {
  DOVEDNOSTI, KAPACITY, STAVY_PLETAREK, ZALOZKY_PLETAREK, ZDROJE_PLETAREK, KATEGORIE_PRILOH_PLETARKY,
  TYPY_UKAZKY, LIMITY_PLETARKY, LHUTA_MESICU, NOVE_DNI, NAKUPY_DNI,
  seznamPletarek, poctyPletarek, pletarkaDetail, ulozPletarku, potvrdEmail, smazatPletarku,
  pridejUkazku, smazatUkazku, eshopyPletarek, zalozeniZFormulare, zalozPletarkuObsluhou, poctyZakazek, maPletarky,
} from '../pletarky.js';
import { ciselneId } from '../pletarky-podminky.js';
import { nahledFotky } from '../pletarky-fotky.js';
import { praceProObsluhu, smazatPraci } from '../pletarky-reference.js';
import { poslatPozvanku, prekazkaPozvanky } from '../pletarky-pozvanka.js';
import { posliSoubor } from './documents.js';
import { rozsahEshopu, vidiEshop } from '../rozsah-eshopu.js';
import {
  LIMITY_STITKU, STAVY_STITKU, jeNejisty, novyKlic, pdfStitku, stitkyPletarky, udajeStitkuZFormulare,
  vychoziHodnotyStitku, vytvorStitek, zahoditStitek, zakazkyProStitek, zrusitStitek,
} from '../stitky-pletarek.js';

export const CESTA = '/crm/pletarky';
const ARCHIV = `${CESTA}/archiv`;

/** Delší strana náhledu fotky na stránkách (políčko 96 px, i na jemném displeji). */
const HRANA_NAHLEDU = 480;

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí). Nic se neuložilo.',
  'vydejni-misto': 'ID výdejního místa jsou jen číslice (číslo pobočky Zásilkovny). Nic se neuložilo.',
  'smazat-po': 'Vyplňte, do kdy se má profil smazat. Bez data by nikdy nepřišel na řadu. Nic se neuložilo.',
  'smazat-po-lhute': 'Smazat nejpozději může být nejvýš 2 roky od registrace, nebo datum, které je uložené teď. Nic se neuložilo.',
  ciselnik: 'Vybraná dovednost, kapacita nebo stav není v nabídce. Nic se neuložilo.',
  dlouhe: 'Některý údaj je příliš dlouhý. Nic se neuložilo.',
  neplatne: 'Některý údaj má neplatný tvar. Nic se neuložilo.',
  'profil-smazan': 'Profil je smazaný, zůstal jen záznam vyřazené pletařky. Upravit ani doplnit ho nejde.',
  'zaznam-lhuta': 'Záznam vyřazené pletařky půjde smazat až po lhůtě uchování. Do té doby brání nové registraci se slevou.',
  'aktivni-zakazka': 'Pletařka má rozpracovanou zakázku nebo nevyplacenou odměnu. Profil půjde smazat, až bude poptávka hotová nebo zrušená a odměna vyplacená. Když už to tak je, zkuste to za 10 minut, dokončuje se ještě doklad nebo závazné potvrzení.',
  soubor: 'Vyberte aspoň jeden obrázek.',
  typ: 'Ukázka práce musí být obrázek JPEG, PNG nebo WebP. Jiné soubory se nenahrály.',
  velky: 'Soubor je větší než 20 MB, nenahrál se.',
  necitelny: 'Některý obrázek nejde přečíst nebo má příliš velké rozlišení, neuložil se. Uložte ho jako JPG a nahrajte znovu.',
  nahrani: 'Některou ukázku se nepodařilo uložit. Zkuste to znovu.',
  'bez-pletarek': 'E-shop nemá zapnuté pletařky (Nastavení → Eshopy → Poptávky → Výrobní kroky). Nic se neuložilo.',
  'podminky-kopie': 'Souhlas je zapsaný, ale e-mail s kopií pletařce neodešel. Zapište ho za chvíli stejně ještě jednou, kopie se jí pošle znovu.',
  existuje: 'Pletařka s tímto e-mailem už v CRM je, tady ji máte. Druhou jsem nezakládal.',
  'stitek-nejisty': 'Zásilkovna neodpověděla včas, není jisté, jestli zásilka vznikla. Najděte ji v klientské sekci Zásilkovny podle čísla objednávky u štítku: když tam je, zrušte ji tam; pak záznam zahoďte a vytvořte štítek znovu.',
  'stitek-pdf': 'Štítek se ze Zásilkovny nepodařilo stáhnout. Zkuste to za chvíli znovu.',
  'stitek-nejde-zrusit': 'Zásilkovna zásilku zrušit nedovolila: balík už nejspíš převzala.',
  'stitek-zruseni': 'Zásilkovna zrušení odmítla. Zkuste to znovu, případně zásilku zrušte v klientské sekci Zásilkovny.',
  'stitek-zruseni-nejiste': 'Zásilkovna neodpověděla, není jisté, jestli zásilku zrušila. Zkuste Zrušit za chvíli znovu: když už zrušená je, štítek se tak označí.',
  'stitek-stav': 'Štítek je v jiném stavu, než stránka ukazovala. Načetl jsem aktuální stav.',
};

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  zalozeno: 'Pletařka založena i s účtem v e-shopu. Heslo si nastaví z pozvánky, pošlete jí ji tlačítkem Poslat pozvánku k heslu.',
  'zalozeno-ucet': 'Pletařka založena k účtu, který už v e-shopu byl. Jméno, telefon i heslo zůstaly podle účtu; když heslo nemá, pošlete jí pozvánku k heslu.',
  email: 'E-mail potvrzen ručně',
  ukazky: 'Ukázky práce nahrány',
  ukazka: 'Fotka smazána',
  prace: 'Práce smazána i s fotkami',
  zaznam: 'Profil smazán. Zůstal jen záznam vyřazené pletařky (stav a lhůta, bez osobních údajů profilu), který brání nové registraci se slevou.',
  'zaznam-archiv': 'Profil smazán. Zůstal jen záznam vyřazené pletařky (stav a lhůta, bez osobních údajů profilu), který brání nové registraci se slevou. Smlouvy a nabídky jsou v Archivu smluv.',
  podminky: 'Souhlas s podmínkami je zapsaný, pletařce odešla kopie e-mailem.',
  stitek: 'Zásilka v Zásilkovně vytvořena. Vytiskněte štítek (PDF v seznamu), nalepte ho na balík a podejte ho na kterémkoli místě Zásilkovny.',
  'stitek-znovu': 'Tento formulář už odešel dřív, druhou zásilku jsem nezakládal. Štítek najdete v seznamu.',
  'stitek-zrusen': 'Zásilka zrušena, Zásilkovna ji nebude účtovat.',
  'stitek-zahozen': 'Záznam štítku zahozen.',
};

// Štítek: hláška ve formuláři, který se po chybě otevře znovu s vyplněnými údaji.
const CHYBY_STITKU = {
  __proto__: null,
  klic: 'Formulář vypršel. Zkontrolujte údaje a odešlete ho znovu.',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  jmeno: 'Vyplňte jméno i příjmení příjemce, Zásilkovna bez příjmení zásilku nepřijme.',
  kontakt: 'Vyplňte e-mail nebo telefon příjemce, jinak mu Zásilkovna nedá vědět, že balík čeká.',
  email: 'E-mail příjemce nemá platný tvar.',
  telefon: 'Telefon může mít jen číslice, mezery a znaky + ( ) / - a aspoň 9 číslic.',
  misto: 'Vyberte výdejní místo na mapě Zásilkovny.',
  hodnota: `Hodnota zásilky musí být kladná částka v Kč, nejvýš ${LIMITY_STITKU.hodnotaMax.toLocaleString('cs-CZ')} Kč.`,
  hmotnost: `Hmotnost musí být kladná, v kilogramech (třeba 0,8), nejvýš ${LIMITY_STITKU.hmotnostMax} kg.`,
  zakazka: 'Vybraná zakázka už k pletařce nepatří (nebo ji nevidíte). Vyberte jinou, nebo vyplňte příjemce ručně.',
  odesilatel: 'E-shop pletařky nemá vyplněnou adresu (Nastavení → Eshopy → Základní), podle ní se u Zásilkovny pozná odesílatel.',
  heslo: 'Serveru chybí PACKETA_API_PASSWORD, zásilku nejde založit.',
  'profil-smazan': 'Profil je smazaný, štítek pro něj nejde vytvořit.',
};

// Souhlas z e-mailu: hláška ve formuláři, který se po chybě otevře znovu s vyplněnými údaji.
const CHYBY_SOUHLASU = {
  __proto__: null,
  verze: 'Vyplňte, které znění podmínek odsouhlasila. Nemůže být novější než její e-mail.',
  kdy: 'Vyplňte den jejího e-mailu, nejpozději dnešní.',
  policka: 'Souhlas platí, jen když v e-mailu potvrzuje všechno, co je ve formuláři. Když něco chybí, napište jí, ať to doplní.',
};

const PRAVO_ODMENY = 'ucetnictvi.odmeny-pletarek';

/** Výsledek zápisu údajů k výplatě podle ?vyplata=: [tón hlášky, text]. */
const VYPLATA = {
  __proto__: null,
  ulozeno: ['ok', 'Údaje k výplatě jsou uložené.'],
  email: ['ok', 'Údaje k výplatě jsou uložené. Pletařce odešel e-mail, že se změnilo číslo účtu.'],
  'bez-emailu': ['varovani', 'Údaje k výplatě jsou uložené, ale e-mail o změně čísla účtu pletařce neodešel. Dejte jí o změně vědět sami.'],
};

/** Údaje k výplatě: co je u pole špatně, podle kódu z ulozUdaje(). */
const CHYBY_UDAJU = {
  povinne: { jmeno: 'Napište jméno a příjmení.', ulice: 'Napište ulici a číslo.', mesto: 'Napište obec.', psc: 'Napište PSČ.', narozeni: 'Vyplňte datum narození.', ucet: 'Napište číslo účtu.' },
  neplatne: { psc: 'PSČ má pět číslic.', narozeni: 'Vyplňte skutečné datum narození.', ucet: 'Tohle číslo účtu neexistuje, je v něm překlep. Opište ho znovu i s kódem banky, třeba 19-2000145399/0800.' },
};
const chybaUdaje = (pole, kod) => (kod === 'dlouhe' ? 'Je to moc dlouhé, zkraťte to.' : CHYBY_UDAJU[kod]?.[pole] ?? 'Zkontrolujte tohle pole.');

/** Proč pozvánka nemůže odejít ze strany One SEIL (prekazkaPozvanky). Tlačítko na detailu to řekne místo sebe. */
const PREKAZKY_POZVANKY = {
  __proto__: null,
  'chybi-adresa': 'E-shop nemá vyplněnou adresu (Nastavení → Eshopy → Základní), pozvánku není kam poslat.',
  'bez-pletarek': 'E-shop nemá zapnuté pletařky (Nastavení → Eshopy → Poptávky → Výrobní kroky), pozvánka by profil nenašla.',
  'chybi-tajemstvi': 'E-shop nemá tajemství pro volání e-shopu (Nastavení → Eshopy → Napojení e-shopu), bez něj pozvánka neodejde.',
};

/** Výsledek pozvánky podle ?pozvanka=: [tón hlášky, text]. */
const POZVANKA = {
  __proto__: null,
  odeslana: ['ok', 'Pozvánka k nastavení hesla odešla. Odkaz v ní platí 14 dní, dřívější odkazy přestaly platit.'],
  'ma-heslo': ['info', 'Heslo už má, pozvánka neodešla. Když ho zapomněla, ať si při přihlášení do e-shopu klikne na Zapomenuté heslo.'],
  nenalezeno: ['chyba', 'E-shop nenašel účet s profilem pletařky, pozvánka neodešla. Zkontrolujte, že je účet v e-shopu registrovaný a aktivní; u právě založené pletařky to zkuste za pár minut.'],
  'bez-pozvanek': ['chyba', 'E-shop pozvánky zatím neumí (adresu /api/auth/pozvanka nezná), pozvánka neodešla.'],
  limit: ['chyba', 'E-shop teď další pozvánku nepustí (limit odeslaných e-mailů). Zkuste to později.'],
  'spatne-tajemstvi': ['chyba', 'E-shop nepřijal tajemství: tajemství v nastavení e-shopu (Napojení e-shopu) a WEBHOOK_SECRET v e-shopu se liší. Pozvánka neodešla.'],
  'eshop-bez-tajemstvi': ['chyba', 'E-shop nemá nastavené tajemství (WEBHOOK_SECRET), pozvánky nepřijímá. Vložte do něj tajemství z nastavení e-shopu v One SEIL.'],
  'email-neodesel': ['chyba', 'E-mail s pozvánkou z e-shopu neodešel a dřívější odkazy přestaly platit. Zkuste to za chvíli znovu.'],
  'seil-nedostupny': ['chyba', 'E-shop si nedokázal ověřit účet pletařky v One SEIL, pozvánka neodešla. Zkuste to za chvíli znovu; když to nepomůže, zkontrolujte v e-shopu SEIL_API_URL a SEIL_API_KEY.'],
  presmerovani: ['chyba', 'Adresa e-shopu v nastavení přesměrovává jinam, pozvánka neodešla. Opravte adresu e-shopu (Nastavení → Eshopy → Základní).'],
  'casovy-limit': ['chyba', 'E-shop neodpověděl včas, není jisté, jestli pozvánka odešla. Zkuste to za chvíli znovu, nový odkaz zruší ten předchozí.'],
  nedostupny: ['chyba', 'E-shop teď není dostupný, pozvánka neodešla. Zkuste to za chvíli znovu.'],
  chyba: ['chyba', 'E-shop pozvánku nepřijal kvůli neočekávané chybě. Zkuste to později.'],
  brzy: ['info', 'Pozvánka odešla před chvílí. Jestli ji chcete poslat znovu, zkuste to za minutu.'],
  'chybi-adresa': ['chyba', PREKAZKY_POZVANKY['chybi-adresa']],
  'bez-pletarek': ['chyba', PREKAZKY_POZVANKY['bez-pletarek']],
  'chybi-tajemstvi': ['chyba', PREKAZKY_POZVANKY['chybi-tajemstvi']],
  nespolupracuje: ['chyba', 'Pletařka nespolupracuje, pozvánka pro pletařky se jí neposílá. K zákaznickému účtu se dostane přes Zapomenuté heslo.'],
  ucet: ['chyba', 'Účet pletařky v e-shopu není registrovaný a aktivní, pozvánka by nikam nevedla.'],
  zaznam: ['chyba', 'Profil je smazaný, pozvánka se neposílá.'],
  'bez-emailu': ['chyba', 'Kontakt pletařky nemá e-mail, pozvánku není kam poslat.'],
};

// Ruční založení: hláška v modalu, který se po chybě otevře znovu s vyplněnými údaji.
const CHYBY_ZALOZENI = {
  __proto__: null,
  eshop: 'Vyberte e-shop, ke kterému pletařka patří.',
  email: 'Vyplňte platný e-mail pletařky. Podle něj se najde nebo založí účet v e-shopu a přijde na něj pozvánka k heslu.',
  jmeno: 'Vyplňte jméno pletařky.',
  telefon: 'Telefon může mít jen číslice, mezery a znaky + ( ) / - a aspoň 9 číslic.',
  souhlas: 'Vyplňte, jak a kdy pletařka dala souhlas (třeba „telefonicky“ nebo „osobně na trhu“, den je v poli Den souhlasu). Bez toho ji založit nejde.',
  'souhlas-den': 'Den souhlasu musí být skutečný kalendářní den, nejpozději dnes.',
  ico: 'IČO neprošlo kontrolou (osm číslic s kontrolní číslicí).',
  'vydejni-misto': 'ID výdejního místa jsou jen číslice (číslo pobočky Zásilkovny).',
  ciselnik: 'Vybraná dovednost nebo kapacita není v nabídce.',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  neplatne: 'Některý údaj má neplatný tvar.',
  'uz-pletarka': 'Účet s tímto e-mailem už profil pletařky má, nebo po ní zůstal záznam vyřazené pletařky. Najdete ji v seznamu na záložce Všechny.',
};

/** Kód hlášky z chyb normalizujPole() (detail) – ukáže se jedna. */
function kodChyby(chyby) {
  if (chyby.smazat_po === 'po-lhute') return 'smazat-po-lhute';
  if (chyby.smazat_po) return 'smazat-po';
  if (chyby.ico) return chyby.ico === 'ico' ? 'ico' : 'neplatne';
  if (chyby.vydejni_misto_id === 'jen-cislice') return 'vydejni-misto';
  if (Object.values(chyby).includes('dlouhe')) return 'dlouhe';
  if (chyby.dovednosti || chyby.kapacita || chyby.stav) return 'ciselnik';
  return 'neplatne';
}

/** Kód hlášky z chyb zalozeniZFormulare() (modal ručního založení). */
function kodZalozeni(chyby) {
  if (chyby.email) return 'email';
  if (chyby.jmeno === 'povinne') return 'jmeno';
  if (chyby.telefon) return 'telefon';
  if (chyby.souhlas_text === 'povinne') return 'souhlas';
  if (chyby.souhlas_den) return 'souhlas-den';
  return kodChyby(chyby);
}

/** Pole modalu ručního založení: co se po chybě vrátí do formuláře. */
const POLE_ZALOZENI = [
  'eshop', 'email', 'jmeno', 'prijmeni', 'telefon', 'kapacita', 'region', 'zkusenost', 'o_sobe', 'ico',
  'firma_ares', 'vydejni_misto_id', 'vydejni_misto', 'souhlas_text', 'souhlas_den', 'poznamka_obsluhy',
];

export default async function pletarkyRoutes(fastify) {
  const sql = getDb();

  const adresa = (id, dotaz = '') => `${CESTA}/${encodeURIComponent(id)}${dotaz ? '?' + dotaz : ''}`;

  // ── Seznam ───────────────────────────────────────────────────
  async function vykresliSeznam(request, reply, { novaPletarka = null } = {}) {
    const q = novaPletarka ? {} : request.query;
    const dnes = prazskeDatum(new Date());
    const dovednost = parametr(q.dovednost);
    const kapacita = parametr(q.kapacita);
    const filtry = {
      dovednost: DOVEDNOSTI.some(([k]) => k === dovednost) ? dovednost : '',
      kapacita: KAPACITY.some(([k]) => k === kapacita) ? kapacita : '',
      region: parametr(q.region).slice(0, LIMITY_PLETARKY.region),
      nakupy: parametr(q.nakupy) === '1',
      hledani: parametr(q.q).slice(0, 200),
      eshopy: rozsahEshopu(request.user),
    };
    const tab = zalozka(ZALOZKY_PLETAREK, parametr(q.tab));
    const [pocty, vsechnyEshopy] = await Promise.all([poctyPletarek(sql, filtry, dnes), eshopyPletarek(sql)]);
    const eshopy = vsechnyEshopy.filter((s) => vidiEshop(request.user, s.id));
    const strany = strankovani({
      cesta: CESTA, query: q, celkem: pocty[tab],
      zachovat: ['q', 'dovednost', 'kapacita', 'region', 'nakupy', 'tab'],
    });
    const pletarky = await seznamPletarek(sql, { ...filtry, zalozka: tab }, { limit: strany.naStranku, offset: strany.offset, dnes });

    if (novaPletarka) reply.code(400);
    return reply.view('pages/crm/pletarky.ejs', {
      pageTitle: 'Pletařky', currentPath: CESTA, user: request.user,
      pletarky, pocty, tab, filtry, strany, total: pocty[tab], eshopy, dnes,
      DOVEDNOSTI, KAPACITY, STAVY_PLETAREK, ZALOZKY_PLETAREK, NOVE_DNI, NAKUPY_DNI, LIMITY_PLETARKY,
      smazano: novaPletarka ? '' : ['1', 'archiv'].find((k) => k === request.query.smazano) ?? '',
      novaPletarka,
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/crm/pletarky', async (request, reply) => vykresliSeznam(request, reply));

  // ── Ruční založení ───────────────────────────────────────────
  // Pletařka z telefonu nebo osobně: účet e-shopu (existující se jen použije)
  // a profil se zdrojem 'obsluha'. Povinné je, jak a kdy dala souhlas.
  // Pozvánku k heslu pošle obsluha z detailu (e-shop nový profil nemusí
  // vidět hned, sleva i seznam se v něm obnovují s odstupem).
  fastify.post('/crm/pletarky/vytvorit', async (request, reply) => {
    const b = request.body || {};
    const hodnoty = Object.fromEntries(POLE_ZALOZENI.map((k) => [k, parametr(b[k])]));
    hodnoty.dovednosti = (Array.isArray(b.dovednosti) ? b.dovednosti : [b.dovednosti]).filter((k) => typeof k === 'string' && k);
    const chyba = (kod) => vykresliSeznam(request, reply, { novaPletarka: { hodnoty, chyba: CHYBY_ZALOZENI[kod] } });

    const eshopy = (await eshopyPletarek(sql)).filter((s) => vidiEshop(request.user, s.id));
    const eshopId = parametr(b.eshop) || (eshopy.length === 1 ? String(eshopy[0].id) : '');
    const shop = eshopy.find((s) => String(s.id) === eshopId);
    if (!shop) return chyba('eshop');

    const { data, chyby } = zalozeniZFormulare(b, { dnes: prazskeDatum(new Date()) });
    if (Object.keys(chyby).length) return chyba(kodZalozeni(chyby));

    const vysledek = await zalozPletarkuObsluhou(sql, shop, data, { uzivatelId: request.user.id });
    if (vysledek.chyba === 'uz-pletarka') {
      if (vysledek.id) return reply.redirect(adresa(vysledek.id, 'error=existuje'));
      return chyba('uz-pletarka');
    }
    request.log.info({ pletarka: vysledek.id, contactId: vysledek.contactId, shopId: shop.id,
      novyUcet: vysledek.novyUcet, userId: request.user.id }, 'pletařka založena ručně');
    return reply.redirect(adresa(vysledek.id, vysledek.novyUcet ? 'saved=zalozeno' : 'saved=zalozeno-ucet'));
  });

  // ── Archiv smluv ─────────────────────────────────────────────
  // Co zůstalo po smazaných profilech a poptávkách. Před /crm/pletarky/:id,
  // ať se „archiv“ nebere jako id pletařky. Smazat jde záznam až po dni, do
  // kterého ho držíme. V adrese jen veřejné id, pořadové nikam nevede.
  fastify.get(ARCHIV, async (request, reply) => {
    const filtr = { user: request.user, hledani: parametr(request.query.q).slice(0, 200) };
    const strany = strankovani({ cesta: ARCHIV, query: request.query, celkem: await pocetArchivu(sql, filtr), zachovat: ['q'] });
    return reply.view('pages/crm/pletarky-archiv.ejs', {
      pageTitle: 'Archiv smluv', currentPath: CESTA, user: request.user,
      zaznamy: await seznamArchivu(sql, filtr, { limit: strany.naStranku, offset: strany.offset }),
      hledani: filtr.hledani, strany, DRUHY_ARCHIVU,
      smazano: request.query.smazano === '1', lhuta: request.query.error === 'lhuta',
    }, { layout: 'layouts/base.ejs' });
  });

  fastify.post(`${ARCHIV}/:id/smazat`, async (request, reply) => {
    const { id } = request.params;
    const vysledek = jeVerejneId(id) ? await smazatZArchivu(sql, id) : null;
    if (!vysledek) return reply.code(404).send('Záznam nenalezen');
    if (vysledek.chyba) return reply.redirect(`${ARCHIV}?error=${vysledek.chyba}`);
    request.log.info({ zaznam: vysledek.id, druh: vysledek.druh, userId: request.user.id }, 'záznam archivu smluv smazán');
    return reply.redirect(`${ARCHIV}?smazano=1`);
  });

  // ── Detail ───────────────────────────────────────────────────
  /**
   * Oslovení pletařky poptávkami pro kartu na detailu, od nejnovějšího: jen
   * poptávky, které uživatel smí vidět (rozsahPoptavek nad aliasem p). Bez
   * údajů zákazníka, jen číslo poptávky a údaje oslovení.
   */
  async function osloveniPletarky(pletarkaId, user) {
    return sql`
      SELECT o.id, o.stav, o.cena_prace, o.termin, o.odeslano_at, o.created_at, p.id AS poptavka_id, p.cislo
        FROM poptavky_pletarky o
        JOIN poptavky p ON p.id = o.poptavka_id
       WHERE o.pletarka_id = ${pletarkaId} AND ${rozsahPoptavek(sql, user)}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT 200
    `;
  }

  /**
   * Karta Údaje k výplatě, nebo null: bez práva na Odměny, u záznamu vyřazené
   * pletařky a u e-shopu bez výrobních kroků (`podminky` null) na stránce není.
   */
  async function vyplataVCrm(request, p, podminky, formular) {
    if (!podminky || !request.user.can(PRAVO_ODMENY)) return null;
    const udaje = await udajeKVyplate(sql, p.id);
    const doklad = druhDokladu({ ico: p.ico, platceDph: p.platce_dph, vyuctovaniAt: udaje.vyuctovani_at });
    return {
      udaje, doklad, potreba: chybiUdaje(doklad, null), hlaska: formular ? null : VYPLATA[parametr(request.query.vyplata)] ?? null,
      // Bez hodnot z formuláře (údaje mezitím změnil někdo jiný) se ukážou dnešní.
      formular: formular && { ...formular, hodnoty: formular.hodnoty ?? { ...udaje, narozeni: udaje.narozeni ?? '' } },
    };
  }

  /**
   * Detail pletařky. `stitek`, `souhlas` a `vyplata` = formulář štítku, souhlasu
   * z e-mailu, nebo údajů k výplatě po chybě ({ hodnoty, chyba }): otevře se
   * znovu s vyplněnými údaji, stránka vrátí 400.
   */
  async function vykresliDetail(request, reply, { stitek = null, souhlas = null, vyplata = null } = {}) {
    const data = await pletarkaDetail(sql, request.params.id);
    if (!data) return reply.code(404).send('Pletařka nenalezena');
    const p = data.pletarka;
    const zaznam = Boolean(p.profil_smazan_at);
    const dnes = prazskeDatum(new Date());
    const prekazka = zaznam ? null : await prekazkaPozvanky(sql, p.shop_id, request.log);
    const pozvanka = POZVANKA[request.query.pozvanka] || null;
    const poChybe = Boolean(stitek || souhlas || vyplata);
    // Odkaz z karty poptávky (?stitek=číslo): formulář štítku je otevřený a zakázka v něm vybraná.
    const stitekZakazky = zaznam ? [] : await zakazkyProStitek(sql, p.id, request.user);
    const proZakazku = stitekZakazky.find((z) => z.cislo === parametr(request.query.stitek));
    // Podmínky spolupráce: null (karta se neukáže) u záznamu vyřazené pletařky a u e-shopu bez výrobních kroků.
    const podminky = zaznam ? null : await podminkyVCrm(sql, p);
    const kartaVyplaty = await vyplataVCrm(request, p, podminky, vyplata);
    // S číslem účtu a datem narození se stránka v prohlížeči neukládá.
    if (kartaVyplaty) reply.header('Cache-Control', 'no-store');

    return reply.view('pages/crm/pletarka-detail.ejs', {
      pageTitle: [p.jmeno, p.prijmeni].filter(Boolean).join(' ') || p.email || 'Pletařka',
      currentPath: CESTA, user: request.user,
      pletarka: p, ukazky: data.ukazky, prace: zaznam ? [] : await praceProObsluhu(sql, p.id), zaznam, dnes,
      // Co po smazání profilu zůstane: otázka před smazáním to řekne.
      vArchivu: !zaznam && await zustaneVArchivu(sql, p.id),
      poLhute: jenDatum(p.smazat_po) <= dnes,
      DOVEDNOSTI, KAPACITY, STAVY_PLETAREK, ZDROJE_PLETAREK, LHUTA_MESICU, LIMITY_PLETARKY,
      KATEGORIE_PRILOH: KATEGORIE_PRILOH_PLETARKY,
      prekazkaPozvanky: prekazka ? PREKAZKY_POZVANKY[prekazka] : null,
      // Rozpracované zakázky (vybraná, poptávka není hotová ani zrušená): po
      // Nespolupracuje je pletařka dokončí, detail na ně upozorní.
      aktivniZakazky: zaznam ? 0 : (await poctyZakazek(sql, p.id)).rozpracovane,
      // Historie oslovení: bez práva k Poptávkám a u záznamu vyřazené
      // pletařky null (karta se neukáže).
      osloveni: !zaznam && request.user.can(PRAVO_POPTAVKY) ? await osloveniPletarky(p.id, request.user) : null,
      STAVY_OSLOVENI,
      rezimUprav: !zaznam && !poChybe && rezimUprav(request.query),
      ulozeno: poChybe ? null : ULOZENO[request.query.saved] || null,
      error: poChybe ? null : CHYBY[request.query.error] || null,
      pozvanka: !poChybe && pozvanka ? { ton: pozvanka[0], text: pozvanka[1] } : null,
      podminky, souhlasFormular: souhlas ?? { hodnoty: {} }, vyplata: kartaVyplaty,
      // Štítky Zásilkovny, balík pletařce (src/stitky-pletarek.js).
      stitky: zaznam ? [] : (await stitkyPletarky(sql, p.id)).map((s) => ({ ...s, nejisty: jeNejisty(s) })),
      stitekZakazky,
      stitekFormular: stitek ? { ...stitek, klic: stitek.hodnoty.klic || novyKlic() }
        : { hodnoty: { ...vychoziHodnotyStitku(p), poptavka_id: proZakazku?.id }, klic: novyKlic(), otevreny: Boolean(proZakazku) },
      STAVY_STITKU, LIMITY_STITKU,
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/crm/pletarky/:id', async (request, reply) => vykresliDetail(request, reply));

  // ── Uložení (karty Profil a Spolupráce) ──────────────────────
  // Zapisuje jen SLOUPCE_FORMULARE (plán A4) s kontrolou normalizujPole();
  // sloupce, které detail ukazuje jen ke čtení (souhlas, potvrzení e-mailu,
  // registrace, zdroj, pozvánka, externí ID), z těla nečte.
  fastify.post('/crm/pletarky/:id', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await ulozPletarku(sql, id, request.body || {}, { uzivatelId: request.user.id, log: request.log });
    if (!vysledek) return reply.code(404).send('Pletařka nenalezena');
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=${vysledek.chyba}`));
    if (vysledek.chyby) return reply.redirect(adresa(id, `error=${kodChyby(vysledek.chyby)}&upravit=1`));
    request.log.info({ pletarka: id, zmeneno: vysledek.zmeneno, userId: request.user.id }, 'pletařka uložena');
    return reply.redirect(adresa(id, 'saved=1'));
  });

  // ── Ruční potvrzení e-mailu ──────────────────────────────────
  // Když hlášení z e-shopu nedorazilo. Vypnout nejde.
  fastify.post('/crm/pletarky/:id/potvrdit-email', async (request, reply) => {
    const id = request.params.id;
    if (!(await potvrdEmail(sql, id, { uzivatelId: request.user.id }))) {
      const [p] = await sql`SELECT profil_smazan_at FROM pletarky WHERE id = ${String(id)}`;
      if (!p) return reply.code(404).send('Pletařka nenalezena');
      return reply.redirect(adresa(id, p.profil_smazan_at ? 'error=profil-smazan' : 'saved=email'));
    }
    request.log.info({ pletarka: id, userId: request.user.id }, 'e-mail pletařky potvrzen ručně');
    return reply.redirect(adresa(id, 'saved=email'));
  });

  // ── Souhlas s podmínkami z e-mailu ───────────────────────────
  // Zapíše se nový souhlas, dřívější zůstávají. Pletařce odejde kopie a její
  // vybrané zakázky, které na souhlas čekaly, dostanou závazné potvrzení.
  const POLE_SOUHLASU = ['verze', 'verze_den', 'kdy', 'podminky', 'vlastnictvi', 'prohlaseni'];

  fastify.post('/crm/pletarky/:id/podminky', async (request, reply) => {
    const id = request.params.id;
    const [p] = await sql`SELECT shop_id FROM pletarky WHERE id = ${String(id)}`;
    if (!p) return reply.code(404).send('Pletařka nenalezena');
    if (!(await maPletarky(sql, p.shop_id))) return reply.redirect(adresa(id, 'error=bez-pletarek'));
    const b = request.body || {};
    const hodnoty = Object.fromEntries(POLE_SOUHLASU.map((k) => [k, parametr(b[k])]));
    const znovu = (chyba) => { reply.code(400); return vykresliDetail(request, reply, { souhlas: { hodnoty, chyba } }); };

    const vysledek = await ulozSouhlas(sql, { id }, {
      verze: ['', 'jine'].includes(hodnoty.verze) ? hodnoty.verze_den : hodnoty.verze,
      podminky: hodnoty.podminky === '1', vlastnictvi: hodnoty.vlastnictvi === '1', prohlaseni: hodnoty.prohlaseni === '1',
    }, { zdroj: 'email', zapsal: request.user.id, kdy: hodnoty.kdy, log: request.log });
    if (vysledek.chyba === 'neplatna-data') return znovu(CHYBY_SOUHLASU[['kdy', 'verze'].find((k) => vysledek.chyby[k]) ?? 'policka']);
    if (vysledek.chyba) return reply.redirect(adresa(id, 'error=profil-smazan'));
    return reply.redirect(adresa(id, vysledek.kopie ? 'saved=podminky' : 'error=podminky-kopie'));
  });

  // ── Údaje k výplatě ──────────────────────────────────────────
  // Strážce hlídá v téhle cestě jen Pletařky, právo na Odměny se ověří tady.
  const POLE_VYPLATY = ['jmeno', 'ulice', 'mesto', 'psc', 'narozeni', 'ucet'];

  fastify.post('/crm/pletarky/:id/vyplata', async (request, reply) => {
    const id = request.params.id;
    if (!request.user.can(PRAVO_ODMENY)) return reply.code(403).send('Údaje k výplatě vidí a zapisuje jen ten, kdo má přístup k Odměnám pletařkám.');
    const [p] = await sql`SELECT shop_id FROM pletarky WHERE id = ${String(id)}`;
    if (!p) return reply.code(404).send('Pletařka nenalezena');
    if (!(await maPletarky(sql, p.shop_id))) return reply.redirect(adresa(id, 'error=bez-pletarek'));
    const b = request.body || {};
    const vstup = Object.fromEntries(POLE_VYPLATY.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));

    const v = await ulozUdaje(sql, id, vstup, { uzivatelId: request.user.id, zmeneno: String(b.zmeneno ?? ''), log: request.log });
    if (v.chyba === 'pletarka-nenalezena') return reply.redirect(adresa(id, 'error=profil-smazan'));
    if (v.chyba) {
      reply.code(400);
      return vykresliDetail(request, reply, { vyplata: {
        chyba: `Nic se neuložilo. ${v.chyba === 'konflikt' ? procOdmenaNejde(v) : 'Opravte označená pole.'}`,
        chyby: Object.fromEntries(Object.entries(v.chyby ?? {}).map(([pole, kod]) => [pole, chybaUdaje(pole, kod)])),
        hodnoty: v.chyba === 'konflikt' ? null : Object.fromEntries(POLE_VYPLATY.map((k) => [k, parametr(b[k])])),
      } });
    }
    const kod = !v.ucetZmenen ? 'ulozeno' : await posliZmenuUctu(sql, id, { log: request.log }) ? 'email' : 'bez-emailu';
    return reply.redirect(`${adresa(id, `vyplata=${kod}`)}#vyplata`);
  });

  // ── Pozvánka k nastavení hesla ───────────────────────────────
  fastify.post('/crm/pletarky/:id/pozvanka', async (request, reply) => {
    const id = request.params.id;
    const vysledek = await poslatPozvanku(sql, id, { log: request.log });
    if (!vysledek) return reply.code(404).send('Pletařka nenalezena');
    const kod = vysledek.ok ? 'odeslana' : vysledek.kod;
    request.log.info({ pletarka: id, vysledek: kod, userId: request.user.id }, 'pozvánka pletařky k heslu');
    return reply.redirect(adresa(id, `pozvanka=${encodeURIComponent(kod)}`));
  });

  // ── Ukázky práce a práce z účtu ──────────────────────────────
  // Nahrání jen ukázek: obrázky (typ podle prvních bajtů) uložené jako nový
  // JPEG bez metadat, jméno souboru má náhodnou část (pridejUkazku).
  fastify.post('/crm/pletarky/:id/prilohy', async (request, reply) => {
    const id = request.params.id;
    const [p] = await sql`SELECT id, profil_smazan_at FROM pletarky WHERE id = ${String(id)}`;
    if (!p) return reply.code(404).send('Pletařka nenalezena');
    if (p.profil_smazan_at) return reply.redirect(adresa(id, 'error=profil-smazan'));
    if (!request.isMultipart()) return reply.redirect(adresa(id, 'error=soubor'));

    let ulozeno = 0;
    const neulozeno = new Set(); // kódy hlášek
    try {
      for await (const part of request.parts()) {
        if (part.type !== 'file') continue;
        const buf = await part.toBuffer();
        if (!buf.length) continue;
        const mime = typSouboru(buf);
        if (!TYPY_UKAZKY.includes(mime)) { neulozeno.add('typ'); continue; }
        try {
          const { chyba } = await pridejUkazku(sql, p.id, {
            buf, mime, originalName: part.filename, uzivatelId: request.user.id, log: request.log,
          });
          if (!chyba) ulozeno++;
          else if (chyba === 'obrazek-nejde') neulozeno.add('necitelny');
          else if (chyba === 'profil-smazan') neulozeno.add(chyba);
          else throw new Error(chyba);
        } catch (err) {
          neulozeno.add('nahrani');
          request.log.error({ err, pletarka: p.id }, 'ukázku práce se nepodařilo uložit');
        }
      }
    } catch (err) {
      if (err?.code !== 'FST_REQ_FILE_TOO_LARGE') throw err;
      return reply.redirect(adresa(id, ulozeno ? 'saved=ukazky&error=velky' : 'error=velky'));
    }
    if (ulozeno) request.log.info({ pletarka: p.id, ukazek: ulozeno, userId: request.user.id }, 'ukázky práce nahrány');
    // Se smazaným profilem zmizely i ukázky, které se stihly uložit.
    if (neulozeno.has('profil-smazan')) return reply.redirect(adresa(id, 'error=profil-smazan'));
    const chyba = ['nahrani', 'necitelny', 'typ'].find((kod) => neulozeno.has(kod)) ?? (ulozeno ? '' : 'soubor');
    return reply.redirect(adresa(id, [ulozeno ? 'saved=ukazky' : '', chyba ? `error=${chyba}` : ''].filter(Boolean).join('&')));
  });

  fastify.post('/crm/pletarky/:id/prilohy/:aid/smazat', async (request, reply) => {
    const { id, aid } = request.params;
    if (!(await smazatUkazku(sql, id, aid))) return reply.code(404).send('Fotka nenalezena');
    request.log.info({ pletarka: id, prilohaId: Number(aid), userId: request.user.id }, 'ukázka práce smazána');
    return reply.redirect(adresa(id, 'saved=ukazka'));
  });

  // Zmenšený náhled ukázky i fotky práce. Strážce ověřil právo a pletařku, ne
  // přílohu: čísla příloh jdou po sobě, proto se hledá jen mezi jejími.
  fastify.get('/crm/pletarky/:id/prilohy/:aid/nahled', async (request, reply) => {
    const cislo = ciselneId(request.params.aid);
    const [a] = cislo ? await sql`SELECT path FROM attachments WHERE id = ${cislo} AND pletarka_id = ${request.params.id}` : [];
    const full = a ? path.join(MEDIA_DIR, path.basename(a.path)) : null;
    if (!full || !existsSync(full)) return reply.code(404).send('Fotka nenalezena');
    const buf = await nahledFotky(full, HRANA_NAHLEDU);
    if (!buf) return reply.header('Cache-Control', 'no-store').redirect(`/doklady/priloha/${cislo}`);
    return posliSoubor(reply, { full, buf, name: 'nahled.jpg', mime: 'image/jpeg', cache: 'private, max-age=86400' });
  });

  // Celá práce i s fotkami, jednu fotku smaže routa ukázek výš. Zmizí i pletařce v účtu.
  fastify.post('/crm/pletarky/:id/reference/:ref/smazat', async (request, reply) => {
    const { id, ref } = request.params;
    const vysledek = await smazatPraci(sql, id, ref);
    if (vysledek.chyba) return reply.code(404).send('Práce nenalezena');
    request.log.info({ pletarka: id, prace: ref, fotek: vysledek.fotek, userId: request.user.id }, 'práce pletařky smazána');
    return reply.redirect(adresa(id, 'saved=prace'));
  });

  // ── Štítky Zásilkovny (balík od e-shopu pletařce) ─────────────
  // Zásilku zakládá One SEIL přímo u Zásilkovny (src/stitky-pletarek.js).
  // Chyba formuláře nebo odmítnutí Zásilkovnou: detail znovu s vyplněným
  // formulářem a hláškou (text Zásilkovny nesmí jít adresou).
  const POLE_STITKU = ['klic', 'poptavka_id', 'jmeno', 'prijmeni', 'email', 'telefon', 'misto_id', 'misto_nazev', 'hodnota', 'hmotnost'];
  const adresaStitku = (id, dotaz) => `${adresa(id, dotaz)}#stitky`;

  fastify.post('/crm/pletarky/:id/stitky', async (request, reply) => {
    const id = request.params.id;
    const b = request.body || {};
    const hodnoty = Object.fromEntries(POLE_STITKU.map((k) => [k, parametr(b[k])]));
    const znovu = (chyba) => { reply.code(400); return vykresliDetail(request, reply, { stitek: { hodnoty, chyba } }); };

    const { udaje, chyba } = udajeStitkuZFormulare(b);
    if (chyba) return znovu(CHYBY_STITKU[chyba]);

    const vysledek = await vytvorStitek(sql, { pletarkaId: id, udaje, user: request.user, log: request.log });
    if (vysledek.chyba === 'nenalezena') return reply.code(404).send('Pletařka nenalezena');
    if (vysledek.chyba === 'zasilkovna') return znovu(`Zásilkovna zásilku odmítla, nic nevzniklo: ${vysledek.zprava}`);
    if (vysledek.chyba) return znovu(CHYBY_STITKU[vysledek.chyba] || 'Štítek se nepodařilo vytvořit.');
    if (vysledek.duplicitni) return reply.redirect(adresaStitku(id, 'saved=stitek-znovu'));
    if (vysledek.nejiste) return reply.redirect(adresaStitku(id, 'error=stitek-nejisty'));
    return reply.redirect(adresaStitku(id, 'saved=stitek'));
  });

  fastify.get('/crm/pletarky/:id/stitky/:sid/pdf', async (request, reply) => {
    const { id, sid } = request.params;
    let vysledek;
    try {
      vysledek = await pdfStitku(sql, id, sid);
    } catch (err) {
      request.log.error({ err, pletarka: id }, 'štítek pletařky: PDF ze Zásilkovny nejde stáhnout');
      return reply.redirect(adresaStitku(id, 'error=stitek-pdf'));
    }
    if (!vysledek) return reply.code(404).send('Štítek nenalezen');
    if (!vysledek.naSirku) request.log.warn({ pletarka: id, stitek: sid }, 'štítek pletařky: PDF nešlo otočit na šířku, má jinou stavbu');
    return reply
      .type('application/pdf')
      .header('Content-Disposition', `inline; filename="stitek-${vysledek.barcode.replace(/[^A-Za-z0-9-]/g, '')}.pdf"`)
      .header('Cache-Control', 'no-store')
      .send(vysledek.pdf);
  });

  fastify.post('/crm/pletarky/:id/stitky/:sid/zrusit', async (request, reply) => {
    const { id, sid } = request.params;
    const vysledek = await zrusitStitek(sql, id, sid, { uzivatelId: request.user.id, log: request.log });
    if (vysledek.chyba === 'nenalezen') return reply.code(404).send('Štítek nenalezen');
    if (vysledek.chyba === 'nejde-zrusit') return reply.redirect(adresaStitku(id, 'error=stitek-nejde-zrusit'));
    if (vysledek.chyba === 'zasilkovna') return reply.redirect(adresaStitku(id, 'error=stitek-zruseni'));
    if (vysledek.chyba === 'nejiste') return reply.redirect(adresaStitku(id, 'error=stitek-zruseni-nejiste'));
    if (vysledek.chyba) return reply.redirect(adresaStitku(id, 'error=stitek-stav'));
    return reply.redirect(adresaStitku(id, 'saved=stitek-zrusen'));
  });

  fastify.post('/crm/pletarky/:id/stitky/:sid/zahodit', async (request, reply) => {
    const { id, sid } = request.params;
    const vysledek = await zahoditStitek(sql, id, sid, { uzivatelId: request.user.id });
    if (vysledek.chyba === 'nenalezen') return reply.code(404).send('Štítek nenalezen');
    if (vysledek.chyba) return reply.redirect(adresaStitku(id, 'error=stitek-stav'));
    request.log.info({ pletarka: id, userId: request.user.id }, 'štítek pletařky: nejistý záznam zahozen');
    return reply.redirect(adresaStitku(id, 'saved=stitek-zahozen'));
  });

  // ── Smazání profilu ──────────────────────────────────────────
  // Zákaznický účet zůstává. Vyřazená pletařka (Nespolupracuje) po sobě
  // nechá záznam se stavem a lhůtou, který brání nové registraci se slevou;
  // po lhůtě uchování se maže celý (smazatPletarku s uplne). Smlouvy, nabídky
  // a odmítnutí té, která odsouhlasila podmínky, se přesunou do archivu.
  fastify.post('/crm/pletarky/:id/smazat', async (request, reply) => {
    const id = request.params.id;
    const [p] = await sql`SELECT id, contact_id, shop_id, smazat_po, profil_smazan_at FROM pletarky WHERE id = ${String(id)}`;
    if (!p) return reply.code(404).send('Pletařka nenalezena');
    const uplne = jenDatum(p.smazat_po) <= prazskeDatum(new Date());
    // Záznam vyřazené pletařky se maže jen celý, a to až po lhůtě (tlačítko
    // na detailu je jen tehdy); dřív by se jen znovu zapsal týž záznam.
    if (p.profil_smazan_at && !uplne) return reply.redirect(adresa(id, 'error=zaznam-lhuta'));
    const vysledek = await smazatPletarku(sql, p.id, { uplne, uzivatelId: request.user.id, log: request.log });
    if (!vysledek) return reply.code(404).send('Pletařka nenalezena');
    if (vysledek.chyba) return reply.redirect(adresa(id, `error=${vysledek.chyba}`));
    request.log.info({ pletarka: p.id, contactId: p.contact_id, shopId: p.shop_id, zachovanZaznam: vysledek.zachovanZaznam,
      archivovano: vysledek.archivovano, priloh: vysledek.priloh, userId: request.user.id }, 'profil pletařky smazán');
    if (vysledek.zachovanZaznam) return reply.redirect(adresa(id, vysledek.archivovano ? 'saved=zaznam-archiv' : 'saved=zaznam'));
    return reply.redirect(`${CESTA}?smazano=${vysledek.archivovano ? 'archiv' : '1'}`);
  });
}
