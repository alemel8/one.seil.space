# API dokumentace

API pro e-shopy: `/api/toneracek` (Toneráček) a `/api/eshop` (ostatní e-shopy,
stejný kontrakt). Statické stránky bez serveru posílají poptávky na veřejný
formulář `/api/formular/:klic` (bez klíče v hlavičce, viz níž). Starší multi-shop API `/api/v1` (hlavička `X-API-Key`,
klíče v tabulce `api_keys`) a veřejný Swagger na `/api/docs` jsou od
26. 10. 2026 pryč: nikdo je nepoužíval a klíč z `api_keys` otevíral čtení
i úpravy všech kontaktů v CRM. Tabulka `api_keys` v databázi zůstala, kód
ji nečte.

---

## Autentizace API

### Bearer token (Toneráček)
```
Authorization: Bearer <TONERACEK_API_KEY>
```
Hodnota z env proměnné `TONERACEK_API_KEY`.

### Bearer klíč e-shopu (`/api/eshop`)
```
Authorization: Bearer <klíč e-shopu, 64 hex znaků>
```
Klíč vydává Nastavení → Eshopy → detail e-shopu → záložka *Napojení e-shopu* – jiné
místo pro klíče už není. Ukáže se jednou, v databázi (`eshop_api_keys`) je
jen jeho SHA-256 otisk. Klíč **určuje e-shop** – viz
[E-shop API](#e-shop-api-apieshop).

---

## Toneráček API (`/api/toneracek`)

### POST /api/toneracek/orders
Příjem objednávky.

**Body:**
```json
{
  "orderNumber": "12345",
  "paymentMethod": "card",
  "currency": "CZK",
  "totalPrice": 1490.00,
  "ipAddress": "1.2.3.4",
  "notes": "Poznámka k objednávce",
  "isRegistered": false,
  "customer": {
    "firstName": "Jan",
    "lastName": "Novák",
    "email": "jan@example.com",
    "phone": "+420123456789",
    "company": "",
    "ic": "",
    "dic": "",
    "address": "Hlavní 1",
    "city": "Praha",
    "zip": "11000",
    "country": "Česká republika"
  },
  "shipping": {
    "method": "Zásilkovna",
    "firstName": "Jan",
    "lastName": "Novák",
    "address": "Hlavní 1",
    "city": "Praha",
    "zip": "11000",
    "pickupPointId": "12345",
    "pickupPointName": "Zásilkovna Praha 1"
  },
  "items": [
    {
      "sku": "TN-001",
      "supplierCode": "11208",
      "name": "Toner HP 12A",
      "quantity": 2,
      "price": 745.00,
      "productId": "prod-001",
      "costPrice": 210.5,
      "costPriceVatIncluded": false
    }
  ],
  "marketing": {
    "consent": "all",
    "first": {
      "source": "google", "medium": "cpc", "campaign": "tonery-hp", "term": "hp 12a", "content": "",
      "clickIdKind": "gclid", "clickId": "Cj0KCQ…", "referrerHost": "google.com",
      "landingPage": "/produkty/hp-12a", "at": "2026-10-20T09:15:00.000Z"
    },
    "last": {
      "source": "seznam", "medium": "cpc", "campaign": "sklik-tonery",
      "clickIdKind": "sznclid", "clickId": "…", "referrerHost": "seznam.cz",
      "landingPage": "/", "at": "2026-10-28T18:02:11.000Z"
    }
  }
}
```

Volitelné `status` nastaví výchozí stav objednávky (bez něj „Přijata“).
E-shop ho posílá jako `"Čeká na platbu"` u plateb kartou – objednávka je do
potvrzení platby jen rezervací.

Volitelné `odmitaObchodniSdeleni`: `true` (jen boolean), když zákazník
v pokladně zaškrtl, že nechce obchodní sdělení. Adresa se zapíše jako
odhlášená (`rozesilky_adresy`, zdroj `pokladna`) a nedostane rozesílky ani
e-mail po objednávce (Marketing → Emailing). Bez pole, s `false` nebo
s řetězcem se nic nezapíše; chyba zápisu objednávku nezastaví, jen se
zaloguje. Odpověď se nemění. Stejně jako u `/api/eshop/orders`.

**Response 200:**
```json
{
  "orderId": "lx7k9abc123",
  "orderNumber": "10001",
  "invoiceNumber": ""
}
```

`invoiceNumber` je vždy prázdné – faktura vzniká až vyřízením objednávky a číslo
dostane z řady (např. `20260001`). Pak ho vrací `GET /api/toneracek/orders`
(i `…/by-number/:orderNumber`) v `invoice_number` – vždy číslo vydané faktury,
bez ní prázdné, i u starších objednávek, které mají v databázi uložené vymyšlené
`FV-<rok>-<objednávka>`. K tomu žádný doklad neexistoval; e-shop má řádek
„Faktura" při prázdné hodnotě skrýt, a to dřív nebo současně s nasazením Seilu.

---

`supplierCode` je nepovinný kód dodavatele, podle kterého vychystává sklad
(v sortimentu Toneráčku pole „ID Dodavatele“). Ranní expedice ho tiskne do
seznamu pro sklad; když chybí, vytiskne se místo něj `sku` s poznámkou.
**`sku` kód dodavatele není** – je to interní kód e-shopu.

### Zdroj objednávky a nákupní cena (od migrace 042)

`marketing` i `items[].costPrice` jsou **nepovinné** – e-shop, který je
neposílá, projde beze změny a objednávka dostane výchozí hodnoty (prázdné
texty, `NULL`). Kontrakt je společný pro všechny e-shopy a platí doslova
na obou stranách:

```
marketing: { consent: "none"|"analytics"|"marketing"|"all", first?: Dotyk, last?: Dotyk }
Dotyk = { source, medium, campaign?, term?, content?, clickIdKind?, clickId?,
          referrerHost?, landingPage?, at }
items[]: { …, costPrice: number|null, costPriceVatIncluded: boolean|null }
```

| Pole | Pravidlo | Sloupec v One SEIL |
|---|---|---|
| `consent` | kategorie souhlasu z lišty e-shopu při objednávce | `shop_orders.attribution_consent` (`''` = objednávka před nasazením) |
| `first` / `last` | první dotyk (paměť 90 dní, jen s marketingovým souhlasem) a poslední dotyk před objednávkou; kanál objednávky se počítá z posledního | sloupce s příponou `_first` / `_last` |
| `source`, `medium` | malými písmeny, max 120 znaků | `utm_source_*`, `utm_medium_*` |
| `campaign`, `term`, `content` | max 120 znaků | `utm_campaign_*`, `utm_term_*`, `utm_content_*` |
| `clickIdKind` | jen `gclid`, `gbraid`, `wbraid`, `fbclid`, `sznclid`, `sznaiid`, `hgtid`, `aku` | `click_id_kind_*` |
| `clickId` | max 200 znaků; One SEIL ho uloží jen s `consent` `marketing` nebo `all`, jinak zahodí i druh | `click_id_*` |
| `referrerHost` | jen hostitel bez `www.`, max 100 znaků | `referrer_host_*` |
| `landingPage` | jen cesta bez query stringu, max 200 znaků | `landing_page_*` |
| `at` | ISO 8601 **s pásmem** (`Z` nebo `±HH:MM`; e-shop posílá `toISOString()`); bez pásma, nečitelný nebo mimo ±1 rok od přijetí → čas přijetí objednávky (dotyk bez jediného údaje → `NULL`) | `touch_first_at` / `touch_last_at` |
| `costPrice` | nákupní cena za kus, `0 ≤ n < 1 000 000`, **na haléře** (ne celé koruny jako `price`); pseudo-položky `SLEVA-REG`, `DOPRAVA`, `DOBIRKA` posílají `null` | `shop_order_items.cost_price` |
| `costPriceVatIncluded` | `true` / `false`, jinak `NULL` (neznámo) | `shop_order_items.cost_price_vat_included` |

Všechny texty One SEIL ořízne, zbaví řídicích znaků (C0 i C1), neviditelných
formátovacích znaků Unicode (nulová šířka, bidi, BOM) a ``<>"'`\`` a nikdy
kvůli nim objednávku neodmítne – e-shop má vlastní validaci (400), One SEIL
jen čistí (`src/atribuce-objednavky.js`, společné pro obě API). Neznámá
hodnota `consent` nebo `clickIdKind` se uloží jako prázdná.

**Nákupní cena se nikdy nevrací.** `GET …/orders` ani `…/by-number`
`cost_price` a `cost_price_vat_included` neposílají (položky se vybírají po
sloupcích, ne `SELECT *`): je to interní údaj pro marži v sekci Marketing
a do prohlížeče zákazníka nepatří. Atribuční sloupce `by-number` vrací
spolu s ostatními sloupci objednávky.

Opačným směrem bude One SEIL (sekce Marketing, další krok) číst
`GET {shops.url}/api/marketing/statistika?dni=30` s hlavičkou
`x-webhook-secret` (tatáž jako u podání balíku): `{ od, do, hledani: { celkem,
bezVysledku, nejcastejsi }, kosiky: { pocet, hodnota, dokonceno, pripomenuto, top },
poDnech: [{ datum, hledani, hledaniBezVysledku, kosiky, kosikyHodnota }] }`,
data pražská, částky v CZK s DPH; `401` při špatném tajemství, `503` bez něj.

---

### PATCH /api/toneracek/orders/:id/payment-status
Změna stavu platby. E-shop sem zapisuje „Zaplaceno“ / „Platba se nezdařila“
podle Stripe webhooků.

**Body:** `{ "status": "Zaplaceno" }`

První „Zaplaceno“ uloží okamžik do `shop_orders.paid_at`; další potvrzení
(retry webhooku) ho nepřepíší. Z toho okamžiku je den přijetí úplaty na faktuře,
proto má e-shop volat hned po potvrzení platby, ne až dávkově.

---

### PATCH /api/toneracek/orders/:id/payment-method
Změna způsobu platby u už založené objednávky. Volá e-shop, když zákazník po
neúspěšné platbě kartou přepne na QR / převod / dobírku.

**Body:**
```json
{
  "paymentMethod": "transfer",
  "totalPrice": 1085,
  "status": "Přijata"
}
```

`paymentMethod` je `card` | `transfer` | `cod`. `totalPrice` a `status` jsou
volitelné – bez nich se nemění. Přepnutí na převod vystaví a odešle zálohovou
fakturu stejně jako objednávka, která s převodem přišla rovnou z pokladny
(druhou zálohovku k téže objednávce nevystaví). `status: "Zaplaceno"` zapíše
okamžik platby do `paid_at` stejně jako `payment-status`.

> Mění se stávající objednávka, ne nová: každá objednávka spotřebuje číslo
> v účetní řadě a DELETE endpoint neexistuje, takže „objednej znovu jinou
> platbou“ by po každé odmítnuté kartě nechalo v účetnictví mrtvou duplicitu.

---

### GET /api/toneracek/orders/:id/payment-details
Platební údaje k objednávce placené převodem. Jediný zdroj pravdy o tom, jak má
zákazník zaplatit – e-shop je vykresluje do potvrzení objednávky, na děkovnou
stránku i do QR kódu.

`?pdf=1` přidá zálohovou fakturu v base64. Bez něj se PDF nerenderuje (děkovná
stránka ho nepotřebuje a puppeteer render při každém načtení by byl drahý).

**Response 200:**
```json
{
  "variableSymbol": "2026010042",
  "amount": 684,
  "currency": "CZK",
  "dueDate": "2026-09-01",
  "bankAccount": "2800828200/2010",
  "iban": "CZ65...",
  "swift": "FIOBCZPP",
  "bankName": "Fio banka",
  "proformaNumber": "ZF-2026-10042",
  "pdf": null
}
```

`409 {"error":"not-transfer"}` u objednávky placené kartou nebo dobírkou –
zálohová faktura se u nich nevystavuje. Když proforma ještě neexistuje,
endpoint ji vystaví.

> Variabilní symbol je `invoiceVs()` z čísla zálohové faktury, tedy přesně to,
> co tiskne PDF a podle čeho páruje příchozí platbu stahování z Fio i `POST /api/webhook/banka` (`src/banka.js`). Dokud si
> ho e-shop vymýšlel sám (číslo objednávky), platba se nespárovala.

---

### PATCH /api/toneracek/orders/:id/tracking
Aktualizace čísla zásilky.

**Body:**
```json
{
  "trackingNumber": "Z123456789",
  "labelUrl": "https://toneracek.cz/labels/Z123456789.pdf"
}
```

### GET /api/toneracek/odhlaseni/:token, POST /api/toneracek/odhlaseni
Odhlášení z marketingových e-mailů Toneráčku. Cesty, těla, stavové kódy
i odpovědi jsou stejné jako
[u `/api/eshop/odhlaseni`](#odhlášení-z-marketingových-e-mailů-apieshopodhlaseni-a-apitoneracekodhlaseni), jen s klíčem Toneráčku. Web toneracek.cz
pro ně potřebuje stránku `/odhlaseni` a jednoklikovou cestu
`/api/odhlaseni`. Dokud je nemá, One SEIL marketingové e-maily Toneráčku
neposílá: hlídá to příznak `shops.odhlaseni_na_webu` (migrace 089,
Nastavení → Eshopy → Identita e-mailů), který se zapne až s hotovým webem.

---

## E-shop API (`/api/eshop`)

Pro další e-shopy napojené stejně jako Toneráček (první je Dílna Vlněnka).
**Stejných 11 endpointů, těla, stavové kódy i tvary odpovědí** jako
`/api/toneracek/*` výš – e-shop, který je kopií Toneráčku, mění jen předponu
cesty a klíč. Shodu hlídá `test/toneracek-kontrakt.test.js` (jeden scénář
přes obě API, porovnání se vzorem z doby před zásahem). Navíc má jen
[`POST /api/eshop/poptavky`](#post-apieshoppoptavky-navíc-proti-toneráčku)
, [pletařky](#pletařky-apieshoppletarky-navíc-proti-toneráčku) (jen e-shop
s výrobními kroky poptávek, Dílna) a [slevové kódy](#get-apieshopslevove-kodykod-navíc-proti-toneráčku).
[Odhlášení z marketingových e-mailů](#odhlášení-z-marketingových-e-mailů-apieshopodhlaseni-a-apitoneracekodhlaseni) mají obě API stejné.

| Metoda a cesta | Jako u Toneráčku |
|---|---|
| `GET /api/eshop/users?email=[&withNote=1]` | registrovaný zákazník; `poznamka` (záložní hash hesla) jen s `withNote=1` |
| `GET /api/eshop/users/:id` | |
| `POST /api/eshop/users` | registrace; `201` nový kontakt, `200` kontakt už v CRM byl, `409` účet v tomhle e-shopu už je |
| `PATCH /api/eshop/users/:id` | profil, souhlasy, `posledniPrihlaseni`, `poznamka` |
| `GET /api/eshop/orders?email=` | posledních 50 objednávek s položkami, číslem vydané faktury, `prijemce` a u zakázky na míru `na_miru` |
| `GET /api/eshop/orders/by-number/:orderNumber[?email=]` | `403` při cizím e-mailu; i `prijemce` a `na_miru` |
| `PATCH /api/eshop/orders/:id/payment-status` | první „Zaplaceno“ uloží `paid_at` |
| `POST /api/eshop/orders` | číslo z řady e-shopu, zálohovka u převodu, CRM, push |
| `PATCH /api/eshop/orders/:id/payment-method` | `card` \| `transfer` \| `cod`; přepnutí na převod vystaví zálohovku |
| `PATCH /api/eshop/orders/:id/tracking` | přepis jiného čísla zásilky One SEIL jen zaloguje, odpověď beze změny |
| `GET /api/eshop/orders/:id/payment-details[?pdf=1]` | `409 not-transfer` mimo převod |

`prijemce` (`{ jmeno, prijmeni, telefon, email }`, jinak `null`) má jen
objednávka ze schválené nabídky s balíkem pro pletařku (`nabidky.doruceni =
'prijemce'`). Web podá balík na tohoto příjemce a e-mail zákazníka Zásilkovně
nepošle (prázdný e-mail příjemce = jen SMS). Pozná to jen podle `prijemce`,
nikdy podle `shipping_*`: One SEIL je u běžné objednávky plní z fakturace.
`/api/toneracek` pole nemá.

`na_miru: true` má jen zakázka na míru (`nabidky.na_miru` schválené nabídky,
[moduly.md](moduly.md), sekce Přijaté poptávky). U jiné objednávky pole chybí,
`/api/toneracek` ho nemá nikdy. Web podle něj nenabízí odstoupení bez udání
důvodu: kus vzniká podle požadavků zákazníka.

`maOdmeny` (`true` nebo `false`) má každý účet ve všech čtyřech odpovědích
`/users`: v tomhle e-shopu má aspoň jednu platnou odměnu pletařky, i dávno
vyplacenou. Web podle něj nechá v účtu [Peněženku](#peněženka-useridpenezenka)
i té, která registraci pletařky zrušila. `/api/toneracek` pole nemá.

**Volání webu e-shopu z One SEIL** (hlavička `x-webhook-secret` s tajemstvím
e-shopu, tělo `{ orderNumber, email }`):

| Cesta na webu | Kdy | Odpověď |
|---|---|---|
| `POST /api/orders/podat-balik` | balík Zásilkovny: automat po zaplacení převodem (e-shop s přepínačem *Balík po zaplacení převodem*), ikona na detailu objednávky (`POST /ucetnictvi/objednavky/:id/podat-balik`), expedice do skladu a vyřízení objednávky, vždy přes `podejBalik` (`src/balik-po-zaplaceni.js`) a jen u zaplacené objednávky | `200 { ok, tracking, uzPodano }`; číslo zásilky web zapíše `PATCH …/tracking` ještě před odpovědí a One SEIL ho po odpovědi čte z databáze. 400, 401, 403, 404 a 422 automat neopakuje, ostatní stavy a timeout (30 s) zkusí znovu |
| `POST /api/orders/odepsat-sklad` | objednávka z nabídky po zaplacení (dobírka po schválení), jen e-shop s přepínačem Zakázky z nabídky | `200 { ok, uzOdepsano }` i u už odepsané; jiný stav One SEIL hlásí a zkusí znovu |

Rozdíly proti `/api/toneracek` (kromě polí `prijemce`, `na_miru` a `maOdmeny` výš žádný nemění tvar odpovědi):

- **E-shop se bere z klíče** a každý dotaz je omezený na jeho `shop_id`,
  včetně uživatelů a platebních údajů. Cizí objednávka nebo účet vrací `404`.
  Bez klíče, se špatným, zrušeným klíčem nebo s klíčem vypnutého e-shopu
  (`shops.active = FALSE`) `401 {"error":"Unauthorized"}` – ještě před
  čtením těla požadavku.
- **Účty jsou po e-shopech** (`crm_contact_shops`). Kontakt v CRM je jeden na
  e-mail; registrace, záložní hash hesla, souhlasy (marketing, notifikace,
  GDPR) a poslední přihlášení jsou zvlášť pro každý e-shop. Zákazník
  Toneráčku tedy na e-shopu dostane `404`, dokud se tam nezaregistruje, a
  heslo z e-shopu Toneráček neotevře. `crm_contacts.is_registered`, `notes`,
  `marketing_consent` ani `gdpr_consent_at` se odsud nezapisují (čte je
  Toneráček) a kontakt, který je účtem Toneráčku (`is_registered = TRUE`),
  se odsud nemění vůbec. Profil z registrace a z `PATCH` jde jen do účtu
  e-shopu – co zákazník napíše na e-shopu, vidí jen tam. Sdílený kontakt
  (host, obchodní partner) doplní jen objednávka: prázdné jméno a telefon.
- `datumRegistrace` je den registrace v tomhle e-shopu, ne vznik kontaktu.
- Registrace (`POST /users`) vymaže případný starý záložní hash hesla –
  e-shop hned po ní zapíše nový přes `PATCH … { poznamka }`.
- Objednávka účet nezakládá ani nezvedá: `isRegistered` v těle se ignoruje,
  zákazník se k e-shopu jen přihlásí jako host. CRM zdroj = název e-shopu,
  titulek push notifikace „Nová objednávka – <název e-shopu>“.
- `POST /orders` přijímá navíc nepovinné `slevovyKod` (kód, který
  objednávka uplatnila). Kód, který e-shop má, se zapíše do
  `slevove_kody_objednavky` pro počty v Obchod → Slevové kódy; neznámý se
  ignoruje a objednávku nic z toho nezastaví. Odpověď se nemění.
- `POST /orders` přijímá navíc nepovinné `odmitaObchodniSdeleni`: `true`
  (jen boolean), když zákazník v pokladně zaškrtl, že nechce obchodní
  sdělení. Adresa se zapíše jako odhlášená (`rozesilky_adresy`, zdroj
  `pokladna`) a nedostane e-mail po objednávce ani rozesílky
  (Marketing → Emailing). Bez pole, s `false` nebo s řetězcem se nic
  nezapíše. Chyba zápisu objednávku nezastaví, jen se zaloguje.
  Odpověď se nemění.
- `POST /orders` vrátí `503`, dokud e-shop nemá vyplněnou identitu e-mailů
  (Nastavení → Eshopy) – jinak by nešla vyrenderovat zálohovka a zákazník by
  dostal potvrzení bez variabilního symbolu.

Postup napojení nového e-shopu je v [druhy-eshop.md](druhy-eshop.md).

> `GET /api/toneracek/orders/:id/payment-details` je od téže změny omezený
> na objednávky Toneráčku jako ostatní jeho endpointy (dřív jediný nebyl).
> `PATCH /api/toneracek/users/:id` bez polí vrací jen registrovaný účet
> Toneráčku jako `GET /users/:id`, jinak `404` (dřív kterýkoli kontakt v CRM
> podle id, na neznámé id `500`).

### POST /api/eshop/poptavky (navíc proti Toneráčku)

Poptávka z formuláře e-shopu (Dílna: *Upleteme za vás*) do Účetnictví →
Poptávky → Přijaté poptávky (`src/poptavky.js`). E-shop se bere z klíče.
Vyplněnou identitu e-mailů jako `POST /orders` **nevyžaduje**: poptávka se
nesmí ztratit kvůli nastavení.

```json
{
  "externiId": "6f1c2a9e-3b7d-4c55-9a0e-1f2b3c4d5e6f",
  "typ": "Upletení",
  "nazev": "Svetr: Jana Nováková",
  "zakaznik": { "jmeno": "Jana Nováková", "email": "jana@example.cz", "telefon": "+420 777 000 111", "firma": "", "ico": "" },
  "zprava": "Text zákazníka",
  "jazyk": "cs",
  "udaje": [{ "klic": "druh", "popisek": "Co uplést", "hodnota": "Svetr" }],
  "polozky": [{ "sku": "MER-100", "nazev": "Merino šedá 100 g", "pocet": 6, "cenaZaKus": 189 }],
  "souhlas": { "text": "Souhlasím se zpracováním osobních údajů…", "cas": "2026-12-04T10:00:00Z" },
  "zdrojUrl": "https://www.dilnavlnenka.cz/upleteme-za-vas",
  "prilohy": [{ "nazev": "predloha.jpg", "typ": "image/jpeg", "obsahBase64": "…", "puvodniNazev": "IMG_2041.jpg" }],
  "predlohaPletarkam": true
}
```

- **Povinný je jen kontakt**: platný `zakaznik.email` nebo `zakaznik.telefon`.
  Bez obou `400 { "error": "…", "pole": ["zakaznik.email", "zakaznik.telefon"] }`.
- **Mírný režim**: maličkosti poptávku neodmítnou. Delší text se zkrátí
  (jméno 200, zpráva 10 000 znaků), neplatný e-mail nebo IČO jde do údajů,
  řádky nad 200 a údaje nad 50 se spojí do jednoho údaje, vadný řádek nebo
  příloha se vynechá. Všechno to vrátí `upozorneni` a zapíše se do historie
  poptávky. `zdrojUrl` jen `http(s)`; bez `nazev` je název „{typ}: {jméno}“.
- **`externiId`** (UUID na vyplněný formulář; nejvýš 100 znaků `A–Z a–z 0–9 . _ : -`):
  opakované odeslání téže poptávky (timeout, `5xx`) vrátí `200` s toutéž
  poptávkou bez nového čísla, souborů a push notifikace. Platí v rámci
  e-shopu. Bez něj se opakování nepozná.
- **Přílohy**: nejvýš 3, dohromady do 5 MB, typ podle prvních bajtů (JPEG,
  PNG, WebP, PDF; `typ` z těla se nečte), uložené beze změny. Celé tělo
  nejvýš 8 MB.
- `polozky[].cenaZaKus` s DPH v celých Kč (zaokrouhlí se) jako u objednávek.
- **`predlohaPletarkam`** (jen `true`, cokoli jiného i chybějící = `false`):
  zákazník poptávku odeslal s textem, že zadání i předlohu dostanou pletařky.
  U e-shopu s výrobními kroky (Dílna) pak předloha jde v příloze všem
  osloveným pletařkám, jinak až vybrané. S vypnutými výrobními kroky se
  nečte. Nová poptávka e-shopu se zapnutým automatickým rozesíláním se
  pletařkám rozešle hned po přijetí (od 8 do 20 h, v noci přijatá ráno),
  bez jména a kontaktu zákazníka (z volných textů jen přesné výskyty, viz
  [moduly.md](moduly.md)) (`src/pletarky-rozeslani.js`).
- Nová poptávka dostane číslo `POP26-0001`, stav Nová, lhůtu smazání podle
  nastavení e-shopu (výchozí 12 měsíců) a vazbu na existující kontakt v CRM
  podle e-mailu (nový kontakt nevzniká). Vyřizuje ji rovnou člověk systému
  z Nastavení → Eshopy → detail → Poptávky a push „Nová poptávka – <e-shop>“
  dostane on, má-li ho zapnutý v Můj profil → Notifikace. Systém bez člověka
  hlídají ti, kdo vidí všechny systémy, a push dostanou oni (`docs/moduly.md`,
  Přijaté poptávky). E-mail do schránky obchodu posílá dál e-shop sám.

| Stav | Tělo |
|---|---|
| `201` nová, `200` už uložená (`externiId`) | `{ "id", "cislo": "POP26-0001", "stav": "nova", "adresa": "/ucetnictvi/poptavky/<id>", "upozorneni": [] }` |
| `400` | `{ "error", "pole" }` bez kontaktu; `{ "error" }`, když tělo není platný JSON |
| `401` | `{ "error": "Unauthorized" }` bez platného klíče, před čtením těla |
| `413` | `{ "error" }` tělo nad 8 MB |
| `415` | `{ "error" }` jiný `Content-Type` než `application/json`, před čtením těla |
| `500` | `{ "error" }`; zopakovat se stejným `externiId` |

### GET /api/eshop/slevove-kody/:kod (navíc proti Toneráčku)

Pokladna webu ověří slevový kód, který zákazník napsal (Obchod → Slevové
kódy, migrace 074). Kód se porovnává bez mezer, velkými písmeny a bez
diakritiky („vlněnka 5“ = `VLNENKA5`), jen mezi kódy e-shopu klíče.

| Stav | Tělo |
|---|---|
| `200` | `{ "slevovyKod": "VLNENKA5", "procent": 5, "platnostDo": "2027-01-31" }` |
| `404` | `{ "error": "Slevový kód neplatí", "kod": "kod-neplatny" }`: neznámý, ukončený, vypršelý i teprve budoucí kód |

Platí neukončený kód, jehož „od“ a „do“ (včetně) obsahují dnešní pražský
den. Odpověď má `Cache-Control: private, no-store`. Slevu počítá web sám:
procento jen ze zboží (ne z dopravy a dobírky), se slevou účtu se nesčítá,
platí vyšší. V objednávce ji pošle řádkem `SLEVA-REG` (název třeba
„Sleva s kódem VLNENKA5 (5 %)“) a kód v poli `slevovyKod` `POST /orders`.

### Odhlášení z marketingových e-mailů: `/api/eshop/odhlaseni` a `/api/toneracek/odhlaseni`

Každý marketingový e-mail (rozesílka, e-mail po objednávce) má odkaz
`{web}/odhlaseni?t=<token>` a hlavičky `List-Unsubscribe` s
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), které míří
na `{web}/api/odhlaseni?t=<token>`. Web e-shopu obojí převede na tyhle dva
endpointy. Token je náhodný (32 znaků base64url), jeden na e-shop a adresu,
nikdy nevyprší, takže odkaz ze starého e-mailu funguje pořád. Token
jiného e-shopu vypadá jako neznámý. Celá adresa ven nejde nikdy, jen
maskovaná (`j***@gmail.com`). Obě odpovědi mají `Cache-Control: private, no-store`.

| Metoda a cesta | Stav | Tělo |
|---|---|---|
| `GET /api/eshop/odhlaseni/:token` | `200` | `{ "email": "j***@gmail.com", "odhlaseno": false }` |
| | `404` | `{ "error": "Odkaz na odhlášení neplatí", "kod": "token-neplatny" }` |
| `POST /api/eshop/odhlaseni` `{ "token": "…" }` | `200` | `{ "ok": true, "email": "j***@gmail.com", "uzOdhlaseno": false }`; opakované odhlášení `uzOdhlaseno: true` |
| | `400` | `{ "error": "Chybí token", "kod": "neplatna-data" }` |
| | `404` | `{ "error": "Odkaz na odhlášení neplatí", "kod": "token-neplatny" }` |

GET nic nemění (poštovní klienti a skenery odkazy otevírají sami), odhlašuje
jen POST: tlačítko na stránce `/odhlaseni` nebo jednoklikové odhlášení
z poštovního klienta. Odhlášení se týká jen marketingových e-mailů e-shopu;
potvrzení objednávek, faktury a poptávky pletařkám chodí dál. Zpátky
přihlásit adresu může obsluha v Marketing → Emailing → Odhlášené adresy.

### Pletařky: `/api/eshop/pletarky` (navíc proti Toneráčku)

Registrace pletařky z formuláře e-shopu (Dílna: `/pro-pletarky`), seznam pro
slevu pro pletařky, potvrzení e-mailu, profil pro administraci, odvolání
souhlasu, souhlas s podmínkami spolupráce, zakázky k upletení (rozeslané
poptávky, odpovědi na ně, prodloužení nabídky a dotazy k nim), hotové práce
s fotkami a Peněženka s odměnami. One SEIL je pro pletařky zdroj pravdy (CRM →
Pletařky, `src/pletarky.js`, podmínky a platnost nabídky
`src/pletarky-smlouva.js`, zakázky `src/pletarky-zakazky.js`, dotazy
`src/pletarky-otazky.js`, práce `src/pletarky-reference.js`, Peněženka
`src/pletarky-penezenka.js`); hesla, tokeny, potvrzení adres a znění podmínek
i souhlasu s vyúčtováním drží e-shop.

Společná pravidla:

- `Authorization: Bearer <klíč e-shopu>` a `Content-Type: application/json`
  u každého volání, i bez těla. `POST` bez dat posílá tělo `{}`.
- **Jen e-shop se zapnutými výrobními kroky poptávek**
  (`shop_poptavky.vyrobni_kroky`, Nastavení → Eshopy → detail → Poptávky).
  Jiný e-shop dostane na všech cestách `404 { "error", "kod": "nepodporovano" }`
  dřív, než se čte tělo. Vypnutím výrobních kroků se vypne i registrace,
  sleva, profil, zakázky, práce a Peněženka pletařek, i s doklady.
- Chyby jsou vždy `{ "error": "<česká věta>", "kod": "<kód>" }`.
- `:userId` = `crm_contacts.id` (`id` z `/api/eshop/users`) registrovaného
  a aktivního účtu tohoto e-shopu s profilem pletařky (ne záznamem po
  odvolání), jinak `404 pletarka-nenalezena` (i pro id s bílými nebo
  řídicími znaky). E-shop ho bere jen z ověřené relace, nikdy z adresy nebo
  těla od uživatele. Peněženka profil nepotřebuje, stačí jí účet: jinak
  `404 ucet-nenalezen`.
- Tělo zápisových rout má limit: registrace a fotka práce 8 MB, souhlas
  s podmínkami, odpověď na zakázku, prodloužení nabídky, dotaz, ostatní zápisy
  prací a zápisy Peněženky 64 KB, zbytek 1 MB. Nad limitem `413 prilis-velke` dřív, než se tělo
  čte (`error` limit uvede).
- Odpovědi mají výslovný seznam polí níže. Poznámka obsluhy, ID z Airtable,
  `externiId`, kdo profil založil nebo změnil ani text souhlasu z registrace
  v nich nikdy nejsou.

| Metoda a cesta | Úspěch | Chyby (`kod`) |
|---|---|---|
| `POST /api/eshop/pletarky` | `201` nový profil, `200` opakování | `400`, `404 ucet-nenalezen`, `409 ucet-existuje \| uz-pletarka \| externi-id-obsazeno`, `413`, `415` |
| `GET /api/eshop/pletarky/seznam` | `200 { "pletarky": [{ "email", "sleva" }] }` | |
| `POST /api/eshop/pletarky/:userId/overeno` | `200 { "ok": true }` | `404`, `413`, `415` |
| `GET /api/eshop/pletarky/:userId` | `200` profil | `404` |
| `PATCH /api/eshop/pletarky/:userId` | `200` profil | `400`, `404`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/podminky` | `200 { "podminky": { … } }` | `400`, `404`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/odvolat` | `200 { "ok": true, "archivovano" }` | `404`, `409 aktivni-zakazka`, `413`, `415` |
| `GET /api/eshop/pletarky/:userId/poptavky` | `200 { "zakazky": [ … ] }` | `404 pletarka-nenalezena \| zakazky-nedostupne` |
| `GET /api/eshop/pletarky/:userId/poptavky/:rid` | `200` zakázka | `404 pletarka-nenalezena \| zakazka-nenalezena` |
| `GET /api/eshop/pletarky/:userId/poptavky/:rid/prilohy/:aid` | `200` soubor předlohy | `404 pletarka-nenalezena \| zakazka-nenalezena \| priloha-nenalezena` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/odpoved` | `200` zakázka | `400 neplatna-data`, `404`, `409 zakazka-uzavrena \| podminky`, `413 prilis-velke`, `415` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/prodlouzit` | `200` zakázka | `404`, `409 zakazka-uzavrena \| termin-uplynul`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/otazky` | `201` nový dotaz, `200` opakování; zakázka | `400 neplatna-data`, `404`, `409 zakazka-uzavrena \| mnoho-otazek \| externi-id-obsazeno`, `413 prilis-velke`, `415` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/otazky/videno` | `200 { "ok": true }` | `400 neplatna-data`, `404`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/prize` | `200` zakázka | `400 neplatna-data`, `404 pletarka-nenalezena \| zakazka-nenalezena`, `409 zakazka-uzavrena`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/fotky` | `201` nová fotka, `200` opakování; zakázka | `400 neplatna-data`, `404 pletarka-nenalezena \| zakazka-nenalezena`, `409 zakazka-uzavrena \| fotky-plno`, `413 prilis-velke`, `415 nepodporovany-typ \| obrazek-nejde`, `503 obrazky-nedostupne` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/fotky/:fid/smazat` | `200` zakázka | `404 pletarka-nenalezena \| zakazka-nenalezena \| nenalezeno`, `409 zakazka-uzavrena`, `413`, `415` |
| `GET /api/eshop/pletarky/:userId/poptavky/:rid/fotky/:fid` | `200` JPEG | `404 pletarka-nenalezena \| zakazka-nenalezena \| nenalezeno` |
| `POST /api/eshop/pletarky/:userId/poptavky/:rid/upleteno` | `200` zakázka | `404 pletarka-nenalezena \| zakazka-nenalezena`, `409 zakazka-uzavrena \| fotky-chybi`, `413`, `415` |
| `GET /api/eshop/pletarky/:userId/reference` | `200 { "reference": [ … ], "lzeMenit" }` | `404 pletarka-nenalezena` |
| `POST /api/eshop/pletarky/:userId/reference` | `201` nová práce, `200` opakování | `400`, `404 pletarka-nenalezena \| zakazka-nenalezena`, `409 reference-zamcene \| zakazka-ma-referenci \| reference-plno`, `413`, `415` |
| `PATCH /api/eshop/pletarky/:userId/reference/:ref` | `200` práce | `400`, `404 pletarka-nenalezena \| reference-nenalezena`, `409 reference-zamcene`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/reference/:ref/smazat` | `200 { "ok": true }` | `404 pletarka-nenalezena \| reference-nenalezena`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/reference/:ref/fotky` | `201` nová fotka, `200` opakování; práce | `400`, `404 pletarka-nenalezena \| reference-nenalezena`, `409 reference-zamcene \| fotky-plno`, `413`, `415 nepodporovany-typ \| obrazek-nejde`, `503 obrazky-nedostupne` |
| `POST /api/eshop/pletarky/:userId/reference/:ref/fotky/:fid/smazat` | `200` práce | `404 pletarka-nenalezena \| reference-nenalezena \| priloha-nenalezena`, `413`, `415` |
| `GET /api/eshop/pletarky/:userId/reference/:ref/fotky/:fid` | `200` JPEG | `404 pletarka-nenalezena \| reference-nenalezena \| priloha-nenalezena` |
| `GET /api/eshop/pletarky/:userId/penezenka` | `200` Peněženka | `404 ucet-nenalezen` |
| `POST /api/eshop/pletarky/:userId/penezenka/udaje` | `200` Peněženka | `400 neplatna-data \| ucet-neplatny`, `404 ucet-nenalezen \| pletarka-nenalezena`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/penezenka/vyuctovani` | `200` Peněženka | `400 neplatna-data`, `404 ucet-nenalezen \| pletarka-nenalezena`, `413`, `415` |
| `POST /api/eshop/pletarky/:userId/penezenka/:id/nesouhlas` | `200` Peněženka | `400 neplatna-data`, `404 ucet-nenalezen \| odmena-nenalezena`, `409 odmena-vyplacena`, `413`, `415` |
| `GET /api/eshop/pletarky/:userId/penezenka/:id/pdf` | `200` PDF | `404 ucet-nenalezen \| odmena-nenalezena` |

#### POST /api/eshop/pletarky

```json
{
  "externiId": "0b6f3a52-1c7e-4d0a-9f3b-8e2d6c4a1f90",
  "varianta": "novy",
  "ucet": { "email": "pletarka@example.cz", "jmeno": "Jana", "prijmeni": "Nováková", "telefon": "+420 777 000 111", "pwdhash": "$2b$10$…" },
  "profil": {
    "dovednosti": ["svetry", "ponozky"], "kapacita": "2-3", "region": "Vysočina", "zkusenost": "10 let",
    "oSobe": "…", "ico": null, "firmaAres": null, "vydejniMistoId": "1234", "vydejniMisto": "Z-BOX …"
  },
  "souhlas": { "text": "udělen 2026-12-07T10:00:00Z přes formulář na webu", "cas": "2026-12-07T10:00:00Z" },
  "zdrojUrl": "https://www.dilnavlnenka.cz/pro-pletarky",
  "ukazka": { "nazev": "svetr.jpg", "typ": "image/jpeg", "obsahBase64": "…" }
}
```

Přihlášená zákaznice (`"varianta": "ucet"`) místo objektu `ucet` posílá
`"userId": "<crm_contacts.id>", "telefon": "…", "emailOveren": true`.

- **`externiId`** (`^[A-Za-z0-9_-]{8,100}$`) vzniká v e-shopu jednou na
  vyplněný formulář a posílá se i při opakování. Opakování se stejným
  e-mailem (`novy`) nebo `userId` (`ucet`) vrátí `200` s týmž tělem jako
  napoprvé (i `novyUcet`) bez nového účtu, profilu a souboru; s jiným účtem
  `409 externi-id-obsazeno`. Platí v rámci e-shopu. Souběžná opakování řadí
  advisory zámek `52_005`, takže druhé dostane `200`, ne `409`.
- **Varianta `novy`**: účet vznikne nebo se povýší z hosta (objednávka bez
  registrace) stejně jako `POST /users`, jen se záložním hashem
  `password_backup = "PWDHASH:" + pwdhash` v téže transakci jako profil.
  `pwdhash` je bcrypt (`$2a$`, `$2b$` nebo `$2y$`, 60 znaků). E-mail, který už
  má registrovaný účet tohoto e-shopu (i bez hesla, i pletařka), dostane vždy
  `409 ucet-existuje` a účet se nezmění; odpověď tak neprozradí, že adresa
  patří pletařce. Potvrzení adresy zůstane prázdné do `/overeno`.
- **Varianta `ucet`**: `userId` musí být registrovaný a aktivní účet tohoto
  e-shopu, jinak `404 ucet-nenalezen`. Účet, který už má profil nebo záznam
  vyřazené pletařky, `409 uz-pletarka`. Neprázdný `telefon` přepíše telefon
  účtu e-shopu (`crm_contact_shops.phone`, nikdy `crm_contacts`),
  `emailOveren: true` zapíše potvrzení adresy hned. Heslo se nemění.
- **Profil**: `dovednosti` jsou kódy `svetry`, `cardigany`, `cepice`,
  `ponozky`, `saly`, `amigurumi`, `detske` (aspoň jeden, bez opakování),
  `kapacita` je `1`, `2-3` nebo `4+` (číselníky `DOVEDNOSTI` a `KAPACITY`
  v `src/pletarky.js`, kopie `src/content/formulare.ts` e-shopu; neznámý kód
  `400`). Prázdná nebo chybějící `kapacita` projde a uloží se prázdná: web se
  na ni ptát nemusí. Nepovinné `region` (100 znaků), `zkusenost` (100),
  `oSobe` (2000), `ico` (8 číslic s platným kontrolním součtem), `firmaAres`
  (200), `vydejniMistoId` (jen číslice, 12) a `vydejniMisto` (300) smí být
  `null` nebo chybět. Jméno a příjmení nejvýš 100 znaků, e-mail 254, telefon
  30 (číslice, mezery, `+ ( ) / -`, aspoň 9 číslic).
- **Souhlas**: `text` (nejvýš 2000 znaků) a `cas` (ISO) jsou povinné
  a ukládají se k profilu. `zdrojUrl` se přijme, ale neukládá.
- **Ukázka práce** (nepovinná): jeden obrázek JPEG, PNG nebo WebP do 5 MB,
  typ z těla i podle prvních bajtů. Uloží se beze změny jako příloha profilu
  (kategorie `ukazka`, jméno souboru s náhodnou částí) a otevře ji jen
  obsluha s právem Pletařky. Celé tělo nejvýš 8 MB.
- Nový profil je hned ve stavu `spolupracuje`, lhůta smazání je registrace
  + 2 roky. Prodlouží ji až souhlas s podmínkami spolupráce a zakázky po něm.
- `novyUcet` je `true`, když tahle registrace účet v e-shopu založila nebo
  povýšila z hosta (i pro kontakt, který už v CRM byl, třeba jako zákazník
  Toneráčku); u varianty `ucet` `false`.

| Stav | Tělo |
|---|---|
| `201` nový profil, `200` opakování (`externiId`) | `{ "id", "userId", "novyUcet", "stav": "spolupracuje", "adresa": "/crm/pletarky/<id>" }` |
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatná data registrace pletařky: profil.dovednosti, ucet.telefon“), nebo tělo není platný JSON |
| `401` | `{ "error": "Unauthorized" }` bez platného klíče, před čtením těla |
| `404` | `nepodporovano` (e-shop bez výrobních kroků), `ucet-nenalezen` (varianta `ucet`) |
| `409` | `ucet-existuje`, `uz-pletarka`, `externi-id-obsazeno` |
| `413` | `prilis-velke`: tělo nad 8 MB (před čtením těla) nebo ukázka nad 5 MB |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` (před čtením těla) nebo ukázka jiného typu |
| `500` | `chyba-serveru`; zopakovat se stejným `externiId` |

#### GET /api/eshop/pletarky/seznam

`200 { "pletarky": [{ "email": "<malými písmeny>", "sleva": true }] }`.
Profily s aktivním registrovaným účtem e-shopu, bez záznamů po odvolání
souhlasu. `sleva` = stav `spolupracuje` a lhůta smazání ještě neprošla.
Potvrzení e-mailu tu není, to kontroluje e-shop u sebe.

#### POST /api/eshop/pletarky/:userId/overeno

Tělo `{}`. Zapíše potvrzení adresy pletařky (jen poprvé, další volání nic
nemění) a vrátí `200 { "ok": true }`.

#### GET /api/eshop/pletarky/:userId

```json
{
  "id": "…", "stav": "spolupracuje", "emailOveren": true,
  "registrovana": "2026-12-07T10:00:00.000Z", "smazatPo": "2028-12-07",
  "profil": {
    "dovednosti": ["svetry"], "kapacita": "2-3", "region": "", "zkusenost": "", "oSobe": "",
    "ico": "", "firmaAres": "", "vydejniMistoId": "", "vydejniMisto": ""
  },
  "pocty": { "cekaNaOdpoved": 0, "rozpracovane": 0, "kVyrizeni": 0 },
  "podminky": {
    "verze": "2027-01-04", "potvrzeno": "2027-01-06T10:00:00.000Z",
    "prohlaseni": true, "prohlaseniDo": "2028-01-06", "bezIco": true, "platceDph": false
  }
}
```

`stav` je `spolupracuje` nebo `nespolupracuje` (vyřazená pletařka profil
vidí). Prázdná nepovinná pole jsou `""`. `pocty` jsou zakázky k upletení
(stejný výpočet jako detail pletařky v CRM): `cekaNaOdpoved` = oslovení
čekající na odpověď (`odeslano`) u poptávky, která není hotová ani zrušená
a nemá vybranou pletařku; `rozpracovane` = vybrané zakázky, jejichž poptávka
není hotová ani zrušená; `kVyrizeni` = u kolika zakázek má pletařka co udělat.
Jsou to zakázky, na které má odpovědět a nečeká na odpověď Dílny
(`lzeOdpovedet`, `odpoved: null`, `cekaNaDilnu: false`), zakázky s novou
odpovědí na dotaz (`noveOdpovedi` větší než 0) a vybrané zakázky, ve kterých je
na tahu ona (`krok` `souhlas`, `platnost`, `termin`, `doplnit` nebo `poslat`).
Každá se počítá jednou. Číslo sedí se seznamem zakázek, zúžené položky se
nepočítají.

`podminky` je její poslední souhlas s podmínkami spolupráce. Objekt je v profilu
i v detailu zakázky vždycky, bez souhlasu s hodnotami `null` a `false`:

- `verze` je odsouhlasené znění (`YYYY-MM-DD`), `potvrzeno` kdy ho odsouhlasila
  (ISO). Které znění zrovna platí, ví jen e-shop: podle toho pozná, jestli má
  odsouhlasit nové.
- `prohlaseni`: dala u něj i prohlášení pletařky bez IČO. `prohlaseniDo` je den,
  do kdy platí to poslední (rok), i z dřívějšího souhlasu.
- `bezIco`: v profilu nemá IČO, prohlášení tedy potřebuje. `platceDph`: je
  plátce DPH a svoje ceny píše bez DPH, zapisuje to obsluha.

#### PATCH /api/eshop/pletarky/:userId

Tělo `{ "profil": { … } }` s libovolnou podmnožinou polí profilu a stejnou
kontrolou jako registrace (`dovednosti` aspoň jedna, `kapacita` z číselníku
nebo prázdná, `null` = prázdné nepovinné pole). Jiné klíče (stav, lhůta,
poznámka, ukázky) se ignorují, ty mění jen obsluha. Odpověď `200` jako
`GET`; vadné pole `400 neplatna-data` a nic se neuloží.

#### POST /api/eshop/pletarky/:userId/podminky

Souhlas s podmínkami spolupráce z účtu pletařky:

```json
{ "verze": "2027-01-04", "podminky": true, "vlastnictvi": true, "prohlaseni": true }
```

- `verze` je znění, které měla před sebou (`YYYY-MM-DD`, ne z budoucnosti).
  `podminky` (souhlasí) a `vlastnictvi` (příze zůstává naše) musí být `true`,
  `prohlaseni` také, když pletařka nemá IČO. Řetězec `"true"` nestačí.
- Každý souhlas je nový záznam se jménem, e-mailem a IČO z té chvíle, dřívější
  se nemění. Opakovat jde kdykoli a platí poslední, i se starším zněním.
- Lhůta smazání profilu se posune na 2 roky ode dneška. Vybraným zakázkám,
  které čekaly jen na souhlas, odejde po odpovědi závazné potvrzení.
- `200 { "podminky": { … } }` je stejný objekt jako v profilu. Kopii souhlasu
  pletařce posílá e-shop.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatný souhlas: verze, prohlaseni“), nebo tělo není platný JSON |
| `404` | `pletarka-nenalezena` |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

#### POST /api/eshop/pletarky/:userId/odvolat

Odvolání souhlasu („Zrušit registraci pletařky“), tělo `{}` →
`200 { "ok": true, "archivovano": true }`. Zákaznický účet zůstává.

- `archivovano`: uložily se její smlouvy, nabídky nebo odmítnutí do archivu
  (`pletarky_archiv`)? `true` jen u pletařky, která odsouhlasila podmínky
  spolupráce a na nějakou poptávku odpověděla. Archiv drží její jméno, e-mail,
  IČO, cenu, termín a u smlouvy závazné potvrzení a průběh zakázky, ne text
  jejích zpráv ani fotky: smlouvy 10 let od konce roku, ve kterém zakázka
  skončila, nabídky a odmítnutí 5 let od konce roku, kdy je poslala, souhlasy
  s podmínkami stejně dlouho jako to poslední z nich. `false` = po registraci
  v archivu nezůstalo nic.

- Profil ve stavu `spolupracuje` zmizí i s ukázkami práce (soubory se smažou
  až po zápisu); pletařka se pak může z účtu registrovat znovu.
- Po stavu `nespolupracuje` zůstane záznam jen se stavem a lhůtou, bez
  osobních údajů profilu. Nová registrace téhož účtu pak skončí
  `409 uz-pletarka`, dokud záznam po lhůtě nesmaže obsluha.
- S rozpracovanou zakázkou (vybraná, poptávka není hotová ani zrušená)
  nebo s odměnou, kterou jsme jí ještě nezaplatili, `409 aktivni-zakazka`
  a nic se nesmaže. Profil půjde smazat, až bude poptávka hotová nebo
  zrušená a odměna vyplacená. Stejně to skončí, když jí zrovna odchází
  závazné potvrzení nebo k jejímu dokladu ještě nevzniklo PDF.
- V obou případech zmizí práce uložené v účtu i s fotkami, ukázky práce,
  text jejích dotazů i zpráv k odpovědím, souhlasy s podmínkami, zprávy
  k zakázkám, štítky s přízí a údaje k výplatě. Odměny a doklady k nim
  zůstanou, v Peněžence je účet uvidí dál. Dotaz zodpovězený před závazným potvrzením
  zůstane v archivu, protože je součástí toho potvrzení. Společné
  upřesnění, které vzniklo z odpovědi na její dotaz, zůstane ostatním: její
  údaje v něm nejsou. K otevřeným poptávkám, na které byla oslovená, se do
  historie zapíše, že její oslovení už neplatí, a kde měla nabídku nebo dotaz
  bez odpovědi, dostane obsluha push. Totéž u poptávky, i uzavřené, od které má
  u sebe naši přízi: řekne to historie i push. Jméno pletařky v nich není.

Proč takhle:

- **`POST …/odvolat`, ne `DELETE`**: e-shop posílá `Content-Type:
  application/json` u každého volání a Fastify 5 u `DELETE` s JSON typem
  a prázdným tělem vrátí `400`.
- **`200 { "ok": true }`, ne `204`**: e-shop na úspěch volá `res.json()`,
  které na prázdné odpovědi spadne. Totéž platí pro `/overeno`.

#### Zakázky pletařky: `…/:userId/poptavky`

Zakázky k upletení pro administraci pletařky v e-shopu
(`src/pletarky-zakazky.js`). Zakázka je oslovení pletařky poptávkou
(tabulka `poptavky_pletarky`), `:rid` je jeho id.

- **Přístup:** všechno vidí jen pletařka ve stavu `spolupracuje`
  s potvrzenou adresou (`emailOveren`). Ve stavu `nespolupracuje` nebo bez
  potvrzené adresy vidí jen rozpracovanou vybranou zakázku
  (`stavRozeslani: "vybrana"`, poptávka není hotová ani zrušená), ať ji
  dokončí. Bez ní seznam vrátí `404 zakazky-nedostupne` a ostatní cesty
  `404 zakazka-nenalezena`.
- `:rid` i `:aid` se hledají jen mezi zakázkami `:userId` v e-shopu klíče.
  Cizí, neexistující i nečíselné id vrátí `404`, ať se nedá zjistit, že
  existuje. Oslovení, jehož e-mail neodešel, pletařka nevidí.
- **Nikdy** v odpovědích nejsou údaje zákazníka (jméno, e-mail, telefon,
  firma, IČO, adresa), název poptávky, poznámka obsluhy, historie ani ceny
  zboží. Poznámka zákazníka a údaje zadání jsou čištěné stejně jako v e-mailu:
  e-maily, telefony, údaje zákazníka a částky s měnou nahradí „…“.
- **Co pletařka napsala sama v účtu** (zpráva k odpovědi, dotaz), dostane
  v původním znění: e-shop to předvyplní do formuláře a posílá zpátky. Co za
  ni zapsala obsluha (`zapsalaDilna: true`), je čištěné jako zadání.
- O jiných pletařkách se nedozví nic: jejich dotazy v odpovědích nejsou
  a společné upřesnění neříká, že se ptal někdo jiný.

`stavRozeslani` je stav oslovení:

| Hodnota | Význam |
|---|---|
| `odeslano` | čeká na odpověď pletařky |
| `nabidla` | nabídla cenu za práci a termín |
| `odmitla` | zakázku nechce |
| `vybrana` | vybrali jsme ji; závazná je zakázka až se závazným potvrzením (`jeZavazna`) |
| `nevybrana` | zakázku dostala jiná pletařka |
| `zrusena` | poptávka už není aktuální: zrušená, hotová bez vybrané pletařky, pletařka přešla na Nespolupracuje, nebo jsme zakázku od ní převzali a zadáme ji jinde |

`stavZakazky` (jen u vybrané, jinak `null`) podle stavu poptávky: `ceka`,
`objednano`, `prize-odeslana`, `upleteno`, `hotovo`, `zruseno`.

#### GET /api/eshop/pletarky/:userId/poptavky

`200 { "zakazky": [ … ] }`, od nejnovější. Položka:

```json
{
  "id": 17, "cislo": "POP26-0007", "coUplest": "Svetr s copánky", "stavRozeslani": "nabidla",
  "termin": "do Vánoc", "stavZakazky": null, "rozhodnuto": false, "lzeOdpovedet": true,
  "odeslano": "2026-12-07T09:00:00.000Z", "noveOdpovedi": 0, "cekaNaDilnu": false,
  "odpoved": {
    "zajem": true, "cena": 1800, "termin": "2026-12-20", "zprava": "", "kdy": "2026-12-07T10:00:00.000Z", "zapsalaDilna": false
  },
  "krok": null, "nabidkaPlatiDo": "2027-01-06", "jeZavazna": false
}
```

- `termin` je termín zákazníka ze zadání (text), `odpoved.termin` termín
  pletařky (`YYYY-MM-DD`). `odpoved` je `null`, dokud neodpověděla.
  `odpoved.cena` je cena za práci v celých korunách (číslo bez měny),
  u nezájmu `null`. `odpoved.zapsalaDilna: true` = odpověď za ni zapsala
  obsluha (třeba z e-mailu).
- `noveOdpovedi`: kolik odpovědí na její dotazy a společných upřesnění si
  ještě nezobrazila (`…/otazky/videno`). `cekaNaDilnu`: aspoň jeden její
  dotaz čeká na odpověď.
- `rozhodnuto`: obsluha vybrala pletařku (ji nebo jinou), nebo je poptávka
  hotová či zrušená. `lzeOdpovedet`: odpověď jde zapsat nebo změnit.
- `nabidkaPlatiDo`: poslední den, kdy její nabídka platí (30 dnů od odpovědi,
  nebo jak se domluvila). Jen u `nabidla` a u vybrané, dokud nemá závazné
  potvrzení a neplete, jinak `null`.
- `jeZavazna`: dostala závazné potvrzení, z rezervace je smlouva. Jeho obsah
  je v detailu (`zavazna`).
- `krok` říká, kde vybraná zakázka je a kdo je na řadě. U ostatních je `null`:

| `krok` | Kdy |
|---|---|
| `termin` | její termín uběhl, nebo po zaplacení nezbývá na přízi a pletení dost dnů |
| `souhlas` | nemá odsouhlasené podmínky, nebo bez IČO platné prohlášení |
| `platnost` | nabídka vypršela |
| `rezervace` | čeká se, až zákazník zaplatí |
| `ceka-potvrzeni` | zákazník zaplatil, závazné potvrzení ještě neodešlo |
| `zavazna` | závazné potvrzení má, příze teprve přijde |
| `plete` | příze je u ní nebo na cestě |
| `doplnit` | ke kusu má něco doplnit (`doplnit` v detailu) |
| `kontrola` | kus má hotový, čeká na odpověď Dílny |
| `schvaleno` | kus je v pořádku, číslo zásilky ještě nemá |
| `poslat` | číslo zásilky je, kus má předat dopravci |
| `na-ceste`, `doruceno`, `hotovo` | kus jede k zákazníkovi, zákazník ho převzal, zakázka je hotová |
| `zruseno` | poptávka je zrušená, nebo zakázku se závazným potvrzením už nemá (`zrusena`) |

- **Po rozhodnutí bez výběru** (`nevybrana`, `zrusena`, a také `odeslano`,
  `nabidla` a `odmitla`, když obsluha vybrala jinou nebo je poptávka
  uzavřená) nese položka jen číslo, druh a výsledek:
  `{ "id", "cislo", "coUplest", "stavRozeslani", "rozhodnuto": true, "krok": null, "nabidkaPlatiDo": null, "jeZavazna": false }`.
- **Zrušená se závazným potvrzením** je zúžená taky, ale má
  `"krok": "zruseno"`, `"jeZavazna": true` a navíc `"lzeOdpovedet": false`.
  Podle něj ji e-shop pozná: pletařce řekne, jak se vyrovnáme (`odmena`
  a `vratitPrizi` v detailu).
- Žádný stav není konečný. Když obsluha poptávku vrátí do práce, může zrušenou
  oslovit znovu se **stejným id** oslovení. Položka pak má `stavRozeslani:
  "odeslano"`, `rozhodnuto: false`, `lzeOdpovedet: true` a `odpoved: null`
  (dřívější odpověď se nuluje). Když vrátí výběr, je z `vybrana` a z `nevybrana`
  zase `nabidla`, `odmitla` nebo `odeslano` i s odpovědí, a zrušenou zakázku
  může téže pletařce vrátit. Administrace si proto id oslovení nemá pamatovat
  jako uzavřené.

#### GET /api/eshop/pletarky/:userId/poptavky/:rid

Položka jako v seznamu a navíc:

```json
{
  "zadani": {
    "cislo": "POP26-0007", "coUplest": "Svetr s copánky", "velikost": "M", "prize": "merino",
    "termin": "do Vánoc", "poznamka": "…", "zbozi": [{ "nazev": "Merino 50 g", "pocet": 6 }]
  },
  "predlohy": [{ "id": 41, "nazev": "predloha-1.jpg", "typ": "image/jpeg" }],
  "predlohaPoVyberu": false, "predlohaZvlast": false, "lzeSePtat": true,
  "reference": null, "lzeReference": false,
  "podminky": { "verze": "2027-01-04", "potvrzeno": "2027-01-06T10:00:00.000Z", "prohlaseni": false, "prohlaseniDo": null, "bezIco": false, "platceDph": false },
  "lzeProdlouzit": false,
  "zavazna": {
    "kdy": "2027-01-12T08:30:00.000Z", "cena": 1800, "termin": "2027-02-15", "terminPosunuty": false, "terminDomluveny": false,
    "prize": "Merino 50 g × 6", "prizeDo": "2027-01-22", "verze": "2027-01-04"
  },
  "odmenaStav": null,
  "prizePrijata": "2027-01-21", "upleteno": null, "doplnit": "",
  "fotky": [{ "id": "2c7e9a1b4d5f4a6e8b3c0d1e2f3a4b5c", "druh": "kus" }], "stitekPovinny": true,
  "zasilka": null, "splatnost": null, "lzePrize": true, "lzeUpleteno": true,
  "otazky": [{
    "id": "4f1c9f6a0d5b4c7e8a2b3c4d5e6f7a8b", "text": "Jak dlouhý má být rukáv?", "polozena": "2026-12-07T11:00:00.000Z",
    "vlastni": true, "zapsalaDilna": false, "odpoved": "Do zápěstí.", "odpovezeno": "2026-12-07T12:30:00.000Z", "nova": true
  }]
}
```

- `zadani` má stejný bílý seznam jako e-mail se zadáním, chybějící údaj je
  `""`.
- `predlohy` jsou předlohy, které smí stáhnout (jen obrázky JPEG, PNG
  a WebP; PDF ani jiné typy nikdy). Vybraná pletařka vždy, u poptávky
  odeslané s `predlohaPletarkam` i každá oslovená, dokud není rozhodnuto.
  Jinak `[]`.
- `predlohaPoVyberu: true`: poptávka předlohu má, pletařka ji ale dostane až
  po výběru. `predlohaZvlast: true`: předlohu dostat smí, některá část ale
  není obrázek, který jde vydat (třeba PDF), a pošle ji obchod zvlášť.
- `otazky` jsou její dotazy a společná upřesnění podle času položení.
  `odpoved` a `odpovezeno` jsou `null`, dokud dotaz čeká. `nova` = odpověď,
  kterou si ještě nezobrazila.
  - `vlastni: true` je její dotaz. `zapsalaDilna: true` = poslala ho e-mailem
    a zapsala ho obsluha.
  - `vlastni: false` je **společné upřesnění**: odpověď, kterou obsluha dala
    všem. `text` je dotaz ve znění pro ostatní a `polozena` je čas odpovědi.
    Dotaz, ze kterého upřesnění vzniklo, má ta, která se ptala, v seznamu
    jen jednou, jako vlastní.
  - Upřesnění starší než její oslovení dostala už v e-mailu se zadáním:
    v seznamu je, `nova` není. Nové není ani na zakázce, kterou odmítla.
- `lzeSePtat`: dotaz jde poslat (`POST …/otazky`). Platí i pro vybranou, dokud
  poptávka není hotová nebo zrušená, a pro tu, která odmítla. Limit počtu
  dotazů v něm není.
- `reference` je id práce, kterou si z téhle zakázky uložila (`…/reference`
  níž), nebo `null`. `lzeReference: true` = uložit si ji mezi práce může:
  zakázka je její a upletená (`stavZakazky` `upleteno` nebo `hotovo`), práce
  z ní ještě není a pletařka spolupracuje s potvrzenou adresou. Jiné než
  `null` a `false` jsou jen u vybrané. V seznamu zakázek tahle pole nejsou.
- `podminky` je stejný objekt jako v profilu, `lzeProdlouzit` říká, že jde
  poslat `POST …/prodlouzit`: nabídka má platnost (`nabidkaPlatiDo`) a její
  termín je dnes nebo později.
- `zavazna` je závazné potvrzení, `null` = žádné nemá. `cena` a `termin` platí
  teď: `terminPosunuty: true`, když příze dorazila později než `prizeDo`
  a termín se o ty dny posunul, `terminDomluveny: true`, když jsme se na jiném
  domluvili po potvrzení. Domluvený termín se už neposouvá, změna jen ceny posun
  nezruší. `kdy` je čas potvrzení (ISO), `prize` text s řádky oddělenými `\n`,
  `prizeDo` den, do kdy příze dorazí (`null`, když už před potvrzením odešla),
  `verze` znění podmínek, kterým se zakázka řídí.
- `odmenaStav` říká, jestli už o odměně za zakázku někdo rozhodl: `null` = ještě
  ne, `schvalena` (doklad je vystavený, peníze odejdou do splatnosti),
  `zaplacena`, nebo `neni` (rozhodli jsme, že za ni odměna není). Jakmile není
  `null`, nesmí e-shop u zakázky slibovat, že odměnu teprve pošleme nebo že se
  na ní domluvíme, ani podle `odmena` u zrušené (níž): kolik to je a kdy, má
  Peněženka. Má ho každý detail. Jiné než `null` je jen u vybrané a u zrušené se
  závazným potvrzením, zrušený doklad ho vrátí na `null`.
- `prizePrijata` je den, kdy příze dorazila, `upleteno` čas, kdy kus dokončila
  (ISO), `doplnit` text od Dílny, co má ke kusu doplnit (`""`, když nic).
  `splatnost` je den, do kdy dostane odměnu: 14 dnů od převzetí zákazníkem,
  nejpozději 30 dnů od předání dopravci.
- `fotky` jsou fotky hotového kusu (`druh: "kus"`) a přišitého štítku na výrobek
  (`"stitek"`) v pořadí přidání, `id` je `:fid`. Jen u vybrané, jinak `[]`.
  `stitekPovinny: true` = k Mám upleteno je potřeba i fotka štítku, protože jsme
  ho slíbili přibalit k přízi (závazné potvrzení s `prizeDo`). U zakázky bez
  potvrzení, nebo když příze odešla už před ním, potřeba není.
- `lzePrize`: jde zapsat příchod příze. `lzeUpleteno`: jde přidat a smazat fotky
  a oznámit, že je upleteno. Obojí jen u vybrané, která má závazné potvrzení,
  nebo má přízi už na cestě (poptávka Příze odeslaná; u zakázky rozjeté před
  zavedením potvrzení stačí platný štítek s přízí nebo číslo balíku objednávky,
  který jde přímo k ní), i když mezitím přestala spolupracovat. Po Mám upleteno
  jsou `false`, a když obsluha kus vrátí k doplnění, zase `true` a `upleteno`
  je `null`.
- `zasilka` je zásilka, ve které kus jede k zákazníkovi: `{ "cislo", "predano",
  "doruceno" }`, časy ISO nebo `null`. `null` = kus k zákazníkovi ještě nesmí,
  nebo číslo zásilky nemá. Číslo balíku s přízí to není nikdy. Jméno zákazníka,
  jeho výdejní místo ani podací štítek v odpovědích nejsou, štítek chodí
  pletařce e-mailem.
- Zúžená položka (po rozhodnutí bez výběru) zůstane zúžená, bez `zadani`,
  předloh, dotazů, obou polí o práci i toho, co se týká kusu (příze, fotky,
  zásilka, `lzePrize`, `lzeUpleteno`). Navíc proti
  seznamu má jen `podminky`, `lzeProdlouzit: false`, `zavazna` a `odmenaStav`. Zrušená se
  závazným potvrzením k tomu nese, jak jsme skončili, stejně jako v e-mailu:
  - `duvodZruseni`: `vymena` (zakázku zadáme jinde), nebo `zruseni` (zrušila se
    celá poptávka);
  - `odmena`: `cela`, `cast` (podle hotové části kusu), `dohoda`, nebo `null`,
    když jsme od smlouvy odstoupili pro prodlení a odměnu podmínky neslibují;
  - `vratitPrizi`: má poslat zpátky přízi a rozpracovaný kus. Až je máme, `false`.

#### GET /api/eshop/pletarky/:userId/poptavky/:rid/prilohy/:aid

Soubor předlohy stejně jako v příloze e-mailu: obrázek přeuložený bez
metadat, jméno `predloha-<n>.<ext>`. Hlavičky `Content-Type` (`image/jpeg`,
`image/png` nebo `image/webp`), `Content-Length`, `Content-Disposition`
(`inline` s jménem), `X-Content-Type-Options: nosniff` a `Cache-Control:
private, max-age=3600`. Jen za podmínek z detailu (`predlohy`), u poptávky,
která není zrušená, a pro přílohu, která je předlohou té poptávky. Jinak
`404 priloha-nenalezena` (cizí `:rid` `404 zakazka-nenalezena`).

#### POST /api/eshop/pletarky/:userId/poptavky/:rid/odpoved

```json
{ "zajem": true, "cena": 1800, "termin": "2026-12-20", "zprava": "Zvládnu do 20. 12.", "podminky": "2027-01-04" }
```

- `zajem` (boolean) je povinný. Se zájmem je povinná `cena` (cena za práci,
  celé koruny 1 až 100 000, číslo nebo řetězec číslic) a `termin`
  (`YYYY-MM-DD`, ne v minulosti a nejvýš 12 měsíců dopředu, pražské datum).
  Bez zájmu se `cena`, `termin` ani `podminky` nečtou. `zprava` je nepovinná,
  nejvýš 2000 znaků. Celé tělo nejvýš 64 KB.
- `podminky` (nepovinné) je znění podmínek spolupráce, se kterým nabídku posílá
  (`YYYY-MM-DD`), a k nabídce se uloží. Musí to být to, které odsouhlasila
  naposled, bez IČO i s platným prohlášením, jinak `409 podminky` a nic se
  neuloží. Bez něj se souhlas neověřuje: posílá ho jen e-shop, který podmínky má.
- Odpověď jde změnit (i ze zájmu na nezájem), dokud obsluha nikoho
  nevybrala. Stejná odpověď podruhé nic nezmění, dokud nabídka platí (30 dnů
  od odpovědi); potom jí jen znovu prodlouží platnost.
- `200` vrátí zakázku jako `GET …/:rid`. Obsluha dostane push (jen číslo
  poptávky) a odpověď se zapíše do historie poptávky.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatná odpověď: cena, termin“), nebo tělo není platný JSON |
| `404` | `pletarka-nenalezena`, `zakazka-nenalezena` |
| `409` | `zakazka-uzavrena`: pletařka už je vybraná (ona nebo jiná), poptávka je hotová nebo zrušená, oslovení je uzavřené, nebo pletařka mezitím přestala spolupracovat; `podminky`: tohle znění neodsouhlasila, nebo jí bez IČO chybí platné prohlášení |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

#### POST /api/eshop/pletarky/:userId/poptavky/:rid/prodlouzit

„Nabídka platí dál“, tělo `{}`. Platnost nabídky (`nabidkaPlatiDo`) je potom
ode dneška 30 dnů, delší domluvená se nezkrátí. Cena, termín ani den odpovědi se
nemění. Jde za podmínek `lzeProdlouzit`, i u vybrané, dokud nemá závazné
potvrzení: když čekalo jen na tohle, po odpovědi odejde.

`200` vrátí zakázku jako `GET …/:rid`. Prodloužení se zapíše do historie
poptávky, podruhé tentýž den už ne.

| Stav | `kod` |
|---|---|
| `404` | `pletarka-nenalezena`, `zakazka-nenalezena` |
| `409` | `zakazka-uzavrena`: nabídku nemá, je rozhodnuto bez ní, zakázka už má závazné potvrzení, nebo je poptávka hotová či zrušená; `termin-uplynul`: termín z nabídky už uběhl, je potřeba nová nabídka, u vybrané se domluvit |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

#### POST /api/eshop/pletarky/:userId/poptavky/:rid/otazky

Dotaz pletařky k zakázce. Obsluha dostane push (jen číslo poptávky) a odpoví
na kartě Pletařky v detailu poptávky: jen jí, nebo všem osloveným, které se
ještě rozhodují. Odpověď přijde e-mailem a je v detailu zakázky.

```json
{ "externiId": "3f2b8c1e-5d7a-4e0b-9c41-7a6d2f8e1b90", "text": "Jak dlouhý má být rukáv?" }
```

- `text` je povinný, nejvýš 2000 znaků (konce řádků se sjednotí, mezery na
  krajích oříznou). Celé tělo nejvýš 64 KB.
- **`externiId`** (`^[A-Za-z0-9_-]{8,100}$`) vzniká v e-shopu jednou na dotaz
  a patří k jeho přesnému textu. Opakování téhož vrátí `200` a nic
  nezdvojí, i když se zakázka mezitím rozhodla (pak je v těle zúžená
  položka). Jiný text pod stejným `externiId` je `409 externi-id-obsazeno`:
  po změně textu je potřeba nové. Platí v rámci zakázky.
- `201` i `200` vrátí zakázku jako `GET …/:rid`.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatný dotaz: text, externiId“), nebo tělo není platný JSON |
| `404` | `pletarka-nenalezena`, `zakazka-nenalezena` |
| `409` | `zakazka-uzavrena`: ptát se už nejde (`lzeSePtat: false`); `mnoho-otazek`: na odpověď čeká už 5 dotazů k té zakázce; `externi-id-obsazeno` |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

#### POST /api/eshop/pletarky/:userId/poptavky/:rid/otazky/videno

Pletařka si odpovědi zobrazila: `{ "do": "2026-12-07T12:30:00.000Z" }`, kde
`do` je nejnovější `odpovezeno` ze zobrazeného detailu (ISO 8601 s časovým
pásmem). Odpovědi do toho času včetně přestanou být nové. Čas se jen posouvá
dopředu a nejvýš na teď, takže opožděné volání nic nepokazí a odpověď, která
přišla po načtení stránky, zůstane nová. Slouží jen štítku v účtu pletařky,
One SEIL ho nikde neukazuje.

Jde u každé plné zakázky, i hotové. `200 { "ok": true }`; neplatný čas
`400 neplatna-data`, cizí nebo zúžená zakázka `404 zakazka-nenalezena`.

#### POST /api/eshop/pletarky/:userId/poptavky/:rid/prize

Příze dorazila (`src/pletarky-kus.js`): `{ "dne": "2027-01-21" }`.

- `dne` je den (`YYYY-MM-DD`) od závazného potvrzení po dnešek, pražské datum.
  Bez potvrzení, nebo když příze odešla už před ním (`prizeDo` je `null`),
  platí od výběru pletařky. `null` zapsaný den zruší.
- O kolik dnů příze dorazila později než `prizeDo`, o tolik se posune termín
  (`zavazna.termin`, `terminPosunuty`), i po změně jen ceny. Termín domluvený
  po potvrzení zůstane.
- Poptávka Objednaná přejde na Příze odeslaná. Zrušený zápis ji nevrátí.
- Jde za podmínek `lzePrize`. `200` vrátí zakázku jako `GET …/:rid`. Zápis je
  v historii poptávky, týž den podruhé nic nezmění.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatná data zakázky: dne“), nebo tělo není platný JSON |
| `404` | `pletarka-nenalezena`, `zakazka-nenalezena` |
| `409` | `zakazka-uzavrena`: vybraná není, závazné potvrzení ještě nemá, kus už je upletený, nebo smí k zákazníkovi |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

#### Fotky hotového kusu: `…/poptavky/:rid/fotky`

Fotky, které k zakázce posílá vybraná pletařka, než oznámí, že má upleteno.
Vidí je jen ona a obsluha na kartě poptávky. Když zakázku dostane jiná, starou
sadu nová nevidí a té původní se přestane vydávat.

**`POST …/fotky`** přidá jednu fotku: `{ "druh": "kus", "obsahBase64": "…" }`.

- `druh` je `kus` (hotový kus) nebo `stitek` (přišitý štítek). Nejvýš 6 fotek
  kusu a 2 štítku, další `409 fotky-plno`.
- JPEG, PNG nebo WebP podle prvních bajtů, nejvýš 5 MB po dekódování a 50 Mpx,
  celé tělo nejvýš 8 MB. Uloží se jako nový JPEG bez metadat (tedy i bez polohy)
  stejně jako fotka práce níž, odpověď může trvat i desítky sekund.
- Táž fotka téhož druhu podruhé nepřibude, `200`, i když je mezitím plno nebo
  je kus upletený. U kusu i u štítku zároveň být smí.
- Jde za podmínek `lzeUpleteno`. `201` i `200` vrátí zakázku jako `GET …/:rid`.

**`POST …/fotky/:fid/smazat`**, tělo `{}`, smaže fotku i se souborem a vrátí
zakázku. Jde za podmínek `lzeUpleteno`, podruhé `404 nenalezeno`.

**`GET …/fotky/:fid`** pošle uloženou fotku, s `?velikost=nahled` zmenšenou,
se stejnými hlavičkami jako fotka práce. Jen dokud je zakázka její
(`stavRozeslani: "vybrana"`), jinak `404`.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatná data zakázky: druh, obsahBase64“), nebo tělo není platný JSON |
| `404` | `pletarka-nenalezena`, `zakazka-nenalezena`; `nenalezeno`: fotka u zakázky není, nebo chybí její soubor |
| `409` | `zakazka-uzavrena`: vybraná není, závazné potvrzení ještě nemá, kus už je upletený, nebo smí k zákazníkovi; `fotky-plno` |
| `413` | `prilis-velke`: tělo nad 8 MB, u smazání nad 64 KB (před čtením těla), nebo fotka nad 5 MB po dekódování |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json`; `obrazek-nejde`: obsah není JPEG, PNG ani WebP, nejde přečíst, nebo má přes 50 Mpx |
| `503` | `obrazky-nedostupne`: fotky teď nejde zpracovat, zkusit později |

#### POST /api/eshop/pletarky/:userId/poptavky/:rid/upleteno

Mám upleteno, tělo `{}`. Potřebuje aspoň jednu fotku kusu, a když je
`stitekPovinny: true`, i jednu štítku. Obsluze přijde upozornění, ať fotky
zkontroluje. Potom kus vrátí k doplnění (`krok` `doplnit`, pletařka dostane
e-mail), nebo ho pošle zákazníkovi a pletařka dostane e-mailem číslo zásilky.

`200` vrátí zakázku jako `GET …/:rid`. Oznámení je v historii poptávky, druhé
klepnutí nic nezmění.

| Stav | `kod` |
|---|---|
| `404` | `pletarka-nenalezena`, `zakazka-nenalezena` |
| `409` | `zakazka-uzavrena`: vybraná není, závazné potvrzení ještě nemá, nebo kus smí k zákazníkovi i bez oznámení; `fotky-chybi`: chybí fotka kusu nebo štítku |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

#### Práce pletařky: `…/:userId/reference`

Fotky a popis toho, co pletařka upletla, uložené v jejím účtu
(`src/pletarky-reference.js`, tabulka `pletarky_reference`). Vidí je jen ona
a obsluha u pletařky a při výběru, komu zakázku dát. E-shop je nesmí ukázat
nikomu jinému, ani zákazníkovi v nabídce.

```json
{
  "reference": [{
    "id": "4f1c9f6a0d5b4c7e8a2b3c4d5e6f7a8b", "nazev": "Dětský svetr s kruhovým sedlem", "druh": "detske",
    "rok": 2026, "popis": "Merino, velikost 98.", "fotky": ["9b2e7d1c4a5f4e0b8c3d2a1f0e9d8c7b"]
  }],
  "lzeMenit": true
}
```

- Práce jsou od nejnovější. `id` práce je `:ref`, `fotky` jsou `:fid` v pořadí
  přidání. Nevyplněný `rok` je `null`, prázdný `popis` je `""`. Práce bez fotky
  je v pořádku.
- **Kdo co smí**: číst a mazat každá pletařka s profilem, i vyřazená. Přidávat
  a měnit jen ta, která spolupracuje a má potvrzenou adresu (`lzeMenit`),
  jinak `409 reference-zamcene`. Počet prací v `lzeMenit` není.
- `:ref` a `:fid` cizí pletařky nebo jiného tvaru než 32 malých hex znaků jsou
  `404`.
- Se smazáním profilu (`/odvolat`, nebo obsluha) zmizí práce i s fotkami,
  samotné vyřazení nemaže nic.

**`POST …/reference`** založí práci:

```json
{
  "externiId": "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f", "nazev": "Dětský svetr s kruhovým sedlem",
  "druh": "detske", "rok": 2026, "popis": "Merino, velikost 98.", "zakazka": 17
}
```

- `nazev` je povinný, jeden řádek, nejvýš 120 znaků. `druh` je kód `svetry`,
  `cardigany`, `cepice`, `ponozky`, `saly`, `amigurumi`, `detske` nebo `jine`
  (`DRUHY_PRACE`, kopie ve `src/content/formulare.ts` e-shopu). `rok` je celé
  číslo (ne text) od 1950 do letoška podle pražského času, nebo `null`.
  `popis` smí mít víc řádků, nejvýš 1000 znaků, nebo je `""`. Všechna pole
  musí přijít.
- `zakazka` je nepovinná: `:rid` její vybrané zakázky, která je upletená
  (`lzeReference: true`). Jinak `404 zakazka-nenalezena`. Z jedné zakázky je
  nejvýš jedna práce, další `409 zakazka-ma-referenci`. Vazba se zapisuje jen
  při založení. Když zakázka později zmizí, práce zůstane.
- **`externiId`** (`^[A-Za-z0-9_-]{8,100}$`) vzniká v e-shopu jednou na
  vyplněný formulář, platí v rámci pletařky a v odpovědích není. Opakování
  vrátí `200` s uloženou prací, i když je mezitím plno nebo pletařka
  nespolupracuje. Přijde-li s ním jiný text, práce se přepíše tím, co přišlo
  (bere se jako úprava, takže jen s `lzeMenit`), vazba na zakázku se nemění.
- Nejvýš 20 prací, další `409 reference-plno`. Smazáním se místo uvolní.

**`PATCH …/reference/:ref`** přepíše `nazev`, `druh`, `rok` a `popis`, posílají
se vždy všechny. Fotky ani zakázku nemění.

**`POST …/reference/:ref/smazat`** a **`POST …/reference/:ref/fotky/:fid/smazat`**
mají tělo `{}` (`POST`, ne `DELETE`, ze stejného důvodu jako `/odvolat`).
Smazané jsou napořád i se soubory, podruhé `404`.

**`POST …/reference/:ref/fotky`** přidá jednu fotku: `{ "obsahBase64": "…" }`.

- JPEG, PNG nebo WebP podle prvních bajtů, nejvýš 5 MB po dekódování a 50 Mpx.
  Uloží se vždycky jako nový JPEG bez metadat (tedy i bez polohy), otočený
  podle EXIF, s delší stranou nejvýš 2400 px a průhledným místem bílým. Když
  převod nejde, neuloží se nic. Převod běží po jednom, odpověď může trvat
  i desítky sekund.
- Táž fotka u téže práce podruhé nepřibude, `200`. Nejvýš 6 fotek, další
  `409 fotky-plno`.
- `201` i `200` vrátí celou práci, nová fotka je v `fotky` poslední.

**`GET …/reference/:ref/fotky/:fid`** pošle uloženou fotku
(`Content-Type: image/jpeg`, ostatní hlavičky jako u předlohy, jméno
`fotka.jpg`). S `?velikost=nahled` zmenšenou na delší stranu nejvýš 720 px;
když náhled nejde udělat, pošle se celá. Chybějící soubor je
`404 priloha-nenalezena`.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatná data práce: nazev, rok“), nebo tělo není platný JSON |
| `404` | `pletarka-nenalezena`; `reference-nenalezena`; `priloha-nenalezena`; `zakazka-nenalezena`: zakázka není její, není vybraná, nebo ještě není upletená |
| `409` | `reference-zamcene`, `zakazka-ma-referenci`, `reference-plno`, `fotky-plno` |
| `413` | `prilis-velke`: tělo nad limitem routy (před čtením těla), nebo fotka nad 5 MB po dekódování |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json`; `obrazek-nejde`: obsah není JPEG, PNG ani WebP, nejde přečíst, nebo má přes 50 Mpx |
| `503` | `obrazky-nedostupne`: fotky teď nejde zpracovat, zkusit později |

Když neprojde víc věcí naráz, platí první z tohohle pořadí: limit těla,
`Content-Type` a platný JSON; pletařka a práce (`404`); vadná pole, velikost
a typ fotky (`400`, `413`, `415`); opakování (`200`); `reference-zamcene`;
zakázka (`zakazka-nenalezena`, `zakazka-ma-referenci`); počet
(`reference-plno`, `fotky-plno`); převod fotky (`obrazek-nejde`,
`obrazky-nedostupne`).

#### Peněženka: `…/:userId/penezenka`

Co pletařka plete, kolik a kdy dostane, co už přišlo a kam peníze poslat
(`src/pletarky-penezenka.js`, tabulky `pletarky_odmeny`
a `pletarky_vyplatni_udaje`).

- `:userId` je registrovaný a aktivní účet tohoto e-shopu, jinak
  `404 ucet-nenalezen`. Odměny patří k účtu: vidí je i pletařka, která
  registraci zrušila nebo s námi přestala spolupracovat. Z jiného e-shopu ani
  k jinému účtu tu nic není.
- Všechny odpovědi mají `Cache-Control: no-store`, soubor PDF `private, no-store`.
- Číslo účtu odchází jen jako konec s bankou (`5399/0800`). Celé číslo, IBAN,
  údaje zákazníka, kdo odměnu schválil ani důvod psaný pro obsluhu v odpovědi
  nikdy nejsou.
- Dny jsou `YYYY-MM-DD` v pražském čase, částky čísla v Kč, i s haléři.

**`GET …/penezenka`**

```json
{
  "profil": true,
  "udaje": {
    "jmeno": "Jana Vymyšlená", "ulice": "Dlouhá 12", "mesto": "Jihlava", "psc": "58601", "narozeni": "1958-03-12",
    "ucetKonec": "5399/0800", "ico": "", "platceDph": false, "vyuctovani": null, "vyuctovaniZneni": null,
    "doklad": "doklad", "chybi": []
  },
  "fakturaKam": "info@example.cz",
  "rozpracovano": [],
  "kVyplate": [{
    "id": "4f1c9f6a0d5b4c7e8a2b3c4d5e6f7a8b", "rid": 41, "zakazka": "POP27-0012", "nazev": "Čepice",
    "castka": 800, "kVyplate": 800, "stav": "platba", "splatnost": "2027-04-01", "fakturaDo": null, "vyplaceno": null,
    "cislo": "OD27-0001", "ucetKonec": "5399/0800", "pdf": true, "nesouhlas": false
  }],
  "vyplaceno": [{ "rok": 2027, "soucet": 1600, "polozky": [ … ] }]
}
```

- `profil`: má registraci pletařky. Bez ní je `udaje` `null`, `rozpracovano`
  prázdné a zbydou odměny, které už vznikly. Účet, který pletařkou nikdy nebyl,
  má `profil: false` a tři prázdné seznamy, ne chybu.
- `udaje` jsou údaje k výplatě. Nevyplněný text je `""`, `narozeni`
  a `ucetKonec` `null`. `ico` a `platceDph` jsou z profilu a mění se jinde.
  - `doklad` je druh, který by dostala teď: `doklad` (Doklad o odměně, bez
    IČO), `vyuctovani` (vystavíme ho za ni, s IČO a jejím souhlasem), nebo
    `faktura` (vlastní, bez souhlasu a každý plátce DPH).
  - `chybi` je, co k němu ještě potřebujeme: `jmeno`, `adresa`, `narozeni`,
    `ucet`. Prázdné = nic.
  - `vyuctovani` je den souhlasu s vyúčtováním a `vyuctovaniZneni` datum znění,
    se kterým souhlasila. Bez platného souhlasu jsou obě `null`.
- `fakturaKam` je adresa pro vlastní faktury: E-mail pro faktury z nastavení
  e-shopu, jinak jeho adresa pro odpovědi. `null` = e-shop nemá ani jednu.
- `rozpracovano`: zakázky se závazným potvrzením, na kterých pracuje, než kus
  předá dopravci. Rezervace tu nejsou. `kVyplate`: odměny, na které má nárok
  a ještě nepřišly, i před schválením, podle `splatnosti`, bez dne na konci.
  `vyplaceno`: po letech podle dne platby, nejnovější první, `soucet` je to, co
  přišlo na účet (`kVyplate`).
- Každá zakázka je nejvýš v jednom seznamu. Za co odměna není (`neni`) a co se
  zrušilo, tu není vůbec.

Položka má ve všech seznamech stejná pole, co není známé, je `null`:

| Pole | Co to je |
|---|---|
| `id` | odměna, pro `…/:id/pdf` a `…/:id/nesouhlas`. Má ho jen schválená |
| `rid` | zakázka pro `…/poptavky/:rid`, jen když ji pletařka v účtu otevře |
| `zakazka`, `nazev` | číslo zakázky a co upletla |
| `castka`, `kVyplate` | odměna bez DPH a kolik přijde na účet. Obojí `null`, dokud se na částce teprve domluvíme (`domluva`) |
| `stav` | viz níž |
| `splatnost` | do kdy odměna přijde |
| `fakturaDo` | do kdy má poslat vlastní fakturu, jen než ji máme |
| `vyplaceno` | den, kdy peníze odešly |
| `cislo` | číslo dokladu |
| `ucetKonec` | účet z dokladu; dokud doklad není, ten z údajů |
| `pdf` | doklad jde stáhnout |
| `nesouhlas` | napsala, že v dokladu něco nesedí, a ještě jsme to nevyřídili |

`stav`, platí první řádek, který sedí:

| `stav` | Kdy |
|---|---|
| `vyplacena` | zaplaceno |
| `platba` | schválená, doklad je vystavený |
| `rozpracovana` | kus ještě nepředala |
| `domluva` | po zrušení nebo výměně se o části odměny teprve domluvíme |
| `udaje` | v `udaje.chybi` něco je |
| `faktura` | čekáme na její fakturu |
| `schvaleni` | doklad teprve připravíme |

Schválená odměna (`platba`, `vyplacena`) má částky, `splatnost`, `cislo`
i `ucetKonec` ze svého dokladu, ne z dnešních údajů. Když se u stavu `platba`
liší `ucetKonec` položky od `udaje.ucetKonec`, změnila si pletařka účet až po
vystavení dokladu: peníze na něj neodejdou, dokud to s ní nevyřídíme.

**Zápisy** (`POST`, tělo do 64 KB) vracejí celou Peněženku stejně jako `GET`.
E-mail ani upozornění obsluze na odpověď nečekají.

**`POST …/penezenka/udaje`** uloží údaje k výplatě:

```json
{ "jmeno": "Jana Vymyšlená", "ulice": "Dlouhá 12", "mesto": "Jihlava", "psc": "586 01", "narozeni": "1958-03-12", "ucet": "19-2000145399/0800" }
```

- Pole, které v těle chybí, zůstane uložené. Beze změny účtu se `ucet` neposílá:
  e-shop zná jen jeho konec.
- Po uložení musí být vyplněné všechno, co chce její `doklad`, jinak
  `400 neplatna-data` a neuloží se nic. S IČO se datum narození neukládá.
- `ucet` je české číslo účtu nebo český IBAN, i s mezerami
  ([pravidla](#české-číslo-účtu)). Jinak `400 ucet-neplatny`.
- Když se vyplněný účet změní na jiný, pletařka dostane e-mail „Změnilo se číslo
  účtu pro výplatu“. Týž účet podruhé ani první vyplnění nic neposílá.
- Bez registrace pletařky `404 pletarka-nenalezena`.

**`POST …/penezenka/vyuctovani`** `{ "souhlas": true, "zneni": "2026-12-28" }`:
souhlas, ať vyúčtování vystavujeme za ni. `zneni` je datum znění, které měla před
sebou; které právě platí, hlídá e-shop. `{ "souhlas": false }` ho zruší. Platí
pro další doklady, vystavené se nemění. Bez IČO a u plátce DPH
`400 neplatna-data`, bez registrace `404 pletarka-nenalezena`.

**`POST …/penezenka/:id/nesouhlas`** `{ "text": "Adresa je stará." }`: v dokladu
něco nesedí. 1 až 1000 znaků, smí mít víc řádků. Jen doklad od nás, který ještě
není zaplacený: zaplacený je `409 odmena-vyplacena`, vlastní faktura
`404 odmena-nenalezena`. Nový text přepíše starý a obsluha dostane upozornění,
stejný text podruhé ne. Text samotný Peněženka nevrací.

**`GET …/penezenka/:id/pdf`** pošle doklad (`Content-Type: application/pdf`,
`Content-Disposition: inline` se jménem `Doklad-o-odmene-OD27-0001.pdf` nebo
`Vyuctovani-2027-012-003.pdf`). Cizí, zrušený, bez PDF a vlastní faktura jsou
`404 odmena-nenalezena`, jde to poznat předem z `pdf`.

| Stav | `kod` |
|---|---|
| `400` | `neplatna-data`: `error` vyjmenuje vadná pole („Neplatná data Peněženky: psc, ucet“), nebo tělo není platný JSON; `ucet-neplatny` |
| `404` | `ucet-nenalezen`; `pletarka-nenalezena`: zápis chce registraci pletařky; `odmena-nenalezena` |
| `409` | `odmena-vyplacena` |
| `413` | `prilis-velke`: tělo nad 64 KB (před čtením těla) |
| `415` | `nepodporovany-typ`: jiný `Content-Type` než `application/json` |

##### České číslo účtu

Pravidla jsou v `src/cislo-uctu.js`, web e-shopu má svoji kopii a obě mají
v testu stejné příklady. Kdyby se rozešly, platí One SEIL: peníze odcházejí
podle něj. Bere se předčíslí (nepovinné, nejvýš 6 číslic), číslo (2 až 10
číslic) a kód banky (4 číslice), nebo český IBAN, obojí i s mezerami. Překlep
a prohozené číslice kontrola pozná, špatný kód banky ne. Konec účtu se proto
všude ukazuje i s bankou, ať si chyby všimne člověk.

| Vstup | Výsledek |
|---|---|
| `19-2000145399/0800`, ` 19 - 2000145399 / 0800 `, `000019-2000145399/0800`, `CZ65 0800 0000 1920 0014 5399` | `19-2000145399/0800`, IBAN `CZ6508000000192000145399`, konec `5399/0800` |
| `2000145399/0800` | `2000145399/0800`, IBAN `CZ7908000000002000145399`, konec `5399/0800` |
| `19-2000145398/0800` (překlep), `19-2000154399/0800` (prohozené číslice), `2000000003/2010`, `0/0800`, `19-2000145399/800`, `CZ66 0800 0000 1920 0014 5399`, `DE89 3704 0044 0532 0130 00`, `20001453990800`, prázdné | `400 ucet-neplatny`, prázdné `400 neplatna-data` |

#### Opačným směrem: pozvánka k heslu

Obsluha v CRM → Pletařky → detail (`src/pletarky-pozvanka.js`) žádá e-shop
o pozvánku k nastavení hesla, hlavně pro pletařky převedené z Airtable
a založené obsluhou, které heslo nemají:
`POST {shops.url}/api/auth/pozvanka`, tělo `{ "email": "<adresa účtu>" }`,
hlavička `x-webhook-secret` s tajemstvím e-shopu (`shops.webhook_secret`,
totéž jako u podání balíku). One SEIL čeká nejvýš 15 s a přesměrování
nesleduje (hlavička s tajemstvím by odešla jinam). Token, e-mail
a nastavení hesla vyřídí e-shop, adresa v odpovědi nikdy není. Bez adresy
nebo tajemství e-shopu One SEIL nic neposílá.

| Stav | Tělo | Hláška v One SEIL |
|---|---|---|
| `200` | `{ "ok": true }` | pozvánka odešla |
| `401` | `{ "error", "kod": "spatne-tajemstvi" }` | tajemství v One SEIL a v e-shopu se liší |
| `404` | `{ "error", "kod": "nenalezeno" }` | e-shop nenašel registrovaný aktivní účet s profilem pletařky; `404` bez kódu = e-shop pozvánky neumí |
| `409` | `{ "error", "kod": "ma-heslo" }` | heslo už má, ať použije Zapomenuté heslo |
| `429` | `{ "error", "kod": "limit" }` | limit pozvánek e-shopu |
| `502` | `{ "error", "kod": "email-neodesel" \| "seil-nedostupny" }` | e-mail neodešel (dřívější odkazy už neplatí), nebo e-shop si účet v One SEIL neověřil; obojí zkusit za chvíli znovu |
| `503` | `{ "error", "kod": "bez-tajemstvi" }` | e-shop nemá `WEBHOOK_SECRET`; jiné `5xx` a výpadek = zkusit později |

Před voláním si One SEIL zapíše čas odeslání (druhý klik do minuty nic
nepošle) a při neúspěchu ho vrátí. Do logu jde jen id pletařky a HTTP stav.

---

## Katalog a sklad e-shopu (`/api/eshop`, migrace 070 a 071)

Vlastní plugin `src/routes/eshop-obchod-api.js`, ne rozšíření `eshop-api.js`:
kód, přes který jdou Toneráček a Dílna, se nemění. Klíč stejný jako u ostatních
`/api/eshop` volání (`Authorization: Bearer <klíč e-shopu>`), ověřuje ho první
hook pluginu; bez klíče, se špatným nebo zrušeným klíčem `401 { "error": "Unauthorized" }`.
Klíč Toneráčku (`TONERACEK_API_KEY`) tu neplatí.

Chyby mají tvar `{ "error": "<text>", "kod": "<kód>", …detail }`. E-shop bez
aktivního katalogu (řádek `shop_katalog` s `aktivni`) dostane `404 { "kod":
"nepodporovano" }` – Toneráček a Dílna dnes. Zaseknutý zámek nebo dlouhý dotaz
vrací `503 { "kod": "zaneprazdneno" }` (zkusit znovu).

Dostupnost, pokladna s rezervací a změna platby jsou popsané níže, za fotkami.

### GET /api/eshop/katalog

Zveřejněný katalog e-shopu: jen produkty se `zverejneno` a cenou, v kolekci,
která je zveřejněná (nebo bez kolekce). Verze i data jsou z jednoho snímku
databáze (REPEATABLE READ), takže ETag nikdy neoznačí stará data novou verzí.

```json
{
  "verze": 14,
  "vygenerovano": "2026-12-10T18:00:00.000Z",
  "kolekce": [{ "slug": "nature", "nazev": "Nature", "popis": "…", "poradi": 1 }],
  "produkty": [{
    "sku": "OS-AKA", "slug": "aka", "nazev": "Aka", "kolekce": "nature",
    "kratkyPopis": "5 nožů · …", "popis": "prostý text s odstavci",
    "cena": 12990, "mena": "CZK", "dph": 21, "maxKusu": 3, "maxKusuObjednavky": 5,
    "vestSkladem": true, "poradi": 1,
    "parametry": [{ "nazev": "Tvrdost HRC", "hodnota": "60±2" }],
    "obsah": [{ "nazev": "Gyuto", "delkaCm": 21, "pocet": 1 }],
    "fotky": [{ "id": 5, "druh": "sada", "popisek": "Sada Aka", "sirka": 2400, "vyska": 1600,
      "soubory": [{ "nazev": "<32hex>-400.webp", "sirka": 400, "vyska": 267, "typ": "image/webp", "bajtu": 18234 }] }]
  }]
}
```

- `cena` v celých Kč s DPH; `kolekce` je slug, nebo `null`.
- `popis` je prostý text (odstavce oddělené prázdným řádkem), ne HTML.
- `vestSkladem`: SKU má vazbu na skladovou kartu; dostupnost v katalogu není
  (verze se nemá měnit s každým prodejem).
- Pořadí: kolekce podle `poradi`, v ní produkty podle `poradi`; bez kolekce na konci.
- **Cache:** `ETag: "k<shop_id>-<verze>"`, `Cache-Control: private, no-cache`.
  Se shodným `If-None-Match` (i seznam a slabá podoba `W/`) `304` bez těla.
  Web se ptá každých 5 minut s `If-None-Match` a jednou za hodinu bez něj.

### GET /api/eshop/katalog/fotky/:nazev

Jeden soubor fotky z `fotky[].soubory[].nazev` katalogu (`<32hex>-<šířka>.webp`
nebo `.jpg`). Web si ho stáhne na svůj server a zákazníkům ho nabízí ze své
domény přes Cloudflare: One SEIL zůstane pro veřejnost zavřený a fotky
vydrží i jeho výpadek.

- Vydá se jen soubor, který patří ke **zveřejněnému** produktu e-shopu
  s klíčem v zapnutém katalogu. Jinak `404 { "kod": "nenalezeno" }`, stejně
  jako pro neplatné jméno: fotky konceptů a cizích e-shopů nejdou poznat.
  Stejná fotka u dvou produktů má stejné jméno (jména jsou podle obsahu),
  takže soubor zveřejněného produktu se vydá, i když ho má i koncept.
- Odpověď: `Content-Type` `image/webp` nebo `image/jpeg`, `Content-Length`,
  `X-Content-Type-Options: nosniff`, `ETag: "<nazev>"` a
  `Cache-Control: private, max-age=31536000, immutable`: obsah pod jménem se
  nikdy nezmění, web ho stáhne jednou. Se shodným `If-None-Match` `304`.
- Nejvýš 4 soubory se posílají naráz, další požadavek dostane
  `503 { "kod": "zaneprazdneno" }` s `Retry-After: 5`.
- Fotky bez EXIF a GPS, v sRGB, s otočením podle fotoaparátu; velikosti WebP
  400, 800 a 1600 px a JPEG 1200 px na šířku (menší fotka se nezvětšuje).

Chyby sklad a pokladny mají tvar `{ "error": "<text>", "kod": "<kód>", …detail }`.
Logika je v `src/obchod-objednavka.js`. Starý `POST /api/eshop/orders` (Dílna)
zůstává beze změny; INSERT objednávky má stejné sloupce (hlídá test).

### GET /api/eshop/sklad[?sku=A,B]

Dostupnost zboží s vazbou na skladovou kartu (u multipacku nejmenší
⌊volné / počet⌋ přes vazby). Jen e-shop se skladem v režimu Souběh nebo
Ostrý, jinak `404 nepodporovano`. Nejvýš 200 SKU, `Cache-Control: private,
no-store`; web se ptá nejvýš jednou za minutu.

```json
{ "rezim": "ostry", "cas": "2026-12-10T12:00:00.000Z",
  "polozky": [{ "sku": "OS-AKA", "dostupne": 7 }] }
```

### POST /api/eshop/objednavky

Pokladna: objednávka s cenami ověřenými proti katalogu, rezervací skladu a
klíčem opakování, celé v jedné transakci. Jen s **aktivním katalogem**
(jinak `404 nepodporovano`); „Zastavit prodej“ v Obchod → Nastavení vrací
`503 prodej-zastaven`. `Content-Type: application/json`, jinak `415`.

```json
{
  "idempotencyKey": "c0ffee-1234-abcd",
  "paymentMethod": "card",
  "status": "Čeká na platbu",
  "customer": { "email": "…", "firstName": "…", "lastName": "…", "phone": "…",
                "address": "…", "city": "…", "zip": "…" },
  "shipping": { "method": "Zásilkovna", "pickupPointId": "123", "pickupPointName": "…" },
  "items": [
    { "sku": "OS-AKA", "quantity": 1, "price": 4990, "name": "Aka" },
    { "sku": "DOPRAVA", "quantity": 1, "price": 79, "name": "Zásilkovna" }
  ],
  "totalPrice": 5069,
  "marketing": { … }
}
```

- `idempotencyKey` 8–100 znaků `[A-Za-z0-9_-]`. Stejný klíč se stejným
  obsahem (položky, platba, doprava, výdejní místo, e-mail, součet) vrátí
  tutéž objednávku s `"opakovani": true`; s jiným obsahem
  `409 klic-pouzit`. Odmítnutá objednávka klíč nespotřebuje.
- `paymentMethod` `card` | `transfer` | `cod`. Karta musí mít `status`
  `Čeká na platbu`, ostatní žádný nebo `Přijata`.
- Ceny v celých Kč s DPH. Cena zboží se musí přesně rovnat katalogu, jinak
  `409 cena-zmenena { polozky: [{ sku, cena }] }` (web ceny obnoví a ukáže
  zákazníkovi). `totalPrice` = Σ cena × kusy, jinak `409 soucet-nesedi
  { ocekavano }`.
- Pomocné řádky s množstvím 1: právě jedna `DOPRAVA` (0 až mantinel),
  `DOBIRKA` jen u dobírky (0 až mantinel), `SLEVA-REG` ≤ 0 a nejvýš
  procento ze zboží; jinak `400 pomocny-radek { sku, duvod }`. `PRACE` nejde.
- Další chyby: `400 neplatna-data { pole }`, `400 neznama-polozka { sku }`,
  `400 duplicitni-polozka`, `409 nezverejneno { sku }` (koncept nebo skrytá
  kolekce), `409 prilis-kusu { sku, max }`, `409 prilis-kusu-objednavky
  { max }`, `409 nedostatek { chybi: [{ sku, dostupne, pozadovano }] }` (jen
  ostrý sklad), `409 bez-skladu { sku }` (ostrý sklad, zboží bez vazby),
  `503 identita`, `503 rada-chybi` (bez aktivní řady čísel objednávek
  objednávka nevznikne, ani s „poslední + 1“).

Odpověď `200`:

```json
{ "orderId": "…", "orderNumber": "26120042", "invoiceNumber": "",
  "drzetDo": "2026-12-10T14:00:00.000Z", "platitDo": "2026-12-10T13:00:00.000Z",
  "opakovani": false }
```

`drzetDo` je konec držení kusů (karta: `lhuta_karty_min`, výchozí 120
minut), `platitDo` o hodinu dřív: na tuto dobu web otevírá relaci Stripe.
Bez skladu jsou obě `null`. CRM, zálohovka u převodu a push běží po commitu;
když se nedokončí, doběhnou při opakování se stejným klíčem nebo v tiku
dorovnání.

### POST /api/eshop/objednavky/:id/rezervace

Držení kusů nezaplacené karty. Před každou novou relací Stripe tělo `{}`:
držení se prodlouží o lhůtu karty, nejdéle `max_drzeni_karty_h` (výchozí
24 h) od vzniku objednávky. Zbývá-li méně než 90 minut, `409
drzeni-vycerpano` a objednávku je potřeba založit znovu. Z webhooku po
zaplacení `{ "platbaPrijata": true }`: kusy se podrží (i uvolněné lhůtou),
a když už zboží není, vznikne problém `zaplaceno-bez-zbozi` místo chyby.

Odpověď `{ "ok": true, "drzetDo", "platitDo", "rezervace": [{ "sku",
"mnozstvi", "stav" }] }`. Chyby: `404 nenalezeno`, `409 objednavka-uzavrena`,
`409 jina-platba`, `409 bez-skladu`, `409 nedostatek`,
`409 objednavka-se-zaklada`. Jen se skladem v režimu Souběh nebo Ostrý.

### POST /api/eshop/objednavky/:id/platba

Nezaplacená karta (`Čeká na platbu` nebo `Platba se nezdařila`) → převod
nebo dobírka: `{ "paymentMethod": "transfer" }` nebo `{ "paymentMethod":
"cod", "dobirkaKc": 49 }` (0 až mantinel dobírky). One SEIL sám přidá nebo
odebere řádek `DOBIRKA`, přepočte `total_price` ze součtu položek, nastaví
`Přijata` a srovná sklad (převod drží `lhuta_prevodu_dni` od vzniku,
dobírka do odeslání). U převodu vystaví zálohovku. Nahrazuje pro Osami
`PATCH /api/eshop/orders/:id/payment-method`, který přebírá součet z těla.

Odpověď `{ "ok": true, "totalPrice": 5118, "status": "Přijata",
"uzPrepnuto": false }`; opakování se stejnou platbou `"uzPrepnuto": true`.
Chyby: `400 neplatna-data`, `404 nenalezeno`, `409 mimo-pokladnu`
(objednávka nevznikla přes pokladnu), `409 objednavka-uzavrena`,
`409 nedostatek`.

## Sortiment Dílny a Toneráčku (`/api/eshop/sortiment`, migrace 075)

Katalogy Dílny a Toneráčku ve tvaru, který weby znají ze svého schématu
(„surové tabulky“, popis v [moduly.md](moduly.md)): záznam `{ id, pole }`
s ID ve tvaru `rec…` a poli podle klíčů schématu (vazba = pole ID, příloha =
pole objektů `{ url, filename, … }`). Prázdná pole se neposílají. Stejný plugin
a klíč jako katalog výš; `TONERACEK_API_KEY` tu neplatí, Toneráček má klíč
e-shopu.
E-shop bez řádku `sortiment_eshopu` nebo s vypnutým `api` dostane
`404 { "kod": "nepodporovano" }`.

### GET /api/eshop/sortiment[?tabulka=…][&sku=A,B[&bez_objednavky=…] | &id=rec…,rec…]

```json
{
  "verze": 12,
  "vygenerovano": "2026-12-10T21:00:00.000Z",
  "schema": "dilna",
  "zdroj": "one-seil",
  "sklad": "one-seil",
  "skladRezim": "evidence",
  "skladOd": "2026-12-27",
  "tabulky": {
    "znacky": [],
    "varianty": [{ "id": "recAbCdEfGhIjKlMn", "pole": { "sku": "VH-LOFOTY7817", "produkt": ["rec…"], "skladem": 4 } }]
  }
}
```

- Bez filtru všechny tabulky schématu v jeho pořadí, i prázdné (Dílna:
  `znacky`, `materialy`, `kategorie`, `produkty`, `varianty`, `balicky`,
  `polozkyBalicku`; Toneráček: `produkty`, `multipacky`, `tiskarny`);
  s `tabulka=<klíč>` jen ta jedna. Záznamy v uloženém pořadí (`poradi`).
- `zdroj`: vždy `one-seil` (do 18. 12. 2026 i `airtable`).
- `sklad`: `one-seil`, když interní sklad (Dílna: `varianty.skladem`)
  počítá sklad One SEIL, tedy se skladem e-shopu v režimu Evidence, Souběh
  nebo Ostrý s datem „faktury od“; pak i `skladRezim` a `skladOd` (datum
  `YYYY-MM-DD`). Jinak `zaznamy`: pole je uložená hodnota. Výpočet
  v [moduly.md](moduly.md).
- `bez_objednavky=<ID objednávky>` (jen se `sku`): kusy skladu bez dané
  objednávky, tedy kolik bylo skladem před ní. Web Dílny z toho po
  zaplacení počítá kusy k objednání u dodavatele.
- **Výsek pro objednávku**: `sku=A,B` (velikost písmen a mezery okolo
  nerozhodují, záznamy všech tabulek s polem `sku`) nebo `id=rec…,rec…`,
  ne obojí, nejvýš 100 hodnot; lze spojit s `tabulka`. Nenalezené se
  vynechají.
- **Cache**: bez `sku`/`id` `ETag: "s<shop_id>-<verze>"` (s `tabulka`
  `"s<shop_id>-<verze>-<tabulka>"`; se `sklad: "one-seil"` navíc
  `-k<otisk kusů>`, takže prodej nebo pohyb skladu změní ETag i beze změny
  záznamů) a `Cache-Control: private, no-cache`;
  se shodným `If-None-Match` `304` bez těla. Výsek `Cache-Control: no-store`
  bez ETagu. Verze i data jsou z jednoho snímku (REPEATABLE READ).
- Chyby: `400 { "kod": "neplatna-data", "pole": "tabulka" | "sku" | "id" |
  "bez_objednavky" }` (neznámá tabulka, SKU mimo `A-Z0-9._-` nebo delší než
  40 znaků, ID jiného tvaru, prázdný nebo opakovaný parametr, víc než 100
  hodnot, `sku` spolu s `id`, `bez_objednavky` bez `sku` nebo mimo
  `A-Za-z0-9_-`).
- Velikost (lokální měření 10. 12. 2026, server odpověď nekomprimuje):
  Toneráček celý 4,7 MB (gzip 1,1 MB), ~0,1 s; Dílna 1,6 MB (gzip 0,24 MB),
  ~0,05 s; `304` ~2 ms; výsek 20 SKU ~5 ms.

---

## Veřejný formulář poptávky (`/api/formular`)

### POST /api/formular/:klic

Poptávka z formuláře na statické stránce bez vlastního serveru (Isvana na
`isvana.seil.cz`) rovnou z prohlížeče do Účetnictví → Poptávky → Přijaté
poptávky (`src/routes/formular.js`). E-shop se serverem používá
`POST /api/eshop/poptavky`.

Klíč, povolené domény a e-mail pro upozornění se nastavují v Nastavení →
Eshopy → detail → záložka **Poptávky**. Klíč je veřejný (stojí v `action`
formuláře), proto o přijetí rozhoduje i origin a limity. Formulář nezávisí
na tom, jestli je e-shop aktivní (Isvana je neaktivní e-shop před spuštěním).

Kontroly v tomhle pořadí, první čtyři dřív, než se čte tělo:

1. klíč existuje a formulář je zapnutý, jinak `404`;
2. hlavička `Origin` je přesně jedna z povolených domén (i se schématem;
   chybějící nebo `null` je cizí), jinak `403`;
3. `Content-Type: application/x-www-form-urlencoded`, jinak `415` (JSON by
   v prohlížeči spouštěl preflight, multipart se nepřijímá vůbec);
4. tělo nejvýš 64 KiB, jinak `413`;
5. past na roboty: neprázdné `_honey` nebo `web` vrátí úspěch a nic neuloží;
6. pole (níž), jinak `400` s `pole`;
7. nejvýš 5 poptávek z jedné IP adresy za hodinu a 200 z jednoho formuláře
   za pražský den, jinak `429`. IP je poslední položka `X-Forwarded-For`
   (přidává ji proxy Coolify, `docs/nasazeni.md`), `CF-Connecting-IP` se nečte.
   Limity drží proces v paměti, restart je vynuluje.

| Pole | Význam |
|---|---|
| `email` | povinné, platný e-mail |
| `souhlas` | povinné, jakákoli neprázdná hodnota (česká stránka posílá `ano`, anglická `yes`) |
| `jmeno`, `telefon`, `firma`, `ico`, `zprava` | nepovinné; bez jména je v názvu e-mail |
| `typ` | druh poptávky (skryté pole, třeba „Nezávazná poptávka“) |
| `jazyk` | `cs` nebo `en`; podle něj i jazyk chybových hlášek (bez něj `Accept-Language`) |
| `souhlas_text` | text souhlasu v jazyce stránky, uloží se s časem přijetí |
| `externi_id` | UUID na jeden vyplněný formulář (nejvýš 100 znaků `A–Z a–z 0–9 . _ : -`); opakované odeslání vrátí úspěch bez druhé poptávky |
| `_honey`, `web` | past na roboty, na stránce skrytá a prázdná |
| ostatní | bez `_` na začátku a s názvem z písmen, číslic, `_` a `-` (nejvýš 50 znaků) se uloží jako údaje poptávky, popisek z názvu pole: `model` → „Model“; `model` dá i název poptávky „{model}: {jméno}“ |

Každé pole je jeden řetězec (opakované pole bere první hodnotu). Odkud
poptávka přišla (`zdroj_url`), dosadí server z ověřeného originu, z těla ani
z `Referer` se to nečte. Stav, e-shop ani zdroj z těla nastavit nejde.

Po uložení (jen u nové poptávky, ne u opakování) bez čekání: push „Nová
poptávka – <e-shop>“ jako u API a e-mail s celou poptávkou na adresu
z nastavení. E-mail odchází jako firemní pošta (`MAIL_FROM`), Reply-To je
zákazník (odpověď z pošty jde rovnou jemu), předmět „Poptávka z webu
{e-shop}: {model nebo typ} ({jméno nebo e-mail})“ a u jiného jazyka než
češtiny „(EN)“; tlačítko vede na detail v One SEIL (`APP_URL`). Jestli e-mail
odešel, je vidět v historii poptávky.

Odpověď podle hlavičky `Accept`: s `application/json` JSON, jinak malá
stránka v češtině nebo angličtině (pro odeslání bez JavaScriptu) s odkazem
zpět a kontaktem info@seil.cz. Hlavička `Access-Control-Allow-Origin` jde
na každé odpovědi s povoleným originem, i na chybě, takže skript chybu přečte.
Text chyby je vždy obecný, nikdy vnitřní chyba serveru.

| Stav | Tělo (JSON) |
|---|---|
| `200` | `{ "ok": true }` (i past na roboty a opakování se stejným `externi_id`) |
| `400` | `{ "ok": false, "error", "pole": ["email", "souhlas"] }` |
| `403`, `404`, `413`, `415`, `429`, `500` | `{ "ok": false, "error" }` |

Skript na stránce:

```js
const res = await fetch(form.action, {
  method: 'POST',
  headers: { Accept: 'application/json' },        // Content-Type nastaví URLSearchParams sám
  body: new URLSearchParams(new FormData(form)),  // externi_id: crypto.randomUUID() na vyplněný formulář
});
const d = await res.json().catch(() => ({}));
if (d.ok === true) { /* poděkování */ }
else if (res.status === 400) { /* zvýraznit d.pole */ }
else if (res.status === 429) { /* příliš mnoho pokusů */ }
else { /* d.error + napište nám na info@seil.cz */ }
```

---

## Push API (`/api/push`)

Vyžaduje přihlášeného uživatele (session).

### GET /api/push/vapid-key
Vrátí VAPID public key pro registraci v prohlížeči.

```json
{ "publicKey": "BLZkYZPp-Bic..." }
```

### POST /api/push/subscribe
Registrace subscription (data z `pushManager.subscribe()`).

```json
{
  "endpoint": "https://fcm.googleapis.com/fcm/send/...",
  "keys": {
    "p256dh": "BBHo...",
    "auth": "tB3..."
  }
}
```

### POST /api/push/unsubscribe
```json
{ "endpoint": "https://fcm.googleapis.com/..." }
```

### POST /api/push/status
Ověření, zda je toto zařízení registrováno.
```json
{ "endpoint": "https://..." }
```
Response: `{ "subscribed": true }`

### POST /api/push/test
Zkušební notifikace na zařízení přihlášeného uživatele. Bez těla.

Response: `{ "odeslano": 1, "selhalo": 0, "duvod": "" }` – `duvod` je vyplněný jen
když neodešlo nic (chybí VAPID klíče, účet nemá registrované zařízení, push
službu odmítla). Jiné spouštěče notifikace jsou skutečná objednávka, nová
poptávka a upozornění k projektům, takže tudy se registrace ověří, aniž by se
na ně čekalo.

---

## Interní API (pro UI)

| Route | Popis |
|---|---|
| `GET /api/hledat?q=` | Našeptávač globálního hledání: `{ q, skupiny: [{ klic, nazev, odkazSeznam, polozky: [{ titulek, popis, url, stitek }] }] }`, 5 položek na skupinu, jen skupiny podle práv přihlášeného |
| `GET /api/banka/doklady` | Faktury a účtenky pro autocomplete párování; u faktur `balik: true`, když jde o zaplacenou zálohovku objednávky, které přiřazený pohyb pustí balík Zásilkovny po zaplacení (`balikPoPripojeniPohybu` v `src/balik-po-zaplaceni.js`) |
| `GET /api/banka/pohyby?doklad=<id>&q=` | Nezlikvidované pohyby ve směru dokladu pro okno Zlikvidovat bankou: `{ pohyby: [{ id, datum, amount, currency, counterparty_name, message, variable_symbol, ucet, vs_sedi, castka_sedi, vice_uctu }] }`, 404 neznámý doklad |
| `GET /api/cashflow` | Data cash flow pro grafy |
| `GET /api/accounting-chart` | Účetní osnova pro autocomplete |
| `POST /api/invoice-series/:id/next` | Generování čísla faktury |
| `GET /api/healthchecks/status` | Poslední výsledky healthchecků |
| `GET /api/ucetnictvi/prehled` | Finanční přehled: totéž co `/api/prehled/finance` a navíc `rok`, `banka` (příjmy a výdaje na účtech po krocích, pět největších) a `neuhrazeno`; 403 bez `ucetnictvi.prehled` |
| `GET /api/prehled/finance` | Domovská stránka, sekce Finance: `{ obdobi, predchozi, krok, kroky, zdroje: [{ id, druh, nazev, celkem, rada, predchozi, objednavky? }], upominky }`; 403 bez práv k účetnictví (samotné Přijaté poptávky nestačí) |
| `GET /api/prehled/monitoring?okno=` | Domovská stránka, Monitoring: `{ okno, stav, historie, aplikace: [{ nazev, ok, odezva, dostupnost, pruh }] }`; 403 bez `monitoring.vps` |
| `GET /api/latest` | VPS stats snapshot (JSON) |
| `GET /api/history` | VPS stats 72h historie (JSON) |
