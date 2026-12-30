# Databázové schéma

Systém používá **PostgreSQL 16** pro všechna živá data. Pro historické VPS metriky slouží **SQLite** (`data/history.sqlite`) – ta je read-only z aplikace, zapisuje do ní pouze collector běžící na hostu.

Migrace jsou číslovány (`migrations/001_initial_schema.sql` … `010_push_subscriptions.sql`) a spouštějí se automaticky při každém startu serveru přes `src/migrate.js`. Provedené migrace jsou evidovány v tabulce `schema_migrations`.

**Veřejné ID (`public_id`).** Každá tabulka se sloupcem `id` má od migrace 081 sloupec `public_id TEXT NOT NULL UNIQUE` = 32 malých hex znaků z `gen_random_uuid()` (bez pomlček). Do adres stránek patří místo pořadového `id`, které prozradí počet záznamů a jde uhodnout. Hodnotu dává jen výchozí hodnota v databázi, aplikace ji nezapisuje. Tabulky bez `id` (vazební, `session`, `schema_migrations`) ho nemají. Výjimka: `users.public_id` z migrace 024 má 12 znaků. Nová tabulka s `id` ho musí mít ve svém `CREATE TABLE`:

```sql
public_id TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '') UNIQUE
```

Hlídá to `test/public-id.test.js`. Na veřejné ID přešly Katalog (produkty, kolekce) a Správa sortimentu (vlastní routy) a detaily Účetnictví (faktury, účtenky, objednávky, nabídky, poptávky), CRM (firmy, kontakty, smlouvy, pletařky), Projekty (projekt, podprojekt, šablona pravidelné faktury), úkol v Práci, mzdový list v Lidech, skladová karta a doklad, nastavení e-shopu a příloha záznamu (`/doklady/priloha/`) přes společnou vrstvu `src/verejne-adresy.js`; doklad účtenky a přijaté faktury má adresu podle záznamu (`…/<veřejné ID>/soubor`), stará adresa podle jména souboru jen přesměruje; výjimka je Tým (`users.public_id`, 12 znaků). Rozpoznání v kódu: `jeVerejneId()` v `src/verejne-id.js`.

**Společná vrstva `src/verejne-adresy.js`.** Seznam `VEREJNE_ADRESY` říká, které adresy (vzor routy až po parametr s id, obvykle `:id`, u šablon `:sid`) nesou veřejné ID a ze které tabulky; je seřazený od nejdelšího prefixu, aby se `/projekty/podprojekty/…` nečetlo jako projekt a objednávka zboží `/ucetnictvi/vydane-objednavky/zbozi/…` (`nakupni_doklady`) jako práce (`hr_work_reports`). Dva háčky v `src/server.js`: před strážcem rozsahu se veřejné ID v `:id` přeloží na `id` (obsluhy, pravidla rozsahu i kontroly viditelnosti v modulech dál pracují s `id`, neznámé veřejné ID = 404); v `onSend` se přihlášenému GET/HEAD se starým `id`, na který obsluha odpověděla 200, změní na 302 na veřejnou adresu (rozhoduje hotová odpověď, takže cizí záznam zůstane 404 a omezený člověk z přesměrování veřejné ID nevyčte) a přepíše se přesměrování obsluhy i odkazy na tyto detaily v HTML a JSON (jeden dotaz na tabulku). Šablony proto skládají odkaz dál z `id` nebo cizího klíče. Adresa poskládaná v prohlížeči nebo poslaná e-mailem či pushem má staré `id` a vyřeší ji přesměrování. Další modul přejde přidáním řádku do `VEREJNE_ADRESY` a záznamu do `zaznamPodleVzoru` v `test/verejne-adresy.test.js`; test pro každou adresu ověří, že stará adresa přesměruje a veřejná otevře detail (chytí špatnou tabulku), a hlídá, že na stránkách nezůstal odkaz se starým `id`.

---

## Uživatelé a session

### `users`
Uživatelé systému.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `public_id` | TEXT UNIQUE | 12 hex znaků, v URL místo `id`; výchozí hodnota generuje databáze |
| `email` | TEXT UNIQUE | |
| `password_hash` | TEXT | bcryptjs, salt 10 |
| `first_name` | TEXT | |
| `last_name` | TEXT | |
| `is_admin` | BOOL | Přístup k admin sekcím |
| `is_active` | BOOL | Deaktivovaný účet se nemůže přihlásit |
| `photo` | TEXT | Název souboru v `data/media/` |
| `created_at` | TIMESTAMPTZ | |
| `title`, `phone`, `position`, `bio` | TEXT | HR údaje (migrace 012) |
| `address`, `city`, `zip`, `country` | TEXT | Adresa |
| `bank_account`, `bank_name`, `iban` | TEXT | Bankovní spojení |
| `jen_vybrane_eshopy` | BOOL NOT NULL DEFAULT FALSE | Vidí jen data e-shopů z `user_eshopy`, žádné záznamy bez e-shopu (migrace 078, `src/rozsah-eshopu.js`) |

### `user_eshopy`
Rozsah e-shopů člověka (migrace 078): které e-shopy vidí, když má
`users.jen_vybrane_eshopy`. Řádky se drží i bez vlajky, platí až s ní.

| Sloupec | Typ | Popis |
|---|---|---|
| `user_id` | INT → users | ON DELETE CASCADE (PK spolu s `shop_id`) |
| `shop_id` | INT → shops | ON DELETE CASCADE |
| `created_at` | TIMESTAMPTZ | |

### `user_naposledy`
Naposledy otevřené stránky člověka (migrace 091, `src/naposledy-otevrene.js`):
dlaždice rychlého přístupu na domovské stránce. Řádek na člověka a stránku,
nic se nepromazává (stránek je jen tolik, kolik má katalog). Práva se tu
neukládají, hlídají se při vykreslení.

| Sloupec | Typ | Popis |
|---|---|---|
| `user_id` | INT → users | ON DELETE CASCADE (PK spolu se `stranka`) |
| `stranka` | TEXT | Klíč stránky z katalogu přístupů nebo odkazu menu, např. `ucetnictvi.prijate-faktury` |
| `otevreno` | TIMESTAMPTZ | Poslední zobrazení |

### `user_access`
Přístupová matice – kdo vidí kterou sekci systému. Klíče definuje katalog
v `src/access.js`; chybějící řádek znamená „vidí“, kromě položek s `defaultDeny`
(Ekonomika lidí, Mzdy, Přijaté poptávky → Všechny systémy), ty bez záznamu neplatí.

| Sloupec | Typ | Popis |
|---|---|---|
| `user_id` | INT → users | ON DELETE CASCADE |
| `access_key` | TEXT | Např. `ucetnictvi.banka` (PK spolu s `user_id`) |
| `allowed` | BOOL | |
| `updated_at` | TIMESTAMPTZ | |

### `session`
PostgreSQL session store (connect-pg-simple). Spravuje se automaticky.

---

## Personální agenda

Přeneseno z Airtable základen, které se ruší. Kolem jednoho člověka se točí
tři toky a jejich rozdíl je jeho **osobní zůstatek**:
příjmy (vydané objednávky, dřív fakturační podklady) − výdaje (mzdy) − platby mimo mzdu.

### `hr_employments`
Zaměstnanecký poměr. Vlastní tabulka, ne sloupce na `users` – sazba i typ
úvazku se v čase mění a mzdový list se musí odkázat na to, co platilo tehdy.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `user_id` | INT → users | ON DELETE **RESTRICT** – mzdový list se archivuje 30 let |
| `kind` | TEXT | `hpp` \| `dpp` \| `dpc` \| `osvc` \| `jednatel` |
| `monthly_gross`, `hourly_rate` | NUMERIC | sjednaná hrubá / sazba |
| `started_on`, `ended_on` | DATE | |

### `hr_work_reports`
Vydaná objednávka (v UI do 11/2026 Fakturační podklad) – jedna služební cesta
nebo zakázka, ze které vznikla vydaná faktura. Zakládá a upravuje se v Účetnictví
→ Vydané objednávky.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | |
| `user_id` | INT → users | RESTRICT |
| `report_date` | DATE | |
| `breakdown` | TEXT | volný rozpad hodin a výdajů, **neparsuje se** |
| `total_amount` | NUMERIC(12,2) | k fakturaci |
| `status` | TEXT | `rozpracovano` \| `k_fakturaci` \| `odeslano` \| `fakturovano` \| `storno` |
| `invoice_id` | TEXT → accounting_invoices | vydaná faktura se odkazuje, nekopíruje |
| `invoice_number` | TEXT | zůstává i bez vazby, aby šlo spárovat později |
| `nabidka_id` | TEXT → nabidky, SET NULL | Vydaná nabídka zákazníkovi (Q), ze které práce vychází; předchozí krok řetězu (migrace 080) |
| `airtable_id` | TEXT | ID záznamu u řádků převzatých z Airtable 8/2026 (partial UNIQUE) |

`hr_work_report_projects` a `hr_work_report_locations` drží vícehodnotová
čísla zakázek a lokality. Nejsou to projekty SEIL, ale **zakázková čísla
odběratele**, proto vlastní tabulky a ne vazba na `projects`.

### `hr_payroll_runs`
Mzdový list za jeden měsíc. HPP i dohody v jedné tabulce – liší se vyplněná
pole, ne rytmus.

| Sloupec | Typ | Popis |
|---|---|---|
| `period` | DATE | vždy 1. den měsíce, ZA který mzda je |
| `hours`, `hourly_rate`, `earned` | NUMERIC | dohody |
| `gross`, `net` | NUMERIC | hrubá, čistá |
| `social`, `health` | NUMERIC | odvody **za zaměstnance i zaměstnavatele dohromady** |
| `tax`, `insolvency`, `garnishment`, `accident_insurance` | NUMERIC | srážky |
| `company_cost` | NUMERIC | **náklad zaměstnavatele → jde do hrubého zisku** |
| `paid_total` | NUMERIC GENERATED | **co odešlo z účtu → jde do osobního zůstatku** |

`company_cost` a `paid_total` **nejsou zaměnitelné** a u části měsíců se liší.
`company_cost` se ukládá tak, jak přišel z mzdové účtárny, a nedopočítává se.

Bez unikátního klíče na `(user_id, period)` – Airtable vede na některé měsíce
dva listy a sloučit je při importu by byla interpretace. UI takový měsíc označí.

### `hr_payroll_items`
Platby mimo mzdu. `kind` rozlišuje `zaloha` (pohledávka za zaměstnancem, účet
335 – **není náklad**) od `proplaceny_naklad` (náklad je). Špatné zařazení
posune hrubý zisk.

### `hr_documents`
Osobní a smluvní dokumenty. `category` je volný text – v Airtable byla
vyplněná u tří záznamů z deseti a odvozuje se z názvu.

---

## Úkoly a měření času

### `tasks`
Úkoly. `code` (`GUK-467`), self-link `parent_id`, vazba na `crm_companies`,
`projects` a podprojekt `project_item_id` (karta Úkoly na detailu podprojektu,
projekt a firma se berou z něj). Naměřený čas se **neukládá** – dopočítá se z `time_entries`,
aby se uložená kopie nerozešla první spuštěnou stopkou. Úkol s `parent_id` je
**To-Do** svého úkolu (dřív Podúkol): seznam Úkolů ho neukazuje, je na záložce
To-Do. `poznamky` (migrace 092) jsou obecné poznámky vedle popisu zadání.
Kdo který úkol vidí, neukládá tabulka: počítá ho `src/ukoly.js` z řešitele,
autora, To-Do a označení v chatu.

### `task_interakce`
Časová osa úkolu (migrace 092). `druh`: `poznamka` je ruční zápis, ostatní
(`stav`, `resitel`, `termin`, `priorita`, `upraveno`, `todo`) zapisuje aplikace
při změně a `text` je hotová věta („Stav: Nezačato → Pracuje se“), ať osa
ukazuje, co platilo v okamžiku změny. Zmizí s úkolem, autor po smazání účtu
zůstane jako NULL.

### `task_zpravy`, `task_zminky`
Chat úkolu na záložce Komunikace (migrace 092). Zmínka je řádek
(`zprava_id`, `user_id`) pro každého označeného, jednou na zprávu a člověka;
dává označenému přístup k úkolu. Zmínky zmizí se zprávou, zprávy s úkolem.

### `time_entries`
Měření času. `ended_at IS NULL` znamená **běžící stopky**; částečný unikátní
index `time_entries_running_idx` hlídá, že běží nejvýš jedny na člověka.
`duration_seconds` je generovaný sloupec.

---

## Přílohy

### `attachments`
Do migrace 022 uměl systém právě **jednu** přílohu na doklad (sloupce
`attachment_path`/`_mime`/`_size` přímo na tabulce). Mzdový balíček od účetní
jich má 4 až 17, proto vlastní tabulka.

Vlastník se drží **výlučným obloukem**: vyplněný je právě jeden z osmi FK
sloupců (`work_report_id`, `payroll_run_id`, `payroll_item_id`, `document_id`,
`task_id`, `poptavka_id` od migrace 058, `pletarka_id` od migrace 065,
`nakupni_doklad_id` od migrace 068), což hlídá CHECK. Proti dvojici (typ, id) to má skutečné cizí klíče
a kaskádu – smazaný mzdový list po sobě nenechá osiřelé soubory.
Ukázky práce pletařky (`pletarka_id`, kategorie `ukazka`) stáhne přes
`/doklady/priloha/:id` jen uživatel s právem `crm.pletarky`, i správce
(`src/routes/documents.js`). Přílohy nákupních dokladů (`nakupni_doklad_id`)
stáhne jen ten, kdo má právo agendy podle druhu dokladu, i správce.

Fotky prací z účtu pletařky (kategorie `reference`, vždy JPEG bez metadat) mají
vlastníka `pletarka_id` a k tomu `pletarka_reference_id` (migrace 108): složený
cizí klíč `(pletarka_reference_id, pletarka_id)` na `pletarky_reference`
(CASCADE) zaručí, že fotka nepatří k práci jiné pletařky. Sloupec je **mimo
oblouk**, vlastníkem není, takže se pro něj nemění CHECK ani pravidla stažení.
`loadAttachments()` ho vynechává: ukázky práce jsou jen řádky, kde je prázdný.
`sha256` u nich je otisk nahraného souboru, ne uloženého JPEGu; podle něj se
pozná druhé nahrání téže fotky. Partial index
`(pletarka_reference_id, sort_order)`.

Fotky hotového kusu od pletařky (kategorie `hotovy-kus` a `hotovy-stitek`, vždy
JPEG bez metadat, `sha256` je zase otisk nahraného souboru) patří poptávce
(`poptavka_id`) a sloupec `osloveni_id` (migrace 113, cizí klíč na
`poptavky_pletarky`, SET NULL) k nim říká, od které pletařky jsou: po výměně jich
u jedné poptávky může být víc. Také stojí **mimo oblouk**. Dokud je vyplněný,
fotka není mezi přílohami poptávky, ale u zakázky na kartě Pletařky. Když
oslovení zmizí se zrušenou registrací, fotka u poptávky zůstane a přijde jen
o vazbu. Partial index `(osloveni_id, sort_order)`.

Nový sloupec vlastníka potřebuje kromě `ATTACHMENT_OWNERS` i pravidlo stažení
v `PRAVIDLA_STAZENI_PRILOHY` (`src/attachments.js`) a místo v SELECTu
`/doklady/priloha/:id`. Bez nich se jeho přílohy nevydají nikomu (404), viz
Přílohy k záznamům v `docs/moduly.md`.

Účtenky a faktury se sem **nepřevádějí** – fungují a mají vlastní UI.

Pohled **`attachment_files`** sjednocuje všechny zdroje souborů; z něj čte
`checkAttachments()` (`src/attachments.js`). Kdyby se seznam tabulek psal v JS,
na další entitu by se dřív nebo později zapomnělo.

---

## E-shopy a objednávky

### `shops`
Registrované e-shopy.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `slug` | TEXT UNIQUE | Identifikátor (např. `toneracek`) |
| `name` | TEXT | Zobrazovaný název |
| `url` | TEXT | URL e-shopu |
| `active` | BOOL | |
| `email_from_name`, `email_from_address`, `email_reply_to` | TEXT | Odesílatel zákaznických e-mailů (migrace 030) |
| `support_email`, `support_phone`, `support_phone_link` | TEXT | Kontakty v patičce |
| `tagline`, `claim`, `logo_mark_url`, `logo_wordmark_url` | TEXT | Vzhled e-mailů |
| `color_primary`, `color_primary_dark`, `color_primary_light`, `color_on_primary_soft` | TEXT | Barvy značky |
| `warehouse_email` | TEXT | Adresa skladu pro automatickou expedici; prázdné = vypnuto (migrace 037). Prázdná s vypnutým `expedice_objednavka` = e-shop bez skladu (Dílna Vlněnka, Osami, ISVANA): odesílá zákazníkům sám, stav skladu objednávky je K objednání u dodavatele, Objednáno do skladu, Připraveno k odeslání nebo Vyřízeno (`stavZPodminky` v `src/expedice.js`, rozhodnutí 16. 12. 2026) |
| `warehouse_email_bcc` | TEXT | Skrytá kopie expedice; prázdné = bez kopie (migrace 038) |
| `warehouse_dispatch_since` | DATE | Objednávky přijaté dřív se do skladu neposílají |
| `warehouse_dispatch_days` | SMALLINT[] | Dny automatické expedice, ISO (1 = pondělí … 7 = neděle); výchozí `{1,2,3,4,5}`, prázdné = jen ručně (migrace 056) |
| `warehouse_dispatch_time` | TIME | Pražský čas, od kterého v den expedice odejde e-mail; výchozí 06:00 (migrace 056) |
| `webhook_secret` | TEXT | `x-webhook-secret` pro volání e-shopu (podání balíku, pozvánky pletařek k heslu); prázdné = balík se nepodá a pozvánka neodejde. Toneráček ho nepoužívá, jede na `SHOP_WEBHOOK_SECRET` z prostředí (migrace 040) |
| `marketing_margin_pct` | NUMERIC(5,2) | Odhad marže v % z ceny bez DPH pro položky bez `cost_price`; `0` = bez odhadu (migrace 042) |
| `marketing_pno_alert_pct` | NUMERIC(5,2) | Práh PNO v % pro upozornění; `0` = bez upozornění (migrace 042) |
| `marketing_target_pno_pct` | NUMERIC(5,2) | Cílové PNO v % pro Marketing → Návrh rozpočtu; `0` = návrh se nepočítá (migrace 077) |
| `marketing_monthly_budget` | NUMERIC(12,2) | Měsíční strop součtu denních rozpočtů kampaní v Kč bez DPH pro návrh; `0` = bez stropu (migrace 077) |
| `dodavatel_crm_company_id` | TEXT → crm_companies, SET NULL | Dodavatel zboží: nová vydaná objednávka zboží pro e-shop ho převezme (Nastavení → Eshopy → Základní). Migrace 080 vyplnila Dílně firmu s IČO 18383254 (VLNA - HEP) a Toneráčku 01546449 (TOP Distribution), pokud v CRM byla |
| `expedice_objednavka` | BOOLEAN | Ke každé expedici do skladu vznikne vydaná objednávka zboží dodavateli (Nastavení → Eshopy → Expedice do skladu); výchozí `FALSE`, migrace 082 zapnula Toneráček. Při `FALSE` objednává e-shop zboží sám: objednávka v otevřené vydané objednávce zboží (Rozpracovaná, Objednaná) je Objednáno do skladu a expedice ji nepošle |
| `odhlaseni_na_webu` | BOOLEAN | Web e-shopu má stránku `/odhlaseni` a jednoklik `/api/odhlaseni`; bez toho nejde spustit rozesílku ani zapnout e-mail po objednávce a už zapnutý se neposílá (Nastavení → Eshopy → Identita e-mailů). Výchozí `FALSE`, migrace 089 zapnula jen Dílnu |
| `potvrzeni_platby` | BOOLEAN | Zákazník dostane e-mail, že platba převodem (i QR) dorazila a objednávku začínáme vyřizovat (`src/potvrzeni-platby.js`, Nastavení → Eshopy → Identita e-mailů). Výchozí `FALSE`, migrace 094 zapnula Dílnu a Toneráček |
| `potvrzeni_platby_od` | TIMESTAMPTZ | Poslední zapnutí potvrzení platby (jen přepnutí z vypnuto na zapnuto, vypnutí hodnotu nechá): potvrzení jde jen k platbám, které One SEIL zapsal potom (`zaplacenoOdSql`, jako u `balik_po_zaplaceni_od`). NULL = nikdy nezapnuto (migrace 094) |
| `balik_po_zaplaceni` | BOOLEAN | Balík Zásilkovny hned po přijetí platby převodem nebo QR (`src/balik-po-zaplaceni.js`, Nastavení → Eshopy → Expedice do skladu); nezávisí na `warehouse_email`. Výchozí `FALSE`, migrace 095 zapnula Toneráček (od nasazení) a Dílnu Vlněnku (od 16. 12. 2026 13:33, jednorázového podání balíků) |
| `balik_po_zaplaceni_od` | TIMESTAMPTZ | Kdy se přepínač naposledy zapnul: automat bere jen platby zapsané od té chvíle (`zaplacenoOdSql`: bez spárovaného příjmu jen s dnem úhrady ode dne zapnutí), starší podá obsluha ikonou na detailu objednávky (migrace 095) |

### `potvrzeni_plateb`
Deník potvrzení přijaté platby zákazníkovi (migrace 094, `src/potvrzeni-platby.js`).
Jeden řádek na objednávku, takže nejvýš jedno potvrzení; bez vlastního `id`.
Zrušené párování ani storno řádek nemažou.

| Sloupec | Typ | Popis |
|---|---|---|
| `order_id` | TEXT PK → shop_orders (CASCADE) | |
| `shop_id` | INT → shops | |
| `proforma_id` | TEXT → accounting_invoices (SET NULL) | Zálohovka, jejíž platbu e-mail potvrdil |
| `email` | TEXT | Adresa, na kterou šel (poslední) pokus |
| `stav` | TEXT | `odeslano` / `chyba` (CHECK) |
| `pokusu` | SMALLINT | Kolik pokusů proběhlo; chyba se zkouší znovu po 15 a 30 minutách, nejvýš 3. Trvalá chyba (neúplná identita e-shopu, neplatná adresa) se zapíše rovnou se 3 |
| `chyba` | TEXT | Důvod posledního neúspěchu, po úspěchu prázdný |
| `resend_id` | TEXT | Id zprávy z Resendu; prázdné bez `RESEND_API_KEY` (vývoj) |
| `posledni_pokus_at`, `odeslano_at` | TIMESTAMPTZ | Poslední pokus a úspěšné odeslání |
| `created_at` | TIMESTAMPTZ | |

Push obsluze (nedoplatek, poslední neúspěch) se nedvojí přes `notification_log`
(`event_type` `potvrzeni_platby`, klíč `nizsi:<id objednávky>` nebo
`chyba:<id objednávky>`).

### `eshop_api_keys`
Klíče pro `/api/eshop/*` (migrace 040). Klíč určuje e-shop; ukládá se jen
otisk. Jediné místo, odkud se klíče vydávají (detail e-shopu → *Napojení
e-shopu*).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `shop_id` | INT → shops (CASCADE) | |
| `key_hash` | TEXT UNIQUE | SHA-256 klíče v hexu (CHECK na 64 hex znaků) |
| `label` | TEXT | Popis („produkce (Coolify)“) |
| `active` | BOOL | Zrušený klíč přestane platit hned |
| `created_by` | INT → users | Kdo klíč vydal |
| `created_at`, `last_used_at`, `revoked_at` | TIMESTAMPTZ | `last_used_at` se zapisuje nejvýš jednou za 5 minut |

### `api_keys`
**Nepoužívá se** (od 26. 10. 2026). Klíče pro starší `/api/v1` (hlavička
`X-API-Key`); API i jeho správa jsou pryč, kód tabulku nečte. Zůstala, aby
se nic nemazalo – dá se zrušit samostatnou migrací.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `key` | TEXT UNIQUE | 64 hex znaků |
| `shop_id` | INT → shops | |
| `active` | BOOL | |
| `created_at` | TIMESTAMPTZ | |

### `shop_orders`
Objednávky z e-shopů.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | Vlastní ID (timestamp36 + random) |
| `shop_id` | INT → shops | |
| `order_number` | TEXT | Číslo objednávky v rámci e-shopu |
| `status` | TEXT | Přijata / Ve zpracování / Vyřízena / Stornována |
| `payment_method` | TEXT | |
| `shipping_method` | TEXT | |
| `currency` | TEXT | Výchozí CZK |
| `first_name`, `last_name` | TEXT | Fakturační adresa |
| `company`, `ic`, `dic` | TEXT | |
| `email`, `phone` | TEXT | |
| `address`, `city`, `zip`, `country` | TEXT | |
| `shipping_*` | TEXT | Doručovací adresa |
| `pickup_point_id`, `pickup_point_name` | TEXT | Zásilkovna apod. |
| `total_price` | NUMERIC | |
| `invoice_number` | TEXT | Číslo vydané faktury; zapisuje ho `generateInvoiceForOrder()`, do vystavení prázdné. Objednávky z doby před migrací 039 v něm nesou vymyšlené `FV-<rok>-<objednávka>`, ke kterému doklad neexistuje – e-shopu proto API posílá číslo z `accounting_invoices`, ne tenhle sloupec |
| `paid_at` | TIMESTAMPTZ | Kdy e-shop poprvé ohlásil zaplacení kartou (stav „Zaplaceno“ při založení, v payment-status nebo payment-method); další potvrzení ho nepřepíší. Z něj je den přijetí úplaty karty (DUZP) na faktuře a od něj běží hlídaná lhůta 15 dnů. NULL = převod, dobírka, starší objednávky (migrace 039); zaplacená karta bez něj bere pražský den `created_at` – dopočítá se, nedopisuje (`denPlatbyKartou()`) |
| `tracking_number`, `label_url` | TEXT | Sledování zásilky |
| `ip_address`, `notes` | TEXT | |
| `crm_contact_id` | TEXT → crm_contacts | Automaticky linkovaný kontakt |
| `crm_company_id` | TEXT → crm_companies | |
| `warehouse_sent_at` | TIMESTAMPTZ | Kdy objednávka odešla skladu; NULL = ještě ne (migrace 037) |
| `warehouse_dispatch_id` | INT → warehouse_dispatches | Který běh ji poslal; NULL u ručního označení |
| `warehouse_sent_by` | INT → users | Kdo ji označil ručně |
| `warehouse_hold_reason` | TEXT | Proč do skladu nešla (bez výdejního místa, balík nepodán, štítek nestažen, neplatné číslo zásilky; CHECK). Po nejistém výsledku podání balíku zůstává `balik-nepodan`, text pro obsluhu podle `podani_baliku.kod` (`duvodZadrzeni`) |
| `utm_source_first`, `utm_medium_first`, `utm_campaign_first`, `utm_term_first`, `utm_content_first` | TEXT | První dotyk zákazníka (UTM; `source`/`medium` malými písmeny). `''` = neznámý nebo objednávka před migrací 042 |
| `click_id_kind_first`, `click_id_first` | TEXT | Druh (`gclid`, `gbraid`, `wbraid`, `fbclid`, `sznclid`, `sznaiid`, `hgtid`, `aku`) a hodnota click-id prvního dotyku; jen s marketingovým souhlasem, hodnota se po 90 dnech maže |
| `referrer_host_first`, `landing_page_first` | TEXT | Hostitel odkazujícího webu bez `www.` a cesta vstupní stránky bez query stringu |
| `touch_first_at` | TIMESTAMPTZ | Kdy první dotyk nastal; nepoužitelný čas z e-shopu (bez pásma, nečitelný, mimo ±1 rok) nahradí čas přijetí objednávky. NULL = e-shop první dotyk neposlal |
| `*_last`, `touch_last_at` | | Totéž pro poslední dotyk před objednávkou – z něj se počítá kanál objednávky. `touch_last_at IS NULL` = e-shop atribuci neposlal → kanál „neznámý“ (dotyk, který něco nese, má čas vždy – viz `touch_first_at`) |
| `attribution_consent` | TEXT | Kategorie souhlasu z lišty e-shopu: `none` / `analytics` / `marketing` / `all`; `''` = před nasazením (CHECK) |
| `created_at`, `modified_at` | TIMESTAMPTZ | |

### `shop_order_items`
Položky objednávek.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `order_id` | TEXT → shop_orders | |
| `sku` | TEXT | |
| `name` | TEXT | Název produktu |
| `quantity` | INT | |
| `price` | NUMERIC | Cena za kus |
| `product_id` | TEXT | ID produktu v e-shopu |
| `supplier_code` | TEXT | Kód dodavatele pro sklad (v sortimentu Toneráčku pole „ID Dodavatele“). **Není to `sku`** – to je interní kód Toneráčku. Prázdné = neznámý |
| `cost_price` | NUMERIC(10,2) | Nákupní cena za kus v okamžiku objednávky, na haléře (ne celé koruny jako `price`). NULL = e-shop ji neposlal (pseudo-položky, starší e-shop). **E-shopu se nikdy nevrací** – API vybírá sloupce položek výslovně (migrace 042) |
| `cost_price_vat_included` | BOOLEAN | `TRUE` = `cost_price` s DPH, `FALSE` = bez DPH (Toneráček), NULL = neznámo |

### `ekonomika_objednavek` (migrace 096)
Ruční údaje záložky Ekonomika na detailu přijaté objednávky
(`src/ekonomika-objednavky.js`), 1:1 k `shop_orders`. Řádek vzniká až
prvním ručním zápisem; ostatní čísla záložky se nikam neukládají, počítají
se při zobrazení z položek, vydaných objednávek zboží, katalogu a poptávky.

| Sloupec | Typ | Popis |
|---|---|---|
| `order_id` | TEXT PK → shop_orders (CASCADE) | Bez vlastního id: adresa záznamu je adresa objednávky |
| `doprava_nakup` | NUMERIC(10,2) | Nákup dopravy vč. dobírky v Kč bez DPH, zadaný ručně; CHECK 0 až 999 999,99. NULL = stejně jako prodej dopravy |
| `upravil` | INT → users (SET NULL) | Kdo naposledy změnil hodnotu; Uložit beze změny ho nepřepíše |
| `upraveno_at` | TIMESTAMPTZ | Kdy (výchozí NOW()) |

Schválně ne sloupec v `shop_orders`: `/api/toneracek` i `/api/eshop` vrací
objednávky jako `SELECT o.*` a nový sloupec by změnil odpovědi e-shopu, který
jede (vzor `slevove_kody_objednavky`, migrace 074). Že `doprava_nakup` z API
neodejde, hlídá `test/ekonomika-objednavky-route.test.js`.

### `objednavky_vykryte_skladem` (migrace 099)
Značka „skladem“ (opravy fáze 2 po kontrole 17. 12. 2026), 1:1 k
`shop_orders`: akce Objednat u dodavatele (`src/objednat-u-dodavatele.js`)
nenašla nic k objednání, protože zboží objednávky je skladem. Stav skladu
e-shopu bez skladu je pak Připraveno k odeslání (`vykrytoSklademSql`
v `src/expedice.js`), dokud objednávka nemá platnou vazbu na nezrušenou
vydanou objednávku (ta má vždy přednost). Další běh, který zjistí, že
objednat je co, řádek smaže; opakovaný běh ho přepíše i s časem.

| Sloupec | Typ | Popis |
|---|---|---|
| `order_id` | TEXT PK → shop_orders (CASCADE) | Bez vlastního id: záznam s adresou to není |
| `zdroj` | TEXT | CHECK `plan-webu` (plán balení webu Dílny bez řádků k objednání a bez zbytku) / `sklad` (sklad One SEIL po přepnutí) |
| `detail` | JSONB | `{ cislo, polozky: [{ sku, kusu }] }`: zboží objednávky v okamžiku zjištění (bez dopravy a platby) |
| `created_by` | INT → users (SET NULL) | Kdo akci spustil |
| `created_at` | TIMESTAMPTZ | Kdy to akce zjistila naposledy (výchozí NOW()); text stavu skladu „zjištěno při Objednat u dodavatele d. m. v H:MM“ |

Schválně ne sloupec v `shop_orders` (API e-shopů vrací objednávky jako
`SELECT o.*`, vzor migrace 074). Hlídá `test/migrace-099.test.js`.

### `objednavky_upravy` (migrace 104)
Historie úprav položek přijaté objednávky (`src/uprava-objednavky.js`),
řádek na jedno uložení. Poslední stav nese `shop_order_items`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT PK | |
| `order_id` | TEXT → shop_orders (CASCADE) | |
| `pred`, `po` | JSONB | Položky před a po: `[{ id, sku, name, quantity, price }]` |
| `celkem_pred`, `celkem_po` | NUMERIC(12,2) | Celková cena objednávky |
| `zaplaceno` | NUMERIC(12,2) | Kolik zákazník zaplatil (u karty cena před první úpravou); NULL = nezaplaceno |
| `vratit` | NUMERIC(12,2) | Kolik mu po úpravě vrátit celkem, bez odečtu dřív vrácených peněz |
| `dobirka` | TEXT | `''`, `zmenena` (u Zásilkovny), `nova-zasilka` (stará zrušená) |
| `upozorneni` | JSONB | Texty pro obsluhu (vratka do skladu, vydaná objednávka) |
| `created_by`, `created_at` | INT, TIMESTAMPTZ | Kdo a kdy |

### `warehouse_dispatches`
Jeden běh expedice do skladu (automatické nebo ruční). Zároveň zámek – řádek vzniká před prací.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `shop_id` | INT → shops | |
| `kind` | TEXT | `auto` / `rucni` |
| `run_date` | DATE | Pražské datum běhu |
| `status` | TEXT | `probiha` / `odeslano` / `prazdno` / `chyba` |
| `attempt` | INT | Kolikátý pokus (backoff 10, 20, 30… minut, max 6) |
| `started_at`, `finished_at` | TIMESTAMPTZ | |
| `email_sent_at` | TIMESTAMPTZ | Kdy Resend zprávu přijal – bod, za kterým se běh už neposílá znovu |
| `recipient`, `subject`, `resend_id` | TEXT | Co a komu odešlo |
| `order_count`, `held_count` | INT | Odeslané a zadržené objednávky |
| `error` | TEXT | |
| `started_by` | INT → users | U ručního spuštění |
| `order_id` | TEXT | Jedna objednávka poslaná z detailu (migrace 051); NULL = běh celé expedice |
| `order_ids` | TEXT[] | Objednávky vybrané v seznamu a poslané hromadně (migrace 056); NULL = jiný běh |
| `s_objednavkou` | BOOLEAN | Otisk `shops.expedice_objednavka` při založení běhu (migrace 082): jen takový běh dostane vydanou objednávku dodavateli, i dodatečně tlačítkem. Starší běhy `FALSE` |

Dva částečné unikátní indexy: `(shop_id, run_date) WHERE kind='auto'` (jeden
automatický běh na den) a `(shop_id) WHERE status='probiha'` (nejvýš jeden
rozběhnutý běh, i kdyby klikli dva operátoři naráz).

### `podani_baliku`
Žádosti One SEIL o balík Zásilkovny na webu e-shopu (`POST /api/orders/podat-balik`,
`podejBalik` v `src/balik-po-zaplaceni.js`), řádek na objednávku (migrace 095).
Číslo zásilky zůstává v `shop_orders.tracking_number`; sloupce `shop_orders`
se nemění, weby čtou objednávku jako `o.*`. Bez vlastního id, záznam s adresou to není.

| Sloupec | Typ | Popis |
|---|---|---|
| `order_id` | TEXT PK → shop_orders (CASCADE) | |
| `pokusu` | SMALLINT | Žádosti ze všech cest (automat, expedice, vyřízení, ikona); automat po zaplacení zkouší jen do 3, s odstupem 30 min × pokusy |
| `kod` | TEXT | Výsledek poslední žádosti: `''` (bez pokusu nebo úspěch), `bez-odpovedi` (zapíše se *před* voláním webu; po timeoutu 5 minut nová žádost nejde), `chyba-webu`, `nejiste` (web vrátil 502 „Balík se nepodařilo podat…“, zásilka mohla vzniknout: znovu žádá jen ikona, automat, vyřízení ani expedice web nevolají), `odmitnuto` (HTTP 400, 401, 403, 404, 422, automat neopakuje), `nastaveni` (chybí identita, tajemství nebo adresa e-shopu), `bez-vydejniho-mista`, `bez-emailu` (ohlásil automat, dál nezkouší); CHECK |
| `chyba` | TEXT | Text chyby pro detail a push, nejvýš 500 znaků (CHECK) |
| `posledni_pokus_at` | TIMESTAMPTZ | Začátek poslední žádosti |
| `podano_at` | TIMESTAMPTZ | Kdy žádost skončila číslem zásilky |
| `zdroj` | TEXT | Kdo žádal naposledy: `automat`, `expedice`, `vyrizeni`, `rucne` (ikona na detailu); CHECK |
| `uzivatel_id` | INT → users (SET NULL) | U ikony na detailu |
| `created_at` | TIMESTAMPTZ | |

---

## Přijaté poptávky

Účetnictví → Poptávky → Přijaté poptávky (migrace 058, 061, 066 a 106,
`src/poptavky.js`, popis v [moduly.md](moduly.md), sekce Přijaté poptávky). Do `shops`
ani `shop_orders` se nesahá: nastavení po e-shopech je ve vlastní tabulce 1:1.

### `poptavky`

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `cislo` | TEXT UNIQUE | `POP26-0001` z `dalsi_interni_cislo('POP', den přijetí)` v transakci zápisu |
| `shop_id` | INT → shops, SET NULL | E-shop poptávky (logo, řada objednávek, identita e-mailu); NULL = SEIL bez e-shopu |
| `zdroj` | TEXT | `eshop` (API e-shopu i převzetí z Airtable), `formular` (veřejný formulář), `rucne` |
| `typ`, `nazev` | TEXT | Např. Upletení, „Svetr: Jana Nováková“ |
| `stav` | TEXT | `nova`, `domlouva_se`, `nabidka_odeslana`, `objednana`, `prize_odeslana`, `poslat_zakaznikovi`, `odeslana_zakaznikovi`, `hotova`, `zrusena` (výrobní kroky jen s `shop_poptavky.vyrobni_kroky`, hlídá aplikace) |
| `jmeno`, `email`, `telefon`, `firma`, `ico`, `jazyk` | TEXT | Zákazník; `jazyk` řídí texty nabídky (cs/en) |
| `zprava` | TEXT | Text zákazníka |
| `udaje` | JSONB | Pole formuláře konkrétního webu `[{klic, popisek, hodnota}]`, jen ke čtení |
| `zdroj_url`, `souhlas_text`, `souhlas_at` | TEXT, TIMESTAMPTZ | Odkud poptávka přišla (jen http/https) a souhlas, jak ho zákazník viděl |
| `crm_contact_id`, `crm_company_id` | TEXT → CRM, SET NULL | Kontakt podle e-mailu nebo ručně přiřazený a jeho firma |
| `vyrizuje` | INT → users, SET NULL | Kdo poptávku vyřizuje; nová poptávka systému dostane člověka systému (`shop_poptavky.vyrizuje`). Kdo nevidí všechny systémy, vidí poptávky, které vyřizuje, a poptávky svých systémů |
| `zhotovitel` | TEXT | U Dílny pletařka: výběr na kartě Pletařky sem zapíše jméno vybrané (pak je v detailu jen ke čtení), jinak volný text |
| `nabidka_text`, `nabidka_plati_do`, `nabidka_odeslana_at` | TEXT, DATE, TIMESTAMPTZ | Nabídka odeslaná postaru (před migrací 067); nic je už nezapisuje, detail ji ukáže ke čtení. Nové nabídky jsou v `nabidky` |
| `poznamka_obsluhy` | TEXT | Interní |
| `smazat_po` | DATE | Lhůta uchování osobních údajů; NULL = řídí se objednávkou (záložka Ke smazání ji pak nebere) |
| `shop_order_id` | TEXT → shop_orders, SET NULL | Objednávka z poptávky (partial UNIQUE: nejvýš jedna); od migrace 067 ji zapíše schválení nabídky, objednávka postaru ji má bez nabídky |
| `externi_id` | TEXT | Klíč odesílatele, partial UNIQUE s `shop_id`: opakované odeslání nezdvojí |
| `airtable_id` | TEXT | ID záznamu u poptávek převzatých z Airtable (partial UNIQUE) |
| `prijato_at` | TIMESTAMPTZ | Kdy poptávka přišla (u převzatých z Airtable čas založení tam) |

Indexy: `stav`, `shop_id`, `LOWER(email)`, `(prijato_at DESC, id DESC)`, kontakt a firma (partial), `vyrizuje` (partial, migrace 061: viditelnost se ptá při každém seznamu).

### `poptavky_polozky`
Řádky košíku z webu (karta Co poslal zákazník, jen ke čtení) a u poptávek
postaru řádky nabídky: `poptavka_id` (CASCADE), `poradi`, `sku`, `nazev`,
`pocet` (> 0), `cena_za_kus` (INT, celé Kč s DPH jako objednávky), `poznamka`.
První nabídka k poptávce z nich převezme řádky.

### `poptavky_udalosti`
Historie na detailu: `druh` (`prijata`, `stav`, `nabidka`, `objednavka`,
`kontakt`, `upozorneni`, `vyrizuje`, `pletarky`; `vyrizuje` z migrace 061 pro
změnu, kdo poptávku vyřizuje, `detail` = `{z, na}` s id uživatelů; `pletarky`
z migrace 066 pro rozeslání, odpovědi, výběr, zrušení, dotazy, e-maily
pletařkám, platnost nabídky, domluvenou cenu a termín a smazaný profil, `detail`
nese jen `pletarka_ids`, počty, kódy, dny a veřejné id dotazu, nikdy text dotazu
ani odpovědi; jména doplní detail při vykreslení, u smazaného profilu není
žádné), `text`, `detail` JSONB, `created_by`, `created_at`. CHECK druhů se mění
výměnou pod stejným jménem `poptavky_udalosti_druh_check`.

### `shop_poptavky`
Nastavení poptávek e-shopu, 1:1 se `shops` (CASCADE). Řádek nemusí existovat,
pak platí výchozí hodnoty: `vyrobni_kroky` (FALSE; Dílna TRUE ze seedu; od
migrace 065 i brána pletařek: bez něj e-shop nemá `/api/eshop/pletarky`
a v CRM → Pletařky se k němu pletařka nezaloží),
`uchovani_mesicu` (12, 1–120), `formular_aktivni`, `formular_klic` (UNIQUE,
veřejný: stojí v `action` formuláře), `povolene_domeny` TEXT[] (přesné originy
se schématem), `email_upozorneni` (kam One SEIL pošle poptávku z formuláře),
`vyrizuje` (INT → users, SET NULL, migrace 061: člověk systému, dostává nové
poptávky jako Vyřizuje, vidí všechny poptávky systému a dostává o nich push;
NULL = nikdo, nepřiřazené poptávky systému vidí jen ten, kdo vidí všechny systémy),
`pletarky_automaticky` (BOOL, FALSE, migrace 066: nová poptávka z API se sama
rozešle pletařkám od 8 do 20 h; ukládá se jen s `vyrobni_kroky`),
`zakazky_z_nabidky` (BOOL, FALSE, migrace 069: web e-shopu umí balík jinému
příjemci a odpis skladu po zaplacení, takže schválení nabídky nabídne balík
pletařce a One SEIL po zaplacení žádá odpis; zapíná se až po nasazení takového
webu, ukládá se jen s `vyrobni_kroky`),
`pletarky_odkaz` (TEXT, `''`, migrace 106: adresa zakázek pletařky na webu
e-shopu; vyplněná přidá do e-mailů pletařkám tlačítko do účtu a vybrané napíše
„Vybrali jsme vás“, s prázdnou jsou e-maily bez tlačítka; společná upřesnění
má e-mail se zadáním i vybrané vždy; platí jen s `vyrobni_kroky`).

K práci pletařek (migrace 110), také jen s `vyrobni_kroky`:

| Sloupec | Typ | Popis |
|---|---|---|
| `prirazka_prace` | INT | O kolik procent je doporučená cena práce v nabídce zákazníkovi vyšší než cena pletařky s DPH; 0 (0–500) |
| `zakazek_bez_ico` | INT | Nejvíc zakázek pletařky bez IČO za 12 měsíců; 2 (0–50). Jen varuje. Totéž číslo stojí v podmínkách spolupráce a na webu |
| `podminky_odkaz` | TEXT | Adresa podmínek spolupráce na webu e-shopu; `''` = závazná potvrzení pletařkám neodcházejí |
| `nabidka_priloha` | TEXT | Adresa PDF, které jde zákazníkovi s nabídkou na míru; `''` = nabídka bez přílohy |
| `stitek_v_emailu` | BOOL | Podací štítek k hotovému kusu jde pletařce v příloze e-mailu; TRUE. FALSE = dostane jen číslo zásilky |

K odměnám pletařek (migrace 117), také jen s `vyrobni_kroky`:

| Sloupec | Typ | Popis |
|---|---|---|
| `penezenka_odkaz` | TEXT | Adresa Peněženky v účtu pletařky na webu e-shopu, pro tlačítka v e-mailech. Zároveň vypínač: `''` = e-maily o Peněžence nemluví a neodchází výzva k údajům ani připomínky odměn |
| `faktury_email` | TEXT | Kam má pletařka posílat vlastní fakturu; `''` = adresa pro odpovědi e-shopu |
| `odmeny_predkontace`, `odmeny_cleneni_dph` | TEXT | Zkratky z POHODY pro doklady o odměně, nejvýš 20 znaků; `''` = jako ostatní doklady. Platí pro nové doklady, vystavené se nezmění |

### `poptavky_rozeslani`
Příznaky rozeslání pletařkám, 1:1 k poptávce (migrace 066,
`src/pletarky-rozeslani.js`). Do `poptavky` kvůli pletařkám nepřibyl žádný
sloupec. Řádek zakládá `zalozPoptavku` u poptávky z API e-shopu s výrobními
kroky, u ostatních až tlačítko Rozeslat pletařkám.

| Sloupec | Typ | Popis |
|---|---|---|
| `poptavka_id` | TEXT PK → poptavky (CASCADE) | |
| `rozeslat` | BOOL | Rozešle automatika (přepínač e-shopu byl při přijetí zapnutý); FALSE = jen tlačítkem |
| `predloha_pletarkam` | BOOL | Poptávka odeslaná podle nových zásad (`predlohaPletarkam` z e-shopu): předloha smí všem osloveným, jinak až vybrané |
| `rozeslano_at` | TIMESTAMPTZ | Kdy průchod rozeslání doběhl (i když nikdo nesplňoval podmínky); automatika pak poptávku nebere |
| `created_at` | TIMESTAMPTZ | |

Index `(created_at)` jen pro `rozeslat AND rozeslano_at IS NULL` (plánovač).

### `poptavky_pletarky`
Oslovení pletařky poptávkou, jeden řádek na poptávku a pletařku (migrace 066,
`UNIQUE (poptavka_id, pletarka_id)`). Vybraná pletařka je řádek ve stavu
`vybrana`, nejvýš jeden na poptávku (partial UNIQUE). Rozeslání, výběr,
odpovědi, zrušení i Poslat znovu se řadí zámkem řádku poptávky.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGSERIAL PK | V API e-shopu `:rid` zakázky |
| `poptavka_id` | TEXT → poptavky (CASCADE) | |
| `pletarka_id` | TEXT → pletarky (CASCADE) | |
| `stav` | TEXT | `odeslano` → `nabidla` / `odmitla` (odpověď) → `vybrana` / `nevybrana` (výběr); `chyba` = e-mail neodešel, `zrusena` = poptávka zrušena nebo hotová bez vybrané pletařky, pletařka už nespolupracuje, nebo se u zakázky vyměnila (`duvod_zruseni`). Žádný stav není konečný: tlačítko Rozeslat pletařkám může po návratu poptávky do práce vrátit zrušené i nevybrané oslovení na `odeslano` (stejné id, odpověď, rozhodnutí a průběh zakázky vynulované), vrácení výběru a návrat zakázky ho otevřou i s odpovědí (`src/pletarky-vraceni.js`) |
| `cena_prace` | INT | Cena za práci v celých Kč (bez příze), > 0. Kolik platí po závazném potvrzení, řekne `platnaDohoda()` (`src/pletarky-dohoda.js`), stejně tak termín |
| `termin` | DATE | Termín pletařky |
| `zprava` | TEXT | Zpráva k odpovědi; smazání profilu pletařky ji vyprázdní, i když řádek zůstane |
| `predloha_odeslana` | BOOL | Pletařka dostala předlohu celou (přeuložené obrázky) |
| `odeslano_at`, `odpoved_at`, `rozhodnuto_at` | TIMESTAMPTZ | E-mail se zadáním, poslední odpověď, výběr nebo zrušení (nové oslovení po zrušení je vynuluje a `odeslano_at` nastaví znovu) |
| `zapsal` | INT → users (SET NULL) | Kdo z obsluhy zapsal odpověď za pletařku; NULL = odpověděla sama přes API, nebo zatím neodpověděla |
| `chyba` | TEXT | Proč e-mail neodešel, bez osobních údajů |
| `otazky_videno_at` | TIMESTAMPTZ | Čas nejnovější odpovědi na dotaz, kterou si pletařka v účtu e-shopu zobrazila (migrace 106); jen dopředu a nejvýš na teď. Slouží štítku nové odpovědi na webu, v One SEIL se neukazuje |
| `podminky_verze` | DATE | Znění podmínek spolupráce, se kterým nabídku poslala. NULL = bez znění (zapsala obsluha, starší nabídka); doplní se při závazném potvrzení a potom se už nemění |
| `plati_do` | DATE | Do kdy nabídka platí; NULL = 30 dnů ode dne odpovědi (`platiDo()`) |
| `potvrdit_samo` | BOOL | FALSE = zakázka rozjetá před migrací 111 (zaplacená, nebo už s přízí): závazné potvrzení jí smí poslat jen obsluha |
| `potvrzeni`, `potvrzeno_at` | JSONB, TIMESTAMPTZ | Snímek smlouvy, jak odešel v závazném potvrzení, a kdy odešel. Nemění se a nenese jméno ani kontakt zákazníka. `prizeDo` je `null`, když příze odešla už před potvrzením |
| `zmeny` | JSONB | Změny domluvené po potvrzení od nejstarší, `[{ kdy, kdo, cena, termin }]`; platí poslední |
| `zivnost` | JSONB | Živnost podle ARES ve chvíli výběru, `{ ico, stav, zjisteno }`; NULL = bez IČO, nebo výběr skončil jeho vrácením |
| `prize_prijata_dne` | DATE | Den, kdy jí dorazila příze. O kolik je pozdější než den v potvrzení, o tolik se posouvá termín, dokud jsme se nedomluvili na jiném |
| `upleteno_at` | TIMESTAMPTZ | Kdy oznámila, že má upleteno; po vrácení k doplnění zase NULL |
| `doplnit_text`, `doplnit_at` | TEXT, TIMESTAMPTZ | Co má u hotového kusu doplnit a kdy jí ho obsluha vrátila; `''` = nic |
| `zasilka_cislo` | TEXT | Číslo zásilky s hotovým kusem zapsané ručně, jen když kus nejede v balíku objednávky: u doručení pletařce (v něm je příze) a u nabídky, která není na míru. Jinak je to číslo objednávky |
| `predano_at`, `doruceno_at` | TIMESTAMPTZ | Kdy kus předala dopravci a kdy ho převzal zákazník, ze sledování zásilky nebo ručně |
| `duvod_zruseni` | TEXT | Proč zakázku dostala jiná pletařka (kód z `DUVODY_VYMENY`); `''` = nevyměněná |
| `prize_zpet_at` | TIMESTAMPTZ | Kdy se od ní vrátila příze po výměně nebo zrušení |
| `created_at` | TIMESTAMPTZ | |

Sloupce od `podminky_verze` po `prize_zpet_at` přidala migrace 111. Indexy:
partial UNIQUE `(poptavka_id) WHERE stav = 'vybrana'`, `(pletarka_id, stav)`.

Když pletařka zruší registraci a zůstane po ní záznam (`pletarky.profil_smazan_at`),
z oslovení zůstane stav, dny, verze podmínek, číslo zásilky a cena s termínem, jak
platily naposled. `zprava`, `potvrzeni`, `zmeny`, `zivnost` a `doplnit_text` se
vyprázdní, celá smlouva je v `pletarky_archiv`.

### `pletarky_zpravy`
E-maily k zakázce, které musí pletařce odejít právě jednou (migrace 111). Řádek
vznikne dřív než e-mail, odesílá se jen z uloženého obsahu a po neúspěchu se
zkouší znovu. Zámky vždy v pořadí poptávka → oslovení → zpráva. Se zrušenou
registrací řádky mizí, i když po pletařce zůstane záznam.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT PK | `GENERATED ALWAYS AS IDENTITY` |
| `public_id` | TEXT UNIQUE | |
| `osloveni_id` | BIGINT → poptavky_pletarky (CASCADE) | |
| `druh` | TEXT | `potvrzeni` (závazné potvrzení), `zbyva` (co k němu chybí, s klíčem `udaje` kam poslat odměnu), `kod` (číslo zásilky k hotovému kusu); CHECK |
| `klic` | TEXT | Která zpráva téhož druhu to je (co chybí, číslo zásilky, pořadí); UNIQUE s `osloveni_id` a `druh` |
| `data` | JSONB | Obsah e-mailu |
| `pokus_at`, `pokusu` | TIMESTAMPTZ, SMALLINT | Začátek posledního pokusu a kolik jich bylo. Pokus mladší než 10 minut bez chyby = právě se odesílá, po třetím neúspěchu dál jen ručně |
| `chyba` | TEXT | Proč poslední pokus neprošel, bez adresy; `''` = bez chyby |
| `odeslano_at` | TIMESTAMPTZ | Kdy odešla; NULL = ještě ne |
| `created_at` | TIMESTAMPTZ | |

### `poptavky_otazky`
Dotazy pletařek k zakázkám a společná upřesnění (migrace 106,
`src/pletarky-otazky.js`). **Dotaz** patří k oslovení (`osloveni_id`) a zmizí
s ním, tedy i se zrušenou registrací. **Společné upřesnění** je řádek bez
oslovení: dotaz ve znění pro ostatní s odpovědí, kterou obsluha dala všem. Vidí
ho všechny oslovené, pletařky oslovené později ho dostanou se zadáním
a smazání profilu té, která se ptala, přežije. Komu jde dotaz zapsat
a odpovědět, rozhoduje podmínka „ve hře“ v `src/pletarky-podminky.js`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT PK | `GENERATED ALWAYS AS IDENTITY` |
| `public_id` | TEXT UNIQUE | V API e-shopu `otazky[].id`, na kartě Pletařky ve formulářích |
| `poptavka_id` | TEXT → poptavky (CASCADE) | |
| `osloveni_id` | BIGINT → poptavky_pletarky (CASCADE) | Čí je dotaz; NULL = společné upřesnění (CHECK: jen s odpovědí) |
| `externi_id` | TEXT | ID odeslání z prohlížeče, UNIQUE s `osloveni_id`; patří k přesnému textu, druhé odeslání téhož dotaz nezdvojí |
| `text` | TEXT | Původní znění, neprázdné. Čistí se až pro příjemce; u společného upřesnění znění pro ostatní |
| `z_uctu` | BOOL | TRUE = napsala pletařka v účtu e-shopu a dostane text v původním znění; FALSE = zapsala obsluha, v účtu i v e-mailu je bez údajů zákazníka |
| `zapsal` | INT → users (SET NULL) | Kdo z obsluhy dotaz zapsal |
| `polozena_at` | TIMESTAMPTZ | Kdy dotaz přišel; u společného upřesnění čas odpovědi |
| `zakaznikovi_text`, `zakaznikovi_at`, `zakaznikovi_poslal` | TEXT, TIMESTAMPTZ, INT → users (SET NULL) | Co obchod k dotazu napsal zákazníkovi, kdy a kdo; nejvýš jednou (CHECK: text a čas jen spolu) |
| `odpoved`, `odpoved_at`, `odpovedel` | TEXT, TIMESTAMPTZ, INT → users (SET NULL) | Odpověď obsluhy; čas na celé milisekundy, podle něj se pozná nová odpověď (CHECK: text a čas jen spolu) |
| `spolecna_id` | BIGINT → poptavky_otazky (SET NULL) | Společné upřesnění, které z odpovědi na dotaz vzniklo; NULL = odpověď dostala jen ta, která se ptala |

Indexy: UNIQUE `(osloveni_id, externi_id)`, `(poptavka_id, id)`, `(spolecna_id)`.

Push: `user_notification_prefs.notify_nova_poptavka` (výchozí TRUE). Přístup:
klíč `ucetnictvi.poptavky` v `user_access`, seed z `ucetnictvi.objednavky`;
podprávo `ucetnictvi.poptavky-vse` (Všechny systémy, jen správci, bez záznamu
neplatí), seed migrace 061 pro aktivní správce, kterým nikdo nevypnul
Přijaté poptávky (`ON CONFLICT DO NOTHING`).

## Vydané nabídky

Účetnictví → Nabídky → Vydané nabídky (migrace 067, `src/nabidky.js`, popis
v [moduly.md](moduly.md), sekce Přijaté poptávky). Nabídka je vždy k poptávce
a e-shop, rozsah práv, lhůta uchování i kdo vyřizuje se řídí poptávkou.

### `nabidky`

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `cislo` | TEXT UNIQUE | `Q26-0001` z `dalsi_interni_cislo('Q', den)` v transakci založení, jedna roční řada pro všechny e-shopy |
| `poptavka_id` | TEXT → poptavky, CASCADE | Poptávka; vlastní `shop_id` nabídka nemá |
| `stav` | TEXT | `rozpracovana`, `odeslana`, `schvalena`, `odmitnuta`, `zrusena`; mění ho jen akce, „Po platnosti“ se odvozuje z `plati_do` |
| `nazev`, `jmeno`, `email`, `telefon`, `firma`, `ico`, `jazyk` | TEXT | Snímek zákazníka z poptávky (odeslaná nabídka se nezmění s poptávkou) |
| `crm_contact_id`, `crm_company_id` | TEXT → CRM, SET NULL | Kontakt a firma |
| `text`, `plati_do` | TEXT, DATE | Úvodní text e-mailu a volitelná platnost |
| `odeslana_at`, `odesila_od` | TIMESTAMPTZ | Poslední odeslání a zábor odesílání (mladší než minuta brání schválení, úpravám i druhému odeslání) |
| `rozhodnuto_at`, `duvod_odmitnuti` | TIMESTAMPTZ, TEXT | Schválení, odmítnutí nebo zrušení |
| `poznamka_obsluhy` | TEXT | Interní |
| `zaplaceno_at` | TIMESTAMPTZ | Kdy One SEIL přijal platbu zálohovky a vystavil konečnou fakturu (nebo našel fakturu vystavenou ručně). Nastaví se jednou, nemaže se; expedice pošle převod z nabídky do skladu až s ním |
| `shop_order_id` | TEXT → shop_orders, SET NULL | Objednávka ze schválení; CHECK: má ji jen schválená, partial UNIQUE: jedna objednávka patří jedné nabídce |
| `doruceni` | TEXT | `zakaznik` (výchozí) nebo `prijemce` (balík pletařce vybrané k poptávce), migrace 069 |
| `prijemce_pletarka_id` | TEXT → pletarky, SET NULL | Kterou pletařku obsluha poslala |
| `prijemce_jmeno`, `prijemce_prijmeni`, `prijemce_telefon`, `prijemce_email` | TEXT | Snímek příjemce balíku ze schválení; CHECK: u `prijemce` jsou jméno, příjmení a telefon vyplněné. Zásilka drží údaje, i když se profil pletařky změní nebo smaže. API e-shopu je posílá jako `prijemce` |
| `sklad_vyzadan_at` | TIMESTAMPTZ | Kdy web e-shopu potvrdil odpis skladu (po zaplacení, u dobírky po schválení) |
| `na_miru` | BOOL | Zakázka na míru: e-shop má výrobní kroky a kus plete vybraná pletařka, nebo má nabídka řádek PRACE (migrace 112, `jeNaMiru()` v `src/na-miru.js`). Zapisuje se při schválení a po něm při výběru pletařky (když objednávka ještě nemá číslo zásilky), dál platí jen tohle; do schválení FALSE |
| `dodani_do` | DATE | Do kdy zákazníkovi dodáme hotový kus (migrace 112); NULL = nabídka termín neuvádí |
| `created_by`, `modified_by` | INT → users, SET NULL | Audit |

Indexy: `poptavka_id`, `stav`, `(created_at DESC, id DESC)`.

### `nabidky_polozky`
Řádky nabídky ve tvaru `poptavky_polozky`: `nabidka_id` (CASCADE), `poradi`,
`sku`, `nazev`, `pocet` (> 0), `cena_za_kus` (INT, celé Kč s DPH; doprava jako
řádek se SKU `DOPRAVA`). Objednávka z nabídky má stejný součet. Uložení je
přepíše celé.

### `nabidky_udalosti`
Historie: `druh` (`zalozena`, `uprava`, `odeslana` se snímkem předmětu, adresy,
řádků, součtu, textu a platnosti, u zakázky na míru i `na_miru`, `dodani_do`
a otisku přiloženého PDF v `priloha`, `rozhodnuti`, `objednavka`, `platba`,
`upozorneni`; upozornění po zaplacení zálohovky nese `detail.poZaplaceni`
a `detail.druh` `nizsi`, `storno`, `email`, `chyba` nebo `odpis`; potvrzený
odpis skladu je `objednavka` s `detail.odpisSkladu`), `text`, `detail` JSONB,
`created_by`, `created_at`.

Indexy pro řetěz dokladů a fakturu po zaplacení (migrace 067):
`accounting_invoices (order_id)` a `(proforma_invoice_id)`, oba částečné.
Přístup: klíč `ucetnictvi.vydane-nabidky` převzal uložené hodnoty
`ucetnictvi.poptavky` (`ON CONFLICT DO NOTHING`). Push jednou na objednávku
a druh potíže po zaplacení: `notification_log` s `event_type`
`nabidka_po_zaplaceni` a `event_key` `<objednávka>:<druh>`.

---

## Nákupní doklady

Účetnictví → Poptávky → Vydané poptávky, Účetnictví → Nabídky → Přijaté
nabídky (migrace 068) a Účetnictví → Objednávky → Vydané objednávky, záložka
Zboží (migrace 080); `src/nakupni-doklady.js`, popis v [moduly.md](moduly.md),
sekce Nákup. Vlastní evidence, se zákaznickými poptávkami a nabídkami nesdílí
tabulky. Řetěz: vydaná poptávka → přijatá nabídka → vydaná objednávka →
přijatá faktura (migrace 083) → příjemka.

### `nakupni_doklady`

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `druh` | TEXT | `vydana_poptavka`, `prijata_nabidka` nebo `vydana_objednavka` (zboží dodavateli, migrace 080); každý dotaz podle id ho filtruje |
| `cislo` | TEXT UNIQUE | `VP26-0001`, `PN26-0001` nebo `VO26-0001` z `dalsi_interni_cislo('VP' / 'PN' / 'VO', den)` |
| `predchozi_id` | TEXT → nakupni_doklady, RESTRICT | Nabídka: vydaná poptávka; objednávka: přijatá nabídka. Poptávka předchůdce nemá (CHECK `nakupni_doklady_predchozi_druh`), druh předchůdce hlídá kód. Částečný UNIQUE = nejvýš jeden následník. Doklad s následníkem smazat nejde |
| `shop_id` | INT → shops, SET NULL | Pro který systém se nakupuje (prázdné = SEIL); filtr seznamu a rozsah e-shopů |
| `crm_company_id`, `crm_contact_id` | TEXT → CRM, SET NULL | Dodavatel a kontaktní osoba |
| `stav` | TEXT | CHECK podle druhu: poptávka `rozpracovana`, `odeslana`, `zodpovezena`, `zrusena`; nabídka `nova`, `schvalena`, `odmitnuta`; objednávka `rozpracovana`, `objednana`, `dodana`, `zrusena` |
| `nazev`, `datum` | TEXT, DATE | Předmět a datum dokladu |
| `odpoved_do`, `plati_do`, `dodat_do` | DATE | Termín odpovědi (poptávka), platnost (nabídka, jen upozornění), termín dodání (jen objednávka, CHECK `nakupni_doklady_jen_objednavka`) |
| `cislo_dodavatele` | TEXT | Číslo nabídky, nebo objednávky u dodavatele |
| `nabidka_id` | TEXT → nabidky, SET NULL | Jen objednávka: vydaná nabídka zákazníkovi (Q), ze které zboží vychází (CHECK `nakupni_doklady_jen_objednavka`) |
| `mena`, `ceny_s_dph` | TEXT, BOOL | Měna (CHECK tři velká písmena, aplikace nabízí CZK, EUR, USD), ceny řádků s DPH (výchozí ne) |
| `text`, `poznamka` | TEXT | Co poptáváme / podmínky nabídky, interní poznámka |
| `warehouse_dispatch_id` | INT → warehouse_dispatches, SET NULL | Jen objednávka: běh expedice do skladu, ze kterého vznikla (migrace 082, CHECK `nakupni_doklady_expedice_jen_objednavka`). Částečný UNIQUE = k běhu nejvýš jedna |
| `rozpad_at` | TIMESTAMPTZ | Jen objednávka zboží: kdy dostala rozpad do objednávek a skladu, i prázdný (migrace 093). NULL = rozpad doplní tik obchodu |
| `created_by`, `modified_by` | INT → users, SET NULL | Audit |

Indexy: `(druh, created_at DESC, id DESC)`, `crm_company_id`, `nabidka_id`
a `warehouse_dispatch_id` (částečné).

### `nakupni_doklady_polozky`
`doklad_id` (CASCADE), `poradi`, `nazev`, `kod`, `pocet` NUMERIC(12,3) > 0,
`jednotka`, `cena_za_jednotku` NUMERIC(14,2) (prázdná = bez ceny, u poptávky
vždy), `poznamka`. Součty se počítají, neukládají. Uložení přepíše řádky celé.

### `nakupni_doklady_udalosti`
Historie: `druh` (`zalozen`, `uprava`, `stav`, `navazani`, `priloha`), `text`,
`detail` JSONB, `created_by`, `created_at`.

### `nakupni_doklady_faktury`
Přijaté faktury k vydaným objednávkám zboží (migrace 083, M:N): `doklad_id`
(→ nakupni_doklady, CASCADE), `invoice_id` (→ accounting_invoices, CASCADE),
`created_by` (→ users, SET NULL), `created_at`, PK `(doklad_id, invoice_id)`,
index `invoice_id`. Vazební tabulka bez `id`. Druhy (jen vydaná objednávka,
jen přijatá faktura) hlídá aplikace; objednávku s fakturou aplikace smazat
nedovolí, smazaná faktura vazbu vezme. Faktura z ní dostává položky
objednávek a příjemka se z nich předvyplní.

### `nakupni_doklady_objednavky`
Přijaté objednávky e-shopu, které vydaná objednávka kryje (migrace 082):
`doklad_id` (→ nakupni_doklady, CASCADE), `order_id` (→ shop_orders, CASCADE),
`created_at`, `kody_zbytku` TEXT[] NOT NULL DEFAULT `'{}'`, `smisena` BOOLEAN
NOT NULL DEFAULT FALSE (obě migrace 099), PK
`(doklad_id, order_id)`, index `order_id`. Vazební tabulka bez
`id`. Plní ji vydaná objednávka z expedice a hromadná akce Objednat
u dodavatele (E2, `src/objednat-u-dodavatele.js`); detail objednávky z ní ukazuje
„U dodavatele“, hledání nákupu hledá i podle čísla přijaté objednávky. Ze stavu
navázané vydané objednávky se u e-shopů s vypnutým `shops.expedice_objednavka`
odvozuje stav skladu objednávky (Objednáno do skladu, Připraveno k odeslání,
`src/expedice.js`); nic se při tom nezapisuje. `kody_zbytku` neprázdné =
objednávka je na VO jen kvůli zbytku balení těch kódů řádků (velkými písmeny;
`navazZbytky` před přepnutím Dílny, `prevedZbytek` po něm, další kód se
přidá), prázdné = vazba s celým zbožím (ručně, z expedice Toneráčku,
zakládaná VO; stávající řádky po migraci). `smisena` má smysl jen u zbytkové
vazby: TRUE = objednávka měla vazbu s celým zbožím na nezrušenou VO, když
akce Objednat u dodavatele vazbu zapisovala (`navazZbytky`, `prevedZbytek`)
nebo když běh akce s objednávkou skončil (`oznacSmisene` pro objednávky,
které běh zamyká), ať ta VO vznikla dřív, v témže běhu, nebo později; jednou
TRUE zůstane. FALSE = čistě zbytková, i po ručním přidání objednávky k VO,
dokud s ní akce znovu nic nezapíše. U zbytkové vazby se za „u dodavatele“
počítají jen řádky jejích kódů a vazba platí, když má objednávka aspoň jednu
vazbu s celým zbožím na nezrušenou VO, nebo žádnou vazbu s celým zbožím nemá
a vazba není smíšená (`ucinnaVazbaSql`); po zrušení i smazání vlastní VO je
smíšená objednávka zase K objednání. Když jí pak akce nic do nové VO nedá,
změní její zbytkové vazby na nezrušené VO, které bez vlastní VO neplatí, na
celé (`zbytkyNaCele`, příznak zmizí).

### `nakupni_doklady_rozpad`
Rozpad vydané objednávky zboží do přijatých objednávek a skladu (migrace 093,
rozhodnutí majitele 14. 12. 2026, `src/rozpad-nakupu.js`): `doklad_id`
(→ nakupni_doklady, CASCADE), `kod` (kód řádku velkými písmeny; řádky VO se
při uložení přepisují, proto ne id řádku), `sklad_polozka_id` (→ sklad_polozky,
RESTRICT), `order_id` (→ shop_orders, CASCADE; NULL = zbytek do skladu),
`pocet` INT > 0, `created_by`, `created_at`. UNIQUE NULLS NOT DISTINCT
`(doklad_id, kod, sklad_polozka_id, order_id)`, indexy `order_id` (částečný)
a `sklad_polozka_id`. Bez `id`. Kusy objednávky, která zanikla (storno, čeká
na platbu, platba se nezdařila), se při čtení počítají do skladu. Návrh dělá
tik obchodu z navázaných objednávek (`nakupni_doklady_objednavky`), uložení
řádků VO přepočítá zbytek. Kontrola dodávky Dorazilo (`src/dodavka-nakupu.js`)
rozpad při uzavření VO zkrátí na to, co objednávky dostaly, a zbytek přepočítá
z přijatého. Migrace 093 přidala i `obchod_problemy.druh` `dodavka-chybi`
(VO uzavřená bez části zboží, předmět `vo:<id>`).

Přílohy: `attachments.nakupni_doklad_id` (CASCADE) s indexem
`(nakupni_doklad_id, sort_order)`. Přístup: klíče `ucetnictvi.vydane-poptavky`,
`ucetnictvi.prijate-nabidky` (migrace 068) a `ucetnictvi.vydane-objednavky-zbozi`
(migrace 080) převzaly uložené hodnoty `ucetnictvi.prijate-faktury`
(`ON CONFLICT DO NOTHING`).

---

## Katalog a sklad e-shopů

Obchod → Katalog, Sklad a Nastavení obchodu (migrace 070 a 071, rozhodnutí
majitele 9. 12. 2026, první uživatel Osami). Jen nové tabulky: `shops`,
`shop_orders`, `shop_order_items` ani `attachments` se nemění a na objednávky
nevede žádný cizí klíč (`order_id` je TEXT; smazanou objednávku pozná
dorovnání). Na `shops` vedou jen `shop_katalog` a `shop_sklad`, přidané
posledním příkazem migrace. E-shop bez řádku v `shop_katalog` / `shop_sklad`
(Toneráček, Dílna) jede beze změny. Ceny jsou v celých Kč s DPH.

### `shop_katalog`
Brána katalogu, 1:1 se `shops` (CASCADE); chybějící řádek = katalog vypnutý.
`aktivni` + `aktivni_od` (první zapnutí, neposouvá se), `prodej_zastaven`
(nouzové zastavení pokladny, API vrací 503), `verze` (ETag katalogu, zvyšuje
ji každá změna), mantinely pokladny `doprava_max_kc` (200), `dobirka_max_kc`
(100), `sleva_max_pct` (0), `max_kusu_polozky` (3) ≤ `max_kusu_objednavky` (5).

### `katalog_kolekce`, `katalog_produkty`
Kolekce: `slug` (UNIQUE v e-shopu), `nazev`, `popis`, `poradi`, `zverejneno`.
Produkt: `sku` (velká písmena, ne `DOPRAVA`/`DOBIRKA`/`SLEVA-REG`/`PRACE`,
UNIQUE v e-shopu), `slug`, `nazev`, `nazev_na_doklad`, `kratky_popis`, `popis`
(prostý text), `cena` (1–10 000 000), `zverejneno` (CHECK: jen s cenou
a `poprve_zverejneno_at`), `poradi`. Kolekce musí patřit témuž e-shopu
(složený cizí klíč `(kolekce_id, shop_id)`).

### `katalog_ceny`, `katalog_parametry`, `katalog_obsah`
Historie cen (jen přibývá; nejnižší cena za 30 dní), parametry název–hodnota,
obsah sady (`nazev`, `delka_cm`, `pocet`). Parametry a obsah uložení produktu
přepíše celé.

### `katalog_fotky`, `katalog_fotky_soubory`
Fotka produktu (`druh`, `popisek` = alt text, `poradi`, `zdroj_sha256` UNIQUE
v produktu, `master` v `data/katalog/master/`) a její zpracované velikosti
(`nazev` = 32 hex obsahu + šířka, `typ` WebP/JPEG) v `data/katalog/fotky/`.
Ne `attachments` ani `data/media`.

### `katalog_udalosti`
Historie katalogu: `druh` (`zalozen`, `uprava`, `cena`, `zverejneni`, `skryti`,
`fotka`, `kolekce`, `smazan`, `nastaveni`), `text`, `detail` JSONB, autor.

### `pokladna_objednavky`
Objednávky z `POST /api/eshop/objednavky`: PK `(shop_id, klic)` =
idempotenční klíč webu, `otisk` těla, `order_id` (UNIQUE), `celkem` (ověřený
součet, mění ho jen `…/platba`; CHECK: s `order_id` vždy, ≥ 1),
`dokoncuje_od` / `dokonceno_at` (kroky po commitu: CRM, zálohovka, push).

### `shop_sklad`
Přepínač skladu, 1:1 se `shops` (CASCADE); chybějící řádek = vypnuto.
`rezim` (`vypnuto`, `soubeh`, `ostry`), `sledovat_od` (první zapnutí, nikdy se
neposouvá; CHECK: zapnutý režim ho má), `vypnuto_od`, lhůty `lhuta_karty_min`
(120, 90–1440, ≤ strop), `max_drzeni_karty_h` (24), `lhuta_prevodu_dni` (7,
NULL = bez lhůty).

### `sklad_polozky`, `sklad_vazby`
Skladová karta = jeden fyzický druh zboží (`kod` UNIQUE, `nazev`, `aktivni`);
e-shop nezná. Vazba `(shop_id, sku, sklad_polozka_id)` × `pocet`: kterou kartu
SKU e-shopu prodává (Osami 1:1, multipack více řádků).

### `sklad_doklady`, `sklad_pohyby`, `sklad_inventury_radky`
Hlavička ručních pohybů: `cislo` (`PR`/`IV`/`VR`/`OP` z `dalsi_interni_cislo`),
`druh`, `order_id` (jen vratka), `nakupni_doklad_id` (→ nakupni_doklady, SET
NULL), `dodavatel`, `vedlejsi_naklady`, `idempotentni_klic` (UNIQUE).
Kniha pohybů je **jediný způsob, jak se mění zásoba**, řádky jen přibývají:
`druh` (`prijem`, `vratka` kladné; `vydej` záporný; `inventura`, `oprava`),
`nakupni_cena` NUMERIC(14,4) za kus bez DPH vč. podílu vedlejších nákladů (jen
příjem, pod 1 000 000), `doklad_id` nebo `rezervace_id`, `idempotentni_klic`
(UNIQUE, např. `vydej:rez:<id>`). Inventura si ukládá řádky
`na_sklade_pred`, `vydano_odeslane`, `napocitano`.

### `sklad_objednavky`, `sklad_potreby`, `sklad_rezervace`
Sledované objednávky (`zdroj` pokladna / dorovnání, `objednavka_at` pro
pořadí, `videny_stav`, `drzet_do` u nezaplacené karty nebo převodu,
`uvolneno_lhutou`), potřeba po kartách (zapíše se jednou z položek a vazeb)
a rezervace v kolech: `stav` `aktivni` (krytý kus), `chybi` (nekrytý),
`vydana` (výdej zapsaný, `vraceno` ≤ `mnozstvi`), `uvolnena` (`uvolneno_duvod`
storno / smazána / lhůta). Nejvýš jeden nevydaný řádek na objednávku × kartu
(částečný UNIQUE). Stav karty se neukládá: na skladě = Σ pohybů, dostupné =
na skladě − aktivní − chybí.

### `obchod_problemy`, `obchod_dorovnani_beh`
Nesoulady katalogu a skladu k vyřešení člověkem (`druh`, `predmet`; nejvýš
jeden otevřený stejného druhu a předmětu), `push` + `push_odeslan_at` =
outbox upozornění, která odcházejí až po commitu. Puls dorovnání (jediný
řádek `id = 1`) pro patičku administrace.

Přístup: klíče `obchod.katalog` a `obchod.sklad` (defaultDeny) dostali při
migraci aktivní správci (`ON CONFLICT DO NOTHING`).

### `slevove_kody`, `slevove_kody_objednavky` (migrace 074)
Slevové kódy e-shopů (Obchod → Slevové kódy, `src/slevove-kody.js`). Kód
(4–30 znaků `A–Z 0–9 -`, CHECK) je unikátní v e-shopu navždy, i po ukončení
a vypršení. `procent` 1–50, `platnost_od` ≤ `platnost_do` (DATE, pražské
dny včetně), `ukonceno_at`/`ukoncil` = ukončen ručně dřív; nic se nemaže.
`slevove_kody_objednavky` (`order_id` PK = `shop_orders.id` bez cizího
klíče, `slevovy_kod_id`) zapisuje `POST /api/eshop/orders` s polem
`slevovyKod`. Schválně ne sloupec v `shop_orders`: `/api/toneracek` vrací
objednávky jako `SELECT o.*`. Právo `obchod.slevy` (defaultDeny) migrace
zkopírovala z `obchod.nastaveni`.

### Sklad podle faktur (migrace 072)
Rozhodnutí majitele 10. 12. 2026: příjem podle přijatých faktur, výdej
výdejkou podle vystavené faktury objednávky, všude. Migrace mění jen tabulky
z 071, bez cizích klíčů:

- `shop_sklad.rezim` navíc `evidence` (Dílna, Toneráček: nic nerezervuje ani
  neodmítá, web se nemění) a `faktury_od` DATE = den inventury, od kterého se
  počítají faktury (CHECK: Evidence ho má; dřív zapnutý sklad dostal den
  `sledovat_od`).
- `sklad_polozky.kod_dodavatele` (≤ 60, index na `upper()`): kód zboží
  u dodavatele pro párování řádků přijaté faktury.
- `sklad_doklady.druh` navíc `vydej` (výdejka `VY`), `faktura_id` TEXT bez FK
  (příjemka → přijatá faktura, výdejka → vystavená). CHECKy: výdejka má
  objednávku i fakturu, faktura jen u příjemky a výdejky, objednávka jen
  u vratky a výdejky; nejvýš jedna výdejka na objednávku (částečný UNIQUE),
  takže opravná faktura nic nevydá podruhé.
- `obchod_problemy.druh` navíc `faktura-smazana` (doklad, jehož faktura
  zmizela a výdejka se nemá na co přepojit).

### Sortiment Dílny a Toneráčku (migrace 075)
Katalogy Dílny a Toneráčku v One SEIL (rozhodnutí majitele 10. 12. 2026, dřív
v Airtable) ve tvaru, který weby znají ze svého schématu
(`src/sortiment.js`). Cizí klíče jen na `shops`, `users` a mezi tabulkami
sortimentu; smazání e-shopu vezme sortiment i historii.

- **`sortiment_eshopu`** (PK `shop_id` → shops, CASCADE): `schema_webu`
  `dilna` / `toneracek`; `api` (GET `/api/eshop/sortiment` vydává data);
  `verze` (ETag, roste s každou změnou dat, ne s importem beze změny);
  `modified_by`, `modified_at`. Z přechodu z Airtable zbyly `zdroj`
  (`airtable` / `one-seil`; oba e-shopy mají od 18. 12. 2026 `one-seil` a čte
  ho už jen `src/plan-nakupu.js`), `prepnuto_at` (kdy) a `import_at` (poslední
  import z Airtable). Nový řádek: `zdroj = 'one-seil'` a `prepnuto_at`, výchozí
  hodnota sloupce je pořád `airtable`.
- **`sortiment_zaznamy`** (PK `(shop_id, id)`, `shop_id` → sortiment_eshopu,
  CASCADE): `id` ID záznamu (CHECK `rec` + 14 znaků, tvar z Airtable mají
  i nové záznamy), `tabulka` klíč tabulky schématu, `pole` JSON objekt podle
  klíčů schématu (CHECK objekt, nejvýš 100 000 znaků), `poradi` pořadí
  v tabulce (hledání na webu Toneráčku na něm závisí, nové záznamy jdou na
  konec), `vytvoreno`, `zmeneno`. Indexy `(shop_id, tabulka, poradi, id)`
  a `(shop_id, upper(btrim(pole->>'sku')))` pro živé dotazy podle SKU.
- **`sortiment_udalosti`**: `druh` `import` / `zalozeni` / `uprava` /
  `smazani` / `nastaveni`, `zaznam_id` bez FK (přežije smazání záznamu),
  `text` (≤ 500), `detail` JSONB (u importu počty a nejčastěji měněná pole),
  `created_by` → users (SET NULL).

Ceny konkurence (migrace 105, `src/konkurence.js`):

- **`konkurence_eshopy`**: `shop_id` → sortiment_eshopu (CASCADE), `domena`
  (UNIQUE s e-shopem), `mapa_at` čtení mapy webu, `zkuseno_at` a `chyba`
  posledního běhu.
- **`konkurence_stranky`**: stránky, které můžou být naše zboží: `url`,
  `poradi` čtení, `nazev`, `znacka`, `ean`, `cena` (s DPH), `skladem`,
  `zkuseno_at` poslední pokus, `precteno_at` poslední přečtená cena.
- **`konkurence_vazby`** (PK `(stranka_id, zaznam_id)`): záznam sortimentu,
  který stránka prodává, a `zpusob` `ean` / `kod` / `nazev`.

---

## Marketing

Data pro sekci Marketing (migrace 042): napojení e-shopů na reklamní
platformy, běhy nočního stahování, denní statistiky a ručně zadané náklady.
Všechno **per e-shop** (`shop_id`), nic se mezi e-shopy nemíchá. Tržby,
marže a kanál objednávky se počítají ze `shop_orders` / `shop_order_items`
(atribuce a `cost_price` výš), tabulky tady nesou jen to, co přijde
z platforem nebo z ručního zadání.

### `marketing_sources`
Napojení e-shopu na platformu, jeden řádek na `(shop_id, platform)`
(UNIQUE). Google (`ga4`, `google_ads`, `search_console`, `merchant`) jede
přes firemní service account z `GOOGLE_SERVICE_ACCOUNT_JSON`, tady je jen
ID; Sklik, Heureka a Meta mají tajemství šifrované v databázi.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `shop_id` | INT → shops (CASCADE) | |
| `platform` | TEXT | `ga4` / `google_ads` / `search_console` / `merchant` / `sklik` / `heureka` / `meta` / `eshop` (CHECK). Zboží.cz vlastní zdroj nemá – jeho statistiky jsou od října 2026 jen ve Skliku, zapisuje je adaptér `sklik` |
| `active` | BOOL | Vypnutý zdroj sync přeskočí |
| `external_id` | TEXT | ID na straně platformy (property GA4, zákaznické číslo Ads, web v Search Console, účet Merchant, účet Sklik, `act_…` Meta); u `eshop` prázdné (bere se `shops.url`) |
| `parent_external_id` | TEXT | Nadřazené ID: `premiseId` provozovny pro Seznam Nákupy, MCC u Google Ads |
| `secret_enc` | TEXT | Token / API klíč platformy šifrovaný AES-256-GCM klíčem `MARKETING_SECRETS_KEY`; prázdné u Googlu |
| `secret_fingerprint`, `secret_set_at` | TEXT, TIMESTAMPTZ | Otisk tajemství pro nastavení (prvních 8 znaků SHA-256) a kdy bylo uloženo |
| `since` | DATE | Od kdy stahovat při prvním běhu (strop 400 dní); NULL = jen okno 14 dnů |
| `last_run_at`, `last_ok_at`, `last_error` | TIMESTAMPTZ, TIMESTAMPTZ, TEXT | Poslední pokus, poslední úspěch, text poslední chyby |
| `created_at`, `modified_at` | TIMESTAMPTZ | |

### `marketing_sync_runs`
Jeden běh stažení statistik ze zdroje. Zároveň zámek (vzor
`warehouse_dispatches`): řádek vzniká před prací, opakování po chybě je
`attempt + 1` na témže řádku.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `source_id` | INT → marketing_sources (CASCADE) | |
| `shop_id`, `platform` | INT → shops, TEXT | Zkopírované ze zdroje kvůli výpisům bez JOINu |
| `kind` | TEXT | `auto` (noční scheduler) / `rucni` |
| `run_date` | DATE | Pražské datum běhu |
| `status` | TEXT | `probiha` / `hotovo` / `chyba`; `probiha` déle než 30 minut = přerušený běh |
| `attempt` | INT | Kolikátý pokus (backoff 10, 20, 30 minut, nejvýš 6) |
| `permanent` | BOOL | Chyba, kterou opakování nespraví (401, 403, špatné ID) – čeká na obsluhu |
| `from_date`, `to_date` | DATE | Stahované okno (zpravidla posledních 14 dnů do včerejška) |
| `rows_saved` | INT | Zapsané řádky `marketing_daily_stats` |
| `error` | TEXT | Text chyby posledního pokusu (do 500 znaků) |
| `started_by` | INT → users | U ručního spuštění |
| `started_at`, `finished_at` | TIMESTAMPTZ | |

Dva částečné unikátní indexy: `(source_id, run_date) WHERE kind = 'auto'`
(jeden automatický běh na zdroj a den) a `(source_id) WHERE status =
'probiha'` (nejvýš jeden rozběhnutý běh na zdroj).

### `marketing_daily_stats`
Denní statistiky platforem; jeden řádek na `(shop_id, platform, date,
segment_kind, segment)` (UNIQUE). **`segment_kind = ''` je denní součet
platformy a jen ten vstupuje do KPI** (PNO, ROAS); rozpady jsou doplňkové
a sčítat je s celkem by náklady zdvojilo. Typované metriky, ne JSONB –
každá platforma vyplní svou část, zbytek nechá `0`. Sync přepisuje okno
14 dnů (`DELETE` okna + `INSERT` v jedné transakci).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGSERIAL PK | |
| `shop_id` | INT → shops (CASCADE) | |
| `platform` | TEXT | `ga4` / `google_ads` / `search_console` / `merchant` / `sklik` / `zbozi` / `heureka` / `meta` / `eshop` (CHECK) |
| `date` | DATE | Den v pásmu účtu platformy, u e-shopu a objednávek pražský |
| `segment_kind` | TEXT | `''` / `campaign` / `channel` / `query` / `page` / `country` / `product` / `device` (CHECK; `device` od migrace 084) |
| `segment` | TEXT | Hodnota segmentu (název kampaně, kanál, dotaz, cesta, země, produkt, zařízení `desktop`/`mobile`/`tablet`); u součtu prázdné. Produkt: Google Ads ID položky malými písmeny, Heureka „ID název“ (stránka Marketing → Produkty páruje bez ohledu na velikost) |
| `cost`, `cost_with_vat` | NUMERIC(12,2) | Náklady v CZK **bez DPH**; s DPH jen tam, kde je platforma posílá (Heureka) |
| `impressions`, `clicks` | INT | Zobrazení (Heureka je neposílá) a kliknutí |
| `conversions`, `conversion_value` | NUMERIC(12,2) | Konverze a jejich hodnota podle platformy – jen pro porovnání, zdroj pravdy jsou objednávky |
| `sessions`, `total_users`, `view_item`, `add_to_cart`, `begin_checkout`, `purchase`, `purchase_revenue` | INT / NUMERIC | GA4: relace, uživatelé a trychtýř; nákupy jen pro porovnání (bez souhlasu je GA4 nevidí) |
| `new_users`, `engaged_sessions`, `engagement_seconds` | INT | GA4 (migrace 084): noví uživatelé, zapojené relace a doba zapojení v sekundách. Sčitatelné součty, míra zapojení = `engaged_sessions / sessions` až při čtení. Dny synchronizované před 084 mají nuly, dokud je nepřepíše synchronizace historie – přehled proto počítá míry jen ze dnů, kde je denní součet GA4 nenulový v některém z těchto sloupců |
| `position_sum` | NUMERIC(14,2) | Search Console: Σ pozice × zobrazení; průměrná pozice = `position_sum / impressions` |
| `approved_items`, `disapproved_items` | INT | Merchant Center: schválené a zamítnuté položky feedu ke dni |
| `searches`, `searches_no_result` | INT | E-shop: hledání a hledání bez výsledku za den (z `GET /api/marketing/statistika`) |
| `carts_abandoned`, `carts_value` | INT, NUMERIC(12,2) | E-shop: opuštěné košíky za den a jejich hodnota v CZK s DPH |
| `run_id` | INT → marketing_sync_runs (SET NULL) | Běh, který řádek zapsal |
| `created_at` | TIMESTAMPTZ | Čas posledního přepisu |

Index `(shop_id, date)` pro součty za období.

### `marketing_manual_costs`
Ručně zadané náklady za období (před napojením API, při výpadku). Do KPI
se rozpočítají rovnoměrně po dnech; když pro tutéž platformu a den existují
i řádky z API, přehled varuje. Heureka tu je jen jako záloha – má API
s náklady (napojuje se až ve 4. kroku nasazení), ručně se zadává jen do
jeho napojení nebo při výpadku a při překryvu s API platí totéž varování.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `shop_id` | INT → shops (CASCADE) | |
| `platform` | TEXT | `google_ads` / `sklik` / `zbozi` / `heureka` / `meta` / `ostatni` (CHECK) |
| `date_from`, `date_to` | DATE | Období včetně obou dnů; CHECK `date_to >= date_from` |
| `amount` | NUMERIC(12,2) | Částka za celé období v CZK bez DPH; CHECK `>= 0` |
| `note` | TEXT | |
| `invoice_id` | TEXT → accounting_invoices (SET NULL) | Přijatá faktura, ze které náklad je (`accounting_invoices.id` je TEXT) |
| `receipt_id` | INT → receipts (SET NULL) | Účtenka |
| `created_by` | INT → users | |
| `created_at` | TIMESTAMPTZ | |

### `marketing_feedy`
Produktové feedy e-shopu, které One SEIL kontroluje (migrace 073,
`src/marketing/feedy.js`), a stav posledního stažení. Jeden řádek na
`(shop_id, kanal)` (UNIQUE). Nic se nezakládá samo – feed zapíná obsluha
v nastavení e-shopu.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `shop_id` | INT → shops (CASCADE) | |
| `kanal` | TEXT | `google` / `meta` / `heureka` / `zbozi` (CHECK) |
| `active` | BOOL | Vypnutý feed se nestahuje ani neukazuje ve výpisu položek |
| `url` | TEXT | Vlastní adresa; `''` = `{shops.url}/api/feed/{kanal}` |
| `last_run_at`, `last_ok_at`, `last_error` | TIMESTAMPTZ, TIMESTAMPTZ, TEXT | Poslední pokus, poslední úspěšné stažení a přečtení, text poslední chyby (`''` po úspěchu) |
| `polozek` | INT | Počet položek (unikátních ID) při posledním úspěchu; NULL = ještě nikdy |
| `chyb`, `varovani` | INT | Počet položek se závažností 2 a 1 v posledním snímku |
| `velikost`, `trvani_ms`, `stari_s` | INT | Bajty, doba stažení a stáří feedu podle hlavičky `X-Feed-Age` (NULL, když ji e-shop neposílá) |
| `merchant_zamitnuto`, `merchant_omezeno`, `merchant_at` | INT, INT, TIMESTAMPTZ | Jen Google: položky zamítnuté a omezené v Merchant Center a kdy se stav naposledy načetl; NULL = Merchant nenapojený |
| `created_at`, `modified_at` | TIMESTAMPTZ | `modified_at` mění jen uložení nastavení |

### `marketing_feed_behy`
Jeden běh kontroly feedů e-shopu (všechny zapnuté feedy najednou). Zároveň
zámek jako `marketing_sync_runs`: částečné unikátní indexy `(shop_id,
run_date) WHERE kind = 'auto'` a `(shop_id) WHERE status = 'probiha'`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `shop_id` | INT → shops (CASCADE) | |
| `kind` | TEXT | `auto` / `rucni` (CHECK) |
| `run_date` | DATE | Pražské datum běhu |
| `status` | TEXT | `probiha` / `hotovo` / `chyba` (CHECK) |
| `attempt`, `permanent` | INT, BOOL | Kolikátý pokus; chyba, kterou opakování nespraví (404, 401/403, blokace Cloudflarem) |
| `error` | TEXT | Chyby feedů, které se nepovedly (do 500 znaků) |
| `souhrn` | JSONB | `{ kanaly: { google: { stav, polozek, predtim, chyb, varovani, problemy: { kód: počet }, … } }, merchant: { polozek } nebo { chyba } }` |
| `started_by` | INT → users (SET NULL) | U ručního spuštění |
| `started_at`, `finished_at` | TIMESTAMPTZ | |

### `marketing_feed_polozky`
Poslední snímek každého feedu s nálezy kontroly; úspěšné stažení řádky feedu
nahradí v jedné transakci, neúspěšné je nechá. PK `(feed_id, sku)`, index
`(shop_id, lower(sku))` pro párování s objednávkami a reklamními daty.

| Sloupec | Typ | Popis |
|---|---|---|
| `feed_id` | INT → marketing_feedy (CASCADE) | |
| `shop_id` | INT → shops (CASCADE) | |
| `kanal` | TEXT | Kopie z feedu (CHECK jako výš) |
| `sku` | TEXT | ID položky ve feedu (`g:id`, `ITEM_ID`) = SKU varianty v objednávkách |
| `ve_feedu` | BOOL | `FALSE` = zboží prodané za posledních 90 dní, které ve feedu chybí (název z objednávky) |
| `nazev`, `kategorie` | TEXT | Název a kategorie z feedu (Google `product_type`, srovnávače `CATEGORYTEXT`) |
| `cena` | NUMERIC(12,2) | Cena s DPH (u Googlu platná akční); NULL = chybí nebo nečitelná |
| `dostupnost` | TEXT | `skladem` / `na_objednavku` / `predprodej` / `nedostupne` / `nezname` / `''` |
| `ean`, `obrazek`, `odkaz` | TEXT | |
| `problemy` | TEXT[] | Kódy nálezů (`PROBLEMY` v `src/marketing/feed-kontroly.js`) |
| `zavaznost` | SMALLINT | Nejvyšší závažnost nálezů: 0 nic nebo informace, 1 varování, 2 chyba (CHECK 0–2) |
| `detail` | JSONB | Doplňky nálezů: `referencniCena` a `referencniKanal`, `vyskytu`, `prodano { kusu, objednavek, posledni }`, `mena`; `skupina` = `item_group_id` (skupina variant pro stránku Produkty) |
| `merchant_stav`, `merchant_problemy` | TEXT, JSONB | Jen Google: `schvaleno` / `zamitnuto` / `omezeno` / `ceka` / `nezname` a problémy z Merchant Center `[{ kod, popis, detail, atribut, zavaznost, kontext, odkaz }]` |

### `marketing_kampane`
Poslední stav kampaní Google Ads, Skliku (i kampaní Zboží) a Mety pro stránku
Marketing → Návrh rozpočtu (migrace 077). Plní ho úspěšný běh synchronizace
platformy (`obnovKampane` v `src/marketing/sync.js`), který řádky platforem
adaptéru nahradí celé v jedné transakci; selhání stavu běh nepokazí a nechá
předchozí stav. Statistiky po dnech zůstávají v `marketing_daily_stats`
a s kampaní se párují podle platformy a názvu (`segment`). UNIQUE
`(shop_id, platform, kampan_id)`, kaskáda se smazáním e-shopu.

| Sloupec | Typ | Popis |
|---------|-----|-------|
| `shop_id` | INT FK → shops | |
| `platform` | TEXT | `google_ads` / `sklik` / `zbozi` / `meta` (CHECK) |
| `kampan_id` | TEXT | ID kampaně v platformě |
| `nazev`, `typ` | TEXT | Název (jako segment statistik, prázdný → „Kampaň {id}“) a typ kampaně malými písmeny (Google kanál, Sklik typ, Meta cíl) |
| `stav`, `stav_platformy` | TEXT | `aktivni` / `pozastavena` / `jiny` (CHECK) a původní hodnota platformy |
| `denni_rozpocet` | NUMERIC(12,2) | Denní rozpočet v Kč bez DPH; NULL = platforma ho na kampani nemá (rozpočet na období, Meta bez CBO a bez denních rozpočtů sestav) |
| `sdileny_rozpocet` | BOOLEAN | Google sdílený rozpočet víc kampaní – návrh ho nemění ani nesčítá |
| `ztrata_rozpoctem` | NUMERIC(6,4) | 0–1 za `statistiky_od`–`statistiky_do`: Google `search_budget_lost_impression_share`, Sklik `exhaustedBudgetShare` (podíl dní s vyčerpaným rozpočtem); NULL = nehlásí (Meta, Performance Max) |
| `statistiky_od`, `statistiky_do` | DATE | Rozsah, za který je ztráta (posledních 28 dní do včerejška) |
| `aktualizovano` | TIMESTAMPTZ | Kdy stav uložil běh synchronizace |

### `emailing_kontakty`
Publikum Marketing → Emailing nahrané z CSV (migrace 089,
`src/emailing-publikum.js`): zákazníci a odběratelé starých systémů, kteří
v One SEILu nemají objednávky. PK `(shop_id, zdroj, email)`, nahrání téhož
štítku řádky přepíše; index `(shop_id, email)`, kaskáda se smazáním
e-shopu. Odhlášené adresy se sem nezapisují, jdou do `rozesilky_adresy`
(zdroj `import`). Tabulky rozesílek z migrace 088 (`rozesilky`,
`rozesilky_prijemci`, `rozesilky_adresy`, `automaticke_emaily`,
`emaily_po_objednavce`) popisuje moduly.md v sekci Marketing → Emailing.

| Sloupec | Typ | Popis |
|---------|-----|-------|
| `shop_id` | INT FK → shops (CASCADE) | |
| `email` | TEXT | Malými písmeny (CHECK) |
| `jmeno` | TEXT | |
| `zdroj` | TEXT | Štítek nahrání, např. „Starý obchod 2016–2023“ (neprázdný, CHECK); podle něj jde nahrání smazat |
| `objednavek` | INT | Počet objednávek ve starém systému, ≥ 0; > 0 = patří do segmentu Všichni zákazníci |
| `posledni_objednavka` | DATE | |
| `souhlas_at` | TIMESTAMPTZ | Datum udělení souhlasu s novinkami; vyplněné = segment Se souhlasem |
| `firma` | BOOL | Zákazník je firma (IČO, název firmy) |
| `nahrano_at`, `nahral` | TIMESTAMPTZ, INT FK → users | Kdo a kdy soubor nahrál |

Migrace 089 zároveň rozšířila CHECK `rozesilky.segment` na `pletarky`,
`zakaznici`, `souhlas` a `rozesilky_adresy.zdroj` o `import`.

---

## CRM

### `crm_companies`
Firmy (zákazníci, dodavatelé, …).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `name` | TEXT | |
| `company_type` | TEXT | Zákazník / Dodavatel / Partner / Jiný |
| `ico`, `dic` | TEXT | |
| `address`, `city`, `zip`, `country` | TEXT | |
| `phone`, `email`, `website` | TEXT | |
| `billing_email` | TEXT | Fakturační e-mail, víc adres oddělených čárkou: faktury a upomínky přednostně sem, prázdné = `email` (migrace 059) |
| `notes` | TEXT | |
| `created_at` | TIMESTAMPTZ | |

### `crm_contacts`
Fyzické osoby.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `first_name`, `last_name` | TEXT | |
| `email` | TEXT | UNIQUE |
| `phone` | TEXT | |
| `company_id` | TEXT → crm_companies | Volitelné |
| `address`, `city`, `zip`, `country` | TEXT | |
| `notes` | TEXT | |
| `created_at` | TIMESTAMPTZ | |

### `crm_contact_shops`
Zákaznický účet kontaktu v jednom e-shopu napojeném přes `/api/eshop`
(od migrace 040; účty Toneráčku jsou v `crm_contacts`). Řádek vzniká i pro
hosta z objednávky (`is_registered = FALSE`). Primární klíč
`(contact_id, shop_id)`.

| Sloupec | Typ | Popis |
|---|---|---|
| `contact_id` | TEXT → crm_contacts (CASCADE) | |
| `shop_id` | INT → shops (CASCADE) | |
| `is_registered` | BOOL | Účet v tomhle e-shopu. Výchozí `TRUE` z migrace 001 – kód zapisuje vždy výslovně |
| `registered_at` | TIMESTAMPTZ | Registrace v e-shopu (u hosta první objednávka) |
| `marketing_consent`, `notifications_consent` | BOOL | Souhlasy pro tenhle e-shop |
| `gdpr_consent_at` | TIMESTAMPTZ | Kdy dal souhlas se zpracováním údajů tomuhle e-shopu |
| `last_login` | TIMESTAMPTZ | |
| `password_backup` | TEXT | Záložní hash hesla z e-shopu (`PWDHASH:…`), ven jen přes `?withNote=1` |
| `active` | BOOL | |
| `first_name`, `last_name`, `phone`, `company_name`, `address`, `city`, `zip` | TEXT | Profil v e-shopu; `NULL` = převzít z `crm_contacts` |
| `external_id` | TEXT | Nepoužívá se |
| `modified_at` | TIMESTAMPTZ | |

Smazání řádku vezme kaskádou i profil pletařky v tomhle e-shopu (`pletarky`).

### `pletarky`
Profil pletařky Dílny k registrovanému účtu e-shopu (migrace 065, CRM →
Pletařky, `src/pletarky.js`), 1:1 k `crm_contact_shops`. Do `crm_contacts` se
kvůli pletařkám nic nepíše. Zakládá ho registrace z e-shopu
(`POST /api/eshop/pletarky`) a obsluha; pět jich 7. 12. 2026 převzal import
z Airtable.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `contact_id`, `shop_id` | TEXT, INT | UNIQUE; cizí klíč na `crm_contact_shops (contact_id, shop_id)` (CASCADE) |
| `stav` | TEXT | `spolupracuje` (výchozí, registrovaná pletařka spolupracuje hned) / `nespolupracuje` (bez slevy a poptávek, účet zůstává) |
| `email_overen_at` | TIMESTAMPTZ | Potvrzení adresy: hlásí e-shop (`/overeno`), ručně obsluha; vypnout nejde |
| `dovednosti` | TEXT[] | Kódy číselníku `DOVEDNOSTI` (kopie e-shopu) |
| `kapacita` | TEXT | Kód `1`, `2-3`, `4+` (`KAPACITY`) |
| `region`, `zkusenost`, `o_sobe`, `ico`, `firma_ares`, `vydejni_misto_id`, `vydejni_misto` | TEXT | Profil z formuláře e-shopu, `''` = nevyplněno |
| `platce_dph` | BOOL | Plátce DPH, cena práce je bez daně (migrace 109). Zaškrtává obsluha, jen s IČO, bez něj vždy FALSE |
| `souhlas_text`, `souhlas_at` | TEXT, TIMESTAMPTZ | Jak a kdy pletařka dala souhlas s registrací (podmínky spolupráce jsou v `pletarky_podminky`) |
| `registrovana_at` | TIMESTAMPTZ | Registrace profilu |
| `smazat_po` | DATE | Lhůta uchování: registrace + 2 roky. Pletařce, která odsouhlasila podmínky spolupráce, ji souhlas, výběr a dokončení zakázky posunou na 2 roky od toho dne (`prodluzLhutu()`), nikdy zpátky. Obsluha ji smí zkrátit, posunout za registraci + 2 roky a zároveň za uložené datum ne |
| `profil_smazan_at` | TIMESTAMPTZ | Záznam vyřazené pletařky po odvolání souhlasu: zůstane jen stav a lhůta, bez osobních údajů profilu; nová registrace účtu skončí `409 uz-pletarka` |
| `poznamka_obsluhy` | TEXT | Jen pro obsluhu, do e-shopu nikdy |
| `pozvanka_odeslana_at` | TIMESTAMPTZ | Poslední pozvánka k nastavení hesla |
| `zdroj` | TEXT | `formular-novy`, `formular-ucet`, `obsluha`, `import` |
| `externi_id` | TEXT | Klíč odesílatele registrace (jeden vyplněný formulář), UNIQUE se `shop_id`; opakování vrátí tentýž profil |
| `airtable_ids` | TEXT[] | Záznamy Airtable, ze kterých profil vznikl (trvale i v `pletarky_airtable`) |
| `novy_ucet` | BOOL | Registrace účet v e-shopu založila nebo povýšila z hosta; vrací se i při opakování |
| `created_by`, `modified_by` | INT → users (SET NULL) | |
| `created_at`, `modified_at` | TIMESTAMPTZ | |

Ukázky práce jsou v `attachments` (`pletarka_id`, kategorie `ukazka`),
jméno souboru má náhodnou část (`pletarka-<16 hex>`). Indexy: partial UNIQUE
`(shop_id, externi_id)`, `(shop_id, registrovana_at DESC, id DESC)`.

Přístup: klíč `crm.pletarky` v `user_access`, seed z `crm.kontakty`
(`ON CONFLICT DO NOTHING`). Oslovení pletařky poptávkami je
v `poptavky_pletarky` (migrace 066, u Poptávek), její dotazy k zakázkám
v `poptavky_otazky` (migrace 106), práce uložené v účtu
v `pletarky_reference` (migrace 107), souhlasy s podmínkami spolupráce
v `pletarky_podminky` (migrace 109) a údaje k výplatě
v `pletarky_vyplatni_udaje` (migrace 114). Smazaný řádek profilu je vezme kaskádou
i se štítky (`pletarky_stitky`) a zprávami k zakázkám (`pletarky_zpravy`).
Záznam vyřazené pletařky nechá jen oslovení bez textů a bez snímku smlouvy,
ostatní smaže taky. Smlouvy, nabídky, odmítnutí a souhlasy té, která podmínky
odsouhlasila, předtím uloží `pletarky_archiv`. Profil se proto maže jen přes
`smazatPletarku()`: smazaný účet (`crm_contact_shops`) by ho vzal kaskádou bez
archivu. S rozpracovanou zakázkou, s nevyřízenou odměnou, nebo když zrovna
odchází závazné potvrzení, smazání ani odvolání neprojde (`aktivni-zakazka`).
Nevyřízená je odměna, na kterou má pletařka nárok a nikdo o ní nerozhodl, a schválená
a nezaplacená (`maNevyrizenouOdmenu()` v `src/pletarky-odmeny.js`, stejně brání smazat
poptávku), a taky náš doklad, i zaplacený, dokud k němu nevzniklo PDF.

Odměny (`pletarky_odmeny`, migrace 114) profil přežijí i se snímkem údajů
a dokladem v Účetnictví. Kromě nich a archivu po smazaném profilu zůstane
zákaznický účet, adresa v rozesílkách
(`rozesilky_adresy`, `rozesilky_prijemci`) a u zakázky, ke které byla pletařka
vybraná, kdo ji pletl a komu šel balík s přízí: `poptavky.zhotovitel`, příjemce
v `nabidky` a `shop_orders` a věta o schválení v `nabidky_udalosti`
a `poptavky_udalosti`. Jinde nic, hlídá to `test/pletarky-archiv.test.js`, který po
smazání prohledá všechny tabulky.

### `pletarky_podminky`
Souhlasy pletařek s Podmínkami spolupráce (migrace 109,
`src/pletarky-smlouva.js`). Řádky se jen připisují a nikdy nemění: totéž znění
smí mít pletařka vícekrát, prohlášení bez IČO se opakuje každý rok. Platí
poslední podle `potvrzeno_at` a `id`. Texty všech vydaných znění drží web
e-shopu (`<odkaz na podmínky>/<verze>`). Zápis zamyká řádek profilu (`FOR UPDATE`)
a nic dalšího. Se zrušenou registrací řádky mizí, i když po pletařce zůstane záznam;
co dokládají, je i s nimi v `pletarky_archiv`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT PK | `GENERATED ALWAYS AS IDENTITY` |
| `public_id` | TEXT UNIQUE | |
| `pletarka_id` | TEXT → pletarky (CASCADE) | |
| `verze` | DATE | Datum znění podmínek |
| `potvrzeno_at` | TIMESTAMPTZ | Kdy souhlas dala; u souhlasu z e-mailu den e-mailu, ne den zápisu |
| `zdroj` | TEXT | `ucet` = odsouhlasila v účtu e-shopu, `email` = zapsala obsluha podle e-mailu (CHECK) |
| `zapsal` | INT | Kdo z obsluhy souhlas zapsal, `users.id` schválně bez cizího klíče; NULL = souhlas z účtu |
| `vlastnictvi` | BOOL | Souhlas s tím, že příze i kus patří po celou dobu obchodu (bod 4.2) |
| `prohlaseni` | BOOL | Prohlášení pletařky bez IČO (bod 13.2), platí 12 měsíců; s IČO vždy FALSE |
| `ico`, `jmeno`, `email` | TEXT | Opis z chvíle souhlasu, pozdější změna profilu je nemění |
| `created_at` | TIMESTAMPTZ | |

Index `(pletarka_id, potvrzeno_at DESC, id DESC)`.

### `pletarky_archiv`
Smlouvy, nabídky, odmítnutí a souhlasy pletařek, jejichž profil nebo poptávka už
zmizely (migrace 109, `src/pletarky-archiv.js`, CRM → Pletařky → Archiv smluv).
Jeden řádek na skutečnost. Bez cizích klíčů: má přežít smazání profilu, poptávky
i kontaktu.

Řádky vznikají v transakci mazání, dřív než se cokoli smaže, jen za pletařku,
která odsouhlasila podmínky spolupráce:

- **smazání profilu** (`archivujProfil()`): všechny její smlouvy, nabídky
  a odmítnutí, a když nějaké jsou, i souhlasy. Záznam po smazaném profilu se
  podruhé neukládá;
- **smazání poptávky** (`archivujPoptavku()`): odpovědi na ni. Poptávku se
  smlouvou smazat nejde, dokud smlouvu držíme, ať je u oslovení, nebo už tady
  (`smlouvaPoptavkyDo()`, podle `shop_id` a `poptavka_cislo`).

Den předání, převzetí a vrácené příze se u smlouvy přepíše, když je obsluha změní
až po smazání profilu (`doplnSmlouvu()`), a s ním i `uchovat_do`.

Co má lhůtu za sebou, se neuloží. Samo odsud nemizí nic, řádek po `uchovat_do`
smaže obsluha.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT PK | `GENERATED ALWAYS AS IDENTITY` |
| `public_id` | TEXT UNIQUE | |
| `druh` | TEXT | `souhlas`, `smlouva` (potvrzená zakázka), `nabidka`, `odmitnuti` (CHECK) |
| `shop_id`, `pletarka_id`, `contact_id` | INT, TEXT, TEXT | Čí řádek je, jen k dohledání, na nic neukazují |
| `jmeno`, `email`, `ico` | TEXT | Opis z profilu |
| `poptavka_cislo` | TEXT | Číslo poptávky, u souhlasu `''` |
| `kdy` | TIMESTAMPTZ | Potvrzení smlouvy, odpověď nebo souhlas |
| `data` | JSONB | Údaje podle druhu (níž), bez textu zpráv, bez fotek a bez údajů zákazníka |
| `uchovat_do` | DATE | Do kterého dne řádek smazat nejde, vždy 31. 12.: smlouva 10 let od roku, ve kterém zakázka skončila (poslední z potvrzení, upletení, předání, převzetí a zrušení), nabídka a odmítnutí 5 let od roku odpovědi, souhlas nejpozdější z jejích ostatních řádků |
| `created_at` | TIMESTAMPTZ | |

`data` podle druhu:

- `smlouva`: `potvrzeni` (snímek ze závazného potvrzení i se zodpovězenými
  dotazy, viz `poptavky_pletarky.potvrzeni`), `zmeny`, `dohoda` `{ cena, termin }`
  (co platilo naposled), `vybrana`, `zivnost`, `objednavka` (číslo), `prizePrijata`,
  `upleteno`, `predano`, `prevzato`, `zruseno`, `duvod` (kód z `DUVODY_VYMENY`),
  `prizeZpet`, `cekaSeNaPrizi` (při smazání profilu ji měla ještě u sebe). Stejně
  i u zrušené a vyměněné;
- `nabidka`: `cena`, `termin`; `odmitnuti`: nic;
- `souhlas`: `verze`, `vlastnictvi`, `prohlaseni`, `zdroj`, `zapsal`, jako
  v `pletarky_podminky`. Jméno, e-mail a IČO jsou z chvíle souhlasu.

Indexy: `(uchovat_do)`, partial `(shop_id, poptavka_cislo) WHERE druh = 'smlouva'`.

### `pletarky_reference`
Práce pletařek: co už upletly, jak si to samy uložily v účtu e-shopu
(migrace 107, `src/pletarky-reference.js`, API `…/pletarky/:userId/reference`).
Vidí je jen obsluha, na web ani k zákazníkovi nejdou. Pletařka jich má nejvýš
20, fotky jsou v `attachments` (`pletarka_reference_id`), nejvýš 6 na práci.
Limity, druhy i to, kdo smí co, hlídá aplikace.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT IDENTITY PK | |
| `public_id` | TEXT | ID v API a v adresách, 32 malých hex znaků; UNIQUE |
| `pletarka_id` | TEXT → pletarky (CASCADE) | |
| `osloveni_id` | BIGINT → poptavky_pletarky (SET NULL) | Zakázka, ze které práce vznikla (její vybraná a upletená), zapisuje se jen při založení; UNIQUE = z jedné zakázky nejvýš jedna práce. `NULL` = bez zakázky, nebo zakázka zmizela |
| `externi_id` | TEXT | ID odeslání z prohlížeče, UNIQUE s `pletarka_id`; opakování práci nezdvojí, jen přepíše text |
| `nazev` | TEXT | Neprázdný (CHECK) |
| `druh` | TEXT | Kód z `DRUHY_PRACE`: dovednosti pletařky, nebo `jine` |
| `rok` | SMALLINT | `NULL` = nevyplněný |
| `popis` | TEXT | `''` = nevyplněný |
| `created_at`, `modified_at` | TIMESTAMPTZ | `modified_at` = poslední změna textu, fotky ho nemění |

`UNIQUE (id, pletarka_id)` je cíl složeného cizího klíče z `attachments`.
Každá transakce, která sem píše, začíná zámkem řádku profilu (`pletarky`
`FOR UPDATE`), potom jdou práce a nakonec přílohy. Název a popis jsou text
pletařky, do logu ani historie nepatří.

### `pletarky_vyplatni_udaje`
Kam a na koho poslat pletařce odměnu, nejvýš jeden řádek na profil (migrace 114,
`udajeKVyplate()`, `ulozUdaje()` a `ulozVyuctovani()` v `src/pletarky-odmeny.js`).
Vyplní je pletařka v účtu e-shopu (API `…/pletarky/:userId/penezenka`), nebo
obsluha. Nic z nich nepatří do logu, historie, adresy stránky ani do chybové
hlášky. Zápis zamyká profil jen `FOR SHARE`, aby nečekal na rozesílání poptávek,
a potom tenhle řádek.

| Sloupec | Typ | Popis |
|---|---|---|
| `pletarka_id` | TEXT PK → pletarky (CASCADE) | |
| `jmeno` | TEXT | Jméno na doklad |
| `ulice`, `mesto`, `psc` | TEXT | Bez IČO bydliště, s IČO sídlo; `psc` = pět číslic bez mezery |
| `narozeni` | DATE | Datum narození na Doklad o odměně; s IČO se neukládá a s uložením IČO do profilu se smaže (`ulozPletarku()`) |
| `ucet` | TEXT | Český účet v jednom tvaru bez zbytečných nul, třeba `19-2000145399/0800` (`src/cislo-uctu.js`) |
| `iban` | TEXT | Týž účet jako IBAN bez mezer, pro QR platbu |
| `vyuctovani_at` | TIMESTAMPTZ | Od kdy za ni SEIL vystavuje vyúčtování. NULL = souhlas neplatí, bez ohledu na ostatní sloupce |
| `vyuctovani_zneni` | TEXT | Datum znění souhlasu (`YYYY-MM-DD`), texty drží web e-shopu. Zůstává i po zrušení |
| `vyuctovani_zruseno_at` | TIMESTAMPTZ | Kdy souhlas naposled zrušila; lhůta na vlastní fakturu běží nejdřív od toho dne (`fakturaDo()`) |
| `ucet_zmenen_at` | TIMESTAMPTZ | Kdy se vyplněné číslo účtu naposled změnilo na jiné. První vyplnění ani totéž číslo změna není, NULL = nikdy |
| `rada` | INT UNIQUE | Číslo pletařky v řadě vyúčtování ze sekvence `pletarky_rada_seq`, dostane ho s prvním vyúčtováním. Vydané číslo se nevrací: kdo se zaregistruje podruhé, dostane nové |
| `zmeneno_at` | TIMESTAMPTZ | Poslední změna řádku. Podle ní se pozná stránka, která ukazovala starší údaje, proto se porovnává jako text i s mikrosekundami |

### `pletarky_odmeny`
Odměny za zakázky, jeden řádek na zakázku: jedna částka, jeden doklad, jedna
platba (migrace 114, pravidla v `src/pletarky-vyplata.js`). Doklad se drží deset
let a má přežít profil, oslovení, poptávku i kontakt, proto na ně řádek ukazuje
bez cizích klíčů a nese opis všeho, co na dokladu stojí. Když se zrušená zakázka
vrátí téže pletařce (`vratitZakazku()`), `neni` u ní přestane platit (`storno`),
schválená odměna návratu brání.

Že je odměna zaplacená, v řádku nestojí: den platby se čte z pohybu v bance, se
kterým je doklad spárovaný, a teprve bez něj z `vyplaceno_dne`. Ví to jediné
místo, `vyplacenoSql()`. Stav Zaplacena ani den úhrady z POHODY platba nejsou.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGINT PK | `GENERATED ALWAYS AS IDENTITY` |
| `public_id` | TEXT UNIQUE | |
| `shop_id`, `contact_id` | INT, TEXT | E-shop a účet na webu, podle nich hledá odměny Peněženka (`src/pletarky-penezenka.js`), i po zrušení registrace |
| `pletarka_id`, `osloveni_id`, `poptavka_id` | TEXT, BIGINT, TEXT | Jen k dohledání |
| `poptavka_cislo`, `nazev` | TEXT | Číslo poptávky a co uplést |
| `stav` | TEXT | `schvalena`, `storno` (zrušená, zakázka může dostat novou), `neni` (pletařka za zakázku nic nedostane); CHECK |
| `druh` | TEXT | `doklad` (Doklad o odměně), `vyuctovani`, `faktura` (její vlastní), `drive` (zaplacená mimo Peněženku); NULL jen u řádku, který vznikl jako `neni` (CHECK) |
| `cislo`, `vs` | TEXT | Číslo dokladu a variabilní symbol: číslice čísla, u Dokladu o odměně před nimi 99. Číst odsud, číslo faktury import z POHODY přepisuje. U vlastní faktury se s jejím opraveným číslem změní, dokud není zaplacená (`upravitFakturu()`) |
| `castka`, `k_vyplate` | NUMERIC(12,2) | Odměna bez DPH a kolik přijde na účet, u plátce DPH i s daní; CHECK: ne záporné |
| `duvod` | TEXT | Proč jiná částka nebo nic. Jen pro obsluhu, do e-shopu nikdy |
| `predmet` | TEXT | Za co odměna je, jak stojí na dokladu |
| `predano` | DATE | Den předání kusu dopravci, bez něj den převzetí zákazníkem |
| `vystaveno`, `splatnost` | DATE | |
| `prijemce` | JSONB | Snímek příjemce v den schválení, vždycky aspoň `jmeno`; pozdější změna údajů ho nemění. U dokladů, které vystavuje systém, i `smlouva`: den závazného potvrzení (`potvrzena`), bez něj den, kdy zakázku dostala (`dohodnuto`). U dokladů a u vlastní faktury i `dohoda` `{ cena, termin, verze }`: co platilo naposled a znění podmínek ze závazného potvrzení, stejně jako v `pletarky_archiv` |
| `receipt_id` | INT → receipts (RESTRICT) | Účtenka s nákladem odměny (klíč v migraci 115) |
| `invoice_id` | TEXT → accounting_invoices (RESTRICT) | Přijatá faktura s nákladem odměny (klíč v migraci 116) |
| `vyplaceno_dne`, `vyplaceno_duvod` | DATE, TEXT | Den platby, kterou s dokladem spárovat nejde, a proč; u `drive` den vždycky |
| `nesouhlas_text`, `nesouhlas_at` | TEXT, TIMESTAMPTZ | Co podle pletařky v dokladu nesedí; čas NULL = nic, nebo je to vyřízené |
| `schvalil`, `schvaleno_at` | INT, TIMESTAMPTZ | Kdo řádek založil a kdy, i u `drive` a `neni`; `users.id` bez cizího klíče |
| `zrusil`, `zruseno_at`, `duvod_zruseni` | INT, TIMESTAMPTZ, TEXT | |
| `odeslano_at` | TIMESTAMPTZ | Kdy odešel e-mail s dokladem |
| `pokus_at`, `pokusu`, `chyba` | TIMESTAMPTZ, SMALLINT, TEXT | Pokusy dokončit doklad (PDF a e-mail); `pokus_at` je zároveň zábor |
| `created_at` | TIMESTAMPTZ | |

Indexy: UNIQUE `(osloveni_id)` mimo `storno` = nejvýš jedna platná odměna na
zakázku; UNIQUE `(cislo)` u dokladů, které vystavuje systém (`doklad`,
`vyuctovani`); UNIQUE `(receipt_id)` a `(invoice_id)` mimo `storno` a `drive` =
jeden doklad patří jedné odměně, jen doklad z doby před Peněženkou smí nést víc
zakázek; `(receipt_id)` a `(invoice_id)` i se zrušenými, podle nich se pozná, že
doklad k odměně patří; `(contact_id, shop_id)`, `(poptavka_id)`.

Připomínky obsluze (`tikOdmen()`) se nedvojí přes `notification_log`
(`event_type` `pletarky_odmena`, klíč `odmena:<osloveni_id>:` a `schvalit`,
`predani`, `pred:<splatnost>` nebo `den:<splatnost>`). Text je bez částky.

### `pletarky_airtable`
ID záznamů z Airtable, které převzal import pletařek 7. 12. 2026 (migrace 065),
bez osobních údajů. Řádek přežije smazání profilu. Import skončil a kód tabulku
už nečte ani nezapisuje.

| Sloupec | Typ | Popis |
|---|---|---|
| `shop_id` | INT | E-shop pletařek; PK se `airtable_id`. Záměrně bez cizího klíče na `shops` (migrace 065 na tabulky e-shopů nesahá), testy po sobě řádky mažou samy |
| `airtable_id` | TEXT | ID záznamu v Airtable |
| `pletarka_id` | TEXT → pletarky (SET NULL) | Profil, který z ID vznikl. `NULL` = profil byl v One SEIL smazán celý, nebo pozdější záznam smazaného profilu zapsaný rovnou jako smazaný; odkaz na řádek s `profil_smazan_at` = zůstal jen záznam vyřazené pletařky |
| `prevzato_at` | TIMESTAMPTZ | Kdy import záznam převzal nebo zapsal jako smazaný |

Index `(pletarka_id)`.

### `crm_contracts`
Smlouvy firmy (migrace 014), od migrace 055 i u projektu s hlídáním termínů
a SLA (`src/smlouvy.js`, detail `/crm/smlouvy/:id`).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | |
| `company_id` | TEXT → crm_companies | |
| `project_id` | TEXT → projects (SET NULL) | Projekt; bez něj smlouva celé firmy |
| `contact_id` | TEXT → crm_contacts | |
| `title`, `type`, `status` | TEXT | Stav Aktivní / Návrh / Pozastavená / Ukončená; hlídají se jen aktivní |
| `signed_date`, `start_date`, `end_date` | DATE | `end_date` prázdné = na dobu neurčitou |
| `notice_days` | INT | Výpovědní lhůta: výpověď nejpozději `end_date − notice_days` |
| `auto_renew`, `renew_months` | BOOL, INT | Po konci se smlouva posune o `renew_months` a zapíše se interakce |
| `sla_uptime` | NUMERIC(5,2) | Garantovaná dostupnost v %, na projektu proti healthchecku za 7 dní |
| `sla_response_hours`, `sla_resolution_hours`, `sla_support_hours` | INT, INT, TEXT | Reakce, vyřešení, doba podpory |
| `amount`, `currency`, `notes` | | |

---

## Projekty

### `projects`
Projekt klienta (migrace 018), vždy u firmy z CRM. Detail skládá aplikace,
fakturaci, práci a interakce (`docs/moduly.md` → Projekty).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `company_id` | TEXT → crm_companies (CASCADE) | Klient |
| `name`, `status` | TEXT | Stav: Aktivní / Pozastaveno / Dokončeno / Archivováno |
| `primary_contact_id` | TEXT → crm_contacts (SET NULL) | Kontaktní osoba; její e-mail je výchozí pro faktury ze šablon |
| `primary_contact_user_id` | INT → users (SET NULL) | Kontaktní osoba z týmu SEIL (migrace 057); vylučuje se s `primary_contact_id` (CHECK `projects_jedna_kontaktni_osoba`), pro faktury se nepoužije |
| `owner_id` | INT → users (SET NULL) | Odpovědná osoba – dostává upozornění projektu; bez ní autor (migrace 055) |
| `start_date` | DATE | |
| `brand_*` | TEXT | Barvy, fonty, odkaz na brand manuál, poznámky |
| `billing_payment_terms_days`, `billing_currency`, `billing_hourly_rate`, `billing_notes` | | Nastavení fakturace; sazba počítá hodnotu práce |
| `billing_email` | TEXT | Fakturační e-mail projektu, přebíjí `crm_companies.billing_email`; prázdné = podle firmy (migrace 059) |
| `notes` | TEXT | |

### `project_items`
Podprojekty (web, e-shop, ERP, konzultace…). Podprojekt s kontejnerem,
healthcheckem nebo produkční URL je **aplikace** (`src/aplikace.js`).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | |
| `project_id` | TEXT → projects (CASCADE) | |
| `type`, `name`, `status`, `description` | TEXT | Typy v `PROJECT_TYPES` (`src/routes/projects.js`) |
| `hosting_provider`, `production_url`, `staging_url`, `repo_url`, `tech_stack` | TEXT | |
| `vps_container` | TEXT | Kontejner na VPS – jméno nebo jeho začátek (UUID aplikace z Coolify), páruje se s `data/latest.json` (migrace 053) a s nasazeními z Coolify |
| `shop_id` | INT → shops (SET NULL) | |
| `healthcheck_id` | INT → healthchecks (SET NULL) | |
| `go_live_date` | DATE | |

---

## Účetnictví

### `accounting_invoices`
Vydané i přijaté faktury.

Jedinečnost čísla (migrace 044 a 045): vydané a zálohové `(type, number)`, přijaté
`(number, dodavatel)`, kde dodavatel je `ico_klic(supplier_ico)` (IČO bez mezer,
úvodních nul a předpony CZ, velkými písmeny), a když chybí, `lower(btrim(supplier))`.
Kdyby při nasazení 045 existovala dvojice lišící se jen zápisem IČO, zůstane index z 044
a v logu serveru je `[postgres] Migrace 045: …`. Po vyřešení dvojice se index přestaví
ručně příkazy z migrace, sama se znovu nespustí. Prázdné číslo se nehlídá. Shodu řádku s IČO a řádku bez
IČO index nezná, hlídá ji aplikace, viz `docs/moduly.md`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `type` | TEXT | `issued` / `received` / `proforma` (zálohová faktura, migrace 015) |
| `number` | TEXT | Číslo faktury |
| `status` | TEXT | Nezaplacena / Zaplacena / Po splatnosti / Storno (`STATUSES_ISSUED`) |
| `issue_date`, `due_date` | DATE | |
| `paid_date` | DATE | Den úhrady – den pohybu na účtu (párování s bankou) nebo den zadaný při ruční změně stavu, ne den kliknutí. U faktury k objednávce den přijetí úplaty (karta, převod), u dobírky NULL do spárování |
| `taxable_date` | DATE | DUZP vydané faktury: u karty a převodu den přijetí úplaty, u dobírky den vystavení. NULL = shodné s `issue_date` (starší a ruční doklady). Tiskne ho PDF, je v CSV exportu a jde do POHODY jako `dateTax`; opravuje se v úpravě faktury (migrace 039) |
| `client_name`, `client_ico`, `client_dic` | TEXT | Odběratel (vydané a zálohové faktury) |
| `supplier` | TEXT | Dodavatel (přijaté faktury) |
| `supplier_ico` | TEXT | IČO dodavatele (přijaté faktury) |
| `amount`, `vat_amount`, `total_amount` | NUMERIC | Základ, DPH, celkem |
| `vat_rate` | NUMERIC | Sazba DPH |
| `payment_method` | TEXT | |
| `series_id` | INT → invoice_number_series | |
| `shop_order_id` | TEXT → shop_orders | Propojení s objednávkou |
| `shop_id` | INT → shops | E-shop dokladu: vydané z objednávky nebo řady e-shopu, přijaté pole E-shop na detailu (od migrace 078), nová přijatá podle dodavatele (`src/cil-prijate-faktury.js`). NULL = doklad SEILu, omezený rozsahem e-shopů ho nevidí |
| `account_debit`, `account_credit` | TEXT | Předkontace (MD/D) |
| `vat_deductible` | BOOL | Nárok na odpočet DPH (§ 72 ZDPH u reprezentace `FALSE`) |
| `pohoda_exported_at` | TIMESTAMPTZ | Poslední export do POHODY (ochrana před duplicitou) |
| `pdf_path` | TEXT | Cesta k vygenerovanému PDF |
| `attachment_path` | TEXT | Doklad přijaté faktury v `data/media/` (viz `src/attachments.js`) |
| `attachment_mime` | TEXT | `image/jpeg`, `application/pdf`, … |
| `attachment_size` | INT | Velikost v bajtech po zmenšení |
| `gdrive_file_id` | TEXT UNIQUE | Soubor na Google Disku, ze kterého faktura je |
| `supplier_number` | TEXT | Číslo dokladu od dodavatele ze sloupce Doklad v exportu POHODY, podle něj se páruje doklad z Disku (migrace 046) |
| `internal_number` | TEXT UNIQUE | Interní číslo přijaté faktury `PF26-0001`, od data dokladu 1. 1. 2026, přiděluje trigger (migrace 047, viz `interni_rady`) |
| `source` | TEXT | Odkud doklad přišel: `rucne`, `gdrive`, `pohoda`, `eshop`, `sablona`. U řádků starších než migrace 047 odvozeno ze stop |
| `pohoda_v_evidenci` | BOOL | Doklad je v POHODĚ: přišel z jejího exportu, nebo ho v něm našel `scripts/import-faktury-xlsx.js`. Na rozdíl od `pohoda_exported_at` nejde o vygenerované XML |
| `pohoda_predkontace` | TEXT | Zkratka předkontace z POHODY (`11Fp`, `5Fv`), doplňuje ji import exportu z POHODY, jde do XML jako `accounting` (migrace 050) |
| `pohoda_cleneni_dph` | TEXT | Zkratka členění DPH z POHODY (`PD`, `bez`, `UD`), stejně jako předkontace (migrace 050) |
| `crm_company_id` | TEXT → crm_companies | Firma odběratele |
| `project_id` | TEXT → projects (SET NULL) | Projekt, ke kterému faktura patří: ze šablony, u ruční faktury jediný projekt firmy, jinak přiřazením na detailu projektu (migrace 053) |
| `recurring_id` | INT → recurring_invoices (SET NULL) | Šablona, ze které faktura vznikla (migrace 053) |
| `notes` | TEXT | |
| `created_at` | TIMESTAMPTZ | |

### `interni_rady`
Čítače interních čísel přijatých dokladů, jeden řádek na druh a rok.

| Sloupec | Typ | Popis |
|---|---|---|
| `druh` | TEXT | `PF` přijaté faktury, `UC` účtenky, `OD` Doklady o odměně, `VU<číslo pletařky>` její vyúčtování (`src/pletarky-odmeny.js`) |
| `rok` | INT | Poslední dvě číslice roku z data dokladu |
| `posledni` | INT | Poslední přidělené pořadí |

Číslo `PF` a `UC` přiděluje trigger při INSERT a při opravě data na dokladu bez čísla, takže ho dostane každá cesta založení (Disk, formulář, importní skripty). Čítač se mění ve stejné transakci jako doklad, nepovedené založení číslo nespotřebuje. Přidělené číslo se opravou data nemění. Doklady starší než 1. 1. 2026 číslo nemají.

### `gdrive_soubory`
Doklady, které automatický import viděl na Google Disku (`src/gdrive-import.js`).

| Sloupec | Typ | Popis |
|---|---|---|
| `file_id` | TEXT PK | ID souboru na Disku |
| `nazev`, `slozka` | TEXT | Název a cesta při poslední kontrole |
| `stav` | TEXT | `vychozi` (ve složce před první kontrolou, sám se nenačte) / `nesparovano` (starý doklad bez faktury, nic se nezaložilo) / `cekajici` / `naimportovano` / `chyba` (CHECK) |
| `invoice_id` | TEXT → accounting_invoices (SET NULL) | Založená nebo doplněná faktura |
| `pokusy` | INT | Neúspěšné pokusy, strop 5 |
| `chyba` | TEXT | Poslední chyba |
| `posledni_pokus` | TIMESTAMPTZ | Další pokus nejdřív za hodinu |
| `created_at`, `updated_at` | TIMESTAMPTZ | |

### `accounting_invoice_items`
Položky faktur.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `invoice_id` | INT → accounting_invoices | |
| `description` | TEXT | |
| `quantity` | NUMERIC | |
| `unit_price` | NUMERIC | |
| `vat_rate` | NUMERIC | |
| `total` | NUMERIC | |

### `invoice_number_series`
Číselné řady.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `name` | TEXT | Zobrazovaný název |
| `prefix` | TEXT | Starší tvar čísla bez formátu, např. `FV` |
| `year` | INT | Starší tvar: zařazuje rok do čísla |
| `format` | TEXT | Formát s tokeny, např. `21YYNNNN` (`src/series-format.js`); má přednost před prefixem |
| `entity_type` | TEXT | `faktura`, `zalohova_faktura` nebo `objednavka` |
| `current_number` | INT | Poslední přidělené pořadí |
| `start_number` | INT | Pořadí prvního dokladu nového roku |
| `rok_citace` | INT | Rok, do kterého patří `current_number`; řada s rokem i pořadím v čísle se v novém roce restartuje |
| `padding` | INT | Starší tvar: počet číslic (vedoucí nuly) |
| `shop_id` | INT → shops | E-shop řady; prázdné = řada SEIL |
| `active` | BOOL | |

### `recurring_invoices`
Šablony opakovaných faktur. Patří k projektu (záložka Fakturace), generuje je
`src/recurring.js`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `name` | TEXT | Interní název šablony |
| `project_id` | TEXT → projects (SET NULL) | Projekt (migrace 053); bez něj je šablona v přehledu *Bez projektu* |
| `company_id` | TEXT → crm_companies (SET NULL) | Firma odběratele; při vystavení se z ní berou fakturační údaje (migrace 053) |
| `active` | BOOL | |
| `frequency` | TEXT | `monthly` / `quarterly` / `yearly` |
| `day_of_month` | INT | Den vystavení, 31 = konec měsíce |
| `due_days` | INT | Splatnost ve dnech od vystavení |
| `next_run_date` | DATE | Kdy se má příště vystavit |
| `last_run_date` | DATE | Poslední vystavení plánovačem (ruční „Vystavit hned“ ho nemění) |
| `series_id` | INT → invoice_number_series | Bez řady první aktivní řada faktur SEIL |
| `currency` | TEXT | `CZK` / `EUR` (migrace 053) |
| `client_name`, `client_ico`, `client_dic`, `client_address` | TEXT | Záloha údajů odběratele pro šablony bez firmy |
| `client_email` | TEXT | E-mail pro fakturu; prázdný = kontaktní osoba projektu, jinak e-mail firmy |
| `items` | JSONB | Pole položek `{ name, quantity, unit, price, vat_rate }`; částky se při vystavení počítají znovu |
| `send_email` | BOOL | Vystavenou fakturu rovnou odeslat |
| `created_by`, `modified_by`, `created_at`, `modified_at` | | |

### `domains`
Domény (migrace 055): z WEDOS (`registrar = 'wedos'`) nebo ruční.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `name` | TEXT UNIQUE | Malými písmeny, bez www |
| `project_id` | TEXT → projects (SET NULL) | Ručně, nebo sám podle adres aplikací (jediný projekt) |
| `registrar`, `status` | TEXT | `wedos` / `''`; stav z WAPI (`active`, `expired`…) |
| `expires_on` | DATE | Expirace; u WEDOS ji přepíše další synchronizace |
| `synced_at` | TIMESTAMPTZ | Poslední synchronizace z WEDOS |
| `notes` | TEXT | |

### `app_deployments`
Nasazení aplikací z Coolify (migrace 055, `src/nasazeni.js`).

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | BIGSERIAL PK | |
| `source` | TEXT | `webhook` / `api` |
| `external_id` | TEXT UNIQUE (část.) | `deployment_uuid` z Coolify |
| `app_uuid`, `app_name` | TEXT | Aplikace v Coolify |
| `project_item_id` | TEXT → project_items (SET NULL) | Podprojekt podle `vps_container` |
| `status` | TEXT | `uspech` / `chyba` / `probiha` / `zruseno` / `''` |
| `commit_sha`, `commit_message` | TEXT | Z API Coolify (webhook je nenese) |
| `url` | TEXT | Odkaz na nasazení v Coolify |
| `occurred_at` | TIMESTAMPTZ | |
| `raw` | JSONB | Tělo webhooku |

### `crm_interactions`
Interakce s klientem (migrace 053): schůzky, telefonáty, e-maily, zprávy,
poznámky. Časovou osu skládá `src/interakce.js` spolu s `invoice_emails`.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | TEXT PK | `generateId()` |
| `company_id` | TEXT → crm_companies (CASCADE) | Vždy firma |
| `project_id` | TEXT → projects (SET NULL) | Nepovinné; bez projektu = „celé firmy“ |
| `contact_id` | TEXT → crm_contacts (SET NULL) | S kým |
| `kind` | TEXT | `schuzka` / `telefonat` / `email` / `zprava` / `poznamka` |
| `occurred_at` | TIMESTAMPTZ | Kdy (z formuláře v pražském čase) |
| `subject`, `body` | TEXT | Předmět a co se domluvilo |
| `follow_up_date` | DATE | Další krok – kdy se ozvat |
| `follow_up_done` | BOOL | Další krok splněn |
| `created_by`, `created_at` | | |

---

## Banka

### `accounting_bank_accounts`
Bankovní účty.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `name` | TEXT | |
| `bank_name` | TEXT | |
| `account_number` | TEXT | |
| `currency` | TEXT | |

### `accounting_bank_imports`
Historie CSV importů.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `account_id` | INT → accounting_bank_accounts | |
| `filename` | TEXT | |
| `imported_at` | TIMESTAMPTZ | |
| `rows_imported`, `rows_skipped`, `rows_matched` | INT | Statistiky |

### `accounting_bank_transactions`
Bankovní pohyby.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `account_id` | INT → accounting_bank_accounts | |
| `date` | DATE | |
| `amount` | NUMERIC | Kladné = příjem, záporné = výdaj |
| `currency` | TEXT | |
| `counterparty_name`, `counterparty_account` | TEXT | |
| `variable_symbol`, `specific_symbol`, `constant_symbol` | TEXT | |
| `note`, `bank_reference` | TEXT | |
| `matched_invoice_id` | INT → accounting_invoices | Spárovaná faktura |
| `matched_receipt_id` | INT → receipts | Spárovaná účtenka |
| `matched_interni_doklad_id` | INT → interni_doklady | Interní doklad, který pohyb zlikvidoval (výplata Zásilkovny, Stripe; `src/interni-doklady.js`, migrace 097) |
| `matched_by` | INT → users | Kdo pohyb ručně spároval nebo zlikvidoval interním dokladem; bez dokladu kdo párování nebo interní doklad zrušil: takový pohyb dodatečné párování po stažení z Fio (`sparujNezlikvidovane`, `sparujOdmeny`) přeskočí, spárovat jde jen ručně. Pohyb se zrušeným interním dokladem přeskočí i bez značky (zrušení skriptem bez uživatele) |
| `import_id` | INT → accounting_bank_imports | |

---

## Uzávěrky pro POHODU

### `uzaverky`

Soubor XML za měsíc (migrace 120, `src/uzaverka.js`).

| Sloupec | Typ | Popis |
|---|---|---|
| `mesic`, `poradi` | DATE, INT | První den měsíce a pořadí souboru v něm, dvojice je unikátní |
| `xml`, `pocet` | TEXT, INT | Soubor tak, jak odešel, a počet dokladů |
| `kontroly` | JSONB | Nálezy kontrol při vytvoření |
| `created_by`, `zrusena_at`, `zrusil` | | Kdo vytvořil, kdy a kdo zrušil |

### `uzaverky_doklady`

Doklady souboru: `invoice_id` nebo `receipt_id` (právě jedno, bez cizího klíče,
smazaný doklad zůstane vidět), `druh`, `cislo` a `otisk` údajů pro POHODU, podle
kterého se pozná pozdější změna.

Migrace 120 dál přidala `accounting_invoices.doklad_k_platbe`, `receipts.vendor_dic`,
`company_settings.pohoda_predkontace_vydane` a `pohoda_predkontace_zalohy`, druh
interního dokladu `zapocet` a druh jeho řádku `dobropis`.

---

## Účtenky

### `receipts`

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `status` | TEXT | Nezaúčtována / Zaúčtována / Storno |
| `receipt_date` | DATE | |
| `vendor` | TEXT | Název prodejce |
| `amount`, `vat_amount` | NUMERIC | |
| `vat_rate` | NUMERIC | |
| `category` | TEXT | Kancelář, IT & Software, … |
| `description` | TEXT | |
| `account_debit`, `account_credit` | TEXT | Předkontace |
| `payment_method` | TEXT | Hotovost / Karta / Převodem – určuje agendu v POHODĚ |
| `vat_deductible` | BOOL | Nárok na odpočet DPH; u reprezentace a stravného vždy `FALSE` |
| `pohoda_exported_at` | TIMESTAMPTZ | Poslední export do POHODY (ochrana před duplicitou) |
| `pohoda_cleneni_dph` | TEXT | Zkratka členění DPH z POHODY jako u faktur (migrace 115), z nastavení odměn e-shopu; `''` = export ji neposílá. Předkontaci nese `account_debit` |
| `internal_number` | TEXT UNIQUE | Interní číslo `UC26-0001`, viz `interni_rady` |
| `attachment_path` | TEXT | Foto / PDF dokladu v `data/media/` (viz `src/attachments.js`) |
| `attachment_mime` | TEXT | `image/jpeg`, `application/pdf`, … |
| `attachment_size` | INT | Velikost v bajtech po zmenšení |
| `ai_raw` | JSONB | Surová odpověď z Claude API |
| `bank_tx_id` | INT → accounting_bank_transactions | Spárovaná transakce |
| `created_at` | TIMESTAMPTZ | |

---

## Monitoring

### `healthchecks`
Definice HTTP kontrol.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `name` | TEXT | |
| `url` | TEXT | URL pro ping |
| `interval_minutes` | INT | |
| `active` | BOOL | |
| `expected_status` | INT | Očekávaný HTTP status (výchozí 200) |
| `ssl_expires_at`, `ssl_issuer` | TIMESTAMPTZ, TEXT | Certifikát https URL ověřený TLS handshakem, jednou za 12 h (migrace 055, `src/domeny.js`) |
| `ssl_checked_at`, `ssl_error` | TIMESTAMPTZ, TEXT | Kdy se ověřoval a proč neprošel (např. vypršel) |

### `healthcheck_results`
Výsledky jednotlivých pingů.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `healthcheck_id` | INT → healthchecks | |
| `checked_at` | TIMESTAMPTZ | |
| `status_code` | INT | |
| `response_ms` | INT | Doba odpovědi |
| `success` | BOOL | |
| `error` | TEXT | Chybová zpráva |

### `notification_channels`
Kanály pro notifikace.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `type` | TEXT | `discord` / `email` |
| `name` | TEXT | |
| `config` | JSONB | `{webhook_url}` nebo `{to}` |
| `active` | BOOL | |

### `notification_rules`
Pravidla kdy notifikovat.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `event_type` | TEXT | Typ události |
| `channel_id` | INT → notification_channels | |
| `threshold` | JSONB | Podmínky spuštění |
| `active` | BOOL | |

### `notification_log`
Log odeslaných notifikací (deduplikace – zabraňuje opakovanému spamu).

---

## Nastavení firmy

### `company_settings`
Jeden řádek – údaje fakturující firmy.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `name` | TEXT | Název firmy |
| `ico`, `dic` | TEXT | |
| `address`, `city`, `zip`, `country` | TEXT | |
| `phone`, `email` | TEXT | |
| `bank_account`, `bank_name`, `iban`, `swift` | TEXT | |
| `vat_payer` | BOOL | Plátce DPH |
| `invoice_note` | TEXT | Patička na fakturách |
| `pohoda_cash_account` | TEXT | Zkratka pokladny v POHODĚ (účtenky placené hotově) |
| `pohoda_predkontace` | TEXT | Předkontace účtenek v pokladně, jejichž kategorie zkratku nemá |
| `pohoda_predkontace_prijate` | TEXT | Výchozí předkontace přijatých faktur |
| `pohoda_predkontace_vydane` | TEXT | Výchozí předkontace vydaných faktur a dobropisů (migrace 120) |
| `pohoda_predkontace_zalohy` | TEXT | Předkontace dokladů k přijaté platbě a jejich dobropisů (migrace 120) |
| `pohoda_predkontace_uctenek` | JSONB | Předkontace účtenek podle kategorie a agendy: `{"PHM": {"zavazek": "PHM", "pokladna": "10Pv"}}` (migrace 122) |
| `pohoda_vymereni_dph` | BOOL | Posílat v XML interní doklady Vyměření DPH k fakturám ze zahraničí (migrace 122) |
| `pohoda_predkontace_repre` | TEXT | Nepoužívá se, nahradily ji předkontace podle kategorie (migrace 122) |
| `gdrive_root_folder_id` | TEXT | Kořenová složka pro import přijatých faktur |
| `gdrive_vychozi_slozka` | TEXT | Složka, pro kterou je zapsaný výchozí stav v `gdrive_soubory` |
| `gdrive_posledni_kontrola` | TIMESTAMPTZ | Poslední automatická kontrola složky |
| `gdrive_posledni_chyba` | TEXT | Chyba poslední kontroly, prázdné = v pořádku |
| `logo_path` | TEXT | Logo v `data/media/` |
| `updated_at` | TIMESTAMPTZ | |

### `accounting_chart`
Číselník účtů pro předkontaci.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `code` | TEXT UNIQUE | Číslo účtu (např. `321000`) |
| `name` | TEXT | Název účtu |
| `active` | BOOL | |

---

## Push notifikace

### `push_subscriptions`
Web Push registrace zařízení.

| Sloupec | Typ | Popis |
|---|---|---|
| `id` | SERIAL PK | |
| `user_id` | INT → users | |
| `endpoint` | TEXT | Push service URL |
| `p256dh` | TEXT | Šifrovací klíč |
| `auth` | TEXT | Auth secret |
| `created_at` | TIMESTAMPTZ | |

Unique constraint: `(user_id, endpoint)` – každé zařízení jednoho uživatele má vlastní subscription.
