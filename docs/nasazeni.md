# Nasazení a provoz

## Produkční prostředí

Aplikace běží v **Docker kontejneru** spravovaném přes **Coolify** na VPS `vps.seil.space` (89.221.219.220). HTTPS a Caddy reverse proxy zajišťuje Coolify automaticky.

Databáze PostgreSQL 16 běží jako separátní service na stejném VPS.

### IP adresa klienta

`one.seil.space` **není za Cloudflare**: DNS ukazuje přímo na VPS
(89.221.219.220, ověřeno 4. 12. 2026), mezi klientem a aplikací je jen proxy
Coolify. Ta dává adresu klienta do `X-Forwarded-For` jako poslední položku;
předchozí položky poslal klient a může je podvrhnout. Fastify běží bez
`trustProxy`, takže `request.ip` je adresa proxy.

Kde na adrese klienta záleží (limit veřejného formuláře poptávek,
`src/formular-limity.js`), bere se proto poslední položka `X-Forwarded-For`
a `CF-Connecting-IP` se nečte: bez Cloudflare by ji podvrhl kdokoli. Kdyby
se `one.seil.space` někdy schovalo za Cloudflare, poslední položka by byla
adresa Cloudflare a limit by platil pro všechny najednou; pak číst
`CF-Connecting-IP`, ale jen od adres Cloudflare.

---

## Environment proměnné

Viz `.env.example` pro kompletní přehled. Klíčové proměnné:

| Proměnná | Popis |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `SESSION_SECRET` | Min. 32 znaků, náhodný řetězec |
| `COOKIE_SECURE` | `true` v produkci za HTTPS |
| `RESEND_API_KEY` | API klíč pro odesílání e-mailů |
| `MAIL_FROM` | Odesílatel **firemní** pošty, v Coolify `SEIL s.r.o. <noreply@seil.cz>` (rozhodnutí majitele 4. 12. 2026). Bez něj `<jméno firmy> <noreply@seil.cz>`. Zákaznické e-maily e-shopů se odsud neberou – identitu mají v tabulce `shops`. |
| `INVOICE_BCC` | Skrytá kopie každé firemní faktury a upomínky (ruční i ze šablony, ne e-shopové). Bez proměnné `obchod@seil.cz`, prázdná hodnota kopii vypne. `invoice@seil.cz` nepoužívat, ta schránka je jen pro přijaté faktury. Víc adres oddělit čárkou. |
| `MAIL_REPLY_TO` | Kam chodí odpovědi klientů (`obchod@seil.cz`) |
| `APP_URL` | Adresa One SEIL pro odkazy v e-mailech (tlačítko „Otevřít v One SEIL“ u poptávky z webu) a pro `action` veřejného formuláře v nastavení e-shopu. Výchozí `https://one.seil.space`, bez lomítka na konci |
| `OBCHOD_DOROVNANI` | `0` vypne minutový tik dorovnání katalogu a skladu e-shopů (`src/obchod-dorovnani.js`). V produkci nenastavovat: bez e-shopu s aktivním katalogem nebo skladem je tik jeden dotaz za minutu. Testovací server ho má vypnutý, testy volají tik přímo. |
| `SHOP_SENDS_PAYMENT_EMAIL` | Přechodový přepínač: `1` = zálohovou fakturu už neposílá Seil, ale e-shop v potvrzení objednávky. Zapnout až po nasazení e-shopu. |
| `ANTHROPIC_API_KEY` | Claude API pro AI analýzu účtenek |
| `VAPID_PUBLIC_KEY` | Web Push public key |
| `VAPID_PRIVATE_KEY` | Web Push private key |
| `VAPID_EMAIL` | Kontaktní e-mail pro VAPID (`mailto:info@seil.cz`) |
| `TONERACEK_API_KEY` | Bearer token pro webhook z Toneráček.cz |
| `PACKETA_API_PASSWORD` | Heslo k API Zásilkovny. Bez něj se nestáhnou štítky – ranní expedice objednávky jen zadrží; nejde ani vytvořit štítek pro pletařku a výběr výdejního místa z mapy spadne na ruční zadání |
| `PACKETA_API_KEY` | Volitelný klíč widgetu Zásilkovny (výběr výdejního místa z mapy). Bez něj se bere prvních 16 znaků `PACKETA_API_PASSWORD`, u účtu SEIL to sedí (ověřeno 21. 12. 2026) |
| `SHOP_WEBHOOK_SECRET` | Tajemství pro volání zpět do e-shopu **Toneráčku** (podání balíku), shodné s `WEBHOOK_SECRET` v jeho e-shopu. Bez něj se u převodu balík nepodá. Další e-shopy mají vlastní tajemství (detail e-shopu → záložka *Napojení e-shopu*, `shops.webhook_secret`) a tohle nikdy nedostanou |
| `STATS_DIR` | Adresář s VPS stats (`/var/lib/vps-stats`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Celý JSON klíč service accountu Googlu v jedné proměnné. Jeden účet pro import faktur z Google Disku i pro sekci Marketing (GA4, Google Ads, Search Console, Merchant); jeho e-mail se přidává jako čtenář tam, odkud má číst (`src/google-auth.js`) |
| `WEDOS_WAPI_USER`, `WEDOS_WAPI_PASS` | Přihlášení k WEDOS WAPI pro hlídání expirace domén (Monitoring → Domény, `src/wedos.js`). Heslo je **WAPI heslo**, ne heslo k účtu. WAPI se zapíná v administraci WEDOS (Můj účet → Zákazník → WAPI rozhraní) a musí v něm být povolená IP VPS `89.221.219.220`. Bez proměnných se domény jen přidávají ručně |
| `COOLIFY_WEBHOOK_TOKEN` | Tajemství v adrese webhooku nasazení `POST /api/webhook/coolify/<token>` (aspoň 16 znaků, náhodné). Coolify ≥ v4.0.0-beta.435: Notifications → Webhook, události Deployment success, Deployment failed a Status changed. Podpis Coolify neposílá, ochranou je jen neuhodnutelná adresa |
| `COOLIFY_API_URL`, `COOLIFY_API_TOKEN` | Volitelné: adresa Coolify (`https://coolify.…`) a API token s oprávněním `read`. Doplní k nasazení z webhooku commit a na detailu podprojektu stáhne starší historii. API se v Coolify zapíná v Settings → Advanced |
| `FIO_API_TOKEN`, `FIO_API_TOKEN_EUR`, `FIO_API_TOKEN_USD` | Tokeny k Fio API: každých 10 minut se stáhnou nové pohyby na účtu, příchozí platby se spárují s vydanými doklady, odchozí s přijatými fakturami a odměnami pletařkám a znovu se zkusí pohyby, ke kterým faktura přišla až po platbě (`src/fio-banka.js`, `src/banka.js`). Zakládá se v internetovém bankovnictví Fio: Nastavení → API, právo jen *Sledování účtu*, zapnout automatické prodlužování (jinak platí nejvýš 180 dní). Token je k jednomu účtu: `FIO_API_TOKEN` pro korunový, `FIO_API_TOKEN_EUR` a `FIO_API_TOKEN_USD` (obecně `FIO_API_TOKEN_<název>`) pro další, v jedné proměnné může být i víc tokenů oddělených čárkou. Na který účet pohyby patří, pozná One SEIL z odpovědi Fio; účet, který v systému není, založí jako „Fio EUR …“. Chyba stahování (vypršelý token) se ukáže na stránce Banka. První stažení začíná dneškem, starší pohyby doplní `npm run import:vypisy` |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | Klient OAuth (Webová aplikace) pro nahrávání přijatých faktur z One SEIL na Google Disk jménem Google účtu, kterému složka patří. Adresa přesměrování `<APP_URL>/nastaveni/firma/disk/google/navrat`, účet se připojuje v Nastavení firmy → Google Disk. Postup v `docs/todo-google-disk.md` |
| `INVOICE_IMAP_PASSWORD` | Heslo ke schránce pro přijaté faktury. S ním One SEIL každých 5 minut projde nové e-maily (jen čtení) a přílohy založí jako přijaté faktury (`src/schranka-dokladu.js`). Volitelně `INVOICE_IMAP_USER` (výchozí `invoice@seil.cz`), `INVOICE_IMAP_HOST` (`wes1-imap.wedos.net`) a `INVOICE_IMAP_PORT` (`993`) |
| `VLNAHEP_FEED_URL` | Adresa XML feedu Vlna-Hep (jen https). One SEIL ho denně od 4:30 importuje do sortimentu Dílny (`src/sortiment-vlnahep-denne.js`): jeden úspěšný běh za den, nepovedený znovu po hodině, nejvýš 3×, chyba je událost v historii sortimentu a push. Nese přístupový token dodavatele, nikam se nevypisuje. Bez ní nejde ani tlačítko *Pustit import teď* |
| `VLNAHEP_IMPORT` | `0` vypne denní import Vlna-Hep; ruční tlačítko na kartě Napojení webu jde dál. V produkci nenastavovat |
| `TOP_DB_HOST`, `TOP_DB_PORT`, `TOP_DB_USER`, `TOP_DB_PASSWORD` | Přístup do SQL databáze POHODY dodavatele TOP Distribution u STORMWARE (MS SQL, jen čtení): `46.234.101.177`, port `2982`, uživatel `topdistri`, heslo jen do Coolify. S nimi One SEIL denně od 5:00 načte nákupní cenu (cenová hladina SEIL) a sklad TOPKA k produktům Toneráčku podle ID dodavatele (`src/sortiment-top-denne.js`): jeden úspěšný běh za den, nepovedený znovu po hodině, nejvýš 3×, chyba je událost v historii sortimentu a push. Databáze TOP pouští jen IP z whitelistu (VPS 89.221.219.220 a kancelář 212.20.115.127), jinak spojení vyprší. Bez nich nejde ani tlačítko *Pustit import teď* |
| `TOP_DB_NAME` | Volitelné: databáze TOP (`StwPh_01546449_2025`). Bez ní import vezme nejnovější `StwPh_01546449_<rok>`, do které má účet přístup; když se v ní 3 dny nic neuložilo, upozorní (TOP založil nový rok a přístup do něj musí u STORMWARE zařídit TOP) |
| `TOP_IMPORT` | `0` vypne denní import TOP; ruční tlačítko jde dál. V produkci nenastavovat |
| `KONKURENCE` | `0` vypne čtení cen konkurence (sloupec Cena na trhu v Katalogu, `src/konkurence.js`). V produkci nenastavovat |
| `MARKETING_SECRETS_KEY` | 64 hex znaků pro šifrování tokenů Sklik / Heureka / Meta a přihlášení Googlu pro zápis na Disk v databázi (AES-256-GCM); bez něj nejde v nastavení e-shopu uložit token Skliku, Heureky ani Mety. Generuje se `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |

### Generování VAPID klíčů (jednorázové)
```bash
node -e "import('web-push').then(wp => { const k = wp.default.generateVAPIDKeys(); console.log(k); })"
```

### Ověření odesílání e-mailů

Doména v `MAIL_FROM` musí být ověřená v Resendu (SPF + DKIM), jinak API zprávy
odmítne. **Totéž platí pro doménu každého e-shopu** (`noreply@toneracek.cz`, …),
která se ověřuje ve stejném Resend účtu – bez ověření dostane zákazník místo
potvrzení objednávky chybu. Kontrola nastavení bez odeslání:

```bash
node scripts/test-email.js                    # v produkčním kontejneru
node --env-file=.env scripts/test-email.js    # lokálně
```

S adresou skript pošle testovací zprávu – hodí se po každé změně klíče
nebo odesílatele:

```bash
node scripts/test-email.js ales@seil.cz
```

---

## Coolify – nové nasazení

1. New Resource → Git repository
2. Branch: `main`, Build Pack: **Dockerfile**
3. Domain: `one.seil.space` (Coolify vyřídí HTTPS)
4. Volume mounts:
   - Host `/var/lib/vps-stats` → Container `/var/lib/vps-stats` (read-only)
   - Host `/data/one-seil/data` → Container `/app/data` – **povinné, viz níže**
5. Nastavit všechny env proměnné
6. Deploy

Každý `git push origin main` → automatický redeploy (a migrace nad živou
databází při startu). Postup pro změnu, na které visí Toneráček – záloha,
kouřový test, návrat – je v [druhy-eshop.md](druhy-eshop.md#nasazení-na-živý-one-seil-servisní-okno).

Práce pletařek (migrace 107 a 108):

- Nenasazovat během rozesílání poptávky pletařkám: 107 čeká na transakci, která
  drží profil po dobu odesílání e-mailu, a nad 2 s start spadne a zkusí se
  znovu.
- V Coolify ověřit, že starý kontejner běží, dokud nový neprojde healthcheckem.
- Po návratu na starší verzi smazání vyřazené pletařky nechá texty jejích prací
  v databázi, starý kód tabulku nezná. Dorovná to
  `DELETE FROM pletarky_reference r USING pletarky p WHERE p.id = r.pletarka_id AND p.profil_smazan_at IS NOT NULL`.

Zakázky na míru (migrace 112):

- Před nasazením, ještě ve staré verzi, projděte Rozpracované poptávky ve stavu
  Poslat zákazníkovi. Když kus už odešel, přepněte poptávku na Odeslaná
  zákazníkovi, vyřízenou na Hotová. U zbylých, jejichž objednávka má číslo
  zásilky, pošle One SEIL do pár minut po startu pletařce sám e-mail „Kus můžete
  poslat“ s číslem zásilky a se štítkem zákazníka. Po nasazení je pozdě.
- Zakázky, u kterých jste pletařce odměnu už zaplatili, označte jako Hotové, taky
  ještě před nasazením. Jinak hned po něm přijdou výzvy ji zaplatit.
- Před nasazením projděte i odeslané a hotové zakázky na míru, jejichž objednávka
  není vyřízená, a vyřiďte je ručně. Jen dobírky bez čísla zásilky a balíky, které
  se vrátily, nechte na krok 6 po nasazení: k dobírce by stará verze založila nový
  balík. Po nasazení se do pár minut vyřídí samy ty, jejichž balík už dopravce
  převzal a není starší než 60 dnů. Když objednávka nemá vydanou fakturu, vystaví
  se přitom a zákazník ji dostane e-mailem. Starší se samy nevyřídí.
- Nasazovat, když nikdo nepracuje s nabídkami a poptávkami. Rozdělané úpravy
  poptávek před nasazením uložte a stránky zavřete. Starému kontejneru uložení
  nabídky po migraci skončí chybou, i víckrát po sobě; nic se nezapíše napůl.
- Hned po nasazení, dřív než někdo vybere pletařku, zopakovat UPDATE `na_miru`
  z migrace. Doplní nabídky, které starý kontejner schválil až po ní.

Po nasazení téhož dne, v tomhle pořadí:

1. **Nastavení → Nastavení firmy**: vyplněný název a celá adresa. Bez nich nejde
   vytisknout štítek na výrobek.
2. **Nastavení → Eshopy → Dílna Vlněnka → Poptávky**: zapnuté Podací štítek
   posílat pletařce e-mailem. Odkaz na podmínky spolupráce a Přílohu nabídky
   (PDF) vyplňte, až bude nasazený i web a obě adresy na něm půjdou otevřít. Bez
   odkazu na podmínky závazná potvrzení neodcházejí.
3. **Příze, které už odešly.** Zakázky rozjeté dřív, ke kterým jste přízi už
   podali, přepněte na Příze odeslaná: tlačítkem na kartě, a když tam není,
   tužkou. Nový štítek nevytvářejte.
4. **Kusy, které už odešly.** Poptávky Příze odeslaná, u kterých hotový kus už
   odešel, přepněte na Odeslaná zákazníkovi a na kartě opravte den předání.
   U poptávek Odeslaná zákazníkovi bez dne předání ho zapište ručně (Kus předán
   a převzat dne…). Počítá se z něj, do kdy zaplatit odměnu.
5. **Kus v jiném balíku, než má objednávka.** Když balík objednávky odešel dřív
   s jiným zbožím, zapište číslo zásilky, ve které jede kus, dřív než poptávku
   přepnete na Odeslaná zákazníkovi. Jinak se za převzetí kusu počítá převzetí
   toho dřívějšího balíku.
6. **Hotové a zrušené poptávky z dřívějška.** V seznamu na záložce Uzavřené má
   značku „Vyřídit objednávku“ hotová zakázka, jejíž objednávka ještě není
   Vyřízena, a „Stornovat objednávku“ zrušená, jejíž objednávka pořád platí.
   Otevřete je a udělejte, co říká karta. Když zákazník o zrušení dávno ví,
   odškrtněte v okně storna Poslat zákazníkovi e-mail o stornu. Dokud je
   objednávka otevřená, zůstává příze ve skladu rezervovaná.

Sledování zásilek si samo dohledá balíky s hotovým kusem u objednávek mladších
60 dnů a zapíše k nim předání a převzetí. Hned potom proto může přijít
i připomínka zaplatit odměnu.

**Návrat na starší verzi.** Stará verze zakázky na míru nezná a hned v prvním kole
podá balík všem, které čekají na hotový kus a jsou zaplacené do 14 dnů. Než se
vrátíte, vypněte v Nastavení → Eshopy → Dílna Vlněnka → Expedice do skladu Balík
po zaplacení převodem, nebo takové zakázky projděte. Totéž hrozí krátce při
výměně verzí, dokud běží i stará. Po novém zapnutí bere automat jen platby
zapsané od té chvíle, ostatní balíky podejte ikonou na objednávce.

Odměny pletařkám (migrace 114 až 117):

- Nasazovat až po zakázkách na míru (109 až 113), nebo spolu s nimi, a dřív než
  web s Peněženkou.
- Nenasazovat, když někdo páruje banku nebo zapisuje účtenky: 115 a 116 na okamžik
  zamknou účtenky a přijaté faktury. Když čekají přes 2 s, start spadne a zkusí se
  znovu.

Po nasazení, v tomhle pořadí:

1. **Lidé & Kultura → Přístupy:** zapněte *Odměny pletařkám* sobě, účetní
   a jednomu zástupci. Předem je vypnuté všem, i správcům.
2. **Nastavení → Eshopy → Dílna Vlněnka → Poptávky:** E-mail pro faktury pletařek
   a podle účetní Předkontace a Členění DPH odměn v POHODĚ. Platí jen pro nové
   doklady.
3. **Odměny zaplacené dřív.** V Účetnictví → Odměny pletařkám otevřete každou
   zakázku v Ke schválení, kterou jste už zaplatili, a zapište ji přes Už
   vyplaceno. Jinak by se zaplatila podruhé.
4. **Web s Peněženkou.** Nasaďte ho a ověřte, že jde po přihlášení otevřít.
5. **Odkaz do Peněženky** vyplňte až nakonec. Do té doby e-maily o Peněžence
   nemluví a žádné výzvy ani připomínky odměn neodcházejí. Brzy po vyplnění
   dostanou výzvu pletařky, kterým chybí údaje k výplatě.
6. U první odměny sledujte, že se platba po stažení z Fio sama spárovala.

**Návrat na starší verzi.** Napřed vymažte Odkaz do Peněženky a vraťte web, potom
One SEIL. Vystavené doklady zůstanou v Účtenkách a Přijatých fakturách. Stará
verze o odměnách neví: doklad u nich nechrání a platbu Dokladu o odměně sama
nespáruje. Než se vrátíte k nové, nic z nich nemažte.

---

## ⚠ Persistent volume na /app/data

**Bez tohoto mountu každý deploy nenávratně smaže všechny nahrané soubory.**

Dockerfile v obrazu maže `data/` a znovu vytváří prázdný `/app/data`. Co tam
aplikace za běhu zapíše, žije jen v zapisovatelné vrstvě kontejneru – a tu
deploy zahodí i s obsahem. Týká se to:

| Cesta | Obsah | Odkaz v DB |
|---|---|---|
| `/app/data/media` | doklady účtenek a přijatých faktur, přílohy záznamů (i ukázky a fotky prací pletařek), profilové fotky | `receipts.attachment_path`, `accounting_invoices.attachment_path`, `attachments.path`, `users.photo` |
| `/app/data/pdfs` | archiv odeslaných faktur v PDF | `accounting_invoices.pdf_path` |
| `/app/data/katalog` | fotky katalogu e-shopů: `master/` (zmenšený originál) a `fotky/` (velikosti pro web) | `katalog_fotky.master`, `katalog_fotky_soubory.nazev` |

Záznamy v databázi deploy přežijí, soubory ne – v systému pak zůstane doklad,
který nejde otevřít. Proto se mountuje celý `/app/data`, ne jen `media`.

Kontrola, že je volume opravdu připojený:

```bash
ssh root@89.221.219.220
docker inspect <kontejner> --format '{{json .Mounts}}' | python3 -m json.tool
```

Aplikace to hlásí i sama – při startu porovná soubory na disku s tím, co
eviduje databáze, a chybějící vypíše do logu (`[přílohy]`). Když chybí všechny,
je to ERROR a znamená to přesně tohle.

---

## VPS Stats Collector

Collector (`src/collector.js`) musí běžet **přímo na hostu** (ne v Dockeru) – potřebuje přístup k `/proc`, `docker`, `psql`.

Instalace:
```bash
ssh root@89.221.219.220
git clone <repo> /opt/one.seil.space
bash /opt/one.seil.space/scripts/install-collector.sh
```

Skript nastaví cron v `/etc/cron.d/vps-stats-collector` (každou hodinu) a spustí collector poprvé.

Výstup collectoru:
- `/var/lib/vps-stats/latest.json` – aktuální snapshot
- `/var/lib/vps-stats/history.sqlite` – 72h+ historie pro grafy

---

## Lokální vývoj

```bash
cp .env.example .env
# Vyplň DATABASE_URL a SESSION_SECRET

npm install
npm run dev
# Server na http://localhost:3000
```

Vytvoření prvního admin uživatele:
```bash
node scripts/create-superuser.js
```

### Docker Compose (lokálně)
```bash
docker compose up
# Spustí app + PostgreSQL
```

---

## Migrace databáze

Migrace se spustí automaticky při každém startu serveru. Manuálně:
```bash
node -e "import('./src/migrate.js').then(m => m.runMigrations(...))"
```

Nová migrace: přidej soubor `migrations/0NN_název.sql`. Bude aplikována při příštím startu.

---

## Bezpečnost

- `.env`, `data/`, `*.sqlite` jsou v `.gitignore` – nikdy necommituj
- Session uložena v PostgreSQL, httpOnly cookies
- Admin přístup je hlídán v každé route zvlášť (`request.user.is_admin`)
- API klíče pro e-shopy jsou 64 hex znaků (256 bit entropie), v databázi jen SHA-256 otisk (`eshop_api_keys`)
- File uploads: validace MIME type, max 20 MB
- SQL injection: parametrizované dotazy přes `postgres` library (template literals)
- Puppeteer/Chromium: sandbox vypnut kvůli Dockeru (`--no-sandbox`)

---

## Vendorované knihovny ve `public/`

`public/chart.umd.min.js` je **Chart.js 4.4.7** – UMD build
`dist/chart.umd.js` z npm balíčku `chart.js@4.4.7` beze změny (licence MIT,
hlavička s verzí je v souboru; SHA-256
`2812cb8825fdc57469eb2f7bb055e9429244e599920511ee477e828499b632cb`). Kreslí
grafy na `/monitoring`, `/ucetnictvi/prehled` a v sekci Marketing; do
29. 10. 2026 tu ležel 431bajtový stub, který jen varoval do konzole, takže
grafy nic nekreslily. Aktualizace: stáhnout týž soubor novější verze
(`curl -L https://cdn.jsdelivr.net/npm/chart.js@<verze>/dist/chart.umd.js`),
ověřit `Chart.js v<verze>` v hlavičce a **zvednout `CACHE_NAME`
v `public/sw.js`** – nainstalovaná PWA jinak drží starou kopii. Chart.js
kreslí do canvasu a CSS proměnné nezná, barvy grafů se zadávají hexem.

---

## PWA a push notifikace

Aplikace je nainstalována jako PWA. Service Worker (`public/sw.js`) zajišťuje:
- Cache pro statické assets
- Příjem a zobrazení push notifikací
- Přesměrování po kliknutí na notifikaci

Aktivace notifikací: Můj profil → záložka Notifikace → Povolit notifikace.

Funguje na:
- Android Chrome (PWA i browser)
- iOS Safari 16.4+ (pouze jako nainstalovaná PWA)
- Desktop Chrome/Edge/Firefox

---

## Rozložení (sidebar, topbar)

Levé menu jde na desktopu sbalit do ikonového pruhu – přepínač je vlevo
v horní liště, na mobilu totéž tlačítko otevírá drawer. Stav drží
`localStorage['seil-sidebar']` a atribut `data-sidebar="collapsed"` na
`<html>`, který – stejně jako `data-theme` – nastavuje inline skript
v `views/layouts/base.ejs` ještě před načtením stylů, aby stránka
nebliknula. Sbalený vzhled je v `public/css/layout.css` v bloku
`@media not all and (max-width: 768px)`, přesném doplňku mobilního bloku;
tutéž hranici používá `matchMedia` v `public/js/app.js`.

Menu nemá vlastní seznam stránek. Strom skládá `sestavMenu` v `src/menu.js`
z katalogu přístupů `src/access.js` (popisky, adresy, práva, svítící stránka
a rozbalená cesta k ní), `views/includes/sidebar.ejs` ho jen kreslí a zná
ikony sekcí. Layout ho volá jednou na stránku a z téhož výsledku bere
spodní lišta na mobilu záložku Účetnictví: vidí ji každý, kdo v sekci smí
cokoli, a vede na první stránku, kterou smí. Nová stránka se tedy přidává
jen do katalogu (v Účetnictví do stromu `strom`), nová sekce navíc do
`MENU_SEKCE` a ikona do šablony.

Název sekce (Účetnictví, CRM…) i skupiny třetí úrovně (Účetnictví →
Faktury) je odkaz na první podstránku, kterou uživatel smí; rozbaluje
a sbaluje jen šipka vedle něj. Šipka sekce zavírá ostatní sekce, šipka
skupiny ostatní skupiny téže sekce. Podstránky leží v obalu `.nav-obal`,
který animuje výšku přes `grid-template-rows` bez stropu a zavřený je
schová i před tabulátorem. Sbalená sekce je jedna ikona se stejným odkazem.

Popisky stránek ve skupině jsou plné (Účetnictví → Poptávky → Přijaté
poptávky, ne jen „Přijaté“): týž popisek z katalogu ukazuje i matice
Přístupů, hledání stránek a stránka 403, kde název skupiny chybí.
