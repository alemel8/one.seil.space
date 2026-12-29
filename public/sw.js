// Service Worker – one.seil.space
// Základní install prompt, bez offline cache (systém vyžaduje připojení k DB)

// Verzi je nutné zvednout při každé změně CSS/JS ve /static/. Do v2 se
// statika servírovala cache-first z nikdy neměněné cache, takže nainstalovaná
// PWA držela první stažené CSS napořád a nové styly se k ní nikdy nedostaly.
// v3: public/chart.umd.min.js je skutečný Chart.js 4.4.7 místo 431B stubu.
// v4: téma před vykreslením, sbalitelné menu, záložky detailů, hledání
//     (layout.css, components.css, variables.css, app.js).
// v5: režim úprav na detailech (components.css, upravy.js, app.js)
// v6: pomlčky v textech skriptů a komentářích stylů (U+2014 → U+2013)
// v7: pojistka proti dvojkliku, návrat po uložení, rozepsané hodnoty po chybě (upravy.js, app.js)
// v8: kontrola při Uložit, cizí změna se nepřepíše (upravy.js)
// v9: statika beze změny, podle verze je zvenku vidět nasazení migrace 045
// v10: stránkování seznamů, sdílené záložky, tokeny kontrastu (variables.css, components.css, app.js)
// v11: statika beze změny, podle verze je zvenku vidět nasazení migrace 046
// v12: filtr dokladů s obdobím (app.js, components.css)
// v14: přepočet cizích měn v přehledech, varování pod částkou (components.css);
//      podle verze je zvenku vidět nasazení migrace 049
// v15: celkový přehled objednávek a marketingu, dlaždice e-shopů, pohyb
//      (components.css, prehledy.css, prehledy.js, marketing.js)
// v16: nová domovská stránka, Finance a Monitoring bez posouvání (domov.css, domov.js)
// v17: projekt – aplikace na VPS a časová osa interakcí (components.css)
// v18: Finanční přehled v rámci domovské stránky (domov.css, domov.js)
// v19: kadence expedice v nastavení e-shopu – dny jako přepínací tlačítka
//      (components.css); podle verze je zvenku vidět nasazení migrace 056
// v20: ARES ve Firmách – založení firmy z IČO a aktualizace v režimu úprav
//      (ares.js, components.css)
// v21: rozbalovací nabídky s hledáním (vyber.js, components.css, upravy.js)
// v22: statika beze změny, podle verze je zvenku vidět nasazení migrace 057
//      (kontaktní osoba projektu z týmu)
// v23: projekt – záložky Aplikace a Podprojekty sloučené (šablona; verze kvůli ověření nasazení zvenku)
// v24: Účetnictví → Poptávky (statika beze změny; verze kvůli ověření nasazení migrace 058 zvenku)
// v25: název skupiny v menu vede na první podstránku, šipka zvlášť rozbaluje (layout.css, app.js)
// v26: poptávky po systémech, hláška při Uložit u záznamu, ke kterému už není přístup
//      (upravy.js); podle verze je zvenku vidět nasazení migrace 061
// v27: Marketing v rámci domovské stránky – výkon, kampaně, návštěvnost,
//      náklady z faktur (domov.css, domov.js); marketing.js odstraněn
// v28: menu ve třech úrovních – skupiny v Účetnictví, obal podstránek bez
//      stropu výšky, šipky po úrovních (layout.css, app.js)
// v30: Vydané nabídky a karta Navázané doklady (components.css); podle verze
//      je zvenku vidět nasazení migrace 067
// v31: statika beze změny, nákupní strana (Vydané poptávky, Přijaté nabídky);
//      podle verze je zvenku vidět nasazení migrace 068
// v32: pletařky etapa 2 (karta Pletařky v poptávce), nasazeno samostatně
//      z origin/main; podle verze je zvenku vidět nasazení migrace 066
// v33: sloučení v30, v31 a v32 (Vydané nabídky, nákupní strana, pletařky)
// v34: balík pletařce a práce pletařky (formulář schválení, editor řádků), migrace 069
// v35: Obchod → Katalog (obchod.css, obchod.js); podle verze je zvenku vidět nasazení migrací 070 a 071
// v36: Sklad pro tisíce karet – hledání a stránkování, návrhy karet (obchod.css, sklad-karty.js)
// v37: Obchod → Slevové kódy (obchod.css); podle verze je zvenku vidět nasazení migrace 074
// v38: UUID v adresách Katalogu a Sortimentu, záložky detailu, náhledy fotek (obchod.css, obchod.js); podle verze je zvenku vidět nasazení migrace 081
// v39: karty detailu Katalogu a Sortimentu pod sebou přes celou šířku (obchod.css); UUID v adresách Účetnictví
// v41: GA4 v Marketingu (kampaně, produkty, zapojení, Teď na webu); v40 vynechána, držela ji tato větev
// v42: Přehled jako první záložka Práce, Monitoringu, CRM a Obchodu (domov.css, domov.js)
// v43: UUID v adresách CRM; odkaz na firmu se stejným IČO z ARES (ares.js) a na fakturu v nákladech Marketingu (domov.js) z url serveru
// v44: UUID v adresách Projektů, Práce, Lidí, Skladu a nastavení e-shopu (bez změny statických souborů; podle verze je zvenku vidět nasazení)
// v45: přílohy a doklady účtenek a přijatých faktur na veřejných adresách (doklad-nahled.js jen komentář)
// v46: /media/ vydá jen profilové fotky (bez změny statických souborů, značka nasazení)
// v47: dlaždice naposledy otevřených stránek na domovské stránce (domov.css); podle verze je zvenku vidět nasazení migrace 091
// v49: okamžité a zapamatované filtry seznamů (filtry.js), potvrzovací okno místo confirm() (potvrzeni.js, components.css)
// v50: pod jménem v menu pozice ve firmě místo role, dlouhá se ořízne (layout.css)
// v51: detail přijaté objednávky se záložkami, stav v záhlaví s potvrzením, volba v potvrzovacím okně, „Ukládám…“ a rozepsané úpravy při změně stavu (potvrzeni.js, upravy.js, components.css)
// v52: výdejní místo Zásilkovny z mapy místo ručního zadání (vyber-mista.js, components.css), štítky pro pletařky
// v53: inventura s průběžným ukládáním a přilepeným záhlavím (inventura.js, filtry.js, obchod.css);
//      podle verze je zvenku vidět nasazení migrace 103
// v54: úprava položek přijaté objednávky (bez změny statických souborů); podle verze je zvenku vidět nasazení migrace 104
// v55: Katalog s nákupem, marží a cenou na trhu (obchod.js, obchod.css); podle verze je zvenku vidět nasazení migrace 105
// v56: Katalog s filtry, řazením a drženou hlavičkou tabulky (obchod.css)
// v57: dotazy pletařek k zakázkám na kartě poptávky (bez změny statických souborů); podle verze je zvenku vidět nasazení migrace 106
// v58: práce pletařek na jejich kartě a na kartě poptávky (bez změny statických souborů); podle verze je zvenku vidět nasazení migrací 107 a 108
// v59: zakázka pletařky od závazného potvrzení po předání kusu na kartě poptávky (kus-pletarky.js, zivnost.js, upravy.js) a štítek na výrobek
//      (stitek-vyrobku.js); podle verze je zvenku vidět nasazení migrací 109 až 113
// v60: odměny pletařkám a jejich doklady v účetnictví (bez změny statických souborů); podle verze je zvenku vidět nasazení migrací 114 až 117
// v61: obrazovky Účetnictví → Odměny pletařkám, oba dny předání a převzetí naráz (kus-pletarky.js), tisk štítku na výrobek z nabídky prohlížeče (stitek-vyrobku.js)
const CACHE_NAME = 'one-seil-v61';

// Při instalaci – předcache jen statické assets
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache =>
      cache.addAll(['/static/css/variables.css', '/static/css/layout.css', '/static/css/components.css'])
    )
  );
  self.skipWaiting();
});

// Aktivace – smaž staré cache
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Push notifikace
self.addEventListener('push', event => {
  let data = { title: 'Nová objednávka', body: '', url: '/ucetnictvi/objednavky' };
  try { data = { ...data, ...event.data.json() }; } catch {}
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/static/img/icon-192.png',
      badge: '/static/img/icon-192.png',
      data: { url: data.url },
      vibrate: [200, 100, 200],
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      const existing = list.find(c => c.url.includes(self.location.origin) && 'focus' in c);
      if (existing) return existing.focus().then(c => c.navigate(url));
      return clients.openWindow(url);
    })
  );
});

// Fetch – network first, fallback na cache pro statiku
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Statické soubory: network first, cache jen jako záloha pro offline.
  // Cache-first tu byla chyba – po nasazení nových stylů PWA dál servírovala
  // ty staré a rozbité rozložení šlo spravit jen přeinstalováním aplikace.
  if (url.pathname.startsWith('/static/')) {
    event.respondWith(
      fetch(event.request)
        .then(resp => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then(c => c.put(event.request, copy)).catch(() => {});
          }
          return resp;
        })
        .catch(() => caches.match(event.request).then(cached => cached || Response.error()))
    );
    return;
  }

  // Vše ostatní: network only (dynamické stránky, API)
  event.respondWith(fetch(event.request));
});
