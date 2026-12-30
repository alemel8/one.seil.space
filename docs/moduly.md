# Moduly systému

Každý modul je Fastify plugin registrovaný v `src/server.js`. Většina modulů vyžaduje přihlášeného uživatele; admin-only sekce navíc ověřují `request.user.is_admin`.

---

## Autentizace (`src/routes/auth.js`)

| Route | Popis |
|---|---|
| `GET /prihlasit` | Přihlašovací formulář |
| `POST /prihlasit` | Ověření e-mailu + bcrypt hesla, zápis session |
| `GET /odhlasit` | Zničení session |
| `GET /profil` | Profil přihlášeného uživatele |
| `POST /profil` | Uložení jména / změna hesla |
| `POST /profil/foto` | Upload profilové fotky (JPG/PNG/WebP, max 5 MB) |
| `POST /profil/foto/smazat` | Smazání profilové fotky |

---

## Dashboard (`src/routes/dashboard.js`)

| Route | Popis |
|---|---|
| `GET /` | Domovská stránka: Finance a Monitoring na jednu obrazovku, `?obdobi=`, `?strana=monitoring`, `?okno=` |
| `GET /api/prehled/finance` | Data sekce Finance za období (`?obdobi=` předvolba nebo `YYYY-MM`, případně `vlastni&od=&do=`) |
| `GET /api/prehled/monitoring` | Stav serveru, historie a aplikace za okno (`?okno=24\|72\|168`) |
| `GET /monitoring` | VPS dashboard (grafy RAM, CPU, disk, Docker, SSL) |
| `GET /api/latest` | JSON snapshot z `latest.json` (VPS stats) |
| `GET /api/history` | JSON z SQLite (72h historie metrik) |

Domovská stránka (`views/pages/home.ejs`, `public/js/domov.js`, `public/css/domov.css`)
se na širokém okně vejde bez posouvání; podrobnosti monitoringu jsou na druhé
stránce přepínané v liště. Šablona drží jen rámec, čísla a grafy kreslí skript
z dat vložených do stránky a po změně období z `/api/prehled/finance`. Období,
srovnání a kroky grafu počítá `src/prehled-domu.js`:

- „tento měsíc“ je celý kalendářní měsíc jako ve filtru dokladů, dny, které
  ještě nebyly, zůstanou v grafu prázdné;
- běžící období se srovnává se stejně dlouhým kusem předchozího (1.–29. 11.
  s 1.–29. 10.), uzavřený měsíc či rok s celým předchozím;
- graf jde do 45 dní po dnech, do 200 po týdnech (od pondělí), déle po měsících.

**Zdroje** filtruje prohlížeč bez dalšího dotazu: server pošle každý zdroj zvlášť
i s řadou do grafu (`financePoZdrojich` v `src/finance.js`). Příjmy jsou
Fakturace (vydané faktury mimo e-shopy) a každý e-shop podle objednávky faktury,
náklady přijaté faktury, účtenky a mzdy s odměnami. Vypnuté zdroje si pamatuje
prohlížeč (`localStorage`). Objednávky e-shopů a „K vyřízení“ se řídí
vybranými e-shopy, upomínky jsou fronta bez ohledu na období.

Finance vidí jen ten, kdo má v matici některou položku s výslovným `finance: true`
v katalogu (`FINANCNI_KLICE` v `src/access.js`: všechny dnešní položky Účetnictví
kromě Přijatých poptávek). Příznak je u položek Účetnictví povinný, takže nová položka
(nabídky, nákup) Finance neotevře, dokud ji někdo vědomě neoznačí; kdo vyřizuje
jen poptávky, nevidí tržby ani mzdy. Monitoring jen s `monitoring.vps`; obě JSON
adresy si to hlídají samy, strážce matice je nezná.

**Naposledy otevřené** (`src/naposledy-otevrene.js`, rozhodnutí majitele 14. 12. 2026)
nahradily pevné rychlé odkazy, které ukazovaly i místa, kam člověk nesmí. Jsou to
dlaždice stránek, které člověk sám naposledy otevřel, od nejnovější a jen na jeden
řádek (4 na širokém okně, na užším 2). Stránka je to, co svítí v menu (list katalogu
nebo odkaz menu s vlastní adresou), detail záznamu patří ke svému seznamu, adresa
mimo menu ke své položce katalogu (Trade SEIL, `extraPaths`). Zapisuje hook
`onResponse` v `src/server.js` po každé stránce HTML, kterou si prohlížeč načetl
jako dokument (ne `fetch`, ne 302, 403, 404), do `user_naposledy`. Práva se hlídají
při vykreslení, takže dlaždice stránky, o kterou člověk přišel, hned zmizí. Bez
Monitoringu jsou dlaždice dole na stránce Přehled, s ním na stránce Monitoring,
kde jsou v hlavičce i odkazy na Coolify a Claude Console. Ikony sekcí sdílí
s levým menu `src/ikony-sekci.js`.

### Přehledy sekcí (`src/prehledy-sekci.js`, `src/routes/prehledy-sekci.js`)

První stránka Práce, Monitoringu, CRM a Obchodu je **Přehled**: dashboard ve
vzhledu domovské stránky (lišta se stránkami a obdobím, řada KPI karet s mini
grafem a dlaždice K vyřízení, graf po krocích, tabulky). Šablony jsou ve
`views/pages/prehledy/`, společné kousky `views/includes/prehled-ukoly.ejs`,
`prehled-staty.ejs` a `prehled-sekce-graf.ejs`.

| Route | Stránky v liště | Co ukazuje |
|---|---|---|
| `GET /prace/prehled` | Můj čas, Úkoly | odpracováno a fakturovatelné (jen přihlášeného, den jako ve Výkazu), hodnota práce, dokončené úkoly, kam šel čas, stavy úkolů, nejbližší termíny, tým (jen správce s Výkazy) |
| `GET /monitoring/prehled` | Server a aplikace, Domény a nasazení | stav serveru a aplikací jako na domovské stránce (`?okno=`), expirace domén a SSL, poslední nasazení |
| `GET /monitoring/prehled/data` | | JSON stavu serveru za okno pro obnovu každou minutu (jen `monitoring.vps`) |
| `GET /crm/prehled` | Zákazníci, Pletařky | nové firmy, kontakty a pletařky, interakce, tržby od firem, follow-upy a končící smlouvy, stavy profilů pletařek |
| `GET /obchod/prehled` | Sklad, Katalog a slevy | naskladněno a vydáno, hodnota skladu (zásoba × poslední nákupní cena), rezervace, problémy skladu, katalogy po e-shopech, slevové kódy |

Období (`?obdobi=` jako na domovské stránce) a stránka lišty (`?strana=`) jsou
v adrese. Přehled sekce nemá JSON API: tabulky a dlaždice kreslí šablona, KPI
a graf `public/js/domov.js` (`renderSekce`) z `data.sekce` vloženého do stránky,
a změna období stránku načte znovu. Karty s grafem a tabulkou jdou pod sebe přes
celou šířku; na širokém okně graf vyplní zbytek výšky a dlouhá tabulka se
posouvá uvnitř.

Práva: položka katalogu má `prehledSekce: true`. Má vlastní řádek v matici
(štítek „jen s další stránkou“), ale `isAllowed` ji pustí jen tomu, kdo smí
aspoň jednu další stránku téže sekce, takže sám přehled sekci nikdy neotevře
(Obchod bez uložených práv nevidí ani správce). Každá karta se řídí stránkou,
ze které bere čísla: tržby od firem jen s Vydanými fakturami, pletařky
s Pletařkami, sklad se Skladem, stav serveru s Aktuálním stavem VPS. Přehled
CRM a Obchodu má `bezEshopu`: jsou to součty celé firmy, omezený na
podprojekty je nevidí. `overKatalog` hlídá nejvýš jeden přehled v sekci a že
v ní je i jiná stránka.

---

## Hledání (`src/hledani.js`, `src/routes/hledani.js`)

| Route | Popis |
|---|---|
| `GET /hledat` | Výsledky hledání po skupinách (`?q=`, min. 2, max. 100 znaků) |
| `GET /api/hledat` | Totéž jako JSON pro našeptávač v liště (`public/js/hledani.js`), 5 položek na skupinu |

Pole v horní liště (`Ctrl+K` / `⌘K`) našeptává od dvou znaků (debounce
250 ms, šipky a Enter, Esc zavře; Enter bez výběru odešle na stránku),
na mobilu ho nahrazuje lupa vedoucí na stránku.
Hledá se `ILIKE '%q%'` ve skupinách Stránky (položky katalogu přístupové
matice `ACCESS_SECTIONS` bez diakritiky – vše, na co uživatel smí, i stránky
mimo levé menu, např. `/trade`),
Firmy (`name`, `city`, `country`, `ico`), Kontakty (`first_name`,
`last_name`, `email`, `phone`), Objednávky (`order_number`, jméno, `email`,
`phone`, `invoice_number`, `company`, všechny e-shopy), Vydané faktury
(`number`, `client_name`; i zálohové se štítkem „Zálohová“, a když jsou
ve výsledku jen ony, „Všechny v seznamu“ vede na Zálohové faktury
`/ucetnictvi/zalohove-faktury`), Přijaté faktury (`number`, `supplier`),
Účtenky (`vendor`, `number`, `notes`), Projekty (název projektu i firmy), Úkoly (`code`,
`summary` – jako seznam, všem všechny), Tým (jméno, e-mail) a Přijaté poptávky
(číslo, jméno, e-mail, telefon, firma, název; štítek je stav, jen s právem
`ucetnictvi.poptavky` a jen poptávky, které uživatel smí vidět, viz Přijaté
poptávky).

**Smlouva „hledání = seznam“:** skupina hledá přesně v těch sloupcích, ve
kterých filtruje seznam, na který odkazuje „Všechny v seznamu →“. Kdo přidá
sloupec do `SKUPINY`, přidá ho i do `?q=` filtru seznamu (a naopak), jinak
hledání najde, co seznam neukáže.

**Práva:** `/hledat` není v katalogu přístupové matice – nemá vlastní data.
Každá skupina má klíč položky z `ACCESS_SECTIONS` (`pravo`) a dotáže se jen
tomu, kdo na její seznam smí (`isAllowed`); modul při startu odmítne klíč
mimo katalog, protože neznámý klíč by skupinu otevřel všem. `%`, `_` a `\`
v dotazu se escapují, NUL se odstraní, pod dva znaky se do databáze nejde.

**Výkon:** sekvenční čtení bez indexu, nejvýš 10 tabulek paralelně
s limitem 10 na skupinu a bez `COUNT(*)` – při objemech SEIL desítky ms.
Trigramové indexy (`pg_trgm`) až kdyby data nebo logy ukázaly potřebu;
`CREATE EXTENSION` chce práva na databázi a migrace běží při startu.

---

## Účetnictví – banka (`src/routes/accounting.js`)

| Route | Popis |
|---|---|
| `GET /ucetnictvi/banka` | Seznam bankovních transakcí účtu; víc aktivních účtů = záložky, `?ucet=<id>` (bez parametru první účet podle id, neznámý nebo neaktivní taky); `?likvidace=ano\|ne` jen zlikvidované (pohyb má fakturu, účtenku nebo interní doklad) nebo nezlikvidované |
| `POST /ucetnictvi/banka/vytvorit` | Manuální transakce do účtu z `bank_account_id` (jinak do prvního), měna podle účtu |
| `POST /ucetnictvi/banka/:id/parovat` | Spárovat s fakturou nebo účtenkou; už spárovaný pohyb odmítne (nejdřív zrušit párování), `redirect_to` vrací na detail faktury. K dokladu odměny pletařky jen platbu, která na ni přesně sedí, jinak se vrátí s `?nesedi=` (*Platba odměny pletařce* níž). Zálohovka objednávky, i už zaplacená, pak hned projde `poZaplaceniBezChyby` (konečná faktura z nabídky, balík po zaplacení v požadavku) |
| `POST /ucetnictvi/banka/:id/zrusit-parovani` | Zrušit párování (faktura nebo účtenka), `redirect_to` vrací na detail faktury nebo do seznamu; pohyb si zapamatuje, kdo párování zrušil (`matched_by` bez dokladu, *Dodatečné párování* níž), zálohovka objednávky se vrátí na Nezaplacena (`poZruseniParovani`, viz *Zrušené párování* u nabídek), faktura odměny pletařky taky. Pohyb s interním dokladem přesměruje na doklad, zrušit jde jen celý doklad |
| `POST /ucetnictvi/banka/fio` | Stáhnout pohyby z Fio hned (jinak každých 10 minut samo), výsledek v `?fio=ok\|pockat\|chyba&nove=&sparovano=` |
| `POST /ucetnictvi/banka/fio-historie` | Doplnit starší pohyby z Fio od `od` (výchozí 1. 1. 2026) do dneška, jen uložit, výsledek v `?historie=ok\|odemknout\|pockat\|chyba&nove=&od=` (*Starší pohyby* níž) |
| `GET /ucetnictvi/banka/zpetna-likvidace` | Návrh zpětné likvidace od `?od=` (výchozí 1. 1. 2026), výsledek v `?hotovo=1&zaplaceno=&pripojeno=&preskoceno=` (*Zpětná likvidace* níž) |
| `POST /ucetnictvi/banka/zpetna-likvidace` | Zlikvidovat zaškrtnuté páry (`pary` = `pohyb:doklad`) |
| `POST /api/webhook/banka` | Pohyby z jiného zdroje (hlavička `x-api-key: BANK_WEBHOOK_SECRET`), ukládají se a párují stejně jako z Fio |
| `GET /ucetnictvi/prehled` | Finanční přehled: stránky Přehled, Cash flow a Po splatnosti (`?strana=`), období jako na domovské stránce (`?obdobi=`, staré `?rok=&mesic=` vede na týž měsíc) |
| `GET /api/ucetnictvi/prehled` | Data Finančního přehledu za období (JSON, jen s právem `ucetnictvi.prehled`) |
| `GET /ucetnictvi/objednavky` | Seznam objednávek |
| `GET /ucetnictvi/objednavky/export.csv` | CSV export objednávek (tlačítko „↓ CSV“ v Přijatých objednávkách; podrobnosti v části Objednávky – Toneráček) |
| `GET /api/banka/doklady` | API: doklady pro autocomplete párování; `balik` u zaplacené zálohovky objednávky, které přiřazený pohyb pustí balík po zaplacení (`balikPoPripojeniPohybu`) |
| `GET /api/banka/pohyby?doklad=&q=` | API: nezlikvidované pohyby k dokladu pro okno Zlikvidovat bankou (*Zlikvidovat bankou z detailu faktury* níž) |
| `GET /api/cashflow` | API: data cash flow |

**Pohyby z Fio.** S `FIO_API_TOKEN` (a `FIO_API_TOKEN_EUR`, `FIO_API_TOKEN_USD` pro další účty, každý účet má u Fio vlastní token) stahuje `src/fio-banka.js` každých 10 minut
pohyby přes Fio API (`periods`, od posledního staženého dne s týdenním
překryvem, nejdál 89 dní zpátky). Stav a chyba posledního stažení je
v tabulce `fio_stahovani` (token jen jako otisk) a ukazuje se na stránce Banka: stažení u záložky svého účtu, chyby všech tokenů na každé záložce. Webhook zapisuje do prvního účtu.
První stažení novým tokenem začíná dneškem, starší pohyby doplní tlačítko
Doplnit starší pohyby (níž) nebo ruční import CSV (`npm run import:vypisy`);
nový token k účtu, který se už stahoval, naváže na předchozí. Duplicity hlídá
`external_id` (ID pohybu z Fio, v CSV „ID operace“ – totéž číslo).

**Starší pohyby** (`doplnHistorii()`, tlačítko Doplnit starší pohyby na
stránce Banka). Stáhne všemi tokeny pohyby od zadaného dne (výchozí
`HISTORIE_OD` = 1. 1. 2026) do dneška a zapíše je jako import
(`accounting_bank_imports`, formát `fio_api`), takže se **jen uloží
a nepárují**: zaplacená zálohovka by poslala starou objednávku do skladu.
Spáruje je člověk ve Zpětné likvidaci. Co už v One SEIL je, se přeskočí,
zarážka běžného stahování (`stazeno_do`) se nemění. Pohyby starší 90 dní
vydá Fio jen po odemčení tokenu v internetovém bankovnictví (Nastavení → API,
platí 10 minut), jinak vrací 422 a stránka to vysvětlí (`?historie=odemknout`).
Sdílí zámek s běžným stahováním a čeká na odstup 30 s mezi dotazy jednoho tokenu.

**Zpětná likvidace** (`src/zpetna-likvidace.js`, Banka → Zpětná likvidace).
Návrh párů ke schválení: nezlikvidované pohyby s VS od zadaného dne
a nestornované doklady bez pohybu, ke kterým podle VS patří – příjem k vydané
nebo zálohové faktuře (číslo, u zálohovky i číslo objednávky), výdaj
k přijaté (číslo od dodavatele, jinak číslo, a přesná částka). Měna musí
sedět, zaplacený doklad jen s přesnou částkou. Víc kandidátů rozhodne přesná
částka, jinak jde pohyb do části Nejasné k ruční likvidaci; totéž když jeden
doklad sedí na víc pohybů. Nezaplacený doklad se zaplatí ke dni pohybu,
zaplacenému se přiřadí pohyb, stav i den úhrady zůstanou. **Páry s varováním jsou předem
nezaškrtnuté**: jiná částka; pohyb, jehož párování nebo interní doklad
někdo zrušil (`matched_by` bez dokladu nebo zrušený doklad: „Párování této
platby někdo ručně zrušil.“, „Interní doklad k této platbě někdo zrušil.“);
stornovaná objednávka; zálohovka objednávky, které by po zaplacení něco
odešlo, a to podle jejího e-shopu: neodeslaná do skladu u e-shopu se skladem
(e-mail skladu vyplněný, ranní expedice ji pošle), balík Zásilkovny u e-shopu
s přepínačem *Balík po zaplacení převodem*, když by ho automat po zaplacení
podal (`balikPoZaplaceniSql` v `src/balik-po-zaplaceni.js`: převod bez čísla
zásilky se zbožím, neodeslaný, nevyřízený a automat ho ještě zkouší, a jen
platba za posledních 14 dní, starší automat nevezme), a objednávka z nabídky
(vystaví se a odešle konečná faktura). Zálohovka e-shopu bez skladu (Dílna)
bez balíku po zaplacení a mimo nabídku varování nemá: zaplacením se nic
neodešle. Varování má i už zaplacená zálohovka objednávky, které by přiřazený
pohyb pustil balík („…: po přiřazení platby se může hned podat.“, sloupec Co
se stane pak neříká „jen přiřadí pohyb“): automat bere přiřazený pohyb jako
platbu zapsanou teď a den platby je den úhrady dokladu, takže by podal balík
i k ruční úhradě, kterou dřív nebral (*Balík Zásilkovny po zaplacení*).
Stejně potvrzení přijaté platby zákazníkovi (*Potvrzení přijaté platby*):
pár zálohovky, po jehož zaplacení nebo přiřazení pohybu by potvrzení odešlo,
má varování („…: po zaplacení může zákazníkovi hned odejít potvrzení přijaté
platby.“, u přiřazení „po přiřazení platby“) a je nezaškrtnutý, sloupec Co se
stane u přiřazení řekne „přiřadí pohyb a může odejít potvrzení platby“.
Podmínka je táž jako u odeslání (`potvrzeniPlatbySql`
a `potvrzeniPlatbyMozne` v `src/potvrzeni-platby.js`), den platby je u
zaplacení den pohybu, u přiřazení den úhrady dokladu a den pohybu. Každý pár
se zapíše ve vlastní transakci a znovu se ověří, že pohyb i doklad jsou
volné; obsazený se přeskočí (`?preskoceno=`). Po zápisu běží u zálohovek
objednávek, i těch, kterým se pohyb jen přiřadil, `poZaplaceniBezChyby()`
jako po ručním párování, balík po zaplacení ale na
pozadí jako u *Stáhnout z Fio* (`baliky: 'na-pozadi'`): podání čeká na web
e-shopu až desítky sekund na objednávku a Cloudflare by požadavek po 100 s
utnul. Běh na pozadí je naráz jen jeden a objednávky během něj slije do
dalšího běhu přes všechny kandidáty; co nestihne (10 žádostí na běh,
restart), vezme automat při dalším stažení z Fio.

**Zlikvidovat bankou z detailu faktury.** Detail vydané, zálohové i přijaté
faktury bez pohybu má tlačítko Zlikvidovat bankou (s právem
`ucetnictvi.banka`): okno s nezlikvidovanými pohyby jen ve správném směru
(k vydané a zálohové příjmy, k přijaté výdaje), nahoře ty, kterým sedí VS
a částka (`pohybyKDokladu()`, hledá se v protistraně, zprávě, VS, účtu
i částce). Klik na pohyb ho hned spáruje (`/ucetnictvi/banka/:id/parovat`
s `redirect_to`) a vrátí se na detail. Spárovaný pohyb ukazuje karta na
detailu se Zrušit párování. Na telefonu má okno dva sloupce, datum je pod
částkou a VS pod protistranou. U zaplacené zálohovky objednávky, které by
přiřazený pohyb pustil balík po zaplacení (`balikPoPripojeniPohybu`
v `src/balik-po-zaplaceni.js`), okno neslibuje, že se přiřadí jen pohyb,
a varuje, že se balík může hned podat (`parovat` ho podá ještě v požadavku);
totéž řádek dokladu v okně Spárovat v Bance (`balik` z `/api/banka/doklady`).
Stejně u zálohovky, které by přiřazený pohyb poslal zákazníkovi potvrzení
přijaté platby (`potvrzeniPoPripojeniPohybu` v `src/potvrzeni-platby.js`,
`potvrzeni` z `/api/banka/doklady`): „Po přiřazení platby může zákazníkovi
hned odejít potvrzení přijaté platby.“ Den pohybu okno předem nezná, proto
„může“: pohyb starší 7 dní potvrzení nepošle.

**Párování plateb** (`src/banka.js`, společné pro Fio i webhook) páruje jen
příchozí platby, podle variabilního symbolu: nejdřív proti číslu faktury nebo
zálohovky, a když nic, proti číslu objednávky (zálohovka e-shopu se platí pod
ním). Porovnává se celý symbol s posledními 10 číslicemi čísla, obojí bez
úvodních nul (`invoiceVs()`), ne podřetězec: z banky sem jde každý příchozí
pohyb a krátký nebo cizí symbol nesmí sednout na náhodný doklad. Faktury
k dobírce se podle čísla nepárují – peníze posílá Zásilkovna souhrnně pod
vlastním symbolem – a stornované doklady taky ne. Páruje se jen jednoznačná
shoda: když symbol sedí na víc dokladů (20260042, ZF-20260042 i FV-2026-0042
mají týž VS), platba zůstane nespárovaná a rozhodne obsluha – ani shoda částky
nerozhoduje (`vyberDokladKPlatbe()`). Den úhrady (`paid_date`) je den pohybu
na účtu (`transaction_date`), automaticky i při ručním spárování
(`zaplatDokladPohybem()`) – u zálohovky z něj vystavená faktura bere DUZP.
Automaticky spárovaná faktura nese odkaz na pohyb (`bank_transaction_id`)
stejně jako po ručním spárování; dřív ho webhook nezapisoval.

**Odchozí platby** se párují jen s přijatými fakturami
(`najdiPrijatouKPlatbe()`): VS proti číslu od dodavatele (`supplier_number`,
bez něj proti číslu faktury) stejně zkrácenému jako u příjmů, a navíc musí
sedět částka i měna, protože VS si volí dodavatel a čísla různých dodavatelů
se opakují. Výdaj nikdy nehledá mezi vydanými, jinak by VS dodavatele mohl
„zaplatit“ naši zálohovku. Zaplacená přijatá faktura bez pohybu (z POHODY)
dostane jen odkaz, stav i den úhrady zůstanou.

**Dodatečné párování.** Faktura může přijít až po platbě (přijatá z Disku,
vydaná později). Po každém stažení z Fio (`stahniZFio()`, tedy nejpozději do
10 minut) zkusí `sparujNezlikvidovane()` znovu nespárované pohyby s VS za
posledních 90 dní, a to jen ty, které přišly z banky samy (`external_id`
bez `import_id`): import CSV a ručně zapsané se nebudí, protože zaplacená
zálohovka pošle objednávku do skladu. Pohyb, který mezitím zlikvidoval
člověk nebo interní doklad, se přeskočí, stejně jako pohyb, jehož párování člověk zrušil
(`matched_by` bez dokladu, zapisuje ho `zrusit-parovani` i zrušení interního
dokladu): podle VS by se jinak do 10 minut spároval zpátky, nejčastěji
k téže zálohovce, a zrušení by se tiše vrátilo i s balíkem a expedicí.
Pohyb se zrušeným interním dokladem se přeskočí i bez značky (zrušení
skriptem nemá uživatele, `zrusInterniDoklad` bez `uzivatelId`), stejně jako
ho dál nebere automat výplat Zásilkovny. Takový pohyb jde zlikvidovat jen
ručně (Zlikvidovat, nový interní doklad, Zpětná likvidace s varováním),
`parovat` značku přepíše. Ruční stažení počet hlásí zvlášť (`?dodatecne=`).

**Platba odměny pletařce.** Doklad o odměně je účtenka a tu `src/banka.js`
nehledá. S platbou ho spáruje `sparujOdmeny()` (`src/pletarky-odmeny.js`) po
každém stažení z Fio. Bere tytéž pohyby jako dodatečné párování, jen odchozí
v Kč, i platbu, která přišla dřív, než se odměna schválila. Musí sedět
variabilní symbol i částka na haléř a taková nezaplacená odměna musí být jen
jedna, jinak pohyb zůstane na obsluze. Pohyb nebo doklad, který zrovna drží
někdo jiný, nechá po 2 s na příští stažení a pokračuje dalším. Vyúčtování
a vlastní fakturu pletařky páruje `najdiPrijatouKPlatbe()` jako každou
přijatou. Ruční stažení počet hlásí zvlášť (`?odmeny=`).

Symbol Dokladu o odměně je 97 a číslice jeho čísla (OD27-0001 = 97270001). Jen
s číslicemi by ho dostala i cizí faktura 270001 a platba by skončila u ní.
Vyúčtování a vlastní faktura mají symbol z čísla jako každý doklad.

Ručně jde k dokladu odměny připojit jen odchozí platba v Kč přesně na částku
k výplatě, dokud odměna zaplacená není a doklad není zrušený
(`nesediSOdmenou()`, pod zámkem pohybu a dokladu). Jinak se nic nezapíše
a stránka řekne, která platba připojit jde, kdy odměnu zapsat jako Zaplaceno
jinak a co s penězi, které se vrátily (`?nesedi=<veřejné ID odměny>`,
`views/includes/nesedi-odmena.ejs`). Víc faktur a vyúčtování jednou platbou
rozepíše interní doklad, účtenky ne. Import výpisů z CSV fakturu u odměny
nespáruje a vypíše ji ke kontrole. Doklad z Už vyplaceno se páruje jako každý jiný.

Zrušené párování vrátí odměnu mezi K výplatě, protože den platby se čte
z pohybu (`vyplacenoSql()`). Vyúčtování a přiřazená faktura je zase Nezaplacená
(`odpojPlatbuOdFaktury()`), stejně po zrušení interního dokladu; vyúčtování,
jehož odměna je zrušená, se vrátí na Storno. Odměna zapsaná přes Zaplaceno jinak
nebo Už vyplaceno zůstane zaplacená. Když se Zaplaceno jinak vezme zpátky a faktura
platbu v bance má, zůstane zaplacená ke dni pohybu (`vzitPlatbuZpet()`).

**Zrušení interního dokladu** (`zrusInterniDoklad` v `src/interni-doklady.js`,
tlačítko na detailu dokladu; z Banky vede Zrušit párování pohybu s interním
dokladem na doklad) vrátí faktury, které doklad zaplatil, mezi nezaplacené
a uvolní pohyb se značkou `matched_by` = kdo doklad zrušil, jako zrušení
párování výš. Interní doklad zálohovku nezaplatí (jen vydané a přijaté
faktury, jinak `druh-faktury`), takže balík po zaplacení ani expedici
nespustí a jeho zrušení nemá co vracet.

**Likvidace.** Pohyb s přiřazenou fakturou, účtenkou nebo interním dokladem
(`matched_interni_doklad_id`, `src/interni-doklady.js`) je zlikvidovaný,
v seznamu má doklad ve sloupci Zlikvidováno a filtr `likvidace` ho odliší.
Ručně se likviduje ikonou v řádku: okno „Zlikvidovat: popis částka“ má
záložky Vydané faktury (se zálohovkami), Přijaté faktury a Účtenky, příjem se
otevře na vydaných, výdaj na přijatých (`/api/banka/doklady?type=issued|received|receipt`,
`invoice` = oba druhy faktur). Nabízí nestornované doklady bez pohybu, přijatou
s interním číslem a pod ním číslem od dodavatele (hledá se podle čísla,
interního čísla, čísla od dodavatele, odběratele i dodavatele; u přijaté
s prázdným odběratelem je název dodavatel). Dřív byly faktury v jednom seznamu
a 20 nejnovějších zaplnily vydané z e-shopů. Nezaplacené jsou první a výběrem se
zaplatí ke dni pohybu. Zaplacené (z POHODY, ručně, kartou) jsou za nimi
s označením Zaplacená a dostanou odkaz na pohyb, stav i den úhrady
zůstanou (`pripojPohybKZaplaceneFakture()`). U zaplacené zálohovky
objednávky to ale může pustit balík po zaplacení (přiřazený pohyb automat
bere jako platbu zapsanou teď), řádek to pak řekne (*Zlikvidovat bankou
z detailu faktury*). Zrušení párování jim vezme jen odkaz, kromě zálohovky
objednávky bez jiného spárovaného pohybu a bez konečné faktury: tu vrátí na
Nezaplacena (`poZruseniParovani`, *Zrušené párování* u nabídek), i když byla
zaplacená ručně ještě před přiřazením pohybu. Tlačítko dřív volalo `openModal` z `app.js`, která je
schovaná v jeho uzávěru, a nic neotevřelo; okno teď otevírá skript stránky.

---

## Faktury (`src/routes/invoices.js`)

| Route | Popis |
|---|---|
| `GET /ucetnictvi/vydane-faktury` | Seznam vydaných faktur; stará záložka `?typ=zalohove` přesměruje (302) na Zálohové faktury i s ostatními parametry (*Vydané a zálohové faktury* níž) |
| `GET /ucetnictvi/zalohove-faktury` | Seznam zálohových faktur, v menu Účetnictví → Faktury → Zálohové faktury; právo Vydaných faktur |
| `GET /ucetnictvi/dobropisy` | Seznam dobropisů, v menu Účetnictví → Faktury → Dobropisy; právo Vydaných faktur (*Dobropisy* níž) |
| `GET /ucetnictvi/vydane-faktury/:id/dobropis` | Formulář dobropisu k vydané faktuře: celá faktura, nebo vybrané položky a kusy |
| `POST /ucetnictvi/vydane-faktury/:id/dobropis` | Vystavit dobropis a se zaškrtnutím ho poslat zákazníkovi; chyba → `?chyba=<kód>` (`CHYBY_DOBROPISU`) |
| `GET /ucetnictvi/vydane-faktury/nova` | Formulář nové faktury |
| `POST /ucetnictvi/vydane-faktury/vytvorit` | Vytvořit fakturu |
| `POST /ucetnictvi/vydane-faktury/:id/smazat` | Smazat doklad bez překážky (*Smazání vydaného dokladu* níž) |
| `POST /ucetnictvi/vydane-faktury/smazat-vybrane` | Hromadně smazat vybrané doklady, jen s právem jednatele (*Hromadné mazání faktur* níž) |
| `GET /ucetnictvi/vydane-faktury?duplikovat=<id>` | Formulář nové faktury předvyplněný podle jiné (*Duplikace vydané faktury* níž) |
| `GET /ucetnictvi/vydane-faktury/:id` | Detail faktury |
| `GET /ucetnictvi/vydane-faktury/:id/pdf` | Stáhnout PDF |
| `POST /ucetnictvi/vydane-faktury/:id/odeslat-email` | Odeslat fakturu e-mailem |
| `POST /ucetnictvi/vydane-faktury/:id/upravit` | Upravit hlavičku i položky |
| `POST /ucetnictvi/vydane-faktury/:id/stav` | Změnit stav faktury |
| `POST /ucetnictvi/vydane-faktury/:id/upominka` | Odeslat upomínku (ručně) |
| `POST /ucetnictvi/vydane-faktury/upominky-vybrane` | Hromadně odeslat upomínky k vybraným fakturám, jeden e-mail na zákazníka (*Hromadné upomínky* níž) |
| `GET /ucetnictvi/upominky` | Fronta připravených upomínek |
| `POST /ucetnictvi/upominky/:id/odeslat` | Odeslat upomínku ze seznamu |
| `POST /ucetnictvi/upominky/:id/zrusit` | Zrušit upomínku |
| `GET /ucetnictvi/prijate-faktury` | Seznam přijatých faktur |
| `POST /ucetnictvi/prijate-faktury/vytvorit` | Vytvořit přijatou fakturu; duplicita vrátí 409 s hláškou a příloha se smaže |
| `GET /ucetnictvi/prijate-faktury/:id` | Detail přijaté faktury |
| `GET /ucetnictvi/prijate-faktury/gdrive` | Doklady na Google Disku a stav automatického importu (viz `docs/todo-google-disk.md`) |
| `POST /ucetnictvi/prijate-faktury/:id/upravit` | Uložit fakturu z detailu (celý řádek, pole přes `form=`); přesměruje na `?saved=1`, při chybě na `?error=duplicita` nebo `datum` s `&upravit=1` |
| `POST /ucetnictvi/prijate-faktury/:id/stav` | Změnit stav faktury |
| `POST /ucetnictvi/prijate-faktury/:id/priloha` | Nahrát nebo nahradit přílohu |
| `POST /ucetnictvi/prijate-faktury/:id/smazat` | Smazat fakturu bez spárované platby (*Smazání přijaté faktury* níž) |
| `POST /ucetnictvi/prijate-faktury/:id/objednavky` | Přiřadit vybrané vydané objednávky zboží (`doklad`, víc hodnot) k faktuře (migrace 083, sekce Nákup); právo `ucetnictvi.vydane-objednavky-zbozi` (jinak 403) a objednávky v rozsahu, chyba → `?error=` |
| `POST /ucetnictvi/prijate-faktury/:id/objednavky/:did/odebrat` | Odebrat vydanou objednávku z faktury (právo zboží, objednávka v rozsahu, jinak 404) |
| `POST /ucetnictvi/prijate-faktury/smazat-vybrane` | Hromadně smazat vybrané faktury, jen s právem jednatele (*Hromadné mazání faktur* níž) |
| `POST /ucetnictvi/vydane-faktury/pohoda-xml` | POHODA XML – agenda Vydané faktury |
| `POST /ucetnictvi/prijate-faktury/pohoda-xml` | POHODA XML – agenda Přijaté faktury |
| `GET /ucetnictvi/sablony-faktur` | Jen přesměrování (301) na `/projekty/sablony` – šablony opakovaných faktur patří k projektu (*Projekty* níž) |

Ručně vystavená faktura dostane `project_id`, když má firma odběratele právě
jeden projekt; při víc projektech se přiřadí na detailu projektu (Fakturace →
Faktury firmy bez projektu). Odeslání e-mailem dělá `odeslatFakturu()`, kterou
sdílí tlačítko na detailu i generátor šablon.

### Vydané a zálohové faktury

Zálohové faktury (`type = 'proforma'`) mají v menu vlastní položku Účetnictví →
Faktury → Zálohové faktury a vlastní adresu `/ucetnictvi/zalohove-faktury`.
Vlastní právo ani řádek v matici nemají: v katalogu jsou odkazem menu, který se
řídí právem Vydaných faktur, a strážce zná jejich adresu z `extraPaths` Vydaných
faktur (`src/access.js`). Kdo nemá Vydané faktury, nevidí ani zálohové a na jejich
adrese dostane 403.

Oba seznamy kreslí jedna obsluha `seznamVydanych()` se záložkami Vydané | Zálohové
(`DRUHY_VYDANYCH`): záložky vedou na dvě adresy, drží filtr a stav a odznak říká,
kolik shod filtru je ve druhém seznamu. Stránkování, formulář filtru i Zrušit filtr
jedou po adrese seznamu. Detail obou druhů zůstává na `/ucetnictvi/vydane-faktury/:id`
(odkazy v e-mailech, bance, CRM a projektech), v menu ale svítí seznam podle druhu
dokladu (`seznamVydanehoDokladu()`) a tam vede i Zpět a návrat po smazání.

Dřív byly zálohové záložkou `?typ=zalohove`. Ta přesměruje 302 na novou adresu
i se stránkou, filtrem a hledáním, jen bez `typ`. Ne 301: trvalé přesměrování si
prohlížeč uloží a po návratu na starší verzi by vedlo na adresu, kterou ta nezná.
Opakovaný nebo neznámý `typ` dál otevře Vydané.

### Dobropisy

Dobropis je opravný daňový doklad k vydané faktuře (`type = 'dobropis'`,
migrace 100, `src/dobropisy.js`). Rozhodnutí majitele 17. 12. 2026: dobropis jen
k vystavené faktuře; jedna řada `YY04NNNNN` (RR04 jako opravné doklady v POHODĚ)
pro SEIL i e-shopy (`invoice_number_series.entity_type = 'dobropis'`, Nastavení
firmy → Číselné řady); peníze za kartu se vrací ručně ve Stripe přes odkaz
z detailu dobropisu, platba převodem nebo QR převodem z účtu firmy.

- **Částky** jsou záporné (o kolik se faktura snižuje), položky odkazují na
  položky faktury (`opravuje_item_id`). Dobropisy po částech nevrátí víc kusů,
  než faktura měla, a poslední zbytek položky se počítá odečtem, ať součet
  dobropisů vyjde na haléř. Faktura bez položek (import z POHODY) jde jen celá.
- **Stav:** Nezaplacena = K vrácení, Zaplacena = Vráceno (s datem vrácení),
  Storno = vystavený omylem, fakturu už nesnižuje. Po splatnosti dobropis nemá.
- **Detail** bydlí na `/ucetnictvi/vydane-faktury/:id` jako zálohovka (vlastní
  šablona `dobropis-detail.ejs`) s kartou Vrácení peněz: u karty postup a odkaz
  na hledání platby ve Stripe podle čísla objednávky, u převodu postup bez čísla
  účtu zákazníka. Úprava položek není: chybný dobropis se stornuje nebo smaže.
- **Faktura** s dobropisem má kartu Dobropisy a nejde smazat (`PROC_NELZE_SMAZAT.dobropis`).
  Storno faktury, která už odešla e-mailem nebo je v POHODĚ, okno změny stavu
  jen varuje a nabídne dobropis (rozhodnutí majitele, storno zůstává možné).
- **Storno objednávky** s fakturou nabídne v okně storna (výběr stavu
  v záhlaví detailu, `volbyStavu` v `src/stav-objednavky.js`) druhé zaškrtávátko
  „Vystavit dobropis k faktuře … na …“ na celý zbytek faktury, předem
  zaškrtnuté, pod volbou e-mailu o stornu; otázka okna to vysvětlí. Dobropis
  odejde e-mailem se zaškrtnutým odesláním a otevře se jeho detail, chyba se
  vrátí na detail objednávky hláškou nad záložkami (`?dobropis=<kód>`). Skryté
  pole `dobropis` ve formuláři zapne až skript, bez JS se dobropis nevystaví.
  Zaplacená objednávka bez faktury dostane doklad k přijaté platbě a dobropis
  (níž), nezaplacená nic. Opakované uložení storna nový
  dobropis nevystaví (routa ho bere jen při přechodu na Stornována).
- **PDF** je šablona faktury s nadpisem Opravný daňový doklad, opravovaným
  dokladem, důvodem a datem uskutečnění opravy (`taxable_date`), bez platebních
  instrukcí a QR.
- **POHODA:** export vydaných faktur bere i dobropisy jako `issuedCorrectiveTax`
  (vydaný opravný daňový doklad CZ) se záporným souhrnem, `symPar` = VS
  opravované faktury, datem opravy v `dateTax` a `dateKHDPH` a pozdějším z data
  opravy a vystavení v `dateApplicationVAT` (§ 42 odst. 6 ZDPH). Před
  ostrým použitím ověřit zkušebním importem.
- **Přehledy tržeb** (Finanční přehled, domovská stránka, přehled CRM, ziskovost
  a fakturace projektu, cash flow) počítají vydané faktury snížené o platné
  dobropisy. Neuhrazeno u projektu jen z faktur.
- **Párování s bankou:** odchozí platba s přesnou částkou a VS dobropisu, faktury
  nebo objednávky ho označí za vrácený (`najdiDobropisKPlatbe` v `src/banka.js`),
  když nesedí i na přijatou fakturu. Vrácení přes Stripe se zapíše ručně.
- **Zápočet:** dobropis na celou nezaplacenou fakturu (nedoručená dobírka) ji
  hned zlikviduje interním dokladem druhu `zapocet` (`zapoctiDobropis`
  v `src/interni-doklady.js`). Peníze se nevrací. Smazat dobropis jde až po
  zrušení interního dokladu.

### Daňový doklad k přijaté platbě

Objednávka zaplacená převodem nebo kartou a stornovaná dřív, než dostala fakturu
(`src/doklad-k-platbe.js`, migrace 120). DPH vznikla přijetím peněz (§ 20a odst. 2
ZDPH) a k zálohové faktuře dobropis vystavit nejde. Storno proto vystaví dva
doklady: vydanou fakturu s příznakem `doklad_k_platbe` (DUZP = den platby, číslo
z řady e-shopu) a k ní dobropis na celou částku. DPH obou je dohromady nula, když
se peníze vrátí v témže měsíci. Zákazníkovi jdou v jednom e-mailu.

- Dobírky se to netýká, bez faktury za ni nikdo nezaplatil.
- U dříve stornované objednávky je tlačítko na záložce Doklady
  (`POST /ucetnictvi/objednavky/:id/doklad-k-platbe`).
- Když se přijaté platby liší od částky objednávky o víc než 1 Kč, nic nevznikne
  a doklad se vystaví ručně.
- Doklad neodepisuje sklad a neblokuje fakturu obnovené objednávky.

### Uzávěrka pro POHODU

`/ucetnictvi/uzaverka` (`src/uzaverka.js`, `src/routes/uzaverka.js`, migrace 120):
jeden soubor XML za měsíc se všemi doklady pro přiznání k DPH a kontrolní hlášení.
Výchozí je předchozí měsíc.

- **Co nese:** vydané faktury, doklady k přijaté platbě, dobropisy, přijaté
  faktury a dobropisy, účtenky (hotovost do Pokladny, ostatní do Ostatních
  závazků), po zapnutí v nastavení i interní doklady Vyměření DPH. Měsíc určuje
  DUZP, u dobropisu pozdější z opravy a vystavení, u účtenky její datum. Storno
  a doklady označené V POHODĚ nebo Odesláno se vynechají. Účtenku, kterou účetní
  zadala ručně, One SEIL nepozná.
- **Odměny pletařkám** jdou s ostatními doklady: Doklad o odměně mezi ostatní
  závazky pod symbolem, kterým se platí (97…, `symbolOdmenySql()`), vyúčtování
  a vlastní faktura pletařky mezi přijaté faktury. XML je stejné jako ve vybraném
  exportu. Odměnu zrušenou až po vytvoření souboru ukáže kontrola mezi změněnými
  jako „(storno)“ a nový doklad odejde v dalším souboru.
- **Co nenese:** zálohové faktury, interní doklady výplat a pohyby v bance. DPH
  neovlivní a bez předkontací účetní by se zaúčtovaly špatně.
- **Opozdilé doklady** z posledních tří měsíců jdou taky. Přijatá faktura a účtenka
  uplatní odpočet, ze zahraničí celé samovyměření, v měsíci uzávěrky (`dateTax`), do
  hlášení jde s původním DUZP (`dateKHDPH`) a v přehledech toho měsíce zůstane
  i po odeslání. Vydaná a přijatá bez odpočtu zůstávají ve svém měsíci a stránka
  upozorní na dodatečné přiznání.
- **Kontroly** mají úroveň chyba (soubor vznikne jen s potvrzením) a varování:
  DIČ a číslo dokladu nad 10 000 Kč (cizí měna po přepočtu), součty, sazba DPH,
  částka mimo DPH, DUZP, odpočet cizí DPH, předkontace, která chybí nebo je jen odhad
  (posledních pět faktur dodavatele ji nemá stejnou), členění, které
  faktuře s odpočtem zavře přiznání, zahraniční dodavatel bez státu nebo DIČ (odkaz
  vede na jeho firmu, když do dokladu údaje propíše, jinak na doklad), zaplacené
  objednávky bez faktury, storna bez dobropisu, nevrácené peníze, přijaté platby bez
  dokladu (jednotlivě, může k nim chybět DPH na výstupu), počet odchozích bez dokladu
  a doklady změněné po odeslání. Samo doplněné DIČ se jako změna hlásí jen
  u dokladu, který ho v kontrolním hlášení potřebuje: s odpočtem nad 10 000 Kč
  a u každého, který patří k samovyměření, nebo k němu patřil při odeslání.
- **Samovyměření DPH ze zahraničí** (`src/samovymereni.js`): přijaté faktury od
  zahraničních dodavatelů bez DPH (Google, Meta, Twilio, Anthropic). Daň z nich
  přiznává SEIL a zároveň si ji odečte, v kontrolním hlášení jsou všechny v části
  A.2. Do POHODY jdou mimo přiznání a daň k nim nesou dva interní doklady,
  přiznání a odpočet. Buď je účetní vyrobí průvodcem Záznam → Operace → Vyměření
  DPH, nebo jdou v souboru (Nastavení firmy → Export do POHODY → Vyměření DPH ze
  zahraničí, výchozí vypnuto). Nikdy obojí, POHODA k nim z XML nemá vazbu na fakturu
  a daň by byla v přiznání dvakrát. Karta na stránce je seznam: základ v Kč, daň,
  řádky přiznání, zkratky členění a poznámka „v souboru“ u faktur, které vyměřil
  soubor. Ostatní zůstanou na účetní: chybí jim stát, DIČ nebo kurz, jsou bez
  odpočtu, mají vlastní členění, nebo odešly ručním exportem. Karta zůstává i po
  vytvoření souboru, poznámka se pak řídí uloženým XML. Počítá se službami; zboží
  a osvobozené služby zařadí účetní.
- **Vytvoření** soubor uloží a doklady označí `pohoda_exported_at`. Stáhnout jde
  kdykoli znovu beze změny. Další soubor téhož měsíce nese jen nové doklady.
  Zrušení vrátí doklady mezi neodeslané, patří jen k souboru, který v POHODĚ není.
- **Právo** `ucetnictvi.uzaverka`; migrace ho zavřela lidem bez Vydaných faktur,
  Přijatých faktur nebo Účtenek, omezený na podprojekty stránku nevidí.

### Vystavení faktury

Ruční faktura se zadává po položkách (popis, množství, MJ, cena/MJ, sazba DPH).
Základ, DPH i celkovou částku počítá vždy server z odeslaných řádků – součty
ve formuláři jsou jen náhled. Server odmítne fakturu bez klienta, bez položek,
s nulovou částkou nebo s číslem, které už existuje (vydané a zálohové faktury
mají unikátní index na dvojici typ + číslo; přijaté jsou jedinečné jen v rámci
dodavatele, viz níže).

Číslo přijaté faktury přiděluje dodavatel, takže stejné číslo od dvou dodavatelů
je v pořádku (migrace 044). Stejný dodavatel znamená stejné IČO po odstranění
mezer, úvodních nul a předpony CZ, bez ohledu na velikost písmen (`ico_klic`
z migrace 045, stejně `scripts/lib/dodavatel.js`), a když IČO chybí, stejný název
bez ohledu na velikost písmen a okrajové mezery. Různá IČO jsou různí dodavatelé
i se stejným názvem. Index neumí shodu řádku s IČO a řádku bez IČO, tu hlídá aplikace
(`src/prijata-faktura.js`): stejné číslo a název, jedna kopie bez IČO. Import z Disku
navíc odmítne stejné číslo, datum a částku, i když se dodavatel vytěžil jinak, a doklad
bez čísla se stejným dodavatelem, datem a částkou.
Tohle hlídání je dotaz před zápisem, ne atomické, a při úpravě faktury běží jen
při změně čísla nebo dodavatele, aby dvojice vzniklá dřív nezablokovala uložení.

### Faktura k objednávce e-shopu

Vzniká přepnutím objednávky na „Vyřízena" (nebo záchrannou akcí
`POST /ucetnictvi/objednavky/:id/generovat-fakturu`) v `generateInvoiceForOrder()`.
Objednávka ze schválené nabídky ji dostane už po zaplacení zálohovky (viz
*Přijaté poptávky → Konečná faktura hned po zaplacení zálohovky*). Stav, den úhrady a DUZP (`taxable_date`) určuje
`uhradaFakturyObjednavky()` v `src/danovy-doklad.js`:

| Platba | Stav | `paid_date` = `taxable_date` |
|---|---|---|
| Platba kartou | Zaplacena | pražský den `shop_orders.paid_at`; bez něj (zaplaceno před migrací 039) pražský den založení objednávky, je-li ve stavu „Zaplaceno" nebo „Vyřízena"; jinak den vystavení |
| Bankovní převod | Zaplacena | den úhrady zálohové faktury |
| Dobírka | **Nezaplacena** | `paid_date` prázdné, DUZP = den vystavení (plnění = odeslání) |
| cokoli jiného | Zaplacena | den vystavení (dosavadní chování) |

**Datum na dokladu není den vystavení.** Faktura vzniká dny po platbě, ale daňový
doklad musí nést den přijetí úplaty (§ 29 odst. 1 písm. h ZDPH). Dřív dostala
karta zaplacená 1. 9. na fakturu „zaplaceno 7. 9.". Data dokladů k objednávce
– vystavení, splatnost, DUZP i rok a měsíc v čísle z řady – se počítají
v pražském čase (`src/prazsky-cas.js`): kontejner běží v UTC a platba ve 0:30
by jinak spadla do předchozího dne. Výjimkou je přepnutí na „Po splatnosti"
(`CURRENT_DATE` databáze) – proběhne o hodinu dvě později, na dokladu to nic
nemění.

**Karta zaplacená před migrací 039** nemá `paid_at`. Karta se platí rovnou
v pokladně, takže za den přijetí úplaty se bere pražský den založení objednávky
– jen u objednávky vedené jako zaplacená („Zaplaceno", „Vyřízena"). Počítá se
při vystavení (`denPlatbyKartou()`), do databáze se nic nedopisuje.

**Den úhrady zálohovky je den, kdy přišly peníze.** Automatické i ruční
spárování s bankou ho bere z pohybu na účtu; ruční změna stavu na „Zaplacena"
ho chce ve formuláři (předvyplněný už zapsaným dnem úhrady, jinak pražským
dneškem; bez něj pražský dnešek, ne `CURRENT_DATE`). Den kliknutí by posunul
DUZP vystavené faktury, klidně do jiného měsíce DPH.

**Potvrdil majitel 20. 10. 2026:** u karty a převodu se den přijetí úplaty
tiskne pod nadpisem „Datum uskutečnění zdanitelného plnění"; DUZP dobírky je
den vystavení faktury (ne předání dopravci ani doručení); starší karty bez
`paid_at` berou den založení objednávky. Měnit jen po dohodě s účetní.

**DUZP jde opravit** v úpravě vydané faktury (pole DUZP, prázdné = datum
vystavení). Je to cesta pro karty zaplacené jindy než v den založení objednávky
(před migrací 039) a pro potvrzení platby, které dorazilo po půlnoci.

**Dobírka zaplacená není.** Zákazník platí dopravci při převzetí; „zaplacená"
faktura by u nevyzvednuté zásilky zůstala bez peněz. Za zaplacenou ji označí
obsluha (změnou stavu s datem úhrady), až Zásilkovna peníze pošle – automatické
párování podle čísla faktury ji vynechává.

Číslo vystavené faktury se zapíše do `shop_orders.invoice_number`. Do vystavení
je sloupec prázdný; dřív v něm od založení objednávky leželo vymyšlené
`FV-<rok>-<objednávka>`. E-shopu (`GET /api/toneracek/orders`, `…/by-number`)
jde v `invoice_number` číslo vydané faktury z `accounting_invoices`, ne obsah
sloupce – u starších objednávek by to bylo to vymyšlené. Bez vydané faktury
prázdné.

### PDF a odeslání

PDF vykresluje `src/pdf.js` přes headless Chromium ze šablony
`views/pdf/invoice.ejs`. Variabilní symbol počítá `invoiceVs()` v
`src/series-format.js` – z čísla vezme posledních 10 číslic, aby se vešel do
limitu banky a zároveň zůstal podřetězcem čísla faktury, na kterém stojí
auto-párování plateb.

Co doklad říká o úhradě, rozhoduje `zobrazeniUhrady()` v `src/danovy-doklad.js`
– jedno místo pro šablonu i e-mail:

- **Vydaná faktura vždy tiskne „Datum uskutečnění zdanitelného plnění"** –
  `taxable_date`, bez něj datum vystavení. Zálohová faktura ho netiskne, daňovým
  dokladem není.
- **Zaplacená** má razítko ZAPLACENO a žádné platební instrukce ani QR kód.
- **Dobírka** (podle `payment_method` objednávky, faktura ho nenese) nemá razítko
  ZAPLACENO ani PO SPLATNOSTI, číslo účtu ani QR – místo nich štítek DOBÍRKA,
  splatnost „Při převzetí" (ne datum +14 dní z databáze, to slouží jen
  hlídání nespárovaných dobírek), součet „K úhradě dobírkou" a „Úhrada
  dobírkou při převzetí zásilky". Volající proto předává `paymentMethod`.
- „Forma platby" je způsob platby objednávky; u faktur mimo e-shop „Bankovní převod".
- Data tiskne `ceskeDatum()`, ne `toLocaleDateString()` – nezávisle na pásmu
  procesu. Totéž splatnost v e-mailu a data v detailu faktury v administraci.

`renderInvoiceHtml()` vrací totéž HTML bez prohlížeče – na něm stojí test
`test/danovy-doklad.test.js`.

Odeslání e-mailem předvyplní adresu z faktury, jinak ji dohledá v CRM (kontakt →
firma → IČO). Každý pokus se zapíše do `invoice_emails` včetně chyby, odeslané
PDF se archivuje do `data/pdfs` a cesta se uloží do `pdf_path`. E-mail říká
o úhradě totéž co PDF: platební údaje jen tam, kde je má i PDF, zaplacená faktura
není „k úhradě" a dobírka nemá splatnost, ale „K úhradě při převzetí".

CSV export vydaných faktur má DUZP v posledním sloupci (bez `taxable_date` datum
vystavení), ať dosavadní sloupce zůstaly na svých místech.

Exporty vydaných i přijatých faktur (`/ucetnictvi/vydane-faktury/export.csv`,
`/ucetnictvi/prijate-faktury/export.csv`) předsadí apostrof textu, který začíná
znakem vzorce (=, +, -, @, tabulátor, CR): číslo, klient nebo dodavatel, IČO,
měna, stav a interní číslo (`bezVzorce` v `src/csv.js`, jako export objednávek).
Jméno klienta přichází z pokladny e-shopu, dodavatel a číslo z dokladu
z Google Disku, „=…“ by tabulka jinak vzala jako vzorec. Částky a data se
nemění, záporná částka zůstane číslem. Do 5. 12. 2026 šel text do těchto
exportů bez ochrany. Export účtenek má jiný tvar a chrání jen jméno na Dokladu
o odměně: to si do údajů k výplatě píše pletařka sama.

### Hlídání splatnosti a upomínky

`checkOverdueInvoices()` v `src/healthcheck-worker.js` běží každých 5 minut a:

1. `markOverdueInvoices()` – přepne prošlé faktury z „Nezaplacena" na „Po splatnosti",
2. `prepareReminders()` – podle prahů v `company_settings.reminder_levels`
   (výchozí 3 / 14 / 30 dní) založí upomínku ve stavu `ceka`; vždy jen nejvyšší
   dosažený stupeň, ať klientovi nechodí tři naráz. **Faktury k dobírce
   vynechá** – zákazník platí dopravci a peníze posílá Zásilkovna, takže „po
   splatnosti" znamená nespárovanou dobírku, ne dluh zákazníka,
3. jednou denně pošle souhrn do nastavených notifikačních kanálů – dobírky v něm
   zůstávají, ať je obsluha spáruje.

**Upomínky se nikdy neodesílají automaticky.** Worker je jen připraví do fronty na
`/ucetnictvi/upominky`, odeslání spouští člověk. Tři stupně důrazu (upozornění →
upomínka → předžalobní výzva) definuje `sendReminderEmail()` v `src/email.js`.
Upomínka firemnímu klientovi (`firemniUpominka()`) má tutéž obálku jako firemní
faktura včetně skryté kopie na `obchod@seil.cz` (`INVOICE_BCC`); upomínka
zákazníkovi e-shopu kopii nemá.
**Upomínku k dobírce nejde poslat ani ručně** – detail faktury místo tlačítka
radí spárovat ji s platbou od Zásilkovny a `deliverReminder()` ji odmítne
a důvod zapíše do historie odeslání.

**Hromadné upomínky** (`odesliUpominkyHromadne()` v `src/routes/invoices.js`,
hromadná lišta Vydaných faktur → Odeslat upomínky). Jen faktury Po splatnosti
s e-mailem, bez dobírek. Faktury téhož zákazníka (e-shop + fakturační e-mail)
jdou **jedním e-mailem** (`souhrnnaUpominka()` v `src/email.js`): tabulka
faktur se splatností a dny po splatnosti, celkem k úhradě po měnách, všechna
PDF v příloze, firemnímu klientovi skrytá kopie jako u faktur. Jediná faktura
zákazníka jde běžnou upomínkou. Důraz „podle dní po splatnosti“ bere stupně
z nastavení firmy (výchozí 3, 14 a 30 dní) a e-mail za víc faktur dostane
nejvyšší z nich; jde vybrat i pevný stupeň. Každá faktura dostane záznam ve
frontě upomínek i v historii odeslání. Zaplacením dokladu se jeho čekající
upomínky ve frontě zruší (`zaplatDokladPohybem()`). Náhled obou e-mailů
s vymyšlenými fakturami pošle `node scripts/nahled-upominky.js <adresa>`.

**Výjimka: připomínka platby převodem** (`src/pripominka-platby.js`). Zákazník
e-shopu, který objednal převodem a 3 dny po vystavení zálohovky nezaplatil,
dostane jednou e-mail od e-shopu (`pripominkaPlatby()` v `src/email.js`):
položky, platební údaje s QR kódem, zálohovka v příloze a nabídka zrušení
objednávky odpovědí. Není to upomínka (zálohovka ještě nebývá po splatnosti),
do fronty `/ucetnictvi/upominky` nepatří; zapisuje se jen do historie odeslání
zálohovky (`invoice_emails`, kind `upominka`, popisek „Připomínka platby“)
a na detailu objednávky je řádek, kdy odejde nebo kdy odešla. Posílá se 9–20 h
pražského času, jen k zálohovkám vystaveným před 3 až 14 dny a jen když se účet
v měně zálohovky v poslední hodině stáhl z Fio. Nespárovaná příchozí platba se
stejnou částkou od vystavení ji zastaví (push správcům: možná zaplaceno bez VS).
Neúspěšné odeslání se znovu nezkouší (push). Náhled na jinou adresu bez zápisu:
`scripts/nahled-pripominky-platby.js <číslo objednávky> <adresa>`.

**Potvrzení přijaté platby** (`src/potvrzeni-platby.js`, požadavek majitele
16. 12. 2026, migrace 094). Zákazník, který zaplatil převodem nebo QR platbou
(z webu obojí přichází jako „Bankovní převod“), dostane od e-shopu jednou
e-mail „Platbu za objednávku #… jsme přijali“ (`potvrzeniPlatby()`
v `src/email.js`): platba dorazila a objednávku začínáme vyřizovat, kolik
a kdy bylo připsáno, souhrn položek a věta, že fakturu a číslo zásilky pošleme
při předání dopravci. Bez přílohy a bez QR kódu, posílá se hned, i v noci.
Zapíná se přepínačem e-shopu `shops.potvrzeni_platby` (Nastavení → Eshopy →
Identita e-mailů, „Potvrzení přijaté platby“); migrace zapnula Dílnu
a Toneráček. Jen u aktivního e-shopu (`shops.active`, jako balík po
zaplacení): neaktivní nemá kandidáty, e-mail ani varování před likvidací. Jde jen k platbám, které One SEIL zapsal po posledním zapnutí
(`zaplacenoOdSql` v `src/zaplaceni-zalohove.js` proti
`shops.potvrzeni_platby_od`, stejná podmínka jako u balíku po zaplacení:
zálohovka bez spárovaného příjmu se bere jen s dnem úhrady ode dne zapnutí,
takže úprava nebo odeslání e-mailem staré ruční úhrady potvrzení nepošle)
a jejichž den úhrady zálohovky ani den žádného
k ní spárovaného příjmu není starší než 7 dní (`platbaVOknuSql`, den
skutečné platby, nikdy den spárování): nasazení ani zapnutí nerozešle
e-maily ke starým objednávkám, dodatečně spárovaná nebo importovaná stará
platba taky ne a starý pohyb přiřazený k zálohovce zaplacené ručně
(formulář nabízí dnešek) taky ne. Zpětná likvidace, Zlikvidovat bankou
a Spárovat v Bance touž podmínkou předem řeknou, že po zaplacení nebo
přiřazení pohybu může potvrzení odejít (*Zpětná likvidace*, *Zlikvidovat
bankou z detailu faktury*). Interní doklad ani výplata Zásilkovny a Stripe
zálohovku nezaplatí (berou jen vydané a přijaté faktury), potvrzení tedy
nespustí. Nedostanou ho
karta, dobírka, objednávky ze schválených nabídek (po zaplacení mají rovnou
fakturu „Děkujeme za platbu objednávky #…“), stornované, vyřízené, stavy
platby kartou a objednávky bez e-mailu. Když platby zálohovku nepokryjí
(`pokrytiZalohove`, rozdíl do 1 Kč), e-mail neodejde a obsluha dostane jeden
push. Doplatek se k zaplacené zálohovce sám nespáruje (banka páruje jen
nezaplacené doklady), až ho obsluha spáruje v Bance (do 7 dní od dne úhrady),
e-mail odejde sám. Spouští ho háček po
zaplacení (`poZaplaceniBezChyby` v `src/nabidky-po-zaplaceni.js`): ruční
spárování a ruční stav Zaplacena hned, webhook banky a konec každého stažení
z Fio pro všechny objednávky. Deník `potvrzeni_plateb` má jeden řádek na
objednávku; odeslání drží advisory lock 52 004 na objednávku a pod ním vše
ověří znovu, Resend dostane klíč idempotence `potvrzeni-platby/<id
objednávky>` (obsah e-mailu je proto stálý). Chyba se zkusí znovu po 15
a 30 minutách (při dalším stažení z Fio), trvalá chyba (neúplná identita
e-shopu, neplatná adresa, data odmítnutá Resendem) končí hned; po posledním
neúspěchu jeden push. Stav pro detail objednávky dává `nactiPotvrzeniPlatby`
a `popisPotvrzeniPlatby` (odesláno, zkusí se znovu, neodešlo). „Zkusí se
znovu“ řádek říká, jen když další pokus opravdu přijde (`zkusiSe`, táž
podmínka jako odeslání); vyřízená nebo stornovaná objednávka, vypnutý
přepínač e-shopu a platba, která v době dalšího pokusu vypadne z okna 7 dní,
dostanou „Samo se už nepošle“. Po zrušeném
spárování je zálohová zase Nezaplacená a záznam potvrzení zůstává: řádek pak
varuje, že zálohová teď zaplacená není, a opakování po chybě čeká na novou
úhradu (`zaplaceno` podle stavu zálohové na detailu). Náhled na jinou
adresu bez zápisu: `scripts/nahled-potvrzeni-platby.js <číslo objednávky>
<adresa> [--soubory <adresář>] [--neodesilat]`.

### Lhůta pro daňový doklad

Faktura k objednávce vzniká jen ručním vyřízením, ale povinnost přiznat daň
vzniká dnem přijetí úplaty (u dobírky plněním) a doklad se má vystavit do
15 dnů (§ 28 odst. 8 ZDPH). `checkUninvoicedPaidOrders()` v
`src/healthcheck-worker.js` proto jednou za pražský den po 8:00 pošle správcům
push o objednávkách bez vydané faktury (a ne stornovaných), u kterých lhůta
běží 10 dní a víc (zbývá nejvýš pět). Den, od kterého běží, určuje
`denVznikuPovinnosti()` v `src/danovy-doklad.js` podle způsobu platby – tytéž
dny, které jdou na fakturu:

| Platba | Lhůta běží od |
|---|---|
| Platba kartou | pražského dne `paid_at`; bez něj (před migrací 039) pražského dne založení, je-li objednávka „Zaplaceno" nebo „Vyřízena". Objednávky přenesené z Airtable (`id` začíná `rec`) se takhle nehlídají – jsou z doby před spuštěním e-shopu |
| Bankovní převod | dne úhrady zálohové faktury |
| Dobírka | pražského dne `warehouse_sent_at` – automatická expedice ji do skladu pošle sama, fakturu vystaví až „Vyřízena" |

U každé objednávky uvede, do kdy lhůta běží nebo kdy uplynula. Dedupe je řádek
v `notification_log` (`faktura_lhuta`, klíč = pražské datum). Jen interní push
– zákazník ani sklad nic nedostanou.

---

## Účtenky (`src/routes/receipts.js`)

| Route | Popis |
|---|---|
| `GET /ucetnictvi/uctenky` | Seznam účtenek |
| `GET /ucetnictvi/uctenky/:id` | Detail účtenky s dokladem a editací |
| `POST /ucetnictvi/uctenky/analyze-pdf` | AI vytěžení z fotky nebo PDF (Claude) |
| `POST /ucetnictvi/uctenky/vytvorit` | Vytvořit účtenku (multipart – veze i doklad) |
| `POST /ucetnictvi/uctenky/:id/upravit` | Ruční úprava dat z detailu (doklad mění `/priloha`) |
| `POST /ucetnictvi/uctenky/:id/priloha` | Dofotit / nahradit doklad u existující účtenky |
| `POST /ucetnictvi/uctenky/:id/stav` | Změnit stav (Nezaúčtována/Zaúčtována/Storno) |
| `POST /ucetnictvi/uctenky/:id/smazat` | Smazat účtenku i její doklad |
| `POST /ucetnictvi/uctenky/pohoda-xml` | POHODA XML (Pokladna + Ostatní závazky) |
| `GET /ucetnictvi/uctenky/export.csv` | CSV export |

AI analýza extrahuje z obrázku/PDF: prodejce, datum, celkovou částku, DPH, kategorii.

Kategorie: Kancelář, Cestovné, PHM, Stravné, Reprezentace, IT & Software, Marketing,
Provoz, Odměny pletařkám, Ostatní.

Každá účtenka nese **formu úhrady** (Hotovost / Karta / Převodem) a příznak
**nároku na odpočet DPH**. Obojí řídí, kam a jak doklad odejde do POHODY –
viz „Export do POHODY“ níže.

Modal v seznamu účtenku **jen zakládá** (upload → vytěžení → kontrola polí).
Úpravy má detail: vlevo doklad ve velkém, vpravo formulář. `/:id/upravit`
rozlišuje klienta: formulář z detailu (`Accept: text/html`) dostane
přesměrování zpět na detail, ostatní klienti JSON. Modal na tuhle routu nevolá.

### Doklad u odměny pletařky (`src/doklad-odmeny.js`)

Náklad odměny nese účtenka nebo přijatá faktura, ukazuje na ni řádek
`pletarky_odmeny` (`receipt_id`, `invoice_id`). Co s ní v účetnictví jde:

| Doklad | Jde | Nejde |
|---|---|---|
| Doklad o odměně (účtenka) a vyúčtování (přijatá faktura), vystavil je systém. Napořád, i zrušené | předkontace, členění DPH a poznámka, u nezrušené účtenky stav Nezaúčtována a Zaúčtována, spárovat s platbou, která přesně sedí (*Platba odměny pletařce* u Banky) | změnit cokoli jiného, vyměnit PDF, smazat, přiřadit k projektu. Storno jen zrušením odměny |
| Vlastní faktura pletařky a doklad z Už vyplaceno, dokud u odměny jsou | všechno ostatní, i vyměnit přílohu | smazat, stornovat, změnit částku nebo měnu |

Proč to nejde, řekne věta z `VETY_DOKLADU_ODMENY`: na stránce přes
`?error=odmena` nebo `odmena-prirazena` (u smazání faktury `?smazatError=`),
v JSON jako 409. Formulář zamčená pole jen ukáže, routa je nezapíše, ani když
přijdou. Čím doklad u odměny je, se zjišťuje až pod jeho zámkem
(`vazbaUctenky()`, `vazbaFaktury()`): odměna si doklad zamyká, než si ho přiřadí.

Vlastní fakturu jde k odměně přiřadit, jen když jí v Bance nepatří platba, která
nesedí s její částkou, a do Už vyplaceno jen fakturu, která už je zaplacená.
Opravené číslo přiřazené faktury dostane i odměna a s ním symbol, dokud není
zaplacená: podle nich se platí a páruje. Kdo číslo faktury mění, ukládá ho proto
přes `upravitFakturu()` (`src/pletarky-odmeny.js`).

PDF, které z disku zmizelo, vytvoří znovu `dokoncitDoklad()` se `znovu: true`
ze snímku u odměny, i zrušené. E-mail přitom neposílá.

PDF Dokladu o odměně nese adresu a datum narození pletařky. Vydá se jen s právem
*Odměny pletařkám*, bez něj je to 404 a v Účtenkách na něj nevede odkaz.
Vyúčtování má jen to, co každá přijatá faktura, a zvláštní právo nechce.

Soubor z Google Disku ani ze schránky na faktury vyúčtování nezmění, jen na něj
odkáže. Kopie Dokladu o odměně přijatou fakturu nezaloží, náklad už nese účtenka
(`jeDokladOOdmene()`): z Disku skončí chybou, ze schránky jako Už v One SEIL.
Faktura pletařky s jiným číslem je nový doklad, i když má stejné datum a částku
jako jiná její faktura (`jinaFakturaPletarkySql()` v `src/prijata-faktura.js`);
za dvě zakázky přijdou klidně týž den dvě stejné. U ostatních dodavatelů dál
stačí IČO, datum a částka.

Import z POHODY vyúčtování přepíše číslo a doplní předkontaci a členění DPH, nic
víc; číslo dokladu se proto čte z `pletarky_odmeny.cislo`. Přiřazené faktuře
nechá částku, měnu, číslo od pletařky a úhradu zapsanou jako Zaplaceno jinak
a nestornuje ji. Rozdíl oproti POHODĚ vypíše ke kontrole.

Zrušený doklad odměny se nepočítá do nákladů (*Náklady firmy*) a zrušené
vyúčtování ani do přijatých faktur na kartě firmy v CRM. Vyúčtování se na
Google Disk nahraje, až když je zaplacené: do té doby jde zrušit a v archivu by
zůstal doklad, který neplatí (`fakturyKNahrani()`).

---

## Export do POHODY (`src/pohoda.js`, `src/pohoda-uctovani.js`)

Jeden generátor obsluhuje uzávěrku i ruční export ze seznamů, týž doklad se proto
oběma cestami účtuje stejně. Jen v uzávěrce uplatní opozdilý přijatý doklad odpočet
v jejím měsíci (ručním exportem zůstane v původním, i když je přiznání podané)
a jen ona posílá Vyměření DPH. `src/pohoda-uctovani.js` určuje, jak se doklad
účtuje (částky podle sazeb, předkontace, členění, středisko, symboly, text),
`src/pohoda-doklady.js` k němu z databáze doplní položky, platbu, objednávku
a vzor, `src/pohoda.js` z toho složí XML. Pravidla jsou odečtená z účetní jednotky
SEILu (prosinec 2026). Balíček nese IČO z Nastavení firmy (záložka Základní údaje),
bez něj POHODA import odmítne.

| Doklad | Agenda v POHODĚ | Element |
|---|---|---|
| Vydaná faktura | Vydané faktury | `inv:invoice` / `issuedInvoice` |
| Dobropis | Vydané faktury | `inv:invoice` / `issuedCorrectiveTax` |
| Přijatá faktura | Přijaté faktury | `inv:invoice` / `receivedInvoice` |
| Přijatý dobropis | Přijaté faktury | `inv:invoice` / `receivedCorrectiveTax` |
| Účtenka placená hotově | Pokladna (výdaj) | `vou:voucher` / `expense` |
| Účtenka placená kartou nebo převodem | Ostatní závazky | `inv:invoice` / `commitment` |
| Vyměření DPH ze zahraničí (volitelně) | Interní doklady | `int:intDoc`, dva k faktuře |

**Doklad jde bez položek.** U dokladu s položkami POHODA částky ze souhrnu nečte
a počítá množství × jednotková cena, DPH po řádcích zaokrouhlí sama. Bez položek
převezme součty podle sazeb na haléř (`rozpad()`). Rozpis položek vydaného dokladu
nese interní poznámka. Zbytek do celkové částky (zaokrouhlení paragonu, platby mobilem na
faktuře operátora) jde do nulové sazby.

**Kontrola duplicity dávek.** Každý doklad má v balíčku stálé id a balíček pro
všechny exporty stejné (`one-seil-space`). Když má účetní v průvodci importem
zatrženou volbu Kontrola duplicity dávek, POHODA doklad, který tak už přišel,
přeskočí. Pamatuje si i smazané; vrátit je jde s vypnutou volbou. Doklad zadaný
přímo v POHODĚ nepozná, ani účtenku, které se změnila úhrada mezi hotovostí
a kartou (jde do jiné agendy a má jiné id). Po exportu se zapíše `pohoda_exported_at`, export bez
výběru bere jen neodeslané a hromadná lišta na odeslané upozorní.

**Kartou zaplacená účtenka do pokladny nepatří** – peníze odešly z účtu, ne
z pokladní hotovosti. Účetní takové doklady z pokladny ručně vyhazovala
a zakládala mezi ostatní závazky, tak to dělá export rovnou za ni. Rozřazení
řídí sloupec `receipts.payment_method`, spočítat ho umí i `isCashReceipt()`.

**Evidenční čísla přijatých dokladů přiděluje POHODA** z vlastních číselných
řad. Kdybychom poslali `numberRequested` s cizím číslem, import padne na
duplicitě. Číslo od dodavatele proto jde do `originalDocument` (pole *Doklad*).
U vydaných faktur je naopak autoritou naše řada, takže číslo posíláme.

**Variabilní symbol** (`varSymbol()`) je ten, pod kterým platba v bance opravdu je:
u objednávky e-shopu číslo objednávky, u domén číslo zálohy. Bez spárované platby
číslice čísla faktury. Účtenka a faktura, jejíž číslo symbol nedá nebo by se
opakoval (zahraniční dodavatelé, „JLYTYMPZ-2026-12“), dostane náhradní z interního
čísla: PF26-0181 → 99260181, UC26-0014 → 98260014. Párový symbol vydané faktury je
její číslo, dobropis má číslo opravované. Doklad o odměně pletařky má i před
zaplacením symbol odměny, pod kterým se platí (97…, `symbolOdmenySql()`).

**`dateTax` vydané faktury je `taxable_date`**, ne datum vystavení – do přiznání
musí jít tentýž DUZP, který tiskne PDF (karta zaplacená 30. 9. s fakturou
z 7. 10. patří do září). Bez `taxable_date` (starší a ruční doklady) zůstává
datum vystavení. `date` nese datum vystavení. Účetní případ (`dateAccounting`) je
v den plnění, u objednávky placené předem v den vystavení, protože zboží odchází až
po platbě. Dobírka má DUZP v den vystavení faktury: odeslaná 30. 12. s fakturou z ledna
patří do ledna, do prosince jen po přepsání DUZP na faktuře.

**Předkontace** (`predkontace()`) je zkratka z dokladu (`pohoda_predkontace`,
migrace 050, nebo zkratka v poli MD, číslo účtu ne), pak:

- účtenka podle kategorie z Nastavení firmy, zvlášť pro Ostatní závazky a pro
  Pokladnu (`pohoda_predkontace_uctenek`, migrace 122),
- faktura ze vzoru partnera, doklad k přijaté platbě z vlastního nastavení,
- výchozí z Nastavení firmy, jinak prázdná.

Zkratka platí v POHODĚ jen ve své agendě: palivo je v Ostatních závazcích `PHM`,
v Pokladně `10Pv` a v Přijatých fakturách `11p`. Prázdnou nahradí POHODA svou výchozí
předkontací (závazek nechá nezaúčtovaný), uzávěrka takové doklady hlásí. Neznámou
nahradí taky, ale napíše to jen do protokolu importu (upozornění 601 a 603).

**Členění DPH** (`cleneni()`) jde vždy zkratkou: z dokladu, ze vzoru, jinak `UD`
u vydaných s DPH, `PD` u přijatých s odpočtem, `PDzjed` u hotovostní účtenky do
10 000 Kč a `bez` u dokladu bez odpočtu (vynuceně Reprezentace, § 72 ZDPH,
a Stravné, tak ho vede účetní) a u faktury ze zahraničí. `UDA4` a `UDA5` určují oddíl kontrolního
hlášení napevno, do 10 000 Kč je nahradí `UD`. Vydaný doklad bez DPH členění
nedostane, uzávěrka na něj upozorní.

**Středisko** se vyplní podle IČO partnera (LASVIT, TOP Distribution).

**Přijatá faktura ze zahraničí bez DPH** (`kSamovymereni`) sama daň nenese, tu mají
až interní doklady o vyměření (viz Uzávěrka pro POHODU). Zahraničního dodavatele
pozná stát nebo předpona DIČ, a když nerozhodnou, u dodavatele bez českého IČO cizí
měna nebo DIČ s cizí předponou v neplatném tvaru (překlep). Stát jde do XML jako kód
ISO (`src/staty.js` zná české i anglické názvy). DIČ dodavatele se posílá, jen když
má tvar pro kontrolní hlášení (`dicDoHlaseni`: české nebo z EU, ne „neplátce“,
číslo OSS „EU…“ ani britské).

**Vzor partnera** (`src/pohoda-vzor.js`): zkratky předkontace a členění DPH
doplňuje k dokladům import exportu z POHODY. Doklad bez nich je při exportu
převezme z nejnovějšího dokladu téhož dodavatele nebo odběratele: podle IČO,
jinak podle názvu, kde stačí, že jeden začíná druhým („Anthropic, PBC“
a „Anthropic, PBC @anthropic548…“), a u přijatých podle předpony čísla ze
Stripe (`IM69EW9T-0034`). Přednost má doklad pro týž e-shop a u vydaných z téže
řady: TOP Distribution prodává tonery (7Fp) a pronajímá auto (operativni). Členění
se převezme, jen když oba doklady DPH mají, nebo oba nemají, a faktuře ze zahraničí
bez DPH jen „bez“ nebo PN (členění pro odpočet patří až na interní doklad
o vyměření). Vzor se k dokladu neukládá; detail přijaté faktury ukáže zkratky, které
z něj export vezme. Vyúčtování odměny pletařky vzorem není, zkratky má z Nastavení
e-shopu a na jinou její fakturu by se nehodily.

**Doklad v cizí měně** jde s částkami v té měně (`inv:foreignCurrency`), jedna
položka za každou sazbu a bez `homeCurrency`. Koruny dopočítá POHODA, poslané by
ignorovala a doklad založila s nulou. Kurz se posílá (`_kurz` z `czkSql()`): ČNB
z předchozího pracovního dne před DUZP, stejný má POHODA ve svém lístku. Bez něj by
u opozdilé faktury mohla vzít kurz dne, kdy se uplatní odpočet.

Doklady ve stavu Storno se do balíčku nedostanou.

**Zpětný import** (`scripts/import-faktury-xlsx.js`): doklad, který do POHODY
poslal tento export (`pohoda_exported_at`), najde podle pole *Doklad*, převezme
číslo POHODY, předkontaci a členění a ostatní údaje nechá. Když ho POHODA má
s nulovou částkou, nepropojí ho a vypíše ho ke kontrole: v POHODĚ se smaže,
vyexportuje znovu a naimportuje bez Kontroly duplicity dávek.

---

## Doklady k účtenkám a fakturám (`src/attachments.js`, `src/routes/documents.js`)

Vytěžený soubor se archivuje, ne zahazuje – účetní ho při kontrole potřebuje
vidět. Ukládá se do `data/media/` a v DB drží název + typ + velikost
(`attachment_path`, `attachment_mime`, `attachment_size`).

**Zmenšování.** Fotka z mobilu má 4–12 MB, archivovat ji v plné velikosti nemá
smysl. Zmenšuje se dvakrát:

1. **v prohlížeči** (`public/js/doklad-foto.js`) – přes canvas, ještě před
   nahráním, takže se velký soubor vůbec neposílá po síti a Claude vytěžuje
   stejný odlehčený obrázek, který se pak uloží,
2. **na serveru** (`src/attachments.js`) – pojistka pro soubory, které přijdou
   odjinud (import z Google Disku, API, prohlížeč bez canvasu). Používá `sharp`,
   který je nepovinný: když v runtime chybí, soubor se uloží tak, jak přišel.

Obě vrstvy jedou stejný žebřík (2400 px @ q78 → 1400 px @ q50) a končí, jakmile
se obrázek vejde pod 5 MB. Delší strana neklesne pod 1400 px, aby zůstalo
čitelné drobné písmo na paragonu. Server navíc srovná fotku podle EXIF orientace
a odstraní metadata. Malý PNG/WebP sken pod 1,5 MB se nepřekóduje – převod do
JPEGu by u drobného písma jen přidal artefakty.

PDF se nepřepočítává (je to už komprimovaný formát) a projde do stropu uploadu
20 MB – vícestránkový sken od účetní přes 5 MB radši uložíme, než odmítneme.

**Servírování.** `/media/:nazev` vydá přihlášenému jen profilovou fotku
(soubor, který je v `users.photo`), s `ETag` a `no-cache`. Dřív to byl statický
adresář `data/media` celý: do srpna 2026 dokonce veřejný a pak až do 13. 12. 2026
pro každého přihlášeného, takže kdo znal název souboru, stáhl i cizí doklad nebo
výplatní pásku. Jiný soubor z `data/media` podle jména už nevydá žádná cesta.

Soubory chodí dvěma cestami:

| Cesta | Kdo se dostane | K čemu |
|---|---|---|
| `GET /ucetnictvi/uctenky/:id/soubor`, `GET /ucetnictvi/prijate-faktury/:id/soubor` | kdo má právo na Účtenky / Přijaté faktury, k Dokladu o odměně pletařky navíc na Odměny pletařkám | doklad účtenky a přijaté faktury |
| `GET /doklady/priloha/:id` | rozhoduje se podle záznamu v DB | mzdy, platby, dokumenty, rozpisy prací, přílohy úkolů a poptávek, ukázky a fotky prací pletařek (na stránkách jen zmenšený náhled, `GET /crm/pletarky/:id/prilohy/:aid/nahled`) |

V adrese je veřejné ID záznamu nebo přílohy (`src/verejne-adresy.js`), ne jméno
souboru ani pořadové číslo. Jen zmenšený náhled v ní má číslo přílohy a hledá se
jen mezi přílohami té pletařky. Doklad má adresu stejnou i po nahrání nového
souboru, proto jde s `ETag` a `Cache-Control: private, no-cache` (nezměněný
doklad prohlížeč dostane jako 304). Stará adresa `/doklady/soubor/:filename`
jen přesměruje na doklad účtenky nebo přijaté faktury, a to jen člověku
s právem na ni; jiný soubor podle jména nevydá (404).

Druhá cesta je nutná proto, že u výplatní pásky nestačí „je přihlášen" – jeden
zaměstnanec by dosáhl na pásku druhého. Mzdové a osobní přílohy dostane jen
správce nebo vlastník, přílohu vlastníka, kterého kód nezná, nikdo (404,
viz Přílohy k záznamům).

`?download=1` vynutí stažení místo náhledu. Inline se otevírá jen PDF a rastrové
obrázky; XML, ZIP, HTML i SVG jdou vždy ke stažení s `X-Content-Type-Options:
nosniff`, takže archivní režim může brát libovolný typ souboru.

**Chybějící soubor.** `markMissingAttachments()` označí řádky, jejichž
`attachment_path` na disku není, a šablony místo rozbité miniatury ukážou
„Doklad chybí" s nabídkou nahrát ho znovu. Stane se to, když se `data/media`
ztratí – záznam v DB deploy přežije, soubor bez persistent volume ne
(viz `docs/nasazeni.md`).

**Náhled.** `public/js/doklad-nahled.js` ukáže doklad v popupu nad stránkou –
obrázek s přiblížením na 100 % (drobné písmo na paragonu je jinak nečitelné),
PDF v iframu, plus stažení a otevření v novém panelu. Napojuje se deklarativně,
obsluha je delegovaná, takže funguje i na dodatečně vykreslených řádcích:

```html
<a href="/ucetnictvi/uctenky/<veřejné ID>/soubor" data-nahled
   data-nahled-nazev="x.jpg" data-nahled-typ="image/jpeg" data-nahled-velikost="384000">…</a>
```

Zapojený je v seznamu účtenek, na detailu účtenky, v přehledu přijatých faktur
(nahraná příloha) i vydaných faktur (vygenerované PDF) a na detailu přijaté
faktury.

Ctrl/Cmd+klik nechá odkaz projít do nového panelu. Obsluha běží ve fázi
capture – v přehledech visí proklik na detail na celém řádku a buňky ho brzdí
přes `stopPropagation`, do bublání by se tedy klik na miniaturu nedostal.
V nainstalované PWA se skrývá „Otevřít v novém panelu": aplikace má vlastní
úložiště cookies, takže odkaz otevřený v systémovém prohlížeči skončí na
přihlašovací stránce. Z kódu jde popup otevřít i
ručně přes `dokladNahled.open({ url, name, mime, size })` – tak se ukazuje
i doklad, který ještě není nahraný (blob URL právě vybraného souboru).

Popup má vlastní vrstvu nad `.modal-backdrop`, aby šel doklad zvětšit
i z formuláře účtenky, který sám běží v modalu. Escape zachytává ve fázi
capture – bez toho by obsluha modalů v `app.js` zavřela i rozepsaný formulář
pod náhledem.

---

## CRM (`src/routes/crm.js`)

| Route | Popis |
|---|---|
| `GET /crm/firmy` | Seznam firem |
| `GET /crm/firmy/:id` | Detail firmy (kontakty, objednávky, faktury) |
| `POST /crm/firmy/vytvorit` | Nová firma; s IČO doplní zbytek z ARES, druhou firmu se stejným IČO nezaloží; přiřadí jí dřívější faktury a doplní do přijatých její údaje (viz Párování faktur a Údaje firmy na přijatých fakturách) |
| `POST /crm/firmy/:id` | Úprava firmy (celý řádek, formulář záznamu na záložce Základní informace); `?ares=IČO` zapíše datum ověření v ARES; s fakturami udělá totéž co založení |
| `POST /crm/firmy/:id/dic-do-faktur` | Přepíše DIČ firmy na jejích přijatých fakturách, které mají jiné a ještě neodešly do POHODY |
| `POST /crm/firmy/:id/poznamky` | Jen poznámky – formulář na záložce Poznámky, zbytek řádku nechává |
| `POST /crm/firmy/doplnit-z-ares` | Hromadně doplní z ARES prázdné údaje firem s IČO (na pozadí, jeden běh naráz) |
| `GET /crm/firmy/doplnit-z-ares/stav` | Průběh a výsledek hromadného doplnění (JSON pro seznam firem) |
| `GET /api/ares/:ico` | Údaje firmy z ARES (klíče = sloupce `crm_companies`) a firmy v CRM se stejným IČO (`vCrm`, jen s právem Firmy) |
| `GET /crm/kontakty` | Seznam kontaktů; `?eshop=<slug>` jen registrovaní v tom e-shopu (neznámý slug se nepoužije) |
| `GET /crm/kontakty/:id` | Detail kontaktu; na přehledu karta Účty v e-shopech, v záložce Objednávky sloupec E-shop |
| `POST /crm/kontakty/vytvorit` | Nový kontakt |

| `POST /crm/firmy/:id/interakce` | Zapsat interakci s klientem; projekt jen z projektů téže firmy |
| `POST /crm/firmy/:id/interakce/:iid/splneno` · `/smazat` | Další krok hotový / smazat interakci (jen v rámci firmy z adresy) |

Typy firem: Zákazník, Dodavatel, Partner, Jiný.

**Účty v e-shopech** (`src/ucty-eshopu.js`): kontakt je jeden na e-mail pro
všechny e-shopy. Kdo se zaregistruje na Toneráčku a pak na Dílně, zůstane
jedním kontaktem a objednávky z obou e-shopů jsou pod ním, ale každý e-shop má
vlastní účet: registraci, heslo, souhlasy a poslední přihlášení (heslo z jednoho
e-shopu v druhém nefunguje). Karta Účty v e-shopech na přehledu detailu
kontaktu ukazuje řádek za každý e-shop, kde má kontakt účet (i hosta
z objednávky) nebo objednávku: stav (Registrovaný, Neaktivní, Host), od kdy,
heslo podle zálohy, poslední přihlášení, souhlasy a počet objednávek. Účet
Toneráčku se čte z kontaktu (`crm_contacts`, „od“ = vznik kontaktu, Toneráček
datum registrace neukládá), ostatní z `crm_contact_shops`. Zdroj kontaktu je
e-shop, kde kontakt vznikl, další registrace ho nemění. Poznámka kontaktu, do
které si Toneráček ukládá záložní hash hesla (`PWDHASH:…`), se na detailu
nevypisuje. Seznam kontaktů filtruje „Registrovaný v e-shopu…“ a tabulka
objednávek na detailu kontaktu i firmy má sloupec E-shop.

Detail firmy i kontaktu má záložku **Přijaté poptávky** (poptávky přiřazené
podle e-mailu nebo ručně, s počtem a stránkováním, odkaz „Otevřít v Přijatých
poptávkách“ na seznam s filtrem `firma`/`kontakt`), ale jen pro toho, kdo má
právo `ucetnictvi.poptavky`; bez něj záložka chybí a `?tab=poptavky` otevře
výchozí. Počet i řádky jsou jen z poptávek, které uživatel smí vidět (svůj
systém, nebo je vyřizuje; viz Přijaté poptávky).

**Párování faktur** (`src/parovani-faktur.js`): vydaná faktura dostane firmu
při vystavení (IČO, DIČ, přesný název) nebo importu z POHODY (přesné IČO),
přijatá při vzniku (viz Dodavatel přijaté faktury níž), jen když firma už
existuje. Po založení firmy, po každém uložení firmy, po jejím doplnění z ARES
a na konci importu z POHODY se proto k firmám přiřadí doklady, které zatím žádnou
firmu nemají:
vydané (i dobropisy) podle odběratele, přijaté podle dodavatele (od 13. 12.
2026, migrace 090 přiřadila dosavadní). Podle IČO (`ico_klic`), a když IČO
chybí u firmy nebo u faktury, podle DIČ (zahraniční firma bez českého IČO).
Mají-li IČO obě strany, DIČ nerozhoduje (skupinové DIČ sdílí víc firem).
Přijatý doklad bez českého IČO a DIČ (potvrzení o platbě od zahraniční služby)
podle přesného názvu, jen k firmě bez českého IČO. Text bez číslic („neplátce“)
klíčem není, číslo OSS „EU…“ a číslo z cizího rejstříku párování podle názvu
nebrání. Doklad jiné firmy se nepřepisuje a při duplicitním IČO nebo názvu se
nepáruje nic, u stejného DIČ (a vždy u skupiny DPH, CZ699…) rozhodne název.
Detail po uložení ukáže, kolik dokladů přibylo (`?sparovano=`). Karta firmy sčítá
v „Celkem fakturováno“ jen vydané doklady, přijaté mají vlastní dlaždici „Přijaté
faktury od firmy“.

**Údaje firmy na přijatých fakturách** (`src/udaje-dodavatele.js`, zadání
majitele 29. 12. 2026): faktura si údaje dodavatele drží sama a z nich jde XML
pro POHODU. Po uložení firmy, doplnění z ARES a importu z POHODY se proto do
přijatých faktur, které jí patří (stejné IČO, jinak DIČ nebo název), doplní, co
chybí: DIČ, prázdné části adresy, když zbytek sedí, a u firmy z ciziny stát.
Opravený stát firmy nahradí na neodeslaných dokladech ten, který z ní přišel.
Po smazání a novém vyplnění už ho nepozná, tam se stát opraví na dokladu.
Doplní se i doklady, které už v POHODĚ jsou, tam údaje dopíše účetní. Hláška po
uložení řekne kolik (`?doplneno=`), log které. DIČ musí mít předponu státu
a její tvar čísla, jinak detail firmy varuje „do faktur se nepropíše“. Jiné DIČ
na faktuře se samo nepřepíše (dodavatel mohl vstoupit do skupiny DPH): detail
firmy na něj upozorní a tlačítko ho přepíše na dokladech, které do POHODY ještě
neodešly
(`POST /crm/firmy/:id/dic-do-faktur`, chce právo `ucetnictvi.prijate-faktury`
a neomezený přístup k e-shopům). Vydané faktury se nemění nikdy.

**Dodavatel přijaté faktury** (`src/dodavatel-faktury.js`, rozhodnutí majitele
13. 12. 2026): když vznikne přijatá faktura (import z Disku, schránka invoice@,
ruční formulář) nebo se na detailu změní IČO či DIČ dodavatele, stáhnou se
podle IČO údaje z ARES a faktura dostane firmu v CRM: podle IČO, bez IČO podle
DIČ, bez obojího podle názvu, jinak se firma z ARES založí jako Dodavatel se
zdrojem „Přijatá faktura“ (a vezme si i dřívější doklady téhož IČO). Na faktuře
se doplní jen prázdné údaje, z ARES, a když neodpoví nebo DIČ nemá, z firmy
v CRM, název zůstává z dokladu. Vlastní IČO z Nastavení firmy se přeskočí (vytěžení spletlo
odběratele), zahraniční dodavatel bez IČO se nezakládá. Detail přijaté faktury
odkazuje „Firma v CRM“. Testovací server (`NODE_ENV=test`) bez `ARES_URL` na
skutečný ARES nechodí.

### ARES (`src/ares.js`, `public/js/ares.js`)

Údaje firmy podle IČO z registru ARES. Základní záznam dává název, sídlo,
DIČ (u člena skupiny pro DPH DIČ skupiny), právní formu a datum vzniku,
spisovou značku jen výpis z obchodního rejstříku (druhý dotaz, jen u firmy
zapsané v OR). Názvy právních forem jsou v číselníku ARES, server je drží den
v paměti; kód, který číselník nezná (332, Státní příspěvková organizace),
vezme název ze záložního seznamu v `src/ares.js`. Adresa: v Praze obvod („Praha 7“), v obci bez ulic část obce před
číslem, PSČ „170 00“. IČO se před dotazem ověří kontrolní číslicí, platné se
ukládá na osm číslic (párování faktur přes IČO). Do `ares_data` jde jen
základní záznam, výpis z OR nese osobní údaje statutárů a neukládá se.

- **Přidat firmu** (dialog v seznamu): kurzor stojí v IČO, po osmi číslicích
  se název, DIČ a sídlo načtou samy. Firma s tímto IČO už v CRM → dialog
  odkáže na ni a zakládání zablokuje. Server při založení načte ARES znovu:
  co uživatel vyplnil, má přednost, prázdná pole a právní formu, spisovou
  značku, datum vzniku a stav doplní ARES. Bez JavaScriptu stačí jen IČO.
- **Aktualizovat z ARES** (hlavička detailu, jen u firmy s IČO) otevře režim
  úprav a pole vyplní z ARES; v úpravách totéž umí „Načíst z ARES“ v kartě
  Identifikace (i pro právě zapsané IČO). Přepsané pole je zvýrazněné
  s „Dříve: …“ a tlačítkem Ponechat, prázdný údaj z ARES nic nemaže. Ukládá
  se až Uložit; formulář pak míří na `?ares=IČO` a server zapíše datum ověření,
  jen když IČO ve formuláři je pořád to načtené.
- **Doplnit z ARES** (hlavička seznamu, `src/ares-doplneni.js`) projde firmy
  s IČO, kterým chybí některý údaj, a doplní jen prázdná pole; vyplněná se
  nemění, ani když se od ARES liší (na to je Aktualizovat z ARES u firmy).
  Adresa se doplňuje jako celek a jen tehdy, když ulice, město nebo PSČ, které
  firma už má, sedí se sídlem v ARES (Praha bez obvodu sedí na „Praha 7“);
  jinak jde firma do výsledku pod „adresa nesedí“, protože by se na fakturu
  dostala smíchaná adresa. Zápis přepíše jen pole, které je pořád prázdné,
  takže ruční úpravu během běhu nepřepíše. Datum ověření se nezapisuje.
  Běh je na pozadí (jeden naráz, dotazy po jednom s pauzou 200 ms), průběh
  a výsledek se ukládají do tabulky `ares_doplneni` (migrace 060), takže
  přežijí restart; hlavička seznamu pak odkazuje na „výsledek doplnění
  z ARES“ s časem. Běh, který přerušil restart (nasazení), se po něm ohlásí
  jako přerušený. Seznam ukazuje průběh a po konci výsledek se seznamy firem, které
  ARES nezná, mají neplatné IČO nebo se nenačetly. Firmy, které ARES nezná,
  jsou ve výsledku jako „pravděpodobně zaniklé“: ARES zaniklé subjekty
  nevrací ani ve výpisu z OR, občas jde o špatné IČO v CRM. Stav firmy se
  kvůli tomu nemění. Pět výpadků ARES za sebou běh zastaví; nové spuštění
  pokračuje tím, co zůstalo prázdné.
- Testy: `test/ares.test.js` a `test/ares-doplneni.test.js` bez sítě (druhý
  s lokální DB), `test/crm-ares.test.js` proti serveru s napodobeninou ARES
  (`ARES_URL` na serveru, `TEST_ARES_PORT` v testu).

Detail firmy má záložky Základní informace, **Projekty** (projekty firmy s počtem
aplikací, aktivních šablon a otevřených úkolů, formulář pro nový projekt),
**Interakce** (stejná časová osa jako na projektu, viz níž), Kontakty,
Objednávky, Faktury, Smlouvy a Poznámky.

### Pletařky (`src/routes/pletarky.js`, `src/pletarky.js`)

CRM → Pletařky: registrované pletařky Dílny Vlněnky (migrace 065, rozhodnutí
majitele 6. 12. 2026). Pletařka je registrovaný účet e-shopu
(`crm_contact_shops`) a k němu profil v tabulce `pletarky`, 1:1 k účtu; do
`crm_contacts` se kvůli ní nic nepíše. Pletařky má jen e-shop se zapnutými
výrobními kroky poptávek (`shop_poptavky.vyrobni_kroky`, dnes Dílna). One SEIL
je pro pletařky zdroj pravdy, hesla, tokeny a potvrzení adres drží e-shop.
Profil vzniká registrací z formuláře e-shopu (`POST /api/eshop/pletarky`,
[api.md](api.md)) nebo ručně obsluhou; obojí zakládá účet přes
`registrujUcetEshopu()` (sdílí ji i `POST /api/eshop/users`) a profil přes
`zalozPletarku()`. Pletařky převzaté z Airtable mají zdroj `import` (níž
u Poptávek).

| Route | Popis |
|---|---|
| `GET /crm/pletarky` | Seznam od nejnovější registrace: záložky Nové (registrace za 30 dní) / Spolupracuje / Nespolupracuje / Ke smazání (po lhůtě) / Všechny s počty, filtr dovednost, kapacita, region, „Nové (30 dní) s nákupem“ a `q` (jméno, e-mail, telefon i bez mezer, region), stránkování |
| `POST /crm/pletarky/vytvorit` | Ruční založení (modal na seznamu); chyba vykreslí seznam s otevřeným modalem a vyplněnými údaji (400) |
| `GET /crm/pletarky/archiv` | Archiv smluv: co zůstalo po smazaných profilech a poptávkách, od naposled uložených. Jméno, druh, poptávka, den, uchovat do a rozbalené údaje; `q` hledá podle jména, stránkování |
| `POST /crm/pletarky/archiv/:id/smazat` | Smazání záznamu archivu, `:id` = veřejné ID. Jde, až uplyne den Uchovat do, dřív `?error=lhuta` |
| `GET /crm/pletarky/:id` | Detail: Profil, Ukázky práce, Práce z účtu (jen když nějaká je), Oslovení poptávkami (jen s právem k Poptávkám), Štítky Zásilkovny, Účet v e-shopu, Spolupráce, Podmínky spolupráce. `?stitek=<číslo poptávky>` (odkaz z Co teď) otevře nový štítek s vybranou zakázkou |
| `POST /crm/pletarky/:id` | Tužka → Uložit: jen `SLOUPCE_FORMULARE` (stav, dovednosti, kapacita, region, zkušenost, o sobě, IČO, plátce DPH, firma z ARES, výdejní místo, smazat nejpozději, poznámka obsluhy) |
| `POST /crm/pletarky/:id/potvrdit-email` | Ruční potvrzení e-mailu, když pletařka adresu v e-shopu potvrdila, ale hlášení do One SEIL nedorazilo; slevu v e-shopu nezapíná (tu zapíná jen potvrzení adresy v e-shopu), vypnout nejde |
| `POST /crm/pletarky/:id/podminky` | Zapsat souhlas s podmínkami, který přišel e-mailem; chyba vykreslí detail s otevřeným vyplněným formulářem (400) |
| `POST /crm/pletarky/:id/pozvanka` | Pozvánka k nastavení hesla (požádá e-shop) |
| `POST /crm/pletarky/:id/prilohy` · `/prilohy/:aid/smazat` | Nahrání ukázky práce · smazání ukázky i jedné fotky práce |
| `GET /crm/pletarky/:id/prilohy/:aid/nahled` | Zmenšený náhled ukázky i fotky práce (JPEG do 480 px), `:aid` = číslo přílohy; příloha, která téhle pletařce nepatří, je 404 |
| `POST /crm/pletarky/:id/reference/:ref/smazat` | Smazání práce z účtu i s fotkami, `:ref` = veřejné ID práce |
| `POST /crm/pletarky/:id/smazat` | Smazání profilu, zákaznický účet zůstává |
| `POST /crm/pletarky/:id/stitky` | Nový štítek Zásilkovny (balík od e-shopu pletařce); chyba nebo odmítnutí Zásilkovnou vykreslí detail s otevřeným vyplněným formulářem (400) |
| `GET /crm/pletarky/:id/stitky/:sid/pdf` | PDF štítku (A6 na šířku, inline jako u přijatých objednávek) ze Zásilkovny, `:sid` = veřejné ID štítku |
| `POST /crm/pletarky/:id/stitky/:sid/zrusit` · `/zahodit` | Zrušení zásilky u Zásilkovny (jen nepřevzaté) · zahození záznamu s nejistým výsledkem |

**Stavy** jsou jen dva: Spolupracuje (výchozí, registrovaná pletařka
spolupracuje hned) a Nespolupracuje (bez slevy a poptávek, účet zůstává).
Sleva 8 % v e-shopu platí pro potvrzenou adresu ve stavu Spolupracuje před
lhůtou (`GET /api/eshop/pletarky/seznam`, potvrzení adresy hlídá e-shop).
Zneužití slevy hlídá obsluha: záložka Nové a filtr „Nové s nákupem“, sloupec
Nákupy se slevou je součet řádků SLEVA-REG „Sleva pro pletařky…“ a počet
objednávek za 90 dní, bez stornovaných. **Lhůta** `smazat_po` je registrace
+ 2 roky; po ní je pletařka v záložce Ke smazání. Pletařce, která odsouhlasila
podmínky spolupráce, ji `prodluzLhutu()` posune na 2 roky od souhlasu, od výběru
a od dokončení zakázky, nikdy zpátky. Ostatním zásady slíbily 2 roky od
registrace a nic ji neposouvá. Obsluha ji smí zkrátit; datum pozdější než
registrace + 2 roky i než uložené skončí chybou `smazat-po-lhute` a nic se
neuloží, takže profil z importu s pozdějším datem z Airtable jde dál ukládat.

**Štítky Zásilkovny** (migrace 101, `src/stitky-pletarek.js`, rozhodnutí
majitele 21. 12. 2026): balík s přízí a materiálem od e-shopu pletařce, štítek
založí obsluha na kartě pletařky (balík od pletařky zákazníkovi dává
objednávka z nabídky). One SEIL zakládá zásilku přímo
u Zásilkovny (`createPacket` přes REST jako web Dílny, `src/packeta.js`):
odesílatel je host adresy e-shopu pletařky (`dilnavlnenka.cz`, stejné pole
`eshop` jako web), bez dobírky. Příjemce (jméno, e-mail, telefon) a výdejní
místo formulář předvyplní z profilu pletařky (`vychoziHodnotyStitku`), jdou
přepsat, místo jen z mapy Zásilkovny. Zakázka (poptávka, u které je pletařka
vybraná, v rozsahu uživatele a jen s právem k Poptávkám) štítek jen spojí
s poptávkou a dá mu číslo, příjemce nemění. Jestli je vybraná pořád, se ověří
ještě jednou pod zámkem poptávky, těsně před založením. Číslo objednávky u Zásilkovny je číslo poptávky
bez pomlčky (`POP260003`, další štítek `POP260003S2`), bez zakázky `PLET<id>`;
pořadí jen roste (zámek poptávky, unikátní index na čísle).
Řádek vzniká před voláním Zásilkovny s jednorázovým klíčem formuláře, takže
dvojí odeslání druhou zásilku nezaloží. Odmítnutí řádek smaže, nejistý
výsledek (odpověď nepřišla) ho nechá jako Nejisté: obsluha zkontroluje
klientskou sekci Zásilkovny a záznam zahodí (zůstane skrytý jako `zahozena`
a drží své číslo). Vzniklá zásilka se ze záznamu nesmaže, ani když selže
zápis. Zrušení běží mimo transakci; po chybě nebo vypršení času rozhodne stav
zásilky (`packetStatus`, `cancelled`). PDF je ve stejném formátu jako štítek
přijaté objednávky (A6 na A6) a otevře se v novém okně. Se smazáním profilu
zmizí i štítky. U zakázky, kterou zákazník zaplatil a pletařka k ní
ještě nemá závazné potvrzení, to formulář řekne i s důvodem, štítek ale vytvořit
jde.

**Podmínky spolupráce** (migrace 109, `podminkyVCrm()` v `src/pletarky-karta.js`,
zápis `ulozSouhlas()` v `src/pletarky-smlouva.js`): karta ukáže den posledního
souhlasu, znění podmínek a u pletařky bez IČO, do kdy platí prohlášení o práci
bez IČO (rok). Souhlas dává pletařka v účtu e-shopu. Když ho pošle e-mailem, je
tu **Zapsat souhlas z e-mailu…**: znění (výběr z těch, která už některá pletařka
odsouhlasila v účtu, nebo jiné datum, s odkazem na stránku podmínek), den jejího
e-mailu a políčka, co v něm píše. Žádné políčko není předem zaškrtnuté a bez
všech se souhlas neuloží. Znění nesmí být novější než e-mail, starší než dřív
odsouhlasené být smí. Zapíše se i kdo ho zapsal, pletařce odejde kopie a její
zaplaceným zakázkám, které na souhlas čekaly, hned odejde závazné potvrzení
(potvrzovací okno to řekne předem). Když kopie neodejde, souhlas platí a hláška
poradí zapsat ho znovu. Souhlasy se neopravují ani nemažou, platí poslední podle
dne souhlasu: dodatečně zapsaný starší e-mail pozdější souhlas nepřebije.
Kartu nemá e-shop bez výrobních kroků ani záznam vyřazené pletařky.

**Výdejní místo z mapy** (`views/includes/vyber-mista.ejs`,
`public/js/vyber-mista.js`): kde se zadává výdejní místo Zásilkovny
(profil pletařky, nová pletařka, schválení nabídky pro zákazníka
i pletařku, štítek), vybírá se jen v mapě Zásilkovny (widget v6), ručně ne.
Číslo a název jsou skrytá pole jen ke čtení (`type=text`, ať je
`upravy.js` umí vrátit z rozepsaných úprav), povinné místo hlídá skript
před potvrzovacím oknem. Nabízí výdejní místa a Z-BOXy Zásilkovny v Česku,
místo cizího dopravce odmítne. Klíč widgetu je `packetaKlic`
v `defaultContext` (`klicWidgetu()`: `PACKETA_API_KEY`, jinak prvních
16 znaků `PACKETA_API_PASSWORD`); bez něj include nabídne ruční pole.

**Detail** je v režimu tužka → Uložit (viz Režim úprav). Souhlas, potvrzení
e-mailu, registrace, zdroj, pozvánka, externí ID a ID z Airtable jsou jen ke
čtení a routa je nečte. **Ukázky práce** jsou přílohy s kategorií `ukazka`
(`attachments.pletarka_id`); soubor má vždy jméno s náhodnou částí
(`pletarka-<16 hex>`), aby nešel uhodnout. Celé se otevřou jen přes
`/doklady/priloha/:id` s právem `crm.pletarky` (jinak 403, i pro správce),
stránky kreslí zmenšené náhledy se stejným právem. Vždy jen JPEG, PNG a WebP
(typ podle prvních bajtů); z registrace (metadata z ní odstraní už web
e-shopu) a importu se ukládají beze změny, od obsluhy (do 20 MB na soubor)
jako nový JPEG do 2400 px bez metadat, tedy i bez polohy
(`src/pletarky-fotky.js`). Co převést nejde, se neuloží.

**Práce z účtu** (migrace 107 a 108, `src/pletarky-reference.js`): co pletařka
upletla a uložila si v účtu e-shopu, nejvýš 20 prací po 6 fotkách (název,
druh, rok, popis; API v [api.md](api.md)). Karta je jen u pletařky, která
nějakou má. Obsluha práce nemění, jen maže, celou nebo po jedné fotce, a zmizí
i pletařce v účtu. Na web ani k zákazníkovi nejdou. Fotky mají stejného
vlastníka i právo jako ukázky práce, v kartě Ukázky práce ani v jejím počtu
nejsou. Název a popis jsou text pletařky: do logu jen id.

**Pozvánka k heslu** (`src/pletarky-pozvanka.js`): One SEIL pošle
`POST {shops.url}/api/auth/pozvanka` s `{ email }` a tajemstvím e-shopu
v `x-webhook-secret` (totéž jako pro podání balíku), čeká 15 s a přesměrování
nesleduje. Token na 14 dní, e-mail a nastavení hesla vyřídí e-shop. Před
voláním se podmíněně zapíše `pozvanka_odeslana_at` (druhý klik do minuty nic
nepošle), při neúspěchu se vrátí původní čas. Odpověď e-shopu detail ukáže
hláškou (heslo už má, účet nenašel, limit, tajemství nesedí nebo chybí,
e-mail neodešel; kódy v [api.md](api.md));
bez adresy, zapnutých pletařek (výrobní kroky poptávek) nebo tajemství
e-shopu tlačítko rovnou řekne, co chybí. Pletařce ve stavu Nespolupracuje
se pozvánka neposílá (k zákaznickému účtu se dostane přes Zapomenuté heslo).
Pozvánky jsou jen jednotlivě a import ani ruční založení je neposílají.

**Ruční založení** (telefonicky, osobně): e-shop, e-mail, jméno, příjmení,
telefon, profil a povinně „Jak a kdy dala souhlas“ s dnem souhlasu
(`souhlas_text`, `souhlas_at`). Účet e-shopu vznikne bez hesla, už
registrovaný účet se jen použije beze změny jména, telefonu i hesla. Host
z objednávky se povýší a nechá si své údaje: jméno, příjmení a telefon
z modalu mají přednost, prázdné pole doplní účet, firma, adresa a souhlas
s marketingem zůstanou podle účtu. Kontakt z CRM bez účtu v tomto e-shopu
dostane nový účet: prázdné jméno, příjmení a telefon z modalu doplní kontakt,
firmu, adresu ani souhlas s marketingem z kontaktu nebere. Zdroj `obsluha`.
Má-li účet profil, vede založení na jeho detail.

**Smazání profilu** (i odvolání souhlasu z e-shopu, `POST
/api/eshop/pletarky/:userId/odvolat`): profil ve stavu Spolupracuje zmizí
i s ukázkami a pracemi z účtu, soubory se mažou až po zápisu. Po stavu
Nespolupracuje zůstane záznam vyřazené pletařky jen se stavem a lhůtou
(`profil_smazan_at`), bez osobních údajů profilu, ukázek a prací. Brání nové
registraci se slevou (`409 uz-pletarka`), nemá formulář ani tužku a smazat
jde až po lhůtě. Obsluha po lhůtě maže profil i záznam celý. Oboje smaže
i souhlasy s podmínkami, dotazy, zprávy k zakázkám a štítky; z oslovení
u zachovaného záznamu zůstane stav, dny, cena a termín.

**Archiv smluv** (migrace 109, `src/pletarky-archiv.js`): pletařce, která
odsouhlasila podmínky spolupráce, se před smazáním profilu, ať se maže odkudkoli,
uloží smlouvy (zakázky se závazným potvrzením, i zrušené a vyměněné), nabídky,
odmítnutí a souhlasy. Kdo podmínky neodsouhlasil nebo na nic neodpověděl, po tom
v archivu nic není. Záznam nese jméno, e-mail, IČO, číslo poptávky, cenu, termín
a u smlouvy závazné potvrzení a průběh zakázky, nikdy text zprávy, fotku ani údaj
zákazníka. Drží se podle bodu 14.2 podmínek: smlouva 10 let od konce roku, ve
kterém zakázka skončila, nabídka a odmítnutí 5 let od konce roku, ve kterém
přišly, souhlas nejdéle z nich. Pak ho smaže obsluha, samo nezmizí nic. Smazat ho
smí, kdo má `crm.pletarky`, jen u svých e-shopů. Smlouvy, nabídky a odmítnutí
v archivu vidí jen ten, kdo smí vidět jejich poptávku (`rozsahPoptavek`), souhlasy
každý s `crm.pletarky`. Otázka před smazáním profilu
i hláška po něm říkají, že smlouvy a nabídky v archivu zůstaly, a stejně to
e-shopu řekne `archivovano` v odpovědi na odvolání. Den předání a převzetí nebo
přízi zpátky, které obsluha u záznamu vyřazené zapíše až potom, přepíše i ve
smlouvě v archivu (`doplnSmlouvu()`).

**Kontakty**: detail kontaktu má záložku **Pletařka** (jen ke čtení: stav,
e-mail potvrzen, heslo podle zálohy, dovednosti, region a odkaz na detail
pletařky), ale jen s právem `crm.pletarky` a jen u kontaktu s profilem.
Odznak Pletařka v seznamu i na detailu je jen s tímto právem a jen u živého
profilu. Odznak Registrovaný bere příznak kontaktu (účet Toneráčku) nebo
registraci v kterémkoli e-shopu, registrovaná zákaznice Dílny tak už nesvítí
jako Host. Hledání skupinu Pletařky nemá, pletařka se najde jako kontakt.

**Práva**: položka `crm.pletarky` (migrace 065 převzala uložené právo ke
Kontaktům; bez uloženého záznamu platí jako ostatní položky). Do logu jdou jen
identifikátory, nikdy jméno, e-mail ani telefon.

**Oslovení poptávkami** (etapa 2, migrace 066; rozeslání popisují Poptávky):
detail pletařky má kartu s historií oslovení (číslo poptávky s odkazem na její
kartu Pletařky, stav, cena za práci, termín, kdy), ale jen s právem
`ucetnictvi.poptavky` a jen poptávky, které uživatel smí vidět
(`rozsahPoptavek`, jako seznam poptávek: poptávku cizího systému neukáže).
Záznam vyřazené pletařky (smazaný profil) kartu nemá: historie poptávky u něj
místo jména píše „pletařka zrušila registraci“ a z CRM se jméno k poptávkám
dohledat nesmí. Bez potvrzené adresy pletařka poptávky nedostává, nápověda ručního potvrzení
to říká. **Rozpracovaná zakázka** (vybraná u poptávky, která není hotová ani
zrušená): Nespolupracuje uzavře jen otevřená oslovení, zakázku pletařka
dokončí a detail na ni upozorní. Smazání profilu ani odvolání souhlasu
s rozpracovanou zakázkou neprojde (`aktivni-zakazka`), dokud poptávka není
hotová nebo zrušená, a taky chvíli, kdy jí zrovna odchází závazné potvrzení.
Počty zakázek (`cekaNaOdpoved`, `rozpracovane`) vrací
i API e-shopu.

---

## Projekty (`src/routes/projects.js`)

Projekt je obálka klienta: patří vždy firmě z CRM a skládá na jedno místo
všechno, co se klienta týká. Detail `/projekty/:id` má záložky (`?tab=`).
Projekt, podprojekt i šablona faktury mají v adrese veřejné ID (`public_id`,
32 znaků, vrstva `src/verejne-adresy.js`); staré id GET přesměruje. Karty na
záložkách jsou pod sebou přes celou šířku, podprojekty jako seznam.

| Záložka | Obsah |
|---|---|
| `prehled` | KPI (stav aplikací, fakturováno letos, neuhrazeno, pravidelně měsíčně, odpracováno tento měsíc), formulář `formProjekt` (základní údaje, brand, poznámky), karta klienta z CRM, kontaktní osoba, poslední komunikace a další krok, smlouvy firmy |
| `podprojekty` | Všechny podprojekty (web, e-shop, ERP, konzultace…). Aplikace na VPS – podprojekty s kontejnerem, healthcheckem nebo produkční URL (`src/aplikace.js`) – jsou nahoře s provozním řádkem (kontejner, healthcheck a dostupnost, SSL, poslední nasazení, odkazy), ostatní stručně s popisem. Pod nimi domény projektu. Dřívější samostatná záložka `?tab=aplikace` se sem sloučila a stará adresa sem vede (`STARE_ZALOZKY` v routě) |
| `fakturace` | Formulář `formFakturace` (splatnost, měna, sazba, poznámky – vlastní POST, Přehled je nepřepisuje), šablony opakovaných faktur, faktury projektu a faktury firmy bez projektu k přiřazení |
| `smlouvy` | Smlouvy projektu se stavem (výpověď, konec, prodloužení), SLA proti skutečné dostupnosti za 7 dní, smlouvy firmy bez projektu k přiřazení |
| `prace` | Úkoly projektu (`tasks.project_id`), čas po měsících a lidech, hodnota fakturovatelné práce podle sazby |
| `interakce` | Časová osa komunikace s klientem (`src/interakce.js`, `views/includes/interakce.ejs`) |

Hlavička projektu ukazuje souhrnný stav aplikací (`souhrnAplikaci()`): projekt
bez aplikace má odznak *Bez aplikace na VPS*, seznam projektů *bez aplikace*.

Člověk omezený na vybrané podprojekty (Přístupy, viz *Rozsah podprojektů*
u Lidé & tým) vidí jen projekty se svým podprojektem, na detailu jen záložku
Podprojekty se svými podprojekty a vše jen ke čtení. Detail podprojektu
ukazuje tomu, kdo smí na Přístupy, kartu *Přístup*: kdo z omezených lidí
podprojekt má.

Detail podprojektu má pod formulářem kartu *Úkoly* (`tasks.project_item_id`,
pořadí jako seznam Úkolů, hotové dole) a v hlavičce odkaz na ni s počtem
otevřených. Kdo nevidí všechny úkoly, má na kartě jen svoje (`src/ukoly.js`),
To-Do jsou na záložce svého úkolu. *Nový úkol* (`POST /prace/ukoly/vytvorit` s `project_item_id`)
vezme projekt i firmu z podprojektu a vrátí se na podprojekt; omezený úkoly
jen vidí. Podprojekt úkolu ukazuje i záložka Práce projektu, seznam Úkolů
(sloupec Klient „firma · podprojekt“, filtr *podprojekt*), detail úkolu
a nejbližší termíny v Přehledu Práce.

| Route | Popis |
|---|---|
| `GET /projekty` | Seznam projektů; odkaz na Šablony faktur s počtem šablon bez projektu |
| `POST /projekty/vytvorit` | Nový projekt (i z detailu firmy) |
| `GET /projekty/:id` | Detail se záložkami |
| `POST /projekty/:id` | Základní údaje, brand, poznámky (záložka Přehled) |
| `POST /projekty/:id/fakturace` | Nastavení fakturace (záložka Fakturace) |
| `POST /projekty/:id/sablony/vytvorit` | Nová šablona opakované faktury u projektu |
| `POST /projekty/:id/faktury/:fid/priradit` · `/odebrat` | Faktura firmy k projektu a zpět (jen faktury téže firmy) |
| `POST /projekty/:id/interakce` | Zapsat interakci; `…/:iid/splneno` a `…/:iid/smazat` |
| `GET /projekty/sablony` | Přehled šablon napříč projekty (pravidelný příjem), přiřazení šablon bez projektu |
| `POST /projekty/sablony/:sid/projekt` | Přiřadit šablonu projektu (vezme i jeho firmu) |
| `GET /projekty/sablony/:sid` · `POST` | Detail šablony v režimu úprav, položky v editoru vydané faktury |
| `POST /projekty/sablony/:sid/prepnout` | Pozastavit / zapnout; zapnutí se starým termínem ho posune do budoucna |
| `POST /projekty/sablony/:sid/vystavit` | Vystavit fakturu hned, mimo plán (termín se nemění) |
| `POST /projekty/sablony/:sid/smazat` | Smazat šablonu, vystavené faktury zůstanou |
| `POST /projekty/podprojekty/:id/healthcheck` | Založit healthcheck z produkční URL (jen správce) |
| `POST /projekty/:id/naklady/priradit` · `/naklady/:fid/odebrat` | Přijatá faktura jako náklad projektu a zpět |
| `POST /projekty/:id/smlouvy/vytvorit` · `/smlouvy/:cid/priradit` | Nová smlouva projektu (pak detail v CRM) / smlouva firmy k projektu |
| `POST /projekty/:id/domeny/pridat` | Ruční doména; doménu jiného projektu nepřebere |
| `POST /projekty/podprojekty/:id/nasazeni` | Stáhnout historii nasazení z API Coolify |
| `GET /crm/smlouvy/:id` · `POST` | Detail smlouvy v režimu úprav (platnost, výpověď, prodloužení, SLA, projekt) |
| `GET /monitoring/domeny` | Všechny domény, expirace, SSL, přiřazení k projektu; `POST …/synchronizovat` (správce), `…/pridat`, `…/:id`, `…/:id/smazat` |
| `POST /api/webhook/coolify/:token` | Webhook nasazení z Coolify (veřejná cesta, token v adrese) |

Odpovědná osoba projektu (`projects.owner_id`, bez ní autor) dostává
upozornění (*Upozornění podle projektu* níž).

Kontaktní osoba projektu se vybírá ze dvou skupin: *Kontakty klienta* (kontakty
firmy v CRM, `primary_contact_id`) a *Tým SEIL* (aktivní lidé z Lidé & Kultura
→ Tým, `primary_contact_user_id`, ve formuláři jako `tym:<id>`; už vybraný
neaktivní člen zůstává v nabídce s označením). Projekt má nejvýš jednu. Faktury
ze šablon berou e-mail jen z kontaktu klienta, s členem týmu jdou na e-mail
firmy.

### Šablony opakovaných faktur

Šablony se přestěhovaly z Účetnictví k projektu (migrace 053). Šablona nese
`project_id` a `company_id`; **odběratele bere generátor při každém vystavení
z firmy v CRM** (název, IČO, DIČ, adresa), údaje opsané v šabloně jsou jen
záloha pro šablony bez firmy. E-mail vybírá `vyberFakturacniEmail()`
(`src/fakturacni-email.js`): e-mail v šabloně → fakturační e-mail projektu
(záložka Fakturace) → fakturační e-mail firmy (CRM, Adresa a kontakt) →
kontaktní osoba projektu → e-mail firmy. Stejné pořadí platí pro ruční
odeslání a upomínky (`resolveClientEmail`, kontakt uvedený na faktuře jde
před kontakt projektu). Faktura dostane `project_id`, `recurring_id`,
`crm_company_id` a `source = 'sablona'`. Bez řady se číslo bere z první aktivní
řady faktur SEIL. Částky se počítají z položek znovu, uložené součty se
nepoužívají. Migrace napojila stávající šablony a faktury jen tam, kde to bylo
jednoznačné (IČO nebo název odpovídá právě jedné firmě, firma má právě jeden
projekt); zbytek je na `/projekty/sablony` v sekci *Bez projektu*.

**E-mail s firemní fakturou** (`firemniEmailFaktury()` v `src/email.js`,
ruční i ze šablony, ne e-shopové): odesílatel `<firma> <noreply@seil.cz>`
(`MAIL_FROM` ho přebije), odpovědi na `MAIL_REPLY_TO`, jinak e-mail firmy
z Nastavení firmy, skrytá kopie na `obchod@seil.cz` (`INVOICE_BCC` ji přebije,
prázdná vypne; nikdy `invoice@seil.cz`, to je schránka pro přijaté faktury). Fakturační e-mail
smí mít víc adres oddělených čárkou, faktura jde všem jako příjemcům.
Předmět „Faktura č. <číslo>“ (zálohová „Zálohová faktura č. …“; e-shopové
faktury dál „Faktura <číslo> od <e-shop>“). Text: oslovení, „v příloze Vám
zasíláme fakturu č. …“, souhrn, platební údaje, poděkování a podpis. Detail šablony
ukazuje, kam faktura odejde a s jakou kopií.

Náhled: `node scripts/nahled-faktury-emailem.js <id šablony> <adresa> [YYYY-MM-DD]`
sestaví fakturu, kterou by šablona ten den vystavila, a pošle ji s předmětem
„NÁHLED – …“ bez skryté kopie. Databázi jen čte, číslo z řady nespotřebuje;
`--soubory <adresář>` uloží PDF a HTML, `--neodesilat` nic nepošle.

### Aplikace na VPS (`src/aplikace.js`)

Podprojekt je aplikace, když má kontejner na VPS (`project_items.vps_container`),
healthcheck nebo produkční URL. Stav skládá ze dvou nezávislých zdrojů:

- **Kontejner** z `data/latest.json` (collector na hostu). Hledá se přesné jméno,
  jinak předpona: Coolify pojmenuje kontejner `<uuid>-<sufix>` a sufix mění
  s každým nasazením, compose `<projekt>-<služba>-1`; shoduje se i image
  `<uuid>:<commit>`. Chybějící kontejner se hlásí jen z čerstvých dat (do 2 h).
- **Healthcheck** s posledním výsledkem a dostupností za 24 h a 7 dní (worker
  drží výsledky týden).
- **SSL** z `latest.ssl_certs`, když ho collector najde (certifikáty Coolify
  proxy v `/etc/letsencrypt` nejsou); pod 14 dní varování.

### Interakce s klientem (`src/interakce.js`)

Ručně zapsané schůzky, telefonáty, e-maily, zprávy a poznámky
(`crm_interactions`) a k nim automaticky e-maily s fakturami a upomínkami
z `invoice_emails`. Interakce patří vždy firmě, projekt je nepovinný; na
projektu se ukazují jeho interakce i ty „celé firmy“. Pole *Další krok* je
datum, kdy se klientovi ozvat – nejbližší nesplněný je v kartě na Přehledu
i na záložce pod časovou osou. Čas z formuláře je pražský a do dotazu jde jako text
(postgres.js by parametr typu timestamp převedl v pásmu procesu).

Úkol založený na záložce Práce (`POST /prace/ukoly/vytvorit` s `project_id`
a `returnTo`) dostane projekt i firmu a vrátí se na projekt. S `project_item_id`
(karta Úkoly na detailu podprojektu) bere projekt i firmu z podprojektu.

### Ziskovost (`src/ziskovost.js`)

Zisk = tržby z vydaných faktur projektu − přijaté faktury přiřazené
k projektu − práce. Vše v korunách kurzem ČNB ke dni dokladu (`castka_czk`);
doklad bez kurzu se nepřičte a ohlásí. Plátce DPH počítá bez DPH, přijatá
faktura bez nároku na odpočet jde do nákladů celá; neplátce s DPH. Storna se
nepočítají. Práce = naměřený čas na úkolech projektu × nákladová sazba:
`time_entries.hourly_rate` (sazba v době měření), jinak sazba aktivního
pracovního poměru. Čas bez sazby se ukáže zvlášť. Karta je na Fakturaci
(letos a celkem), zisk letos v KPI na Přehledu. Přijatou fakturu jde
k projektu přiřadit na Fakturaci i v úpravách přijaté faktury (pole Projekt,
ukládá se jen když ho formulář posílá).

### Smlouvy a SLA (`src/smlouvy.js`)

`crm_contracts` má projekt, začátek, výpovědní lhůtu (`notice_days`),
automatické prodloužení o `renew_months` a SLA (dostupnost v %, reakce
a vyřešení v hodinách, doba podpory). Poslední den výpovědi = konec − lhůta.
Stav: do 30 dní před výpovědí nebo koncem varování, po konci bez prodloužení
chyba. Smlouva s prodloužením se po konci jednou denně posune (`prodlouzitSmlouvy`)
a zapíše do interakcí firmy. Formulář detailu přepisuje celý řádek; typ, stav
a kontakt mimo nabídku zůstanou (pole.ejs je drží vybrané).

### Domény a SSL (`src/domeny.js`, `src/wedos.js`)

Domény z WEDOS WAPI (`domains-list`, autorizace sha256 s pražskou hodinou)
jednou denně v ranním běhu a tlačítkem na `/monitoring/domeny`; bez
přístupových údajů jen ruční. Doména bez projektu se přiřadí, když ji
v adrese podprojektu používá právě jeden projekt. Na projektu jsou domény
přiřazené i ty, které projekt používá v adrese. SSL: worker jednou za 12 h
ověří certifikát každého aktivního https healthchecku (TLS handshake
s kontrolou řetězce) a uloží `ssl_expires_at`, vydavatele nebo chybu; stav
aplikace bere certifikát přednostně odsud, collector je záloha.

### Historie nasazení (`src/nasazeni.js`)

Coolify posílá webhook (`deployment_success`, `deployment_failed`,
`status_changed`); ukládá se do `app_deployments` jednou za `deployment_uuid`
(novější stav přepíše starší). Podprojekt se páruje přes UUID aplikace
v `vps_container` (kontejner Coolify je `<uuid>-<čas>`, compose
`<služba>-<uuid>-<čas>`). Webhook nenese commit – s `COOLIFY_API_URL`
a `COOLIFY_API_TOKEN` se doplní z API a jde stáhnout i starší historie.
Nepovedené nasazení a zastavená aplikace (`status: exited`) jdou hned
odpovědné osobě. Chyba zpracování vrací 200, ať Coolify neopakuje a po třech
selháních kanál nevypne.

### Upozornění podle projektu (`src/upozorneni.js`)

Push odpovědné osobě projektu, dá se vypnout v Můj profil → Notifikace
(`user_notification_prefs.notify_projekty`). Výpadek healthchecku hned
(nejvýš jednou za hodinu na projekt), nasazení hned, ostatní v ranním běhu
(pětiminutový tik workeru, jednou za pražský den od 8:00): další kroky jako
souhrn za člověka každý den, dokud nejsou hotové; faktury projektů po
splatnosti každá jednou; smlouvy, domény a SSL po milnících 30/7/1 den
(SSL 14/7/1). Doména a certifikát bez projektu jdou do kanálů Monitoringu
(události `domain_expiring`, `ssl_expiring`). Duplicity hlídá
`notification_log`; zapisuje se i pokus bez zaregistrovaného zařízení, ať
se worker o totéž nepokouší každých pět minut.

---

## Přijaté poptávky (`src/routes/poptavky.js`, `src/poptavky.js`)

Účetnictví → Poptávky → Přijaté poptávky: poptávky zákazníků ze tří míst,
všechny končí v `zalozPoptavku()` (`src/poptavky.js`, bez Fastify). Klíč
`ucetnictvi.poptavky` i adresa `/ucetnictvi/poptavky` zůstaly z doby, kdy se
seznam jmenoval jen Poptávky; skupina Poptávky v menu je připravená i pro
vydané poptávky dodavatelům. Poptávky přicházejí:

- **API e-shopu** `POST /api/eshop/poptavky` (Dílna Vlněnka, později e-shop Isvana),
  klíč e-shopu; e-mail do schránky obchodu posílá dál e-shop sám,
- **veřejný formulář** `POST /api/formular/:klic` statické stránky (Isvana před
  spuštěním e-shopu); celou poptávku e-mailem na adresu ze záložky Poptávky
  e-shopu pošle One SEIL (`sendPoptavkaZWebuEmail`, Reply-To = zákazník),
- **ručně** tlačítkem „+ Nová poptávka“ (telefon, e-mail, osobně).

Obě veřejné cesty popisuje [api.md](api.md). Nová poptávka dostane číslo
`POP26-0001` (`dalsi_interni_cislo('POP', den přijetí)` v téže transakci, bez
děr), stav Nová a vazbu na kontakt v CRM podle e-mailu (nejstarší kontakt se
shodnou adresou a jeho firma); kontakt z poptávky nevzniká, ten založí až
objednávka. Opakované odeslání téhož formuláře (`externiId` z API, `externi_id`
z formuláře) vrátí už uloženou poptávku, bez nového čísla, souborů a pushe.

| Route | Popis |
|---|---|
| `GET /ucetnictvi/poptavky` | Seznam (jen poptávky, které uživatel smí vidět): dlaždice Celkový přehled + e-shopy, záložky Nové / Rozpracované / Uzavřené / Ke smazání / Vše, filtr `q` (číslo, jméno, e-mail, telefon, firma, název), zdroj, `kontakt`, `firma`, stránkování. Nad seznamem na každé záložce odkazy na poptávky, kde pletařka čeká na odpověď (`poptavkySDotazem`), u jejich řádku štítek „Dotaz pletařky“. U zakázky pletařky, kde je na tahu obsluha, krátká značka, co je potřeba, i u uzavřené, jejíž objednávka zůstala otevřená (`znackyPoptavek` v `src/pletarky-karta.js`, celá stránka jedním dotazem); celou větu má v titulku a na kartě jako Co teď |
| `POST /ucetnictvi/poptavky/vytvorit` | Ruční založení (multipart, přílohy); povinné jméno nebo firma a e-mail nebo telefon; kanál jde do údajů |
| `GET /ucetnictvi/poptavky/:id` | Detail: Zákazník (+ CRM), Co poslal zákazník (jen ke čtení), Navázané doklady, u nabídky odeslané postaru karta jen ke čtení, Pletařky (jen e-shop s výrobními kroky), Interní, Přílohy, Historie |
| `POST /ucetnictvi/poptavky/:id` | Tužka → Uložit: karty Zákazník (údaje zákazníka, typ, název, jazyk; zpráva jen u ručně zapsané) a Interní (stav, vyřizuje, zhotovitel, poznámka obsluhy, smazat nejpozději; e-shop jen u ručně zapsané nebo bez e-shopu, a to bez objednávky; s vybranou pletařkou je zhotovitel jen ke čtení a routa ho nečte). Nový e-mail přiřadí poptávku ke kontaktu v CRM, když k němu kontakt existuje |
| `POST /ucetnictvi/poptavky/:id/vytvorit-nabidku` | Vydaná nabídka z poptávky (navíc právo `ucetnictvi.vydane-nabidky`), pak 303 na nabídku v režimu úprav. Nejde u zrušené poptávky, poptávky s objednávkou a poptávky se schválenou nabídkou (SEIL: další by vedla k druhé ruční faktuře) |
| `GET /ucetnictvi/poptavky/:id/nabidka/nahled` | Stará adresa: 302 na náhled nejnovější nabídky, jinak na poptávku |
| `POST /ucetnictvi/poptavky/:id/nabidka` · `/nabidka/odeslat` · `/objednavka` | Staré adresy karet Nabídka a Objednávka: nic nezapíšou, 303 na poptávku s hláškou |
| `POST /ucetnictvi/poptavky/:id/pletarky/rozeslat` | Karta Pletařky: rozeslat pletařkám, které poptávku ještě nedostaly (na pozadí, bez okna 8–20 h a přepínače automatiky) |
| `GET /ucetnictvi/poptavky/:id/pletarky/zivnost` | JSON `{ [id oslovení]: { stav, text, dph } }`: živnost pletařek s IČO podle ARES. Karta si ho vyžádá po načtení (`public/js/zivnost.js`), ať na registr nečeká |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/odpoved` | Zapsat odpověď za pletařku (`zajem` ano s `cena` a `termin`, nebo ne; `zprava`, `odpoved_dne`, `plati_do`) |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/vybrat` | Vybrat pletařku; ostatním čekajícím „Zakázku jsme zadali jinde“. Když karta neřekla, že hned vznikne smlouva (`hned`), a mezitím to začalo platit, nic se nezapíše |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/vratit` · `/vymenit` | Vrátit výběr · vyměnit pletařku (`duvod`, `napsat_ostatnim`) |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/vratit-zakazku` · `/prize-zpet` | Vrátit zrušenou zakázku téže pletařce · příze od ní je zpátky |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/plati-dal` | Její nabídka platí dalších 30 dnů |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/dohoda` | Jiná cena nebo termín vybrané (`cena`, `termin`). Nese i dohodu, kterou karta ukazovala (`videna_dohoda`): ze staré karty se nic nezapíše |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/potvrzeni` | Poslat závazné potvrzení (`prize`, `prize_do`, `termin_overen`, `dobirka`), nebo znovu totéž (`znovu`) |
| `POST /ucetnictvi/poptavky/:id/pletarky/zrusit` · `/prize-odeslana` · `/hotova` | Tlačítka rámečku Co teď: zrušit poptávku se stornovanou objednávkou · stav Příze odeslaná · stav Hotová, když je čas zaplatit odměnu. Krok se spočítá znovu pod zámkem poptávky: když už je nenabízí, nic se nezapíše a hláška řekne, že se zakázka mezitím změnila |
| `POST /ucetnictvi/poptavky/:id/pletarky/poslat-zakaznikovi` | Poslat zákazníkovi i Zkusit znovu: přepne poptávku, podá balík a pletařce pošle číslo zásilky. Výsledek podání je v adrese (`?balik=`). `videno` = zakázka, jakou stránka ukazovala, `nejisty_pokus` = nejistý pokus o balík, před kterým varovala |
| `POST /ucetnictvi/poptavky/:id/pletarky/cislo-zasilky` · `/vydejni-misto` | Číslo zásilky zapsané ručně (`cislo`) · výdejní místo zákazníka (`misto_id`, `misto_nazev`), dokud balík nevznikl |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/poslat-cislo` | Poslat pletařce číslo zásilky, které jí nepřišlo |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/prize` · `/predano` · `/prevzato` | Kdy k ní dorazila příze · kdy kus předala dopravci · kdy ho zákazník převzal (`dne`, prázdné zapsaný den smaže; `druhy_dne` a `druhy_videno` = i ten druhý den z předání a převzetí, zapíšou se oba, nebo žádný). `videno` = den, který stránka ukazovala: když ho mezitím změnila pletařka nebo dopravce, nic se nezapíše |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/upleteno` | Zapsat upleteno za pletařku (multipart, `fotky_kusu` a `fotky_stitku`) |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/fotky/:fid/smazat` | Smazat fotku hotového kusu, dokud pletařka nemá upleteno |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/doplnit` | Vrátit kus k doplnění (`text`, `videno`); text se kontroluje jako odpověď na dotaz (`potvrzeno`, `nalezy`) |
| `GET /ucetnictvi/poptavky/:id/stitek` | Podací štítek balíku s hotovým kusem (PDF A6), i pro toho, kdo nemá Přijaté objednávky |
| `GET /ucetnictvi/poptavky/:id/stitek-vyrobku` | Štítek na výrobek k vytištění (složení, péče, číslo zakázky, výrobce). Nic neukládá |
| `GET /ucetnictvi/poptavky/:id/prilohy/:pid/nahled` | Zmenšená fotka hotového kusu na kartu (delší strana 720 px), jen fotky téhle poptávky |
| `POST /ucetnictvi/poptavky/:id/pletarky/:oid/znovu` | Poslat znovu e-mail se zadáním, který neodešel |
| `POST /ucetnictvi/poptavky/:id/pletarky/otazka` | Zapsat dotaz za pletařku (`osloveni`, `text`, `externi_id` z formuláře) |
| `POST /ucetnictvi/poptavky/:id/otazky/:qid/odpoved` | Odpovědět na dotaz (`odpoved`, `komu` = `ji` nebo `vsem` s `text_ostatnim`); `:qid` je veřejné ID dotazu a hledá se jen v této poptávce |
| `POST /ucetnictvi/poptavky/:id/otazky/:qid/zakaznikovi` | Zeptat se zákazníka (`text`) |
| `POST /ucetnictvi/poptavky/:id/kontakt` | Přiřadit nebo odebrat existující kontakt CRM (právo `crm.kontakty`, výběr přes `vyber.js`) |
| `POST /ucetnictvi/poptavky/:id/prilohy` · `/prilohy/:pid/smazat` | Nahrání a smazání přílohy |
| `POST /ucetnictvi/poptavky/:id/smazat` | Smazání i se soubory; nejde s napojenou objednávkou, se schválenou nebo odeslanou nabídkou a s nabídkou, která se právě odesílá (zábor `odesila_od`), se smlouvou s pletařkou, kterou ještě držíme, ani když na ni pletařka čeká nebo ji plete (nejdřív zrušit); detail řekne proč. Odpovědi pletařek s odsouhlasenými podmínkami předtím uloží do archivu |

E-shop poptávky (jen u ručně zapsané nebo bez e-shopu) nejde změnit, když má
nabídku odeslanou, schválenou nebo právě odesílanou: zákazník nabídku dostal
za dosavadní e-shop.

| Route (Vydané nabídky, `src/routes/vydane-nabidky.js`) | Popis |
|---|---|
| `GET /ucetnictvi/vydane-nabidky` | Seznam v rozsahu poptávek: dlaždice e-shopů, záložky Otevřené / Po platnosti / Schválené / Odmítnuté a zrušené / Vše, hledání (Q, POP, jméno, e-mail, číslice telefonu, firma, název), stránkování |
| `GET /ucetnictvi/vydane-nabidky/:id` | Detail: Zákazník, Vyřízení, Položky, Text, Odeslání, Rozhodnutí zákazníka, Navázané doklady, Historie; `?upravit=1` tužka pro hlavičku i řádky. Mimo rozsah 404 |
| `POST /ucetnictvi/vydane-nabidky/:id` | Uložení úprav (jen Rozpracovaná a Odeslaná, ne během odesílání) |
| `GET /ucetnictvi/vydane-nabidky/:id/nahled` · `POST …/odeslat` | Náhled e-mailu (u zakázky na míru i příloha a varování) a odeslání |
| `POST /ucetnictvi/vydane-nabidky/:id/schvalit` | Zákazník schválil: objednávka a zálohovka, u SEIL a neaktivního e-shopu jen zaznamenání. Nejde, když zákazník k poptávce už schválil jinou nabídku |
| `POST /ucetnictvi/vydane-nabidky/:id/odmitnout` · `…/zrusit` | Zákazník odmítl (s důvodem) / Zrušit nabídku |
| `POST /ucetnictvi/vydane-nabidky/:id/zalohova` | Vystavit a poslat zálohovou fakturu, když u převodu chybí (pod zámkem objednávky) |
| `POST /ucetnictvi/vydane-nabidky/:id/prijmout-nizsi` | Přijmout nižší platbu a vystavit fakturu (navíc právo Vydané faktury) |

**Stavy** (`STAVY_POPTAVEK`, tóny v `src/stavy.js`): Nová, Domlouvá se, Nabídka
odeslaná, Objednaná, [jen e-shop s výrobními kroky, tj. Dílna: Příze odeslaná,
Poslat zákazníkovi, Odeslaná zákazníkovi], Hotová, Zrušená. Tužkou jde nastavit
kterýkoli, automaticky (odeslaná nabídka, objednávka) se stav posouvá jen
dopředu (`posunStavu`).

**Lhůta uchování** (`smazat_po`): přijetí + `uchovani_mesicu` e-shopu (výchozí 12).
Odeslaná nabídka ji posune na dnes + lhůta, nikdy nezkrátí; objednávka ji
vynuluje (údaje se pak drží s objednávkou). Záložka Ke smazání ukazuje poptávky
po lhůtě; mazání je ve v1 ruční.

**Nabídka e-mailem** (`src/nabidky-odeslani.js`, náhled a odeslání na detailu
vydané nabídky): řádky s cenou s DPH v celých Kč (jako objednávky, součet pak
sedí), doprava jako řádek se SKU `DOPRAVA`, platnost a úvodní text; pevné texty
CZ/EN podle jazyka nabídky. Předmět nese číslo nabídky i poptávky („Nabídka
Q26-0001 k poptávce POP26-0003 (Dílna Vlněnka)“), číslo nabídky je i v záhlaví.
E-mail odejde za e-shop poptávky s vyplněnou identitou (zákaznická pošta), jinak
za SEIL (poptávka bez e-shopu, e-shop bez identity jako Isvana před spuštěním);
kdo je odesílatel, ukazuje detail i náhled. Skrytá kopie jde do schránky, kam
chodí odpovědi. Postup: pod zámkem poptávky a jejích nabídek (`zamkniNabidky`)
překážky a zábor `odesila_od`, e-mail mimo transakci, pak pod zámkem dokončení.
Stav se přepíná podmíněně: když nabídka mezitím skončila, zapíše se jen, že
e-mail odešel po uzavření. Jinak Odeslaná se snímkem obsahu v historii, poptávka
Nabídka odeslaná (jen dopředu) a delší lhůta uchování. Selhání e-mailu zábor
uvolní a důvod zapíše do historie. Druhé odeslání do minuty, zábor jiného
procesu a souběžný dvojklik zastaví.

**Zakázka na míru** (`jeNaMiru()` v `src/na-miru.js`): e-shop poptávky má
výrobní kroky a k tomu má poptávka vybranou pletařku, nebo nabídka řádek
`PRACE`. Do schválení se to počítá vždy z toho, co platí teď
(`zakazkaNabidky()` v `src/nabidky.js`), schválení to zapíše do
`nabidky.na_miru` a dál rozhoduje jen tenhle sloupec. Nabídky jen se zbožím
a ostatní e-shopy nic z toho nemají:

- *Termín dodání* (`dodani_do`, pole „Dodáme nejpozději do“, nepovinné): každá
  nová nabídka ho dostane znovu, termín vybrané pletařky + 7 dnů
  (`REZERVA_DODANI_DNU`), nejdřív dnešek; bez vybrané je prázdný. Bez data náhled
  upozorní, že ze zákona platí 30 dnů od objednávky.
- *E-mail* pod platností řekne termín a že u kusu na míru nejde do 14 dnů
  odstoupit od smlouvy bez udání důvodu, s přílohou i to, která část podmínek pro
  kus platí.
- *Příloha* `obchodni-podminky.pdf` (`src/priloha-nabidky.js`, adresa PDF
  v `shop_poptavky.nabidka_priloha`, prázdná = bez přílohy): jen z webu e-shopu,
  i po přesměrování, nejvýš 10 s a 5 MB, v paměti procesu hodinu. Stahuje se před
  záborem a mimo transakci; pod zámkem se ověří, že je nabídka pořád na míru
  a adresa stejná. Když PDF stáhnout nejde, nabídka neodejde (překážka
  `priloha`, ukáže ji už náhled).
- *Snímek odeslání* nese navíc `na_miru`, `dodani_do` a otisk PDF. Jiný termín
  než v posledním odeslání je změna jako jiné řádky: jde do historie a schválení
  chce souhlas zákazníka. Snímek bez termínu (nabídka jen se zbožím, nebo
  odeslaná před migrací 112) se bere jako beze změny.
- *Výběr až po odeslání*: zákazník má nabídku na zboží, bez termínu a poučení.
  Nabídka, schválení i Co teď proto chtějí poslat ji znovu, po vrácení výběru
  upozorní na opak (`vetaNaMiru()`). Nic neblokují.
- *Schválení*: dobírka nejde (`dobirka-zakazka`), doručení je předvolené
  zákazníkovi a bez vybrané pletařky formulář varuje, že po zaplacení nebude mít
  kdo plést.
- *Texty*: příze jde pletařce, balík zákazníkovi je až hotový kus. Jinak proto
  mluví řádky Sklad a Balík a odznak Objednávka kompletní na detailu objednávky,
  bublina Sklad v seznamu a otázka u Přijmout nižší platbu. API e-shopu posílá
  `na_miru: true`.

**Zákazník schválil nabídku** (`src/nabidky-objednavka.js`, karta Rozhodnutí
zákazníka na detailu vydané nabídky): jediná objednávka e-shopu založená
v administraci. Schvaluje ten, kdo nabídku vidí (právo Vydané nabídky a rozsah
její poptávky), Přijaté objednávky nepotřebuje. S nimi vede na záložku Doklady
nové objednávky (`?tab=doklady&prevod=`), jinak zpět na nabídku s výsledkem. Jde, když nabídka je
Rozpracovaná nebo Odeslaná, neodesílá se, poptávka ještě nemá objednávku,
nabídka má řádek a e-shop má identitu e-mailů (jinak karta řekne proč).
Upozornění: nabídka neodešla, je po platnosti, nebo se od odeslání změnily
řádky či součet (u zakázky na míru i termín dodání); poslední případ chce
zaškrtnout „Zákazník souhlasí s aktuálními položkami a cenou“. Formulář na stránce je předvyplněný ze snímku zákazníka na
nabídce: fakturační údaje (jméno i příjmení povinné kvůli Zásilkovně), výdejní
místo Zásilkovny (ID a název povinné), platba převodem nebo dobírkou. Dobírka
nejde u nabídky bez řádku zboží (jen `PRACE` a `DOPRAVA`), balík by nebyl,
a u zakázky na míru, ta se platí jen předem.

*Doručení* (etapa 2b): jen u e-shopu s přepínačem Zakázky z nabídky
(`shop_poptavky.zakazky_z_nabidky`) volba Zákazníkovi / Pletařce. Pletařka je ta,
kterou obsluha vybrala v kartě Pletařky na poptávce (`poptavky_pletarky` ve
stavu `vybrana`); bez výběru volba nejde a formulář řekne proč. Jméno a telefon
z účtu e-shopu (jinak z kontaktu), e-mail z kontaktu, výdejní místo z evidence
pletařky; jméno, příjmení, telefon a výdejní místo jsou povinné. S právem
`crm.pletarky` je formulář ukáže a pro tuto zásilku dovolí upravit, bez něj ukáže
jen jméno a údaje doplní server z evidence (formulář se nebere). Pod zámkem se
znovu ověří přepínač, výběr, nesmazaný profil (`profil_smazan_at`) a e-shop
pletařky; stav Nespolupracuje vybranou zakázku nezastaví. S pletařkou jen
převod a každý řádek se SKU (zboží, nebo `PRACE`). Objednávka pak má
v `shipping_*` jméno a telefon pletařky bez adresy a v `pickup_point_*` její
výdejní místo; fakturace, e-mail a doklady zůstávají zákazníkovi. Nabídka drží
snímek (`doruceni`, `prijemce_*`, `prijemce_pletarka_id`), API e-shopu ho posílá
jako `prijemce`. Detail objednávky ukáže řádek Příjemce balíku, kdykoli se
doručovací jméno nebo telefon liší od fakturace. U zakázky na míru je předvolený
zákazník, jde k němu hotový kus.

V jedné transakci pod `zamkniNabidky`: číslo
z řady e-shopu, `shop_orders` (Přijata, Zásilkovna, poznámka „Z nabídky Q…
(poptávka POP…).“) a položky z řádků nabídky s kódem dodavatele z poslední
objednávky téhož e-shopu se stejným SKU, nabídka Schválená s `shop_order_id`,
ostatní otevřené nabídky poptávky Zrušené, poptávka `shop_order_id`, stav
Objednaná (jen dopředu) a `smazat_po` NULL. Po commitu CRM (kontakt z nabídky má
přednost) a u převodu zálohová faktura na celou částku s e-mailem v identitě
e-shopu (`issueProformaForOrder` s volbou `poslatVzdy` pod zámkem objednávky
`podZamkemObjednavky`); co se nepovede, jde do historie nabídky a do výsledku.
Nabídka bez e-shopu (SEIL) a nabídka neaktivního e-shopu se jen zaznamená
(„Zaznamenat schválení“): Schválená, sourozenci Zrušení, poptávka Objednaná bez
lhůty mazání, fakturu obsluha vystaví ručně. E-shop u objednávky z nabídky
nepošle potvrzení; sklad odepíše jen e-shop s přepínačem Zakázky z nabídky
(viz Odpis skladu níž).

*Práce pletařky* je řádek se SKU `PRACE` (tlačítko „Přidat práci pletařky“
v editoru řádků u e-shopu s výrobními kroky). Parser převede `prace`
a `doprava` na velká písmena. `PRACE` je v `PSEUDO_SKU` (`src/expedice.js`
i kopie v `src/marketing/kpi.js`): vychystávací seznam ji přeskočí a v Marketingu
nejde do tržeb za zboží ani marže, celkové tržby ji obsahují.

Kolik za ni má být v nabídce, počítá `src/prace-v-nabidce.js`: nejnižší je cena
vybrané pletařky s DPH (`ceil(cena × 1,21)`, když SEIL není plátce, bez ní),
doporučená navíc s přirážkou e-shopu (`prirazka_prace`). Cena i termín jsou ty,
které s pletařkou platí teď (`platnaDohoda()`). S doporučenou cenou se předvyplní
jen první nabídka k poptávce, ve které řádek `PRACE` není; další nabídka je kopie
a uložené ceny se samy nikdy nezmění. Otevřená nabídka, její náhled a schválení
varují, ale nic neblokují, když řádek práce chybí nebo nedá nejnižší cenu, když
nabídka pletařky skončí dřív než nabídka zákazníkovi, když by po platbě
v poslední den platnosti pletařka nestihla termín (příze 10 dnů, pletení 7 dnů)
a když slibujeme dodání dřív než 7 dnů po jejím termínu.
Částky vidí jen ten, kdo má Přijaté poptávky. Karta Pletařky na poptávce varuje
u vybrané i u těch, které nabídly, že jejich cenu schválená nabídka nepokryje
nebo v ní řádek práce chybí a že jejich termín + 7 dnů přesáhne den, který jsme
slíbili zákazníkovi (`vetyKPletarkam()` v `src/nabidky.js`). Slíbený den je ten
z posledního odeslaného e-mailu, u schválené zakázky na míru ten v nabídce.

**Konečná faktura hned po zaplacení zálohovky** (`src/nabidky-po-zaplaceni.js`,
`vystavFakturuPoZaplaceni` v `src/vyrizeni-objednavky.js`; rozhodnutí majitele
kvůli 15denní lhůtě daňového dokladu při dlouhé výrobě): jen objednávky, na které
ukazuje schválená nabídka (`nabidky.shop_order_id`). Ostatní objednávky e-shopů
fakturuje dál vyřízení. Vstup `zpracujZaplaceneNabidky` vybere schválené nabídky
bez `zaplaceno_at`, jejichž poslední zálohovka je Zaplacena, a u každé pod zámkem
objednávky (`podZamkemObjednavky`, týž jako vyřízení a ruční „Vystavit fakturu“)
vše ověří znovu:

- objednávka je stornovaná: faktura nevznikne, obsluha dostane push (platbu
  vrátit, nebo objednávku obnovit; obnovenou vezme další běh);
- platná vydaná faktura už existuje (vystavil ji člověk): jen `zaplaceno_at`
  a událost. Stornovaná faktura se nepočítá;
- příchozí pohyby spárované k zálohovce v její měně (`pokrytiZalohove`) pokryjí
  částku s rozdílem nejvýš 1 Kč, nebo zálohovka nemá žádný spárovaný pohyb
  (ruční stav Zaplacena = rozhodnutí obsluhy; omylem spárovaný odchozí pohyb se
  počítá jako pohyb s nulovým příspěvkem): `generateInvoiceForOrder` se zálohovkou,
  DUZP i den úhrady = `paid_date` zálohovky, `zaplaceno_at` v téže transakci;
- jinak nic: do historie nabídky jde, kolik přišlo a kolik chybí, a obsluha
  dostane push. Doplatek spárovaný později fakturu dokončí, „Přijmout nižší
  platbu a vystavit fakturu“ (`POST /ucetnictvi/vydane-nabidky/:id/prijmout-nizsi`,
  právo Vydané faktury) ji vystaví hned.

E-mail s fakturou jde až po commitu (`odesliFakturuZakaznikovi` s předmětem
„Děkujeme za platbu objednávky #…“ a úvodem o přijaté platbě) a zapíše se do
`invoice_emails` jako každé odeslání faktury, i to z vyřízení. `zaplaceno_at` se
nastaví jednou a nemaže: smazaná automatická faktura sama znovu nevznikne,
novou vystaví člověk. Spouští se vždy po commitu párování, nikdy v jeho
transakci: konec každého `stahniZFio` pro všechny objednávky (záchranná síť
i pro zálohovku zaplacenou skriptem CSV), webhook banky, ruční spárování a ruční
stav Zaplacena (formulář stavu u takové zálohovky předem řekne, že datum úhrady
bude datem plnění faktury). Chyba párování nezastaví: důvod jde do historie
nabídky, jen když se změnil text, a obsluha dostane jeden push na objednávku
a druh potíže (`notification_log`, `nabidka_po_zaplaceni`). Selže-li jen e-mail,
faktura zůstane a jde poslat z detailu.

**Odpis skladu po zaplacení** (`vyzadejOdpisSkladu` v `src/nabidky-po-zaplaceni.js`,
rozhodnutí majitele ze 7. 12. 2026): po faktuře `zpracujZaplaceneNabidky` požádá
web e-shopu o odpis (`pozadejEshopOOdpisSkladu` v `src/expedice.js`, `POST
${url}/api/orders/odepsat-sklad` s `x-webhook-secret`, číslem objednávky a
e-mailem zákazníka jako `podat-balik`). Jen schválená nabídka u e-shopu se
zapnutým přepínačem, bez `sklad_vyzadan_at`, nestornovaná objednávka se
`zaplaceno_at` (převod) nebo dobírka a s řádkem se SKU zboží. U dobírky se odpis
žádá hned po schválení. Web odepíše zboží jako u své objednávky a pošle
„Objednat u dodavatele“, každou objednávku jen jednou. Úspěch zapíše
`sklad_vyzadan_at` a událost; chyba jde do historie (jen při změně textu),
obsluha dostane jeden push („…: odpis skladu“) a další běh (Fio, nejpozději do
10 minut) to zkusí znovu.

**Zrušené párování** (`POST /ucetnictvi/banka/:id/zrusit-parovani`) u zálohovky
objednávky (rozhodnutí majitele 16. 12. 2026, dřív jen u objednávky z nabídky):
když k zálohovce nezůstal spárovaný žádný pohyb a objednávka ještě nemá konečnou
fakturu (vydanou, ne stornovanou), `poZruseniParovani` ji pod zámkem objednávky
vrátí na Nezaplacena (bez dne úhrady a odkazu na pohyb). Zaplacená zálohovka bez
pohybu by jinak platila jako ruční úhrada celé částky: automat po zaplacení by
podal balík, expedice poslala objednávku do skladu a u nabídky by vznikla faktura
bez peněz. U objednávky ze schválené nabídky platí navíc dál `zaplaceno_at`
(s ním zálohovka zůstává) a vrácení se zapíše do historie nabídky. Zálohovky bez
objednávky (B2B) a ostatní doklady zrušení párování nemění jako dřív; vystavenou
fakturu nevrací (na to je dobropis). Pohyb si zapamatuje, kdo párování zrušil
(`matched_by` bez dokladu), a dodatečné párování po stažení z Fio ho už samo
nespáruje (jinak by zálohovku podle VS do 10 minut zase zaplatilo); spárovat ho
jde jen ručně a okno Zrušit párování to řekne (v Bance i na detailu přijaté,
vydané a zálohové faktury, odkud se zrušení vrátí na detail). Zpětná
likvidace ho nabídne jen nezaškrtnutý s varováním.

Na to navazuje:

- **Expedice** pošle převod z nabídky do skladu až se `zaplaceno_at`
  (`podminka` v `src/expedice.js`), nedoplacenou objednávku sloupec Sklad
  ukáže jako nezaplacenou. Marketing ji za zaplacenou počítá dál, peníze přišly.
  U e-shopu bez skladu (Dílna) je zaplacená objednávka K objednání
  u dodavatele, ne Čeká na sklad (*Stav skladu po objednání* v sekci Nákup).
  Objednávka z nabídky bez řádku zboží (jen `PRACE` a `DOPRAVA`) do skladu
  nejde vůbec, Vyřízenou ji označí obsluha, zakázku na míru vyřídí sledování
  zásilek (níž). Seznam i detail objednávky to ve sloupci Sklad řeknou („Bez
  zboží“, ne „Nezaplaceno“); podmínku sdílí expedice i sloupec `bez_zbozi`
  (`bezZboziSql` v `src/expedice.js`).
- **Sledování zásilek** (`src/sledovani-zasilek.js`) jinak objednávku
  s vydanou fakturou vynechá (bere ji jako zásah člověka). Objednávku z nabídky
  sleduje i s fakturou: když Zásilkovna balík od skladu převezme, vyřízení
  fakturu najde a jen přepne stav, druhou nevystaví a e-mail nepošle.
  U zakázky na míru podává balík s hotovým kusem pletařka a sledování ho hlídá
  až do doručení, nejvýš jednou za hodinu a 60 dnů. Objednávku vyřídí samo,
  jakmile dopravce balík převezme a poptávka je Odeslaná zákazníkovi nebo
  Hotová (`najdiZakazkyKVyrizeni`). S vydanou fakturou jen přepne stav a nic
  neposílá, bez ní (dobírka) ji vystaví a pošle zákazníkovi jako u běžné
  objednávky. Balík, který odešel dřív než kus, ji nevyřídí, ani stornovanou,
  ani tu, kterou automat vyřídil a člověk ji vrátil. Když se vyřízení nepovede,
  důvod je na detailu objednávky, přijde upozornění a zkusí se znovu do hodiny,
  i když balík mezitím dorazil.
- **Detail objednávky** u objednávky z nabídky říká, že faktura vzniká po
  zaplacení zálohovky, ne po vyřízení.
- **Připomínka platby** k zálohovce z nabídky píše „Jakmile platba dorazí,
  pustíme se do vaší zakázky.“ místo věty o přípravě k odeslání.

**Navázané doklady** (`src/navazane-doklady.js`,
`views/includes/navazane-doklady.ejs`): karta s řetězem Přijatá poptávka →
Vydané nabídky → Přijatá objednávka → Zálohová faktura → Vydaná faktura na
detailu poptávky, nabídky, objednávky a zálohovky či faktury. Řetěz se skládá
z cizích klíčů (`nabidky.poptavka_id`, `nabidky.shop_order_id`, u objednávky
postaru `poptavky.shop_order_id`, `accounting_invoices.order_id`) a je stejný
z kteréhokoli článku; doklad stránky je zvýrazněný. Na objednávce a faktuře se
dotaz pustí jen u objednávky, na kterou ukazuje nabídka nebo poptávka; běžná
objednávka z webu kartu nemá a faktura si nechá odkaz „Z objednávky“. Chyba
kartu jen skryje (log). Bez práva na druh dokladu (Přijaté poptávky a Vydané
nabídky navíc jen v rozsahu poptávky, Přijaté objednávky, Vydané faktury) jen
druh a stav, bez čísla, data, částky a odkazu. Za posledním dokladem je další
krok s důvodem, proč ještě nejde (`DUVODY_KROKU`), a tlačítko jen pro toho, kdo
má právo cílové routy: Vytvořit nabídku (Přijaté poptávky i Vydané nabídky;
mimo poptávku, tam je v hlavičce karty), Zákazník schválil… (skok na rozhodnutí), Vystavit zálohovou fakturu
(`POST /ucetnictvi/vydane-nabidky/:id/zalohova`, když u převodu chybí; pod
zámkem objednávky, s e-mailem zákazníkovi) a Přijmout nižší platbu (navíc
Vydané faktury, důvod z historie nabídky jen s právem na nabídku). Ruční
„Vystavit fakturu“ karta nenabízí. Stornovaná vydaná faktura se v řetězu
ukáže, ale další krok pak chce novou fakturu.

**Přílohy**: kategorie Předloha, Podklad, Ostatní, soubory s náhodnou částí jména;
otevírají se jen přes `/doklady/priloha/:id`, a to s právem `ucetnictvi.poptavky`
(jinak 403, i pro správce bez toho práva). Z API se ukládají
beze změny (typ podle prvních bajtů: JPEG, PNG, WebP, PDF), ručně nahrané se
zmenšují jako doklady. Fotky hotového kusu od pletařky (kategorie `hotovy-kus`
a `hotovy-stitek`) mezi přílohami nejsou, ukazuje je karta Pletařky u zakázky
a obecné nahrání ani smazání příloh je nepustí. Když pletařka zruší registraci,
zůstanou na kartě Přílohy pod nadpisem „Hotový kus (pletařka zrušila registraci)“.

**Práva**: položka `ucetnictvi.poptavky`, v matici Přístupů řádek Přijaté
poptávky (migrace 058 ji dala těm, kdo měli uložené Přijaté objednávky; bez
uloženého záznamu platí jako ostatní položky). Kdo má z Účetnictví jen Přijaté
poptávky, nevidí na domovské stránce Finance. Záložka Přijaté poptávky
u kontaktu a firmy v CRM a skupina Přijaté poptávky v hledání jsou jen s tímto
právem. Do logu jdou jen identifikátory, nikdy jméno ani e-mail.

**Kdo poptávky vyřizuje a kdo je vidí** (migrace 061, rozhodnutí majitele
5. 12. 2026): poptávku vyřizuje člověk z týmu přiřazený k systému (e-shopu nebo
webu), ze kterého přišla, jeden na systém: Nastavení → Eshopy → detail →
Poptávky, pole „Kdo poptávky vyřizuje“ (`shop_poptavky.vyrizuje`). Nová poptávka
systému ho dostane rovnou jako Vyřizuje (API, veřejný formulář i ruční
zápis). Vybrat jde jen aktivního člověka s právem Přijaté poptávky;
kdo je neaktivní nebo právo ztratil, platí jako nikdo a výběr to u něj napíše.
Ručně zapsanou poptávku do SEIL dostane jako Vyřizuje autor, který nevidí
všechny systémy (jinak by ji po uložení neviděl); kdo vidí všechny systémy, ji
nechá nepřiřazenou. Nepřiřazenou poptávku systému převezme jeho člověk, až ho
systém dostane; poptávka SEIL nemá systém ani člověka a zůstane nepřiřazená,
dokud někdo na detailu nevyplní Vyřizuje.

S právem Přijaté poptávky vidí každý jen poptávky svých systémů a ty, které vyřizuje
(`rozsahPoptavek` v `src/poptavky.js`, alias `p`): seznam s dlaždicemi a typy,
detail a každá akce s `:id` (mimo rozsah 404 „Poptávka nenalezena“ z hooku
pluginu), hledání, záložka Přijaté poptávky v CRM, přílohy (`/doklady/priloha/:id`,
také 404; bez práva Přijaté poptávky 403) a karta Navázané doklady (poptávku mimo rozsah ukáže jen
druhem a stavem). Ručně zapsat nebo přesunout
poptávku jde jen do svého systému nebo do SEIL. Kdo poptávku předá jinému nebo
ji přesune mimo svůj rozsah, vrátí se po uložení na seznam s vysvětlením.

Všechny poptávky vidí jen ten, kdo má podprávo `ucetnictvi.poptavky-vse`
(v matici řádek „Všechny systémy“ pod Přijatými poptávkami; jen správci, bez uloženého
záznamu neplatí; migrace 061 ho dala aktivním správcům s Přijatými poptávkami, komu
nepatří, tomu ho majitel odškrtne). Poptávky systému bez člověka a poptávky bez
e-shopu, které nikdo nevyřizuje, vidí jen on, proto ho musí mít aspoň jeden
člověk. Mezi správci je to pořádková volba, ne závora: Přístupy i Nastavení
spravuje každý správce, takže si ho (jako Mzdy) může zaškrtnout sám.

Výměna člověka v nastavení (`prevedPoptavkySystemu`, v transakci uložení pod
výhradním advisory zámkem systému `ZAMEK_SYSTEMU_POPTAVEK`; založení poptávky
drží týž zámek sdíleně, takže se s výměnou nemine ani při prvním uložení
záložky, kdy řádek `shop_poptavky` ještě není) převede na nového jeho poptávky
systému i ty, které nikdo nevyřizuje, včetně uzavřených (původní k nim ztratí
přístup); poptávky přidělené někomu třetímu nechá. Bez nového člověka je
uvolní. Uložení poptávky tužkou zapíše Vyřizuje, jen když na výběr uživatel
sáhl (adresa formuláře nese, kdo vyřizoval při vykreslení: `?pred_vyrizuje=`
s `public_id`, prázdné = nikdo; formulář bez ní se porovná s uloženým), a zapisuje
pod zámkem řádku: výběr, na který nikdo nesáhl, tak nevrátí převod, který mezitím
udělalo nastavení, ani když přišel mezi kontrolou při Uložit a odesláním. Každá
změna vyřizujícího, u poptávky i převodem, je v historii (druh `vyrizuje`) od
hodnoty, kterou zápis skutečně přepsal.

Push „Nová poptávka“ (`pushNovaPoptavka` → `sendPushOpravnenym` s výběrem
příjemců) dostane člověk systému se zapnutou volbou v profilu; když systém
nikoho nemá (nebo je jeho člověk neaktivní či bez práva Přijaté poptávky) a u poptávky
bez e-shopu ti, kdo vidí všechny systémy. Za vypnutou
volbu nebo chybějící zařízení člověka systému ho jednatel nedostane. Autor ručně
zapsané poptávky push nedostane.

**Nastavení po e-shopech** (detail e-shopu, záložka Poptávky, tabulka
`shop_poptavky`): kdo poptávky vyřizuje (viz výš; po výměně hláška s počtem
převedených), výrobní kroky (jejich vypnutí vypne i registraci, slevu
a poptávky pletařek a schová odměny, které čekají na schválení), automatické
rozesílání pletařkám (`pletarky_automaticky`, jen s výrobními kroky, bez nich se
ukládá vypnuté; níž), odkaz do účtu pletařky
(`pletarky_odkaz`, jen s výrobními kroky: https:// adresa stránky na webu
e-shopu, na www nezáleží, bez hesla, dotazu a kotvy; prázdný = e-maily
pletařkám bez tlačítka do účtu), přirážka k práci pletařky v procentech (0 až
500, doporučená cena v nabídce zákazníkovi), zakázek bez IČO za 12 měsíců (0 až
50, jen varuje; stejné číslo je v podmínkách a na webu), odkaz na podmínky
spolupráce (prázdný = závazná potvrzení neodcházejí), příloha nabídky v PDF
a jestli má podací štítek chodit pletařce e-mailem. Obě adresy mají stejná
pravidla jako odkaz do účtu a pole, které ve formuláři chybí (bez výrobních
kroků, stránka otevřená přes nasazení), nechá uložené. Dál lhůta uchování
v měsících, veřejný formulář (zapnutý, klíč,
povolené domény se schématem, e-mail pro upozornění). Klíč se generuje
samostatným tlačítkem; zapnout formulář jde jen s klíčem, doménou a e-mailem.
E-shop bez řádku má výchozí hodnoty.

### Rozeslání pletařkám (`src/pletarky-rozeslani.js`, `src/pletarky-zakazky.js`)

Druhá etapa pletařek (migrace 066, rozhodnutí majitele 6. 12. 2026): poptávka
e-shopu s výrobními kroky (Dílna) se rozešle pletařkám z CRM → Pletařky, každé
vlastním e-mailem se zadáním. Pletařka odpoví cenou za práci a termínem, nebo
odmítne, a obsluha jednu vybere. Oslovení je řádek `poptavky_pletarky` (jedna
pletařka a poptávka), příznaky rozeslání drží `poptavky_rozeslani`
([databaze.md](databaze.md)). Zadání a e-maily skládá `src/pletarky-zadani.js`.

**Kdy.** Automaticky jen poptávka z API e-shopu, u které byl při přijetí
zapnutý přepínač „Automaticky rozesílat poptávky pletařkám“ (Nastavení →
Eshopy → detail → Poptávky, `shop_poptavky.pletarky_automaticky`, výchozí
vypnutý). Přijatá od 8:00 do 19:59 pražského času odejde hned po odpovědi
e-shopu, jinak ji ráno vezme plánovač (každých 5 minut, první tik 2 minuty po
startu). Plánovač bere jen poptávky přijaté za posledních 7 dní, ne hotové ani
zrušené a bez vybrané pletařky; vypnutý přepínač zastaví i ty, které na
automatiku teprve čekají. Ostatní (převzaté z Airtable, ručně zapsané, starší,
s vypnutou automatikou) a pletařky registrované později obslouží tlačítko
**Rozeslat pletařkám** na kartě: kdykoli, jen těm, které poptávku ještě
nedostaly, na pozadí (výsledek ukáže karta po obnovení). Poptávku zrušenou
nebo hotovou bez výběru a vrácenou do práce tlačítko (a jen tlačítko, ne
automatika) pošle i pletařkám, jejichž oslovení je zrušené, a když nikdo není
vybraný, i nevybrané: řádek oslovení zůstane se stejným id, vrátí se na Odesláno
a odpověď, rozhodnutí i všechno, co k zakázce patřilo, se vynuluje. Znovu nic
nedostane pletařka, která odmítla, ani ta se závazným potvrzením nebo po výměně:
nové zadání by přepsalo smlouvu, zakázka se jí vrací (níž, Vrácení a výměna).
Ani ta, která kus už předala nebo má odměnu: o obojí by přišla, na další kus
patří nová poptávka.
Neodešlo má Poslat znovu. Potvrzení tlačítka to řekne („… byla jim zrušena nebo
jsme ji zadali jinde“) a historie rozeslání uvede počet znovu oslovených.

**Komu.** Pletařka e-shopu poptávky ve stavu Spolupracuje, s potvrzenou
adresou (`email_overen_at`), před lhůtou `smazat_po`, bez záznamu po odvolání
souhlasu, s aktivním registrovaným účtem, která tuto poptávku ještě nedostala
(tlačítko navíc i ta se zrušeným nebo nevybraným oslovením, viz Kdy).
Když nikdo nesplňuje, historie řekne „Žádná pletařka ke spolupráci“ a poptávka
platí jako rozeslaná (automatika ji už nezkouší).

**Jak.** Každá pletařka je krátká transakce: zámek řádku poptávky (`FOR NO KEY
UPDATE`; týmž zámkem se řadí výběr, odpovědi, zrušení i Poslat znovu, uložení
záznamu bere `FOR UPDATE`), zámek profilu pletařky (`FOR SHARE`), nová
kontrola podmínek, e-mail a řádek oslovení Odesláno nebo Neodešlo, commit. Dva
kontejnery při nasazení tak nepošlou e-mail dvakrát. E-maily jdou po jednom
s odstupem 0,6 s. Kdo na konci průchodu překlopí `rozeslano_at`, zapíše
událost „Rozesláno N pletařkám“ (s počtem neodeslaných). Neodeslaný e-mail
zůstane na kartě jako Neodešlo s důvodem (bez adres) a obsluha dostane push;
znovu ho pošle tlačítko Poslat znovu. Push (i o odpovědi pletařky, jen číslo
poptávky) jde s předvolbou „Nová poptávka“ tomu, kdo poptávku vyřizuje, jinak
člověku systému, jinak těm, kdo vidí všechny systémy.

**E-mail pletařce** odchází jen za značku e-shopu (identita e-mailů z Nastavení
→ Eshopy, odesílatel nikdy z @seil.cz, odpovědi do schránky obchodu), bez
skryté kopie a na jedinou adresu. Neúplná identita nebo chybějící adresa pro
odpovědi rozesílání, výběr i Poslat znovu zastaví; karta řekne, co chybí,
historie a push jednou. Předmět „Nová zakázka k upletení: <co uplést>
(POP…)“, nikdy název poptávky (nese jméno zákazníka). Pletařka dostane jen
zadání podle bílého seznamu: číslo, co uplést, velikost a míry, přízi, zboží
(jen názvy a počty), termín a poznámku zákazníka. Z volných textů zmizí
e-maily, telefony v běžných zápisech a částky; jméno (celé i jednotlivá
slova), firma, IČO, e-mail a telefon zákazníka se nahradí „…“, jen když jsou
napsané jako v poptávce (bez ohledu na velikost písmen a diakritiku). Jméno
v jiném pádě („Novákové“) se nepozná: automatika takovou poznámku pošle, při
ručním rozeslání ji má zachytit obsluha (upravit jde jen poznámka ručně
zapsané poptávky). **Nikdy** nedostane pole jméno, e-mail, telefon, firmu ani
IČO zákazníka, název poptávky, poznámku obsluhy, historii ani ceny. Odpovídá
na e-mail cenou za práci a termínem (obsluha odpověď zapíše na kartě), nebo
v účtu e-shopu (API v [api.md](api.md)); s vyplněným odkazem do účtu na to má
e-mail tlačítko a s odkazem na podmínky spolupráce i to, do kdy nabídka platí
a jak podmínky odsouhlasit.

**Předloha** jsou přílohy poptávky s kategorií Předloha (Podklad ani Ostatní
nikdy): jen obrázky JPEG, PNG a WebP, vždy přeuložené (sharp, bez metadat)
pod jménem `predloha-<n>.<ext>`. U poptávky odeslané podle nových zásad
(příznak `predlohaPletarkam` z e-shopu) ji dostanou všechny oslovené s e-mailem
se zadáním, u ostatních až vybraná pletařka. PDF a jiné typy, nečitelný
obrázek nebo příloha nad limit e-mailu se automaticky nepošlou a karta
u pletařky ukáže „předlohu pošlete ručně“.

**Karta Pletařky** na detailu (jen e-shop s výrobními kroky, pod Navázanými
doklady, bez režimu úprav: každá akce je samostatný formulář, POST
a návrat na `#pletarky` s hláškou v kartě). Co obsluha napsala, neúspěch
nezahodí: detail se vykreslí rovnou z POST se stavem 422, formulář zůstane
otevřený s hláškou a se vším, co v něm bylo. Když už ho nabídnout nejde (na
dotaz mezitím odpověděl kolega, poptávka se uzavřela, pletařka zrušila
registraci), je nahoře v kartě text jen ke čtení a proč. Odchod ze stránky
s rozepsaným textem se zeptá.

- **zakázka vybrané pletařky** úplně nahoře, data počítá `zakazkaNaKarte()`
  v `src/pletarky-karta.js` a kreslí `views/includes/pletarky-zakazka.ejs`:
  jméno, cena a termín, které platí teď (`platnaDohoda()`), pruh kroků
  Rezervace, Závazně potvrzeno, Příze, Upleteno, Balík, Doručeno
  (`postupZakazky()`) a rámeček **Co teď**: jedna věta z `dalsiKrok()` a nejvýš
  dvě tlačítka. První udělá, co je na řadě. Druhé (`druheTlacitko()`) je vedle
  něj jen u kontroly fotek (Vrátit k doplnění…), u příze, která ještě neodešla
  (Štítek na výrobek), a tam, kde dny předání a převzetí nezapíše dopravce (Kus
  předán a převzat dne…). Když krok spěchá, je táž věta i hned pod záhlavím
  stránky jako odkaz na kartu. Když to, co krok chce, zatím nejde (potvrzení bez
  souhlasu, prodloužení nabídky, jejíž termín už uběhl), rámeček řekne, co udělat
  nejdřív, a nabídne to;
- pod rámečkem **Balík zákazníkovi** a **Hotový kus** (níž, Hotový kus a balík
  zákazníkovi) a všechno ostatní sbalené v **Dalších možnostech**. Je tam jen to,
  co v tu chvíli projde, a nic, co už je v rámečku nebo u balíku: Poslat
  zákazníkovi, Zapsat upleteno…, Příze dorazila dne…, Vrátit k doplnění…, Kus
  předán a převzat dne…, Vrátit výběr…, nebo Vyměnit pletařku… (nikdy obojí),
  Zapsat jinou cenu nebo termín…, Nabídka platí dál, Poslat závazné potvrzení…
  (předvyplněná příze a den, kdy k ní dorazí; u těsného termínu políčko, že ho
  pletařka potvrdila, u dobírky že o ní obsluha ví), Poslat závazné potvrzení
  znovu a Poslat číslo znovu. Zaplacená zakázka na míru bez vybrané má rámeček
  a balík taky. Zpráva, platnost nabídky, podmínky, živnost a časy jsou pod nimi.
  Zakázku zaplacenou bez potvrzení připomene i pole Stav v úpravách záznamu
  a tlačítko Příze odeslaná, nic ale nezakážou;
- u **hotové a zrušené poptávky** mluví rámeček jen o objednávce, která po ní
  zůstala otevřená (`krokUzavrene()`): u zrušené, že pořád platí a je potřeba ji
  stornovat (zaplacenou i s vrácením peněz), a když je vyřízená nebo doručená, ať
  se podívá, jestli kus nemá zákazník; u hotové, že ještě není vyřízená, čeká na
  platbu, nebo se její balík vrací.
  Tlačítko Otevřít objednávku ji jen otevře. V seznamu má taková poptávka značku,
  upozornění nepřijde;
- dotazy pletařek, které čekají na odpověď, pod zakázkou (níž, Dotazy
  pletařek); jejich počet je i pod záhlavím stránky;
- stav rozeslání: kdy a kolika, kolika e-mail neodešel, čekání na automatiku
  (nebo proč nečeká), neúplná identita e-shopu s odkazem do nastavení, co bude
  s předlohou;
- ostatní oslovené pletařky: jméno (odkaz do CRM jen s právem `crm.pletarky`, po
  zrušení registrace „pletařka zrušila registraci“), stav, cena za práci,
  termín, zpráva, příznak předlohy, důvod neodeslání a časy. U té, která
  nabídla, i do kdy nabídka platí (prošlá jantarově), výzva domluvit nový
  termín, když už uběhl, jestli odsouhlasila podmínky a živnost: s IČO podle
  ARES (doplní ji skript, i s neshodou plátce DPH), bez IČO kolikátá zakázka
  za 12 měsíců by to byla. U té, která už zakázku nemá, i sbalené fotky kusu,
  které stihla poslat, a když kus předala nebo dostala číslo zásilky, i kdy ho
  předala a kdy ho zákazník převzal;
- **Zapsat odpověď** za pletařku v `<details>` na řádku (ne modal ani režim
  úprav): zájem s cenou za práci (celé Kč 1–100 000) a termínem, do kdy kus předá
  dopravci (ne v minulosti, nejvýš 12 měsíců dopředu), nebo nezájem, a zpráva do
  2000 znaků. Kdy odpověděla a do kdy nabídka platí, jde vyplnit taky, prázdné
  znamená dnes a 30 dnů od odpovědi. Uložení beze změny ani oprava samotné zprávy
  u platné nabídky den odpovědi a platnost neposunou.
  Zpráva není poznámka pro obsluhu, pletařka ji uvidí ve svém účtu.
  Zapíše se i kdo ji zapsal; změna názoru jde, dokud nikdo není vybraný;
- **Vybrat** jen u té, která nabídla cenu a termín; u té, která neodpověděla, je
  místo něj „Vybrat jde až po zapsání ceny a termínu.“ Potvrzení uvede cenu
  a termín, upozorní, když poptávka nemá předlohu nebo ji nejde poslat celou,
  a řekne, co bude potom: jestli ještě půjde výběr vrátit, nebo jen pletařku
  vyměnit, a jestli jí hned odejde závazné potvrzení. Výběr
  i odpověď za pletařku nesou čas odpovědi, kterou karta ukazovala
  (`videna_odpoved`): když ji pletařka mezitím v účtu změnila, nic se nezapíše
  a karta ukáže, co platí teď;
- **Nabídka platí dál** u prošlé nabídky, když to pletařka sama potvrdila;
- u zrušené **Vrátit zakázku téže pletařce** (dokud ji nemá jiná) a „Čeká se na
  vrácení příze“, u hotového kusu „Čeká se na kus a zbytek příze“, s tlačítkem
  **Příze je zpátky**;
- **Ukázky prací (N)** u pletařky, která čeká na výběr, jen s právem
  `crm.pletarky`: v `<details>` nejvýš 12 náhledů (práce z účtu od nejnovější
  s názvem, potom ukázky práce) a odkaz na její kartu. Počítají se jen
  obrázky, které jsou na disku, bez nich se nekreslí (`ukazkyPletarek`);
- **Poslat znovu** u Neodešlo
  a **Rozeslat pletařkám** s počtem neoslovených (i zrušených a nevybraných)
  v potvrzení;
  potvrzení připomene, že jméno zákazníka v jiném tvaru čištění nepozná
  a poznámku má obsluha nejdřív zkontrolovat. Bez nich karta řekne proč.
  Předloha, kterou automaticky poslat nejde, má větu se správným tvarem
  („1 z 2 souborů … nepůjde, pošlete ho ručně“) a soubor, který chybí na
  disku, vlastní větu („… chybí na disku, nahrajte ho znovu“).

Po výběru karta nabízí jen zakázku vybrané a její dotazy, u hotové nebo zrušené
poptávky jen zápis, že je příze zpátky a kdy pletařka kus předala a zákazník
převzal.
Pletařce, která už nespolupracuje nebo zrušila registraci, nenabídne odpověď,
výběr ani Poslat znovu (u jména „už nespolupracuje“) a routy odpovědi a výběru
ji odmítnou hláškou: přechod na Nespolupracuje jí otevřená oslovení uzavřel a změna
odmítnutí na zájem by jí jinak otevřela cestu k zakázce. Jádro stav pletařky
ověří ještě jednou až pod zámkem řádku oslovení (i u odpovědi z API e-shopu)
a přechod na Nespolupracuje zamyká i odmítnutá oslovení: odpověď, která se
s ním potká, buď skončí hláškou (API 409), nebo ji přechod hned uzavře.
Routy jsou pod
`/ucetnictvi/poptavky/:id/pletarky/…` a `…/otazky/…`, takže platí strážce matice (právo
`ucetnictvi.poptavky`, jinak 403) i viditelnost poptávky (mimo rozsah 404);
oslovení jiné poptávky je také 404.

**Výběr** (`vybratPletarku`): vybrat jde jen pletařku, která nabídla cenu
a termín (Nabídla), jinak karta řekne „Nejdřív zapište její cenu a termín.“ Pod
zámkem poptávky se její oslovení změní na Vybraná (nejvýš jedna na poptávku),
ostatní otevřená na Nevybraná; odmítnutá a neodeslaná zůstanou. Zhotovitel
poptávky dostane jméno vybrané pletařky: formulář záznamu ho pak ukazuje jen ke
čtení (s právem s odkazem do CRM) a uložení ho nečte. K oslovení se uloží
i živnost, jakou v tu chvíli ukázal ARES (`zivnost`, pletařka bez IČO ji nemá
a výpadek registru výběr nezdrží), a schválená nabídka zákazníkovi je od té
chvíle na míru. Neplatí to, když její objednávka už má číslo zásilky: v tom
balíku hotový kus není. Pletařce, která odsouhlasila podmínky, se posune lhůta
smazání profilu.

Po commitu vybraná dostane „Zakázka je vaše“, s vyplněným odkazem do účtu
„Vybrali jsme vás“ (zakázku jí držíme, závazná je až po zaplacení), obojí se
společnými upřesněními a s předlohou, pokud ji ještě nemá celou. S odkazem na
podmínky v něm je i to, jestli zákazník už zaplatil, do kdy její nabídka platí,
že závazné potvrzení teprve přijde a jestli chybí souhlas. Odejde vždycky a jako
první, i když je zaplaceno: zadání a předlohu závazné potvrzení nenese. Nevybrané
dostanou „Zakázku jsme zadali jinde“; co neodešlo, je v historii a hlášce. Stav
poptávky se nemění.

**Vrácení a výměna** (`src/pletarky-vraceni.js`). Nikdy nejde obojí najednou,
co zrovna jde, řekne `moznostiVyberu()`:

| | Vrátit výběr (`vratitVyber`) | Vyměnit pletařku (`vymenitPletarku`) |
|---|---|---|
| Kdy | na výběru ještě nic nestojí: objednávka, schválená nabídka, stav Příze odeslaná a dál, štítek Zásilkovny, závazné potvrzení, předaný kus ani odměna | některé z toho už je, a hotový kus ještě nejede k zákazníkovi (číslo zásilky, předání dopravci) |
| Důvod | vybraná omylem, nebo nabídku vzala zpět | zakázku vrátila, neozývá se, dohoda, naše chyba; bez závazného potvrzení i že nabídku vzala zpět |
| Původní oslovení | omyl: zpátky na Nabídla; vzala zpět: Odmítla bez ceny a termínu | Zrušeno s důvodem (`duvod_zruseni`), závazné potvrzení i domluvené změny u něj zůstanou |
| Poptávka | beze změny | z Příze odeslaná nebo Poslat zákazníkovi zpátky na Objednaná |
| E-mail původní | omyl: omluva; vzala zpět: nic | co s odměnou a s přízí, jako u zrušení |

Vybrali jste pletařku omylem u objednávky jen se zbožím? Vyměňte ji s důvodem
Naše chyba, jinou nevybírejte a po zaplacení přepněte poptávku na Poslat
zákazníkovi, balík se hned podá.

Obojí uvolní zhotovitele a otevře pletařky, které výběr uzavřel (Nevybraná se
stejným časem rozhodnutí): na Nabídla, Odmítla nebo Odesláno podle toho, jak
odpověděly, a na Zrušeno ty, které už nespolupracují. Řekli jsme jim, že zakázku
má někdo jiný, proto jejich nabídka platí jen do včerejška a musí ji potvrdit.
E-mail „Zakázka je zase volná“ dostanou, jen když to obsluha zaškrtne. Vybrat
jinou jde hned potom. Cena pro zákazníka se nemění a nic se mu neposílá.

**Zrušenou zakázku** (překlik, výměna omylem, nová domluva) vrátí téže pletařce
`vratitZakazku()`, když je poptávka otevřená a nikdo není vybraný. Se závazným
potvrzením je zase vybraná, smlouva platí beze změny a přijde jí „Zakázka
pokračuje“. Po výměně se poptávka vrátí i na stav Příze odeslaná nebo Poslat
zákazníkovi, dokud nikdo nezapsal, že je příze zpátky; po zrušení ho nastaví
obsluha. Bez něj je zpátky mezi nabídkami
a vybírá se znovu; té, která kus už předala nebo má odměnu, takhle zakázku vrátit
nejde (`predano`), za předaný kus by odměnu nedostala. Od pletařky, která přízi
dostala a zakázku už nemá, se čeká na její vrácení (`cekaSeNaPrizi()`), dokud
obsluha nezapíše, že je zpátky (`prizeJeZpatky()`, `prize_zpet_at`).

Dokud se závazné potvrzení odesílá (nejvýš 10 minut), vrácení, výměna ani návrat
neprojdou, obsluha to má zkusit za chvíli.

**Zrušení** (uložení záznamu se stavem Zrušená) v téže transakci uzavře
oslovení Odesláno, Nabídla, Neodešlo i Vybraná (→ Zrušeno) a po commitu pošle
čekajícím „Poptávka už není aktuální“, vybrané „Zakázka byla zrušena“. Se
závazným potvrzením v něm stojí, co bude s odměnou a s přízí (body 7.1 a 7.2
podmínek): rozhoduje, jestli jí odešla příze, jestli má upleteno, jestli už má
číslo zásilky a jestli kus předala dopravci (`konecZakazky()`, `vyporadani()`).
Za upletený kus je odměna celá a pletařka ho i se zbytkem příze pošle nám, stejně
po výměně z jiného důvodu než dohoda, vrácení zakázky a odstoupení po termínu.
Když je o odměně už rozhodnuto, e-mail jen řekne, že se na ní nic nemění.
**Hotová bez vybrané pletařky** (uložení se stavem Hotová, rozhodnutí majitele
7. 12. 2026) uzavře stejně Odesláno, Nabídla a Neodešlo, odmítnutá zůstanou;
čekající dostanou „Poptávka už není aktuální“, historie „Poptávka hotová bez
vybrané pletařky, oslovení uzavřeno (N)“. S vybranou pletařkou Hotová nic
neuzavírá (zakázka skončila u ní). Těsně před každým e-mailem po výběru nebo
uzavření se ověří, že oslovení je pořád ve stavu, kvůli kterému e-mail
odchází: když ho obsluha mezitím zrušila nebo oslovila znovu, e-mail se
vynechá (jen do logu).
**Smazat** nejde poptávku, na kterou pletařka čeká nebo ji plete (oslovení
Odesláno, Nabídla nebo Vybraná a poptávka není hotová ani zrušená): detail
Smazat nenabídne a řekne, ať ji obsluha nejdřív zruší. Nejde ani poptávka, ke
které patří smlouva s pletařkou (závazné potvrzení, i u zrušené nebo vyměněné):
10 let od konce roku, ve kterém zakázka skončila, detail píše „K poptávce patří
smlouva s pletařkou, držíme ji do …“. Platí to i po zrušené registraci, kdy je
smlouva už jen v archivu (`smlouvaPoptavkyDo()`). Ostatní hotové a zrušené smazat
jde. Nabídky a odmítnutí pletařek, které odsouhlasily podmínky, se předtím uloží
do Archivu smluv (CRM → Pletařky), souhlasy zůstanou u jejich profilů. Transakce
zamyká poptávku, nabídky a oslovení a teprve potom čte a maže přílohy, jinak by
se zablokovala se smazáním profilu.
Pletařka přepnutá v CRM na Nespolupracuje ztratí otevřená oslovení (Odesláno,
Nabídla, Neodešlo → Zrušeno, bez e-mailu, s událostí v historii poptávky),
vybranou zakázku dokončí.

**Historie** (druh `pletarky`, ikona 🧶): rozeslání, odpovědi, výběr, e-maily,
které neodešly, dotazy a odpovědi na ně, zrušení, hotová bez výběru, uzavření
po Nespolupracuje a smazání profilu. Událost nese jen id
pletařek a počty, jména doplní detail při vykreslení (po zrušení registrace
„pletařka zrušila registraci“); jméno vybrané zůstává jen v textu Zhotovitel.

**Odchylky od plánu** (etapa 2, po revizi 7. 12. 2026):

- Migrace 066 zamyká tabulku poptávek (`LOCK TABLE poptavky IN SHARE ROW
  EXCLUSIVE MODE`) hned za přidáním přepínače, před výměnou CHECK historie.
  Plán zámek neměl: starý kontejner zapisuje poptávku a pak historii, migrace
  by držela historii a čekala na poptávky a skončila by deadlockem.
- Hotová poptávka bez vybrané pletařky uzavírá čekající oslovení a tlačítko
  Rozeslat pletařkám umí znovu oslovit zrušené (rozhodnutí majitele
  7. 12. 2026). Plán řešil jen zrušení a tlačítko „jen neosloveným“.
- Odpověď pletařky přes API má vlastní limit těla 64 KB
  (`ODPOVED_BODY_LIMIT`, 413 `prilis-velke`), plán počítal s limitem jako
  u poptávek. Pletařka, která mezitím přestala spolupracovat, dostane 409.

### Dotazy pletařek (`src/pletarky-otazky.js`)

Pletařka se k zakázce ptá v účtu e-shopu, nebo e-mailem a dotaz zapíše obsluha
(migrace 106). Dotaz patří k oslovení, tabulka `poptavky_otazky`
([databaze.md](databaze.md)). Zapsat dotaz, odpovědět i zeptat se zákazníka
jde jen u oslovení **ve hře**: poptávka není hotová ani zrušená, pletařka
spolupracuje, nikdo není vybraný a zadání jí odešlo (i když nabídku poslala
nebo odmítla). Vybraná zůstává ve hře do konce zakázky, i když ji obsluha
přepnula na Nespolupracuje. Podmínka je jediná (`src/pletarky-podminky.js`)
a rozhoduje i o počtech, štítku v seznamu a e-mailech; ostatní dotazy karta
ukazuje jen ke čtení.

Na kartě Pletařky:

- **Čeká na odpověď**: jméno, původní text a čas dotazu, „zapsala obsluha“,
  „Čeká na zákazníka“ s tím, co a kdy mu odešlo, a akce Odpovědět…
  a Zeptat se zákazníka…;
- **Zapsat dotaz…**, jednou pro celou kartu s výběrem pletařky. E-mail
  neposílá, jde i bez identity e-mailů e-shopu. Není to poznámka pro obsluhu:
  zapsaný text pletařka uvidí ve svém účtu a dostane ho i v e-mailu
  s odpovědí. Změnit ani smazat ho nejde;
- **Odpovědět…**: jen jí, nebo všem, které se ještě rozhodují; volba nemá
  předvolbu, u vybrané odpadá. Odpověď všem nese dotaz ve znění pro ostatní
  (předvyplněné bez kontaktů a cen) a vznikne z ní **upřesnění pro všechny**:
  v účtu ho mají všechny oslovené a dostanou ho i ty, kterým se zadání pošle
  později. Když upřesnění přišlo až po dotazu, předvyplní se jako odpověď jen
  jí (na totéž se ptá víc pletařek);
- **Zeptat se zákazníka…**: jednou, na adresu z poptávky, kopie do schránky
  obchodu, kam přijde i odpověď. Obsluha ji potom předá přes Odpovědět…;
- u oslovení zodpovězené dotazy. Odpověď se nemění, oprava je nový dotaz.

**Kontrola textu.** One SEIL text obsluhy nemění, jen kontroluje podle toho,
komu jde: pletařka nesmí dostat údaje zákazníka, ostatní pletařky ani zákazník
údaje té, která se ptala. E-mail, telefon a IČO neprojdou nikdy. Jméno,
částka, odkaz, přezdívka a znak „…“ po vynechaném údaji ukážou varování
s nálezy a obsluha je potvrdí volbou „Text je v pořádku, odeslat“. Potvrzení
platí jen pro nálezy, které karta vypsala: přibude-li po úpravě další, zeptá se
znovu. U pletařky, která se ptala, pozná i oslovení křestním jménem (Aleno).
Jméno v jiném tvaru (Novákové, Alenko) kontrola nepozná.

Pletařka, která se ptala, dostane e-mail hned, ostatní po jednom na pozadí.
Co neodešlo, je v hlášce a v historii (jen počty), odpověď zůstává uložená
a pletařka ji má v účtu. Vypnutí serveru (nasazení) rozesílání zastaví
a neposlané zapíše do historie jako neodeslané, samy se nedopošlou; tvrdé
zabití procesu je nezapíše. O novém dotazu z účtu jde push obsluze jako
o odpovědi.

### Závazné potvrzení pletařce (`src/pletarky-postup.js`)

Výběrem zakázku pletařce jen držíme. Smlouva o dílo vznikne až e-mailem
**Závazné potvrzení** (bod 2.5 podmínek spolupráce): cena, termín, příze a den,
do kdy dorazí, zadání s upřesněními a znění podmínek. Jen u e-shopu s výrobními
kroky (migrace 111).

**Odejde samo**, jakmile platí všechno najednou. Co z toho chybí, řekne
`dalsiKrok()`, v pořadí:

| Co ho zdrží | Co ho pustí |
|---|---|
| Zákazník nabídku ještě neschválil nebo nezaplatil, nebo se mu platba vrátila (zálohovka už není Zaplacena) | Zaplacená zálohovka, i přijatá nižší platba. U dobírky se samo nepošle nikdy, jde poslat ručně |
| Pletařka je na Nespolupracuje, nebo zrušila registraci | Když zakázku dokončí, pošlete ho ručně, jinak ji zadejte jiné |
| E-shop nemá v nastavení odkaz na podmínky (`podminky_odkaz`) | Vyplněný odkaz. Prázdný je vypínač: neodejde potvrzení ani zpráva pletařce, že k němu něco chybí |
| Termín nevychází: příze dorazí do 10 dnů a na pletení zbude méně než 7 dnů. Nebo cena či termín chybí | Domluvená jiná cena nebo termín |
| Chybí její souhlas s podmínkami, u pletařky bez IČO i prohlášení mladší než rok | Souhlas v účtu, nebo e-mailem, který zapíše obsluha |
| Její nabídka vypršela (30 dnů od odpovědi) | Potvrdí v účtu nebo e-mailem, že platí dál |
| Z nabídky nejde poznat příze: není v ní, řádek nemá SKU, nebo je v názvu údaj zákazníka | Obsluha přízi zkontroluje a potvrzení pošle ručně |

Pořadí je stejné jako v účtu pletařky: chybí-li souhlas a zároveň nevychází
termín, domluví se nejdřív termín.

Stornovaná objednávka zastaví všechno a storno vzaté zpět to zase pustí. Každá
z těch změn zakázku hned zpracuje (`zpracujZakazky()`): po ručně spárované
platbě až za fakturou a balíkem (`poZaplaceniBezChyby`), po přijetí nižší platby,
souhlasu, prodloužení nabídky, dohodě a výběru, tam až po e-mailu o něm. Platbu ze
stažení z banky a z webhooku, co přinese jen čas a co nedoběhlo, dožene každých
5 minut týž plánovač jako rozesílání, nad všemi otevřenými zakázkami; stahování
z banky tak na poštu pletařkám nečeká. Zakázku vybranou před chvílí nechá
2 minuty být, jinak by potvrzení mohlo e-mail o výběru předběhnout.

Co potvrzení zdrží, řekne Co teď už před zaplacením. O každé překážce po
zaplacení ví obsluha z jednoho pushe (8 až 20 h, `notification_log`,
`pletarky_zakazka`), po návratu nebo novém výběru téže pletařky znovu. Když chybí
souhlas nebo nabídka vypršela, dostane pletařka vybraná ještě před zaplacením
jednou i e-mail „Zákazník zaplatil, zbývá jedna věc“; když ani napotřetí neodejde,
řekne to Co teď. Té vybrané až potom to řekl už e-mail o výběru.

**Právě jednou.** Zpráva se nejdřív celá zapíše do `pletarky_zpravy`
([databaze.md](databaze.md)) a e-mail se složí jen z ní, takže každý další pokus
pošle totéž se stejným klíčem opakování. Zkusí se nejvýš třikrát, potom to má
obsluha. Znovu se skládá jen neodeslané potvrzení, když se mezitím změnila cena
nebo termín, nebo když je starší než den (neseděl by den příchodu příze). Když
pošta neodpověděla nebo selhala u sebe, nevíme, jestli e-mail odešel: karta to
řekne a totéž poslané ručně jde pod stejným klíčem, takže podruhé nepřijde.
S jinou přízí, dnem, cenou nebo termínem přijde nové potvrzení, proto se
pletařky nejdřív zeptejte.
Teprve když e-mail odešel, uloží se k oslovení snímek smlouvy (`potvrzeni`,
`potvrzeno_at`) a znění podmínek; snímek se už nemění a další dohody jsou ve
`zmeny`. Zruší-li někdo poptávku ve chvíli, kdy e-mail odchází, potvrzení platí
a obsluha dostane „Potvrzení odešlo těsně před zrušením, napište pletařce.“

**Ručně** (`potvrditRucne()`) mu brání totéž, jen smí obsluha přepsat přízi
(kontaktní údaje zákazníka v ní neprojdou), slíbit ji dřív, přejít těsný termín,
když ho pletařka potvrdila, a poslat ho i tehdy, když zákazník platí dobírkou
nebo pletařka přestala spolupracovat. Termín dřív než příze neprojde nikdy.
„Poslat znovu“ pošle uložený snímek a nic nepřepíše. Když jsme se potom domluvili
na jiné ceně nebo termínu, pod původními údaji stojí, co platí teď.

**Zakázky rozjeté bez potvrzení**: zaplacené nebo s přízí ještě před migrací 111
(`potvrdit_samo = FALSE`) a ty, u kterých obsluha odeslala přízi dřív. Samo
potvrzení neodejde, jde jen poslat ručně, a zakázka pokračuje bez něj. Když už
příze odešla, potvrzení den jejího příchodu, posun termínu ani štítek neslibuje
(`prizeDo` ve snímku je `null`).

**Opsané z Podmínek spolupráce.** Tyhle texty a čísla jsou v kódu opsané
z podmínek. S novým zněním se musí změnit ve stejném nasazení:

- bod 2.3, nabídka platí 30 dnů: `PLATNOST_NABIDKY_DNU` v `src/pletarky-dohoda.js`
  a věty „30 dnů“ v `src/routes/poptavky.js`, `views/includes/pletarky-zakazka.ejs`
  a `views/pages/accounting/poptavka.ejs`;
- body 2.3 až 2.5, kdy je zakázka závazná: `teloRezervace()`
  v `src/pletarky-emaily.js`;
- bod 4.1, termín se posune, když příze dorazí později: `platnaDohoda()`
  v `src/pletarky-dohoda.js` a `emailPotvrzeni()` v `src/pletarky-emaily.js`;
- body 4.2 a 13.2, věta k odepsání: `souhlasKOdepsani()`
  v `src/pletarky-zadani.js`, kopie souhlasu `emailKopieSouhlasu()`
  v `src/pletarky-emaily.js` a políčka **Zapsat souhlas z e-mailu** ve
  `views/pages/crm/pletarka-detail.ejs`;
- bod 5.1, štítek na výrobek přibalíme k přízi: `emailPotvrzeni()`
  v `src/pletarky-emaily.js` a stránka štítku
  `views/pages/accounting/stitek-vyrobku.ejs`;
- bod 5.2, odpověď na fotky do 2 pracovních dnů: `emailPotvrzeni()`
  v `src/pletarky-emaily.js` a `ODPOVED_NA_FOTKY_DNU` v `src/pletarky-postup.js`;
- body 4.5, 5.2 až 5.5, 6.3, 6.6 a 12.1, co patří k odeslání kusu: `emailKod()`
  v `src/pletarky-emaily.js`. Zbytek příze přibalit, dopravu platíme my, kartička
  se jménem, odměna převodem, faktura do 15 dnů od předání a jméno zákazníka jen
  k odeslání;
- bod 14.1, bez IČO potřebujeme jméno, adresu, datum narození a číslo účtu: tamtéž;
- bod 6.2, odměna do 14 dnů od převzetí, nejpozději 30 dnů od předání:
  `ODMENA_PO_PREVZETI_DNU` a `ODMENA_PO_PREDANI_DNU` v `src/pletarky-postup.js`,
  po zrušení `splatnostSchvalene()` v `src/pletarky-odmeny.js`. Věta „dostane
  ji i tak“ u nepřevzatého balíku je v `krokNaCeste()` v `src/pletarky-postup.js`;
- body 6.2, 7.1, 7.2 a 8.2, odměna a příze po zrušení: `vyporadani()`
  v `src/pletarky-dohoda.js`, `VETY_ODMENY`, `VETA_PRIZE_ZPET` a `VETA_KUS_ZPET`
  v `src/pletarky-emaily.js`;
- bod 8.2, odstoupit smíme po 14 dnech od termínu: `CEKANI_PO_TERMINU_DNU`
  v `src/pletarky-dohoda.js` a věta „ani do 14 dnů po termínu“ v `teloVymeny()`
  (`src/pletarky-emaily.js`);
- bod 13.1, bez IČO nejvýš 2 zakázky za 12 měsíců: `zakazek_bez_ico` v nastavení
  e-shopu a `BEZ_ICO_MESICU` v `src/pletarky-zivnost.js`;
- bod 13.2, prohlášení pletařky bez IČO: `PROHLASENI_BEZ_ICO`
  v `src/pletarky-emaily.js`, platí rok (`stavPodminek()`
  v `src/pletarky-dohoda.js`);
- bod 15.1, první souhlas platí i pro dřívější nabídky: `verzeSmlouvySql()`
  v `src/pletarky-dohoda.js`.

Stejná políčka souhlasu má web e-shopu (`policka`
v `src/content/podminkySpoluprace.ts` a krok s podmínkami
`src/app/muj-ucet/zakazky/[rid]/KrokPodminek.tsx`), znění musí být slovo od slova
shodné.

### Hotový kus a balík zákazníkovi (`src/pletarky-kus.js`)

Od příze u pletařky po převzetí zákazníkem (migrace 112). Co pletařka udělá
v účtu e-shopu ([api.md](api.md)), to za ni zapíše obsluha na kartě, když
pletařka píše e-mailem: den, kdy příze dorazila (`zapsatPrizi`), fotky hotového
kusu (`pridatFotkuKusu`, `smazatFotkuKusu`) a Mám upleteno (`oznamitUpleteno`).
Jde to u poptávky Objednaná a Příze odeslaná, dokud upleteno není
(`lzeHlasitPraci`). Obsluha potom fotky zkontroluje a kus vrátí k doplnění
(`vratitKDoplneni`), nebo ho pošle zákazníkovi (`poslatZakaznikovi`).

**Poslat zákazníkovi** poptávku přepne, po commitu podá balík na jméno zákazníka
a pletařce pošle „Kus můžete poslat“ s číslem zásilky, a když je v nastavení
e-shopu zapnuté Podací štítek posílat pletařce e-mailem, i se štítkem. Totéž
udělá ikona balíku na detailu objednávky a uložení poptávky s tímhle stavem.
Dokud balík nemá číslo, jde to zkusit znovu nebo kus vrátit k doplnění (poptávka
se vrátí na Příze odeslaná), změnit výdejní místo (`zmenitVydejniMisto`,
zákazníkovi se nic neposílá) a zapsat číslo zásilky, kterou obsluha založila
sama (`zapsatCisloZasilky`).

V balíku objednávky kus jede, jen když je zakázka na míru a zákazník ho chce domů
(`balikNeseKus`). U doručení Pletařce jede v balíku objednávky příze a u nabídky,
která není na míru, zboží: zásilku zákazníkovi tam založí člověk, zapíše její
číslo a One SEIL ji nesleduje.

**Dny předání a převzetí** (`zapsatPredani`, `zapsatPrevzeti`). Den předání
a převzetí zapíše sledování zásilek, u každého čísla zásilky jednou. Co obsluha
potom na kartě opraví nebo smaže, platí. Zapsat a opravit je jde i u hotové
zakázky a u zrušené, u které pletařka kus předala nebo dostala číslo zásilky:
zapíše se jen den, stav poptávky zůstane a nic se neposílá. Převzetí dřív než
předání neprojde. Když den převzetí ví jen Zásilkovna, karta ho ukáže s „podle
Zásilkovny“ a smazáním ručního zápisu nezmizí.

**Kus je na cestě** (`src/pletarky-na-ceste.js`). Jakmile Zásilkovna balík s kusem
převezme, dostane zákazník za značku e-shopu e-mail s číslem zásilky, jeden na každé
číslo. Když první hlášení přijde až s doručením, nepošle se. Neodeslaný se zkouší
znovu nejdéle 20 hodin. Odeslání i nezdar jsou v historii poptávky.

Připomínka přijde i tehdy, když pletařka balík týden nepodá, Zásilkovna
o zásilce týden nic neví nebo ji zruší, chybí den předání, nebo pletařka týden
nereaguje na doplnění. Každá jednou, u nového čísla zásilky a nového vrácení
znovu.

Když poptávku vrátíte z Odeslaná zákazníkovi zpátky, smaže se den předání, který
zapsala jen ta volba. Den od Zásilkovny a den zapsaný na kartě zůstane. Když ji
vrátíte až na Příze odeslaná (třeba kvůli doplnění) a potom zase přepnete na
Poslat zákazníkovi, balík zůstane jeden a pletařka dostane jeho číslo znovu.

**Na kartě** je řádek Balík zákazníkovi (číslo zásilky a štítek, nebo proč číslo
ještě není, kdy kus předala a zákazník převzal, výdejní místo) a Hotový kus
s fotkami. Fotky jsou zmenšené (`…/prilohy/:pid/nahled`), klepnutím se otevře celá,
na které je vidět i vada. Po vrácení k doplnění má fotka, která přibyla potom,
„Přibylo po vrácení“: dokud pletařka znovu neklepne na Mám upleteno, jinak se to
obsluha nedozví. U skončené zakázky jsou fotky sbalené.

Formuláře příze, předání, převzetí a doplnění nesou v poli `videno`, co stránka
ukazovala: když to mezitím změnila pletařka nebo dopravce, nic se nezapíše. Fotky
z e-mailu a pořadí dnů hlídá už prohlížeč (`public/js/kus-pletarky.js`): nejvýš
6 fotek kusu a 2 štítku, JPG, PNG nebo WebP do 20 MB a 50 megapixelů. Řekne, která
fotka neprošla a proč. Server kontroluje totéž.

**Štítek na výrobek** (`…/:id/stitek-vyrobku`, `public/js/stitek-vyrobku.js`),
který pletařka přišije do kusu: složení, péče, číslo zakázky, značka e-shopu
a výrobce z Nastavení firmy. Obsluha opíše procenta z obalu příze, dvě příze
pletené dohromady stránka přepočítá podle váhy, dvě oddělené části (podšívka) má
štítek každou zvlášť. Má 48 × 70 mm, na A4 se jich vejde 16, tiskne se na
potisknutelnou bavlnu. Nic se neukládá, karta ho nabízí jen u příze, která ještě
neodešla.

### Postup obsluhy s pletařkami

Od poptávky po výplatu pletařce, krok za krokem. Nemusíte si ho pamatovat: karta
zakázky vždycky řekne, co je na řadě.

**Kde to najdete.** Účetnictví → Poptávky → Přijaté poptávky. Poptávka, která
čeká na vás, má už v seznamu značku, třeba „Zkontrolovat fotky“. Otevřete ji:
hned nahoře je věta, co je potřeba, a klepnutím na ni se dostanete na kartu
**Pletařky**. Jakmile je pletařka vybraná, je na kartě odshora:

- pruh kroků od rezervace po doručení, ať je vidět, kde zakázka je;
- **Co teď**: jedna věta, co je na řadě, a tlačítko, které to udělá;
- **Balík zákazníkovi** a **Hotový kus**: číslo zásilky, štítek, výdejní místo
  a fotky od pletařky;
- **Další možnosti…**: všechno, co se běžně nedělá. Je tam jen to, co v tu chvíli
  jde.

U každého tlačítka zakázky, které něco odešle nebo změní, se napřed otevře okno
a napíše, co se stane. Když ho zavřete, nestane se nic.

#### Od poptávky k výplatě

1. **Poptávka jde k pletařkám.** Poptávka z e-shopu jim odejde sama, když je to
   v nastavení e-shopu zapnuté: přijatá od 8 do 20 hodin hned, jinak ráno. Ostatní,
   třeba z telefonu, rozešlete tlačítkem **Rozeslat pletařkám**. Předtím
   zkontrolujte, že v poznámce není jméno zákazníka.
2. **Pletařky odpovídají**, kolik chtějí za práci a do kdy kus předají dopravci.
   Odpověď z účtu se u jejich jména ukáže sama, odpověď z e-mailu zapište (níž,
   Když pletařka nepoužívá účet). Nabídka platí 30 dnů od odpovědi. Na dotazy
   odpovíte na téže kartě přes **Odpovědět…**.
3. **Vyberte pletařku** tlačítkem **Vybrat**, dřív, než pošlete nabídku
   zákazníkovi. U každé je vidět, do kdy její nabídka platí, jestli odsouhlasila
   podmínky a jestli má platnou živnost. U té bez IČO je vidět, kolikátá zakázka
   za 12 měsíců by to byla: smí mít nejvýš 2 (číslo je v nastavení e-shopu), další
   dejte jen té, která si živnost založí. Vybrat jde až po zapsání ceny
   a termínu. Zakázku jí zatím jen držíme.
4. **Pošlete nabídku zákazníkovi.** **Vytvořit nabídku** (karta Navázané doklady)
   ji založí i s cenou práce a termínem dodání a varuje, když byste na zakázce
   prodělali. Když nabídka odešla dřív než výběr, práce v ní chybí: otevřete ji,
   klepněte na tužku, přidejte řádek tlačítkem **Přidat práci pletařky**
   i s cenou, doplňte **Dodáme nejpozději do**, uložte ji a pošlete zákazníkovi
   znovu. Až zákazník souhlasí, klepněte na nabídce na **Zákazník schválil…**,
   doručení nechte Zákazníkovi a vyberte jeho výdejní místo. Zálohová faktura mu
   odejde sama.
5. **Zákazník zaplatí.** Pletařce odejde samo závazné potvrzení a vznikne tím
   smlouva. Když mu něco brání, řekne to Co teď a přijde vám upozornění:
   - chybí souhlas s podmínkami: pletařka ho dá v účtu, nebo e-mailem (níž);
   - její nabídka vypršela: ověřte, že platí dál, a klepněte na **Nabídka platí
     dál**;
   - termín nevychází: domluvte jiný a zapište ho přes **Zapsat jinou cenu nebo
     termín…**;
   - z nabídky nejde poznat příze nebo zákazník platí dobírkou: klepněte na
     **Poslat závazné potvrzení…**, zkontrolujte přízi a den, kdy k ní dorazí,
     a pošlete ho;
   - v nastavení chybí odkaz na podmínky: klepněte na **Otevřít nastavení**
     a doplňte ho.
6. **Pošlete přízi**, až závazné potvrzení odejde. Má dorazit do dne, který v něm
   je.
   - Přibalte k ní štítek na výrobek: **Štítek na výrobek (tisk)**, opište složení
     a péči z obalu příze a vytiskněte ho na potisknutelnou bavlnu, ne na papír.
   - Štítek na balík uděláte tlačítkem **Vytvořit štítek Zásilkovny**. Ve formuláři
     musí být vybraná tahle zakázka.
   - Jakmile balík podáte, klepněte na **Příze odeslaná**.
7. **Pletařka plete.** Teď nemusíte dělat nic. Až jí příze přijde, potvrdí to
   v účtu. Když přišla později, než jsme slíbili, posune se jí o tolik dnů termín.
8. **Zkontrolujte fotky.** Pletařka vyfotí hotový kus i s přišitým štítkem
   a klepne na Mám upleteno. Odpověď jsme jí slíbili do 2 pracovních dnů. Fotku
   klepnutím zvětšíte.
   - Kus je v pořádku: pokračujte bodem 9.
   - Něco chybí: **Vrátit k doplnění…** a napište co. Pletařce to přijde e-mailem
     tak, jak to napíšete. Fotky, které potom přidá, najdete na konci řady.
9. **Pošlete kus zákazníkovi** tlačítkem **Poslat zákazníkovi**. Vznikne zásilka na
   jméno zákazníka a pletařce odejde e-mail „Kus můžete poslat“ s číslem zásilky
   a se štítkem. Balík zabalí a podá ona.
10. **Balík jede.** Den, kdy ho Zásilkovna převzala a kdy si ho zákazník vyzvedl,
    se zapíše sám. Poptávka se přepne na Odeslaná zákazníkovi a objednávka na
    Vyřízena, taky sama.
11. **Zaplaťte odměnu.** Co teď řekne kolik a do kdy: do 14 dnů od převzetí
    zákazníkem, nejpozději do 30 dnů od předání dopravci. Jak na to, je níž
    (Odměny pletařkám). Až je zaplaceno, klepněte na
    **Označit jako hotovou**.

#### Když pletařka nepoužívá účet

Všechny e-maily jí chodí stejně, jen odpovídá e-mailem. Co by udělala v účtu,
zapíšete za ni:

| Co vám napíše | Kam to zapíšete |
|---|---|
| Cenu a termín | **Zapsat odpověď…** u jejího jména. Když neodpověděla dnes, vyplňte i **Odpověděla dne** |
| Že její nabídka platí dál | **Nabídka platí dál** |
| Dotaz | **Zapsat dotaz…**, potom **Odpovědět…** |
| Souhlas s podmínkami | CRM → Pletařky, její karta, **Zapsat souhlas z e-mailu…**. Zaškrtněte jen to, co v něm opravdu píše |
| Že příze dorazila | **Další možnosti → Příze dorazila dne…** |
| Že má upleteno, a pošle fotky | Uložte je do počítače a nahrajte přes **Další možnosti → Zapsat upleteno…**. Vejde se 6 fotek kusu a 2 štítku, jde JPG, PNG a WebP. Fotky z iPhonu bývají HEIC, ty nejdřív uložte jako JPG |
| Že balík podala | Nic, u Zásilkovny se to zapíše samo. Když kus poslala jinak, zapište den přes **Kus předán a převzat dne…** |

#### Když se něco změní

- **Jiná cena nebo termín.** Napřed se domluvte s pletařkou, potom **Další možnosti
  → Zapsat jinou cenu nebo termín…**. Po závazném potvrzení se tím změní smlouva
  a pletařka o tom dostane e-mail. Cena pro zákazníka zůstává.
- **Vybrali jste omylem jinou pletařku.** **Další možnosti → Vrátit výběr…**, dokud
  zákazník nabídku neschválí. Potom už jen **Vyměnit pletařku…** s důvodem Naše
  chyba.
- **Pletařka zakázku nedodělá.** **Další možnosti → Vyměnit pletařku…** a důvod.
  Dostane e-mail, co s odměnou a s přízí, a vy hned vyberete jinou. U původní
  svítí „Čeká se na vrácení příze“, a když má kus hotový, „Čeká se na kus a zbytek
  příze“: až přijde, klepněte na **Příze je zpátky**.
  Když už má balík číslo zásilky, napřed zásilku zrušte v Zásilkovně. Tlačítko se
  na kartě objeví, jakmile to Zásilkovna nahlásí.
  Výměnu omylem vrátí **Vrátit zakázku téže pletařce**.
- **Zákazník zakázku ruší.** Stornujte objednávku, a když zaplatil, vraťte mu
  peníze. Co teď pak nabídne **Zrušit poptávku** a pletařka dostane e-mail, že
  zakázka končí a co bude s odměnou. Když na ni má nárok, čeká v Účetnictví →
  Odměny pletařkám: celou schvalte, na části se napřed domluvte. Když zákazník odmítne dřív, než nabídku schválí, přepněte
  poptávku tužkou na **Zrušená**. Pletařky, které čekají, i ta vybraná dostanou
  e-mail. Zrušená poptávka objednávku nestornuje: dokud platí, karta to nahoře
  připomíná.
- **Vybraná pletařka přestala spolupracovat**, nebo chce skončit úplně: hned ji
  v CRM přepněte na Nespolupracuje, nové poptávky jí přestanou chodit. Když
  zakázku dokončí, nic neměňte, jen závazné potvrzení, které jí ještě neodešlo,
  pošlete ručně. Když ji nedokončí, vyměňte ji, nebo poptávku zrušte.

  Když chce i zrušit registraci, smažte jí profil, až u ní žádná zakázka neběží
  a přízi máte zpátky, a těsně předtím ji vraťte na Spolupracuje. Bez vrácení po
  ní zůstane záznam vyřazené a do konce lhůty se znovu nezaregistruje. Napravit
  to už nejde.
- **Zákazník chce jiné výdejní místo.** **Změnit výdejní místo…** v řádku Balík
  zákazníkovi, jen dokud balík nemá číslo zásilky. Zákazníkovi se nic neposílá,
  dejte mu vědět sami.
- **Pletařka kus předá osobně, nebo ho pošle jinak než Zásilkovnou.** Na Poslat
  zákazníkovi neklepejte, založila by se zásilka. Až ho předá, přepněte poptávku
  tužkou na **Odeslaná zákazníkovi** a dny opravte přes **Kus předán a převzat
  dne…**.
- **Objednávka má doručení Pletařce.** Jejím balíkem jela příze, hotový kus
  potřebuje vlastní zásilku. Po **Poslat zákazníkovi** ji založte v Zásilkovně na
  jméno zákazníka, číslo zapište přes **Zapsat číslo zásilky ručně…** a dny přes
  **Kus předán a převzat dne…**. Tuhle zásilku One SEIL nesleduje.

Objednávka se vyřídí sama, jen když kus jel jejím balíkem. Po osobním předání
a po zásilce založené ručně u doručení Pletařce ji otevřete a přepněte na
**Vyřízena**, jinak příze zůstane ve skladu rezervovaná. Karta to u hotové
poptávky připomene.

#### Když něco selže

One SEIL většinu věcí zkouší sám znovu a napíše, když potřebuje vás. Co vidíte na
kartě a co s tím:

| Karta píše | Co udělat |
|---|---|
| Nepodařilo se odeslat (závazné potvrzení) | Zkusí se samo ještě dvakrát. Potom klepněte na **Poslat závazné potvrzení…** |
| Balík zákazníkovi se nepodal | Za dvojtečkou je důvod. Opravte ho, třeba výdejní místo, a klepněte na **Zkusit znovu** |
| Balík mohl v Zásilkovně vzniknout | Podívejte se do Zásilkovny. Když zásilka nevznikla, zkontrolujte výdejní místo a klepněte na **Zkusit znovu**. Když vznikla, zrušte ji tam a potom klepněte na **Zkusit znovu** |
| Zásilku zákazníkovi založte ručně | Založte ji v Zásilkovně na jméno zákazníka a její číslo zapište přes **Zapsat číslo zásilky ručně…** |
| Číslo zásilky se zatím nepodařilo poslat | Zkusí se samo ještě dvakrát. Potom klepněte na **Poslat číslo znovu**, nebo pletařce číslo a štítek pošlete sami. Štítek k zásilce založené jinde než v našem účtu Zásilkovny One SEIL nemá |
| Pletařka balík týden nepodala | Ozvěte se jí. Číslo zásilky má od dne, který karta píše |
| Zásilkovna o zásilce nic neví | Porovnejte číslo se štítkem. Překlep v čísle, které jste zapsali sami, opravte přes **Opravit číslo zásilky…** |
| Zásilkovna zásilku zrušila | Založte novou a zapište její číslo. Okno řekne, jestli ho pletařka dostane e-mailem, jinak jí ho pošlete. U poptávky, která už je Odeslaná zákazníkovi: když kus ještě neodešel, smažte den předání přes **Kus předán a převzat dne…**, vraťte poptávku tužkou na **Poslat zákazníkovi**, založte novou zásilku a zapište její číslo, pletařce odejde samo. Když ho poslala jinak, zapište, kdy ho zákazník převzal |
| Chybí den, kdy pletařka kus předala | Zeptejte se jí a zapište ho přes **Kus předán a převzat dne…** |
| Balík se vrací, nebo si ho zákazník nevyzvedl | Domluvte se se zákazníkem. Pletařce odměnu zaplaťte i tak, do dne, který karta píše. Když kus posíláte znovu, den si poznamenejte: dokud novou zásilku nemá dopravce, karta odměnu nepřipomene |
| Termín uběhl, nebo na doplnění čekáme moc dlouho | Ozvěte se pletařce. Nový termín zapište přes **Zapsat jinou cenu nebo termín…** |
| Zakázka se mezitím změnila a nic se nezapsalo | Mezitím něco zapsala pletařka, Zásilkovna nebo kolega. Přečtěte si, co karta říká teď, a pokračujte odtud |
| Některou fotku nejde uložit | Uložte ji jako JPG, velkou zmenšete, a nahrajte znovu |

Omyl v zapsaném dni opravíte tam, kde jste ho zapsali: vyplňte jiný den, nebo ho
smažte. Fotku smažete tlačítkem pod ní, dokud pletařka nemá upleteno.

#### Odměny pletařkám (Účetnictví → Odměny pletařkám)

Stránku i tlačítka na kartě vidí jen lidé s právem *Odměny pletařkám*. Předem ho
nemá nikdo, ani správce. Kdo ho nemá, uvidí na kartě jen, že odměnu vyřizuje
účetnictví. Celý postup:

1. **Údaje k výplatě** vyplní pletařka v Peněžence: číslo účtu, jméno a adresu, bez
   IČO i datum narození. Když je pošle e-mailem, zapište je v CRM na její kartě
   a e-mail potom smažte.
2. **Schválení.** Zakázka je v Ke schválení, jakmile kus předala. Schválit ji jde,
   když ho zákazník převzal, nejpozději 16. den po předání. Zkontrolujte částku
   a účet a klepněte na **Schválit a vystavit doklad**. Pletařce odejde e-mail
   s dokladem.
3. **Zaplacení.** V K výplatě klepněte na **Zaplatit…** a načtěte QR kód v mobilní
   bance. Každou odměnu plaťte zvlášť a částku ani variabilní symbol neměňte.
   One SEIL sám nic neposílá.
4. **Vyplaceno** se ukáže samo, až se platba stáhne z Fio, i v Peněžence.

Jaký doklad vznikne, se rozhodne samo:

| Pletařka | Doklad |
|---|---|
| bez IČO | Doklad o odměně (OD27-0001), v Účtenkách |
| s IČO, neplátkyně DPH, souhlasila s vyúčtováním | Vyúčtování s číslem z její řady, v Přijatých fakturách |
| s IČO bez souhlasu a plátkyně DPH | Pošle vlastní fakturu. Zapište ji do Přijatých faktur a přiřaďte přes **Přiřadit fakturu** |

| Co se stalo | Co udělat |
|---|---|
| Domluvili jste se na jiné částce | **Jiná částka…** a důvod |
| Nic nedostane | **Bez odměny…** a důvod. Jde to vzít zpět |
| Zaplaceno dřív, než odměny byly v One SEILu | **Už vyplaceno**: vyberte účtenku nebo fakturu, kterou jste tehdy zapsali |
| Doklad má chybu a ještě není zaplacený | **Zrušit doklad…** a schvalte znovu, dostane nové číslo. Když už je v POHODĚ, zrušte ho i tam |
| Pletařka píše, že něco nesedí | Neplaťte. Přečtěte si zprávu a doklad opravte, nebo klepněte na **Vyřízeno, doklad platí** |
| Banka platbu nespárovala | Spárujte ji v Bance ručně. Když to nejde, **Zaplaceno jinak…** |
| Stránka píše, ať neplatíte | Napřed vyřešte důvod, který uvádí |

Profil ani poptávku nejde smazat, dokud odměna není vyřízená.

#### Co si nechat

E-maily pletařky s cenou, termínem a souhlasem a doklad o platbě. Když
zruší registraci, smlouvy a nabídky té, která odsouhlasila podmínky, zůstanou
v CRM → Pletařky → **Archiv smluv**. Její dotazy a zprávy zmizí.

### Převzetí poptávek a pletařek Dílny z Airtable (hotovo)

Do 12/2026 ukládal web Dílny poptávky i registrace pletařek do Airtable. One
SEIL převzal dvě poptávky 6. 12. 2026 a pět pletařek 7. 12. 2026, záznamy
v Airtable se 13. 12. 2026 smazaly. Skripty převodu
(`import-poptavky-airtable.js`, `import-pletarky-airtable.js`) se 27. 12. 2026
odstranily, jsou v historii gitu (`475e208`). V datech po převodu zůstává:

- poptávka: `airtable_id`; automatika pletařkám takovou neposílá;
- pletařka: zdroj `import`, `airtable_ids` a řádek v `pletarky_airtable`. Místo
  ID záznamu mají značku `vlozeno-<čas>`, údaje se převzaly z vložené tabulky.

---

## Nákup: Vydané poptávky, Přijaté nabídky a Vydané objednávky zboží (`src/routes/nakupni-doklady.js`, `src/nakupni-doklady.js`)

Nákupní strana (rozhodnutí majitele 6. 12. 2026, migrace 068): Účetnictví →
Poptávky → **Vydané poptávky** (dodavatelům, `VP26-0001`) a Účetnictví →
Nabídky → **Přijaté nabídky** (od dodavatelů, `PN26-0001`). Od migrace 080
(rozhodnutí majitele 13. 12. 2026) i Účetnictví → Objednávky → **Vydané
objednávky**, záložka Zboží (`VO26-0001`, `/ucetnictvi/vydane-objednavky/zbozi`):
„buď objednám práci, nebo zboží“. Je to evidence s navázáním: One SEIL
dodavateli nic neposílá, objednávku odešle majitel sám a přepne ji na
Objednaná. E-mail webu Dílny „Objednat u dodavatele“ je od 13. 12. 2026
vypnutý. Výjimkou je objednávka z expedice do skladu (migrace 082, níže):
e-mail skladu je zároveň objednávka u dodavatele, a tak vzniká rovnou jako
Objednaná. Faktury dodavatele se k objednávkám přiřazují od migrace 083
(níže), hromadná akce Objednat u dodavatele v Přijatých objednávkách od
etapy E2 (níže). Dílnu ze skladu One SEIL (E5) popisuje
hlavička `src/plan-nakupu.js`.

Data jsou ve vlastní tabulce `nakupni_doklady` s druhem, oddělená od poptávek
a nabídek zákazníků (API e-shopů, souhlasy, lhůty mazání, rozsah po systémech).
Jeden zapomenutý filtr směru by jinak ukázal ceny dodavatelů koordinátorce
e-shopu. Každý dotaz podle id filtruje druh a routa s `:id` nese druh v
`config`; preHandler pluginu ověří, že doklad toho druhu existuje, jinak 404.
Routa bez druhu v `config` skončí chybou 500, ne dokladem bez kontroly.

**Práva.** `ucetnictvi.vydane-poptavky`, `ucetnictvi.prijate-nabidky` (migrace
068) a `ucetnictvi.vydane-objednavky-zbozi` (migrace 080), všechny `finance: false`,
převzaly uložené hodnoty `ucetnictvi.prijate-faktury`: kdo vidí faktury
dodavatelů, vidí i jejich nabídky a objednávky. Systém (`shop_id`, prázdný =
SEIL) je filtr seznamu a řídí se jím rozsah e-shopů (`src/rozsah-eshopu.js`):
omezený člověk vidí jen doklady svých e-shopů a bez e-shopu nezaloží nic.
Objednávky zboží leží pod adresou objednávek práce (ta je `adminOnly`
a `bezEshopu`); strážce bere nejdelší shodu cesty, takže `/zbozi` hlídá vlastní
klíč. V menu je jediná položka Vydané objednávky: položka zboží má v katalogu
`menuPod` a do menu jde pod svým názvem „Vydané objednávky – zboží“ jen tomu,
kdo práci nevidí. Kdo vidí obojí, má nad seznamy přepínač Vše / Práce / Zboží
(`views/includes/vydane-objednavky-druh.ejs`) a na `/ucetnictvi/vydane-objednavky`
přehled Vše (sekce Vydané objednávky níže). Seznam zboží má na začátku řádku
logo e-shopu, objednávka bez systému faviconu SEIL (`views/includes/doklad-logo.ejs`);
`?nova=1` otevře okno Nová objednávka (nabídka v přehledu Vše).

| Route (tři agendy, `/ucetnictvi/vydane-poptavky`, `/ucetnictvi/prijate-nabidky` a `/ucetnictvi/vydane-objednavky/zbozi`) | Popis |
|---|---|
| `GET …` | Seznam: záložky podle stavu (poptávky Otevřené, Zodpovězené, Zrušené, Vše; nabídky Nové, Schválené, Odmítnuté, Vše; objednávky Otevřené, Dodané, Zrušené, Vše), hledání (`?q=` číslo dokladu i navázaného dokladu, u objednávky i číslo vydané nabídky Q a přijaté objednávky e-shopu, předmět, číslo dodavatele, název a IČO dodavatele), filtr systému (`?system=` id, `seil`), stránkování |
| `POST …/vytvorit` | Modál Nová poptávka / nabídka / objednávka: předmět (povinný), dodavatel z CRM (`vyber.js`), systém, měna, termín. Objednávka bez dodavatele a se systémem převezme dodavatele zboží e-shopu (`shops.dodavatel_crm_company_id`). Číslo z roční řady, 303 na detail v úpravách |
| `GET …/:id` | Detail na záložkách (od 16. 12. 2026, karty pod sebou): první záložka Poptávka / Nabídka / Objednávka (Položky, Co poptáváme / Podmínky nabídky, Dodavatel, Vyřízení, u poptávky a nabídky Navázané doklady; tužka jen tady, režim úprav otevře vždy ji), u objednávky `?tab=objednavky` Přijaté objednávky s rozpadem Do objednávek a skladu a `?tab=faktury` Přijaté faktury s Navázanými doklady, pak `?tab=prilohy` a `?tab=historie` (Historie a Smazání). Vydaná objednávka s e-shopem má v Položkách sloupce **Objednáno** (kusy řádku ze všech navázaných přijatých objednávek bez stornovaných, shoda kódu řádku s kódem dodavatele nebo SKU položky) a **Skladem** (na skladě One SEIL teď přes vazby SKU a kód karty, děleno násobkem vazby; `–` bez karty nebo když je sklad e-shopu Vypnutý), `src/radky-vo.js`. Pod názvem řádku **štítky objednávek** `#číslo` (odkaz na přijatou objednávku s právem a v rozsahu): navázané objednávky bez stornovaných, jejichž položka patří řádku (stejné párování jako Objednáno); text „obj. #…“ z poznámky řádku se pak na obrazovce ani v poli poznámky neukazuje (zadání 17. 12. 2026). **Řádky z katalogu** (zadání 17. 12. 2026, `src/katalog-vo.js`): objednávka s e-shopem, který má katalog v One SEIL (sortiment Dílny: varianty, název jako na dokladu webu „Značka Produkt - Odstín (č. 123)“; Toneráčku: produkty bez akčních kupónů), má v editoru místo názvu a kódu rozbalovací výběr s hledáním (`public/js/vyber.js`, hledá se v názvu, kódu dodavatele i SKU); kód řádku je kód dodavatele, jinak SKU (jako u Objednat u dodavatele), sloupec Kód dodavatele je jen ke čtení a po výběru se hned ukážou štítky a Objednáno. Katalog stáhne skript editoru až při otevření úprav. Původní řádek, který v katalogu není, zůstává první volbou. Objednávka bez e-shopu nebo e-shop bez katalogu píše dál volný text |
| `POST …/:id` | Uložení hlavičky i řádků jedním režimem úprav, pod zámkem dokladu; řádek bez názvu se neuloží, křížek ✕ u řádku ho v úpravách vyprázdní a skryje (Zrušit úpravy ho vrátí). Vydaná objednávka s katalogem e-shopu (podle vybraného systému): nový řádek s kódem mimo katalog (a nový řádek bez kódu) odmítne celé uložení `?error=mimoKatalog&upravit=1` dřív, než se cokoli zapíše; řádek, který doklad už měl (stejný kód, bez kódu stejný název), projde (`radekMimoKatalog`) |
| `GET /ucetnictvi/vydane-objednavky/zbozi/:id/katalog` | Katalog e-shopu objednávky pro výběr řádků (`katalogVo`): JSON `{ polozky: [[kód, název, SKU?], …] }` seřazený podle názvu, SKU jen když se liší od kódu; `ETag` podle verze sortimentu (`"s<shop>-<verze>-vo"`), `Cache-Control: private, no-cache`, shoda `If-None-Match` = 304; bez katalogu 404. Strážce hlídá právo zboží a rozsah |
| `POST …/:id/prilohy`, `…/:id/prilohy/:pid/smazat` | Přílohy (PDF nabídky, ceník, specifikace), soubor pod náhodným jménem `nakup-<16 hex>`; návrat na `?tab=prilohy` |
| `POST …/:id/smazat` | Smazání i s řádky, historií a přílohami (soubory z disku až po commitu); odmítnutí vrací na `?tab=historie&smazatError=…#smazani` |
| `POST /ucetnictvi/prijate-nabidky/z-poptavky/:id` | „Vytvořit přijatou nabídku“ z vydané poptávky (`:id` je id poptávky) |
| `POST /ucetnictvi/vydane-objednavky/zbozi/z-nabidky/:id` | „Vytvořit vydanou objednávku“ z přijaté nabídky (`:id` je id nabídky) |
| `POST /ucetnictvi/vydane-objednavky/zbozi/:id/faktury` | Přiřadit přijatou fakturu (`faktura`) k objednávce (migrace 083); navíc právo `ucetnictvi.prijate-faktury` (jinak 403) a faktura v rozsahu; návrat na `?tab=faktury` |
| `POST /ucetnictvi/vydane-objednavky/zbozi/:id/faktury/:fid/odebrat` | Odebrat přijatou fakturu z objednávky |
| `POST /ucetnictvi/vydane-objednavky/zbozi/:id/ceny-z-katalogu` | Doplnit nákupní ceny z katalogu: řádkům bez ceny s kódem cena varianty katalogu e-shopu (`doplnCenyZKatalogu`), `?saved=ceny`, nic nenalezeno `?error=cenyNic`, zrušená `?error=zrusena`, e-shop bez katalogu `?error=bezKatalogu` |

**Stavy.** Vydaná poptávka: Rozpracovaná, Odeslaná, Zodpovězená, Zrušená.
Zodpovězenou ručně nastavit nejde, vzniká přijatou nabídkou a dokud nabídka
existuje, stav poptávky je zamčený. Přijatá nabídka: Nová, Schválená,
Odmítnutá. Platnost (`plati_do`) je jen upozornění u Nové nabídky. Vydaná
objednávka: Rozpracovaná, Objednaná, Dodaná, Zrušená, všechny ručně; termín
dodání `dodat_do`. Doklad jde upravit v každém stavu, změna stavu jde do
historie.

**Vytvořit přijatou nabídku** (`vytvorPrijatouNabidku`): POST je pod adresou
přijatých nabídek, strážce hlídá Přijaté nabídky a routa navíc chce Vydané
poptávky (poptávku čte a zamyká), jinak 403. V jedné transakci zamkne poptávku
`FOR UPDATE`. Když nabídka už je, vrátí ji (dvojí klik, souběh; jedna nabídka na
poptávku hlídá i částečný UNIQUE). Zrušená poptávka nabídku nevytvoří. Jinak
zkopíruje předmět, dodavatele, kontakt, systém, měnu, přepínač DPH a řádky bez
cen, poptávku přepne na Zodpovězená a zapíše událost na obou. Nabídka jde
založit i bez poptávky (dodavatel ji poslal sám).

**Vytvořit vydanou objednávku** (`vytvorVydanouObjednavku`): totéž o krok dál.
POST je pod adresou objednávek zboží (strážce hlídá zboží), preHandler chce
právo Přijaté nabídky. Zamkne nabídku, existující objednávku vrátí, odmítnutá
nabídka objednávku nevytvoří. Zkopíruje dodavatele, kontakt, systém, měnu,
přepínač DPH, předmět a řádky **i s cenami**, nabídku Nová přepne na Schválená
a zapíše událost na obou. Objednávka jde založit i bez nabídky.

**Z expedice do skladu** (migrace 082, rozhodnutí majitele 13. 12. 2026):
Toneráček objednává u TOP tím, že sklad dostane e-mail expedice. E-shop
s `shops.expedice_objednavka` proto ke každému odeslanému běhu (automat,
tlačítko na detailu, hromadné odeslání vybraných) dostane vydanou objednávku
zboží: `zalozObjednavkuZExpedice` v `src/expedice.js` sestaví řádky
(`radkyObjednavkyDodavateli`) a zapíše je přes `zalozObjednavkuDodavateli`
v `src/nakupni-doklady.js`. Předmět „Expedice do skladu <datum>“, stav
Objednaná, datum podle `email_sent_at`, dodavatel zboží e-shopu, v textu komu
a kdy e-mail odešel a čísla přijatých objednávek. Řádky jsou po kódu dodavatele
(stejný řádek jako v e-mailu skladu) sečtené přes objednávky, cena je nákupní
cena položky (`cost_price` za kus). Ceny jsou bez DPH, s DPH jen když všechny
nákupní ceny s DPH jsou; položka s opačným příznakem cenu nedostane a nese ji
v poznámce. Poznámka řádku říká, ze kterých objednávek je. Přijaté objednávky
jsou ve vazební tabulce `nakupni_doklady_objednavky`: detail objednávky
e-shopu je ukazuje v řádku „U dodavatele“, detail vydané objednávky kartou
Přijaté objednávky (odkaz jen s právem `ucetnictvi.objednavky` a e-shopem
v rozsahu).

**Objednat u dodavatele** (etapa E2, `src/objednat-u-dodavatele.js`, bez
migrace): hromadná akce v liště Přijatých objednávek, jen s právem
`ucetnictvi.vydane-objednavky-zbozi`. Z vybraných objednávek vznikne za každý
e-shop jedna vydaná objednávka ve stavu Rozpracovaná, předmět „Z přijatých
objednávek <datum>“, přes `zalozObjednavkuDodavateli`. **Dodavatele** vybírá
lišta (rozhodnutí majitele 16. 12. 2026): výběr `dodavatel` s firmami CRM
v rozsahu (`dodavateleKVyberu`), prázdná volba = dodavatel zboží e-shopu
(`shops.dodavatel_crm_company_id`). Firmu mimo rozsah nebo neexistující
odmítne `overDodavatele` (`?error=objednat-dodavatel`, nic nevznikne). Jedna objednávka bez chyby otevře
rovnou svůj detail (`?saved=zObjednavek`), jinak se akce vrací do seznamu
s hláškou (`objednano`, `vynechano`, `skladem`, `chyba` v adrese, texty jen
z `DUVODY_VYNECHANI` a `CHYBY_OBJEDNANI`). Když akce některé objednávky
označila jako skladem (viz *Zboží skladem* níž), vrací se do seznamu i s jednou
založenou VO: hláška `data-skladem` je vyjmenuje („Zboží je skladem, objednávat
nic není potřeba – Připraveno k odeslání: #…“), jen ty, které značku pořád mají.
Počty:

- E-shop se schématem sortimentu Dílny (`sortiment_eshopu.schema_webu =
  'dilna'`) bral do přepnutí skladu do One SEILu plán balení z webu. Dílna
  jde od 18. 12. 2026 dalším bodem a tahle cesta se odstraní spolu s plánem
  zbytků na webu: `POST ${url}/api/orders/plan-objednavky` s `x-webhook-secret`
  (`shops.webhook_secret`) a `{ orderNumbers }`, jen čtení (web Dílny
  `src/app/api/orders/plan-objednavky/route.ts`, commit 617cc30, nasazeno
  13. 12. 2026; v Cloudflare ve výjimce Skip vedle `odepsat-sklad`). Řádky `objednat` (celá balení) se sečtou po kódu
  dodavatele, odstíny bez známého balení (`bezBaleni`) jdou zvlášť
  s poznámkou „neznámé balení, doplňte počet“. Cena je `cost_price` položky
  se stejným SKU, jinak nákupní cena varianty z katalogu e-shopu v One SEILu
  (`cenyZKatalogu`: `sortiment_zaznamy`, tabulka `varianty`, podle SKU,
  pak podle kódu dodavatele, jen když mají varianty jedinou cenu; bez DPH je
  `nakupCenaDph ÷ 1,21`). Web Dílny `costPrice` neposílá, proto katalog.
  Objednávka, jejíž plán bere zbytek balení z objednávky,
  která v žádné nezrušené vydané objednávce není, dá upozornění do poznámky.
  **Zbytek balení z plánu webu** (`zeZbytku`, `vazbyZbytku`, jako
  `prevedZbytek` po přepnutí): objednávka se naváže na VO, která balení
  nese, ať je po Dorazilo té VO Připraveno k odeslání. Zdroj v zakládané VO
  s řádkem téhož SKU → objednávka jde do ní (bez vlastních řádků s řádkem
  poznámky „Jen ze zbytku balení“ a bez vynechání), zdroj ve starší nezrušené
  VO s řádkem kódu zbytku (SKU nebo kód dodavatele z plánu a položek obou
  objednávek) → vazba k ní s událostí `navazani` na té VO, objednávka bez
  vlastních řádků se vrátí jako „už ve VO“. Taková vazba nese kódy zbytku
  (`nakupni_doklady_objednavky.kody_zbytku`, migrace 099, další kód se jen
  přidá, vazbu s celým zbožím nechá): VO zdroje je u dodavatele jen za ty
  kódy, ne za celé zboží objednávky (*Vazba jen kvůli zbytku balení* níž).
  Zahrnutá objednávka se zbytkem ze starší VO má vazbu na obě (Objednáno,
  dokud nedorazí obě). Objednávka, jejíž vlastní řádky už jsou ve VO (z plánu
  „už ve VO“), se k VO zdroje zbytku naváže stejně, jen zbytkovou vazbou
  s kódem: ke starší nezrušené VO s řádkem kódu i k zakládané VO, která
  balení nese (vlastní řádky v ní nemá); vrátí se jako „už ve VO“ s čísly
  svých VO a starších VO zdroje (zakládaná VO v tom čísle není, navázání
  ukazuje událost `navazani` na ní). Zápis je
  v transakci akce: zámky i těchto objednávek, pak `FOR UPDATE` VO zdroje
  i nezrušených VO, na které mají objednávky běhu vazbu s celým zbožím,
  a teprve potom kontrola vazeb; mezitím zrušená VO zdroje → souběh.
  Smazání a zrušení VO zamyká jen VO: vlastní VO tak nezanikne mezi
  kontrolou a zápisem zbytkové vazby (ta by vznikla bez příznaku smíšené,
  F2P-RA-1), smazání doběhne dřív (souběh) nebo počká na konec běhu.
  Uváznutí s doplněním rozpadu (zamkne VO, pak čeká na objednávku) vrátí
  Postgres jako 40P01 a běh skončí souběhem, ne chybou serveru. Objednávka, které plán webu nedá nic
  k objednání ani ze zbytku balení, dostane značku „skladem“ (*Zboží skladem*
  níž); zbytek ze zdroje bez VO nebo objednávka bez zboží značku nedostane.
  Plán s chybou odpisu se vezme s upozorněním (web podle něj počítá zbytky).
  Když web neodpoví nebo odmítne tajemství, objednávka e-shopu nevznikne.
- Dílna po přepnutí (sortiment `zdroj = 'one-seil'`, sklad v Evidenci a výš
  s „faktury od“; etapa R4 = E5, `src/plan-nakupu.js`, rozhodnutí majitele
  14. 12. 2026) se webu neptá. Po kartách vazeb SKU projdou všechny živé
  objednávky bez výdejky od nejstarší (výběr jako Skladem pro web): kusy
  krytá VO se nepočítají, pak sklad (na skladě − rezervace), pak zbytky balení
  na cestě (VO Rozpracovaná a Objednaná, od nejstarší). Vybraná objednávka,
  která dostane zbytek, dostane řádek rozpadu té VO a vazbu na ni s kódem
  zbytku (`prevedZbytek`, zbytek se zmenší, událost na VO); celá krytá
  zbytkem se vynechá jako „už ve VO“, celá krytá skladem dostane značku
  „skladem“ (zdroj `sklad`, *Zboží skladem* níž). Bez nových kusů (zbytek na
  cestě a sklad stačí) se její zbytkové vazby na VO z rozpadu změní na celé
  (`zbytkyNaCele`) a vrátí se jako „už ve VO“. Zbytek potřeby jde do
  nové VO po kódu dodavatele, zaokrouhlený nahoru na `baleniDodavatele`
  varianty (neznámé balení: počet beze změny s poznámkou); záporný stav karty
  se přidá navíc. Nová VO má rozpad uložený hned (objednávky + zbytek do
  skladu). SKU bez skladové karty jde do VO, jak bylo objednané, s upozorněním.
  Všechno v jedné transakci: zámky vybraných objednávek, pak VO e-shopu se
  zbytky (`FOR UPDATE`, pořadí id), VO bez rozpadu ho dostanou z návrhu.
  Zapíná se zároveň s výpočtem Skladem pro web (R3).
- Ostatní e-shopy berou položky, jak byly objednané (`radkyObjednavkyDodavateli`
  jako objednávka z expedice). Volnou zásobu skladu One SEIL akce zatím
  neodečítá (rozhodnutí 2 platí s E5).

**Zboží skladem** (opravy fáze 2 po kontrole 17. 12. 2026, migrace 099):
objednávka se zbožím (aspoň jedna položka mimo dopravu a platbu), které akce
nenašla nic k objednání ani ze zbytku balení a která nemá platnou vazbu na
nezrušenou VO, dostane značku v `objednavky_vykryte_skladem` (jeden řádek
na objednávku: zdroj `plan-webu` nebo `sklad`, zboží v `detail`, kdo a kdy).
Stav skladu je pak Připraveno k odeslání s textem „Zboží je skladem (zjištěno
při Objednat u dodavatele d. m. v H:MM) – připraveno k odeslání zákazníkovi“
(u zakázky na míru „– příze jde pletařce“; pražský čas, `skladem_at` v `objednavkySeStavemSkladu`
a `objednavkyVsechEshopuSeStavemSkladu`) v seznamu, na detailu, v čipu,
filtru, dlaždici i výběru hromadných akcí (všechno bere `sklad_stav`).
Vlastní nezrušená VO má vždy přednost (Objednáno, po Dodané text podle ní),
storno a ostatní podmínky zaplacení vyhrají jako u každého stavu, Toneráček
a e-shop se skladem ji nevezmou (`bezSkladuSql`), e-shop bez plánu webu ji
nedostane. Další běh, který objednávku dá do VO, naváže na zbytek, nebo zjistí,
že ji plán nevykryl, značku smaže; opakovaný běh se skladem obnoví čas. Zápis
i mazání jsou v transakci akce pod zámky objednávek a s kontrolou
`podpisVazeb` (dva souběžné běhy: stejný plán dá jednu značku, běh, který
mezitím objednával, skončí souběhem nebo značku smaže).

**Vazba jen kvůli zbytku balení** (migrace 099, `kody_zbytku`): neprázdné
kódy = objednávka je na VO jen kvůli zbytku balení těch kódů (navazZbytky
před přepnutím, prevedZbytek po něm), prázdné = vazba s celým zbožím
(ručně, z expedice Toneráčku, zakládaná VO; stávající vazby po migraci).
`objednaneKody` u zbytkové vazby počítá jen řádky jejích kódů. Smíšená
(`nakupni_doklady_objednavky.smisena`, migrace 099) je zbytková vazba
objednávky, která má vazbu s celým zbožím na nezrušenou VO (vlastní zboží
u dodavatele, `vlastniVoSql` v `src/expedice.js`), ať ta VO vznikla dřív,
v témže běhu, nebo později než zbytková vazba (3. kolo oprav po kontrole
17. 12. 2026). Příznak se odvozuje ze stavu objednávky: `oznacSmisene` ho
na konci každého běhu akce (před přepnutím i po něm, i když běh nic
nezaloží) zapíše zbytkovým vazbám všech objednávek, které běh zamyká
a které takovou vazbu v tu chvíli mají, a `navazZbytky` i `prevedZbytek` už při vložení
nebo rozšíření vazby. Smíšená vazba smíšená zůstane, dokud ji `zbytkyNaCele`
nezmění na celou. Zbytková vazba platí (`ucinnaVazbaSql`, stav skladu
i `objednaneKody`), když má objednávka aspoň jednu vazbu s celým zbožím na
nezrušenou VO, nebo žádnou vazbu s celým zbožím nemá a vazba není smíšená.
Smíšená objednávka je tak po zrušení i po smazání své vlastní rozpracované VO
(smazání vezme vazbu s celým zbožím kaskádou, příznak zůstane) zase
K objednání (řádek, čip, filtr, dlaždice i detail) a nová akce založí VO
s jejími vlastními kódy; Připravená je až po Dodané všech jejích VO. Čistě
zbytková (bez vazby s celým zbožím, když akce běžela) dál sleduje VO zdroje.
Když běh smíšené nic do nové VO nedá (plán dá všechno ze zbytku, nebo
zbytek a sklad stačí), změní jí zbytkové vazby na nezrušené VO, které bez
vlastní VO neplatí, na celé (`zbytkyNaCele`) a objednávka je sleduje;
zbytková vazba, kterou týž běh přidal k jiné VO, je pak smíšená (VO
s vazbou změněnou na celou je od té chvíle vlastní).

Ruční přidání objednávky k VO (vazba s celým zbožím mimo akci) příznak
nemění, jako ve 2. kole oprav: dokud s objednávkou akce znovu nic nezapíše,
zrušení ruční VO ji vrátí do K objednání a smazání ruční VO do sledování
VO zdroje. Další běh akce, který s objednávkou něco zapíše (VO, vazbu ze
zbytku, značku), příznak dopočítá podle stavu a zrušení i smazání pak dají
totéž. Pokrytí po položkách stav skladu
nesleduje (rozhoduje majitel): po smazání řádku VO ✕, po zrušení nebo
smazání VO, která je zdrojem zbytku, ani u víc VO na jedné objednávce.

**Víc VO na jednu přijatou** (rozhodnutí majitele 16. 12. 2026, dodávka od
víc dodavatelů): přijatá objednávka už navázaná na nezrušenou VO jde vybrat
znovu a nová VO dostane jen zboží, které v žádné nezrušené VO té objednávky
ještě není (`objednaneKody`: kódy řádků VO proti kódu dodavatele nebo SKU
položky; u plánu webu se stejně filtrují řádky plánu, `kryte`). Postup: první
VO dostane všechno, řádky, které dodavatel nedodá, se v ní smažou ✕, a nový
výběr s jiným dodavatelem vezme zbytek. Poznámka VO u takové objednávky
napíše, že sem šlo jen zbylé zboží a ze kterých VO. Zrušená VO kódy uvolní.

Vynechá se stornovaná objednávka (tlačítko ji ve výběru nepočítá), objednávka,
jejíž zboží už celé je ve VO („už ve VO“ s čísly VO), u plánu webu objednávka bez plánu
(nezaplacená, před 29. 11. 2026), s běžícím odpisem, s chybou bez plánu a ta,
která nic objednat nepotřebuje. Vynechaná se nenaváže a jde vybrat znovu;
poznámka objednávky vypíše zahrnuté i vynechané s důvodem. Web se ptá mimo
transakci, transakce pak zamkne vybrané objednávky (u plánu webu i jejich
nezrušené VO s celým zbožím a VO zdroje zbytku) a znovu ověří, že se
jejich VO mezitím nezměnily (`podpisVazeb`, jinak chyba „souběh“ a nic
nevznikne). Seznam ukazuje ve sloupci Sklad čísla vydaných objednávek (`data-u-dodavatele`)
a zaškrtnutí podle `data-objednat` počítá jen objednávky, které jde objednat.

**Stav skladu po objednání** (rozhodnutí majitele 16. 12. 2026, bez migrace):
Dílna Vlněnka už nic do skladu neposílá. Vydanou objednávku pošle dodavateli
ručně a po přijaté faktuře v Dorazilo zkontroluje, že dorazily všechny
položky. Sloupec Sklad (`sklad_stav`, `stavZPodminky` v `src/expedice.js`) to
odvozuje z vazeb `nakupni_doklady_objednavky`; do `warehouse_sent_at` ani
`warehouse_hold_reason` se kvůli tomu nic nezapisuje. E-shop bez skladu je
e-shop s vypnutým přepínačem *Objednávka u dodavatele* a bez adresy skladu
(`bezSkladuSql`: Dílna Vlněnka, Osami, ISVANA), odesílá zákazníkům sám
a nikdy nemá Čeká na sklad ani Nešlo do skladu. Stavy navíc:

- **K objednání u dodavatele** (`k_objednani`): e-shop bez skladu, objednávka
  je zaplacená, není v otevřené ani dodané vydané objednávce (zrušená ji
  uvolní, zbytková vazba se počítá jen platná, `ucinnaVazbaSql`) a nemá značku
  „skladem“. Detail radí akci Objednat u dodavatele v seznamu. Dobírka sem
  patří nezaplacená (zákazník platí při převzetí), text proto začíná
  „Dobírka –“ místo „Zaplaceno –“.
- **Objednáno do skladu** (`objednano`): e-shop s vypnutým přepínačem
  (i s adresou skladu) a zaplacená objednávka v otevřené vydané objednávce
  zboží, Rozpracované nebo Objednané (`STAVY_OTEVRENE_VO`
  v `src/nakupni-doklady.js`, `objednanoDoSkladuSql`). Expedice ji do skladu
  nepošle (`podminkaKExpedici`), ani tlačítkem, ani hromadně. Detail vypíše
  čísla a stavy otevřených vydaných objednávek; když má některá přiřazenou
  přijatou fakturu bez své příjemky (`nakupyKObjednavce`: `fakturaId`,
  `cekaNaDorazilo`), řádek U dodavatele vyzve k potvrzení dodávky a s právem
  `obchod.sklad` přidá odkaz 📦 Dorazilo (`/obchod/sklad/dodavka?faktura=…`).
- **Připraveno k odeslání** (`naskladneno`): e-shop bez skladu, vydaná
  objednávka je Dodaná, nebo bez nezrušené VO se značkou „skladem“ (text
  „Zboží je skladem (zjištěno při Objednat u dodavatele …)“, *Zboží skladem*
  výš); u zakázky na míru příze jde pletařce, ne zákazníkovi. Detail vypíše
  kusy, které při dodávce chyběly
  (otevřený problém `dodavka-chybi`, `chybejiciKObjednavce`
  v `src/dodavka-nakupu.js`).
- **Vyřízeno** (`vyrizeno`): e-shop bez skladu, objednávka je Vyřízená.

Pořadí: odesláno do skladu, vyřízeno, objednáno, připraveno, k objednání,
nešlo do skladu, čeká na sklad, jinak do skladu nejde. Do skladu nejde
i objednávka přijatá před pražskou půlnocí začátku expedice: „Přijata před
spuštěním expedice – …“ píše jen zaplacená (nebo dobírka), příznak
`pred_spustenim` počítá SQL toutéž podmínkou zaplacení (`predSpustenimSql`),
stará nezaplacená píše Nezaplaceno (Dílna „Nezaplaceno – čeká na platbu“,
Toneráček „Nezaplaceno – do skladu nejde“). Objednávka v otevřené
i dodané vydané objednávce je tedy Objednáno do skladu: u objednávky ve víc
vydaných objednávkách (různí dodavatelé, *Objednat u dodavatele*) je
Připraveno k odeslání až po Dodané poslední z nich a řádek Sklad vypíše jen
ty, na které se ještě čeká. Přiřazení přijaté faktury (karta Vydané
objednávky na faktuře, záložka Faktury vydané objednávky, i jedna faktura
k víc objednávkám) stav nemění, přidá jen výzvu k Dorazilo; vydaná
objednávka je Dodaná až po Dorazilo (nebo ručně). Pokrytí zboží stav nehlídá:
když řádek z vydané objednávky zmizel (✕) a do jiné nešel, nebo je ta druhá
Zrušená, je po Dodané první objednávka Připraveno k odeslání. U e-shopu s adresou
skladu a vypnutým přepínačem vrátí Dodaná objednávku do Čeká na sklad
a expedice ji pošle. Toneráček (přepínač zapnutý, vydaná objednávka vzniká
až z odeslané expedice) má stavy beze změny. Čipy nad seznamem, volby filtru
Sklad a značky dlaždic e-shopů ukazují K objednání, Objednáno do skladu,
Připraveno k odeslání, Čeká na sklad a Nešlo do skladu. Ikony, barvy a texty
seznamu i detailu má čistý modul `src/stav-skladu.js`; důvod u Nešlo do skladu
bere oběma z `duvod_skladu`, který routa doplní (`textDuvoduSkladu`, po
nejistém výsledku balíku text `balik-nepotvrzen`, viz *Automatická expedice
do skladu*). Po nejistém výsledku bez čísla zásilky doplní routa i
`balik_nejisty` (seznam čte `podani_baliku.kod` i u čekajících bez čísla
zásilky): Čeká na sklad pak nic neslibuje a řádek Sklad, tooltip seznamu
i okno Vyřízena řeknou jednou větou (`skladPoNejistem`), že do skladu
nepůjde, dokud balík nepodá ikona, a expedice ho sama nepodá a objednávku
zadrží. Detail takové objednávky, čekající i zadržené, nemá tlačítko
Odeslat do skladu: ruční běh by ji jen zadržel a skladu nic neposlal.

**Přijaté faktury k objednávkám** (migrace 083, rozhodnutí majitele 13. 12.
2026): přijaté faktury nemají položky, jen hlavičku a PDF. Přiřazením
k vydané objednávce zboží je faktura dostane. Vazba je M:N
(`nakupni_doklady_faktury`): jedna faktura TOP bývá za víc dní expedice,
objednávka může být fakturovaná po částech. Přiřazuje se z obou stran:
na detailu objednávky karta **Přijaté faktury** s výběrem faktur od
dodavatele objednávky (stejné IČO přes `ico_klic`, bez IČO stejný název;
objednávka bez dodavatele nabídne všechny, nejvýš 200 nejnovějších), na
detailu přijaté faktury karta **Vydané objednávky** se zaškrtávacím seznamem
objednávek téhož dodavatele (napřed ty bez faktury, zrušené ne) a s rozbalitelnými
položkami sečtenými po kódu, názvu a ceně. Obě karty srovnají součet
objednávek se základem faktur (`srovnaniNakupuAFaktur`, objednávky s DPH
s celkovou částkou; rozdíl pod 1 Kč sedí). Když je některý doklad navázaný
i jinam, srovnání je jen orientační; při různých měnách nebo dokladech,
které člověk nevidí, se nesrovnává. Přiřadit a odebrat smí jen ten, kdo má
obě práva (Přijaté faktury a Vydané objednávky zboží) a oba doklady
v rozsahu e-shopů; kdo má jen jedno, vidí na kartě druhé strany číslo bez
odkazu a částky. Zrušená objednávka fakturu nedostane, objednávku s fakturou
smazat nejde (nejdřív odebrat), smazaná faktura vazbu zruší. Přiřazení
a odebrání jde do historie objednávky. Zámky: faktura `FOR SHARE`, pak
objednávky podle id `FOR UPDATE`, stejně jako smazání objednávky. Řetěz
dokladů pokračuje za objednávkou přijatými fakturami a jejich příjemkami
a objednávka bez faktury nabídne další krok Přiřadit fakturu. Seznam
objednávek má značku Vyfakturováno a hledání najde objednávku i podle
čísla faktury (interní, z POHODY i dodavatele). Příjemka Naskladnit
k faktuře se z přiřazených objednávek předvyplní (Obchod → Sklad).

**Vydaná nabídka zákazníkovi** (jen objednávka, pole `nabidka`): číslo Q26-…,
ze kterého zboží vychází, ukládá se jako `nabidka_id`. Nové číslo musí patřit
nabídce, kterou uživatel smí vidět (`nabidkaPodleCisla` v `src/nabidky.js`),
jinak chyba a nic se neuloží. Číslo beze změny vazbu nechá, prázdné ji zruší.
Totéž pole má i objednávka práce.

**Řádky** (`radkyNakupu`): název, kód, počet (desetinný, nejvýš tři místa,
prázdný = 1), jednotka, cena za jednotku (nabídka a objednávka, nejvýš dvě místa,
prázdná = bez ceny), poznámka. Desetinná čárka i tečka, mezery se zahodí.
Řádek bez názvu se neuloží, tím se maže. Součet se počítá v haléřích a ukládá
se jen řádek, ne součet. Ceny dodavatele jsou výchozí bez DPH, přepínač
„ceny s DPH“ mění jen popisek součtu. Měny CZK, EUR, USD; starší jiná měna
při Uložit beze změny zůstane.

**Dodavatel.** Firma z CRM (všechny firmy ve výběru s hledáním), kontaktní
osoba jen z kontaktů vybrané firmy. Nový kontakt jiné firmy se neuloží (zůstane
prázdný), kontakt beze změny zůstane, pokud se nezměnila firma. Bez firmy není
ani kontakt.

**Mazání.** Doklad s následníkem smazat nejde (`ON DELETE RESTRICT`): poptávku
s nabídkou ani nabídku s objednávkou. Přijatou nabídku jen ve stavu Nová,
vydanou objednávku jen Rozpracovanou a bez přijaté faktury. Smazání nabídky vrátí poptávku ze
Zodpovězené na Odeslanou, smazání objednávky stav nabídky nemění, jen zapíše
událost. Pořadí zámků je všude předchůdce, pak doklad.

**Navázané doklady** na všech detailech sdílenou kartou
(`views/includes/navazane-doklady.ejs`, `retezNakupu`): celý řetěz poptávka →
nabídka → objednávka, u objednávky před ním vydaná nabídka zákazníkovi.
Doklad agendy, kterou uživatel nevidí, má jen číslo bez odkazu. Pod posledním
dokladem je další krok: tlačítko jen s právem cílové agendy, jinak důvod.

**Hledání** (`src/hledani.js`): skupiny `vydane-poptavky`, `prijate-nabidky`
a `vydane-objednavky-zbozi` hledají týmiž sloupci jako seznam
(`hledaniNakupu`) a odkaz „Všechny v seznamu“ otevře záložku Vše.

Mimo rozsah: odeslání vydané poptávky nebo objednávky e-mailem, porovnání
nabídek víc dodavatelů, DPH po řádcích, záložka Nákup v CRM, zápis položek
do samotné faktury (POHODA dál dostává jen hlavičku). Hromadná objednávka
je další etapa (viz plán výše).

---

## Vydané objednávky (`src/routes/vydane-objednavky.js`)

Dřív Fakturační podklady v Lidé & Kultura, od 29. 11. 2026 v Účetnictví a s možností
založit nový záznam, upravit ho a smazat. Od 30. 11. 2026 nese i firmu z CRM
(`crm_company_id`), pro kterou se práce dělá. Data zůstala v `hr_work_reports`
(s `hr_work_report_projects` a `hr_work_report_locations`), dotazy jsou v `src/hr.js`.
Položka katalogu `ucetnictvi.vydane-objednavky` je `adminOnly`, protože částky jsou
výdělky konkrétních lidí. Migrace 054 na ni převedla uložená práva z `lide.podklady`.

| Route | Popis |
|---|---|
| `GET /ucetnictvi/vydane-objednavky` | Kdo vidí i zboží: přehled Vše (práce i zboží, jen hledání `?q=`). Jinak a s `?druh=prace` seznam práce s filtrem (hledání v označení, číslech zakázek, firmě a čísle faktury; člověk, firma, stav) a modalem nové objednávky (`?nova=1` ho otevře) |
| `POST /ucetnictvi/vydane-objednavky/vytvorit` | Založení, multipart: pole a soubory `rozpis` a `doklady` |
| `GET /ucetnictvi/vydane-objednavky/:id` | Detail v režimu úprav |
| `POST /ucetnictvi/vydane-objednavky/:id` | Uložení všech polí formuláře |
| `POST /ucetnictvi/vydane-objednavky/:id/prilohy` | Nahrání dokladů zvoleného druhu |
| `POST /ucetnictvi/vydane-objednavky/:id/smazat` | Smazání i s doklady, jen bez překážky |
| `GET /lide/podklady`, `/lide/podklady/:id` | 301 na nové adresy, i s filtrem (seznam na `?druh=prace`) |

- Čísla zakázek jsou v jednom poli oddělená čárkou, lokality po řádcích ve tvaru
  „Město, Země“ (země za poslední čárkou). Uložení oba seznamy přepíše celé.
- Číslo vydané faktury: existuje-li faktura toho čísla (`type = 'issued'`), objednávka
  se na ni naváže, jinak zůstane jen číslo a detail ho ukáže s varováním. Pole ukazuje
  číslo navázané faktury; dokud ho nikdo nezmění, vazba i uložené `invoice_number`
  zůstávají, i když se faktura mezitím přečíslovala.
- Přílohy jen v druzích `rozpis_prace`, `vydajovy_doklad` a `vystavena_faktura`: mzdová
  kategorie by pod objednávkou obešla právo na Mzdy. Stahují se přes
  `/doklady/priloha/:id` s právem `ucetnictvi.vydane-objednavky`.
- Rozpis a poznámka se ukládají doslova, bez `trim()`, jinak by Uložit beze změny
  přepsalo rozpis převzatý z Airtable.
- Smazat nejde objednávku navázanou na vydanou fakturu (nejdřív smazat číslo faktury
  v úpravách) ani vyfakturovanou, ta patří do osobního účtu; jinak ji přepnout na Storno.
  Tlačítko je jen bez překážky, jinak karta K fakturaci řekne proč; totéž hlídá
  `prekazkaSmazani()` pod zámkem řádku. Soubory příloh se mažou až po zápisu a jen ty,
  na které neukazuje nic dalšího (`attachment_files`). Smazání jde do logu.
- Globální hledání má skupinu Vydané objednávky – práce (jen správce), hledá v týchž sloupcích
  jako filtr seznamu (`podminkaPodkladu()` v `src/hr.js`).
- Vydaná nabídka zákazníkovi (pole `nabidka`, migrace 080): číslo Q26-…, ze kterého
  práce vychází, jako předchozí krok řetězu; ověření stejně jako u objednávky zboží.
  Detail má odkaz na nabídku, když ji uživatel smí vidět.
- Od migrace 080 je to záložka Práce stránky Vydané objednávky. Kdo vidí i zboží,
  má nad seznamem přepínač Vše / Práce / Zboží (sekce Nákup výše).
- Přehled Vše (13. 12. 2026, `prehledVse`): kdo vidí i zboží, dostane na holé adrese
  práci i objednávky zboží (v rozsahu e-shopů) v jednom seznamu podle data, s logem
  na začátku řádku (práce a zboží bez systému faviconou SEIL). Hledání bere číslo,
  zakázku, předmět, firmu, člověka a číslo faktury. Tlačítko Nová objednávka nabídne
  Práce (`?druh=prace&nova=1`) nebo Zboží (`/zbozi?nova=1`). Filtr, Zrušit filtr,
  chyba založení i hláška po smazání vedou na `?druh=prace`.
- Detail vydané faktury má kartu Vydaná objednávka s objednávkami práce navázanými
  přes `invoice_id` (jen správce; datum vede na objednávku).

---

## Objednávky – Toneráček (`src/routes/toneracek.js`)

V menu Účetnictví se jmenují **Přijaté objednávky** (celkový přehled bez `?eshop=`
má týž nadpis), na rozdíl od Vydaných objednávek výše.

| Route | Popis |
|---|---|
| `POST /api/toneracek/orders` | Příjem objednávky (Bearer token auth) |
| `GET /api/toneracek/orders/by-number/:n` | Detail objednávky (autorizace přes `?email=`) |
| `PATCH /api/toneracek/orders/:id/payment-status` | Stav platby ze Stripe webhooků |
| `PATCH /api/toneracek/orders/:id/payment-method` | Změna způsobu platby po neúspěšné kartě |
| `GET /api/toneracek/orders/:id/payment-details` | Variabilní symbol, účet a zálohová faktura pro e-shop |
| `PATCH /api/toneracek/orders/:id/tracking` | Aktualizace tracking čísla |
| `GET /ucetnictvi/objednavky` | Seznam objednávek: bez parametru celkový přehled všech e-shopů (logo e-shopu v prvním sloupci), `?eshop=<slug>` jeden e-shop; nahoře dlaždice e-shopů. Filtry `?q=` (číslo, jméno, e-mail, telefon, číslo faktury, firma), `?produkt=` (název, SKU nebo kód dodavatele kterékoli položky, ILIKE s `%` a `_` doslova, nejvýš 200 znaků; požadavek majitele 21. 12. 2026), `?status=`, `?sklad=` |
| `GET /ucetnictvi/objednavky/:id` | Detail objednávky se záložkami (`?tab=ekonomika`, `doklady`, `poznamka`; Základní informace bez parametru, viz *Detail přijaté objednávky*); v záhlaví ikona balíku (`stavBalikuProDetail`) a výběr stavu, `?balik=<kód>` ukáže výsledek podání balíku |
| `POST /ucetnictvi/objednavky/:id/stav` | Změna stavu z výběru v záhlaví + automatická faktura; vrací se na záložku z těla (`tab`, ověřenou proti záložkám uživatele), `send_email` = e-mail o stornu; bez `status` (bez JavaScriptu, vybraný stav z e-shopu je vypnutá volba) beze změny zpět na detail, neznámý stav 400 |
| `POST /ucetnictvi/objednavky/:id/poznamka` | Interní poznámka (záložka Poznámka), vrací `?tab=poznamka&saved=1` |
| `POST /ucetnictvi/objednavky/:id/ekonomika` | Ruční nákup dopravy na záložce Ekonomika (`doprava_nakup`, Kč bez DPH, prázdné pole = stejně jako prodej); jen s `ucetnictvi.vydane-objednavky-zbozi` (jinak 403), chyba vrátí `?tab=ekonomika&error=doprava-nakup&upravit=1` |
| `GET /ucetnictvi/objednavky/:id/stitek` | Štítek Zásilkovny v PDF (stahuje se z Packety při každém načtení); číslo zásilky, které není číslem Zásilkovny (volný text z Airtable), dá 404 s vysvětlením |
| `POST /ucetnictvi/objednavky/:id/podat-balik` | Ikona balíku na detailu: web e-shopu založí zásilku (`podejBalik`, viz *Balík Zásilkovny po zaplacení*), výsledek v `?balik=<kód>`, záložka z těla (`tab`) zůstane |
| `GET /ucetnictvi/objednavky/export.csv` | Export CSV (tlačítko „↓ CSV“ v hlavičce seznamu): s `?eshop=<slug>` objednávky jednoho e-shopu, bez něj všech; ostatní filtry seznamu se neberou, jako u exportu faktur. Route je v `src/routes/accounting.js` |
| `POST /ucetnictvi/objednavky/expedice` | Ruční spuštění expedice do skladu; tlačítko „Odeslat expedici teď“ v seznamu jen u e-shopu s adresou skladu (Dílna ho od 16. 12. 2026 nemá) |
| `POST /ucetnictvi/objednavky/vybrane/expedice` | Hromadná akce: vybrané objednávky do skladu, jeden běh (a e-mail) na e-shop; `zpet` = adresa seznamu, kam se vrátit |
| `POST /ucetnictvi/objednavky/vybrane/stitky` | Hromadná akce: štítky vybraných objednávek, každý jako samostatné PDF A6 na šířku (volá se fetchem, JSON `stitky` se jménem souboru a PDF v base64, `bezStitku` = objednávky bez štítku) |
| `POST /ucetnictvi/objednavky/vybrane/objednat` | Hromadná akce Objednat u dodavatele (E2): rozpracovaná vydaná objednávka zboží za každý e-shop pro dodavatele z výběru `dodavatel` (firma CRM v rozsahu, prázdný = dodavatel e-shopu, neplatný `?error=objednat-dodavatel`), Dílna podle plánu balení webu; potřebuje i `ucetnictvi.vydane-objednavky-zbozi` (jinak 403) |
| `POST /ucetnictvi/objednavky/:id/sklad` | Zrušit označení odeslání do skladu (`akce=zrusit`, jiná akce 400), jen u e-shopu s adresou skladu (jinak 400); zpět `?saved=1` na Základní informace |

**Export CSV** má sloupce Číslo, Eshop, Zákazník, Email, Telefon, Celkem,
Měna, Stav a Datum (středník, uvozovky, BOM jako u faktur). Zákazník je
fakturační jméno a příjmení jako v seznamu, bez nich firma; Celkem je
`total_price` s desetinnou čárkou; Datum je den přijetí v pražském čase
(`prazskeDatum`), takže objednávka z 0:30 je v exportu týž den jako
v seznamu. Pořadí jako seznam (`created_at DESC, id DESC`). Text od
zákazníka, který začíná znakem vzorce (=, +, -, @, tabulátor, CR), dostane
apostrof (`bezVzorce` v `src/csv.js`, ochrana proti CSV injection); tabulka
ho pak bere jako text, takže telefon „+420 …“ zůstane celý i s plusem. Excel
při otevření souboru apostrof skryje, LibreOffice Calc a import přes Power
Query ho v buňce ukážou (jiný zápis v CSV, který by zabránil vzorci i bez
apostrofu, není; bez něj by z telefonu bylo číslo bez plusu). Do 5. 12. 2026
export četl neexistující sloupce: zákazník, e-mail a telefon byly prázdné,
částka všude 0 a datum den v UTC (objednávka z 0:30 pražského času měla
předchozí den).

Stavy v administraci: Přijata → Vyřízena / Stornována. Přechod do „Vyřízena"
automaticky vytvoří fakturu (pravidla viz *Faktura k objednávce e-shopu*)
a pošle ji zákazníkovi; u dobírky PDF i e-mail říkají, že se platí při
převzetí. Do `status` píše i e-shop („Čeká na platbu", „Zaplaceno", „Platba
se nezdařila"), takže sloupec obsahuje víc hodnot, než nabízí formulář.

První „Zaplaceno" – z `PATCH …/payment-status`, z `PATCH …/payment-method`
nebo rovnou při založení objednávky – zapíše do `shop_orders.paid_at` okamžik
platby (`COALESCE`, opakovaný webhook ho nepřepíše) – faktura z něj bere den
přijetí úplaty. `POST /api/toneracek/orders` vrací `invoiceNumber` prázdné:
faktura v tu chvíli neexistuje, číslo se do objednávky zapíše až při vystavení.
`GET /api/toneracek/orders` a `…/by-number` vrací v `invoice_number` číslo
vydané faktury, bez ní prázdné.

Od migrace 042 nese objednávka i **zdroj** (první a poslední dotyk: UTM,
druh a hodnota click-id, hostitel referreru, vstupní stránka, čas, kategorie
souhlasu – sloupce `*_first`, `*_last`, `attribution_consent`) a položka
**nákupní cenu** (`cost_price`, `cost_price_vat_included`). Obojí přichází
v těle `POST …/orders` jako nepovinné `marketing` a `items[].costPrice`
(kontrakt v [api.md](api.md)); čistí je sdílený `src/atribuce-objednavky.js`
(bez nich výchozí `''` a `NULL`, nikdy 400) a obě order API ho používají
stejně. Nákupní cena se e-shopu nikdy nevrací – `by-number` vybírá sloupce
položek výslovně. Na těchto datech staví sekce Marketing (PNO, ROAS, marže
po kanálech); její tabulky popisuje [databaze.md](databaze.md#marketing).

### Detail přijaté objednávky

Záložky od 16. 12. 2026 (požadavek majitele), klíče a pořadí
v `src/detail-objednavky.js` (`zalozkyObjednavky`, `zalozkaObjednavky`,
adresy `adresaObjednavky`, výchozí záložka se do adresy nepíše):

- **Základní informace** (bez `?tab=`): Zákazník, Položky objednávky se
  souhrnem (doprava, platba, celkem), Platba a doprava (způsob a stav platby,
  zálohová faktura, potvrzení platby, doprava, výdejní místo, příjemce balíku,
  číslo zásilky, balík, Zásilkovna, vyřízení, sklad, u dodavatele) a Informace.
- **Ekonomika** (`?tab=ekonomika`) jen se `smiEkonomiku(user)`, viz
  *Ekonomika objednávky*.
- **Doklady** (`?tab=doklady`): Navázané doklady (`#navazane`) a Faktura
  (zálohová a běžná faktura, jejich vystavení, faktura po zaplacení,
  připomínka platby).
- **Poznámka** (`?tab=poznamka`): Interní poznámka.

Neznámá záložka i Ekonomika bez práva otevřou Základní informace. Hlášky
(uloženo, balík, převod z nabídky, expedice, chyby) jsou nad pruhem záložek
na každé záložce. Režim úprav (`?upravit=1`) na Základních
informacích (položky) a na Ekonomice, obal
`data-rezim` drží celou stránku. Data karet jedné záložky načítá routa jen
na ní (`potrebyZalozky`): řádek Sklad a potvrzení platby na Základních
informacích, připomínku platby a Navázané doklady na Dokladech (řetěz
dokladů s `?prevod=` na každé záložce kvůli hlášce), Ekonomiku na své.
Záhlaví (faktura, zálohová, balík, vydané objednávky zboží, sledování, stav
skladu po přepnutí, Skladem u položek) se počítá vždy.

**Skladem u položek a Objednávka kompletní** (požadavek majitele 21. 12.
2026, `src/skladem-objednavky.js`): u e-shopu se skladem One SEIL (sklad
v Evidenci a výš s „faktury od“, dnes Dílna) mají Položky objednávky sloupec
**Skladem** a v záhlaví vedle čísla objednávky svítí zelený odznak
**Objednávka kompletní**, když je všechno zboží v interním skladu. Jen
otevřená objednávka: ne Vyřízená ani Stornovaná, bez výdejky, bez sledování
rezervacemi a bez faktury z doby před „faktury od“; jinak sloupec ani odznak
nejsou (selhání výpočtu se zaloguje a stránka jde dál bez nich). Pořadí jako
Objednat u dodavatele (`pridelKarte`) a Skladem pro web: objednávka bere
volné kusy karty (na skladě − rezervace) až po starších živých objednávkách
(výběr jako `kusySkladu`), objednávka, která sama sklad nedrží (Čeká na
platbu, Platba se nezdařila), až po všech živých. Kusy kryté vydanou
objednávkou zboží (`S.krytoNakupem`) jsou její jen po Dorazilo (výdej pod
příjemkou); dokud nedorazily, položka pokrytá není, i kdyby volný sklad
stačil (výdejka by je při vyřízení neodepsala). Číslo ve sloupci = kusy toho
SKU, které má objednávka ve skladu (volno po starších + dorazilé, děleno
násobkem vazby, u multipacku nejmenší přes karty), zeleně pokrytá položka,
oranžově částečně, červeně nic nebo bez skladové karty; pod číslem proč
nestačí („… ks čeká na dodávku“, „… ks drží starší objednávky“), v tooltipu
stav na skladě a čísla starších objednávek, které kusy vzaly. Pomocné řádky
(doprava, dobírka, sleva, práce) sloupec nemají; položka bez vazby na kartu
kompletnost vylučuje. Na rozdíl od sloupce Skladem na vydané objednávce
(`src/radky-vo.js`, fyzický stav karty) jde o kusy pro tuhle objednávku.
Stav skladu objednávky se tím nemění: kompletní objednávka e-shopu bez
skladu zůstává K objednání, dokud ji akce Objednat u dodavatele neoznačí
Připraveno k odeslání; řádek Sklad pak jen neradí objednávat
(`popisSkladuDetail(…, { kompletni })`).

**Úprava položek** (požadavek majitele 27. 12. 2026,
`src/uprava-objednavky.js`, migrace 104): tužka v kartě Položky objednávky
otevře editor `views/includes/polozky-objednavky.ejs`. Produkt jde vyměnit,
přidat a odebrat (✕), změnit počet i cenu za kus; doprava, dobírka a ruční
sleva jen cenou. Uložení `POST /ucetnictvi/objednavky/:id/polozky`.

- *Katalog* `GET …/:id/katalog` (`src/katalog-objednavky.js`) je vždy jen
  e-shopu objednávky a server nový produkt proti němu ověří: Dílna zobrazené
  varianty a balíčky s pevným obsahem (s volbou odstínu ne), Toneráček
  zobrazené produkty a multipacky, e-shop s katalogem v One SEIL zveřejněné
  produkty. Seznam ukazuje cenu a případně „vyprodáno“, počty kusů skladem
  ani u dodavatele ne (majitel, 27. 12. 2026), a do objednávky přenese název, SKU, kód dodavatele a u Toneráčku
  nákupní cenu. Hledá `public/js/vyber.js`.
- *Přidání a pořadí*: nový řádek ukáže až tlačítko Přidat položku (rovnou
  s hledáním, nad dopravou). Produkty se přesouvají úchytem ⠿ (myš, prst,
  šipky), pořadí nese pole `poradi`. Uložené pořadí je pořadí
  `shop_order_items.id`: při změně dostanou řádky nová id, proto na ně nic
  nesmí odkazovat a každé čtení položek patří s `ORDER BY id`.
- *Kdy nejde* (`prekazkaUpravy`, důvod je v kartě): stornovaná, vyřízená,
  s fakturou nebo výdejkou, z nabídky, nezaplacená karta, odeslaná do skladu
  (nejdřív Zrušit označení), běžící expedice, balík převzatý Zásilkovnou nebo
  s nejistým výsledkem, dobírka do 5 minut od vzniku bez čísla zásilky.
- *Celkem* = řádky + částka mimo řádky (starší objednávky). Procentní sleva
  (`SLEVA-REG` s procenty v názvu, která sedí na zboží) se přepočítá sama.
  Doprava zdarma podle hranice e-shopu se sama nemění.
- *Zaplacená* objednávka nejde nad zaplacenou částku; při nižší ceně hláška
  i historie říkají, kolik vrátit. Peníze vrací obsluha (Stripe, převod).
- *Převod bez platby*: zálohová faktura se přepíše na místě (`prepisZalohovou`),
  číslo a VS zůstanou, zákazníkovi ji znovu pošle obsluha.
- *Dobírka s číslem zásilky*: `zmenDobirku` (`src/packeta.js`, SOAP
  `updatePacket` a ověření přes `packetCod`) v transakci až po všech zápisech;
  štítek se generuje při stažení, takže ho stačí vytisknout znovu. Když
  Zásilkovna změnu u zásilky nedovolí, zásilka se zruší (`cancelPacket`)
  a balík se podá znovu přes web e-shopu. Bez potvrzení se objednávka
  nezmění. `updatePacket` je jen ve WSDL, dokumentace ho nepopisuje.
- *Sklad*: kusy vydané pro objednávku při Dorazilo, které už nepotřebuje,
  vrátí vratka; rozpad navázaných VO bez dodávky se přepočítá; značka
  `objednavky_vykryte_skladem` se smaže; na otevřenou VO upozorní hláška.
- *Historie* `objednavky_upravy` je pod položkami. Souběh hlídá otisk položek
  a ceny ve formuláři. Hlídá `test/uprava-objednavky.test.js`.

Řádek Platba v kartě Platba a doprava: zaplacená objednávka (`paid_at`,
zaplacená zálohová) „Zaplaceno“, stornovaná jinak „Objednávka je
stornovaná, platba se nečeká.“, pak dobírka, převod a karta podle stavu.
Tlačítko Zrušit označení u řádku Sklad jen u e-shopu s adresou skladu
(routa `/sklad` jinde vrátí 400): u Dílny by značku nic znovu nenastavilo.

**Záhlaví vpravo**: ikona balíku (viz *Balík Zásilkovny po zaplacení*;
tlačítko Štítek PDF u čísla zásilky už není, číslo vede na sledování
Zásilkovny) a výběr stavu. Karta Stav objednávky a odznak stavu u nadpisu
nejsou. Volby dává čistá `volbyStavu` ze `src/stav-objednavky.js`: každá
nese otázku pro potvrzovací okno a říká jen to, co přepnutí opravdu udělá
(faktura, e-mail zákazníkovi, podání balíku, platba kartou, zásilka,
sledování, otevřená vydaná objednávka zboží). U e-shopu s adresou skladu
i expedici do skladu: stav po přepnutí počítá `stavSkladuPoZmene`
v `src/expedice.js` (podmínka expedice nad stavem po přepnutí, nic
nezapisuje). E-shop bez skladu (Dílna) o skladu mlčí, zboží objednává
vydanou objednávkou a dodávku kontroluje přijatá faktura.

- Stav z e-shopu mimo nabídku (Čeká na platbu, Zaplaceno, Platba se
  nezdařila) je první volba, vybraná a vypnutá.
- Vyřízena u převodu bez zaplacené zálohovky a bez faktury je vypnutá jako
  „Vyřízena (čeká na platbu)“ (`cekaNaPlatbu`, routa ji i tak odmítne).
- Storno objednávky s e-mailem ukáže v okně zaškrtávátko „Poslat zákazníkovi
  e-mail o stornu“ (výchozí zapnuté), okno ho přepíše do skrytého
  `send_email` formuláře.
- Formulář posílá i `tab`. Bez JavaScriptu je vedle výběru tlačítko Změnit
  stav a e-mail o stornu odejde; Změnit stav bez změny výběru u stavu z
  e-shopu (vypnutá volba, `status` chybí) vrátí detail beze změny.
- Po potvrzení se výběr vypne s popiskem „Ukládám…“, dokud stránka neodejde
  (vyřízení s balíkem trvá i přes půl minuty); nedoběhnutý odchod vrátí výběr
  do minuty na stav ze serveru. Rozepsaný nákup dopravy na Ekonomice okno
  zmíní větou „Rozepsané úpravy se neuloží.“ a prohlížeč se pak na odchod
  neptá (`window.upravyRozepsano`, `window.upravyPustOdchod` z
  `public/js/upravy.js`).

Balík v otázkách podle pravidel *Balíku Zásilkovny po zaplacení*:
`stavBalikuProDetail` vedle stavu ikony vrací `priVyrizeni` (co s balíkem
udělá vyřízení teď, pořadí podmínek jako `provedPodani` se zdrojem
`vyrizeni`), `prekazkaVyrizeni` a `cekaDo` (konec 5 minut po žádosti bez
odpovědi).

- Vyřízena: kartě bez potvrzené platby (Přijata, Čeká na platbu, Platba se
  nezdařila) balík podá, i když ikona je šedá (jiná překážka, třeba chybějící
  výdejní místo, platí dál). Po nejistém výsledku balík
  nepodá a e-mail s fakturou odejde bez čísla zásilky: okno radí nejdřív
  zvolit Zpět a zkontrolovat Zásilkovnu a dál totéž co řádek Balík a hlášky
  (`radaPoNejistem`): když zásilka nevznikla, podat balík ikonou; když
  vznikla, zrušit ji v Zásilkovně a pak podat balík ikonou. U karty bez
  potvrzené platby je ikona šedá: okno radí totéž bez Zpět a dodá, že
  ikonou jde balík podat až po vyřízení (pak se karta počítá jako
  zaplacená). Po vyřízení hláška `?balik=vyrizena-nejiste` na téže
  záložce. Do `cekaDo` balík taky nepodá a okno řekne do kdy.
- Přijata u karty bez čísla zásilky: expedice do skladu bere jako zaplacenou
  jen Zaplaceno a Vyřízena, podání balíku i `paid_at`; okno řekne, co se
  po přepnutí přestane počítat (expedice jen u e-shopu se skladem).
- Stornována bez čísla zásilky po nejistém výsledku nebo žádosti bez
  odpovědi varuje, že zásilka mohla v Zásilkovně vzniknout, a z rady
  `radaPoNejistem` radí jen vzniklou zásilku zrušit (stornované se balík
  nepodává).
- Po nejistém výsledku věty o skladu nic neslibují (expedice balík nepodá
  a objednávku zadrží); `stavSkladuPoZmene` je jen podmínka zaplacení a to
  nevidí.

**Návraty**: `/stav` na záložku z těla, ověřenou proti záložkám uživatele;
`/poznamka` na `?tab=poznamka&saved=1`; vystavení faktury a zálohovky na
`?tab=doklady` (chyba `?tab=doklady&error=proforma-nezaplacena`); schválení
nabídky na `?tab=doklady&prevod=…`; push o objednávce bez faktury
a o připomínce platby na `?tab=doklady`. `/podat-balik` vrací záložku z těla,
`/sklad` a `/expedice` výchozí záložku.

### Ekonomika objednávky

Záložka **Ekonomika** na detailu přijaté objednávky (požadavek majitele
16. 12. 2026, migrace 096): nákupní a prodejní cena zboží, doprava, sleva,
práce pletařky, marže a čistý zisk, vše bez DPH (neplátce podle
`company_settings.vat_payer` všude s DPH). Počítá se při každém zobrazení
v `src/ekonomika-objednavky.js` (čistý výpočet `spoctiEkonomikuObjednavky`,
načtení dat `nactiEkonomikuObjednavky`); uložený je jen ruční nákup dopravy
v tabulce `ekonomika_objednavek` ([databaze.md](databaze.md#ekonomika_objednavek-migrace-096)).
Zápis objednávky z e-shopů ani jejich API se nemění, nic se nepředpočítává.

- **Kdo**: záložku vidí a nákup dopravy zapisuje, kdo má právo
  `ucetnictvi.vydane-objednavky-zbozi` (ceny dodavatelů vidí, kdo vidí jejich
  faktury). Bez něj záložka není a `POST …/ekonomika` vrátí 403, objednávku
  mimo rozsah e-shopů odmítne strážce rozsahu s 404. Cenu práce pletařek
  ukáže jen tomu, kdo vidí jejich poptávku: právo `ucetnictvi.poptavky`
  a poptávka v jeho rozsahu (`rozsahPoptavek`: vyřizuje ji, je přiřazený
  k systému, nebo má Všechny systémy), stejně jako karta Navázané doklady
  a oslovení v CRM pletařky (`volbyEkonomiky` v `src/routes/toneracek.js`).
  Ostatním „skryto“ a do zisku se nepočítá.
- **Nákupní cena řádku zboží** (za kus, bez DPH); vyhrává první zdroj a u řádku
  je napsaný:
  1. vydaná objednávka zboží navázaná na objednávku
     (`nakupni_doklady_objednavky`, bez zrušených, jen CZK): řádek se stejným
     kódem jako řádek VO z expedice (kód dodavatele, jinak SKU, velkými
     písmeny) a jednotkou ks nebo bez jednotky, cena ÷ 1,21, když má doklad
     ceny s DPH, „nákup z VO26-0012“ s odkazem.
     Víc různých cen kódu jen s rozpadem kusů této objednávky
     (`nakupni_doklady_rozpad`, vážený průměr), jinak upozornění a další zdroj;
  2. snímek z objednávky `cost_price` (Toneráček od 29. 10. 2026), „nákup z objednávky“;
  3. dnešní katalog e-shopu (`cenyZKatalogu`, tabulka varianty, tedy Dílna),
     „nákup z katalogu (dnešní cena)“;
  4. jinak „nákupní cena chybí“: řádek je vidět s prodejem, do nákupu, marže
     ani zisku se nepočítá a výsledek je neúplný. Žádný odhad podle marže
     e-shopu (jako v Marketingu), u jedné objednávky by vypadal jako fakt.
     Balíček Dílny a multipack bez ceny mají poznámku, že cenu ze složení
     One SEIL zatím nespočítá.
- **Prodej**: `price` a `total_price` jsou s DPH. Doprava = DOPRAVA + DOBIRKA
  + kladné dorovnání `total_price − Σ(price × ks)`, sleva = SLEVA-REG + záporné
  dorovnání (rozdíl pod haléř se nebere, jako faktura), práce = PRACE.
  Tržby = `total_price ÷ 1,21`, sedí se základem faktury.
- **Nákup dopravy** se zadává ručně v Kč bez DPH (tužka v kartě Doprava,
  `POST /ucetnictvi/objednavky/:id/ekonomika`, pole `doprava_nakup`). Prázdné
  pole je NULL, tedy stejně jako prodej dopravy (zadání majitele). Při
  dopravě zdarma (Dílna od 3 000 Kč posílá DOPRAVA 0 Kč) karta upozorní, že
  nákup je proto 0 Kč (nebo jen dobírka), dokud se skutečná cena nezadá.
  Uložit beze změny nepřepíše, kdo a kdy upravil (IS DISTINCT FROM); řádek
  vzniká až prvním ručním zápisem, chybějící pole ve formuláři je chyba,
  ne smazání.
- **Čistý zisk** = marže zboží (jen známé ceny) + sleva + (práce − cena
  pletařek, když je známá) + (prodej − nákup dopravy); procento ze známých
  tržeb (bez zboží a práce bez nákupu). Cena pletařek (`nakladPrace()`) jsou
  odměny, které k poptávce ze schválené nabídky jsou, bez DPH a mimo zrušené,
  i pletařky, kterou nahradila jiná. U vybrané, která odměnu ještě nemá, k nim
  patří cena, která s ní platí teď (`platnaDohoda()`): z poslední dohody, jinak
  ze závazného potvrzení, jinak z její nabídky. Nezahrnuje reklamu, platební
  poplatky, obaly ani režii. Řádky se počítají nezaokrouhleně, zaokrouhluje se
  až výsledek; marže zboží se samými snímky sedí s Marketingem
  (`marzeObjednavek`) na haléř.
- **Spočítat nelze** u objednávky v cizí měně, u objednávky bez položek
  a u objednávky převzaté z Airtable (položky bez SKU a ceny). Stornovaná
  objednávka má poznámku, že čísla jsou jen pro kontrolu.
- **Šablona** `views/includes/ekonomika-objednavky.ejs`: karty Zboží, Doprava
  a Výsledek pod sebou, locals `{ order, ekonomika, chyba }`. Obal
  s `data-rezim` drží stránka detailu, úpravy jen na záložce Ekonomika
  s `?upravit=1`; vstup leží mimo prázdný formulář `formEkonomika` (`form=`)
  a NULL dostane jen placeholder, takže Uložit beze změny NULL nechá.
  Routa detailu ji počítá jen na její záložce:
  `ekonomikaObjednavky(request.user, { order, items, shop })`, záložku ukáže
  jen se `smiEkonomiku(request.user)` (obojí v `src/routes/toneracek.js`).

### Automatická expedice do skladu

V den expedice od nastaveného času (pražského) odejde skladu jeden e-mail se
zaplacenými objednávkami, které ještě nedostal, a se štítky Zásilkovny
v příloze. Dny a čas má každý e-shop vlastní (`shops.warehouse_dispatch_days`,
`warehouse_dispatch_time`, migrace 056; Toneráček ve všední dny v 6:00, Dílna
Vlněnka expedici do skladu nemá a balík u převodu jí vzniká po zaplacení,
`src/balik-po-zaplaceni.js`), bez zaškrtnutého dne automat neposílá
a expedice jde jen ručně. Neaktivní e-shop automat (`tikExpedice`) neobchází,
seznam i detail objednávky u něj píší „jen ručně, automat neposílá“ bez
termínu příští expedice (`kadenceProUi` v `src/routes/toneracek.js`). Data žijí v migraci 037 (`shop_orders.warehouse_sent_at`,
`warehouse_dispatches`, `shops.warehouse_email`), logiku má `src/expedice.js`,
adresu skladu záložka *Expedice do skladu* v detailu e-shopu. Tentýž formulář drží i adresu pro
skrytou kopii (`shops.warehouse_email_bcc`, migrace 038) – kopie chodí skrytě,
aby sklad neodpovídal i tomu, kdo zásilky nevyřizuje, a s `EMAIL_BCC` nemá nic
společného: to je kopie zákaznické pošty.

Čtyři pravidla, na kterých to stojí:

- **Zaplaceno se nepozná ze `shop_orders.status` samotného.** U karty platí
  „Zaplaceno"/„Vyřízena" nebo vyplněný tracking (e-shop podává balík až po
  potvrzení Stripem, a obsluha může stav v administraci přepsat). U převodu
  jedině zálohová faktura ve stavu „Zaplacena" – tracking u převodu nic
  neznamená, protože e-shop podá balík i nezaplacené objednávce, když zákazník
  po neúspěšné kartě přepne na převod. Dobírka jde vždy, balík má od založení.
  Převod ze schválené nabídky čeká navíc na `nabidky.zaplaceno_at`
  (konečná faktura po zaplacení), nedoplacený do skladu nejde.
- **Jeden běh na e-shop a pražský den hlídá unikátní index, ne cooldown.**
  Druhý index dovolí nejvýš jeden rozběhnutý běh, takže se automat a ruční
  spuštění nikdy nepotkají.
- **Pozastavená objednávka se nikdy nerazítkuje.** Když chybí výdejní místo,
  balík se nepodaří podat nebo štítek stáhnout, objednávka do e-mailu nejde,
  dostane důvod do `warehouse_hold_reason` a správci push (jednou za sedm dní
  na objednávku). Zbytek expedice odejde normálně. Po nejistém výsledku
  podání balíku (`podani_baliku.kod = 'nejiste'`) je důvod v databázi dál
  `balik-nepodan` (CHECK, weby ho čtou v objednávce), detail, seznam i push ale
  ukážou text `balik-nepotvrzen` (`duvodZadrzeni`): balík podá jen ikona. Na
  detailu (`duvodyNaDetailu`) mluví řádek Sklad o ikoně v záhlaví, a když radu
  nese řádek Balík (`UPOZORNENI_NEJISTE`), neopakuje ji a odkáže na něj („… –
  balík podá jen ikona v záhlaví, postup je v řádku Balík“); seznam a push
  beze změny. Rada
  je pro všechny e-shopy i stavy objednávky stejná (`radaPoNejistem`): když
  zásilka v Zásilkovně nevznikla, podat balík ikonou; když vznikla, zrušit ji
  v Zásilkovně a pak podat balík ikonou. Zásilka odeslaná rovnou ze
  Zásilkovny by v One SEIL zůstala bez čísla zásilky a ranní expedice by
  objednávku zadržovala napořád (i vyřízenou, každé ráno, push jednou za
  sedm dní). S číslem zásilky z ikony ji další běh pošle se štítkem, i když
  je už Vyřízena. Krátký text v pushi (`DUVODY_KRATCE`) radí vzniklou zásilku
  nejdřív zrušit, pak podat balík ikonou.
- **Pořadí zápisů se nemění.** Razítko na objednávkách vzniká *před* odesláním
  a `email_sent_at` hned po něm. Kdyby se to obrátilo, pád procesu mezi
  odesláním a zápisem (deploy v 06:02) by skladu poslal totéž podruhé.

Kód dodavatele, podle kterého sklad vychystává, posílá e-shop v položce
objednávky (`supplierCode` → `shop_order_items.supplier_code`). Když chybí,
řádek vytiskne interní SKU s poznámkou – `sku` **není** kód dodavatele.

**Hromadné akce v seznamu.** V Přijatých objednávkách jde zaškrtnout objednávky
na stránce a z lišty nahoře je poslat do skladu, nebo stáhnout jejich štítky.
Seznam e-shopu bez skladu (Dílna: bez adresy skladu, přepínač *Objednávka
u dodavatele* vypnutý) tlačítko Odeslat do skladu v liště nemá ani zakázané
(`hromadneDoSkladu` z routy), celkový přehled ano.
Odeslání je ruční běh s výběrem (`warehouse_dispatches.order_ids`, migrace 056),
jeden na e-shop: odejde jen to, co by šlo i automaticky (zaplacené, ještě ne ve
skladu), zbytek se přeskočí a hláška řekne kolik. Výběr ani jedna objednávka
z detailu (`order_id`) neposouvá začátek období příštího automatického e-mailu
a neposílá push o zadržených. Štítky se stahují po jednom
(`packetLabelPdf`, nejvýš čtyři najednou), každý do vlastního souboru
`stitek-<číslo objednávky>-Z<zásilka>.pdf` ve formátu A6 na šířku: Zásilkovna je
vrací na výšku s textem naležato, `otocStitekNaSirku` (src/packeta.js) změní
natočení stránky. Na šířku je i štítek jedné objednávky z detailu, štítky
v e-mailu pro sklad a štítky pletařek. Když Zásilkovna některou
zásilku odmítne, stáhnou se ostatní a lišta vypíše, ke kterým objednávkám štítek
chybí. Prohlížeč se při prvním stažení více souborů může zeptat na povolení. Objednávka bez zásilky se jen vynechá – stažení štítků nic nepodává.

**Vydaná objednávka dodavateli** (migrace 082). E-shop se zapnutým přepínačem
*Objednávka u dodavatele* (`shops.expedice_objednavka`, zapnutý jen Toneráček)
dostane ke každému odeslanému běhu vydanou objednávku zboží (popis v sekci
Nákup). Běh si přepínač otiskne při založení (`warehouse_dispatches.s_objednavkou`),
takže starší běhy objednávku nikdy nedostanou. Zakládá se až za bodem bez
návratu, po `email_sent_at` a dokončení běhu, ve vlastní transakci: chyba
objednávky expedici nevrátí ani nezopakuje e-mail. Volají ji tři místa, kde
běh končí jako odeslaný: `provedExpedici`, záchrana v `spustExpedici` (pád po
odeslání) a akce `dokoncit` v `zpracujShop`. Jednu objednávku na běh hlídá
zámek řádku běhu a částečný UNIQUE na `nakupni_doklady.warehouse_dispatch_id`.
Když nevznikne, přijde push (typ expedice) a v historii běhů na záložce Expedice do
skladu je u běhu tlačítko **Založit** (právo `ucetnictvi.vydane-objednavky-zbozi`).
Automatické opakování není schválně: smazaná objednávka by se jinak sama vrátila.
Banner expedice v Přijatých objednávkách i na detailu objednávky ukazuje číslo
vydané objednávky, nebo odkaz na Nastavení, když nevznikla.

**Objednávky, které čekají na zboží** (rozhodnutí majitele 16. 12. 2026).
E-shop s vypnutým přepínačem *Objednávka u dodavatele* objednává zboží sám
vydanou objednávkou (Objednat u dodavatele). Objednávka v otevřené vydané
objednávce zboží (Rozpracovaná, Objednaná) proto do skladu nejde, zboží ještě
nedorazilo (`podminkaKExpedici` v `src/expedice.js`): automat ji vynechá,
tlačítko na detailu skončí hláškou `sklad-nelze` a hromadné odeslání ji
přeskočí. Po Dorazilo (vydaná objednávka Dodaná) se vrátí do Čeká na sklad.
E-shop bez adresy skladu odesílá zákazníkům sám, expedice se ho netýká
(stavy v sekci Nákup, *Stav skladu po objednání*). Toneráček se nemění.

### Balík Zásilkovny po zaplacení

Požadavek majitele 16. 12. 2026: po platbě převodem nebo QR platbou má
objednávka zaplacenou zálohovou fakturu, ale balík Zásilkovny dřív vznikal
až v expedici do skladu nebo při přepnutí na Vyřízena (Dílna Vlněnka
expedici nemá). Všechny cesty teď jdou přes `podejBalik`
(`src/balik-po-zaplaceni.js`), který web e-shopu požádá o zásilku
(`POST <url e-shopu>/api/orders/podat-balik`, tajemství jako dřív):

- **Automat po zaplacení** (`podejBalikyPoZaplaceni`) je krok háčku
  `poZaplaceniBezChyby` (stažení z Fio každých 10 minut, webhook banky,
  tlačítko *Stáhnout z Fio* a Zpětná likvidace na pozadí, ruční párování
  a ruční stav Zaplacena) a volá ho i *Přijmout nižší platbu* na nabídce. Bere jen
  e-shop se zapnutým přepínačem *Balík po
  zaplacení převodem* (`shops.balik_po_zaplaceni`, Nastavení → Eshopy →
  Expedice do skladu; od migrace 095 zapnutý u Toneráčku od nasazení a
  u Dílny Vlněnky od 16. 12. 2026 13:33, kdy jednorázový běh podal balík
  zaplaceným převodům Dílny bez štítku),
  jen platby, které One SEIL zapsal od jeho zapnutí
  (`shops.balik_po_zaplaceni_od`: spárovaný příjem od té chvíle, bez něj
  ruční stav Zaplacena zapsaný od té chvíle a s dnem platby ne před dnem
  zapnutí, ať starou ruční platbu nespustí pozdější úprava zálohovky),
  s dnem platby nejvýš 14 dní zpátky (`OKNO_DNI`; Zpětná likvidace starší
  platby balík nepodá a návrh u novějších varuje, *Zpětná likvidace* v Bance).
  Spárovaný příjem je i pohyb přiřazený k už zaplacené zálohovce (zpětná
  likvidace, Zlikvidovat bankou, Spárovat v Bance): automat ho bere jako
  platbu zapsanou ve chvíli přiřazení a den platby je den úhrady dokladu,
  takže podá balík i k ruční úhradě, kterou jinak nebere. Bez nové migrace se
  to od zaplacení pohybem nepozná, proto to všechna tři místa u takové
  zálohovky předem řeknou (`balikPoPripojeniPohybu`, návrh zpětné likvidace
  pár nezaškrtne).
  Objednávka: převod se zaplacenou
  zálohovkou, bez čísla zásilky, neodeslaná do skladu, ne Vyřízena,
  Stornována, Čeká na platbu ani Platba se nezdařila. Platby, které zálohovku nepokryly
  (`pokrytiZalohove`; u objednávky z nabídky `nabidky.zaplaceno_at`), se tiše
  přeskočí. Nejvýš 3 pokusy s odstupem 30 min × pokusy a 10 žádostí na běh;
  odmítnutí webem (HTTP 400, 401, 403, 404, 422) se neopakuje a nejistý
  výsledek taky ne: kód `nejiste`, když web vrátí 502 „Balík se nepodařilo
  podat…“ (zásilku zkusil založit, ale číslo v One SEIL nevidí, třeba selhal
  jen PATCH čísla). Obsluha dostane jeden push na objednávku a druh chyby
  (`notification_log`,
  `balik_po_zaplaceni`): hned u odmítnutí, nejistého výsledku (zkontrolovat
  Zásilkovnu: nevznikla → ikona, vznikla → zrušit v Zásilkovně a pak ikona),
  chybějícího nastavení e-shopu, výdejního místa nebo e-mailu zákazníka,
  u výpadku webu po třetím pokusu. Na pozadí běží naráz jen jeden běh:
  požadavek během běhu si připlánuje jeden další (`podejBalikyNaPozadi`).
- **Ikona na detailu objednávky** (`POST …/podat-balik`): tatáž cesta bez
  kontroly pokrytí a bez pushe, i pro starší zaplacené objednávky. Stav ikony
  dává `stavBalikuProDetail` (štítek / podat / nelze / právě se podává),
  výsledek `?balik=` a texty `HLASKY_BALIKU`, `PREKAZKY_BALIKU`. Ikona je
  v záhlaví detailu vpravo, bez popisku (rozhodnutí majitele 16. 12. 2026):
  tiskárna otevře štítek, balík s plusem podá balík po potvrzení oknem One
  SEIL, šedý balík balík podat nejde (důvod v titulku). Bez čísla zásilky
  ukáže karta Platba a doprava řádek Balík se stavem a chybou posledního pokusu;
  u vyřízené objednávky bez čísla zásilky se potvrzení zeptá, jestli balík
  opravdu odchází Zásilkovnou. Po výsledku bez odpovědi potvrzení dodá
  „Pokud balík v Zásilkovně už vznikl, nový nezakládejte.“ Stornovaná
  objednávka bez čísla zásilky po nejistém výsledku nebo po žádosti bez
  odpovědi (i po 5 minutách `cekaDo`: stornované se balík znovu nepodá, takže
  nejistotu nic nevyřeší; táž podmínka jako u okna Stornována) má v řádku
  Balík za důvodem krátké varování
  `UPOZORNENI_STORNO_NEJISTE`: zásilka mohla vzniknout, když vznikla, zrušit
  ji v Zásilkovně; podat ikonou neradí. Po nejistém
  (`nejiste`) potvrzení, řádek Balík místo „Zatím nepodaný“ (`UPOZORNENI_NEJISTE`)
  i hláška řeknou, že automat, vyřízení ani ranní expedice balík samy znovu
  nepodají, a radí pro všechny e-shopy a každý stav objednávky totéž
  (`radaPoNejistem` v `src/expedice.js`): když zásilka nevznikla, podat balík
  ikonou; když vznikla, zrušit ji v Zásilkovně a pak podat balík ikonou.
  Vyřízení ani e-mail zákazníkovi rada nezmiňuje. U vyřízené objednávky okno
  ikony dodá jako u každé vyřízené bez čísla zásilky, ať balík podá, jen když
  opravdu odchází Zásilkovnou. Štítek otevírá jen ikona (viz *Detail přijaté
  objednávky*).
- **Expedice a vyřízení** žádají balík přes `podejBalik` se stejným zámkem;
  důvody zadržení expedice zůstávají (bez výdejního místa a neplatné číslo
  trvale, odmítnutí webem trvale, ostatní přechodně). Vyřízení nepodá balík
  stornované objednávce, u karty je ruční vyřízení potvrzení platby obsluhou
  (balík se vyžádá i bez stavu Zaplaceno, třeba když Stripe webhook nedošel)
  a chybějící identita e-shopu ho už nezastaví (dřív `BrandIncompleteError`
  shodil celé vyřízení).
- **Po nejistém výsledku jen ikona** (rozhodnutí majitele 16. 12. 2026): když
  poslední žádost skončila kódem `nejiste` a objednávka nemá číslo zásilky,
  `podejBalik` web zavolá jen pro ikonu (zdroj `rucne`, po otázce v okně,
  které varovalo právě před tímhle pokusem: formulář nese jeho pořadí
  `nejisty_pokus`, `stavBalikuProDetail.nejistyPokus`; stránka otevřená před
  nejistým výsledkem nebo ikona čekající na zámek za pokusem, který tak
  skončil, web nezavolá a dostane hlášku `nejiste-mezitim`);
  automatu, expedici i vyřízení vrátí překážku `nejiste` bez volání webu
  a záznam pokusu nechá (na rozdíl od `bez-odpovedi` to po 5 minutách
  nepřestane). Vyřízení objednávku vyřídí: bez vydané faktury faktura
  a e-mail odejdou bez čísla zásilky a výsledek nese `balik` s kódem
  `nejiste`, routa stavu přesměruje s `?balik=vyrizena-nejiste` a hláška
  řekne proč (s vydanou fakturou vyřízení balík nežádá, nic nevystaví a e-mail
  nepošle, jako dřív); na místo pro souběžná
  podání vyřízení nečeká. Expedice objednávku zadrží trvale (běh se kvůli ní
  neopakuje, v databázi `balik-nepodan`, text `balik-nepotvrzen`), dokud
  obsluha balík nepodá ikonou (vzniklou zásilku nejdřív zruší v Zásilkovně);
  s číslem zásilky ji další běh pošle normálně se štítkem, i vyřízenou.
  Dokud ji expedice nezadrží (zaplacená čeká na příští běh), řádek Sklad na
  detailu i sloupec Sklad v seznamu místo „zásilka se podá při expedici“
  řeknou, že do skladu nepůjde, dokud balík nepodá ikona, a do té doby ji
  expedice zadrží; tlačítko Odeslat do skladu detail nemá (viz *Stav skladu
  po objednání*). E-shop bez skladu stav Čeká na sklad nemá.
- **Zakázka na míru** (`zakazkaPletarkySql` v `src/expedice.js`): balík s hotovým
  kusem nepodá automat, expedice ani vyřízení, kus ještě není upletený. Podá ho
  až **Poslat zákazníkovi** na kartě poptávky, uložení poptávky s tímhle stavem,
  nebo ikona na detailu objednávky, která poptávku zároveň přepne (viz *Hotový kus
  a balík zákazníkovi*). Do té doby řádek Balík říká „Balík se podá, až poptávku
  přepnete na Poslat zákazníkovi.“ Balík s přízí na jméno pletařky, která zakázku
  už nemá, se nepodá nikdy.

**Nezaplacené objednávce se balík nepodá žádnou cestou**: překážky
(`prekazkaBalikuSql` v `src/expedice.js`) jsou storno, nezaplaceno (převod bez
zaplacené zálohovky, karta mimo Zaplaceno a Vyřízena bez `paid_at`, stav Čeká
na platbu nebo Platba se nezdařila; u karty ne při ručním vyřízení), nedoplaceno
(z nabídky bez `zaplaceno_at`: nižší platba nebo chyba při vystavení faktury),
bez zboží, neznámý způsob platby, bez výdejního místa, bez e-mailu. Dobírka
jde vždy.

**Zámek a záznam před voláním.** `pg_advisory_xact_lock(52_010, hashtext(id))`
drží transakce na vlastním spojení (vyřízení drží 52_001 a pod ním bere
52_010 v téže transakci, opačně nikdo), pod zámkem se objednávka čte
znovu. Pokus se do `podani_baliku` zapíše *před* voláním webu s kódem
`bez-odpovedi`: když web do 30 s neodpoví nebo proces spadne, balík mohl
vzniknout a číslo zásilky dorazí PATCHem webu, takže další žádost do
5 minut nejde. Pokus nese skutečný čas žádosti (ne začátek stažení z Fio).
Výsledek rozhoduje číslo zásilky v databázi po odpovědi webu.
`PATCH …/tracking` (obě API) přepis jiného čísla zásilky jen zaloguje
(`zalogujPrepisCislaZasilky`).
Podání drží spojení se zámkem a další dotazy jdou přes pool (10 spojení),
proto v procesu běží nejvýš 3 podání naráz (`MAX_SOUBEZNYCH_PODANI`), další
čeká na místo bez spojení. Vyřízení, které bude balík podávat (bez faktury
a bez čísla zásilky), si místo bere ještě před svou transakcí se zámkem
52_001 a zámek balíku bere v ní: ani ono na místo nečeká s drženým spojením
a podání při něm další spojení nezabere.

---

## Marketing (`src/routes/marketing.js`, `src/marketing/`)

Přehled účinnosti reklamy po e-shopech: tržby bez DPH z vlastních objednávek
(zdroj pravdy), náklady stažené z reklamních platforem, zadané ručně nebo
z přijatých faktur, PNO, ROAS, cena za objednávku, marže a zisk po reklamě,
zobrazení, kliky, CTR a CPC, kanály podle zdroje objednávky, cesta zákazníka
z GA4, organika ze Search Console, stav položek v Merchant Center a statistiky
e-shopu (hledání bez výsledku, opuštěné košíky).

Stránka je ve stejném rámci jako domovská stránka a Finanční přehled
(`views/includes/prehled-lista.ejs`, `public/js/domov.js`, `public/css/domov.css`):
čtyři stránky v liště místo posouvání (`?strana=vykon|kampane|navstevnost|naklady`,
staré `?tab=` vedou na nejbližší), vpravo výběr e-shopu a období. **Výkon** –
tržby, náklady, PNO, objednávky s CPA, zobrazení, kliky, CTR, návštěvy,
konverzní míra, graf tržeb a nákladů a odkud chodí objednávky (kanály
s podílem a PNO). **Kampaně** – platformy (zobrazení, kliky, CTR, CPC,
náklady, konverze, objednávky a tržby podle atribuce Seilu, PNO), kampaně
s ROAS a náklady po platformách nad sebou (jen placené platformy; kampaně
z GA4 sem nepatří). **Návštěvnost** – nahoře karta Teď na webu (GA4 Realtime:
lidé za posledních 30 minut, podle zařízení nebo u všech e-shopů podle
e-shopu, nejčtenější stránky; obnovuje se každou minutu, jen když je
záložka vidět; jen v Marketingu, ne na domovské stránce), dál GA4 (návštěvy, uživatelé s podílem
nových, míra zapojení s průměrnou dobou, cesta zákazníka, kanály, kampaně
podle UTM a Google Ads, vstupní stránky, země, zařízení; zapojení i podíl
nových jen ze dnů, kde už je měření z migrace 084, jinak by je starší data
stáhla k nule – pod dlaždicí je pak „měřeno u N % návštěv“),
Search Console s dotazy, Merchant Center a statistiky e-shopu; karty jsou pod
sebou přes celou šířku a na velkém okně se stránka posouvá sama (rozšíření
GA4 z 13. 12. 2026). **Náklady** – z API, ručně a z faktur, faktury
reklamních dodavatelů a srovnání fakturovaného s naměřeným po měsících.

Data skládá `dataMarketingu()` v `src/marketing/stranka.js` jedním průchodem
za vybrané e-shopy; šablona dostane hotová čísla v `#domovData`, po změně
období nebo e-shopu si je skript stáhne z `/api/marketing/prehled` (bez
přenačtení stránky, adresa se přepíše). Bez `?eshop=` (nebo s neznámým) je
přehled všech aktivních e-shopů dohromady. Ke každému číslu je i předchozí
stejně dlouhé období a řada po dnech, týdnech nebo měsících (`krokyObdobi`
ze `src/prehled-domu.js`, stejně jako na domovské stránce). Ruční náklady
a synchronizace jsou vždy jednoho e-shopu, bez parametru Toneráčku, a mají
nad seznamem přepínač `views/includes/eshop-prepinac.ejs`.

**Náklady z přijatých faktur** (`src/marketing/faktury.js`, rozhodnutí
z 5. 12. 2026): přijaté faktury Googlu (DIČ IE6388047V), Seznamu (IČO 26168685,
Sklik i Zboží.cz), Mety (DIČ IE9692928F) a Heureky (IČO 07822774) se poznají
podle IČO/DIČ, bez nich podle názvu; jiná firma s podobným názvem (Google
Cloud) ne. Počítá se základ bez DPH v Kč (cizí měna kurzem ČNB ke DUZP,
bez kurzu se nepočítá a přehled to hlásí), rozprostřený po dnech kalendářního
měsíce DUZP. **Přednost má API a ruční náklad**: má-li platforma za tentýž
měsíc data z API, nebo do něj zasahuje ruční náklad, faktura je jen ke
kontrole (tabulka „Fakturováno proti naměřenému“, rozdíl nad 10 % je
zvýrazněný). V úvahu přicházejí aktivní e-shopy, které platformu používají
a v měsíci DUZP už fungovaly (nejstarší z data založení, první objednávky,
prvních dat z API a prvního ručního nákladu); faktura z doby, kdy žádný
z nich nefungoval, je jen v součtu všech e-shopů. Je-li takový e-shop jeden,
faktura je jeho. Je-li jich víc, rozhodne nejdřív **shoda částky**: Google
a Meta fakturují každý reklamní účet zvlášť, takže odpovídá-li základ
faktury nákladu z API jediného z nich za platformu v měsíci DUZP (±2 %,
aspoň 1 Kč), patří celá jemu. Jinak se rozpočítá podle podílu jejich
nákladů z API na platformě (u Seznamu Sklik i Zboží.cz dohromady): v měsíci
DUZP, a když ten měsíc data z API nemá, za celou dobu, kterou API zná.
E-shop vidí svůj podíl (v nákladech i ve srovnání po měsících), přehled všech
e-shopů celou fakturu. Bez nákladů z API u kteréhokoli z nich je faktura jen
v součtu všech e-shopů. Faktura navázaná na ruční náklad patří jeho e-shopu
vždy. Storno se nepočítá. Faktura
Seznamu může obsahovat i jiné služby než reklamu (Firmy.cz) – pak je
v nákladech celá; přesně to řeší napojení Skliku nebo ruční náklad.

| Route | Popis |
|---|---|
| `GET /marketing` | Přehled (`?strana=`, `?eshop=`, `?obdobi=` jako na domovské stránce, `vlastni&od=&do=`) |
| `GET /api/marketing/prehled` | Data přehledu v JSON pro `domov.js` (stejné parametry; právo `marketing.prehled`) |
| `GET /api/marketing/ted-na-webu` | Teď na webu v JSON (`?eshop=`, bez něj všechny e-shopy v rozsahu; právo `marketing.prehled`). Výpadek GA4 vrací `{ ma: false, duvod }`, nikdy 500; výsledek e-shopu je minutu v paměti (`src/marketing/ted-na-webu.js`) |
| `GET /marketing/naklady` | Ruční náklady e-shopu (platformy bez API, období před napojením) |
| `POST /marketing/naklady/vytvorit` | Založí ruční náklad (bez DPH, rozpočítá se po dnech) |
| `POST /marketing/naklady/:id/smazat` | Smaže ruční náklad – jen vlastního e-shopu |
| `GET /marketing/sync` | Napojené platformy, poslední úspěch, chyby, posledních 50 běhů |
| `POST /marketing/sync/spustit` | Ruční stažení (jen správce – čerpá kvóty API); `platform=vse` nebo jedna |
| `POST /nastaveni/eshopy/:id/marketing` | Odhad marže a práh PNO e-shopu (jen správce; záložka *Marketing* v detailu e-shopu) |
| `POST /nastaveni/eshopy/:id/marketing/zdroj` | Napojení platformy: aktivní, ID, od kdy, token (jen správce) |
| `POST /nastaveni/eshopy/:id/marketing/zdroj/:platform/overit` | Zkusí platformu zavolat a výsledek ukáže na záložce *Marketing* |

**Definice čísel** jsou na jednom místě, v hlavičce `src/marketing/kpi.js`:
tržby = Σ `total_price` / 1,21 bez stavů Stornována a Platba se nezdařila
(Čeká na platbu se počítá, storno ji zpětně vyřadí; vedle toho „z toho
zaplaceno“); náklady bez DPH = denní součty `marketing_daily_stats`
(`segment_kind = ''`) + ruční náklady rozpočítané na překryv s obdobím
+ započtené faktury (viz výše); ruční náklad a data z API pro tentýž den
se sečtou obojí a přehled překryv hlásí;
PNO = náklady / tržby × 100; ROAS = tržby / náklady; CPA = náklady / objednávky;
marže z `shop_order_items.cost_price`, bez ní odhadem `shops.marketing_margin_pct`;
zisk = marže − náklady; ROI = zisk / náklady. Kanál objednávky je poslední
dotyk (`kanalObjednavky`: click-id → placené médium → zdroj → referrer →
přímý; bez `touch_last_at` „neznámý“). Konverze hlášené platformou se
ukazují jen k porovnání – do ±10 % sedí, do ±25 % varování, dál chyba.

Období se počítá řetězcově v pražském čase (`src/marketing/obdobi.js`) –
`new Date(y, m, 0).toISOString()` pod `TZ=Europe/Prague` vrací o den míň.

**Napojení platforem** (`src/marketing/zdroje.js`, tabulka `marketing_sources`):
Google (GA4, Google Ads, Search Console, Merchant Center) přes firemní service
account z `GOOGLE_SERVICE_ACCOUNT_JSON` – e-shop si uloží jen ID a jeho e-mail
přidá jako čtenáře; Sklik (API Fénix, zapisuje i Zboží.cz), Heureka a Meta mají
token, který leží v databázi šifrovaný AES-256-GCM klíčem `MARKETING_SECRETS_KEY`
(`src/marketing/tajemstvi.js`) a ukazuje se jen otiskem; platforma `eshop`
čte `{url}/api/marketing/statistika` s `x-webhook-secret` (Toneráček
`SHOP_WEBHOOK_SECRET`, ostatní `shops.webhook_secret`). Čisté moduly
(`obdobi`, `normalizace`, `http`, `tajemstvi`, `sync-pravidla`, `kpi`,
`faktury`) mají testy bez databáze (`test/marketing-*.test.js`); přehled
a jeho data testují `test/marketing-route.test.js` (čísla, faktury)
a `test/seznam-marketing.test.js` (stránky, výběr e-shopu, práva), nastavení
`test/marketing-nastaveni.test.js` – vše proti lokální databázi.

## Marketing → Emailing (`src/routes/marketing-rozesilky.js`, `src/rozesilky.js`, `src/email-po-objednavce.js`, `src/emailing-publikum.js`)

Marketingové e-maily e-shopu (migrace 088 a 089): hromadné **rozesílky**
skupině lidí, automatický **e-mail po objednávce** a **publikum** nahrané
ze starších systémů. Záložka se do 13. 12. 2026 jmenovala Rozesílky; klíč
práva `marketing.rozesilky` i adresy `/marketing/rozesilky…` zůstaly. Obojí jde přes Resend z adresy
e-shopu (Nastavení → Eshopy, `brandSender`) s odpovědí na jeho reply-to,
vždy jednomu příjemci, bez skryté kopie `EMAIL_BCC` a s odkazem na
odhlášení. Na adresy ve vyhrazených doménách (`example.invalid` apod.)
neodejde nic (`src/email.js`). E-shop se volí `?eshop=` (výchozí Dílna).
Právo `marketing.rozesilky` (migrace ho zkopírovala z Přehledu marketingu),
omezený člověk vidí jen e-shopy svého rozsahu, cizí rozesílku i podle id
dostane 404 (`src/rozsah-eshopu.js`).

**Publikum** (`/marketing/rozesilky/publikum`, tabulka `emailing_kontakty`,
migrace 089): zákazníci a odběratelé ze starých systémů, kteří v One SEILu
nemají objednávky (Toneráček: starý e-shop do 2023, newsletter). Obsluha
nahraje CSV (UTF-8, oddělovač `;`, `,` nebo tabulátor, nejvýš 5 MB a
20 000 řádků) se štítkem zdroje; sloupce se poznají podle hlavičky bez
ohledu na diakritiku a velikost písmen: `email` (povinný), `jmeno`,
`objednavek`, `posledni_objednavka`, `souhlas` (datum udělení),
`odhlaseno` a `firma`. Data jako `2023-07-30` i `30.7.2023`. Stejná adresa
v souboru se sloučí (objednávky sečte, novější datum, odhlášení vyhrává).
Nahrání téhož štítku přepíše dřívější řádky. Adresa s vyplněným
`odhlaseno` se do publika nezapíše, jen se odhlásí (`rozesilky_adresy`,
zdroj `import`), a to platí i po smazání nahrání. Stránka ukazuje
segmenty s počty, zákazníky z objednávek One SEILu a nahrání se
smazáním. Osobní údaje se nahrávají jen přes stránku, nikdy do gitu ani do
migrací.

**Text** se píše ve zjednodušeném formátu, ne v HTML (`textNaHtml()`):
prázdný řádek = odstavec, `**tučně**`, `[text](https://…)` (jen https, http
a mailto, jiné adresy zůstanou textem), řádky `- ` a `1. ` = seznam,
`> ` = tlumený box, `!> ` = zvýrazněný box, `[[Text|adresa]]` = tlačítko
a zástupné značky `{web}`, `{email}` (adresa pro odpovědi) a `{eshop}`.
Všechno se escapuje, barvy akcentu a logo jsou ze značky e-shopu. Obálka
(`obalkaRozesilky()`) má vzhled podle e-shopu (`vzhledEmailu(brand)`, podle
`shops.slug`, neznámý e-shop dostane Dílnu):
- **Dílna** jako e-maily jejího webu: logo na teplém podkladu, písma Figtree
  a EB Garamond, oblé tlačítko.
- **Toneráček** jako transakční e-maily toneracek.cz (`src/lib/email.ts` webu):
  hlavička s přechodem barev značky (záložní `bgcolor` pro Outlook), název,
  maskot `logo_mark_url` a `tagline`, písmo Inter, šedý podklad, tlačítko
  s přechodem, v patičce `logo_wordmark_url` a `claim`.

Obojí má bílou kartu s nadtitulkem a nadpisem, větu „proč vám to přišlo“
s odkazem **Odhlásit se z těchto e-mailů** a patičku s kontakty a řádkou
odesílatele (e-shop, firma, IČO, sídlo z `company_settings`). Náhled
v editoru má podklad podle vzhledu (`podkladNahledu()`) a příklady textu
podle e-shopu. K HTML jde
i textová verze. Editor ukazuje náhled vedle formuláře
(`public/js/rozesilky.js` → `POST /marketing/rozesilky/nahled`, HTML do
`iframe sandbox` s CSP `sandbox`).

**Rozesílka** (`rozesilky`): koncept → test → rozeslat. Segmenty
(`SEGMENTY`, nabídka `dostupneSegmenty()`):
- `zakaznici` (Všichni zákazníci): adresy z objednávek e-shopu
  (`shop_orders` bez stavu Stornována) a z publika s aspoň jednou
  objednávkou (`emailing_kontakty.objednavek > 0`). Opírá se o § 7 odst. 3
  zákona 480/2004 Sb.; u zákazníků, kteří při nákupu nemohli odmítnout
  (staré objednávky, nahraní), je to rozhodnutí majitele, nápověda u segmentu
  to říká.
- `souhlas` (Se souhlasem s novinkami): registrovaní s aktivním účtem
  a `marketing_consent` (Toneráček v `crm_contacts`, ostatní e-shopy
  v `crm_contact_shops`) a nahraní se `souhlas_at`.
- `pletarky`: pletařky e-shopu ve stavu Spolupracuje s aktivním účtem
  (`crm_contact_shops.is_registered AND active`), bez smazaného profilu
  a bez profilů po lhůtě `smazat_po`, každá adresa jednou (ověřená vyhrává,
  neověřené jdou taky, stránka je spočítá). Nabízí se jen e-shopu, který má
  pletařky, nebo konceptu, který ho už má.

Přehled příjemců ukazuje počet, odhlášené a kolik adres je jen z publika
(`nahrano`). Rozeslat jde jen se zaškrtnutým
potvrzením s počtem příjemců a po **testu uložené verze**: každé uložení
po testu chce nový test (`posledni_test_at >= upraveno_at`, hlídá se pod
zámkem řádku v `spustRozeslani()`). Spuštění zapíše příjemce najednou
(segment bez odhlášených) do `rozesilky_prijemci` a přepne stav na
`odesila_se`; odesílá `dorucCekajici()` hned a plánovač každou minutu
dožene, co nedoběhlo. Jeden příjemce = jedna transakce s
`FOR UPDATE SKIP LOCKED`, takže dva kontejnery při nasazení nikomu nepošlou
dvakrát; pauza 600 ms mezi e-maily (limit Resendu). Adresa odhlášená mezi
spuštěním a odesláním je `vynechano`. Chyba se zapíše u příjemce a tlačítko
**Zkusit znovu** vrátí chybné do fronty. Rozeslanou nejde upravit ani
smazat, jen zkopírovat do nového konceptu.

**E-mail po objednávce** (`automaticke_emaily`, druh `po_objednavce`):
rozhodnutí majitele Dílny z 13. 12. 2026, všem zákazníkům, kteří to
v pokladně neodmítli (§ 7 odst. 3 zákona 480/2004 Sb.). Výchozí text je
podle e-shopu (`vychoziPro(slug)`): Dílna (`VYCHOZI`) prosí o fotku výtvoru
odpovědí na e-mail, Toneráček (`VYCHOZI_TONERACEK`) se po 30 dnech ptá
„Nedochází vám už náplň?“ s tlačítkem na web (UTM `pripominka-naplne`)
a odkazem na Moje objednávky. Bez uloženého řádku je vypnutý. Jde k objednávce, která vznikla po posledním zapnutí
(`zapnuto_od`, zapnutí nerozešle e-maily ke starým objednávkám, kde
zákazník nemohl odmítnout), je stará `dni` (výchozí 30) až `dni + 14` dní,
je Vyřízená, zásilka se nevrátila ani nezrušila, není ze schválené nabídky
(zakázka na míru) a adresa se neodhlásila ani tenhle e-mail nedostala za
posledních 60 dní. Tik každých 15 minut, posílá se 9 až 20 h pražského
času, nejvýš 20 za tik. Odeslání drží advisory lock na e-shop a adresu
a podmínky ověří znovu pod ním; výsledek (i chyba, ta se znovu nezkouší)
jde do `emaily_po_objednavce`. Stránka ukazuje náhled, posledních 20
odeslání a test na zadanou adresu (posílá uložený text).

**Odhlášení** (`rozesilky_adresy`): jeden řádek na e-shop a adresu
s náhodným tokenem do odkazu, platí napořád. Odhlásit se jde odkazem
v e-mailu (stránka e-shopu `/odhlaseni`, API
[`/api/eshop/odhlaseni`](api.md#odhlášení-z-marketingových-e-mailů-apieshopodhlaseni-a-apitoneracekodhlaseni)),
jednoklikem z poštovního klienta (`List-Unsubscribe-Post`), zaškrtnutím
v pokladně (`odmitaObchodniSdeleni` u `POST /api/eshop/orders`
i `POST /api/toneracek/orders`), nahráním do publika se sloupcem
`odhlaseno` nebo ručně obsluhou na stránce **Odhlášené adresy**, kde jde
odhlášení i zrušit. Toneráček má stejné API pod `/api/toneracek/odhlaseni`.

Odkaz na odhlášení vede na web e-shopu, takže marketingový e-mail smí
odejít jen e-shopu, jehož web stránku `/odhlaseni` a cestu `/api/odhlaseni`
opravdu má: příznak `shops.odhlaseni_na_webu` (migrace 089, Nastavení →
Eshopy → Identita e-mailů, výchozí vypnuto, migrace zapnula jen Dílnu).
Bez něj `spustRozeslani()` odmítne (`bez-odhlaseni`), zapnout e-mail po
objednávce nejde a už zapnutý `najdiKOdeslani()` nevybere; test na vlastní
adresu projde. Stránky Emailingu to řeknou hláškou. Web toneracek.cz
stránku zatím nemá (ani políčko v pokladně), proto je Toneráček vypnutý.
Transakční pošty (potvrzení, faktury, poptávky pletařkám) se odhlášení
netýká.

Testy: `test/rozesilky-format.test.js` (formát, escapování, obálka,
hlavičky, bez databáze), `test/rozesilky-db.test.js` a
`test/email-po-objednavce-db.test.js` (výběr příjemců, odeslání, souběh,
odhlášení), `test/marketing-rozesilky-route.test.js` (stránky, práva,
rozsah, API), `test/migrace-088.test.js`, `test/emailing-publikum.test.js`
(CSV, bez databáze), `test/emailing-publikum-db.test.js` (migrace 089,
nahrání, segmenty) a `test/marketing-emailing-route.test.js` (publikum,
vzhled Toneráčku, odhlášení přes `/api/toneracek`).

## Obchod → Katalog (`src/routes/obchod-katalog.js`, `src/katalog.js`)

Katalog e-shopů v One SEILu (rozhodnutí majitele 9. 12. 2026, migrace 070):
kolekce, produkty, ceny, parametry, obsah sady a fotky, které si e-shop načte
přes `GET /api/eshop/katalog` (docs/api.md). Prvním e-shopem je Osami.
Toneráček katalog nedostane (má vlastní `/api/toneracek`) a e-shop bez
zapnutého katalogu (Dílna) od One SEILu katalog nedostává, jeho web se nemění.

**Práva.** Sekce Obchod v menu (za CRM), položka `obchod.katalog` s
`defaultDeny`: bez uloženého práva ji neuvidí ani správce. Migrace 070 právo
vložila aktivním správcům, další lidi přidá majitel v Přístupech. Založit
katalog pro e-shop smí jen správce. `/obchod` přesměruje na první stránku
sekce, kterou uživatel smí.

**Zápis.** Každý POST je jedna transakce s `limityTransakce()` (lock 5 s,
příkaz 15 s, nečinnost 10 s). Pořadí zámků je vždy řádek `shop_katalog`
(`zamkniKatalog`) → produkt nebo kolekce → jejich řádky, takže dvě založení
nedostanou stejné SKU a dva zápisy se nezablokují navzájem. Každá změna ve
stejné transakci zvýší `shop_katalog.verze`, ze které je ETag katalogu pro web.

| Route | Popis |
|---|---|
| `GET /obchod/katalog` | Seznam produktů e-shopu (`?eshop=<slug>`, přepínač při víc katalozích): záložky Všechny / Zveřejněné / Koncepty / Problémy s počty, hledání `?q=` v názvu a SKU. Před názvem náhled první fotky, najetím myší se zvětší. Správce dole založí katalog dalšímu e-shopu |
| `POST /obchod/katalog/zalozit` | Jen správce: řádek `shop_katalog` vypnutý (`aktivni = false`), Toneráček odmítnut |
| `POST /obchod/katalog/vytvorit` | Modál Nový produkt: název, kolekce, cena. SKU (`OS-AKA`, předpona ze slugu e-shopu, bez slova „Sada“) a adresa (`sada-aka`) se navrhnou, obsazené dostanou příponu `-2`. Karta se otevře v úpravách |
| `GET /obchod/katalog/:id` | Karta se záložkami (`?tab=`): **Základ** (Popis, Prodej: cena, kolekce, pořadí, název na doklad; Kód a adresa), **Parametry a obsah** (`parametry`), **Fotky** (`fotky`), **Zveřejnění a sklad** (`zverejneni`: kontrolní seznam, Sklad, Smazání), **Historie** (`historie`: události a historie cen). Před názvem náhled hlavní fotky, kliknutím se zvětší. `:id` je veřejné ID (`public_id`, 32 znaků); GET se starým číselným id přesměruje 302 na veřejnou adresu i s dotazem |
| `POST /obchod/katalog/:id` | Uložení záložky, na které je formulář (skryté pole `cast` = `zaklad`, `parametry` nebo `fotky`): zapíše jen svou část a vrátí na stejnou záložku. Bez `cast` (starší stránka) celá karta naráz. Parametr bez hodnoty se neuloží (nový produkt má předvyplněné názvy parametrů z ostatních produktů e-shopu, jinak Čepel, Počet vrstev, Tvrdost HRC, Rukojeť, Délky čepelí). Nová cena jde do `katalog_ceny` |
| `POST /obchod/katalog/:id/zverejnit` | Kontrolní seznam se počítá znovu pod zámkem: cena, aspoň jedna fotka, každá fotka s popiskem, zveřejněná kolekce (nebo žádná), v ostrém skladu vazba na kartu |
| `POST /obchod/katalog/:id/skryt` | Produkt zmizí z katalogu pro web, SKU a adresa zůstanou zamčené |
| `POST /obchod/katalog/:id/smazat` | Jen koncept, který nikdy nebyl zveřejněný a nevede se skladem; historie zůstane u e-shopu bez odkazu na produkt |
| `GET /obchod/katalog/kolekce`, `POST …/kolekce`, `POST …/kolekce/:kid`, `POST …/kolekce/:kid/smazat` | Kolekce e-shopu: název, adresa (prázdná = z názvu), popis, pořadí, zveřejněná. Smazat jde jen prázdnou. `:kid` i `?upravit=` nesou veřejné ID, staré číselné ještě projde |
| `POST /obchod/katalog/:id/fotky` | Nahrání víc fotek najednou (multipart, pole `fotky`): JPEG, PNG nebo WebP do 20 MB, kratší strana aspoň 800 px, nejvýš 40 Mpx, nejvýš 12 fotek na produkt. Soubory se zpracují po jednom (`src/katalog-fotky.js`), hláška řekne, kolik se nahrálo a proč zbytek ne. Stejná fotka u produktu podruhé ne |
| `POST /obchod/katalog/:id/fotky/:fid/smazat` | Smazání fotky; web ji může ze své mezipaměti ukazovat ještě do 24 hodin |
| `GET /obchod/katalog/fotky/:nazev` | Náhled souboru fotky pro kartu (právo `obchod.katalog`) |
| `POST /obchod/katalog/problemy/:pid/vyresit` | Ruční vyřešení problému katalogu (`objednavka-mimo-pokladnu`, `soucet-nesouhlasi`), zapíše `vyresil` a `jak_vyreseno = 'rucne'` |
| `POST /obchod/katalog/:id/sklad` | „Vést skladem“ (jen s právem `obchod.sklad`): `vest=1` připraví `shop_sklad` (režim Vypnuto), založí kartu s kódem = SKU (nebo převezme existující se stejným kódem) a vazbu 1:1. `vest=0` smaže vazbu, jen když karta nemá pohyby, potřeby ani rezervace a nejde o zveřejněný produkt v ostrém skladu; karta zůstane. Obojí zvýší verzi katalogu a zapíše událost `sklad` |

**Stavy produktu.** Koncept (nikdy nezveřejněný), Zveřejněno, Skryto (byl
zveřejněný). Po prvním zveřejnění se SKU a adresa nemění (odkazují se na ně
objednávky, sklad i vyhledávače) a produkt nejde smazat, jen skrýt.
Zveřejněný produkt musí mít cenu. Web ho ukáže, jen když je katalog e-shopu
zapnutý a kolekce zveřejněná; karta jinak varuje.

**Šipky pořadí** v editoru parametrů a obsahu (`public/js/obchod.js`)
prohazují hodnoty polí, ne řádky: pořadí určuje index v názvu pole.

**Fotky** (`src/katalog-fotky.js`). Popisek, druh (sada, čepel, rukojeť,
balení, detail, jiná) a pořadí se ukládají s kartou (pole
`fotka_<id>_popisek`, `_druh`, `_poradi`); popisek je alt text pro nevidomé
a vyhledávače a bez něj produkt nejde zveřejnit. Při nahrání se fotka otočí
podle fotoaparátu, převede do sRGB a zahodí se EXIF i GPS. Uloží se master
JPEG (delší strana nejvýš 2400 px) v `data/katalog/master/` a z něj velikosti
pro web v `data/katalog/fotky/`: WebP 400, 800, 1600 a JPEG 1200 px na šířku.
Jména souborů jsou z SHA-256 obsahu, takže stejná fotka u dvou produktů je na
disku jednou. Soubory se zapisují před transakcí (dočasný soubor a
přejmenování) a mažou až po commitu, a jen když na ně neukazuje žádný řádek.
Práce se soubory běží v procesu po jedné (`podZamkemFotek`, sharp s jedním
vláknem a bez cache), aby nahrání nevzalo serveru paměť. Po startu se
zkontroluje, že soubory z databáze jsou na disku (chybějící jen do logu);
`uklidSirotku()` smaže soubory starší 24 hodin, na které nic neukazuje
(zavolá ho denní kontrola). Adresář `data/` je na VPS trvalý svazek
(docs/nasazeni.md), ze zálohy databáze se fotky neobnoví.

## Obchod → Sklad: jádro (`src/sklad.js`, `src/obchod-upozorneni.js`)

Sklad e-shopů v One SEILu (migrace 071). Karta (`sklad_polozky`) je to, co se
fyzicky počítá; e-shop se na ni váže svým SKU přes `sklad_vazby` (SKU → karta
× počet, Osami 1:1, multipack víc kusů). Zásoba se neukládá: na skladě =
Σ `sklad_pohyby`, aktivní a chybí = Σ rezervací v tom stavu, dostupné =
max(0, na skladě − aktivní − chybí). Přepínač po e-shopech je `shop_sklad.rezim`
(vypnuto / souběh / ostrý, bez řádku vypnuto); Toneráček a Dílna řádek nemají.
Jádro nemá routy ani plánovač: volá ho pokladna, administrace skladu a
dorovnání.

**Zámky.** Jedno pořadí v celém kódu: poradní zámek objednávky
`pg_advisory_xact_lock(52006, hashtext(order_id))` → karty `ORDER BY id FOR NO
KEY UPDATE` → teprve pak čtení a změny `sklad_rezervace`. Řádek rezervace se
mění jen pod zámkem své karty; FOR UPDATE na rezervacích ani objednávkách se
nebere. Příjem, inventura a oprava berou jen karty. Zámky jsou jen transakční.
Obsazená id: 52006 objednávka, 52007 nastavení obchodu, 52008 denní kontrola,
52009 doklad se stejným klíčem (opakované odeslání formuláře). Transakce jdou
přes `transakceSkladu()` (limity, uváznutí a serializace až třikrát znovu).

**Srovnání objednávky** (`srovnejObjednavku`) podle *současného* stavu, ne
podle přechodu; `videny_stav` jen vybírá kandidáty a hlídá, aby informační
problém vznikl jednou:

| Stav objednávky | Cíl | Co se stane |
|---|---|---|
| smazaná, Stornována | ZAVRIT | otevřené řádky `uvolnena` (storno / smazana); při přechodu s nevrácenými vydanými kusy problém `storno-po-vydeji` |
| Vyřízena | VYDAT | otevřené řádky se vydají (pohyb `vydej`, klíč `vydej:rez:<id>`); jen při přechodu se dorovná novým kolem, vratka u vyřízené se znovu nevydává |
| otevřená, nezaplacená karta / převod po `drzet_do` | LHUTA | otevřené řádky `uvolnena` (lhuta), `uvolneno_lhutou` |
| otevřená, uvolněná lhůtou a pořád nezaplacená | LHUTA_TRVA | nic (`obnovit` z endpointu rezervace ji obnoví) |
| jinak otevřená | DRZET | drženo = potřeba: otevře uvolněný řádek, nebo založí nové kolo jako `chybi`; návrat z Vyřízena dá informační `vracena-z-vyrizene` |

Lhůta karty: pokladna a endpoint rezervace nastaví `drzet_do`; karta mimo
pokladnu dostane při první kontrole vznik + `lhuta_karty_min`. Převod drží
`lhuta_prevodu_dni` od vzniku. Zaplaceno = `paid_at`, stav `Zaplaceno`, nebo
u převodu zaplacená zálohovka.

**Krytí** (`srovnejKryti`) na zamčených kartách: dokud je Σ aktivních >
max(0, na skladě), přijde o kus aktivní řádek s nejnižší prioritou (třída 0
nezaplacená karta nebo převod, 1 dobírka, 2 zaplaceno; v třídě novější).
Volné kusy dostanou nekryté řádky srovnaných otevřených objednávek od
nejvyšší třídy a nejstarší, first-fit. Každý nekrytý řádek má otevřený
problém `nekryta-rezervace` (u zaplacené `zaplaceno-bez-zbozi`), krytý ho
vyřeší; záporná zásoba dá `zaporny-stav`. `overKryti()` je poslední příkaz
každé transakce, která mění zásobu nebo rezervace: Σ aktivních > max(0, na
skladě) transakci vrátí.

**Doklady** (číslo z `dalsi_interni_cislo`, pražské datum): příjemka PR
(cena za kus bez DPH se 4 místy včetně podílu vedlejších nákladů, rozpočet
podle hodnoty řádků s cenou na haléř přesně), inventura IV (značka karty
z náhledu; když se mezitím změnil pohyb nebo otevřená rezervace, zaúčtování
se odmítne `inventura-zmena`; zaškrtnuté odeslané balíky se vydají a rozdíl
se počítá až po nich), vratka VR (po kartách od nejnovějšího kola, i
částečná, i u vyřízené; `storno-po-vydeji` vyřeší až vrácení všeho), oprava
OP (povinný důvod). Doklad se stejným `idempotentni_klic` se vrátí jako
opakování. „Odesláno“ (`vydejObjednavky`) vydá otevřené řádky hned.

**Upozornění** (outbox). V transakci vznikne jen řádek `obchod_problemy`
s `push = TRUE` (v ostrém režimu); při ROLLBACKu zmizí. `odesliUpozorneni()`
se volá po commitu bez čekání (a z tiku): v krátké transakci si vezme dávku
`FOR UPDATE SKIP LOCKED` a označí ji, pak mimo transakci pošle
`sendPushToUser` (nejvýš 10 s na volání) aktivním lidem se zařízením a
výslovně povoleným právem `obchod.sklad`, u problémů katalogu
`obchod.katalog`. Každý problém odejde nejvýš jednou. Text nese číslo
objednávky a název zboží, nikdy jméno zákazníka. `src/sklad.js` ani
`src/katalog.js` neimportují `src/push.js` a uvnitř transakcí nových souborů
není push, síť, e-mail, sharp ani `getDb()` (statické testy v
`test/sklad-jadro.test.js`).

## Obchod → Sklad: administrace (`src/routes/obchod-sklad.js`)

Stránky skladu pro lidi s právem `obchod.sklad` (`defaultDeny`, nákupní
ceny; migrace 071 ho vložila aktivním správcům). Zápisy jdou jen přes jádro
(`transakceSkladu` + funkce dokladů); po commitu se bez čekání zavolá
`odesliUpozorneni()`. Formuláře dokladů nesou skrytý `klic` (UUID): druhé
odeslání téhož formuláře vrátí hlášku „Doklad už byl zaúčtovaný“ a nic
nepřidá. Chyba formuláře ho vykreslí znovu s vyplněnými hodnotami (200),
hlášky se do adresy dávají jen jako kód.

| Route | Popis |
|---|---|
| `GET /obchod/sklad` | Záložky Stav (karty: na skladě, rezervováno, chybí, k prodeji, poslední nákupní cena, vazby na e-shopy; hledání `?q=` v kódu, názvu, kódu dodavatele a SKU vazeb, `?eshop=`, `?zasoba=1` jen se zásobou nebo rezervací, stránkování po 100 přes `src/strankovani.js`), Rezervace (otevřené řádky po objednávkách s tlačítkem Odesláno), Problémy (problémy skladu s návodem a Vyřešeno), Pohyby, Doklady. Patička ukazuje stav dorovnání (`obchod_dorovnani_beh`): stojí přes 5 minut = červeně |
| `GET /obchod/sklad/karty/hledat` | Návrhy karet k psaní do pole Karta (`?q=`, JSON `{ karty: [{ kod, nazev, kodDodavatele }] }`, nejvýš 20 aktivních, přesný kód nebo kód dodavatele první; `S.hledejKarty`). Plní `<datalist>` přes `public/js/sklad-karty.js` |
| `GET`/`POST /obchod/sklad/karty/:id` | Karta: stav, otevřené rezervace, vazby, pohyby; úprava názvu, kódu dodavatele, poznámky a „aktivní“ (neaktivní se nenabízí v příjmu a opravě) |
| `POST /obchod/sklad/karty/:id/vazby` | Vazba SKU e-shopu na kartu × kusů karty v jednom kusu SKU (`pridejVazbu`: bez pomocných řádků, vyřeší otevřený `neznamy-sku`, e-shopu bez řádku `shop_sklad` založí Vypnuto) |
| `POST /obchod/sklad/karty/:id/vazby/odebrat` | Zruší vazbu; pohyby ani rezervace se nemění |
| `GET`/`POST /obchod/sklad/karty/nova` | Nová karta bez katalogu: název, kód dodavatele, kód karty (jinak z kódu dodavatele, SKU nebo názvu), nepovinně e-shop + SKU + počet |
| `GET`/`POST /obchod/sklad/z-prodeje` | Karty z prodaného zboží (start Evidence): SKU z objednávek e-shopu bez vazby (bez pomocných řádků, nejvýš 500), návrh karty s kódem ze SKU, názvem z poslední objednávky a kódem dodavatele z položky; existuje-li karta s tím kódem, SKU se k ní připojí. Server bere data z databáze, z formuláře jen vybraná SKU |
| `GET`/`POST /obchod/sklad/prijem` | Příjemka: řádky karta / počet / cena za kus bez DPH (8 řádků, nejvýš 50), vedlejší náklady, dodavatel, číslo přijaté nabídky z Účetnictví (`nakupni_doklady`, druh `prijata_nabidka`), poznámka. Karta se píše textem (kód karty, nebo kód dodavatele z faktury, když ho má jediná karta; `S.najdiKartu`), návrhy podle psaní; formulář nenese seznam karet (jsou jich tisíce). `?karta=<id>` předvyplní kód karty. `?faktura=<id>` příjemka k přijaté faktuře: hlavička faktury, dřívější příjemky k ní, dodavatel a poznámka předvyplněné; má-li faktura vydané objednávky zboží (migrace 083) a ještě žádnou příjemku, řádky se předvyplní z nich (sečtené po kódu dodavatele a ceně, karta přes `S.najdiKartu`, cena jen u objednávek bez DPH v Kč, nejvýš 50 řádků) a hláška řekne, co chybí (karta, řádky bez kódu); po zaúčtování detail dokladu se srovnáním součtu všech příjemek faktury se základem bez DPH (rozdíl pod 1 Kč = sedí) |
| `GET`/`POST /obchod/sklad/dodavka` | Dorazilo: kontrola dodávky k přijaté faktuře s vydanými objednávkami zboží e-shopů (`?faktura=<id>`, `src/dodavka-nakupu.js`, níž). Za každou VO řádky s kódem, objednáno, dorazilo dřív, rozpad do přijatých objednávek a pole Dorazilo teď předvyplněné tím, co zbývá (dodaná VO, která už dodávku měla, 0; řádek bez karty 0); volba Čekám na další dodávku / Zbytek nedorazí; vedlejší náklady za fakturu. Pole `vo_<i>`, `kod_<i>_<j>`, `n_<i>_<j>`, `uzavrit_<i>`. VO potvrzená s touto fakturou se ukáže jako hotová s příjemkou; druhé odeslání nic nepřidá (`saved=opakovani`). Upozorní na ruční příjemky k faktuře. Detail přijaté faktury má tlačítko Dorazilo (a Naskladnit ručně), detail VO odkaz u každé faktury, formulář příjemky k takové faktuře hlášku s odkazem |
| `GET /obchod/sklad/inventura` | Aktivní karty a karty s pohyby po 100 na stránku; filtr `?q=`, `?eshop=`, `?zasoba=1` a `?stav=` (`zbyva`, `napocitane`, `rozdil`, `zmenene`). Lišta s filtrem a hlavička tabulky jsou při posouvání přilepené (`--inventura-lista` měří `public/js/inventura.js`) |
| `POST /obchod/sklad/inventura/karta` | Průběžné uložení jedné karty (JSON `karta`, `napocitano`, `znacka`, `odeslane`) do `sklad_inventura_rozpracovana` (migrace 103, `src/inventura-rozpracovana.js`); zásobu nemění, prázdný počet uložení zruší. Rozpracovaná inventura je jedna společná pro všechny, poslední uložení karty platí. Vrací aktuální značku a `zmeneno`, když se stav od načtení stránky změnil |
| `POST /obchod/sklad/inventura` | Zaúčtuje všechno uložené bez ohledu na filtr jedním dokladem IV (nejvýš 2000 karet) a rozpracovanou inventuru smaže. Když se stav některé karty od počítání změnil, nezaúčtuje nic a ukáže filtr „Ke kontrole“; tam stačí „Počet platí“ nebo nový počet |
| `POST /obchod/sklad/inventura/zahodit` | Smaže rozpracovanou inventuru, zásoba zůstane |
| `POST /obchod/sklad/inventura/seznam` | Seznam „kód;počet“ (středník, tabulátor nebo mezera; kód karty nebo kód dodavatele; nejvýš 500 řádků) uloží počty do rozpracované inventury. Opakovaná karta se sečte, přepsané dřívější počty a nenalezené řádky se vypíšou. Nic nezaúčtuje |
| `GET`/`POST /obchod/sklad/oprava` | Změna o ±n kusů s důvodem (výběr nebo text, povinný); karta textem jako v příjmu |
| `GET`/`POST /obchod/sklad/vratka` | Bez `?order=` seznam objednávek s odeslaným a nevráceným zbožím (rezervace i výdejky Evidence); s ním počty k vrácení po kartách. Víc, než odešlo, neprojde |
| `POST /obchod/sklad/objednavky/:oid/odeslano` | Výdej otevřených řádků objednávky hned (nečeká se na Vyřízena) |
| `POST /obchod/sklad/problemy/:pid/vyresit` | Ruční vyřešení otevřeného problému skladu (`jak_vyreseno = 'rucne'`); problémy katalogu tudy ne |
| `GET /obchod/sklad/doklady/:did` | Doklad: hlavička (i odkaz na fakturu, „faktura smazaná“), pohyby, u inventury řádky (na skladě předtím, odešlo, napočítáno), u příjemky k faktuře srovnání se základem faktury |

**Sklad podle faktur** (migrace 072, rozhodnutí majitele 10. 12. 2026):

- **Příjem** podle přijatých faktur: detail přijaté faktury má pro lidi
  s `obchod.sklad` tlačítko Naskladnit (`/obchod/sklad/prijem?faktura=`)
  a kartu Sklad s příjemkami k faktuře a rozdílem proti základu. Řádky se
  přepisují ručně, nebo je předvyplní vydané objednávky přiřazené k faktuře
  (migrace 083); karta nese kód dodavatele.
- **Dorazilo** (etapa R2, rozhodnutí majitele 14. 12. 2026,
  `src/dodavka-nakupu.js`, plán `.claude/plany/sklad-dilny-z-vydanych-objednavek.md`):
  faktura s vydanými objednávkami zboží e-shopů (VO) se naskladňuje kontrolou
  dodávky, po každé faktuře zvlášť, Dílna (Vlna-Hep) i Toneráček (TOP). Jedna
  transakce na fakturu: VO `FOR UPDATE`, VO bez rozpadu ho dostane z návrhu,
  zámky objednávek z rozpadu a pak karet. Za každou VO příjemka s
  `nakupni_doklad_id` a klíčem `dodavka:<VO>:<faktura>`. Dorazivší kusy
  dostanou objednávky od nejstarší (nejvýš jejich rozpad a to, co jim ještě
  nikdo nevydal), výdej je pohyb `vydej` s `order_id` pod příjemkou; zbytek
  zůstane ve skladu. Karta řádku podle kódu (vazba SKU, kód karty, jediná karta
  s kódem dodavatele v e-shopu), kód TOP sdílený víc kartami podle rozpadu:
  u Toneráčku tak stav zůstane 0. Objednávka sledovaná rezervacemi (Souběh,
  Ostrý) výdej nedostane, kryje ji příjem. VO, ke které dorazilo vše nebo kterou
  člověk uzavře, je Dodaná; rozpad se zkrátí na vydané (chybějící kusy nejdřív
  na vrub zbytku, pak nejmladší objednávky) a vznikne problém `dodavka-chybi`.
  Výdejka Evidence pak vydá jen to, co nekryje VO (`S.krytoNakupem`: vydané
  z dodávky, nebo rozpad nezrušené VO, větší z obou po VO a kartě).
- **Výdej** výdejkou `VY` podle vystavené faktury k objednávce e-shopu se
  skladem (i Evidence), vystavené od `faktury_od`: tik dorovnání
  (`vydejkyPodleFaktur`) volá `S.vydejka()`. Jedna výdejka na objednávku.
  Evidence odepíše položky × vazby bez rezervací (záporný stav = problém),
  Souběh a Ostrý vydají rezervace objednávky jako Vyřízena. SKU bez vazby dá
  `neznamy-sku` s odkazem na Karty z prodaného zboží; kus pak odepíše oprava.
- **Smazaná faktura** (`kontrolaSmazanychFaktur`): výdejka se přepojí na jinou
  vystavenou fakturu objednávky, jinak problém `faktura-smazana` (vratka nebo
  oprava); u příjemky problém. Vyřešený se nevrací.
- **Start Evidence**: Karty z prodaného zboží → Nastavení obchodu: Evidence
  s datem „faktury od“ = den inventury → Inventura (`?eshop=`) → Naskladnit
  z faktur dodavatele od toho dne.

**Karty Dílny a Toneráčku** převzal 10. 12. 2026 jednorázový převod
z Airtable (skript odstraněný 27. 12. 2026, v historii gitu `475e208`). Podle
čeho karty vznikly:

- Karta je fyzické zboží. Dílna: karta na variantu (SKU, kód dodavatele
  varianty, název „produkt – varianta“), balíček s pevnými položkami = vazby na
  karty variant. Toneráček: karta na položku dodavatele (ID Dodavatele = kód
  TOP); víc SKU se stejným kódem = jedna karta a víc vazeb, kód karty dá
  viditelné a nejstarší SKU. Multipack (MC/MT) = vazby na karty náplní. Kupony,
  ukázková data a zdvojená SKU kartu nedostaly.
- Kód karty = SKU, takže katalog One SEIL při „Vést skladem“ kartu převezme.
- Stav zásoby se nepřevedl, u Dílny ho zapsala inventura.

Žádná routa skladu není pod `/api`; cesty jsou zapsané doslova kvůli strážci
a testu katalogu přístupů. Testy: `test/obchod-sklad.test.js`.

## Obchod → Nastavení (`src/routes/obchod-nastaveni.js`)

Jen správce s uloženým právem `obchod.nastaveni` (`adminOnly`,
`defaultDeny`; migrace 071 ho dala aktivním správcům). Přepínač e-shopů
ukazuje všechny e-shopy; karty katalogu, prodeje a mantinelů jen e-shopy
s katalogem v One SEILu (Toneráček ne). Každý zápis je transakce pod zámkem
nastavení e-shopu (52007); u e-shopu s katalogem zvýší verzi katalogu
a zapíše událost `nastaveni` (bez katalogu jen log).

- **Katalog**: zapnout jde jen s vyplněnou identitou e-shopu a aktivní řadou
  čísel objednávek; první zapnutí zapíše `aktivni_od`, které se už neposouvá.
  Vypnutý katalog: web ho nedostane a pokladna vrací `404`.
- **Zastavit prodej**: pokladna odmítá nové objednávky (`503
  prodej-zastaven`), web dál ukazuje katalog; rozpracované platby běží.
- **Mantinely pokladny**: doprava a dobírka nejvýš (Kč), sleva nejvýš (%),
  kusů jednoho produktu a celé objednávky.
- **Sklad**: režim Vypnuto / Evidence / Souběh / Ostrý, „faktury od“ (den
  inventury, 2020 až měsíc dopředu) a lhůty držení (karta 90–1440 minut,
  strop 2–72 h od vzniku, převod 3–60 dní nebo do zaplacení).
  - Evidence jde i bez katalogu (Dílna, Toneráček), chce datum a aspoň jednu
    vazbu; nerezervuje, pokladna ani `/api/eshop/sklad` ji nevidí
    (`S.rezervuje`). Ze Souběhu či Ostrého do ní nejde přímo (rezervace by
    visely), z ní do Souběhu se `sledovat_od` posune na teď a dorovnání
    přeskočí objednávky s výdejkou.
  - Souběh a Ostrý jen s katalogem.
  - Souběh i Ostrý chtějí aspoň jednu vazbu a vazbu u každého zveřejněného
    produktu (zapíná se na kartě produktu „Vést skladem“).
  - Ostrý navíc identitu, aktivní řady objednávek, zálohových faktur i
    faktur, doklad (příjem nebo inventuru, i s nulou) u každé karty s vazbou,
    napsané `OSTRÝ` a potvrzení, že web zakládá objednávky přes pokladnu
    (nebo už nějakou pokladna přijala).
  - Vypnutí po zapnutí chce napsané `VYPNOUT` a zapíše `vypnuto_od`.
    `sledovat_od` se nastaví při prvním zapnutí a nikdy se neposouvá: po
    opětovném zapnutí tik dorovná i objednávky z mezidobí.
  - Sklad jde zatím zapnout jen e-shopu s katalogem.

## Obchod → Slevové kódy (`src/routes/obchod-slevy.js`, `src/slevove-kody.js`)

Položka `obchod.slevy` (`defaultDeny`, ne jen pro správce; migrace 074 ji
zkopírovala z Nastavení obchodu). Přepínač ukazuje všechny e-shopy; u
Toneráčku upozornění, že jeho web kódy neumí.

| Routa | Co dělá |
|---|---|
| `GET /obchod/slevove-kody` | Formulář nového kódu a seznam kódů e-shopu (`?eshop=<slug>`) se stavem (Platí, Teprve bude platit, Vypršel, Ukončen) a použitím: objednávky bez stornovaných a nezaplacených karet, sleva celkem (řádky `SLEVA-REG`) a tržba |
| `POST /obchod/slevove-kody` | Nový kód: procento 1–50, platí od (prázdné = dnes) do (dnes až dva roky dopředu), kód (prázdný = vygeneruje se 8 znaků bez 0/O/1/I/L), poznámka do 200 znaků. Obsazený kód `error=kod-obsazen` |
| `POST /obchod/slevove-kody/:id/ukoncit` | Ukončí platný nebo budoucí kód e-shopu z formuláře, web ho hned odmítne |

Kód nejde upravit ani smazat: objednávky na něj odkazují a jiné procento by
z jednoho kódu udělalo dvě akce. Web se ptá přes
[`GET /api/eshop/slevove-kody/:kod`](api.md) a slevu počítá sám (jen ze
zboží, se slevou účtu se nesčítá, platí vyšší).

## Obchod: pokladna (`src/obchod-objednavka.js`)

`POST /api/eshop/objednavky` (popis v `docs/api.md`) zakládá objednávku v
jedné transakci (`transakceSkladu`, při kolizi čísla objednávky celá znovu):

1. řádek `pokladna_objednavky` s klíčem a otiskem obsahu (souběžný
   požadavek se stejným klíčem počká na commit prvního);
2. produkty `FOR SHARE` (změna ceny bere `FOR UPDATE`): zveřejnění, přesná
   cena, limity kusů, součet;
3. sklad (Souběh / Ostrý): uvolnění propadlých rezervací, zámky karet
   `ORDER BY id`, dostupnost; v ostrém režimu nedostatek = `409`;
4. číslo z aktivní řady (bez řady `503`, nikdy „poslední + 1“);
5. `shop_orders` se stejnými sloupci jako staré API a položky s názvem
   z katalogu, `product_id`, kódem karty a nákupní cenou ze skladu;
6. rezervace (`zacniSledovat` se zdrojem `pokladna` + srovnání) a ověřený
   součet ke klíči.

Po commitu `dokonciKroky`: CRM, zálohovka u převodu, push o nové objednávce
jednou (`dokonceno_at`) a outbox problémů. Výpůjčka kroků platí 2 minuty;
co nikdo nedokončí, doběhne v tiku (`dokonciNedokoncene`, starší než 5
minut). Pořadí zámků a seznam chyb jsou v hlavičce souboru. Testy:
`test/obchod-objednavka.test.js` (mimo jiné 20 souběžných objednávek o
poslední kus) a `test/obchod-nastaveni.test.js`.

## Obchod: dorovnání (`src/obchod-dorovnani.js`)

Tik každou minutu (`startObchodDorovnani` ze `src/server.js`, první po 30 s;
`OBCHOD_DOROVNANI=0` ho vypne). Prvním dotazem zjistí e-shopy s aktivním
katalogem nebo skladem v jiném režimu než Vypnuto; bez nich končí a nic
nezapisuje (Toneráček a Dílna). Jinak:

1. **Sklad – kandidáti** (nejvýš 200): sledované objednávky mladší 180 dní
   nebo s otevřeným řádkem, u kterých se změnil stav, zmizela objednávka,
   uplynula `drzet_do`, nebo je zaplacená objednávka uvolněná lhůtou.
   `srovnejObjednavku` je po srovnání sama vyřadí.
2. **Sklad – nesledované** (nejvýš 100): objednávky e-shopu od
   `sledovat_od`, starší než 2 minuty (staré API vkládá položky po jedné),
   bez řádku `sklad_objednavky` → `zacniSledovat` + srovnání.
3. **Katalog**: objednávka za posledních 7 dní bez řádku
   `pokladna_objednavky` → problém `objednavka-mimo-pokladnu` (jednou na
   objednávku; ze schválené nabídky bez pushe); `shop_orders.total_price`
   ≠ ověřený `pokladna_objednavky.celkem` u otevřené objednávky → problém
   `soucet-nesouhlasi`, který se po srovnání součtu vyřeší sám. Pak
   `dokonciNedokoncene`: kroky po commitu pokladny (CRM, zálohovka, push),
   které se nedokončily do 5 minut (nejvýš 20 za tik).
4. **Denně od 3:30** pražského času jeden proces (zámek 52008 a
   `obchod_dorovnani_beh.denni_kontrola_den`): srovnání všech sledovaných
   objednávek (nejvýš 5000), kontrola invariantů (`invarianty()`: rezervováno
   nad zásobu, odeslaný řádek bez výdeje, vratky ≠ `vraceno`, otevřená
   objednávka drží jiný počet než potřebuje, uzavřená s rezervací, objednávka
   z pokladny se součtem položek ≠ `total_price`) → problém
   `invarianty` (`den:<datum>`) s pushem; úklid fotek katalogu bez řádku
   (`uklidSirotku`).
5. **Od 9:00** jednou za den (`souhrn_den`) push lidem s právem
   `obchod.sklad`: převody nezaplacené přes 3 dny, karty přes 6 hodin a
   dobírky neodeslané přes 5 dní, které drží kusy (jen ostrý režim, jen když
   je co hlásit).
6. Puls do `obchod_dorovnani_beh` (patička Obchod → Sklad) a odeslání outboxu.

Každá objednávka jde ve vlastní transakci (`transakceSkladu`); chyba jedné
tik nezastaví. Po třetím neúspěchu za sebou (počítá se v paměti procesu)
vznikne problém `dorovnani-selhalo`, po prvním úspěchu se vyřeší. Testy volají
`tikObchodu(sql, log, { jenEshopy, odeslat: false, ted })` přímo
(`test/obchod-dorovnani.test.js`).

## Obchod: sortiment Dílny a Toneráčku (`src/sortiment.js`)

Katalogy Dílny a Toneráčku vede One SEIL (migrace 075), weby je od 18. 12. 2026
čtou odsud, dřív z Airtable. Oba weby si katalog drží ve snímku v paměti
a skládají ho ze „surových tabulek“: záznam `{ id, pole }`, pole podle klíčů
jejich schématu (GET `/api/eshop/sortiment`, [api.md](api.md)). ID záznamů
(`rec…`) a tvar hodnot zůstaly z Airtable a weby na nich stojí: prázdné pole
chybí, zaškrtnuté je `true`, vazba je pole ID.

- **Schémata v kódu**: `src/sortiment-schema-dilna.js` (7 tabulek)
  a `src/sortiment-schema-toneracek.js` (produkty, multipacky, tiskárny):
  klíče, typy, vazby, volby a nápovědy. Pole `typ: 'vypocet'` počítá One SEIL
  (cena ×1,8, cena multipacku, upsell, název tiskárny; `vzorec` popisuje
  pravidlo).
- **Data plní** správa sortimentu a denní importy dodavatelů (Vlna-Hep u Dílny,
  TOP u Toneráčku), obojí níž. Každý zápis zamkne řádek `sortiment_eshopu`
  a při změně zvýší verzi.
- API vydává data jen se zapnutým `sortiment_eshopu.api`; oba e-shopy ho mají
  zapnuté a v administraci se nevypíná.
- Import z Airtable, přepnutí zdroje a návrat na Airtable se 27. 12. 2026
  odstranily (v historii gitu `475e208`). Ze sloupce `sortiment_eshopu.zdroj`
  čte už jen `src/plan-nakupu.js`, viz [databaze.md](databaze.md).

**Ceny a vypočtená pole** (`src/sortiment-vypocty.js`; cenotvorba je v One
SEIL, rozhodnutí majitele 10. 12. 2026):

- Toneráček: pravidla převzatá ze vzorců a souhrnů Airtable
  (cena = nákupní TOP × 1,8 surově, web zaokrouhlí; cena za stránku jen
  u kategorie „Tonery“; upsell; multipack 0,9 × součet cen náplní, nejmenší
  sklad náplní se skladem, součet hmotností, barvy a tiskárny náplní; název
  tiskárny). Zkouška 10. 12. 2026 proti hodnotám z Airtable: shoda u všech
  9 775 záznamů kromě čtyř záměrných odchylek: T02118 bez kapacity (Airtable
  psal „Infinity Kč / 1 x A4“, One SEIL nic) a upsell tří náplní ve dvou
  multipackách (Airtable slepil „MC0109MC0110“, One SEIL odděluje čárkou).
- `prepocetToneracku(pred, po)`: po změně vstupů (cena a sklad TOP, vazby)
  vrátí záznamy s novými vypočtenými poli. Ruční cena má přednost: cena
  produktu nebo multipacku, která už před změnou neseděla na vzorec, zůstane
  (stejně jako u Dílny). Ostatní vypočtená pole se přepočítají vždy.
- Dílna: ceny jsou individuální (rozhodnutí majitele 12. 12. 2026),
  prodejní cenu s DPH nastavuje člověk; pravidlo „nákup + 10 % + DPH“
  skončilo 11. 12. 2026. Vypočtená jsou jen pole bez DPH (`vypoctiDilnu`):
  nákupní bez DPH = nákupní s DPH / 1,21, prodejní bez DPH = prodejní s DPH
  / 1,21, prázdné = 0. `prepocetDilny` je přepočítá vždy, ruční je jen vstup
  (cena).

**Import feedu Vlna-Hep** (`src/sortiment-vlnahep.js`,
`scripts/import-vlnahep.js`): převzatý 12/2026 z webu Dílny i s testy.
Feed = skupiny (produkty) a položky (varianty); u existujících záznamů mění
jen pole feedu (sklad dodavatele, balení, nákupní cena s DPH a z ní nákupní
bez DPH, lhůta, odkaz, fotky, EAN), prodejní cenu, náš sklad, zaškrtnutí ani
texty ne. Feed dává ceník: nákupní cena s DPH = ceník × (1 − partnerská
sleva produktu `slevaDodavatele`) na dvě desetinná místa jako feed
(rozhodnutí majitele 29. 12. 2026; do té doby byly ceny se slevou na
desetníky, zboží ve feedu import srovná). Slevy u Vlna-Hep jsou 0, 20 a 30 %
podle řady (potvrdil majitel 12. 12. 2026). Produkt bez vyplněné slevy
nákupní ceny existujících variant nemění, nové dostanou ceníkovou a import
upozorní. Slevy předvyplní `scripts/import-vlnahep.js --slevy`: z dnešních
nákupních cen a ceníku odvodí nejčastější slevu produktu v celých %,
vypíše varianty, které na ni nesedí (víc než 0,05 Kč od přesné hodnoty,
bez slevy na haléř), a s `--zapsat`
vyplní jen produkty, kde sedí všechny a slevu ještě nikdo nevyplnil; nové záznamy dostanou ID tvaru `rec…`; co z feedu zmizí, dostane
nulový sklad dodavatele. Nová varianta existujícího produktu převezme cenu
variant téhož produktu se stejnou nákupní cenou s DPH (cena 0 ani
nejednotné ceny se nedědí); když taková není, zůstane skrytá bez ceny
a import upozorní. Nový produkt je skrytý a cenu mu člověk doplní jako
základní. Položka bez ITEMGROUP_ID dostane vlastní produkt (když skupinu
dodavatel doplní později, import variantu do skupiny přesune); je-li ale
její varianta už u jiného produktu (ponožky 36-37 přidané ručně
k Pleteným ponožkám 12. 12. 2026), patří k němu a import mění jen
variantu. Zastaví ho úbytek víc než 5 % položek (`--vyradit`),
změna nákupní ceny s DPH o víc než 50 % (`--ceny`) a strop zápisů (`--strop`,
výchozí 300). Skript bez `--zapsat` jen vypíše plán; zápis (`zapisVlnaHep`)
zamkne sortiment, naplánuje po zámku, zapíše, ověří čtením a zvýší verzi.
Adresa feedu nese přístupový token dodavatele: skript ji bere jen ze souboru
(`--url-soubor`) a nevypisuje ji. Denně import dělá server (odstavec Denní
import Vlna-Hep níž).

**Správa sortimentu** (`src/routes/obchod-sortiment.js`,
`src/sortiment-sprava.js`, stránky `/obchod/katalog/sortiment`, právo
`obchod.katalog`, data jen e-shopů v rozsahu člověka): seznam záznamů
po tabulkách schématu (záložky s počty, hledání v názvu a textových polích
nebo podle ID `rec…` či veřejného ID, filtry, filtr podle
vazby z detailu, stránkování; tabulka s obrázky má před názvem náhled, který
se najetím myší zvětší) a detail záznamu s úpravami přímo na stránce (tužka →
pole → Uložit). Stránka Katalog posílá na sortiment e-shopy, které katalog
v One SEIL nemají, a sortimentnímu e-shopu katalog založit nedovolí.

- Seznam (od 28. 12. 2026) bez volby v adrese ukazuje jen záznamy zobrazené
  na webu (`zobrazeno=ano`; `ne` skryté, `vse` všechno), s filtrem vazby
  z detailu všechny. Když hledání odpovídají i skryté, napíše kolik. Filtry
  `f_<pole>` (Toneráček výrobce, typ, barva; Dílna značka, kategorie, u variant
  produkt; `filtryTabulky`), `sklad` (sklad dodavatele ano/ne), `ceny`
  (dražší nebo levnější než celý trh, bez ceny na trhu, marže pod 20 %, chybí
  nákup) a `razeni` (`nazev`, `nakup`, `prodej`, `marze`, `trh`, s mínusem
  sestupně, kliknutím na hlavičku) jsou v `src/sortiment-ceny.js`. Filtr
  a řazení podle cen počítají ceny celého výběru mimo databázi. Hlavička
  tabulky drží pod horní lištou, obal tabulky proto není posuvný a v užším
  okně vedlejší sloupce zmizí. Karty Napojení webu a Konkurenti jsou pod
  tabulkou. Cena konkurenta pod 20 % naší prodejní ceny kusu (`PODIL_MIMO`)
  se do rozsahu ceny na trhu nepočítá, okénko ji ukáže jako „mimo rozsah“.

- Detail má adresu `/obchod/katalog/sortiment/<public_id>` (veřejné ID
  z migrace 081 určuje i e-shop, `?eshop=` netřeba). Stará adresa
  s `rec…?eshop=` se při GET přesměruje 302, POST na ni ještě projde.
  Záložky (`?tab=`): **Údaje** (pole po kartách Základní údaje, Popis
  a obrázky, Ceny a čísla, Napojení na další záznamy; jediný formulář),
  **Fotky** (`obrazky`, jen tabulka s poli obrázků: řádky `fotky`,
  `fotkaUrl`, `fotkaDalsi`, `obrazekUrl`, `image`, `logoUrl`, relativní
  adresa vůči webu e-shopu, `obrazkyZaznamu`), **Vazby** (`vazby`, záznamy,
  které na tenhle odkazují), **Vypočtené** (`vypoctene`, vypočtená pole bez
  ručního přepsání a systémová pole), **Historie** (`historie`, posledních
  30 událostí). Před názvem náhled prvního obrázku, kliknutím se zvětší.

- Co jde upravit (`procNeupravit`): všechno kromě systémových polí,
  vypočtených polí (výjimka: cena produktu a multipacku Toneráčku jde
  přepsat ručně; prázdné pole ceny = zpátky podle vzorce), interního skladu
  Dílny, SKU a polí s „Neměnit“ v popisu (slug, skupina dodavatele). Důvod
  zámku je u pole napsaný.
- Vazby s protějškem v druhé tabulce (Toneráček: produkt ↔ multipack,
  produkt ↔ tiskárna; `protejsekVazby`, `upravyProtejsku`) se mění na obou
  stranách naráz: přidaný záznam se připíše na konec
  protějšku (u tiskárny pořadí rozhoduje, které náplně web ukáže první),
  odebraný z něj zmizí; protějšek dostane událost „Změna vazby u …“.
  Vazby Dílny protějšek nemají. Výběr vazby podle velikosti cílové tabulky:
  jednoduchá nabídkou s hledáním do 3 000 záznamů, na víc záznamů
  zaškrtávátky do 40, jinak psaním: dnešní vazby jsou zaškrtnuté řádky,
  pole *Přidat* nabízí záznamy z `/obchod/katalog/sortiment/hledat` (JSON,
  SKU, název nebo ID) a bez JavaScriptu text dohledá server (`najdiZaznam`).
- Uložení (`ulozZaznam`) zamkne sortiment e-shopu i záznam a odmítne
  souběh (verze = čas poslední změny, kterou formulář četl). Přepočítá
  vypočtená pole celé tabulky (`prepocetDilny`, `prepocetToneracku`), pole,
  které člověk právě změnil, přepočet nepřepíše. Číslo se porovnává na
  tolik míst, kolik formulář ukládá (`stejneNaMista`): cena ze vzorce
  134,982 se uložením jiného pole nezmění na ruční 134,98. Vyplní i pole
  poslední změny (typ `zmeneno`). Každý zapsaný záznam (i přepočtený
  a protějšek) dostane událost
  v `sortiment_udalosti` se změnami bylo → bude; detail ukazuje posledních 30.
- Nový záznam (`/obchod/katalog/sortiment/novy`, `zalozZaznam`): vyplnit jde i
  neměnná pole, která jsou povinná (SKU, adresa Dílny). SKU se uloží velkými
  písmeny a musí být volné v celém sortimentu, slug malými písmeny a volný v
  tabulce; záznam bez názvu (tiskárna bez značky a modelu) neprojde. Nové ID má
  tvar `rec…` jako ostatní, záznam jde na konec tabulky, protějšky a vypočtená
  pole se zapíšou hned, událost `zalozeni`. Po chybě se formulář vrátí s
  vyplněnými hodnotami (422). Mazat záznamy One SEIL neumí, záznam se skryje na
  webu.
- Hromadně (zaškrtnuté řádky, nejvýš 500) jde jen zobrazit a skrýt na webu.
- **Napojení webu** (karta nad seznamem, jen správce, `napojeniWebu`): stav
  API a verze dat, aktivní klíče e-shopu a kdy se e-shop naposledy ptal,
  u Dílny řádek *Interní sklad* (režim a datum „faktury od“, nebo proč web
  dostává uloženou hodnotu), posledních 5 událostí `nastaveni` (přepnutí
  z Airtable) a posledních 5 importů dodavatele s tlačítkem *Pustit import
  teď*. Nastavení na straně webu popisuje `docs/environment.md` webu
  Toneráčku a `docs/sortiment.md` webu Dílny (§ 7).
- Položka balíčku Dílny musí mít variantu, nebo produkt (`jednoZ` ve
  schématu, chyba `jedno-z`); kontroluje se jen při úpravě těchto polí.

**Interní sklad Dílny ze skladu One SEIL** (`src/sortiment-sklad.js`,
rozhodnutí majitele 10. 12. 2026): web pole *Skladem (ks)* variant nezapisuje,
One SEIL ho počítá při každém čtení sortimentu (schéma `skladZeSkladu`:
varianty, `skladem`):

- skladem SKU = ⌊(na skladě − otevřené rezervace − nevyfakturováno + zbytek
  na cestě) / počet⌋, nejmenší přes vazby karet, nejméně 0; SKU bez vazby má 0.
  Na skladě = součet pohybů karty (inventura, příjem z faktur Vlna-Hep po
  celých baleních, takže zbytek balení je skladem sám, výdejky podle
  faktur, vratky, opravy).
- Nevyfakturováno = kusy objednávek e-shopu bez výdejky a bez sledování
  (`sklad_objednavky`): ne storno, smazané ani čekající na platbu kartou
  (`STAVY_BEZ_PRODEJE`), bez faktury vystavené před „faktury od“ (ty jsou
  v inventuře) a nejvýš 30 dní před „faktury od“
  (`OBJEDNAVKY_PRED_FAKTURAMI_DNI`). Kusy, které objednávce kryje vydaná
  objednávka zboží (rozpad, migrace 093: vydané kontrolou dodávky nebo
  čekající v rozpadu nezrušené VO, po VO a kartě větší z obou), se
  neodečítají (etapa R3, rozhodnutí majitele 14. 12. 2026).
- Zbytek na cestě se přičte: zbytek balení do skladu z VO ve stavu Objednaná,
  který ještě nedorazil (řádky rozpadu bez objednávky a zaniklých objednávek
  minus kusy z VO, které už přišly do skladu). Web Dílny ukazuje jen Skladem,
  bez počtu (rozhodnutí majitele 14. 12. 2026).
- Platí jen se skladem e-shopu v režimu Evidence, Souběh nebo Ostrý
  s datem „faktury od“; jinak API vydává uloženou hodnotu.
  Hlavička odpovědi API říká `sklad: "one-seil"` (se `skladRezim`
  a `skladOd`), nebo `"zaznamy"`. ETag nese i otisk kusů (`otiskKusu`),
  takže nová objednávka nebo pohyb skladu změní odpověď, i když se
  záznamy nezměnily.
- `bez_objednavky=<id>` (jen se `sku`) spočítá kusy bez dané objednávky:
  web tak po zaplacení zjistí, kolik bylo skladem před ní, a pošle
  e-mail „Objednat u dodavatele“ na chybějící kusy.
- V administraci je pole jen ke čtení (`PROC_SKLAD`), seznam
  i detail ukazují spočítanou hodnotu.

**Denní import Vlna-Hep v One SEIL** (`src/sortiment-vlnahep-denne.js`,
start v `src/server.js`): od 18. 12. 2026 ho dělá One SEIL, dřív GitHub
Actions webu. Adresa feedu z `VLNAHEP_FEED_URL` (jen https, nese
token dodavatele, nevypisuje se ani v chybě), `VLNAHEP_IMPORT=0` denní běh
vypne. Kontrola každých 10 minut, okno od 4:30 pražského času, jeden
úspěšný import za den, nepovedený znovu po hodině, nejvýš 3 pokusy
denně, strop zápisů 3 000. Každý běh je událost `import` v historii
sortimentu (`detail.zdroj = 'vlnahep'`, `ok`, `rucne`), nepovedený
navíc push (`sortiment_import`). Pojistky (úbytek položek, skok nákupní
ceny) běh zastaví; správce ho pak pustí tlačítkem *Pustit import teď*
na kartě Napojení webu (`POST /obchod/katalog/sortiment/import-vlnahep`,
volby povolit úbytek a velké změny cen, běží na pozadí, souběh odmítne);
karta ukazuje posledních 5 importů.

**Import cen a skladu TOP** (`src/sortiment-top.js`,
`src/sortiment-top-denne.js`, `scripts/import-top.js`; zadání majitele
17. 12. 2026): nákupní cena a sklad produktů Toneráčku přímo ze SQL databáze
POHODY dodavatele u STORMWARE (MS SQL přes `tedious`, jen čtení, pouští jen
IP z whitelistu). Dřív je scénář v Make zapisoval do tabulky Dodavatelé
v Airtable, naposledy 31. 8. 2026.
- Zásoby: sklad `= TOPKA =` s nenulovou cenou v cenové hladině `SEIL`
  (`SkCeny`, `SKzCn.ProdejC`, bez DPH); sklad = `StavZ − Rezer`, nejméně 0.
  17. 12. 2026 2 080 kódů, přesně ty, které vedl Make (cena seděla
  u 2 079 z 2 080). Sklady REKLAMACE a NEPOUŽÍVAT nejsou naše; účet vidí
  i hladiny jiných odběratelů TOP, čte se jen SEIL.
- Párování podle `supplierCode` (bez okrajů, velkými písmeny); víc
  produktů může sdílet kód. Kód mimo zásoby = `costPrice` [0] a `stock` [0],
  web produkt neprodává; produkt bez kódu (kupóny) beze změny. Hodnoty mají
  tvar vyhledávání (pole s jedním číslem), přepočet (`sPrepoctem`,
  `prepocetToneracku`) dopočítá prodejní cenu, cenu za stránku a multipacky,
  ruční cena zůstane. Kódy TOP bez produktu (17. 12. 2026: 182) import jen
  počítá, nic nezakládá.
- Pojistky: úbytek cen u víc než max(20, 5 %) produktů s cenou import
  zastaví (jiná databáze nebo hladina); skok nákupní ceny o víc než 50 %
  se nezapíše (sklad ano) a hlásí se. Obojí povolí tlačítko pro jeden běh
  (`POST /obchod/katalog/sortiment/import-top`, jen správce, na pozadí)
  nebo `--ceny`, `--vyradit` u skriptu.
- Databáze: POHODA má databázi na rok (`StwPh_01546449_<rok>`), TOP vede
  i rok 2026 v jednotce 2025. Bez `TOP_DB_NAME` se vezme nejnovější
  dostupná; 3 dny bez uložení = upozornění v události a push.
- Denně od 5:00 (kontrola každých 10 minut), jeden úspěšný za den, po
  chybě za hodinu, nejvýš 3 pokusy; událost `import` s `detail.zdroj =
  'top'` (počty, nezapsané skoky, upozornění), nepovedený nebo s upozorněním
  push. `TOP_IMPORT=0` vypne. Karta Napojení webu ukazuje posledních 5.
- `scripts/import-top.js` bez `--zapsat` vypíše plán proti sortimentu
  (spárováno, kódy mimo TOP, kódy bez produktu, změny cen). Zkouška
  17. 12. 2026 nad kopií sortimentu z Airtable: spárováno 2 083 produktů,
  40 s kódem mimo zásoby (v Airtable už cena 0), změna nákupní ceny 5
  (jedna o 0,30 Kč, čtyři prázdné na 0), sklad 1 205 produktů a 122
  multipacků; zápis 0,35 s, druhý běh nic.

Testy: `test/migrace-075.test.js`, `test/sortiment-api.test.js`,
`test/sortiment-vypocty.test.js`, `test/sortiment-vlnahep.test.js`,
`test/sortiment-sprava.test.js`, `test/sortiment-p4b.test.js`,
`test/sortiment-p5.test.js`, `test/sortiment-top.test.js`.

## Ceny a konkurence v Katalogu (`src/sortiment-ceny.js`, `src/konkurence.js`)

Seznam produktů, variant (Dílna) a multipacků (Toneráček) ukazuje nákup bez
DPH, prodej s DPH, marži a cenu na trhu (multipacky bez ceny na trhu).

- Nákup: Dílna `nakupCenaDph` / 1,21 (feed Vlna-Hep po partnerské slevě),
  Toneráček `costPrice` (TOP), multipack součet náplní (chybí-li jedna, nic).
  Produkt Dílny ukazuje rozsah zobrazených variant.
- Marže = (prodej bez DPH − nákup) / prodej bez DPH; v Kč po najetí myší.
- Cena na trhu: nejnižší až nejvyšší cena u konkurentů, po najetí myší,
  zaměření nebo klepnutí domény s cenou, odkazem a dnem přečtení. Z obchodu se
  bere nejlevnější stránka zboží, cena starší 14 dní se neukazuje.
- Konkurenty (nejvýš 5) mění správce v kartě nad seznamem
  (`POST /obchod/katalog/sortiment/konkurence`). Výchozí založila migrace 105.
- Čtení: mapa webu jednou týdně, jen adresy, které můžou být naše zboží;
  spárované stránky denně, ostatní po 14 dnech, nejvýš 1 000 stránek na
  obchod a den. Platí robots.txt i Crawl-delay (jinak 3 s), po 403, 429
  nebo pěti chybách za sebou 6 hodin pauza. `KONKURENCE=0` vypne.
- Párování (`src/konkurence-parovani.js`): Dílna EAN a k tomu řada nebo
  odstín v názvu, jinak značka, řada a číslo odstínu; Toneráček kód originální
  náplně, jen kompatibilní jednotlivé náplně, u kódu s víc barvami i barva.
  Co není jisté, cenu na trhu nemá.

Testy: `test/konkurence.test.js`, `test/migrace-105.test.js`.

## Archiv Airtable (`scripts/archiv-airtable.js`)

Před vypnutím Airtable (konec roku 2026) se základny archivují. Skript
jen čte: pro každou základnu složka `<cíl>/<datum>/<název>__<appId>/`
se `schema.json` (tabulky, pole s ID, typy a volbami, pohledy),
`tabulky/*.json` (všechny záznamy, pole pod názvy; u příloh název, typ,
velikost a místo v archivu, propadající odkazy Airtable ne),
`tabulky/*.csv` (český Excel: středník, UTF-8 s BOM, vazby jako názvy
propojených záznamů, přílohy jako cesty), `prilohy/` a přehledem
(`prehled.json`, `PREHLED.txt` s počty a chybami). Přílohy se stahují hned
po každé stránce záznamů, propadlý odkaz si skript obnoví ze záznamu.

    node scripts/archiv-airtable.js --token-soubor=cesta --cil=adresář \
      [--baze=appA,appB] [--tabulky=tblA,tblB] [--bez-priloh]

Bez `--baze` všechny základny, které token vidí. Token jen ze souboru
(`data.records:read`, `schema.bases:read`), nevypisuje se, `.env` se
nenačítá. Archiv obsahuje osobní údaje: složky jen pro vlastníka (umask
077), mimo git. API nedá komentáře, historii změn, automatizace, rozhraní
ani nastavení pohledů. Zkouška 13. 12. 2026: Toneráček celý 12 780 záznamů
za 31 s, katalog Dílny 2 928 záznamů za 8 s. Pomocné funkce
`scripts/lib/archiv-airtable.js` a `scripts/lib/airtable.js`, testy
`test/archiv-airtable.test.js` a `test/airtable-klient.test.js`.

Stav 27. 12. 2026: Dílna a Toneráček jsou v archivu z 13. 12. a z 27. 12. 2026
(`.claude/archiv-airtable/<datum>/`, mimo git). Starší se nemaže, jen v něm jsou
poptávky a pletařky smazané v Airtable 13. 12. Tabulky Toneráčku Dodavatelé,
Návrhy produktů a SKU One SEIL nepřevzal, zůstávají jen v archivu. Ostatní
základny účtu (i personální, převzaté 8/2026) v archivu nejsou; až budou, skript
se smaže.

## API e-shopů

`/api/toneracek/*` (`src/routes/toneracek.js`, klíč `TONERACEK_API_KEY`)
a `/api/eshop/*` (`src/routes/eshop-api.js`, klíč z detailu e-shopu →
*Napojení e-shopu*), popis v [api.md](api.md). `/api/eshop` má navíc
poptávky a pletařky (ty jen e-shop s výrobními kroky poptávek). Starší multi-shop API
`/api/v1` (`src/routes/api.js`, hlavička `X-API-Key`) a Swagger na
`/api/docs` byly 26. 10. 2026 odstraněny – nikdo je nepoužíval a klíč
z `api_keys` otevíral všechny kontakty v CRM.

---

## Push notifikace (`src/routes/push.js`)

| Route | Popis |
|---|---|
| `GET /api/push/vapid-key` | Vrátí VAPID public key pro JS |
| `POST /api/push/subscribe` | Registrace push subscription |
| `POST /api/push/unsubscribe` | Odregistrace |
| `POST /api/push/status` | Stav subscription pro aktuální zařízení |

Uživatel zapíná notifikace v Můj profil, záložka Notifikace (`/profil?tab=notifikace`). Každý uživatel/zařízení má vlastní subscription. Při nové objednávce `sendPushToAll()` odešle notifikaci všem registrovaným. Novou poptávku pošle `sendPushOpravnenym()` jen aktivním uživatelům s právem `ucetnictvi.poptavky` a zapnutou volbou „Nová poptávka“ (`user_notification_prefs.notify_nova_poptavka`), a z nich jen člověku přiřazenému k systému poptávky; bez něj a u poptávky bez e-shopu těm, kdo vidí všechny systémy (viz Přijaté poptávky). Text nese číslo, jméno a typ, ne e-mail.

---

## VPS Monitoring (`src/routes/monitoring.js`)

| Route | Popis |
|---|---|
| `GET /nastaveni/healthchecky` | Správa healthchecků a notifikačních kanálů |
| `POST /nastaveni/healthchecky/vytvorit` | Nový healthcheck |
| `POST /nastaveni/healthchecky/:id/toggle` | Aktivovat / deaktivovat |
| `GET /api/healthchecks/status` | Poslední výsledky pingů (JSON) |

Notifikační kanály: Discord (webhook URL), E-mail (Resend). Notifikační pravidla definují event_type + threshold → kanál.

---

## Lidé & tým (`src/routes/people.js`)

| Route | Popis |
|---|---|
| `GET /lide/tym` | Seznam uživatelů systému |
| `POST /lide/tym/vytvorit` | Nový uživatel (admin only) |
| `GET /lide/tym/:id` | Detail člena týmu – `:id` je `users.public_id` |
| `POST /lide/tym/:id` | Úprava (osobní údaje, banka, role) |
| `POST /lide/tym/:id/foto` | Upload fotky člena |
| `GET /lide/pristupy` | Přístupová matice – sekce × uživatelé |
| `POST /lide/pristupy` | Uložení matice |

V URL detailu je `public_id` (12 hex znaků), ne pořadové číslo. Staré číselné
odkazy se přesměrují na kanonickou adresu, takže záložky v prohlížeči fungují dál.

### Přístupová matice

Katalog sekcí systému žije v `src/access.js` – jeden zdroj pravdy pro matici,
levé menu i strážce rout v `src/server.js`. Menu vlastní seznam stránek
nemá, skládá ho `src/menu.js` z katalogu: **nová stránka se přidává jen do
katalogu** (v Účetnictví do stromu `strom`), nová sekce navíc do pořadí
`MENU_SEKCE`. Co katalog nezná, matice neukáže a strážce pustí každého.

Strážce porovnává vzor routy (`request.routeOptions.url`), ne URL požadavku:
router cestu před hledáním dekóduje, takže `/crm/%66irmy` by se v katalogu
nenašlo a do routy `/crm/firmy` se dostalo. Deaktivovaný účet s živou session
strážce neřeší, proto ho přesměruje už hook s přihlášením, jinak by jeden
požadavek došel na routu bez kontroly.

Pravidla vyhodnocení:

- Bez uloženého záznamu platí „vidí“ – nasazení migrace nikomu nic neodebere.
  Výjimkou jsou položky s `defaultDeny` (Ekonomika lidí, Mzdy, Přijaté poptávky →
  Všechny systémy, Obchod → Katalog): ty bez záznamu neplatí a otevře je až
  zaškrtnutí v matici.
- Přehled sekce (`prehledSekce`) platí jen spolu s aspoň jednou další stránkou
  téže sekce (viz Přehledy sekcí u Dashboardu).
- Matice umí jen ubírat: `adminOnly` sekce zůstane nedostupná i zaškrtnutá.
- Správce nikdy nepřijde o `GET /lide/pristupy`, jinak by se zamkl.
- Podprávo (`podprava` u položky katalogu: Přijaté poptávky → Všechny systémy, Hromadné mazání faktur, Úkoly → Všechny úkoly)
  je v matici řádek pod položkou a platí jen spolu s ní (`isAllowed` kontroluje
  i položku). Přepínač sekce ho nezaškrtne, musí se vědomě. Klíč je
  v `ACCESS_KEYS`, matice ho tedy uloží; vlastní cestu nemá, hlídá ho kód modulu.
- Matice ukládá každý klíč katalogu (nezaškrtnutý = false). Formulář proto nese
  otisk katalogu (`VERZE_KATALOGU`, skryté `acc_verze`): stránka otevřená před
  nasazením nové položky se neuloží a řekne proč, jinak by novou položku všem
  odeslaným vypnula (např. seed Všech systémů z migrace 061).
- Skrytí položky z menu nestačí – `preHandler` v `src/server.js` vrací na
  zakázané cestě 403 (`views/pages/errors/403.ejs`), a to i pro POST.

Přehled toho, co konkrétní člověk vidí, je na `/lide/tym/:id?tab=pristupy`.

### Rozsah podprojektů (migrace 078 a 079)

Matice říká, který modul kdo vidí; rozsah říká, které podprojekty a data
kterých e-shopů v nich uvidí (rozhodnutí majitele 12. 12. 2026, první případ:
člověk jen pro Osami a Isvanu). Přiděluje se po podprojektech z Projektů, ne po
e-shopech: v matici je oddíl Podprojekty s řádkem „Jen vybrané podprojekty“
(`pp__<id>__omezit`) a pod ním podprojekty seskupené po projektech, u každého
jeho e-shop (`pp__<id>__p_<podprojekt>`). Ukládá se v `users.jen_vybrane_eshopy`
a `user_podprojekty`; výběr bez vlajky se nepoužije, vlajka bez výběru znamená
žádná data. E-shopy člověka plynou z `project_items.shop_id` vybraných
podprojektů (`sloupceRozsahu` při načtení uživatele); e-shop bez podprojektu
omezenému přidělit nejde, matice na takový e-shop upozorní. Správce
(`is_admin`) omezený není nikdy, vlajka se mu neuloží a v databázi se
nepoužije. Tabulka `user_eshopy` z migrace 078 zůstává jen kvůli návratu na
starší kód; migrace 079 její výběr převedla na podprojekty s tím e-shopem.

Omezený člověk:

- v Projektech vidí jen projekty se svým podprojektem a v nich jen svoje
  podprojekty (záložka Podprojekty, stav aplikace, nasazení, domény jejich
  adres), vše jen ke čtení: zakládat, upravovat a mazat projekty ani
  podprojekty nemůže (jinak by si připojil cizí e-shop). Přehled, fakturaci,
  smlouvy, práci, interakce a šablony faktur nevidí;
- vidí jen záznamy e-shopů svých podprojektů: objednávky, vydané i přijaté faktury
  (přijatá má nově pole E-shop), poptávky, nabídky, nákupní doklady,
  pletařky, upomínky, katalog, slevové kódy, marketing a domovskou stránku;
- záznamy bez e-shopu nevidí (doklady SEILu, přijaté bez e-shopu);
- kontakt a firmu vidí, jen když mají objednávku, fakturu, poptávku nebo
  nákupní doklad jeho e-shopu (kontakt i účet v e-shopu); ručně je nezakládá;
- sekce bez dat e-shopů nemá ani se zaškrtnutím (`bezEshopu` v katalogu):
  Banka, Účtenky, Vydané objednávky, Sklad, Monitoring (VPS a domény celé
  firmy), Lidé & Kultura, Nastavení; Projekty a Práce řídí matice (Práce bez
  dalšího omezení).

Hlídání je dvojí. Seznamy a součty filtruje kód modulu (`vRozsahu`,
`kontaktVRozsahu`, `firmaVRozsahu`, `projektVRozsahu`, `podprojektVRozsahu`
v `src/rozsah-eshopu.js`). Adresy hlídá `strazRozsahu` (preHandler za strážcem
matice) podle vzoru routy: záznam mimo rozsah je 404, odepřená adresa 403,
jiná metoda než GET u záznamu jen ke čtení (projekt, podprojekt) 403
a `?eshop=` nebo pole `eshop` s cizím e-shopem 404. Každá adresa pod
`/projekty`, `/ucetnictvi`, `/crm`, `/marketing`, `/obchod`,
`/doklady`, `/media`, `/hledat` a datovými `/api/…` musí mít pravidlo
v `PRAVIDLA_ADRES`, jinak se server nespustí (`overPokrytiAdres`): nová stránka
tak nemůže omezenému potichu ukázat všechno. Push o nové objednávce a upozornění
marketingu dostane omezený jen za svůj e-shop.

#### Cíl přijaté faktury podle dodavatele

Nová přijatá faktura dostane e-shop (`accounting_invoices.shop_id`) podle
dodavatele, `src/cil-prijate-faktury.js` (rozhodnutí majitele 12. 12. 2026):

| Dodavatel | IČO | Cíl |
|---|---|---|
| VLNA - HEP s.r.o. | 18383254 | DílnaVlněnka.cz |
| TOP Distribution s.r.o. | 01546449 | Toneráček.cz, kromě operativního leasingu auta (předmět plnění s „leasing“ nebo „vozidl…“) |
| ostatní | | SEIL (bez e-shopu) |

Shoda podle IČO, bez IČO podle DIČ CZ+IČO, bez obojího podle názvu. Pravidlo
platí jen při vzniku faktury: import z Google Disku, schránka invoice@ a ruční
formulář s výchozí volbou „Podle dodavatele“ (ruční výběr SEIL nebo e-shopu ho
přebije; omezený na e-shopy volbu nemá a s jediným e-shopem dostane faktura ten).
Připojení souboru k faktuře, která v systému už je, ani úprava cíl nemění,
změnit ho jde polem E-shop na detailu faktury. Dodavatele dalších e-shopů
(osami.cz, iSvana) doplní majitel; nové pravidlo je řádek v `PRAVIDLA_CILE`.
Přehledy lidí bez omezení cíl přijaté faktury nemění.

### Detail člena – serverové záložky

Záložky podléhají přístupové matici, strážce vidí jen cestu, ne `?tab=`: Mzdy a Hodiny chtějí `lide.mzdy`, Ekonomika a Platby `lide.ekonomika`, Objednávky (`?tab=podklady`) `ucetnictvi.vydane-objednavky`. Bez práva není záložka v pruhu a `?tab=` otevře Detail. Totéž platí pro cizí osobní přílohy na `/doklady/priloha/:id`.

Detail běží na `?tab=` se serverovým renderem (vzor z `views/pages/projects/detail.ejs`),
ne na klientském přepínání. Každá záložka si nese vlastní dotaz, takže se
načítá jen ta otevřená, a počty do popisků jdou spočítat jen na serveru.

| Záložka | Obsah |
|---|---|
| `detail`, `banka` | osobní údaje, bankovní spojení |
| `ekonomika` | příjmy − výdaje − platby = zůstatek + poslední pohyby ze všech tří zdrojů |
| `podklady` | vydané objednávky (dřív fakturační podklady) s vazbou na vydanou fakturu, popisek Objednávky |
| `mzdy` | mzdové listy; měsíc se dvěma listy je označený |
| `vydaje` | platby mimo mzdu (zálohy, proplacené nákupy) |
| `dokumenty` | osobní a smluvní dokumenty |

**Pozor:** `POST /lide/tym/:id` přepisuje všechny sloupce své záložky naráz
(`tab=banka` účet, jinak osobní údaje a přepínače). Nové formuláře proto **musí mít vlastní routu**
(`/lide/tym/:id/platby/vytvorit`, `/dokumenty/vytvorit`, …), jinak osobní
údaje vynulují.

### Osobní účet

Dotazy nad ním jsou v `src/hr.js`. Airtable to nepojmenoval, ale je to běžný
účet jednoho člověka: co se za jeho práci vyfakturovalo, minus co se mu
vyplatilo. Pozor na dvě různá čísla se stejným jménem – do zůstatku patří
`paid_total + cash_paid` (co odešlo z účtu), do nákladů firmy `company_cost`.

Zůstatek se ukazuje jen tomu, kdo má vydané objednávky (dřív fakturační podklady). U dohodáře žádná
příjmová strana není a rozdíl by byl jen záporným součtem výplat; místo něj
je odpracovaný čas a odměna.

Záložka **Hodiny** staví naměřený čas vedle hodin ve mzdě za tentýž měsíc.
Rozdíl se **nedopočítává na nulu** – u Heříka chybí měření za 5–7/2025
a naopak 4–6/2026 není vyúčtované, a schovat to by znamenalo tvářit se, že
evidence sedí, když nesedí.

---

## Práce – úkoly a stopky (`src/prace.js`, `src/routes/work.js`)

Jediná nesprávcovská sekce v menu: kdo si měří čas, musí se ke svým úkolům
dostat. Že vidí jen svoje, řeší routy, ne přístupová matice – ta umí jen
„vidí / nevidí URL". Parametr osoby se běžnému uživateli ignoruje, místo aby
padalo 403.

### Kdo který úkol vidí (`src/ukoly.js`)

Rozhodnutí majitele 14. 12. 2026: správce a ten, komu matice dá podprávo
*Práce → Úkoly → Všechny úkoly* (`prace.ukoly-vse`, defaultDeny, bez seedu),
vidí všechny úkoly. Ostatní jen svoje: řeší ho, založil ho, řeší jeho To-Do,
je To-Do jejich úkolu, nebo je v něm v Komunikaci označený. Podmínku skládá
`ukolVRozsahu(sql, user, alias)` a platí všude, kde jsou úkoly vidět: seznam
Úkolů (i nabídky klientů a podprojektů ve filtru), detail a všechny akce na
něm, stopky a ruční zápis času na úkol, přehled Práce (stavy, grafy,
nejbližší termíny), hledání, karta Úkoly na podprojektu, záložka Práce
projektu a stažení přílohy úkolu. Cizí úkol je 404 jako neexistující.
Hlavička seznamu u omezeného píše „jen vaše úkoly“.

### Seznam Úkolů

Před souhrnem je malé logo podprojektu (`views/includes/podprojekt-znak.ejs`,
`znakPodprojektu()`): znak e-shopu podprojektu z Nastavení → Eshopy, bez
e-shopu ikona typu podprojektu, úkol bez podprojektu prázdné místo. Totéž
logo mají nejbližší termíny v přehledu Práce a hlavička detailu. Seznam
ukazuje jen úkoly bez rodiče; To-Do jsou na záložce svého úkolu (u úkolu
počet „☑ hotovo/celkem“). Hledání podle textu nebo kódu najde i To-Do
(u něj „↳ kód rodiče“).

### Detail úkolu na záložkách (`?tab=`)

| Záložka | Obsah |
|---|---|
| `zakladni` | stav (mění se hned výběrem), řešitel, termín, priorita, klient, podprojekt, autor; karty Popis, Poznámky (`tasks.poznamky`), Přílohy. Režim úprav tužkou, `POST /prace/ukoly/:id` zapíše změny do Interakcí |
| `interakce` | časová osa (`task_interakce`): ruční poznámky a záznamy, které zapisuje aplikace (stav, řešitel, termín, priorita, úprava textů, To-Do přidáno, splněno, znovu otevřeno, smazáno); na konci založení úkolu. Smazat jde jen vlastní poznámku (správce kteroukoli), záznamy změn nikdo |
| `todo` | To-Do = úkoly s `parent_id` (dřív Podúkoly). Odškrtnutí posílá stav hotovo / nezačato (`POST /prace/ukoly/<To-Do>/stav`), nové To-Do (`POST …/todo`) bere firmu, projekt, podprojekt a fakturovatelnost z úkolu, řešitele z výběru. Smazat (`POST …/todo/smazat`) jde jen To-Do bez času, příloh a vlastních To-Do |
| `cas` | souhrn (celkem, k fakturaci, měření, lidí), řádek za každého člověka a stránkovaná měření; čas na To-Do zvlášť |
| `komunikace` | chat (`task_zpravy`). `@Jméno Příjmení` označí člověka z nabídky `lideKOznaceni()`: správci, lidé na úkolu (řeší, založil, řeší To-Do, psali, byli označeni) a lidé s podprojektem úkolu v rozsahu podprojektů, vždy jen aktivní s Práce → Úkoly. Označený (`task_zminky`) dostane push s odkazem na záložku a úkol od té chvíle vidí. Smazat jde vlastní zprávu, správce kteroukoli |

**Zdrojem pravdy o běžících stopkách je řádek v databázi s prázdným koncem.**
Žádný stav v prohlížeči: zavření okna ani restart telefonu měření neztratí
a napříč zařízeními vidí člověk totéž. Start i stop jsou obyčejné formuláře
s přesměrováním, prohlížeč jen dopočítává vteřiny z času spuštění
(`public/js/stopky.js`, ~40 řádků).

Že běží nejvýš jedny stopky, hlídá částečný unikátní index
`time_entries_running_idx`. Spuštění jiného úkolu to předchozí samo zastaví –
jinak by INSERT spadl na indexu a uživatel by viděl jen chybu.

Běžící měření se veze na `request.user`, takže pilulka v topbaru je vidět na
každé stránce, aniž by ji musela předávat každá routa.

**Zapomenuté stopky se samy neukončují.** Vymyšlený čas ve výkazu je horší než
chybějící. Měření delší než deset hodin se nabídne k dořešení s konkrétním
časem. Není to teorie: v datech z Airtable je pět měsíců, kde běželo jediné
měření dvacet i třicet hodin.

Výkaz ukazuje čas po dnech i po úkolech a před uzávěrkou upozorní na to, co je
potřeba dořešit: běžící měření, nulové délky a záznamy bez úkolu, které nepůjde
vyfakturovat. Nulová délka je legitimní hodnota, ne chyba – 56 z 366
importovaných měření má shodný začátek i konec.

---

## Náklady firmy (`src/finance.js`)

Jediné místo, kde se sčítají náklady. Dokud šlo jen o součet přijatých faktur,
vešel se vzorec do šablony; se čtyřmi zdroji by se kopie rozešly.

| Zdroj | Do nákladů |
|---|---|
| přijaté faktury | ano |
| účtenky | ano – dosud se nepočítaly vůbec, takže zisk byl nadhodnocený |
| mzdy (`company_cost`) | ano |
| proplacené nákupy zaměstnancům | ano |
| **zálohy zaměstnanci** | **ne** – je to pohledávka (335), ne náklad |
| **zrušený doklad odměny pletařky** | **ne** – nikdo ho nezaplatí a nové schválení vystaví nový (`zrusenaOdmenaSql`). Ostatní stornované doklady se počítají |

Do cashflow se nepřidává nic: mzdy i zálohy z účtu už odešly a banka je vidí,
takže by se počítaly dvakrát. Mzda se řadí do měsíce, **za který je**, ne podle
data výplaty.

Finanční přehled stojí na týchž datech jako sekce Finance domovské stránky
(`dataFinanci` v `src/prehled-domu.js`) a přidává k nim rok po měsících se
srovnáním s loňskem, pohyby na bankovních účtech v období (`bankaVObdobi`,
eurový účet kurzem ČNB ke dni pohybu) a neuhrazené faktury teď
(`neuhrazeneFaktury`). Šablony obou stránek sdílí lištu, kartu s číslem,
graf a zdroje (`views/includes/prehled-*.ejs`). Graf cash flow je od
30. 11. 2026 z bankovních pohybů; `GET /api/cashflow` (faktury a účtenky po
měsících) zůstává, stránka ho už nevolá.

Konzumuje to `/ucetnictvi/prehled` (`src/routes/accounting.js`) i domovská
stránka (`src/routes/dashboard.js`). Dlaždice Náklady si nese popisek, z čeho
se skládá – bez něj by přehled lhal. Domovská stránka bere totéž rozpadlé po
zdrojích a krocích grafu (`financePoZdrojich`) se stejnými podmínkami; součet
zdrojů se musí rovnat `trzby()` a `naklady()`, hlídá to `test/prehled-domu.test.js`.

---

## Přílohy k záznamům

`src/attachments.js` má dvě vrstvy: práci se soubory (komprese, MIME, mazání)
a nad ní pár funkcí nad tabulkou `attachments` (`loadAttachments`,
`addAttachment`, `removeAttachment`). `ATTACHMENT_OWNERS` je jediné místo, kde
se překládá název entity na FK sloupec.

**Archivní režim** – `saveAttachment(buf, mime, base, { archive: true })`
přijme XML, DOCX, XLSX i ZIP, neprožene je kompresí a nepustí se do formulářů
dokladů (tam má být sken). Potřebuje ho import: mzdové balíčky obsahují XML
pro e-podání na ČSSZ.

**Servírování** – `/doklady/soubor/:filename` pro účtenky a faktury (stačí být
přihlášen) a `/doklady/priloha/:id` pro přílohy záznamů, kde se autorizuje
**podle záznamu, ne podle názvu souboru**. Pravidla drží tabulka
`PRAVIDLA_STAZENI_PRILOHY` vedle `ATTACHMENT_OWNERS` (sloupec vlastníka → kdo
smí) a rozhoduje čistá funkce `rozhodniStazeniPrilohy()`; routa
(`src/routes/documents.js`) k tomu ověří jen rozsah poptávky v databázi.

| Vlastník (sloupec) | Kdo přílohu stáhne |
|---|---|
| rozpis práce (`work_report_id`) | vlastník, správce s `ucetnictvi.vydane-objednavky` |
| mzdový list (`payroll_run_id`) | vlastník, správce s `lide.mzdy` |
| platba v Ekonomice lidí (`payroll_item_id`) | vlastník, správce s `lide.ekonomika` |
| osobní dokument (`document_id`) | vlastník, kterýkoli správce |
| úkol (`task_id`) | kdo úkol vidí (`src/ukoly.js`): správce a podprávo Všechny úkoly hned, ostatním routa ověří rozsah úkolu, cizí 404 |
| poptávka (`poptavka_id`) | kdo má `ucetnictvi.poptavky` (i správce jen s ním) a poptávku smí vidět: svůj systém, nebo ji vyřizuje; jinak 404 jako detail poptávky, aby postupně zkoušená id nic neprozradila |
| ukázka práce i fotka práce z účtu pletařky (`pletarka_id`) | kdo má `crm.pletarky` (i správce jen s ním), bez dalšího rozsahu; jinak 403 |
| nákupní doklad (`nakupni_doklad_id`) | podle druhu dokladu (`PRAVA_PRILOH_NAKUPU`): vydaná poptávka s `ucetnictvi.vydane-poptavky`, přijatá nabídka s `ucetnictvi.prijate-nabidky`, vydaná objednávka s `ucetnictvi.vydane-objednavky-zbozi`, i správce jen s ním; jinak 403. Druh bere SELECT z `nakupni_doklady`, neznámý druh 404 |

Řádek bez žádného sloupce z tabulky, tedy vlastník, o kterém kód neví,
dostane 404 a varování v logu („příloha bez známého vlastníka“). Nový vlastník
v `ATTACHMENT_OWNERS` proto potřebuje i pravidlo a svůj sloupec v SELECTu routy,
jinak spadne `test/prilohy-vlastnik.test.js`. Pravidla se z `ATTACHMENT_OWNERS`
záměrně neodvozují: nový vlastník by pak spadl do větve „každý přihlášený“
a jeho soubory by stáhl kdokoli z týmu.

Podle názvu souboru už přílohu nevydá žádná cesta (`/doklady/soubor/` jen
přesměruje na doklad účtenky nebo faktury, `/media/` vydá jen profilové fotky);
nový vlastník přesto ukládá soubory pod náhodným jménem jako poptávky.

`data/media` **není veřejná cesta** – `/media` bylo do srpna 2026 v seznamu
veřejných cest, takže kdo znal název souboru, stáhl si doklad bez přihlášení.

---

## Personální agenda z Airtable (hotovo)

Podklady, mzdy, platby, dokumenty, úkoly a měření času převzal 22. 8. 2026
jednorázový skript ze dvou základen (odstraněný 27. 12. 2026, v historii gitu
`475e208`). Řádky i soubory z převodu mají `airtable_id`. Co v datech překvapí:

- Mzdová tabulka jedné ze základen mísila mzdu za odpracované hodiny
  s proplaceným nákupem (tablet, sluchátka, tarif). Převod to rozdělil podle dat
  do `hr_payroll_runs` a `hr_payroll_items`.
- U pěti měsíců jsou dva mzdové řádky, jeden s hodinami, druhý jen s hrubou
  mzdou. **Neslučovat:** součty jsou tak, jak jsou, správné.

---

## Nastavení (`src/routes/settings.js`)

Vše admin-only.

| Route | Popis |
|---|---|
| `GET /nastaveni/firma` | Nastavení firmy po záložkách (`?tab=zakladni\|fakturace\|rady\|pohoda\|disk`) |
| `POST /nastaveni/firma/zakladni`, `…/fakturace`, `…/pohoda`, `…/disk` | Každá záložka zapisuje jen své sloupce; neúplné tělo vrátí 400 a řádek nezmění. Společný POST už není |
| `POST /nastaveni/firma/rady/vytvorit\|ulozit`, `POST …/rady/:radaId/aktivni` | Číselné řady SEIL (`shop_id IS NULL`) |
| `POST /nastaveni/eshopy/:id/rady/vytvorit\|ulozit`, `POST …/rady/:radaId/aktivni` | Číselné řady e-shopu. Adresa určuje okruh, cizí řady se POST nedotkne. `GET /nastaveni/ciselne-rady` přesměruje na Nastavení firmy |
| `GET /nastaveni/eshopy`, `POST /nastaveni/eshopy/vytvorit` | Seznam e-shopů, založení nového (slug jen malá písmena, číslice a pomlčky) |
| `GET /nastaveni/eshopy/:id` | Detail e-shopu po záložkách (`?tab=zakladni\|identita\|rady\|napojeni\|expedice\|marketing\|healthchecky`) |
| `POST /nastaveni/eshopy/:id/zakladni` | Název, URL a stav e-shopu, dodavatel zboží (firma z CRM, jen když pole přišlo); slug je neměnný |
| `POST /nastaveni/eshopy/:id/identita` | Identita e-shopu v e-mailech |
| `POST /nastaveni/eshopy/:id/eshop-klic/vytvorit`, `…/eshop-klic/:keyId/zrusit` | Klíče pro `/api/eshop` (ne pro Toneráček) |
| `POST /nastaveni/eshopy/:id/webhook-secret` | Tajemství pro volání e-shopu: podání balíku a pozvánky pletařek (`akce=vygenerovat\|nastavit\|vymazat`; ne pro Toneráček) |
| `POST /nastaveni/eshopy/:id/expedice` | Adresa skladu, datum, od kterého se posílá, a kadence (dny `warehouse_dispatch_days`, čas `warehouse_dispatch_time`, přepínač `expedice_objednavka`; skryté `kadence=1`, bez něj zůstane kadence i přepínač beze změny) |
| `POST /nastaveni/eshopy/:id/expedice/:beh/objednavka` | Dodatečné založení vydané objednávky k odeslanému běhu se `s_objednavkou` (právo `ucetnictvi.vydane-objednavky-zbozi`, jinak 403; běh jiného e-shopu 404). Existující objednávku nechá, chyba → `?error=objednavka-nevznikla` |
| `GET /nastaveni/eshopy/:id/nahled-emailu` | Náhled šablony bez odeslání |
| `GET /nastaveni/ucetni-osnova`, `POST …/ucetni-osnova/vytvorit`, `POST …/ucetni-osnova/:id/smazat\|toggle` | Číselník účtů (MD/D pro předkontaci) |
| `GET /api/accounting-chart` | API: účty pro autocomplete |
| `POST /api/invoice-series/:id/next` | API: generování čísla faktury |

### Detail e-shopu – serverové záložky

Detail běží na `?tab=` se serverovým renderem (stejně jako detail člena
a projektu) a načítá jen data otevřené záložky; ostatní dostává šablona
prázdná. Záložky: `zakladni` (název, URL, stav, dodavatel zboží pro vydané objednávky; slug jen pro čtení),
`identita`, `napojeni` (klíče `/api/eshop`, tajemství pro volání e-shopu),
`expedice` (adresa skladu, dny a čas expedice, objednávka u dodavatele, poslední běhy s vydanou objednávkou), `marketing` (marže, práh PNO,
platformy, poslední stažení), `poptavky` (výrobní kroky, lhůta uchování,
veřejný formulář; viz Přijaté poptávky), `healthchecky` (healthchecky, alerty při
výpadku, „+ Healthcheck“). Neznámý klíč otevře `zakladni`.

Konvence: každý POST se vrací na svou záložku –
`/nastaveni/eshopy/:id?tab=<záložka>&saved=1` nebo `…&error=<kód>`, formuláře
záznamu navíc `&upravit=1` (chyba vrátí uživatele do otevřeného formuláře, viz
*Režim úprav na detailech* níž). Formuláře platforem na záložce Marketing
a záložka Napojení `upravit=1` nenesou. POSTy,
které vykreslují přímo (nový klíč, nové tajemství, ověření platformy),
předávají `vykresliDetail()` záložku v `extra.tab`. Healthchecky a alerty
jdou přes routy monitoringu a vrací se hodnotou `returnTo`
(`…?tab=healthchecky`). Pruh záložek je sdílená CSS komponenta
`.tabs`/`.tab` v `public/css/components.css` – používají ji i detail firmy,
projektu a člena týmu.

**Toneráček se nevypíná.** Jeho API klíč z prostředí stav `shops.active`
nečte, ale expedice a noční stahování ano – přepínač je proto zašedlý
a routa u něj `active` z těla ignoruje.

Záložky `zakladni`, `identita`, `rady`, `expedice`, `marketing` a `poptavky` jsou formuláře
záznamu v režimu úprav (třetí prvek `ZALOZKY_ESHOPU` je id formuláře,
`napojeni` a `healthchecky` ho nemají, a tak tužku neukazují). Marketing má
marži a práh PNO ve vlastní kartě; napojení platforem pod ní má dál své
formuláře s vlastním Uložit a Ověřit připojení – tužka se jich netýká.

### Číselné řady

Řady SEIL (`shop_id IS NULL`) se nastavují v Nastavení firmy, řady e-shopu v jeho detailu; obě záložky vykresluje `views/includes/ciselne-rady.ejs`. V režimu úprav se mění název, formát a příští pořadí, aktivace je samostatný POST v řádku. Příští číslo, které už má doklad stejného druhu, se neuloží, takže starý otevřený formulář nevrátí čítač přes vydanou fakturu.

- Číslo přiděluje `dalsiCisloRady()` v `src/series-format.js`, ve stejné transakci jako vložení dokladu: nepovedené založení číslo nespotřebuje. Řady objednávek si čítač posouvají samy (`toneracek.js`, `eshop-api.js`), mají náhodné číslo a roční restart se jich netýká.
- Řada s rokem i pořadím v čísle (`21YYNNNN`) začíná každý rok od `start_number`, jako v POHODĚ. Který rok čítač nese, říká `rok_citace`. Rok je pražský a bere se z okamžiku přidělení, ne z data vystavení.
- SEIL má od migrace 048 tři řady pokračující po POHODĚ: `21YYNNNN`, `23YYNNNN` a `25YYNNNN`. Opravné daňové doklady (`RR04NNNNN`) One SEIL nevystavuje, řadu nemají.
- Faktura založená z řady dostane `shop_id` řady, podle něj se tiskne hlavička dokladu. Nabízejí se jen aktivní řady druhu `faktura`, výchozí je první řada SEIL.

### Duplikace vydané faktury

Odkaz Duplikovat na detailu vede na `GET /ucetnictvi/vydane-faktury?duplikovat=<id>`. Otevře se formulář nové faktury předvyplněný z `predlohaDuplikatu()`; nic se nezaloží a číslo se nespotřebuje, dokud člověk neuloží. Přebírá se odběratel, položky, měna, poznámka a předkontace, datum vystavení je dnešní a splatnost stejně dlouhá. Úhrada, objednávka a stav v POHODĚ se nepřebírají. Řada je ta z původní faktury, u faktury z POHODY první aktivní řada, jejímuž formátu číslo odpovídá (`radaPodleCisla()`). Faktura z POHODY položky nemá, v předloze je jeden řádek z textu a součtů. Zálohová faktura a opravný doklad se záporným součtem se neduplikují.

### Smazání vydaného dokladu

Tlačítko Smazat na detailu je jen u dokladu bez překážky, jinak karta Akce řekne proč; totéž kontroluje `prekazkaSmazani()` při POSTu pod zámkem řádku. Smazat nejde doklad se spárovanou platbou nebo vydanou objednávkou a zálohová faktura, ze které vznikla vydaná. Před smazáním se prohlížeč vždy zeptá.

Doklad k objednávce e-shopu smazat jde (rozhodnutí 5. 12. 2026), objednávka zůstane. Po smazání faktury se z `shop_orders.invoice_number` smaže její číslo a e-shop ukáže objednávku bez faktury (bere ji z `accounting_invoices`). Nevyřízené objednávce vystaví novou fakturu vyřízení a pošle ji zákazníkovi; vyřízené ji vystaví tlačítko Vystavit fakturu na detailu objednávky (`POST /ucetnictvi/objednavky/:id/generovat-fakturu`), poslat ji jde z detailu faktury. Smazanou zálohovou fakturu nahradí tlačítko na detailu objednávky, nebo si ji s novým číslem vystaví e-shop, když zákazník otevře platební údaje. Potvrzení na detailu dokladu to všechno řekne.

POHODA překážkou není: doklady vznikají v One SEIL a do POHODY jde jen XML (rozhodnutí 5. 12. 2026). Doklad se stavem V POHODĚ nebo Odesláno zůstane v POHODĚ, potvrzení na to upozorní a smazat ho tam je ruční krok. Import z exportu POHODY (`scripts/import-faktury-xlsx.js`) by doklad, který v POHODĚ zůstal, založil znovu.

S dokladem zmizí položky, historie e-mailů a upomínky. Když byl poslední v řadě, e-mailem neodešel a do POHODY se nedostal, čítač se vrátí a číslo dostane další doklad. Jinak v řadě zůstane díra, opravit ji jde v Číselných řadách: číslo, které má POHODA, by další XML založilo podruhé. Smazání se zapisuje do logu s číslem a uživatelem.

### Smazání přijaté faktury

Stejné tlačítko a potvrzení jako u vydaných, v hlavičce detailu i v kartě Akce (v režimu úprav skryté). Drží ji jen spárovaná platba a odměna pletařky (viz Doklad u odměny pletařky); faktura z POHODY se smaže a potvrzení řekne, že v POHODĚ zůstane. Poslední interní číslo PF se vrátí (`interni_rady`), soubor přílohy se smaže, jen když na něj neukazuje jiný záznam (`attachment_files`). Soubor z Google Disku zůstane v `gdrive_soubory` jako `naimportovano` bez faktury: automatika ho znovu nenačte a stránka Disku ho ukáže jako Faktura smazána, nepředvybraný.

### Hromadné mazání faktur

V liště hromadného výběru seznamu Vydaných a Přijatých faktur je tlačítko Smazat vybrané, jen pro toho, kdo má podpráva *Hromadné mazání* (`ucetnictvi.vydane-faktury-mazani`, `ucetnictvi.prijate-faktury-mazani` v `src/access.js`). Jsou jen pro správce a bez uloženého záznamu neplatí; podle rozhodnutí majitele 5. 12. 2026 patří jednateli. Migrace 063 je při nasazení dala aktivním správcům s aktivním úvazkem Jednatel nebo pozicí CEO či jednatel, dalším je zaškrtne majitel v Lidé & Kultura → Přístupy. Zálohové faktury hromadný výběr nemají.

Před smazáním se prohlížeč vždy zeptá a řekne, kolik vybraných je v POHODĚ a kolik patří k objednávkám e-shopu. Server každý doklad maže stejnou funkcí jako detail (`smazVydanyDoklad()`, `smazPrijatouFakturu()`), takže platí stejné překážky; doklad s překážkou zůstane a seznam ukáže, kolik se smazalo, kolik ne a kolik z nich drží odměna pletařky. Maže se od nejvyššího čísla, aby se po smazání posledních faktur řady vrátila všechna jejich čísla. Výběr platí pro jednu stránku seznamu, nejvýš 100 dokladů; po smazání se vrátí na tutéž stránku i s filtrem.

### Stránkování seznamů

Čísla a odkazy počítá `src/strankovani.js`, patičku vykresluje `views/includes/strankovani.ejs`.

```js
const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM t ${where}`;
const strany = strankovani({ cesta: '/seznam', query: request.query, celkem: count, zachovat: ['q', 'status'] });
const radky = await sql`… ORDER BY datum DESC, id DESC LIMIT ${strany.naStranku} OFFSET ${strany.offset}`;
```

- Nejdřív počet, pak stránka: stránka za koncem ukáže poslední řádky, ne prázdnou tabulku.
- ORDER BY končí jednoznačným klíčem, jinak se řádek se stejnou hodnotou mezi stránkami opakuje nebo ztratí.
- Výchozí velikost je 25, banka a běhy marketingu 50. Člověk ji mění přes `?velikost=25|50|100`, formulář filtru ji nese skrytým polem.
- `zachovat` je výčet filtrů, ne celý dotaz: jednorázové `saved`, `error`, `sent` se nepřenášejí. Záložka detailu používá `pevne: { tab }`.
- Součty a počty nad filtrem se počítají v SQL, nikdy z načtených řádků.
- Akce v řádku vrací na `strany.aktualni`, návratovou adresu z formuláře kontroluje `bezpecnyNavrat` (`src/navrat.js`).
- Výběr řádků pro export platí pro jednu stránku. Na víc dokladů se zvětší počet řádků.

Kde stránkování je: přijaté, vydané a zálohové faktury, upomínky, účtenky, banka, objednávky, firmy a kontakty včetně jejich objednávek a faktur, úkoly a měření na úkolu, projekty, vydané objednávky, záložky člena (objednávky, mzdy, platby), ruční náklady a běhy marketingu.
Vědomě bez něj: přehledy se součty, mřížka mezd, přístupová matice, krátké číselníky a konfigurace (řady, účetní osnova, šablony faktur, e-shopy, healthchecky) a import z Google Disku, kde výběr potřebuje všechny řádky. Na detailu projektu má stránkování jen tabulka faktur projektu; úkoly (100) a časová osa interakcí (100) jsou omezené počtem.

`← Zpět` s atributem `data-zpet` vede tam, odkud člověk na záznam přišel, i se stránkou a filtrem, a přežije uložení (`public/js/app.js`). Řádek tabulky je `<tr data-href>` se skutečným odkazem `.radek-odkaz` v buňce; ovládací prvky a buňky s `data-bez-prokliku` klik nepřebírají.


### Filtr seznamů dokladů

Přijaté a vydané faktury a účtenky mají společný filtr: `src/filtr-dokladu.js` čte adresu a skládá podmínky, `views/includes/filtr-dokladu.ejs` je formulář.

- Parametry: `q` (číslo, protistrana, IČO, poznámka; číslo se hledá i v částce, to jediné hledání v liště nedělá), `dodavatel`, `obdobi`, `od`, `do`, `pohoda`. Do `strankovani()` jde `filtr.zachovat`.
- `obdobi`: `tento-mesic`, `minuly-mesic`, `30-dni`, `90-dni`, `tento-rok`, `minuly-rok`, `RRRR-MM`, `vlastni`. Vybrané období má přednost před `od` a `do`, ty platí jen pro `vlastni` nebo samostatně. Dny se počítají v pražském čase, datum dokladu je `issue_date`, u účtenek `receipt_date`.
- Sloupec POHODA: V POHODĚ (`pohoda_v_evidenci`), Odesláno s datem (`pohoda_exported_at`, vygenerované XML), jinak Neodesláno. Účtenky evidenci nemají, z POHODY se nenačítají.
- Sloupec Zdroj je `source` přes `zdrojDokladu()` ze `src/stavy.js`, doklad z Disku připojený k existující faktuře ukazuje oba zdroje.

### Filtry seznamů: okamžité a zapamatované (`public/js/filtry.js`)

Pravidlo pro celý systém: filtr nemá tlačítko Filtrovat a po návratu na seznam drží, co bylo nastavené.

- Filtr je `<form method="get" class="filtr-lista">`, jiný vzhled stejně funguje s atributem `data-filtr`. Tlačítko odeslání patří do `<noscript>` (bez JavaScriptu filtr dál funguje).
- Výběr v nabídce, zaškrtnutí a přepínač filtrují hned. Text od tří znaků (`MIN_ZNAKU`) po krátké pauze, prázdné pole hledání zruší, Enter hledá hned i s kratším textem. Datum po delší pauze, ať se nehledá uprostřed psaní roku. Období dokladů s Vlastním rozsahem jen ukáže pole s daty.
- Adresa se skládá jako při odeslání formuláře a nahrazuje současnou (`location.replace`): v historii nezůstává každý mezikrok psaní, Zpět z detailu vrátí seznam s filtrem. Kurzor se po načtení vrátí na konec pole, kde člověk psal; když píše dál během načítání, rozjeté načtení se zastaví a hledá se znovu.
- Rozepsaný POST formulář jinde na stránce (modal Nový úkol, zaškrtnuté karty z prodeje) by nové načtení zahodilo: filtr se nejdřív zeptá, Zpět vrátí výběr ve filtru. Stránka s průběžným ukládáním dá `window.seilUlozRozepsane()` (inventura): filtr nejdřív doukládá a ptá se, jen když to nejde.
- Paměť: stránka s filtrem uloží do `sessionStorage` (`seil-filtr:<cesta>`, jen tento panel prohlížeče) svůj dotaz, tedy pole filtrů, `page`, `velikost` a parametry patičky stránkování. Skript v hlavičce `views/layouts/base.ejs` ho doplní před vykreslením, když člověk přijde odjinud (menu, `← Zpět`, odkaz z detailu, ručně napsaná adresa) a adresa vlastní filtr ani stránku nemá.
- Paměť se nepoužije: z téže stránky (Zrušit filtr, záložka, položka menu, na které člověk je: tak se filtr ruší), po F5 a Zpět/Vpřed, u stránky vykreslené odesláním formuláře (`<html data-po-odeslani>` podle `metodaPozadavku` z `src/server.js`) a když adresa nese vlastní filtr nebo stránku (dlaždice `?stav=…`, ručně psaný dotaz): platí jen ten, nic se k němu nepřimíchá. Parametry, které seznam nezná (`saved`, `smazano`), zůstanou v adrese a filtr se doplní k nim.
- `data-filtr-bez-pameti`: filtruje okamžitě, ale nic si nepamatuje (hledání v systému, hledání kontaktu na detailu poptávky).

### Potvrzovací okno (`public/js/potvrzeni.js`)

Mazání a důležité kroky se potvrzují oknem ve vzhledu One SEIL, nikdy systémovým `confirm()`.

- Atribut `data-potvrdit="Otázka?"` na formuláři, na tlačítku formuláře (má přednost) nebo na odkazu. Po potvrzení formulář odejde se stejným tlačítkem (`name`, `value`). Inline `onsubmit` (zamknutí tlačítka) a ostatní posluchače proběhnou až po potvrzení. Prázdný atribut se neptá, takže ho šablona může dát podmíněně.
- Otázka „Smazat šablonu? Už vystavené faktury zůstanou.“ dá nadpis a vysvětlení, „… expedice. Pokračovat?“ nadpis „Pokračovat?“. Vlastní nadpis: `data-potvrdit-nadpis`, popisek tlačítka: `data-potvrdit-ano` (jinak text tlačítka, které akci spustilo, nebo Potvrdit).
- Červené tlačítko a ikona u nebezpečné akce: tlačítko `btn-danger` nebo barva `danger`, nebo slova smazat, odstranit, odebrat, zrušit, odpojit, ukončit, vypnout, zastavit, přepsat.
- Okno je `<dialog>` v horní vrstvě (i nad modalem), Esc a klik vedle akci zruší, Esc se nedostane k modalům ani k režimu úprav. Esc, který okno otevřel (Zrušit úpravy klávesou), ho nezavře. Klik vedle okna se pozná podle souřadnic mimo obdélník okna: klik do okraje vedle zaškrtávátka má za cíl taky dialog, ale okno nezavře.
- Otázka závislá na výběru (hromadné mazání, odeslání do skladu) se přepisuje do `data-potvrdit` při každé změně výběru.
- Výběr `<select data-potvrdit-zmenu>` ve formuláři (stav v záhlaví detailu přijaté objednávky) se po změně zeptá otázkou vybrané volby (`data-potvrdit` na `<option>`, smí být prázdná, s `data-potvrdit-nadpis`, `data-potvrdit-ano`, `data-potvrdit-nebezpecne`) a po potvrzení formulář odešle; Zpět, Esc i klik vedle vrátí volbu, se kterou se stránka načetla. Volba bez otázky i nadpisu odejde hned. Rozepsané úpravy na stránce (`window.upravyRozepsano()` z `public/js/upravy.js`) okno zmíní větou „Rozepsané úpravy se neuloží.“ i u volby bez otázky a po potvrzení odchod pustí bez dotazu prohlížeče (`window.upravyPustOdchod()`). Po odeslání (data formuláře jsou už sestavená) je výběr vypnutý s popiskem „Ukládám…“ a `aria-busy` na formuláři; když stránka do 60 s neodejde (Stop, spadlá síť), vrátí se na volbu ze serveru. Návrat tlačítkem Zpět prohlížeče vrátí výběr i volby okna jako ze serveru.
- Zaškrtávátko v okně: `data-potvrdit-volba="<jméno>"` na volbě (ze skriptu `volby.volba` = input type=checkbox) ukáže pod textem zaškrtávátko se stejným popiskem (`aria-label` nebo `<label>`) a stavem. Po potvrzení se jeho stav zapíše do pole formuláře, po Zpět zůstane pole beze změny. Tab obíhá zaškrtávátko a obě tlačítka. Popis okna pro čtečku (`aria-describedby`) skládá viditelné části: text (`potvrzeniText`) a popisek zaškrtávátka (`potvrzeniVolba`).
- Ze skriptu: `await seilPotvrdit(otazka, { nadpis, ano, nebezpecne, volba })` vrátí `true`/`false` (používá `public/js/upravy.js`).
- Testy v prohlížeči: `test/pomocnici/potvrzeni.js` (`odpovidatNaPotvrzeni(page, otazka => 'accept' | 'dismiss')`) místo `page.on('dialog')`, ten dál chytá jen `beforeunload`.

### Záložky na stránkách

Pruh je jediný `views/includes/zalozky.ejs`, klíč ověřuje `zalozka()` ze `src/zalozky.js`: neznámý klíč i pole z `?tab=a&tab=b` otevřou první záložku. Formulář na záložce má vlastní id a vlastní POST, který zapisuje jen své sloupce a vrací se na `?tab=X&saved=1`. Tužka musí nést `tab`, jinak se tiše vypne kontrola při Uložit.

Kde záložky jsou: detail e-shopu, Nastavení firmy, Můj profil (Osobní údaje, Heslo, Notifikace; `/nastaveni` přesměruje na Notifikace), Healthchecky (Sledované aplikace, Notifikace), detail firmy, kontaktu, projektu a člena, přehled marketingu (`?tab=prehled|kanaly|vyhledavani`, jen ke čtení), upomínky podle stavu (`?status=ceka|odeslana|zrusena|vse`), vydané a zálohové faktury (záložky vedou na dvě adresy, `/ucetnictvi/vydane-faktury` a `/ucetnictvi/zalohove-faktury`; stará `?typ=zalohove` přesměruje, viz *Vydané a zálohové faktury*).
Detail úkolu má záložky od 14. 12. 2026 (Základní informace, Interakce, To-Do, Naměřený čas, Komunikace; viz *Práce – úkoly a stopky*).
Detail přijaté objednávky má záložky od 16. 12. 2026 (Základní informace, Ekonomika, Doklady, Poznámka; stav a balík v záhlaví nad pruhem, viz *Detail přijaté objednávky*).
Detail vydané poptávky, přijaté nabídky a vydané objednávky zboží má záložky od 16. 12. 2026 (viz *Nákup: Vydané poptávky, Přijaté nabídky a Vydané objednávky zboží*); redirecty na kartu nesou `?tab=`.
Vědomě bez záložek: faktura, účtenka, mzda a vydaná objednávka práce, kde je potřeba vidět údaje současně, a přístupová matice.

### Přehledy e-shopů (dlaždice, logo, pohyb)

Objednávky a marketing mají nahoře dlaždicový přepínač `views/includes/eshop-dlazdice.ejs`: první dlaždice je celkový přehled (adresa bez `?eshop=`), další e-shopy s parametrem, i Toneráček. Stránky jednoho e-shopu (ruční náklady, synchronizace) berou tytéž dlaždice bez celkového přehledu přes `views/includes/eshop-prepinac.ejs`.

- Logo e-shopu je `views/includes/eshop-logo.ejs`: znak z `shops.logo_mark_url` na bílém podkladu, bez loga nebo při chybě načtení iniciála v `shops.color_primary`. Obě hodnoty projdou `sVzhledem()` ze `src/eshop-vzhled.js` (barva jen hex, logo jen http(s)), teprve pak jdou do šablony.
- V tabulkách přehledů je logo vždy první sloupec (`.sloupec-logo`), řádek nese `--eshop-barva` pro proužek při najetí.
- Pohyb je v `public/css/prehledy.css` a `public/js/prehledy.js`, načítají se jen na těchto stránkách (`extraCss`, `extraJs`): nástup bloků a řádků, čísla s `data-pocitadlo` se dopočítají nahoru, pruh načítání při přechodu a přechod mezi stránkami (`@view-transition`). Animace mají jen `fill-mode: backwards`, po doběhnutí na prvku nic nezůstane. S `prefers-reduced-motion` se nic nehýbe.
- Odmítnutý slib přeskočeného přechodu tiší posluchač `pagereveal` v hlavičce `views/layouts/base.ejs`; jinde by přišel pozdě.

### Režim úprav na detailech („tužka → Uložit“)

Detail záznamu se vykresluje v režimu **zobrazení**: hodnoty jako text pod
popisky, žádné vstupy. Vpravo v hlavičce je tužka (jen ikona, `aria-label`
Upravit); po kliknutí se tatáž pole na stránce otevřou k úpravě a tužka se
na tomtéž místě změní v **Uložit** (vedle ní nenápadné Zrušit); u delších
formulářů je stejná dvojice ještě v patičce. Uložit odešle formulář
(`<button form="…">`), server uloží a přesměruje na `?saved=1` – zpět do
zobrazení.

Jak to drží pohromadě:

- **Stav** nese `data-rezim="zobrazeni|upravy"` na obalu stránky
  (`<div class="detail">`), u Mého profilu na kartě. CSS v `components.css`
  podle něj skryje vstupy upravitelného formuláře a `.jen-upravy`, nebo
  hodnoty polí a `.jen-zobrazeni`. Formulář záznamu má třídu `upravitelne`
  a `id`; ostatní formuláře na stránce (heslo, klíče, platformy, přílohy)
  režim neznají a chovají se jako dřív.
- **Pole** vykresluje `views/includes/pole.ejs` z jednoho popisu
  (`{ label, name, value, typ, … }`) hodnotu i vstup – jediný zdroj pravdy
  pro oba režimy; datum přes `prazsky-cas.js`, všechno escapované. Pole
  s `form=` může ležet mimo `<form>`, takže formulář přes víc karet
  nevnořuje jiné formuláře (přijatá faktura). Zvláštní pole (slug, vzorky
  barev) se píší ručně týmiž třídami; `pole-stale` zůstává vidět i v úpravách.
- **Ovládání** je `views/includes/upravit.ejs`: bez JavaScriptu je tužka
  odkaz na `?…&upravit=1`, Zrušit odkaz zpět, Uložit submit.
  `public/js/upravy.js` přepíná atribut bez načtení stránky, drží URL
  pravdivou (bere ji z odkazu tužky nebo Zrušit, takže `upravit`, `saved`,
  `error` ani `ares` nezůstanou viset) a hlídá rozepsané změny: Zrušit, Esc
  i odchod ze stránky se při změněném formuláři zeptají. Esc se ignoruje
  v selectu, kalendáři a poli s našeptávačem, přes otevřený modal a mimo
  formulář záznamu (hledání v liště, heslo vedle karty na profilu, token
  platformy). Zrušení volá `form.reset()` – stránka, která něco z polí odvozuje
  (účtenka: zámek odpočtu DPH), si to přepočítá v události `reset`.
- **Hlášky** z načtení stránky (Uloženo, chyba, ARES) mají atribut
  `data-hlaska`. Otevření tužkou i zrušení je odstraní bez načtení stránky.
  Text chyby určuje mapa v routě nebo šabloně, adresa nese jen kód: odkaz by
  jinak mohl přihlášenému podstrčit vymyšlenou zprávu.
- **Pojistka proti dvojkliku.** Přepnutí režimu vymění tlačítka: pod tužkou
  leží po otevření Uložit, pod Zrušit po zavření třeba Aktualizovat z ARES. Druhý klik
  dvojkliku (`e.detail >= 2`) do sekundy po přepnutí skript zahodí. Uložit navíc
  první půlsekundu po otevření nereaguje vůbec, protože telefon dvě klepnutí
  za dvojklik počítat nemusí. Podržený Enter formulář neodešle. Aktualizovat
  z ARES jen vyplní úpravy, uloží až Uložit. Testy proto po tužce čekají přes
  půl sekundy, než kliknou na Uložit.
- **Zpět po uložení.** Prohlížeč může po Zpět ukázat stránku z paměti (bfcache)
  se starými výchozími hodnotami a další Uložit by uloženou změnu potichu vrátilo.
  Každá stránka s `?saved=` si proto v `sessionStorage` poznamená čas uložení
  pro svou cestu; stránka z paměti, která je starší, se načte znovu a bez úprav.
- **Rozepsané hodnoty přežijí načtení.** Při odeslání si skript do
  `sessionStorage` uloží pole, která uživatel změnil proti snímku z otevření,
  a na `?error=…&upravit=1` vrátí jen ta. Ostatní mají z načtení čerstvé hodnoty,
  vrácení všech by přepsalo, co někdo mezitím uložil. Stejně to dělá nahrání dokladu
  během úprav (`window.upravyNactiZnovu()` místo `location.reload()`). Snímek pro
  hlídání změn zůstává ze serveru, takže Zrušit vrátí uložený stav a odchod se dál
  ptá. Záznam platí pro jedno načtení.
- **Kontrola při Uložit.** Routy přepisují všechny sloupce formuláře, stránka
  načtená před hodinou by tedy vrátila, co někdo mezitím změnil. Skript proto před
  odesláním načte adresu tužky znovu a porovná výchozí hodnoty polí, které server
  vykreslil tehdy a teď. Když se liší, nic neodešle, načte stránku znovu, vrátí jen
  změněná pole a ukáže hlášku se jmény polí; když totéž pole změnili oba, řekne
  i uloženou hodnotu. Druhé Uložit projde. Formulář záznamu může ležet v obalu
  s režimem i před ním, najde se podle tlačítka Uložit. Adresa tužky musí být celá,
  když se detail vykresluje i z POST. Změna sloupce, který formulář nepíše
  (export do POHODY, příloha, stav faktury, kontrola Disku), poplach nevyvolá a uložení
  ji nepřepíše. Proto `xmin` ani `updated_at` nejsou lepší: hlásily by i tyto změny.
  Selhání kontroly uložení nezablokuje: chyba serveru a vypršený limit 5 s odešlou
  hned, výpadek sítě se jednou zeptá a podruhé odešle. Vypršené přihlášení a smazaný
  záznam nic neodešlou a údaje nechají ve formuláři. Třetí poplach v řadě se zeptá,
  aby nestabilní pole uložení nezablokovalo navždy. Meze: mezi kontrolou a odesláním
  zůstává krátké okno, bez JavaScriptu se nekontroluje. Formuláře mají
  `autocomplete="off"`, jinak prohlížeč po F5 a Zpět vrátí do polí staré hodnoty, které
  kontrola nevidí, protože výchozí hodnoty jsou čerstvé. Nové pole nesmí výchozí
  hodnotu měnit skriptem ani při každém načtení jinou (čas, token): každé Uložit by
  pak hlásilo poplach, hlídá to `test/rezim-uprav-kolo.test.js`.
- **Server** čte režim jen z `?upravit=1` (`rezimUprav()` v `src/upravy.js`),
  nikdy z `error=` – chyba může přijít z jiného formuláře na téže stránce
  (heslo na profilu, fotka člena, token platformy). POST upravitelného
  formuláře proto při chybě přidá `&upravit=1` do přesměrování sám, i u chyby
  z databáze (duplicitní číslo faktury, e-mail člena). Na
  stránkách se záložkami je tužka jen u záložek s formulářem záznamu
  (mapa záložka → id formuláře v šabloně nebo v routě).
- **Neočekávaná chyba** skončí stránkou `errors/500.ejs` s cestou zpět, API
  a `fetch` dál dostávají JSON a chyby klienta svůj kód. `setErrorHandler`
  v `src/server.js` musí stát před registrací rout: Fastify obsluhu přiřadí
  routě při registraci a později nastavená by pro ni neplatila.
- **Routy přepisují celý řádek** (`UPDATE … SET` všech sloupců), formulář
  proto musí poslat všechna pole a cizí změnu hlídá kontrola při Uložit. Vazbu
  pole na sloupec hlídá
  `test/rezim-uprav-kolo.test.js`: otevře každý formulář, klikne Uložit bez
  změny a porovná řádek v databázi.
  Render testy (`test/render-*.test.js`, pomocník `test/pomocnici/render.js`)
  pro každou stránku hlídají, že každý zapisovaný sloupec patří formuláři
  záznamu (leží v něm, nebo na něj míří `form=`; stejně pojmenované pole
  v modalu se nepočítá), že se formuláře nevnořují a že tužka míří na formulář
  záznamu. Chování v prohlížeči (změny, Esc, `form=`, zámek odpočtu DPH, provoz
  bez JavaScriptu) hlídá `test/rezim-uprav-prohlizec.test.js` přes Puppeteer.

Kde režim je: detail e-shopu (čtyři záložky), firma (základní informace
a poznámky – ty mají vlastní `POST /crm/firmy/:id/poznamky`, aby formulář
jen s textarea nepřepisoval zbytek řádku), projekt, podprojekt, člen týmu
(detail, bankovní účet), Můj profil (osobní údaje), Nastavení firmy (všechny čtyři záložky),
účtenka, přijatá faktura, vydaná objednávka a pletařka (CRM → Pletařky). **Vydaná faktura** zůstává u modalu – její úprava
obsahuje editor položek, který do karet detailu nepatří.

Zvláštnosti jednotlivých stránek:

- **Firma, projekt, podprojekt**: dřívější modaly úprav jsou pryč. Název
  a stav, u firmy i typ (v zobrazení v hlavičce stránky) jsou `.jen-upravy` pole
  v kartě Identifikace nebo Základní informace, u podprojektu v kartě Provoz,
  kde je i výběr e-shopu a healthchecku (v zobrazení je ukazují pravé karty).
  Karty Brand identita, Poznámky a Popis se vykreslují vždy, aby šla hodnota
  poprvé vyplnit. Kontakt projektu, který přešel k jiné firmě, nabídne výběr se
  jménem a poznámkou „(jiná firma)“.
- **Člen týmu**: `POST /lide/tym/:id` zapisuje podle `tab=`: `banka` jen účet,
  jinak osobní údaje a přepínače `is_admin`/`is_active`. Formuláře nenesou
  sloupce druhé záložky, skryté pole by přeneslo stav z načtení stránky a uložení
  účtu ze starší stránky by znovu aktivovalo vypnutý účet.
- **Můj profil**: režim nese karta Osobní údaje (`data-rezim` na `.card`,
  ovládání v `.card-header` ve `.card-header-akce`), fotka a heslo mají
  vlastní formuláře. E-mail a role jsou `stale` pole bez vstupu.
- **Účtenka**: pole mají `id`, na kterých visí skript stránky (`rdCategory`,
  `rdPayment`, `rdVatDeductible`); hinty, které skript plní, jsou ručně
  `<small class="form-hint jen-upravy">` pod includem. Událost `reset`
  formuláře znovu volá `rdUhrada()`, protože `form.reset()` vrátí hodnoty,
  ale ne zámek odpočtu DPH u reprezentace. Kategorie Reprezentace a zpět vrátí
  volbu odpočtu. Prázdné nebo neplatné datum vrátí
  `POST /ucetnictvi/uctenky/:id/upravit` pro `Accept: text/html` přesměrováním
  `?error=datum&upravit=1`, jiným klientům JSON 400.
- **Přijatá faktura**: formulář `formFaktura` je naschvál prázdný hned za
  hlavičkou, všechna pole na kartách (pod sebou přes celou šířku) na něj míří `form=`
  (mezi kartami leží formuláře příloh, párování a exportu POHODA, obalit
  nejde). Rekapitulace ukazuje v zobrazení řádky Základ/DPH/K úhradě,
  v úpravách vstupy částek. `POST …/upravit` přesměruje na `?saved=1`.
  Hláška `duplicita` znamená stejné číslo od stejného dodavatele, jiný dodavatel
  se stejným číslem projde (viz pravidlo u faktur výš).
  Odkaz „Upravit fakturu“ v kartě Akce je `?upravit=1` s `data-upravit-otevrit`.
- **Pletařka**: stejně prázdný formulář `formPletarka` nad stránkou, pole
  karet Profil a Spolupráce na něj míří `form=` (mezi nimi leží formuláře
  ukázek práce, prací z účtu, pozvánky a potvrzení e-mailu). Dovednosti jsou zaškrtávátka
  se stejným `name` a skrytým prázdným polem téhož jména, takže jde uložit
  i prázdný výběr (`{}`). Nahrání ukázek je jen v zobrazení, aby nezmizely
  rozepsané úpravy. Záznam vyřazené pletařky formulář ani tužku nemá.
- **Include `pole.ejs`** umí navíc `vychozi` (hodnota jen pro vstup, když je
  sloupec prázdný – Stát „Česká republika“; zobrazení ukáže „–“, uložení ji
  zapíše do sloupce), `tridaHodnoty` (`pole-mono` například pro IČO na detailu
  firmy a předkontace, `pole-varovani` pro splatnost po termínu)
  a `skrytyPopisek` (karta s jediným polem, kde se nadpis karty rovná popisku –
  popisek zůstává jen pro čtečku). Hodnota selectu mimo nabídku (starší data)
  zůstane vybraná, aby ji uložení formuláře potichu nepřepsalo první volbou;
  výjimkou je forma úhrady účtenky, kterou routa drží na seznamu `PAYMENT_METHODS`.
  Povinné textové pole odmítne i samé mezery, `mailto:` dostane jen hodnota bez
  `?`, `&` a čárky, které by přidaly příjemce nebo předvyplněný text.

### Rozbalovací nabídky s hledáním (`public/js/vyber.js`)

Každý `<select>` v systému (načítá se v `views/layouts/base.ejs`) dostane místo
nativního rozbalení panel s polem „Hledat…“: otevře se kliknutím nebo prvním
napsaným znakem a psaní filtruje volby bez ohledu na velikost písmen
a diakritiku, víc slov každé zvlášť („skoda auto“ najde „Škoda Auto a.s.“).
Na počítači visí panel pod polem (u spodního okraje nad ním), na telefonu
(do 768 px) vyjede zespodu nad klávesnici; klávesnice se tam otevře sama jen
u nabídky delší než 10 voleb. Šipky, PageUp/PageDown, Enter vybere, Esc
a klik mimo zavřou bez změny, Tab jde na další pole. `optgroup` se ukáže jako
nadpis skupiny.

- **Nativní select zůstává** ve formuláři, jen neviditelný pod ovládáním
  `.vyber`: nese hodnotu, `name`, `required` i `form=`. Šablony i skripty
  stránek s ním pracují jako dřív: výběr vyvolá `input` a `change` (inline
  `onchange`, filtry, přepočty), přiřazení `.value` / `.selectedIndex`, reset
  formuláře, změna voleb i selecty přidané skriptem se v ovládání projeví samy.
- **Vzhled** dává select: ovládání převezme jeho třídy a inline styl
  (`.form-select`, `.stav-vyber badge-…`, `max-width`), platí pro něj tedy
  i pravidla režimu úprav. Šířka `auto` je podle nejdelší volby jako u nativního.
- **Povinné pole** bez volby ukáže bublinu prohlížeče u pole a ovládání zčervená.
- **Výjimka:** `<select data-nativni>` zůstane nativní; `multiple` a `size` > 1
  se nemění vůbec.
- Esc na zavřené nabídce v režimu úprav úpravy nezruší (stejně jako na selectu),
  Esc v otevřeném panelu zavře jen panel.

### Identita e-shopu v e-mailech

Odesílatel, barvy, loga a kontakty pro zákaznické e-maily jsou sloupce tabulky
`shops` (migrace 030), čte je `shopBrand()` v `src/brand.js`. Přidat další
e-shop tak znamená vyplnit formulář, ne sáhnout do šablon.

Dvě pravidla, na kterých to stojí:

- **`company_settings` je vystavovatel dokladu, ne identita e-mailu.** SEIL
  s.r.o. se zákazníkovi ukáže v hlavičce PDF faktury a jako drobná řádka
  o prodávajícím pod patičkou. Odesílatelem zákaznického e-mailu není nikdy.
- **Chybějící identita znamená neodeslat.** `shopBrand()` vyhodí
  `BrandIncompleteError` a e-mail neodejde. Neodeslaný jde poslat ručně
  z administrace; prozrazenou cizí identitu vzít zpět nejde. Hlídá to jednak
  hrdlo `deliver()` v `src/email.js`, jednak CHECK constraint v migraci 030.

Zákazníkovi e-shopu chodí ze Seilu tyto e-maily k objednávce: faktura po
vyřízení objednávky (se sledovacím číslem), připomínka platby převodem,
potvrzení přijaté platby převodem, storno a upomínka. Všechny v identitě
e-shopu a přes společnou šablonu v `src/email-templates.js`, která kopíruje
tvar e-mailů z e-shopu – zákazník nemá poznat, který systém zprávu odeslal.

Upomínka má u zákazníka e-shopu mírnější dvoustupňový text. Předžalobní výzva
spotřebiteli kvůli neuhrazené záloze za toner je právně neobratná; nezaplacená
záloha se u B2C řeší stornem objednávky.

---

## Backend workery

### Recurring scheduler (`src/recurring.js`)
Plánovač tiká každých 5 minut (`tikPlanu()`), vystavuje ale až **od 9:00 pražského času** (`HODINA_VYSTAVENI`), aby e-maily s fakturou chodily klientům ráno; restart v noci nic nepošle a výpadek v devět se dožene po startu. Termín se posouvá jen tehdy, když je v databázi pořád ten načtený, takže dva souběžné běhy (při nasazení chvíli běží starý i nový kontejner) nevystaví jednu fakturu dvakrát. Každý tik volá `spustitPlan()`, který prochází aktivní `recurring_invoices` s `next_run_date` nejpozději dnes (pražský den) a vystaví z nich faktury (`vystavitZeSablony()`, viz *Projekty → Šablony opakovaných faktur*). Termín posouvá v téže transakci jako vystavení, a to na první budoucí: po výpadku nebo pauze nevznikne dávka faktur za vynechaná období. Den 31 znamená konec měsíce. Chce-li šablona e-mail, pošle se přes `odeslatFakturu()` a zapíše do `invoice_emails`.

### Healthcheck worker (`src/healthcheck-worker.js`)
Pinguje registrované URL v nastaveném intervalu. Zapisuje výsledky do `healthcheck_results`. Pokud selže, spouští notifikační pravidla. Ve stejném pětiminutovém tiku hlídá splatnost faktur a lhůtu pro daňový doklad k zaplaceným objednávkám a odeslaným dobírkám (viz *Faktury*).

### Připomínka platby převodem (`src/pripominka-platby.js`)
Tiká každých 5 minut (poprvé 2 min po startu), posílá 9–20 h pražského času.
Pravidla viz *Faktury → Hlídání splatnosti a upomínky*. Odeslání drží advisory
lock na id zálohovky a pod ním znovu ověří, že připomínka ještě neodešla, takže
dva kontejnery při nasazení nepošlou dvě.

### Potvrzení přijaté platby (`src/potvrzeni-platby.js`)
Vlastní plánovač nemá: běží v háčku po zaplacení (`poZaplaceniBezChyby`), tedy
na konci každého stažení z Fio (à 10 minut, poprvé 45 s po startu) pro všechny
objednávky, po webhooku banky a hned po ručním spárování nebo ručním stavu
Zaplacena. Bez časového okna, nejvýš 20 pokusů o odeslání za průchod. Advisory
lock 52 004 na objednávku, opakování po chybě dožene další stažení z Fio.
Pravidla viz *Faktury → Hlídání splatnosti a upomínky*.

### Rozesílky a e-mail po objednávce (`src/rozesilky.js`, `src/email-po-objednavce.js`)
Rozesílky: tik každou minutu (poprvé minutu po startu) dožene příjemce ve
stavu `ceka`, hlavní odeslání spouští tlačítko Rozeslat. E-mail po
objednávce: tik každých 15 minut (poprvé 3 min po startu), posílá 9–20 h
pražského času, advisory lock 52 003 na e-shop a adresu. Pravidla viz
*Marketing → Emailing*.

### Expedice do skladu (`src/expedice.js`)
Tiká každých 5 minut (poprvé 20 s po startu). V den expedice e-shopu od jeho
nastaveného času (pražského) založí jeden běh na e-shop s vyplněnou adresou skladu, dožádá chybějící
balíky u e-shopu, stáhne štítky z Packety a odešle jeden e-mail. Objednávku,
která u e-shopu s vypnutým přepínačem *Objednávka u dodavatele* čeká v otevřené
vydané objednávce na zboží, nevezme. Po přechodné
chybě opakuje s lineárním odstupem (10, 20, 30… minut, nejvýš šestkrát), pak
si řekne o obsluhu pushem a tlačítkem „Odeslat expedici teď". Pražský čas
počítá přes `Intl` – kontejner nemá nastavené `TZ`.

### Marketing – noční stahování statistik (`src/marketing/sync.js`)
Tiká každých 10 minut (poprvé 45 s po startu). Po páté hodině pražského času
projde aktivní zdroje aktivních e-shopů (`marketing_sources`) a za každý zajistí
jeden automatický běh denně: řádek `marketing_sync_runs` vzniká před prací a je
zámkem (částečné unikátní indexy – jeden auto běh na zdroj a den, nejvýš jeden
rozběhnutý), takže se dva kontejnery při nasazení nepotkají. Stahuje se okno
`[dnes − prepisDni, včera]` (14 dní, u konverzí Skliku, Heureky a Mety 30 – platformy
dopočítávají zpětně), při prvním běhu od „stahovat od“ (nejvýš 400 dní), po kusech
podle adaptéru. Zápis je jedna transakce DELETE okna + INSERT. Trvalá chyba
(401/403/400, nerozšifrovatelný token) → běh `chyba` s `permanent`, hned
upozornění a žádné opakování; přechodná → backoff 10/20/30 min, po šestém pokusu
upozornění. Dvě zkratky zpět: po restartu procesu (redeploy, typicky s doplněným
klíčem v env) dostane každý dnešní neúspěšný běh jeden pokus navíc a úspěšné
„Ověřit připojení" v nastavení e-shopu rovnou spustí ruční běh té platformy. Po smyčce se mažou click-id objednávek starších 90 dní a po sedmé
hodině se jednou za den hlásí PNO měsíce nad prahem e-shopu
(`shops.marketing_pno_alert_pct`). Upozornění (`src/marketing/alerty.js`) jdou přes
pravidla notifikací (typy `marketing_sync_failed`, `marketing_pno_high`; feedy mají `marketing_feed_problem`), bez
pravidla pushem všem; dedupe v `notification_log`. Ruční běh z /marketing/sync je
jen pro správce (čerpá kvóty API). Adaptéry platforem leží v
`src/marketing/adapters/` (rozhraní `fetchDaily`, `parsuj`, `overit`) a načítají se
líně – server startuje i bez nich.

### Marketing – kontrola produktových feedů (`src/marketing/feedy.js`)
Etapa A plánu „feedy, produkty, rozpočet“ (10. 12. 2026). E-shopy si feedy pro
Google, Metu, Heureku a Zboží.cz generují samy na `{shops.url}/api/feed/{kanal}`;
One SEIL je jen čte. Který feed se kontroluje (a případně z jiné adresy), se
zapíná v Nastavení → Eshopy → e-shop → Marketing, karta **Produktové feedy**
(`marketing_feedy`, nic se nezakládá samo). Tik plánovače (10 min, start
v `src/server.js`) po šesté pražského času zajistí jeden automatický běh na
e-shop a den; řádek `marketing_feed_behy` je zámek jako u stahování statistik
a opakování po chybě rozhoduje tentýž `rozhodniBehSyncu()` (backoff, šest
pokusů, pokus navíc po restartu). Běh vezme všechny zapnuté feedy e-shopu
najednou: stáhne je (timeout 60 s, strop 50 MB, tři pokusy při 5xx/síti,
blokaci Cloudflarem pozná podle `cf-mitigated: challenge`), přečte
(`src/marketing/feed-xml.js` – vlastní čtení ploché stavby RSS a SHOPITEM,
odmítne poškozené XML), u Google feedu přidá stav položek z Merchant Center
(Merchant API `products/v1/…/products`, když je Merchant u e-shopu napojený;
jeho chyba běh neshodí) a prodávané zboží z objednávek za 90 dní, zkontroluje
(`src/marketing/feed-kontroly.js`) a nahradí snímek `marketing_feed_polozky`
v jedné transakci. Feed, který se nestáhl nebo nepřečetl, nechá předchozí
snímek; běh pak skončí `chyba` (trvalá u 404, 401/403 a Cloudflaru).

Nálezy mají závažnost: **chyba** (bez názvu, odkazu, obrázku nebo ceny, zdvojené
ID, zamítnuto v Merchant Center), **varování** (chybí EAN u Googlu bez
`identifier_exists=no`, chybí popis, dlouhý název – Google nad 150, Meta nad
200 znaků, jiná cena než v referenčním feedu – pořadí Google, Meta, Heureka,
Zboží, omezeno v Merchant Center, prodávané zboží, které není v žádném feedu)
a **informace** (není skladem, chybí EAN u srovnávače, prodávané zboží chybí
jen v tomhle feedu). Stránka `/marketing/feedy` (právo `marketing.feedy`) ukazuje
stav feedů, položky s nálezy (výchozí chyby a varování, filtr feedu, nálezu,
závažnosti a hledání) a poslední běhy; ruční „Zkontrolovat teď“ je jen pro
správce. Upozornění (`marketing_feed_problem`, jednou za den, feed a druh):
feed nejde stáhnout (z automatu po trvalé chybě nebo posledním pokusu), ubylo
víc než 10 % položek, feed je podle `X-Feed-Age` starší než 26 h, v Merchant
Center přibylo aspoň 5 zamítnutých položek. Nic se nikam nezapisuje.

### Marketing – produkty a kategorie (`src/marketing/produkty.js`)
Etapa B téhož plánu. Stránka `/marketing/produkty` (právo `marketing.produkty`,
převzaté z Přehledu migrací 076) ukazuje za období jednoho e-shopu výkon po
produktech, kategoriích a skupinách variant. **Prodeje** jsou z objednávek
One SEIL (bez storen a neúspěšných plateb): kusy, tržby bez DPH, marže
(nákupní cena položky, jinak odhad z marže e-shopu; „≈“), počet objednávek
a tržby podle kanálu posledního dotyku („placené“ = placené kanály).
**Náklady** jsou řádky `segment_kind = 'product'` z `marketing_daily_stats`:
Google Ads (`shopping_performance_view`, Nákupy a Performance Max, každý
produkt s klikem) a Heureka (50 nejdražších produktů na den, segment „ID
název“). Páruje se podle SKU bez ohledu na velikost písmen. **Název,
kategorie a skupina** jsou ze snímku feedu (etapa A, přednost Google feed;
skupina = `item_group_id` uložené v `detail.skupina`); produkt mimo feed má
kategorii „Mimo feed“. Pod dlaždicemi stojí, kolik z nákladů platformy je
rozepsáno po produktech (zbytek jsou kampaně ve vyhledávání). **Web** je
z GA4 (`platform = 'ga4'`, `segment_kind = 'product'`, ID položky = SKU):
zobrazení produktu, přidání do košíku a poměr objednávek One SEIL
k zobrazením (sloupce Zobr. webu a Obj. / zobr., dlaždice Zobrazení na webu);
GA4 vidí jen návštěvy se souhlasem.

Štítky: **Utrácí bez prodeje** (aspoň 100 Kč nákladů a žádná objednávka),
**Ztrátový** (náklady vyšší než marže; jen se známou marží), **Prodává bez
reklamy** (objednávky bez nákladu, jen když e-shop má náklady po produktech),
**Zamítnutý ve feedu** (Merchant Center), **Prohlížený, neprodává** (aspoň
30 zobrazení na webu podle GA4 a žádná objednávka; práh schválil majitel
13. 12. 2026). Filtr štítku, hledání bez diakritiky,
řazení a stránkování jsou nad seznamem sečteným v paměti; export
`/marketing/produkty/export.csv` vezme celý seznam se stejným filtrem.
Náklady po produktech ukládá Google Ads od nasazení etapy B: noční přepis
doplní posledních 30 dní, starší období ruční synchronizace. Jen čte.

### Marketing – návrh rozpočtu (`src/marketing/rozpocet.js`)
Etapa C téhož plánu. Stránka `/marketing/rozpocet` (právo `marketing.rozpocet`,
převzaté z Přehledu migrací 077) porovná PNO kampaní Google Ads, Skliku, Zboží
a Mety za posledních 28 dní do včerejška s **cílovým PNO** e-shopu a navrhne
denní rozpočty. Jen radí: do reklamních účtů se nic nezapisuje, rozpočet mění
člověk v platformě. Cíl a volitelný **měsíční strop** se nastavují v Nastavení →
Eshopy → e-shop → Marketing (0 = návrh se nepočítá / bez stropu); PNO na hranici
zisku je marže.

**Stav kampaní** (stav, denní rozpočet, sdílený rozpočet, ztráta kvůli
rozpočtu) je v `marketing_kampane` – ukládá ho synchronizace po úspěšném běhu
platformy (`fetchKampane()` adaptérů, `obnovKampane` v `sync.js`); selhání jde
jen do logu. **Statistiky** kampaní jsou řádky `segment_kind = 'campaign'`,
párují se podle platformy a názvu. **Tržby** jsou objednávky One SEIL podle
kanálu posledního dotyku; na kampaně kanálu se dělí podle hodnoty konverzí
z platformy (objednávka kampaň nezná). Bez hodnoty konverzí dostane vše jediná
kampaň s útratou, při víc kampaních se použije PNO celé platformy.

Pravidla v pořadí: bez stavu, stejné jméno, neaktivní, bez denního rozpočtu,
sdílený → bez návrhu; útrata ≥ práh (2 průměrné objednávky × cíl, nejméně
300 Kč, bez objednávek 500 Kč) bez objednávky i konverze → **zvážit
pozastavení**; méně než 30 kliků nebo 7 dní s útratou → **málo dat**; konverze
platformy bez objednávek One SEIL → bez návrhu (chybí click-id); PNO nad cílem
o víc než 10 % cíle → **snížit o 20 %**; pod cílem a rozpočet omezuje (Google
≥ 10 % zobrazení ztraceno kvůli rozpočtu, Sklik ≥ 25 % dní vyčerpáno, nebo
útrata posledních 7 dní ≥ 90 % rozpočtu) → **zvýšit o 20 %**; jinak ponechat.
Strop: součet denních rozpočtů aktivních kampaní × 30,4 nepřekročí měsíční
strop – nejdřív se krátí (a případně ruší) navýšení, pak kampaně s PNO v cíli,
nad ním nebo neznámým (nejvýš na polovinu), teprve potom všechny poměrně;
kampaň s PNO pod cílem přijde o peníze poslední.
Pozastavené kampaně bez útraty se jen spočítají pod tabulkou.

### VPS kolektor (`src/collector.js`)
Běží jako cron přímo na VPS hostu (ne v Dockeru). Sbírá: RAM, CPU, disk, swap, uptime, PostgreSQL stats, Docker kontejnery, SSL certifikáty, stáří záloh. Výstup: `latest.json` + append do `history.sqlite`.

---

## Import faktur z POHODY (`scripts/import-faktury-xlsx.js`)

Ruční import Excel exportů z POHODY do `accounting_invoices`. Soubory se
nahrají do adresáře `import/`:

| Soubor | Cíl |
|---|---|
| `FA vyd.xlsx` | `type='issued'` |
| `FA prija.xlsx` | `type='received'` |

```bash
node --env-file=.env scripts/import-faktury-xlsx.js --dry-run    # náhled
node --env-file=.env scripts/import-faktury-xlsx.js              # import
node --env-file=.env scripts/import-faktury-xlsx.js --sync-status # + srovnání úhrad
```

**Hlídání duplicit** (skript je idempotentní, lze spouštět opakovaně):

1. podle čísla dokladu (POHODA `Číslo`) a dodavatele proti `number`
   a dodavateli; `number` je tu interní číslo POHODY, takže jiná faktura se založí,
   jen když se liší IČO, název a k tomu datum nebo částka, a skript na ni upozorní;
   jinak jde nejspíš o opravené IČO nebo název: nic nezaloží a jen varuje, u rozdílu
   v úhradě i s tím, jaký stav je v POHODĚ a jaký tady,
2. podle variabilního symbolu a dodavatele proti `number` a dodavateli –
   zachytí faktury, které do systému přitekly importem z Disku a jsou vedené
   pod číslem dodavatele; ty se při shodě data nebo částky sloučí do existujícího
   záznamu (zůstane `id`, příloha a stav potvrzený bankovním pohybem), s `--no-merge`
   se jen přeskočí; když to poznat nejde, skript nic nepřepíše ani nezaloží a jen
   varuje; VS rovný číslu jiného dokladu v tomtéž exportu se neslučuje, je to samostatný
   doklad POHODY; řádek bez data se přeskočí s varováním,
3. kontrolní shoda dodavatel + datum + částka → jen varování do logu.

Faktura u odměny pletařky si nechá částku, měnu a číslo od pletařky, viz Doklad
u odměny pletařky u Účtenek. Vyúčtování, které k odměně vystavil One SEIL, se
v kroku 2 najde i podle variabilního symbolu (číslo bez pomlček), aby se
nezaložilo podruhé, když ho do POHODY někdo zapíše ručně.

**Mapování částek:** `amount` je součet všech sazeb (`Kč 0`, `Kč snížená`,
`Kč základní`, `Kč 2 snížená`), `vat_amount` součet všech DPH sazeb.
Doklady v cizí měně mají v POHODĚ korunový ekvivalent – ukládá se ten
(`currency='CZK'`) a původní částka jde do `notes`.

`--jen-uhrazene` je `--sync-status`, který zapíše jen faktury uhrazené v POHODĚ a tady ne a zruší jejich čekající upomínky; faktury z e-shopu zaplacené jen tady nechá. Přijatým fakturám import doplňuje `supplier_number` ze sloupce Doklad, jen prázdné.

**Firma v CRM:** nová faktura dostane firmu podle přesného IČO. Na konci importu
(ne v `--dry-run`) se nespárované doklady dopárují jako po založení firmy
(`src/parovani-faktur.js`), do přijatých se doplní chybějící údaje firem
(`src/udaje-dodavatele.js`) a výpis řekne kolik. IČO, DIČ ani adresu, kterou
faktura má a POHODA ne, import nesmaže.

**Stav:** `K likvidaci = 0` → Zaplacena (`paid_date` = datum likvidace),
jinak po splatnosti / nezaplacena podle `Splatno`. `--sync-status` srovná
stav a datum úhrady i u faktur, které v DB už jsou – POHODA je zdroj
pravdy pro platby.

XLSX čte `scripts/lib/xlsx-lite.js` (rozbalení ZIP přes `zlib` + parsování
XML), aby projekt nemusel záviset na balíčku `xlsx` s otevřenými CVE.
