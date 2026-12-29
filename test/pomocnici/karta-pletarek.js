// Karta Pletařky na detailu poptávky pro testy: vykreslení šablony
// (views/pages/accounting/poptavka.ejs) bez serveru a databáze, řádky, jak je
// karta dostává z routy, a čtení formulářů a hlášek z HTML.
//
//   import { formular, karta, osl, vKarte } from './pomocnici/karta-pletarek.js';

import assert from 'node:assert/strict';
import { hodnotyFormulare, vykresliStranku } from './render.js';
import { JAZYKY } from '../../src/routes/poptavky.js';
import { STAVY_OSLOVENI } from '../../src/pletarky-rozeslani.js';
import { KATEGORIE_FOTEK_KUSU, KATEGORIE_PRILOH_POPTAVKY, STAVY_POPTAVEK, ZDROJE_POPTAVEK } from '../../src/poptavky.js';
import { PREKAZKY_ZALOZENI } from '../../src/nabidky.js';
import { sestavRetez } from '../../src/navazane-doklady.js';
import { sVzhledem } from '../../src/eshop-vzhled.js';

// ── Čtení HTML ─────────────────────────────────────────────────

/** Text z HTML zpátky: entity, které píše EJS. */
export const dekoduj = (s) => s.replace(/&(amp|lt|gt|#34|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', '#34': '"', '#39': "'" }[e]));

/** Karta Pletařky v detailu: od jejího id po Historii. */
export function vKarte(html) {
  const od = html.indexOf('id="pletarky"');
  return od < 0 ? '' : html.slice(od, html.indexOf('>Historie</h2>', od));
}

/** Formuláře stránky: [{ akce, html, hodnoty (co prohlížeč odešle), otevreny (rozbalený ve všech <details>, ve kterých leží) }]. */
export function formulare(html) {
  return [...html.matchAll(/<form\b[^>]*\baction="([^"]*)"[^>]*>[\s\S]*?<\/form>/g)].map((m) => {
    const obaly = [];
    for (const [znacka] of html.slice(0, m.index).matchAll(/<details\b[^>]*>|<\/details>/g)) {
      if (znacka === '</details>') obaly.pop(); else obaly.push(/\bopen\b/.test(znacka));
    }
    return {
      akce: m[1], html: m[0],
      hodnoty: hodnotyFormulare(`<form id="f">${m[0].replace(/^<form\b[^>]*>/, '')}`, 'f'),
      otevreny: obaly.length > 0 && obaly.every(Boolean),
    };
  });
}
/** Jediný formulář, jehož adresa končí na `konec`; undefined, když není. */
export function formular(html, konec) {
  const nalezene = formulare(html).filter((f) => f.akce.endsWith(konec));
  assert.ok(nalezene.length <= 1, `formulář ${konec} je na stránce ${nalezene.length}×`);
  return nalezene[0];
}
/** Obsah hlášky (role="alert") jako text. */
export const alert = (html) => dekoduj([...html.matchAll(/role="alert"[^>]*>([\s\S]*?)(?=<div class="form-group">|<fieldset|<form|<section|<ul class="pop-pletarky-stav"|<\/form>)/g)]
  .map((m) => m[1]).join(' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
/** Text jen ke čtení, který obsluha napsala a formulář už nabídnout nejde. */
export const jenKeCteni = (html) => [...html.matchAll(/data-napsano>([\s\S]*?)<\/div>/g)].map((m) => dekoduj(m[1]));

// ── Šablona ────────────────────────────────────────────────────

export const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });
export const DILNA = sVzhledem({ id: 2, slug: 'dilnavlnenka', name: 'Dílna Vlněnka', active: true, color_primary: '#B5536B', logo_mark_url: '' });
export const kdy = (den, hodina = 9) => new Date(Date.UTC(2026, 11, den, hodina));
export const QID = (n) => String(n).padStart(32, '0');

/** Detail poptávky bez proměnných karty Pletařky (jako ho vykreslují starší testy). */
export function detail({ poptavka: p = {}, ...prepis } = {}) {
  const radek = {
    id: 'pop1', cislo: 'POP26-0007', shop_id: 2, zdroj: 'eshop', typ: 'Upletení', nazev: 'Svetr', stav: 'nova',
    jmeno: 'Jana Nováková', email: 'jana@pletarky-test.cz', telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: 'Dobrý den', udaje: [],
    zdroj_url: '', souhlas_text: '', souhlas_at: null, crm_contact_id: null, crm_company_id: null, vyrizuje: null, zhotovitel: '',
    nabidka_text: '', nabidka_plati_do: null, nabidka_odeslana_at: null, poznamka_obsluhy: '', smazat_po: new Date('2027-12-01T00:00:00Z'),
    shop_order_id: null, prijato_at: kdy(1), eshop_nazev: 'Dílna Vlněnka', eshop_slug: 'dilnavlnenka', eshop_aktivni: true,
    vyrobni_kroky: true, uchovani_mesicu: 12, kontakt_jmeno: null, kontakt_prijmeni: null, kontakt_email: null, crm_firma: null,
    objednavka_cislo: null, objednavka_stav: null, vyrizuje_jmeno: null, vyrizuje_prijmeni: null, vyrizuje_public_id: null, ...p,
  };
  return vykresliStranku('accounting/poptavka', {
    poptavka: radek, polozky: [], soubory: [], udalosti: [], eshop: DILNA, vsechny: [DILNA], SEIL, lide: [],
    JAZYKY, KATEGORIE_PRILOH_POPTAVKY, KATEGORIE_FOTEK_KUSU, ZDROJE_POPTAVEK, STAVY_POPISKY: STAVY_POPTAVEK, stavy: STAVY_POPTAVEK, soucet: 0,
    eshopLzeMenit: false,
    smiCrm: true, hledatKontakt: '', nalezeneKontakty: [], nelzeSmazat: null, chybaSmazani: null, ulozeno: null, error: null,
    rezimUprav: false, kartaHlasky: null, nabidky: [],
    retez: sestavRetez({ poptavka: radek, nabidky: [], order: null }, {
      prava: { poptavka: true, nabidky: true, objednavka: true, faktury: true }, kotva: { poptavkaId: radek.id },
    }),
    ridiSeNabidkou: false, smiNabidky: true, prekazkaNabidky: null, PREKAZKY_ZALOZENI, nabidkaPostaru: false,
    ...prepis,
  });
}

/** Oslovení jako z osloveniPoptavky(). */
export const osl = (id, stav, prepis = {}) => ({
  id, pletarka_id: `pl${id}`, stav, cena_prace: stav === 'nabidla' ? 1500 : null, termin: stav === 'nabidla' ? new Date('2027-01-20T00:00:00Z') : null,
  zprava: '', predloha_odeslana: false, odeslano_at: kdy(2), odpoved_at: ['nabidla', 'odmitla'].includes(stav) ? kdy(3) : null, rozhodnuto_at: null,
  zapsal: null, chyba: '', created_at: kdy(2), profil_smazan_at: null, pletarka_stav: 'spolupracuje', jmeno: `Pletařka ${id}`, ...prepis,
});
/** Dotaz jako z kartaOtazek(): čeká na odpověď. */
export const dot = (n, osloveniId, prepis = {}) => ({
  id: QID(n), osloveni_id: osloveniId, pletarka_id: `pl${osloveniId}`, jmeno: `Pletařka ${osloveniId}`, ve_hre: true, text: 'Jak dlouhý má být rukáv?',
  z_uctu: true, polozena_at: kdy(4), zapsal_jmeno: null, zakaznikovi_text: '', zakaznikovi_at: null, zakaznikovi_jmeno: null,
  odpoved: '', odpoved_at: null, odpovedel_jmeno: null, i_ostatnim: false, lze_vsem: true, ostatnich: 1,
  navrh_ostatnim: prepis.text ?? 'Jak dlouhý má být rukáv?', navrh_zakaznikovi: prepis.text ?? 'Jak dlouhý má být rukáv?', ...prepis,
});
export const odpovezeny = (n, osloveniId, prepis = {}) => dot(n, osloveniId, {
  odpoved: 'Dlouhý, 62 cm.', odpoved_at: kdy(5), odpovedel_jmeno: 'Olga Obsluhová', lze_vsem: undefined, ostatnich: undefined, ...prepis,
});

/** Karta s daty z routy (kartaPletarek): dva dotazy čekají, tři pletařky jsou ve hře. */
export function karta({ poptavka: p = {}, otazky = [dot(1, 12), dot(2, 11)], spolecne = [], veHre = [11, 12, 13], ...prepis } = {}) {
  return detail({
    poptavka: p, osloveni: [osl(11, 'nabidla'), osl(12, 'odeslano'), osl(13, 'odmitla')],
    rozeslani: { rozeslat: false, predloha_pletarkam: false, rozeslano_at: kdy(2) }, kandidatu: 0, znackaPletarek: null, automatikaPletarek: false,
    predlohaPletarek: { pocet: 0, rucne: 0, chybi: 0 }, STAVY_OSLOVENI, STARI_DNI: 7, smiPletarky: true,
    dotazy: { ceka: otazky.filter((t) => t.ve_hre && !t.odpoved_at).length, veHre, otazky, spolecne },
    dotazZakaznikovi: { email: 'jana@pletarky-test.cz', kopie: 'obchod@pletarky-test.cz', anglicky: false },
    externiIdDotazu: '0f9d3a52-0000-4000-8000-000000000001', LIMITY_DOTAZU: { otazka: 2000, odpoved: 4000 },
    ...prepis,
  });
}
