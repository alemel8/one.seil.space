// E-maily pletařce o zakázce, kterou jsme jí zadali, a o jejím souhlasu. Jen
// čisté funkce: z hotových údajů složí { subject, html }, nic nečtou a neposílají.
//
//   • po rozhodnutí obsluhy (výběr, vrácení, výměna, zrušení, co ke kusu ještě
//     doplnit) emailRozhodnuti(), posílá src/pletarky-zakazky.js;
//   • zprávy, které musí odejít právě jednou (závazné potvrzení, to, co mu
//     brání, číslo zásilky pro hotový kus a kam poslat odměnu), SABLONY_ZPRAV,
//     posílá src/pletarky-postup.js;
//   • kopie souhlasu, který zapsala obsluha, posílá src/pletarky-smlouva.js;
//   • doklad o odměně, jeho zrušení a změna účtu pro výplatu, posílá
//     src/pletarky-odmeny.js.
//
// E-mail se zadáním nové zakázky je v src/pletarky-zadani.js.
//
// ## Co v nich smí být
//
// Nic, co není v Podmínkách spolupráce; body, o které se věty opírají, jsou
// v komentářích. Zadání jen z bílého seznamu (zadaniProPletarku()), nikdy jméno
// ani kontakt zákazníka. Texty jsou bez rodu. Kdo účet nepoužívá, vyřídí všechno
// odpovědí na e-mail, proto pod tlačítkem stojí, co stačí odepsat. Bez `odkaz`
// (e-shop stránky pro pletařky nemá) je e-mail bez tlačítka.
//
// Výběr a zrušení se posílaly dřív, než podmínky byly. Dokud e-shop nemá
// vyplněný odkaz do účtu i odkaz na podmínky, zůstávají beze změny. Stejně tak
// potvrzení a číslo zásilky, dokud nemá odkaz do Peněženky (`penezenka`).

import { cta, esc, infoBlock, infoRow } from './email-templates.js';
import { brandReplyTo } from './brand.js';
import { ceskeDatum } from './prazsky-cas.js';
import { kc, maHotovyKus, vyporadani } from './pletarky-dohoda.js';
import {
  blokTextu, blokZadani, jednoradkove, obalkaEmailuPletarce, odkazVeVete, odstavec, predmetZakazky, radky, souhlasKOdepsani,
  tlacitkoDoUctu, vetaOPredloze,
} from './pletarky-zadani.js';

const POZDRAV = odstavec('Dobrý den,', 'font-size:15px;color:#334155;margin:0 0 12px');

/** Číslo zakázky a v závorce co uplést, pro začátek e-mailu. */
function oznaceni(zadani) {
  const co = jednoradkove(zadani.coUplest);
  return `<strong>${esc(jednoradkove(zadani.cislo))}</strong>${co ? ` (${esc(co)})` : ''}`;
}

const seznam = (body) =>
  `<ul style="font-size:14px;color:#334155;line-height:1.6;margin:0 0 16px;padding-left:20px">${body.map((bod) => `<li>${esc(bod)}</li>`).join('')}</ul>`;

// ── Souhlas s podmínkami ───────────────────────────────────────

/** Prohlášení pletařky bez IČO (bod 13.2 podmínek), každý bod za „potvrzujete, že“. */
export const PROHLASENI_BEZ_ICO = Object.freeze([
  'pletete za peníze jen příležitostně',
  'víte, že příležitostné příjmy jsou osvobozené od daně jen do 50 000 Kč za rok, dohromady od všech, kdo vám zaplatili',
  'jste daňovým rezidentem České republiky',
  'máte souhlas zaměstnavatele, pokud ho podle zákona potřebujete',
  'nejste v evidenci úřadu práce, nebo jste zakázku s úřadem předem projednali',
]);

/**
 * Jak odsouhlasit podmínky: tlačítko na zakázku v účtu (`adresa`, '' = bez něj)
 * a pod ním věta, kterou stačí odepsat. Datum znění do ní dopíše pletařka,
 * které zrovna platí, ví jen web.
 */
const jakOdsouhlasit = ({ brand, adresa, bezIco }) => [
  ...(adresa ? [tlacitkoDoUctu(brand, adresa, 'Odsouhlasit podmínky')] : []),
  odstavec(`${adresa ? 'Bez účtu stačí odepsat' : 'Stačí odepsat na tento e-mail'}: <strong>${esc(souhlasKOdepsani({ zneni: ' ze dne …', bezIco }))}</strong> Místo teček dopište datum, od kterého podmínky platí. Najdete ho na jejich stránce.`),
  ...(bezIco ? [odstavec('Prohlášení potřebujeme, protože nemáte IČO. Potvrzujete v něm, že:'), seznam(PROHLASENI_BEZ_ICO)] : []),
];

/**
 * Kopie souhlasu, který pletařka dala e-mailem a zapsala ho obsluha (bod 16.2).
 * den = kdy ho dala, verze = znění (obojí YYYY-MM-DD), prohlaseni = dala
 * i prohlášení pletařky bez IČO. Vrací { subject, html }.
 */
export function emailKopieSouhlasu({ brand, den, verze, podminkyOdkaz = '', prohlaseni = false }) {
  const subject = 'Kopie vašeho souhlasu';
  const zneni = `ve znění od ${ceskeDatum(verze)}`;
  const telo = [
    POZDRAV,
    odstavec('děkujeme za souhlas s Podmínkami spolupráce. Uložili jsme ho a posíláme vám jeho kopii.'),
    infoBlock('Souhlas', [
      infoRow('Dne', esc(ceskeDatum(den))),
      infoRow('Podmínky spolupráce', podminkyOdkaz ? odkazVeVete(brand, `${podminkyOdkaz}/${verze}`, zneni) : esc(zneni)),
    ].join('')),
    odstavec('Zapsali jsme váš souhlas takto:'),
    seznam([
      `Souhlasím s Podmínkami spolupráce ${zneni}.`,
      'Souhlasím, že příze, rozpracovaný i hotový kus patří po celou dobu společnosti SEIL s.r.o. (bod 4.2).',
      ...(prohlaseni ? ['Potvrzuji prohlášení z bodu 13.2.'] : []),
    ]),
    ...(prohlaseni ? [odstavec('V prohlášení potvrzujete, že:'), seznam(PROHLASENI_BEZ_ICO)] : []),
    odstavec('Když něco nesedí, stačí odepsat na tento e-mail.'),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: subject, telo }) };
}

// ── Zprávy, které musí odejít právě jednou ─────────────────────

const NAZEV_POTVRZENI = 'Závazné potvrzení';
const NAZEV_ZBYVA = 'Zákazník zaplatil, zbývá jedna věc';
const NAZEV_UDAJE = 'Kam máme poslat odměnu?';
const NAZEV_KOD = 'Kus můžete poslat';

const OTEVRIT_PENEZENKU = 'Otevřít Peněženku';
/** Co k odměně stačí odepsat tomu, kdo účet nepoužívá, podle dokladu (druhDokladu()). */
const UDAJE_EMAILEM = Object.freeze({
  doklad: 'Bez účtu stačí odepsat jméno, adresu, datum narození a číslo účtu.',
  vyuctovani: 'Bez účtu stačí odepsat jméno, sídlo a číslo účtu.',
  faktura: 'Bez účtu stačí odepsat číslo účtu.',
});

/**
 * Závazné potvrzení. Bere jen snímek smlouvy (poptavky_pletarky.potvrzeni)
 * a adresu zakázky v účtu (`odkaz`, '' = bez účtu), aby opakované poslání
 * neslo totéž. Obsahuje, co podmínky k potvrzení slibují: cenu, termín a zadání
 * (2.5), přízi a kdy dorazí (4.1), štítek (5.1) a odpověď na fotky (5.2).
 * Bez `prizeDo` příze odešla už před potvrzením, e-mail pak o jejím příchodu
 * ani štítku nic neslibuje. `dohoda` ({ cena, termin }) = co platí po pozdější
 * změně, jen v potvrzení poslaném znovu. S `penezenka` (adresa Peněženky v účtu)
 * připomene údaje k výplatě, dokud chybí (`udajeChybi`).
 */
export function emailPotvrzeni({
  brand, cena, termin, prize, prizeDo, zadani = {}, doplneni = [], predlohy = {}, verze, podminkyOdkaz, pletarkaPlatceDph = false, odkaz = '',
  dohoda = null, penezenka = '', udajeChybi = false,
}) {
  const subject = predmetZakazky(NAZEV_POTVRZENI, zadani);
  const telo = [
    POZDRAV,
    odstavec(`závazně vám potvrzujeme zakázku ${oznaceni(zadani)}. Tímto potvrzením vzniká smlouva o dílo.`),
    infoBlock('Co platí', [
      infoRow('Cena za celou zakázku', esc(`${kc(cena)}${pletarkaPlatceDph ? ' bez DPH' : ''}`)),
      infoRow('Předat dopravci nejpozději', esc(ceskeDatum(termin))),
      infoRow('Příze', radky(prize)),
      ...(prizeDo ? [infoRow('Příze k vám dorazí nejpozději', esc(ceskeDatum(prizeDo)))] : []),
      infoRow('Podmínky spolupráce', odkazVeVete(brand, podminkyOdkaz, `ve znění od ${ceskeDatum(verze)}`)),
    ].join('')),
    ...(dohoda ? [
      odstavec(`Potom jsme se domluvili na změně. Teď platí: cena <strong>${esc(kc(dohoda.cena))}${pletarkaPlatceDph ? ' bez DPH' : ''}</strong>, předat dopravci nejpozději <strong>${esc(ceskeDatum(dohoda.termin))}</strong>.`),
    ] : []),
    blokZadani(zadani, { doplneni }),
    ...(predlohy.pocet ? [odstavec('K zadání patří i předloha od zákazníka. Když ji od nás ještě nemáte, napište nám prosím.')] : []),
    ...(prizeDo ? [
      odstavec('Když příze dorazí později, termín se o stejný počet dnů posouvá.'),
      odstavec('K přízi přibalíme štítek, přišijte ho prosím na kus.'),
    ] : [odstavec('Přízi jsme vám už poslali.')]),
    odstavec(`Až bude kus hotový, vyfoťte ho i se štítkem a ${odkaz
      ? 'v účtu klepněte na Mám upleteno, nebo nám fotky pošlete v odpovědi na tento e-mail.'
      : 'fotky nám pošlete v odpovědi na tento e-mail.'} Do 2 pracovních dnů odpovíme, jestli ho můžete odeslat.`),
    ...(odkaz ? [tlacitkoDoUctu(brand, odkaz, 'Otevřít zakázku')] : []),
    ...(penezenka && udajeChybi ? [odstavec(`Vyplňte si prosím ${odkazVeVete(brand, penezenka, 'v účtu')}, kam odměnu poslat.`)] : []),
    odstavec('Když v potvrzení něco nesedí, napište nám prosím hned. Stačí odepsat na tento e-mail.'),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: NAZEV_POTVRZENI, podnadpis: zadani.cislo, telo, ton: 'green' }) };
}

/** Odměna je na řadě a pletařka ještě nevyplnila, kam ji poslat. `doklad` z druhDokladu(), `penezenka` = adresa Peněženky v účtu. */
function emailUdaje({ brand, zadani, doklad, penezenka }) {
  const telo = [
    POZDRAV,
    odstavec(`odměna za zakázku ${oznaceni(zadani)} je na řadě. Vyplňte si prosím v účtu, kam ji máme poslat.`),
    tlacitkoDoUctu(brand, penezenka, OTEVRIT_PENEZENKU),
    odstavec(UDAJE_EMAILEM[doklad]),
  ].join('\n');
  return { subject: NAZEV_UDAJE, html: obalkaEmailuPletarce({ brand, subject: NAZEV_UDAJE, nadpis: NAZEV_UDAJE, podnadpis: zadani.cislo, telo, ton: 'amber' }) };
}

/**
 * Pletařka má udělat ještě jednu věc. Zákazník zaplatil, ale závazné potvrzení
 * nemůže odejít:
 *   duvod 'souhlas'  – chybí souhlas s podmínkami;
 *   duvod 'platnost' – nabídka pletařky (cena, termin) už neplatí (bod 2.3).
 * Nebo je kus převzatý a duvod 'udaje' – nevíme, kam poslat odměnu (doklad, penezenka).
 */
export function emailZbyva({
  brand, duvod, cislo, coUplest = '', cena = null, termin = null, pletarkaPlatceDph = false, odkaz = '', podminkyOdkaz, bezIco = false,
  doklad = 'doklad', penezenka = '',
}) {
  const zadani = { cislo, coUplest };
  if (duvod === 'udaje') return emailUdaje({ brand, zadani, doklad, penezenka });
  const subject = predmetZakazky(NAZEV_ZBYVA, zadani);
  const casti = [POZDRAV];
  if (duvod === 'souhlas') {
    casti.push(
      odstavec(`zákazník zaplatil zakázku ${oznaceni(zadani)}. Závazně vám zakázku potvrdíme, jakmile odsouhlasíte ${odkazVeVete(brand, podminkyOdkaz, 'Podmínky spolupráce')}.`),
      ...jakOdsouhlasit({ brand, adresa: odkaz, bezIco }),
    );
  } else {
    casti.push(
      odstavec(`zákazník zaplatil zakázku ${oznaceni(zadani)}. Potvrďte prosím, že vaše nabídka pořád platí, nebo nám napište jinou cenu či termín.`),
      ...(cena !== null && termin ? [
        odstavec(`Vaše nabídka: <strong>${esc(kc(cena))}${pletarkaPlatceDph ? ' bez DPH' : ''}</strong>, předat dopravci nejpozději <strong>${esc(ceskeDatum(termin))}</strong>.`),
      ] : []),
      ...(odkaz ? [tlacitkoDoUctu(brand, odkaz, 'Otevřít zakázku')] : []),
      odstavec(`${odkaz ? 'Bez účtu stačí odepsat' : 'Stačí odepsat na tento e-mail'}: <strong>Nabídka platí dál.</strong> Závazné potvrzení vám pak pošleme.`),
    );
  }
  casti.push(odstavec('Než potvrzení přijde, prosím nic nekupujte a nezačínejte plést.'));
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: NAZEV_ZBYVA, podnadpis: cislo, telo: casti.join('\n'), ton: 'amber' }) };
}

/**
 * Co má pletařka ke své odměně udělat, pro e-mail s číslem zásilky. Bez
 * Peněženky jen podle IČO: kam peníze poslat, odepíše, nebo pošle fakturu.
 */
function castOOdmene({ brand, bezIco, odkaz, doklad, udajeChybi, penezenka, fakturaKam }) {
  if (!penezenka) {
    return [odstavec(bezIco
      ? 'Odměnu pošleme převodem. Napište nám prosím v odpovědi jméno, adresu, datum narození a číslo účtu.'
      : 'Fakturu nám prosím pošlete do 15 dnů od předání kusu.')];
  }
  return [
    ...(udajeChybi ? [
      odstavec('Vyplňte si prosím v účtu, kam máme odměnu poslat.'),
      // Jak se přihlásit, stojí jednou, pod posledním tlačítkem.
      odkaz ? cta(brand, penezenka, OTEVRIT_PENEZENKU) : tlacitkoDoUctu(brand, penezenka, OTEVRIT_PENEZENKU),
      odstavec(UDAJE_EMAILEM[doklad]),
    ] : []),
    ...(doklad === 'faktura' ? [
      odstavec(`Fakturu nám prosím pošlete na <strong>${esc(fakturaKam || brandReplyTo(brand))}</strong> do 15 dnů od předání kusu, na každou zakázku zvlášť.`),
    ] : []),
    ...(doklad === 'vyuctovani' ? [odstavec('Vyúčtování vystavíme za vás, vlastní fakturu neposílejte.')] : []),
  ];
}

/**
 * Hotový kus může k zákazníkovi: číslo zásilky a co k němu patří (body 4.5, 5.2
 * až 5.5, 6.3, 6.6 a 12.1 podmínek). `upleteno` = fotky jsme viděli, bez nich
 * o nich nic. `stitek` = podací štítek je v příloze, přidá ho až odeslání.
 * `jineCislo` = dřív jí mohlo odejít jiné číslo. E-mail může výjimečně přijít
 * dvakrát, proto nikde neříká, že jde o novou zásilku.
 *
 * O odměně podle dokladu, který dostane (`doklad`), a toho, jestli chybí údaje
 * k výplatě (`udajeChybi`). `penezenka` = adresa Peněženky v účtu, fakturaKam =
 * e-mail pro vlastní faktury, '' = adresa pro odpovědi.
 */
export function emailKod({
  brand, cislo, coUplest = '', zasilka, upleteno = false, stitek = false, bezIco = false, odkaz = '', jineCislo = false,
  doklad = bezIco ? 'doklad' : 'faktura', udajeChybi = false, penezenka = '', fakturaKam = '',
}) {
  const zadani = { cislo, coUplest };
  const subject = predmetZakazky(NAZEV_KOD, zadani);
  const telo = [
    POZDRAV,
    odstavec(`píšeme vám k zakázce ${oznaceni(zadani)}. ${upleteno ? 'Na fotkách nevidíme zjevnou vadu, kus můžete poslat.' : 'Kus můžete poslat.'}`),
    odstavec(`Podejte ho prosím v Zásilkovně. Číslo zásilky: <strong>${esc(zasilka)}</strong>`),
    ...(jineCislo ? [odstavec('Číslo zásilky, které jsme vám poslali dřív, už nepoužívejte.')] : []),
    ...(stitek ? [
      odstavec('Podací štítek je v příloze, vytiskněte ho a nalepte na balík. Je na něm jméno zákazníka, použijte ho jen k odeslání.'),
    ] : []),
    odstavec('Dopravu platíme my. Zbytek příze prosím přibalte. Když chcete, přidejte kartičku se svým jménem.'),
    ...castOOdmene({ brand, bezIco, odkaz, doklad, udajeChybi, penezenka, fakturaKam }),
    ...(odkaz ? [tlacitkoDoUctu(brand, odkaz, 'Otevřít zakázku')] : []),
    odstavec('Když něco nesedí, stačí odepsat na tento e-mail.'),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: NAZEV_KOD, podnadpis: cislo, telo, ton: 'green' }) };
}

/**
 * Šablony zpráv z tabulky pletarky_zpravy: druh → funkce, která z { brand,
 * …data zprávy } složí { subject, html } (i asynchronně). Druh bez šablony
 * zpracujZakazky() nezapíše ani neposílá.
 */
export const SABLONY_ZPRAV = Object.freeze({ potvrzeni: emailPotvrzeni, zbyva: emailZbyva, kod: emailKod });

// ── Po rozhodnutí obsluhy ──────────────────────────────────────

/** Druhy e-mailů po rozhodnutí: předmět a nadpis, tón banneru. */
export const DRUHY_EMAILU = Object.freeze({
  vybrana:    Object.freeze({ nazev: 'Zakázka je vaše', ton: 'green' }),
  nevybrana:  Object.freeze({ nazev: 'Zakázku jsme zadali jinde', ton: 'blue' }),
  neaktualni: Object.freeze({ nazev: 'Poptávka už není aktuální', ton: 'amber' }),
  zrusena:    Object.freeze({ nazev: 'Zakázka byla zrušena', ton: 'red' }),
  omylem:     Object.freeze({ nazev: 'Zakázka zatím není zadaná', ton: 'amber' }),
  volna:      Object.freeze({ nazev: 'Zakázka je zase volná', ton: 'blue' }),
  vymenena:   Object.freeze({ nazev: 'Zakázku zadáme jinde', ton: 'amber' }),
  pokracuje:  Object.freeze({ nazev: 'Zakázka pokračuje', ton: 'green' }),
  doplnit:    Object.freeze({ nazev: 'Ještě jedna věc ke kusu', ton: 'amber' }),
});

/** Předmět: druh, co uplést a číslo; nikdy název poptávky (nese jméno zákazníka). */
export function predmetRozhodnuti(druh, zadani = {}) {
  const nazev = DRUHY_EMAILU[druh]?.nazev;
  if (!nazev) throw new Error(`Neznámý druh e-mailu pletařce: ${druh}`);
  return predmetZakazky(nazev, zadani);
}

/** Předmět a nadpis e-mailu vybrané, když e-shop má stránky pro pletařky: do zaplacení jde o rezervaci. */
const NAZEV_VYBRANE_S_UCTEM = 'Vybrali jsme vás';

/** Věta o předloze pro vybranou: už ji má, nebo podle toho, co se přiložilo. */
export function vetaPredlohyVybrane(predloha = {}) {
  if (predloha.uzMa) return 'Předlohu od zákazníka už máte z prvního e-mailu.';
  return vetaOPredloze({ ...predloha, povolena: true });
}

/** Odměna po zrušení (body 7.1 a 6.2), podle vyporadani().odmena; `rozhodnuto`, když ji už má schválenou nebo je domluvené, že žádná nebude. */
const VETY_ODMENY = Object.freeze({
  cast: 'Zaplatíme vám část odměny podle toho, jakou část kusu máte hotovou, za dokončený kus celou. Pošlete nám prosím fotku v odpovědi na tento e-mail.',
  cela: 'Odměnu vám zaplatíme celou.',
  dohoda: 'Odměna za hotovou část platí tak, jak jsme se domluvili.',
  rozhodnuto: 'Na domluvě o odměně se tím nic nemění.',
});
/** Kus k zákazníkovi už nepůjde, ale číslo zásilky má: balík pod ním je zrušený, nebo ho pošle někdo jiný. */
const VETA_CISLO_NEPLATI = 'Číslo zásilky, které jsme vám poslali, už nepoužívejte.';
/** Příze a rozpracovaný kus zpátky k nám (body 7.2 a 8.2). */
const VETA_PRIZE_ZPET = 'Přízi a rozpracovaný kus nám prosím pošlete zpět na naše náklady. Odpovězte na tento e-mail a domluvíme se, jak.';
/** Totéž, když má hotový kus (maHotovyKus()). */
const VETA_KUS_ZPET = 'Kus a zbytek příze nám prosím pošlete na naše náklady. Odpovězte na tento e-mail a domluvíme se, jak.';

/** „Vybrali jsme vás“ s pravidly podmínek: zakázku držíme, závazná bude až potvrzením (body 2.3 až 2.5). */
function teloRezervace({
  brand, zadani, predloha, odkaz, osloveniId, doplneni, podminkyOdkaz, zaplaceno, platiDo, vyprsela, chybiSouhlas, bezIco,
}) {
  const adresa = `${odkaz}/${osloveniId}`;
  const drzime = `zakázku <strong>${esc(jednoradkove(zadani.cislo))}</strong> pro vás držíme.`;
  const plati = 'Než zakázku závazně potvrdíme, potvrďte prosím, že vaše nabídka pořád platí. Jde to v účtu, nebo stačí odepsat: <strong>Nabídka platí dál.</strong>';
  return [
    ...(zaplaceno ? [
      odstavec(`${drzime} Zákazník už zaplatil. Závazné potvrzení s cenou, termínem a přízí vám pošleme zvlášť. Než přijde, prosím nic nekupujte a nezačínejte plést.`),
      ...(vyprsela ? [odstavec(plati)] : []),
    ] : [
      odstavec(`${drzime} Závazná bude, až ji zákazník zaplatí a my vám pošleme závazné potvrzení s cenou, termínem a zadáním.`),
      odstavec('Do té doby prosím nic nekupujte a nezačínejte plést.'),
      ...(vyprsela ? [odstavec(plati)] : []),
      ...(platiDo && !vyprsela ? [
        odstavec(`Vaše nabídka platí do <strong>${esc(ceskeDatum(platiDo))}</strong>. Dokud vám potvrzení nepošleme, můžete ji změnit nebo vzít zpět, stačí nám napsat.`),
      ] : []),
    ]),
    ...(chybiSouhlas ? [
      odstavec(`Než zakázku závazně potvrdíme, potřebujeme váš souhlas s ${odkazVeVete(brand, podminkyOdkaz, 'Podmínkami spolupráce')}.`),
      ...jakOdsouhlasit({ brand, adresa, bezIco }),
    ] : []),
    blokZadani(zadani, { doplneni }),
    odstavec(esc(vetaPredlohyVybrane(predloha))),
    ...(chybiSouhlas ? [] : [cta(brand, adresa, 'Otevřít zakázku')]),
    odstavec('Když máte dotaz nebo si to rozmyslíte, napište nám v účtu, nebo odpovězte na tento e-mail.'),
  ];
}

/**
 * Zakázku dostane jiná: proč, co s odměnou a s přízí (body 7.1, 7.2, 8.1 a 8.2).
 * Za předaný kus jí odměna patří i bez závazného potvrzení, stejně jako po zrušení.
 */
function teloVymeny({ brand, zadani, podminkyOdkaz, duvod, potvrzeno, poLhute, kod, predano, upleteno, doplnuje, prize, maOdmenu }) {
  const zakazka = oznaceni(zadani);
  const nepracujte = 'Prosíme, dál na ní nepracujte.';
  const { odmena, vratitPrizi } = vyporadani({ duvod, poLhute, kod, predano, upleteno, doplnuje, prize });
  const oOdmene = maOdmenu ? 'rozhodnuto' : (potvrzeno || predano) && odmena;
  let uvod;
  if (potvrzeno && duvod === 'neozyva' && poLhute) {
    const podminek = podminkyOdkaz ? odkazVeVete(brand, podminkyOdkaz, 'podmínek') : 'podmínek';
    uvod = `kus ze zakázky ${zakazka} nebyl předaný ani do 14 dnů po termínu, a proto od smlouvy odstupujeme (bod 8.2 ${podminek}).`;
  } else if (potvrzeno && ['vratila', 'dohoda'].includes(duvod)) {
    uvod = `u zakázky ${zakazka} smlouvu ukončujeme dohodou.`;
  } else if (potvrzeno) {
    uvod = `zakázku ${zakazka} rušíme.`;
  } else if (duvod === 'vzala-zpet') {
    uvod = `u zakázky ${zakazka} podle vaší zprávy nabídka už neplatí. Zadáme ji jinde.`;
  } else {
    uvod = `zakázku ${zakazka} ${['vratila', 'dohoda'].includes(duvod) ? 'podle naší domluvy ' : ''}zadáme jinde.`;
  }
  return [
    odstavec(`${uvod} ${duvod === 'chyba' ? 'Je to naše chyba, omlouváme se. ' : ''}${nepracujte}`),
    ...(kod && !predano ? [odstavec(VETA_CISLO_NEPLATI)] : []),
    ...(oOdmene ? [odstavec(VETY_ODMENY[oOdmene])] : []),
    ...(vratitPrizi && !maOdmenu ? [odstavec(maHotovyKus({ kod, upleteno, doplnuje }) ? VETA_KUS_ZPET : VETA_PRIZE_ZPET)] : []),
  ];
}

/**
 * Zrušená poptávka, pletařka má závazné potvrzení nebo kus předala: odměna
 * a příze (body 7.1 a 7.2), po předání jen odměna. Když už je o odměně
 * rozhodnuto (maOdmenu), nic dalšího se neslibuje ani nechce.
 */
function teloZruseniSmlouvy({ zadani, kod, predano, upleteno, doplnuje, prize, maOdmenu }) {
  const { odmena, vratitPrizi } = vyporadani({ kod, predano, upleteno, doplnuje, prize });
  const zrusena = `zakázka ${oznaceni(zadani)}, kterou jsme vám zadali, byla zrušena.`;
  if (maOdmenu) return [odstavec(zrusena), odstavec(VETY_ODMENY.rozhodnuto)];
  if (upleteno && !kod && vratitPrizi) return [odstavec(zrusena), odstavec(`${VETY_ODMENY[odmena]} ${VETA_KUS_ZPET}`)];
  if (odmena === 'cela') {
    return [
      odstavec(zrusena),
      odstavec(`${VETY_ODMENY.cela}${vratitPrizi ? ' Kus zákazníkovi už neposílejte, pošlete ho na naše náklady nám. Odpovězte na tento e-mail a domluvíme se, jak.' : ''}`),
      ...(kod && !predano ? [odstavec(VETA_CISLO_NEPLATI)] : []),
    ];
  }
  return [
    odstavec(`${zrusena} Prosíme, dál na ní nepracujte.`),
    odstavec(VETY_ODMENY.cast),
    ...(vratitPrizi ? [odstavec(VETA_PRIZE_ZPET)] : []),
    ...(kod ? [odstavec(VETA_CISLO_NEPLATI)] : []),
  ];
}

/**
 * E-mail pletařce po rozhodnutí. Čistá funkce (testy, náhled). Bere brand,
 * zadani a podle druhu:
 *   'vybrana'    – predloha ({ uzMa } nebo výsledek predlohaProPletarky())
 *                  a doplneni (upřesnění). Bez `odkaz` „Zakázka je vaše“. S ním
 *                  (odkazDoUctu()) „Vybrali jsme vás“ a tlačítko na zakázku
 *                  `osloveniId`: zakázku držíme, závazná je až po zaplacení.
 *                  S `podminkyOdkaz` k tomu platiDo (do kdy nabídka platí),
 *                  vyprsela, zaplaceno (zákazník už zaplatil), chybiSouhlas
 *                  a bezIco;
 *   'nevybrana'  – „Zakázku jsme zadali jinde“;
 *   'neaktualni' – „Poptávka už není aktuální“ (zrušená, pletařka nevybraná);
 *   'zrusena'    – „Zakázka byla zrušena“ (zrušená, pletařka vybraná);
 *                  potvrzeno (má závazné potvrzení) a k němu kod, predano,
 *                  upleteno, doplnuje a prize jako ve vyporadani(), maOdmenu
 *                  (o její odměně už je rozhodnuto);
 *   'omylem'     – „Zakázka zatím není zadaná“ (výběr byl omyl);
 *   'volna'      – „Zakázka je zase volná“ ostatním po vrácení nebo výměně:
 *                  odkaz, osloveniId, nabidla (poslala nabídku, má ji jen potvrdit);
 *   'vymenena'   – „Zakázku zadáme jinde“ původní vybrané po výměně: duvod
 *                  ('vratila', 'neozyva', 'dohoda', 'chyba', 'vzala-zpet'),
 *                  potvrzeno, poLhute (dnes už smíme odstoupit, odstoupitOd()),
 *                  kod, predano, upleteno, doplnuje, prize a maOdmenu jako
 *                  u zrušení, podminkyOdkaz (znění, kterým se smlouva řídí:
 *                  potvrzeni.podminkyOdkaz);
 *   'pokracuje'  – „Zakázka pokračuje“ po vrácení zrušené: odkaz, osloveniId;
 *   'doplnit'    – „Ještě jedna věc ke kusu“, když na fotkách něco chybí: text
 *                  obsluhy (doplnit), odkaz, osloveniId.
 * Údaj navíc druh nezmění. Bez cen. Vrací { subject, html }.
 */
export function emailRozhodnuti(druh, {
  brand, zadani = {}, predloha = {}, odkaz = '', osloveniId = null, doplneni = [], podminkyOdkaz = '',
  zaplaceno = false, platiDo = null, vyprsela = false, chybiSouhlas = false, bezIco = false,
  potvrzeno = false, duvod = '', poLhute = false, kod = false, predano = false, upleteno = false, doplnuje = false, prize = false,
  maOdmenu = false, nabidla = true, doplnit = '',
} = {}) {
  const sUctem = druh === 'vybrana' && Boolean(odkaz);
  const sPodminkami = Boolean(odkaz && podminkyOdkaz);
  const subject = sUctem ? predmetZakazky(NAZEV_VYBRANE_S_UCTEM, zadani) : predmetRozhodnuti(druh, zadani);
  const cislo = jednoradkove(zadani.cislo);
  const zakazka = oznaceni(zadani);
  const casti = [POZDRAV];
  if (sUctem && sPodminkami) {
    casti.push(...teloRezervace({
      brand, zadani, predloha, odkaz, osloveniId, doplneni, podminkyOdkaz, zaplaceno, platiDo, vyprsela, chybiSouhlas, bezIco,
    }));
  } else if (sUctem) {
    casti.push(
      odstavec(`zakázku <strong>${esc(cislo)}</strong> pro vás držíme. Závazná bude, až ji zákazník zaplatí. Potom se vám ozveme a domluvíme, jak k vám dorazí příze.`),
      odstavec('Do té doby prosím nic nekupujte a nezačínejte plést.'),
      blokZadani(zadani, { doplneni }),
      odstavec(esc(vetaPredlohyVybrane(predloha))),
      cta(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku'),
      odstavec('Když máte dotaz nebo si to rozmyslíte, napište nám v účtu, nebo odpovězte na tento e-mail.'),
    );
  } else if (druh === 'vybrana') {
    casti.push(
      odstavec(`zakázku ${zakazka} jsme se rozhodli zadat vám. Děkujeme!`),
      odstavec('<strong>Co bude dál:</strong> ozveme se vám s dalšími kroky a domluvíme, jak k vám dorazí příze. Plést můžete začít, až ji budete mít.'),
      blokZadani(zadani, { doplneni }),
      odstavec(esc(vetaPredlohyVybrane(predloha))),
      odstavec('Kdybyste zakázku nakonec nemohla vzít, nebo máte k zadání dotaz, odpovězte prosím na tento e-mail.'),
    );
  } else if (druh === 'nevybrana') {
    casti.push(
      odstavec(`zakázku ${zakazka} jsme tentokrát zadali jiné pletařce. Na e-mail se zadáním už nemusíte odpovídat.`),
      odstavec('Děkujeme, další zakázky vám pošleme, jak přijdou.'),
    );
  } else if (druh === 'neaktualni') {
    casti.push(
      odstavec(`poptávka ${zakazka} už není aktuální, zakázka se plést nebude. Na e-mail se zadáním už nemusíte odpovídat.`),
      odstavec('Děkujeme, další zakázky vám pošleme, jak přijdou.'),
    );
  } else if (druh === 'omylem') {
    casti.push(odstavec(`zakázku ${zakazka} jsme vám přiřadili omylem, omlouváme se. Zatím ji nemá nikdo. Ozveme se, až se rozhodne.`));
  } else if (druh === 'volna') {
    casti.push(
      odstavec(`zakázka ${zakazka} je zase volná. Jestli o ni máte zájem, ${nabidla
        ? `potvrďte${odkaz ? ' v účtu' : ''}, že vaše nabídka platí dál${odkaz ? ', nebo nám to napište v odpovědi na tento e-mail' : ''}.`
        : `${odkaz ? 'nabídněte v účtu cenu za práci a termín, nebo nám je napište' : 'napište nám cenu za práci a termín'} v odpovědi na tento e-mail.`}`),
      ...(odkaz ? [tlacitkoDoUctu(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku')] : []),
      ...(nabidla ? [odstavec(`${odkaz ? 'Bez účtu stačí odepsat' : 'Stačí odepsat na tento e-mail'}: <strong>Nabídka platí dál.</strong>`)] : []),
    );
  } else if (druh === 'vymenena') {
    casti.push(...teloVymeny({
      brand, zadani, podminkyOdkaz, duvod, potvrzeno, poLhute, kod, predano, upleteno, doplnuje, prize, maOdmenu,
    }));
  } else if (druh === 'pokracuje') {
    casti.push(
      odstavec(`zakázka ${zakazka} platí dál podle závazného potvrzení. Předchozí e-mail o zrušení prosím neberte v úvahu, omlouváme se.`),
      ...(odkaz ? [tlacitkoDoUctu(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku')] : []),
      odstavec('Když máte dotaz, stačí odepsat na tento e-mail.'),
    );
  } else if (druh === 'doplnit') {
    casti.push(
      odstavec(`než kus ze zakázky ${zakazka} pošlete zákazníkovi, potřebujeme ještě jednu věc:`),
      blokTextu('Co je potřeba doplnit', doplnit),
      ...(odkaz ? [tlacitkoDoUctu(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku')] : []),
      odstavec(odkaz
        ? 'Až to doplníte, klepněte v účtu znovu na Mám upleteno, nebo nám fotky pošlete v odpovědi na tento e-mail.'
        : 'Fotky můžete poslat v odpovědi na tento e-mail.'),
    );
  } else {
    casti.push(
      ...(potvrzeno || predano || maOdmenu ? teloZruseniSmlouvy({ zadani, kod, predano, upleteno, doplnuje, prize, maOdmenu }) : [
        odstavec(`zakázka ${zakazka}, kterou jsme vám zadali, byla zrušena. Prosíme, dál na ní nepracujte.`),
        odstavec(`Pokud ${sPodminkami ? 'už pletete' : 'jste už začala plést'} nebo vám přišla příze, odpovězte prosím na tento e-mail a domluvíme se, co dál.`),
        ...(kod ? [odstavec(VETA_CISLO_NEPLATI)] : []),
      ]),
      odstavec('Omlouváme se za komplikace a děkujeme za pochopení.'),
    );
  }
  const d = DRUHY_EMAILU[druh];
  const html = obalkaEmailuPletarce({
    brand, subject, nadpis: sUctem ? NAZEV_VYBRANE_S_UCTEM : d.nazev, podnadpis: cislo, telo: casti.join('\n'), ton: d.ton,
  });
  return { subject, html };
}

// ── Odměna ─────────────────────────────────────────────────────

/**
 * Doklad k odměně, který vystavil systém: Doklad o odměně (`druh` 'doklad'),
 * nebo vyúčtování. PDF přikládá volající. zakazka = číslo poptávky, splatnost
 * YYYY-MM-DD, ucetKonec z konecUctu(), penezenka = adresa Peněženky v účtu;
 * '' = účet ji zatím nemá a e-mail o ní nemluví. zaplaceno = den platby
 * (YYYY-MM-DD), když peníze odešly dřív než doklad. Vrací { subject, html }.
 */
export function emailDokladu({ brand, druh, cislo, zakazka, kVyplate, splatnost, ucetKonec, penezenka = '', zaplaceno = null }) {
  const nadpis = druh === 'vyuctovani' ? 'Vyúčtování' : 'Doklad o odměně';
  const subject = `${nadpis} ${cislo}`;
  const telo = [
    POZDRAV,
    odstavec(`odměnu <strong>${esc(kc(kVyplate))}</strong> za zakázku <strong>${esc(zakazka)}</strong> ${zaplaceno
      ? `jsme vám zaplatili <strong>${esc(ceskeDatum(zaplaceno))}</strong>`
      : `vám pošleme do <strong>${esc(ceskeDatum(splatnost))}</strong> na účet končící <strong>${esc(ucetKonec)}</strong>`}. Doklad je v příloze.`),
    ...(penezenka ? [tlacitkoDoUctu(brand, penezenka, 'Otevřít Peněženku')] : []),
    // Zaplacené odměně Nesedí to v účtu nejde.
    odstavec(`Když něco nesedí, napište nám${penezenka && !zaplaceno ? ' nebo klepněte v účtu na Nesedí to' : ''}.`),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis, podnadpis: cislo, telo, ton: 'green' }) };
}

/**
 * Pletařka má v účtu jiné číslo účtu než dřív, ať ho změnila ona, nebo obsluha.
 * ucetKonec = konec nového účtu, maDoklad = má schválenou odměnu, která ještě
 * není zaplacená. Vrací { subject, html }.
 */
export function emailZmenyUctu({ brand, ucetKonec, maDoklad = false }) {
  const subject = 'Změnilo se číslo účtu pro výplatu';
  const telo = [
    POZDRAV,
    odstavec(`odměny teď budeme posílat na účet končící <strong>${esc(ucetKonec)}</strong>. Když o téhle změně nevíte, hned nám prosím napište.`),
    ...(maDoklad ? [odstavec('U odměny, na kterou už doklad máte, se vám napřed ozveme.')] : []),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: subject, telo, ton: 'amber' }) };
}

/** Doklad, který pletařka dostala, už neplatí. Vrací { subject, html }. */
export function emailZrusenehoDokladu({ brand, cislo }) {
  const subject = `Doklad ${cislo} jsme zrušili`;
  const telo = [
    POZDRAV,
    odstavec('tenhle doklad už neplatí. Když k zakázce bude nový, pošleme vám ho.'),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: subject, telo, ton: 'blue' }) };
}
