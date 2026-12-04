// Nabídka k poptávce e-mailem: za koho odejde, náhled a odeslání.
//
// Odesílatel: e-shop s vyplněnou identitou e-mailů posílá svým jménem
// (zákaznická pošta, src/brand.js). Poptávka bez e-shopu nebo e-shop bez
// identity (Isvana před spuštěním) posílá jako SEIL (firemní pošta) a
// odpovědi chodí do schránky poptávek e-shopu, jinak do firemní. Skrytá kopie
// jde vždy do schránky, kam chodí odpovědi, ať je odeslaná nabídka vidět i
// v poště. Rozhodnutí majitele z 4. 12. 2026.
//
// Po odeslání: historie (komu, za koho, předmět), stav Nabídka odeslaná
// (jen dopředu, src/poptavky.js posunStavu) a lhůta uchování se prodlouží
// na dnes + uchování e-shopu, nikdy nezkrátí.

import { BrandIncompleteError, brandForShopId, brandReplyTo, brandSender } from './brand.js';
import { companyReplyToFor, companySenderFor, emailNabidkyPoptavky, sendNabidkaPoptavkyEmail } from './email.js';
import { prazskeDatum } from './prazsky-cas.js';
import {
  nastaveniPoptavek, poptavkaDetail, popisStavu, posunStavu, smazatPoPoZprave, soucetRadku, zapisUdalost,
} from './poptavky.js';

/** Proč nabídka odejít nemůže; texty pro detail i náhled. */
export const PREKAZKY_NABIDKY = Object.freeze({
  objednavka: 'Z poptávky už vznikla objednávka, nabídka se neposílá.',
  email: 'Poptávka nemá e-mail zákazníka. Doplňte ho v kartě Zákazník.',
  radky: 'Nabídka nemá žádný řádek. Doplňte řádky tužkou v kartě Nabídka.',
});

export function prekazkaNabidky(p, polozky) {
  if (p.shop_order_id) return 'objednavka';
  if (!p.email) return 'email';
  if (!polozky?.length) return 'radky';
  return null;
}

/**
 * Za koho nabídka odejde: { brand, issuer, audience, from, replyTo, bcc,
 * jmeno, duvod }. `duvod` je vyplněný, když se posílá jako SEIL místo e-shopu.
 */
export async function odesilatelNabidky(sql, p) {
  const [issuer = {}] = await sql`SELECT * FROM company_settings LIMIT 1`;
  if (p.shop_id) {
    try {
      const brand = await brandForShopId(p.shop_id);
      const odpovedi = brandReplyTo(brand) || '';
      return {
        brand, issuer, audience: 'customer', from: brandSender(brand),
        replyTo: odpovedi, bcc: odpovedi, jmeno: brand.name, duvod: '',
      };
    } catch (err) {
      if (!(err instanceof BrandIncompleteError)) throw err;
    }
  }
  const nastaveni = await nastaveniPoptavek(sql, p.shop_id);
  const odpovedi = nastaveni.email_upozorneni || companyReplyToFor(issuer) || 'info@seil.cz';
  return {
    brand: null, issuer, audience: 'company', from: companySenderFor(issuer),
    replyTo: odpovedi, bcc: odpovedi, jmeno: issuer.name || 'SEIL',
    duvod: p.shop_id ? 'e-shop nemá vyplněnou identitu e-mailů' : 'poptávka nemá e-shop',
  };
}

/** Všechno pro stránku náhledu: detail, odesílatel, předmět, HTML a případná překážka. */
export async function nahledNabidky(sql, id) {
  const data = await poptavkaDetail(sql, id);
  if (!data) return null;
  const odesilatel = await odesilatelNabidky(sql, data.poptavka);
  const { subject, html } = emailNabidkyPoptavky({
    poptavka: data.poptavka, polozky: data.polozky, brand: odesilatel.brand, issuer: odesilatel.issuer,
  });
  return { ...data, odesilatel, subject, html, prekazka: prekazkaNabidky(data.poptavka, data.polozky) };
}

// Běží jeden proces (docs/nasazeni.md): souběžné odeslání téže nabídky
// (dvojklik, druhé okno) zastaví tahle množina, další pokus do minuty
// po odeslání čas v databázi.
const odesilaSe = new Set();

/**
 * Odešle nabídku zákazníkovi a zapíše výsledek. Vrací { ok: true },
 * { nenalezena: true }, nebo { chyba: kód } (PREKAZKY_NABIDKY, 'brzy', 'odeslani').
 */
export async function odeslatNabidku(sql, id, { uzivatelId = null, log = null } = {}) {
  if (odesilaSe.has(id)) return { chyba: 'brzy' };
  odesilaSe.add(id);
  try {
    const data = await poptavkaDetail(sql, id);
    if (!data) return { nenalezena: true };
    const { poptavka: p, polozky } = data;
    const prekazka = prekazkaNabidky(p, polozky);
    if (prekazka) return { chyba: prekazka };

    const [{ nedavno }] = await sql`
      SELECT COALESCE(nabidka_odeslana_at > NOW() - INTERVAL '1 minute', FALSE) AS nedavno FROM poptavky WHERE id = ${id}
    `;
    if (nedavno) return { chyba: 'brzy' };

    const odesilatel = await odesilatelNabidky(sql, p);
    let vysledek;
    try {
      vysledek = await sendNabidkaPoptavkyEmail({ poptavka: p, polozky, odesilatel });
    } catch (err) {
      log?.error({ err, poptavka: id }, 'Nabídku poptávky se nepodařilo odeslat');
      await zapisUdalost(sql, id, 'upozorneni', `Nabídka na ${p.email} neodešla: ${err.message}`, {}, uzivatelId);
      return { chyba: 'odeslani' };
    }

    const dnes = prazskeDatum(new Date());
    await sql.begin(async (tx) => {
      const [akt] = await tx`SELECT stav, smazat_po FROM poptavky WHERE id = ${id} FOR UPDATE`;
      if (!akt) return;
      const stav = posunStavu(akt.stav, 'nabidka_odeslana');
      await tx`
        UPDATE poptavky SET nabidka_odeslana_at = NOW(), stav = ${stav},
               smazat_po = ${smazatPoPoZprave(akt.smazat_po, dnes, p.uchovani_mesicu)},
               modified_by = ${uzivatelId}, modified_at = NOW()
         WHERE id = ${id}
      `;
      await zapisUdalost(tx, id, 'nabidka', `Nabídka odeslána na ${p.email} za ${odesilatel.jmeno}: „${vysledek.subject}“`, {
        komu: p.email, od: odesilatel.from, kopie: odesilatel.bcc || null, predmet: vysledek.subject,
        soucet: soucetRadku(polozky), radku: polozky.length, zprava: vysledek.id || null,
      }, uzivatelId);
      if (stav !== akt.stav) {
        await zapisUdalost(tx, id, 'stav', `Stav: ${popisStavu(akt.stav)} → ${popisStavu(stav)} (odeslaná nabídka)`,
          { z: akt.stav, na: stav, automaticky: true }, uzivatelId);
      }
    });
    // Do logu jen identifikátory, ne adresa zákazníka.
    log?.info({ poptavka: id, cislo: p.cislo, shopId: p.shop_id, zprava: vysledek.id || null, userId: uzivatelId }, 'Nabídka poptávky odeslána');
    return { ok: true };
  } finally {
    odesilaSe.delete(id);
  }
}
