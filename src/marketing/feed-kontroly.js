/**
 * Kontrola položek produktových feedů e-shopu. Čisté funkce: dostanou
 * přečtené feedy (src/marketing/feed-xml.js), prodávané zboží z objednávek
 * a stav položek z Merchant Center a vrátí řádky snímku s nálezy
 * a souhrn po feedech. Síť a databáze jsou v src/marketing/feedy.js.
 *
 * ## Závažnost
 *
 * - **2 chyba** – kanál položku nezobrazí nebo zamítne (bez názvu, odkazu,
 *   obrázku nebo ceny, zdvojené ID, zamítnuto v Merchant Center).
 * - **1 varování** – položka jde ven, ale hůř (chybí EAN u Googlu, popis,
 *   dlouhý název, jiná cena v jiném feedu, omezeno v Merchant Center,
 *   prodávané zboží, které není v žádném feedu).
 * - **0 informace** – stojí za vědomí, ale není co opravovat hned (není
 *   skladem, chybí EAN u srovnávače, prodávané zboží chybí jen v tomhle
 *   feedu, ale v jiném je – feedy se záměrně liší, Toneráček například
 *   do Googlu nedává část kompatibilních náplní).
 *
 * Závažnost řádku je nejvyšší závažnost jeho nálezů; stránka Feedy podle ní
 * řadí a filtruje a do počtů `chyb` a `varovani` jde jen 2 a 1.
 */

import { jePseudoPolozka } from './kpi.js';

export const ZAVAZNOST = Object.freeze({ info: 0, varovani: 1, chyba: 2 });

/** Nálezy: závažnost a popis pro stránku. Pořadí je pořadí ve filtru. */
export const PROBLEMY = Object.freeze({
  merchant_zamitnuto: { zavaznost: 2, popis: 'Zamítnuto v Merchant Center' },
  bez_ceny:           { zavaznost: 2, popis: 'Chybí cena nebo je nulová' },
  bez_obrazku:        { zavaznost: 2, popis: 'Chybí obrázek' },
  bez_odkazu:         { zavaznost: 2, popis: 'Chybí odkaz na produkt' },
  bez_nazvu:          { zavaznost: 2, popis: 'Chybí název' },
  duplicita:          { zavaznost: 2, popis: 'Stejné ID je ve feedu víckrát' },
  chybi:              { zavaznost: 1, popis: 'Prodává se, ale není v žádném feedu' },
  cena_rozdil:        { zavaznost: 1, popis: 'Jiná cena než v jiném feedu' },
  merchant_omezeno:   { zavaznost: 1, popis: 'Omezeno v Merchant Center' },
  bez_ean:            { zavaznost: 1, popis: 'Chybí EAN' },
  nazev_dlouhy:       { zavaznost: 1, popis: 'Název je delší, než kanál zobrazí' },
  bez_popisu:         { zavaznost: 1, popis: 'Chybí popis' },
  chybi_zde:          { zavaznost: 0, popis: 'Prodává se, v tomhle feedu není (v jiném ano)' },
  bez_ean_srovnavac:  { zavaznost: 0, popis: 'Chybí EAN pro párování' },
  nedostupne:         { zavaznost: 0, popis: 'Není skladem' },
});

/** Nejdelší název, který kanál zobrazí celý (Google 150 znaků, Meta 200). */
export const MAX_DELKA_NAZVU = Object.freeze({ google: 150, meta: 200 });

/** Pořadí, ve kterém se hledá referenční cena (Google je feed, podle kterého běží Nákupy). */
export const PORADI_KANALU = ['google', 'meta', 'heureka', 'zbozi'];

/** Rozdíl cen, který už se hlásí (haléřové zaokrouhlení ne). */
export const TOLERANCE_CENY = 0.5;

/** Klíč SKU pro párování: bez mezer okolo a malými písmeny (Google vrací ID malými). */
export const klicSku = (sku) => String(sku ?? '').trim().toLowerCase();

/**
 * Stav položky Merchant Center (Merchant API `products`) → `{ stav,
 * problemy }`. Stav: `zamitnuto` (aspoň jedna destinace ji zamítla),
 * `omezeno` (snížená viditelnost), `ceka` (čeká na kontrolu),
 * `schvaleno`. Problémy jen ty, které něco dělají (DISAPPROVED,
 * DEMOTED); NOT_IMPACTED jsou rady bez dopadu.
 */
export function stavMerchantu(produkt) {
  const status = produkt?.productStatus ?? {};
  const destinace = Array.isArray(status.destinationStatuses) ? status.destinationStatuses : [];
  const problemy = (Array.isArray(status.itemLevelIssues) ? status.itemLevelIssues : [])
    .filter(i => i?.severity === 'DISAPPROVED' || i?.severity === 'DEMOTED')
    .map(i => ({
      kod: String(i.code ?? ''),
      popis: String(i.description ?? ''),
      detail: String(i.detail ?? ''),
      atribut: String(i.attribute ?? ''),
      zavaznost: i.severity,
      kontext: String(i.reportingContext ?? ''),
      odkaz: String(i.documentation ?? ''),
    }));
  const neprazdne = (a) => Array.isArray(a) && a.length > 0;
  let stav = 'schvaleno';
  if (destinace.some(d => neprazdne(d?.disapprovedCountries)) || problemy.some(p => p.zavaznost === 'DISAPPROVED')) stav = 'zamitnuto';
  else if (problemy.some(p => p.zavaznost === 'DEMOTED')) stav = 'omezeno';
  else if (destinace.some(d => neprazdne(d?.pendingCountries)) && !destinace.some(d => neprazdne(d?.approvedCountries))) stav = 'ceka';
  return { stav, problemy };
}

/** Produkty z Merchant API → Map(klíč SKU → stav). Bez `offerId` se přeskočí. */
export function mapaMerchantu(produkty) {
  const mapa = new Map();
  for (const p of produkty ?? []) {
    const klic = klicSku(p?.offerId);
    if (!klic || mapa.has(klic)) continue;
    mapa.set(klic, stavMerchantu(p));
  }
  return mapa;
}

/** Závažnost řádku = nejvyšší závažnost nálezů. */
export function zavaznostNalezu(problemy) {
  let max = 0;
  for (const kod of problemy) max = Math.max(max, PROBLEMY[kod]?.zavaznost ?? 0);
  return max;
}

const prazdne = (s) => !String(s ?? '').trim();

/** Nálezy jedné položky, které nepotřebují ostatní feedy. */
function nalezyPolozky(p, kanal, sGoogleBezIdentifikatoru) {
  const nalezy = [];
  if (prazdne(p.nazev)) nalezy.push('bez_nazvu');
  if (prazdne(p.odkaz)) nalezy.push('bez_odkazu');
  if (prazdne(p.obrazek)) nalezy.push('bez_obrazku');
  if (p.cena == null || !(p.cena > 0)) nalezy.push('bez_ceny');
  const maxNazvu = MAX_DELKA_NAZVU[kanal];
  if (maxNazvu && String(p.nazev ?? '').trim().length > maxNazvu) nalezy.push('nazev_dlouhy');
  if (prazdne(p.popis)) nalezy.push('bez_popisu');
  if (prazdne(p.ean)) {
    if (kanal === 'google' && !p.bezIdentifikatoru) nalezy.push('bez_ean');
    if ((kanal === 'heureka' || kanal === 'zbozi') && !sGoogleBezIdentifikatoru) nalezy.push('bez_ean_srovnavac');
  }
  if (p.dostupnost === 'nedostupne') nalezy.push('nedostupne');
  return nalezy;
}

/**
 * Zkontroluje přečtené feedy e-shopu.
 *
 * - `feedy`: `[{ kanal, polozky }]` – jen feedy, které se v tomhle běhu
 *   povedlo přečíst.
 * - `prodane`: `[{ sku, nazev, kusu, objednavek, posledni }]` – zboží
 *   z objednávek za posledních 90 dní (pseudo-položky se vynechají tady).
 * - `merchant`: Map z `mapaMerchantu()` nebo null (Merchant nenapojený
 *   nebo nedostupný) – týká se jen kanálu `google`.
 * - `vsechnyPrecteny`: false, když se některý aktivní feed nepřečetl. Pak
 *   se prodávané zboží mimo feedy nehlásí jako „není v žádném feedu“ –
 *   mohlo by být právě v tom nepřečteném.
 *
 * Vrací `Map(kanal → { radky, souhrn })`. Řádek je ve tvaru tabulky
 * `marketing_feed_polozky` (bez feed_id a shop_id), souhrn
 * `{ polozek, bezId, chyb, varovani, problemy: { kod: počet }, merchantMimoFeed }`.
 */
export function zkontrolujFeedy({ feedy, prodane = [], merchant = null, vsechnyPrecteny = true }) {
  const serazene = [...feedy].sort((a, b) => PORADI_KANALU.indexOf(a.kanal) - PORADI_KANALU.indexOf(b.kanal));

  // Výskyt SKU po feedech: kvůli referenční ceně, EAN srovnávačů a zboží mimo feedy.
  const poFeedech = new Map();  // kanal → Map(klíč → první položka)
  const pocty = new Map();      // kanal → Map(klíč → počet výskytů)
  const bezId = new Map();
  for (const { kanal, polozky } of serazene) {
    const prvni = new Map();
    const vyskyty = new Map();
    let bez = 0;
    for (const p of polozky ?? []) {
      const klic = klicSku(p.sku);
      if (!klic) { bez += 1; continue; }
      vyskyty.set(klic, (vyskyty.get(klic) ?? 0) + 1);
      if (!prvni.has(klic)) prvni.set(klic, p);
    }
    poFeedech.set(kanal, prvni);
    pocty.set(kanal, vyskyty);
    bezId.set(kanal, bez);
  }

  const google = poFeedech.get('google');
  const referencniCena = (klic) => {
    for (const { kanal } of serazene) {
      const p = poFeedech.get(kanal).get(klic);
      if (p && p.cena != null && p.cena > 0) return { kanal, cena: p.cena };
    }
    return null;
  };

  const prodaneZbozi = new Map();
  for (const z of prodane ?? []) {
    const klic = klicSku(z.sku);
    if (!klic || jePseudoPolozka(z.sku) || prodaneZbozi.has(klic)) continue;
    prodaneZbozi.set(klic, z);
  }

  const vysledek = new Map();
  for (const { kanal } of serazene) {
    const prvni = poFeedech.get(kanal);
    const vyskyty = pocty.get(kanal);
    const radky = [];
    const problemy = {};
    let chyb = 0;
    let varovani = 0;
    const zapocti = (radek) => {
      for (const kod of radek.problemy) problemy[kod] = (problemy[kod] ?? 0) + 1;
      if (radek.zavaznost === 2) chyb += 1;
      else if (radek.zavaznost === 1) varovani += 1;
    };

    for (const [klic, p] of prvni) {
      const sGoogleBezIdentifikatoru = Boolean(google?.get(klic)?.bezIdentifikatoru);
      const nalezy = nalezyPolozky(p, kanal, sGoogleBezIdentifikatoru);
      const detail = {};
      const pocet = vyskyty.get(klic) ?? 1;
      if (pocet > 1) { nalezy.unshift('duplicita'); detail.vyskytu = pocet; }

      const ref = referencniCena(klic);
      if (ref && ref.kanal !== kanal && p.cena != null && p.cena > 0 && Math.abs(p.cena - ref.cena) > TOLERANCE_CENY) {
        nalezy.push('cena_rozdil');
        detail.referencniCena = ref.cena;
        detail.referencniKanal = ref.kanal;
      }
      if (p.mena && p.mena !== 'CZK') detail.mena = p.mena;
      // Skupina variant (item_group_id): stránka Produkty podle ní sčítá barvy jedné příze.
      if (String(p.skupina ?? '').trim()) detail.skupina = String(p.skupina).trim().slice(0, 200);

      let merchantStav = '';
      let merchantProblemy = [];
      if (kanal === 'google' && merchant) {
        const m = merchant.get(klic);
        if (m) {
          merchantStav = m.stav;
          merchantProblemy = m.problemy;
          if (m.stav === 'zamitnuto') nalezy.unshift('merchant_zamitnuto');
          else if (m.stav === 'omezeno') nalezy.push('merchant_omezeno');
        } else {
          merchantStav = 'nezname';
        }
      }

      const prodano = prodaneZbozi.get(klic);
      if (prodano) detail.prodano = { kusu: prodano.kusu, objednavek: prodano.objednavek };

      const radek = {
        sku: String(p.sku).trim(),
        ve_feedu: true,
        nazev: String(p.nazev ?? '').trim(),
        kategorie: String(p.kategorie ?? '').trim(),
        cena: p.cena ?? null,
        dostupnost: p.dostupnost ?? '',
        ean: String(p.ean ?? '').trim(),
        obrazek: String(p.obrazek ?? '').trim(),
        odkaz: String(p.odkaz ?? '').trim(),
        problemy: nalezy,
        zavaznost: zavaznostNalezu(nalezy),
        detail,
        merchant_stav: merchantStav,
        merchant_problemy: merchantProblemy,
      };
      radky.push(radek);
      zapocti(radek);
    }

    // Prodávané zboží, které v tomhle feedu chybí.
    for (const [klic, z] of prodaneZbozi) {
      if (prvni.has(klic)) continue;
      const jinde = serazene.some(f => f.kanal !== kanal && poFeedech.get(f.kanal).has(klic));
      const kod = !jinde && vsechnyPrecteny ? 'chybi' : 'chybi_zde';
      const radek = {
        sku: String(z.sku).trim(),
        ve_feedu: false,
        nazev: String(z.nazev ?? '').trim(),
        kategorie: '', cena: null, dostupnost: '', ean: '', obrazek: '', odkaz: '',
        problemy: [kod],
        zavaznost: zavaznostNalezu([kod]),
        detail: { prodano: { kusu: z.kusu, objednavek: z.objednavek, posledni: z.posledni ?? null } },
        merchant_stav: '', merchant_problemy: [],
      };
      radky.push(radek);
      zapocti(radek);
    }

    let merchantMimoFeed = null;
    if (kanal === 'google' && merchant) {
      merchantMimoFeed = 0;
      for (const klic of merchant.keys()) if (!prvni.has(klic)) merchantMimoFeed += 1;
    }

    vysledek.set(kanal, {
      radky,
      souhrn: { polozek: prvni.size, bezId: bezId.get(kanal), chyb, varovani, problemy, merchantMimoFeed },
    });
  }
  return vysledek;
}
