// Vydaná nabídka e-mailem: za koho odejde, náhled a odeslání.
//
// Odesílatel: e-shop poptávky s vyplněnou identitou e-mailů posílá svým
// jménem (zákaznická pošta, src/brand.js). Nabídka bez e-shopu nebo e-shop
// bez identity (Isvana před spuštěním) posílá jako SEIL (firemní pošta)
// a odpovědi chodí do schránky poptávek e-shopu, jinak do firemní. Skrytá
// kopie jde vždy do schránky, kam chodí odpovědi, ať je odeslaná nabídka
// vidět i v poště. Rozhodnutí majitele z 4. 12. 2026.
//
// Postup bez dvojího odeslání a bez přepsání rozhodnutí (plán etapy 2a):
//   1. kontrola v procesu (dvojklik v jednom procesu, docs/nasazeni.md);
//   2. pod zámkem poptávky a jejích nabídek (zamkniNabidky) stav, překážky
//      a zábor odesila_od; zábor mladší než minuta nebo odeslání před
//      chvílí vrátí „brzy“. Během záboru nabídku nejde upravit, schválit,
//      odmítnout ani zrušit, takže zákazník dostane přesně to, co se pak
//      schválí;
//   3. e-mail mimo transakci, zámek poptávky se při něm nedrží;
//   4. pod zámkem dokončení: stav se přepne podmíněně (jen z Rozpracované
//      nebo Odeslané), snímek odeslaného obsahu jde do historie, poptávka
//      se posune na Nabídka odeslaná (jen dopředu, posunStavu) a lhůta
//      uchování se prodlouží (smazatPoPoZprave, nikdy nezkrátí). Když
//      nabídka mezitím skončila, zapíše se jen, že e-mail odešel po
//      uzavření;
//   5. když e-mail selže, zábor se uvolní a do historie jde upozornění.

import { BrandIncompleteError, brandForShopId, brandReplyTo, brandSender } from './brand.js';
import { companyReplyToFor, companySenderFor, emailNabidky, sendNabidkaEmail } from './email.js';
import { prazskeDatum } from './prazsky-cas.js';
import {
  nastaveniPoptavek, popisStavu, posunStavu, smazatPoPoZprave, soucetRadku, zapisUdalost,
} from './poptavky.js';
import {
  nabidkaDetail, odesilaSe as zaborBezi, popisStavuNabidky, smiAkci, snimekRadku, zamkniNabidky, zapisUdalostNabidky,
} from './nabidky.js';

/** Proč nabídka odejít nemůže; texty pro detail i náhled. */
export const PREKAZKY_ODESLANI = Object.freeze({
  stav: 'Nabídka je uzavřená (schválená, odmítnutá nebo zrušená), znovu se neposílá.',
  email: 'Nabídka nemá e-mail zákazníka. Doplňte ho tužkou v kartě Zákazník.',
  radky: 'Nabídka nemá žádný řádek. Doplňte řádky tužkou.',
});

export function prekazkaOdeslani(n, polozky) {
  if (!smiAkci(n.stav, 'odeslat')) return 'stav';
  if (!n.email) return 'email';
  if (!polozky?.length) return 'radky';
  return null;
}

/**
 * Za koho nabídka odejde: { brand, issuer, audience, from, replyTo, bcc,
 * jmeno, duvod }. `duvod` je vyplněný, když se posílá jako SEIL místo
 * e-shopu. Bere cokoli se `shop_id` (nabídka z detailu nese e-shop poptávky).
 */
export async function odesilatelNabidky(sql, { shop_id: shopId }) {
  const [issuer = {}] = await sql`SELECT * FROM company_settings LIMIT 1`;
  if (shopId) {
    try {
      const brand = await brandForShopId(shopId);
      const odpovedi = brandReplyTo(brand) || '';
      return {
        brand, issuer, audience: 'customer', from: brandSender(brand),
        replyTo: odpovedi, bcc: odpovedi, jmeno: brand.name, duvod: '',
      };
    } catch (err) {
      if (!(err instanceof BrandIncompleteError)) throw err;
    }
  }
  const nastaveni = await nastaveniPoptavek(sql, shopId);
  const odpovedi = nastaveni.email_upozorneni || companyReplyToFor(issuer) || 'info@seil.cz';
  return {
    brand: null, issuer, audience: 'company', from: companySenderFor(issuer),
    replyTo: odpovedi, bcc: odpovedi, jmeno: issuer.name || 'SEIL',
    duvod: shopId ? 'e-shop nemá vyplněnou identitu e-mailů' : 'nabídka nemá e-shop',
  };
}

/** Všechno pro stránku náhledu: detail, odesílatel, předmět, HTML a případná překážka. */
export async function nahledNabidky(sql, id) {
  const data = await nabidkaDetail(sql, id);
  if (!data) return null;
  const odesilatel = await odesilatelNabidky(sql, data.nabidka);
  const { subject, html } = emailNabidky({
    nabidka: data.nabidka, polozky: data.polozky, brand: odesilatel.brand, issuer: odesilatel.issuer,
  });
  return { ...data, odesilatel, subject, html, prekazka: prekazkaOdeslani(data.nabidka, data.polozky) };
}

// Běží jeden proces (docs/nasazeni.md): souběžné odeslání téže nabídky
// (dvojklik, druhé okno) zastaví nejdřív tahle množina, mezi procesy
// zábor odesila_od a čas odeslání v databázi.
const odesilaSeVProcesu = new Set();

/** Odeslaná před méně než minutou: druhé kliknutí ji znovu neposílá. */
const PRED_CHVILI_MS = 60_000;

/**
 * Odešle nabídku zákazníkovi a zapíše výsledek. Vrací { ok: true },
 * { ok: true, poUzavreni: stav }, { nenalezena: true }, nebo { chyba: kód }
 * (PREKAZKY_ODESLANI, 'brzy', 'odeslani').
 */
export async function odeslatNabidku(sql, id, { uzivatelId = null, log = null } = {}) {
  if (odesilaSeVProcesu.has(id)) return { chyba: 'brzy' };
  odesilaSeVProcesu.add(id);
  try {
    // 2. Zábor pod zámkem.
    const zabor = await sql.begin(async (tx) => {
      const zamceno = await zamkniNabidky(tx, { nabidkaId: id });
      if (!zamceno) return { nenalezena: true };
      const n = zamceno.nabidka;
      const polozky = await tx`SELECT sku, nazev, pocet, cena_za_kus, poznamka FROM nabidky_polozky
                                WHERE nabidka_id = ${id} ORDER BY poradi, id`;
      const prekazka = prekazkaOdeslani(n, polozky);
      if (prekazka) return { chyba: prekazka };
      if (zaborBezi(n)) return { chyba: 'brzy' };
      if (n.odeslana_at && Date.now() - new Date(n.odeslana_at).getTime() < PRED_CHVILI_MS) return { chyba: 'brzy' };
      await tx`UPDATE nabidky SET odesila_od = NOW() WHERE id = ${id}`;
      return { n, polozky, poptavka: zamceno.poptavka };
    });
    if (!zabor.n) return zabor;
    const { n, polozky, poptavka: p } = zabor;

    // 3. E-mail mimo transakci.
    const cislaNabidky = { ...n, poptavka_cislo: p.cislo };
    let odesilatel;
    let vysledek;
    try {
      odesilatel = await odesilatelNabidky(sql, { shop_id: p.shop_id });
      vysledek = await sendNabidkaEmail({ nabidka: cislaNabidky, polozky, odesilatel });
    } catch (err) {
      // 5. Selhání: zábor pryč, důvod do historie nabídky.
      log?.error({ err, nabidka: id }, 'Nabídku se nepodařilo odeslat');
      await sql.begin(async (tx) => {
        await tx`UPDATE nabidky SET odesila_od = NULL WHERE id = ${id}`;
        await zapisUdalostNabidky(tx, id, 'upozorneni', `Nabídka na ${n.email} neodešla: ${err.message}`, {}, uzivatelId);
      }).catch((e) => log?.error({ err: e, nabidka: id }, 'zábor odeslání nabídky se nepodařilo uvolnit'));
      return { chyba: 'odeslani' };
    }

    // 4. Dokončení pod zámkem.
    const soucet = soucetRadku(polozky);
    const snimek = {
      komu: n.email, od: odesilatel.from, kopie: odesilatel.bcc || null, predmet: vysledek.subject,
      radky: snimekRadku(polozky), soucet, text: n.text, plati_do: n.plati_do, jazyk: n.jazyk, zprava: vysledek.id || null,
    };
    const dnes = prazskeDatum(new Date());
    const konec = await sql.begin(async (tx) => {
      const zamceno = await zamkniNabidky(tx, { nabidkaId: id });
      // Nabídka zmizela i s poptávkou (smazání čeká na zámek, odeslanou ale nesmaže).
      if (!zamceno) return { zmizela: true };
      const ted = zamceno.nabidka;
      const [prepnuta] = await tx`
        UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW(), odesila_od = NULL,
               modified_by = ${uzivatelId}, modified_at = NOW()
         WHERE id = ${id} AND stav IN ('rozpracovana', 'odeslana')
        RETURNING id`;
      if (!prepnuta) {
        await tx`UPDATE nabidky SET odesila_od = NULL WHERE id = ${id}`;
        await zapisUdalostNabidky(tx, id, 'upozorneni',
          `E-mail s nabídkou odešel na ${n.email} až po uzavření nabídky (${popisStavuNabidky(ted.stav)}). Stav se nemění.`,
          snimek, uzivatelId);
        return { poUzavreni: ted.stav };
      }
      await zapisUdalostNabidky(tx, id, 'odeslana', `Nabídka odeslána na ${n.email} za ${odesilatel.jmeno}: „${vysledek.subject}“`,
        snimek, uzivatelId);

      const pop = zamceno.poptavka;
      const [{ mesicu }] = await tx`
        SELECT COALESCE((SELECT uchovani_mesicu FROM shop_poptavky WHERE shop_id = ${pop.shop_id}), 12) AS mesicu`;
      const stav = posunStavu(pop.stav, 'nabidka_odeslana');
      await tx`
        UPDATE poptavky SET stav = ${stav}, smazat_po = ${smazatPoPoZprave(pop.smazat_po, dnes, mesicu)},
               modified_by = ${uzivatelId}, modified_at = NOW()
         WHERE id = ${pop.id}`;
      await zapisUdalost(tx, pop.id, 'nabidka', `Nabídka ${n.cislo} odeslána na ${n.email} za ${odesilatel.jmeno}`,
        { nabidkaId: id, cislo: n.cislo, komu: n.email, predmet: vysledek.subject, soucet }, uzivatelId);
      if (stav !== pop.stav) {
        await zapisUdalost(tx, pop.id, 'stav', `Stav: ${popisStavu(pop.stav)} → ${popisStavu(stav)} (odeslaná nabídka ${n.cislo})`,
          { z: pop.stav, na: stav, automaticky: true }, uzivatelId);
      }
      return { ok: true };
    });
    // Do logu jen identifikátory, ne adresa zákazníka.
    log?.info({ nabidka: id, cislo: n.cislo, poptavka: p.id, shopId: p.shop_id, zprava: vysledek.id || null,
      poUzavreni: konec.poUzavreni ?? null, userId: uzivatelId }, 'Nabídka odeslána');
    return konec.poUzavreni ? { ok: true, poUzavreni: konec.poUzavreni } : { ok: true };
  } finally {
    odesilaSeVProcesu.delete(id);
  }
}
