# TODO – zprovoznění importu faktur z Google Disku

Faktura uložená do složky na Disku se sama vytěží a založí v One SEIL: automatika
běží přímo v serveru a nepotřebuje nikoho přihlášeného. Stránka má záložky Nenahrané
(doklady ještě bez faktury, včetně fronty automatiky) a Nahrané (s vazbou na fakturu).
Než je přístup hotový, stránka `/ucetnictvi/prijate-faktury/gdrive` hlásí, co konkrétně
chybí, a ukazuje čas i chybu poslední automatické kontroly.

---

## 1. Service account v Google Cloud

- [ ] [console.cloud.google.com](https://console.cloud.google.com) → vybrat nebo založit projekt
- [ ] **Enable APIs & Services** → zapnout **Google Drive API**
- [ ] **IAM & Admin → Service Accounts** → *Create service account* (název např. `one-seil`)
- [ ] U vytvořeného účtu **Keys → Add key → Create new key → JSON** → stáhnout soubor
- [ ] Poznamenat si `client_email` z JSONu (tvar `one-seil@…iam.gserviceaccount.com`)

## 2. Proměnná prostředí v Coolify

- [ ] Přidat env var `GOOGLE_SERVICE_ACCOUNT_JSON` = **celý obsah** staženého JSON souboru
      (v jedné proměnné; escapované `\n` v privátním klíči si aplikace přeloží sama)
- [ ] Redeploy aplikace

## 3. Nasdílení složky na Disku

- [ ] Na Google Disku u složky **SEIL - účetnictví** → *Sdílet*
- [ ] Vložit `client_email` service accountu, právo **Čtenář**

> Stačí nasdílet kořenovou složku – podsložky rok / měsíc / Přijaté faktury
> dědí přístup automaticky.

## 4. Nastavení v aplikaci

- [ ] **Nastavení firmy → záložka Google Disk → tužka vpravo nahoře** → vyplnit **ID složky**
      (z URL složky: `drive.google.com/drive/folders/`**`ID`**)
- [ ] Uložit

## 5. Ověření

- [ ] **Účetnictví → Přijaté faktury → ☁ Načíst z Google Disku**
- [ ] Vybrat rok a měsíc → měl by se vypsat seznam dokladů ze složky
- [ ] Naimportovat **jednu** fakturu a zkontrolovat vytěžená data (dodavatel,
      IČO, částky, datumy) a přiložené PDF
- [ ] Teprve pak spustit hromadný import

---

## Jak to funguje

Prochází se struktura `<sdílená složka> / <rok> / <měsíc> / Přijaté faktury`.
Názvy měsíců se poznávají tolerantně – `7. Červenec`, `07 - červenec`
i `Červenec` fungují, u podsložky stačí, že název obsahuje „přijaté“
(bez ohledu na diakritiku a velikost písmen).

Každý soubor se páruje přes Drive file ID (`accounting_invoices.gdrive_file_id`,
unikátní index), takže opakovaný import nic nezduplikuje – ani po přejmenování
nebo přesunu souboru na Disku. Stejné číslo od jiného dodavatele je nová faktura.

**Automatika** (`src/gdrive-import.js`) kontroluje každých 5 minut letošní
a loňský rok. První úspěšná kontrola jen zapíše, co ve složce je (stav `vychozi`
v `gdrive_soubory`), a nic neimportuje: ty doklady jsou v systému z POHODY a na
stránce nejsou předvybrané. Importuje se až to, co přibude později. Po změně ID
složky se výchozí stav zapíše znovu.

Před založením se hledá stejná faktura bez vazby na Disk: stejné IČO a číslo dokladu
a k tomu datum nebo částka, nebo stejné IČO, datum a částka; když jedna strana IČO nemá,
stejné číslo a název a k tomu datum nebo částka. U pletařky samotné datum a částka
nestačí, když má faktura jiné číslo: za dvě zakázky přijdou klidně týž den dvě stejné.
Shoda s jedinou fakturou se k ní připojí (doplní se vazba a chybějící příloha, číslo
a stav zůstávají). Chybějící je i příloha, na kterou záznam ukazuje, ale soubor na disku
není: přílohy uložené před trvalým svazkem (do 19. 8. 2026) zmizely s kontejnerem
a doplní se z Disku. Existující soubor se nepřepisuje. Číslo samo nestačí, u faktur
z POHODY je v `number` její interní číslo.

Když se nepřipojí a v systému je faktura se stejným číslem i dodavatelem, se stejným
číslem (bez ohledu na mezery a pomlčky), datem a částkou, nebo u dokladu bez čísla se
stejným dodavatelem, datem a částkou, soubor skončí stavem `chyba`, nic se nezaloží
a rozhodne člověk. Stejně skončí kopie Dokladu o odměně pletařky, ten je v účtenkách.
Datum v jiném tvaru než RRRR-MM-DD je taky chyba, jinak by se uložilo posunuté. Doklad
bez vytěženého čísla dostane jako číslo název souboru.

**Párování starých dokladů.** Na záložce Nenahrané zaškrtávátko v hlavičce vybere všechny doklady, pak Načíst vybrané. Doklad se připojí k faktuře podle čísla dodavatele (`supplier_number`, sloupec Doklad z exportu POHODY, doplňuje ho `scripts/import-faktury-xlsx.js`; porovnává se bez pomlček, mezer a písmen před aspoň šesti číslicemi, INV17895142 = 17895142), jinak podle IČO, data a částky. Vytěžení bere částky za celý doklad, i když je uhrazený zálohou a k úhradě zbývá 0 (konečné faktury WEDOSu). Starý doklad bez shody nikdy nezaloží fakturu: dostane stav `nesparovano`, automatika ho nezkouší a řádek nabídne Založit jako novou; víc naráz založí Založit vybrané nespárované jako nové. Faktury starší než export z POHODY číslo dodavatele nemají, párují se jen podle IČO, data a částky, případně po nahrání staršího exportu. Volba `jenParovat` u `importujSoubor()` vynutí totéž (jen připojit, nikdy nezaložit) u kteréhokoli souboru, i nového nebo chybového; použilo ji hromadné párování dokladů roku 2026 (5. 12. 2026).

Známé meze, které se neřeší, protože v řádku není uložený jeho původ:

- Dva doklady téhož dodavatele se stejným dnem a částkou a jiným číslem (dvě obnovy
  domén): když je jeden zadaný ručně nebo z POHODY, druhý se k němu připojí a číslo
  se nezapíše. Stejná shoda je jediná cesta k faktuře z POHODY s interním číslem.
  U pletařky to platí jen pro fakturu z POHODY, která její číslo nenese.
- Když takové řádky bez vazby na Disk existují dva a doklad má jiné číslo, připojení
  je nejasné, takže vznikne třetí řádek.
- Dva různí dodavatelé se stejným číslem, datem a částkou skončí chybou, faktura se
  založí ručně.
- Kopie téhož dokladu vytěžená nejdřív bez čísla (číslem je název souboru) a pak s číslem
  založí dva řádky. Opačné pořadí skončí chybou.

Nevytěžený doklad fakturu nezaloží. Zkusí se znovu po hodině, nejvýš 5×, pak
přijde push a zbývá ruční import ze stránky. Za jednu kontrolu se zpracuje nejvýš
25 dokladů. O nově načtených dokladech chodí push.

Ruční výběr na stránce běží na pozadí s ukazatelem průběhu; vytěžení jedné
faktury přes Claude trvá zhruba 10 sekund.

Když Google hlásí vypnuté Drive API, stránka i záložka Google Disk v Nastavení firmy ukážou odkaz na jeho zapnutí v Google Cloud.

Účet služby má přístup **jen pro čtení** (scope `drive.readonly`). Zapisuje jen
druhý směr níže, jménem připojeného Google účtu, a jen nové soubory a jejich verze;
nic nemaže.

---

## Druhý směr: z One SEIL na Disk

Přijatá faktura s přílohou založená v One SEIL (ručně, ze schránky invoice@, příloha
doplněná později) se nahraje do `<kořen>/<rok>/<měsíc>/Přijaté faktury` podle DUZP,
bez DUZP podle data vystavení (`src/gdrive-nahravani.js`). Chybějící složky se založí
ve tvaru sousedních (`12. Prosinec` vedle `11. Listopad`, bez háčků jako na Disku SEIL).
Nahrávají se jen faktury založené po prvním připojení účtu; starší na Disku většinou
jsou, jen bez vazby, a vznikly by kopie. Vyměněná příloha jde jako nová verze téhož
souboru, ale jen u souboru, který nahrál One SEIL. Smazaná faktura soubor na Disku
nechá. Vyúčtování odměny pletařky se nahraje, až když je zaplacené, do té doby jde
zrušit. Stav je na detailu faktury u přílohy, po 6 neúspěšných pokusech přijde push
a tlačítko Zkusit znovu.

Kontrola Disku nahraný soubor nevezme jako nový doklad: ID se vyhradí předem
(`files.generateIds`) a řádek `gdrive_soubory` je `naimportovano` dřív, než soubor
vznikne. Opakovaný pokus po výpadku nahraje soubor se stejným ID, kopie nevznikne.

Účet služby nahrávat nemůže (nemá úložiště, do „Můj disk“ ho Google odmítne), proto
OAuth jménem majitele složky (`src/gdrive-zapis.js`, scope `drive`):

- [ ] Google Cloud, projekt s účtem služby → **APIs & Services → OAuth consent screen**:
      typ External, stav **In production** (v Testing Google přihlášení po 7 dnech zneplatní)
- [ ] **Credentials → Create credentials → OAuth client ID → Web application**,
      Authorized redirect URI `https://one.seil.space/nastaveni/firma/disk/google/navrat`
- [ ] Coolify: `GOOGLE_OAUTH_CLIENT_ID` a `GOOGLE_OAUTH_CLIENT_SECRET` (klient z kroku výš),
      `MARKETING_SECRETS_KEY` už je; redeploy
- [ ] Nastavení firmy → Google Disk → **Připojit Google účet**, přihlásit se účtem, kterému
      složka patří. Google ukáže „aplikace není ověřená“: Rozšířené → Přejít na One SEIL.

## Schránka invoice@seil.cz

Přílohy e-mailů ve schránce se vytěží Claudem a založí jako přijaté faktury se zdrojem
E-mail, odtud jdou na Disk (`src/schranka-dokladu.js`, stránka Přijaté faktury → Ze
schránky). Schránka se jen čte. První kontrola zapíše, kde schránka je, a načítají se
až nové e-maily. Faktura a doklad o platbě se založí; zálohová faktura, dobropis a jiné
PDF se jen zapíšou jako Není faktura. Doklad, který v One SEIL už je (z Disku, ručně),
nic nezaloží: odkaz vede na něj a chybějící příloha se mu doplní. Fakturu nezaloží ani
kopie Dokladu o odměně pletařky a její faktury se rozlišují podle čísla jako u Disku.

- [ ] Coolify: `INVOICE_IMAP_PASSWORD` (heslo ke schránce invoice@seil.cz), redeploy
- [ ] Meta (Business Suite → Fakturace → Kontakty) a Sklik: fakturační e-mail invoice@seil.cz
- Google Ads u automatických plateb fakturu e-mailem neposílá ani nedává přes API;
  měsíční fakturu je potřeba stáhnout (Fakturace → Dokumenty) a nahrát do One SEIL.

---

## Neověřeno

Reálné volání Drive API a vytěžení skutečné faktury nebylo možné otestovat bez
přihlašovacích údajů. Otestované je (`test/gdrive-import.test.js`): procházení
složek proti nasimulovanému Drive API, výchozí stav, slučování, pokusy, migrace
proti čisté databázi a vykreslení stránky.

## Možné rozšíření

- [ ] **Předkontace** u importovaných faktur – teď se zakládají prázdné

---

## Hotovo

- [x] Export účtenek do POHODY (agenda Pokladna) – opraveno a ověřeno v provozu
- [x] Rychlý odkaz na Účtenky na homepage
- [x] Import z Google Disku – kód, stránka, dedup, běh na pozadí
- [x] Automatický import nových dokladů a push o výsledku
