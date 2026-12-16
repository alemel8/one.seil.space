// Výběr stavu přijaté objednávky v záhlaví detailu.
//
// Požadavek majitele 16. 12. 2026: změna stavu vpravo nahoře a po výběru
// potvrzovací okno One SEIL (public/js/potvrzeni.js, select
// data-potvrdit-zmenu). Každá volba nese vlastní otázku a ta říká jen to,
// co přepnutí opravdu udělá:
//
//   Vyřízena    vyridObjednavku (src/vyrizeni-objednavky.js): s fakturou jen
//               stav; jinak podání balíku (bez čísla zásilky), faktura
//               a e-mail s ní; převod bez zaplacené zálohovky nepustí
//   Stornována  POST /stav (src/routes/toneracek.js): jen stav a e-mail
//               o stornu, když je zaškrtnutý a objednávka má e-mail
//   Přijata     jen stav, zákazníkovi nic
//
// Dopad na expedici do skladu (podminka v src/expedice.js, stav po přepnutí
// z stavSkladuPoZmene) jen u e-shopu s adresou skladu. Dílna a ostatní
// e-shopy bez skladu do skladu nic neposílají, otázka o skladu mlčí.
// Čistý modul bez databáze, data dodá routa detailu.

import { ceskeDatum, prazskeDatum } from './prazsky-cas.js';

const VYRIZENA = 'Vyřízena';
const STORNOVANA = 'Stornována';
const PRIJATA = 'Přijata';
const NEZDARILA = 'Platba se nezdařila';

/** Stavy skladu, ze kterých objednávka jde do skladu (STAVY_K_ODESLANI v src/stav-skladu.js). */
const DO_SKLADU = new Set(['ceka', 'blokovano']);

/** Popisek vypnuté volby Vyřízena u nezaplaceného převodu. */
export const VYRIZENA_CEKA_NA_PLATBU = 'Vyřízena (čeká na platbu)';

/** Zaškrtávátko formuláře, které okno ukáže u storna (POST /stav čte send_email). */
export const VOLBA_EMAILU_STORNA = 'send_email';

const text = (v) => String(v ?? '').trim();
const spoj = (vety) => vety.filter(Boolean).join(' ');

/** Převod bez zaplacené zálohovky a bez faktury: vyřízení ho odmítne (proforma-nezaplacena). */
export function cekaNaPlatbu(order, { invoice = null, proforma = null } = {}) {
  return order?.payment_method === 'Bankovní převod' && !invoice && proforma?.status !== 'Zaplacena';
}

/**
 * Věta o expedici do skladu po přepnutí na `cil`, jen u e-shopu se skladem.
 * Do skladu jde objednávka ve stavu Čeká na expedici nebo Nešlo do skladu
 * (podminkaKExpedici, tlačítko Odeslat do skladu); zadrženou zkusí další běh
 * znovu, ale může ji zadržet zase, proto u ní slib jen pokusu.
 */
function vetaSkladu(cil, { order, maSklad, skladPo, kadence }) {
  if (!maSklad) return '';
  if (cil === STORNOVANA && order.warehouse_sent_at) {
    return `Sklad ji dostal ${ceskeDatum(prazskeDatum(order.warehouse_sent_at))}, storno mu dejte vědět sami.`;
  }
  if (!skladPo || !Object.hasOwn(skladPo, cil)) return '';
  const ted = DO_SKLADU.has(order.sklad_stav);
  const po = DO_SKLADU.has(skladPo[cil]);
  if (ted && po) return cil === VYRIZENA ? 'Vyřízení ji z expedice do skladu nevyřadí.' : '';
  if (ted) return cil === STORNOVANA ? 'Do skladu už nepůjde.' : 'Do skladu pak nepůjde.';
  if (po && !kadence?.pristi) return 'Do skladu ji pak půjde poslat ručně, automat neposílá.';
  if (po && skladPo[cil] === 'blokovano') return `Příští expedice (${kadence.pristi}) ji zkusí poslat znovu, minule ji zadržela.`;
  if (po) return `Do skladu pak půjde v příští expedici (${kadence.pristi}).`;
  return '';
}

/** Vysvětlení k Vyřízena (bez nadpisu). */
function otazkaVyrizeni(order, { invoice, balik, bezZbozi }) {
  if (invoice) return `Faktura ${invoice.number} už existuje, nová nevznikne a zákazníkovi se nic nepošle.`;
  const vety = [];
  const tracking = text(order.tracking_number);
  if (!text(order.email)) {
    vety.push('Vystaví se faktura. Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
  } else if (tracking) {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem se sledovacím číslem zásilky.');
  } else if (bezZbozi) {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem.');
  } else if (balik?.stav === 'podat') {
    vety.push('Nejdřív se přes web e-shopu podá balík do Zásilkovny, pak se vystaví faktura a zákazník ji dostane'
      + ' e-mailem se sledovacím číslem. Když se balík nepodá, e-mail odejde bez něj.');
  } else if (balik?.stav === 'probiha') {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem. Předchozí podání balíku ještě nemá odpověď:'
      + ' když číslo zásilky do té doby nedorazí, e-mail odejde bez něj.');
  } else {
    vety.push('Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.');
  }
  // uhradaFakturyObjednavky (src/danovy-doklad.js): dobírka nezaplacená, karta vždy zaplacená.
  if (order.payment_method === 'Dobírka') vety.push('Faktura bude nezaplacená, zákazník platí při převzetí.');
  if (order.payment_method === 'Platba kartou' && !order.paid_at && !['Zaplaceno', VYRIZENA].includes(order.status)) {
    vety.push(order.status === NEZDARILA
      ? 'Platba kartou se nezdařila, faktura se přesto vystaví jako zaplacená.'
      : 'Platba kartou zatím není potvrzená, faktura se přesto vystaví jako zaplacená.');
  }
  return spoj(vety);
}

/** Vysvětlení ke Stornována (bez nadpisu a bez e-mailu, ten je zaškrtávátko v okně). */
function otazkaStorna(order, { invoice, balik, sledovani, nakupy }) {
  const vety = [];
  if (!text(order.email)) vety.push('Objednávka nemá e-mail, zákazníkovi se nic nepošle.');
  if (invoice) vety.push(`Faktura ${invoice.number} zůstane, storno ji nezruší.`);
  const zasilka = (balik?.stav === 'stitek' && balik.zobrazeni) || text(order.tracking_number);
  if (zasilka) vety.push(`Zásilku ${zasilka} storno v One SEIL nezruší.`);
  if (sledovani?.ceka) vety.push('Po převzetí zásilky se už sama nevyřídí.');
  const otevrene = (Array.isArray(nakupy) ? nakupy : []).filter((n) => n?.otevrena).map((n) => n.cislo);
  if (otevrene.length) {
    vety.push(otevrene.length === 1
      ? `Vydaná objednávka ${otevrene[0]} u dodavatele zůstane.`
      : `Vydané objednávky ${otevrene.join(', ')} u dodavatele zůstanou.`);
  }
  return spoj(vety);
}

/** Vysvětlení k Přijata (bez nadpisu). */
function otazkaPrijeti(order, { invoice }) {
  const vety = [invoice ? `Faktura ${invoice.number} zůstane a zákazníkovi se nic nepošle.` : 'Zákazníkovi se nic nepošle.'];
  // prekazkaBalikuSql a podminka expedice (src/expedice.js): karta jen se stavem Zaplaceno nebo Vyřízena.
  // Zaplacená karta (paid_at) vrácená ze storna na tom je po přepnutí stejně.
  if (order.payment_method === 'Platba kartou' && (order.paid_at || ['Zaplaceno', VYRIZENA].includes(order.status))
      && !text(order.tracking_number)) {
    vety.push('Platba kartou se pak pro expedici ani podání balíku nepočítá jako zaplacená.');
  }
  return spoj(vety);
}

/**
 * Volby výběru stavu v záhlaví detailu. Vrací pole
 * { hodnota, popisek, vybrana, vypnuta, otazka, nadpis, ano, nebezpecne, volba }
 * v pořadí výběru:
 *   - stav mimo `stavy` (Zaplaceno, Čeká na platbu … z e-shopu, prázdný)
 *     první, vybraný a vypnutý (formulář ho neodešle);
 *   - `stavy` v jejich pořadí, dnešní vybraný bez otázky;
 *   - Vyřízena u převodu bez zaplacené zálohovky a bez faktury vypnutá
 *     s popiskem „Vyřízena (čeká na platbu)“, routa ji i tak odmítne.
 * `otazka` je vysvětlení pod nadpisem okna (smí být prázdné), `volba` jméno
 * zaškrtávátka formuláře, které okno ukáže (e-mail o stornu), jinak ''.
 *
 *   order      řádek objednávky se `sklad_stav` (objednavkySeStavemSkladu)
 *   stavy      stavy, na které jde přepnout (ORDER_STATUSES)
 *   invoice    vydaná faktura { number } nebo null (táž jako vyřízení)
 *   proforma   zálohová faktura { status } nebo null (táž jako vyřízení)
 *   balik      stavBalikuProDetail: { stav, zobrazeni }
 *   bezZbozi   objednávka bez řádku zboží (jen práce a doprava)
 *   maSklad    e-shop má adresu skladu (shops.warehouse_email)
 *   skladPo    { [stav]: sklad_stav } po přepnutí (stavSkladuPoZmene)
 *   kadence    { pristi } příští automatická expedice, bez automatu bez ní
 *   sledovani  { ceka } automat objednávku vyřídí po převzetí zásilky
 *   nakupy     vydané objednávky zboží k objednávce ({ cislo, otevrena })
 */
export function volbyStavu(order, {
  stavy = [PRIJATA, VYRIZENA, STORNOVANA], invoice = null, proforma = null, balik = null, bezZbozi = false,
  maSklad = false, skladPo = {}, kadence = null, sledovani = null, nakupy = [],
} = {}) {
  const ted = text(order?.status);
  const cislo = `#${order?.order_number ?? ''}`;
  const volby = [];
  const prazdna = { otazka: '', nadpis: '', ano: '', nebezpecne: false, volba: '' };

  if (!stavy.includes(ted)) {
    volby.push({ hodnota: ted, popisek: ted || 'Bez stavu', vybrana: true, vypnuta: true, ...prazdna });
  }

  for (const s of stavy) {
    if (s === ted) {
      volby.push({ hodnota: s, popisek: s, vybrana: true, vypnuta: false, ...prazdna });
      continue;
    }
    const sklad = vetaSkladu(s, { order, maSklad, skladPo, kadence });
    if (s === VYRIZENA) {
      if (cekaNaPlatbu(order, { invoice, proforma })) {
        volby.push({ hodnota: s, popisek: VYRIZENA_CEKA_NA_PLATBU, vybrana: false, vypnuta: true, ...prazdna });
        continue;
      }
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: spoj([otazkaVyrizeni(order, { invoice, balik, bezZbozi }), sklad]),
        nadpis: `Vyřídit objednávku ${cislo}?`, ano: 'Vyřídit', nebezpecne: false, volba: '',
      });
    } else if (s === STORNOVANA) {
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: spoj([otazkaStorna(order, { invoice, balik, sledovani, nakupy }), sklad]),
        nadpis: `Stornovat objednávku ${cislo}?`, ano: 'Stornovat', nebezpecne: true,
        volba: text(order.email) ? VOLBA_EMAILU_STORNA : '',
      });
    } else if (s === PRIJATA) {
      const vratit = [VYRIZENA, STORNOVANA].includes(ted);
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: spoj([otazkaPrijeti(order, { invoice }), sklad]),
        nadpis: vratit ? `Vrátit objednávku ${cislo} do stavu Přijata?` : `Přepnout objednávku ${cislo} na Přijata?`,
        ano: vratit ? 'Vrátit' : 'Přepnout', nebezpecne: false, volba: '',
      });
    } else {
      volby.push({
        hodnota: s, popisek: s, vybrana: false, vypnuta: false,
        otazka: sklad, nadpis: `Změnit stav objednávky ${cislo} na ${s}?`, ano: 'Změnit stav', nebezpecne: false, volba: '',
      });
    }
  }
  return volby;
}
