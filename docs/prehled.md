# one.seil.space – Přehled systému

Interní webová aplikace pro správu e-shopů, účetnictví, CRM, týmu a infrastruktury seil.space.
Přístup je chráněn přihlášením; existuje role uživatel a administrátor.

## Co systém umí

| Oblast | Funkce |
|---|---|
| **Účetnictví** | vydané i přijaté faktury, PDF, e-mail, POHODA XML export |
| **Banka** | automatické stahování z Fio API, import Fio CSV, manuální transakce, párování faktura ↔ transakce |
| **Účtenky** | skenování, AI rozpoznání (Claude), párování s bankou |
| **Projekty** | obálka klienta z CRM: aplikace na VPS (kontejner, healthcheck, SSL), fakturace a šablony opakovaných faktur, úkoly a čas, interakce s klientem |
| **Opakované faktury** | šablony u projektu, vystavení podle plánu s údaji odběratele z CRM |
| **Objednávky** | příjem z Toneráček.cz a dalších e-shopů přes API |
| **Přijaté poptávky** | z API e-shopů, z veřejného formuláře statické stránky a ručně; nabídka e-mailem, převod na objednávku e-shopu, vazba na CRM, push |
| **CRM** | firmy, kontakty, propojení s objednávkami a fakturami |
| **Notifikace** | e-mail (Resend) + push notifikace v PWA na telefonu |
| **VPS monitoring** | RAM, CPU, disk, Docker, SSL, backupy, 72h grafy |
| **Healthchecky** | HTTP ping monitorovaných URL, notifikace při výpadku |
| **Marketing** | PNO, ROAS, marže a zisk po reklamě po e-shopech; zobrazení, kliky, CTR, návštěvy a odkud chodí objednávky; data z GA4, Google Ads, Search Console, Merchant, Sklik/Zboží, Heureka, Meta a z e-shopu; ruční náklady a náklady z přijatých faktur; noční synchronizace |
| **Přehledy sekcí** | první záložka Práce, Monitoringu, CRM a Obchodu: KPI, graf a tabulky sekce ve vzhledu domovské stránky |
| **Správa** | uživatelé, nastavení firmy včetně číselných řad SEIL, e-shopy (číselné řady a klíče pro API v detailu e-shopu) |

## Technologický stack

- **Backend:** Node.js 20+, Fastify 5, ES modules
- **Databáze:** PostgreSQL 16 (hlavní data), SQLite (VPS history read-only)
- **Šablony:** EJS
- **PDF:** Puppeteer + Chromium
- **E-mail:** Resend
- **AI:** Anthropic Claude API (analýza účtenek)
- **Push notifikace:** Web Push / VAPID
- **Grafy:** Chart.js 4.4.7 (vendorovaný UMD build `public/chart.umd.min.js`, MIT)
- **Deploy:** Docker, Coolify, VPS vps.seil.space

## Struktura repozitáře

```
one.seil.space/
├── src/
│   ├── server.js           # Fastify server, registrace pluginů a routes
│   ├── db.js               # PostgreSQL pool + SQLite, generateId()
│   ├── migrate.js          # Automatické SQL migrace při startu
│   ├── email.js            # Odesílání e-mailů přes Resend
│   ├── push.js             # Web Push notifikace (VAPID)
│   ├── pdf.js              # Generování PDF faktur přes Puppeteer
│   ├── pohoda.js           # Export do POHODA XML
│   ├── fio-parser.js       # Parser Fio CSV bankovních výpisů
│   ├── recurring.js        # Opakované faktury: plán, vystavení ze šablony (údaje z CRM)
│   ├── aplikace.js         # Aplikace projektu na VPS: kontejner z collectoru, healthcheck, SSL
│   ├── interakce.js        # Interakce s klientem a časová osa (projekt i firma)
│   ├── healthcheck-worker.js # Worker pro HTTP healthchecky
│   ├── collector.js        # VPS stats kolektor (cron na hostu)
│   ├── session-store.js    # PostgreSQL session store
│   ├── google-auth.js      # Service account Googlu (JWT → token), společný pro Disk i Marketing
│   ├── atribuce-objednavky.js # Zdroj objednávky a nákupní cena z těla POST …/orders
│   ├── hledani.js          # Globální hledání: skupiny výsledků podle přístupové matice (routa v routes/hledani.js)
│   ├── upravy.js           # Režim úprav na detailech (tužka → Uložit): kdy je otevřený (?upravit=1)
│   ├── prijata-faktura.js  # Kontroly čísla přijaté faktury, které index neumí (stejný název bez IČO, stejné číslo, datum a částka)
│   ├── prazsky-cas.js      # Pražský čas a kalendářní data nezávislá na TZ procesu (ceskeDatum, jenDatum)
│   ├── poptavky.js         # Přijaté poptávky: stavy, čištění vstupu, založení (API, formulář, ručně, import), seznam a detail
│   ├── nabidky-odeslani.js # Vydaná nabídka e-mailem: odesílatel, náhled, odeslání pod záborem
│   ├── nabidky-objednavka.js # Zákazník schválil nabídku: objednávka e-shopu a zálohovka
│   ├── poptavky-import.js  # Převzetí poptávek Dílny z Airtable (scripts/import-poptavky-airtable.js)
│   └── routes/             # Fastify route pluginy (viz moduly.md)
├── views/                  # EJS šablony
│   ├── layouts/base.ejs    # Hlavní layout (navbar, sidebar)
│   ├── pages/              # Stránky jednotlivých modulů
│   ├── includes/           # Sdílené části: sidebar, topbar, pole.ejs + upravit.ejs (režim úprav), přílohy
│   └── pdf/invoice.ejs     # Šablona pro PDF faktury
├── public/
│   ├── sw.js               # Service Worker (PWA + push notifikace)
│   ├── js/                 # app.js (menu, modaly, téma), hledani.js (našeptávač), upravy.js (režim úprav), vyber.js (nabídky s hledáním), domov.js (domovská stránka, Finanční přehled, Marketing), stopky, doklady
│   ├── css/                # variables, layout, components, auth
│   ├── chart.umd.min.js    # Chart.js 4.4.7 (UMD, MIT) pro grafy
│   └── manifest.json       # PWA manifest
├── migrations/             # Číslované SQL migrace
├── docs/                   # Tato dokumentace
├── scripts/                # Pomocné skripty (migrace dat, superuser)
├── data/                   # Runtime data (media, PDF) – není v gitu
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## Datové toky

### Příchozí objednávka z e-shopu
```
E-shop → /api/toneracek/orders nebo /api/eshop/orders
  → INSERT shop_orders (+ zdroj objednávky z `marketing`) + shop_order_items (+ nákupní cena)
  → Upsert zákazník do CRM
  → Push notifikace všem uživatelům
  → (volitelně) e-mail zákazníkovi
```

### Příchozí poptávka
```
E-shop → POST /api/eshop/poptavky (klíč e-shopu)
Statická stránka → POST /api/formular/:klic (veřejný klíč, povolené domény, limity)
Administrace → + Nová poptávka
  → zalozPoptavku(): číslo POP26-…, řádky, přílohy, historie, kontakt v CRM podle e-mailu
  → Vyřizuje člověk systému (Nastavení → Eshopy → Poptávky), push jemu; bez člověka těm, kdo vidí všechny systémy
  → z formuláře: e-mail celé poptávky do schránky e-shopu (Reply-To = zákazník)
  → nabídka e-mailem → Vytvořit objednávku → běžná objednávka e-shopu (zálohovka, expedice, faktura)
```

### Faktura
```
Nová faktura (z objednávky nebo ručně)
  → Generování čísla z číselné řady
  → Výpočet DPH
  → PDF rendering (Puppeteer)
  → E-mail zákazníkovi (Resend)
  → POHODA XML export (pro účetní software)
```

### Bankovní import
```
Fio CSV import
  → Parsování fio-parser.js
  → INSERT accounting_bank_transactions
  → Ruční párování: transakce ↔ faktura nebo účtenka
  → Aktualizace stavu faktury (Zaplacena)
```

### Push notifikace
```
Uživatel zapne notifikace v Můj profil, záložka Notifikace
  → Browser vyžádá permission
  → Subscription uložena do push_subscriptions
  → Při nové objednávce: sendPushToAll() → broadcast
  → Klik na notifikaci → otevření detailu objednávky
```
