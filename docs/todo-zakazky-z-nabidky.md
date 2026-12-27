# TODO – první ostrá zakázka z nabídky (Dílna Vlněnka)

Celý tok (poptávka → vydaná nabídka → schválení s balíkem pletařce →
zálohová faktura → platba → konečná faktura a odpis skladu → expedice) je
nasazený od 8. 12. 2026 a lokální zkouška prošla 28 z 28 kontrol. Hotovo
je i nastavení:

- výjimka v Cloudflare pro `/api/orders/podat-balik`, `/api/orders/odepsat-sklad`,
  `/api/auth/pozvanka`, `/api/stripe/webhook` a `/api/health`; Bot Fight Mode
  zůstává zapnutý, volání ze serveru One SEIL projdou (ověřeno 8. 12.);
- přepínač **Zakázky z nabídky** u Dílny zapnutý;
- poptávky Dílny vyřizuje Nikola Melechovská;
- automatické rozesílání poptávek pletařkám zapnuté.

Zbývá:

---

## 1. Push notifikace

Dnes nemá v One SEIL zaregistrované zařízení nikdo, takže push o nové
poptávce ani o chybě (odpis skladu, nižší platba) nikomu nepřijde.

- [ ] Nikola: One SEIL → **Můj profil → Notifikace → Povolit notifikace**, pak **Poslat zkušební**
- [ ] Jednatel: totéž
- [ ] Na iPhonu nejdřív v Safari **Sdílet → Přidat na plochu** a One SEIL otevírat z plochy, jinak push nefunguje

## 2. Pletařka pro balík

- [ ] V CRM → Pletařky: pletařka, které se pošle příze, má vyplněný **telefon** a **výdejní místo Zásilkovny**
- [ ] Na poptávce je pletařka vybraná v kartě **Pletařky**. Bez výběru formulář schválení doručení Pletařce nenabídne a řekne proč

## 3. Po první zakázce zkontrolovat

- [ ] Po zaplacení zálohovky má zákazník e-mail s konečnou fakturou a v historii nabídky je „Web e-shopu odepsal sklad k objednávce #…“
- [ ] Nejbližší expedice Dílny (st a ne v 19:00) podala balík na jméno a telefon pletařky
- [ ] Po převzetí balíku Zásilkovnou je objednávka Vyřízena a druhá faktura nevznikla
- [ ] Když odpis nebo podání balíku hlásí chybu 403, blokuje je Cloudflare: vypnout **Bot Fight Mode** (Security → Bots) a zkusit znovu

## 4. Později, jen se souhlasem majitele

- [ ] Migrací smazat staré sloupce nabídky z `poptavky` (`nabidka_text`, `nabidka_plati_do`, `nabidka_odeslana_at`). Nic je už nezapisuje, čte je detail poptávky a textový návrh nabídky
- [ ] Mimo plán, až bude potřeba: odkaz pro zákazníka ke schválení nabídky, PDF nabídky, nákupní objednávky dodavatelům
