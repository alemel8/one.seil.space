// „Váš kus je na cestě“: e-mail zákazníkovi, že dopravce převzal balík s jeho
// kusem na míru.
//
// Objednávku po převzetí vyřídí sledování zásilek, jenže fakturu má zákazník už
// od zaplacení a vyřízení mu nic nepošle (src/vyrizeni-objednavky.js). Od platby
// do hotového kusu přitom uběhnou týdny. Posílá ho zapsatStavZasilky()
// v src/pletarky-kus.js, tedy jen u balíku, ve kterém kus opravdu jede.
//
// Jednou na číslo zásilky: záznam `na-ceste` v historii poptávky vznikne až po
// odeslání. Když e-mail neodejde, zkusí se znovu s dalším dotazem na dopravce,
// nejdéle ZKOUSET_HODIN od prvního hlášení o převzetí. Víc ne: tak dlouho drží
// Resend klíč proti dvojímu odeslání (24 h), a zpráva by pak už mohla přijít po
// balíku. Nezdar je v historii poptávky jednou.
//
// Do logu a historie jen id a číslo zásilky, nikdy jméno ani adresa.

import { sendKusNaCeste } from './email.js';
import { formatujCisloZasilky } from './expedice.js';
import { zapisUdalost } from './poptavky.js';
import { textChyby, znackaProPletarky } from './pletarky-rozeslani.js';
import { maEmail } from './pletarky-otazky.js';

/** Jak dlouho od prvního hlášení dopravce se e-mail zkouší odeslat. */
export const ZKOUSET_HODIN = 20;

const AKCE = 'na-ceste';
const AKCE_CHYBA = 'na-ceste-chyba';

/**
 * Pošle e-mail k zásilce `cislo` (normalizované), když ještě neodešel a dopravce
 * balík převzal před chvílí. Kdy je kus v balíku a že ještě není doručený, hlídá
 * volající. `posli` a `znacka` jdou podstrčit v testech. Nevyhazuje.
 *
 * Vrací 'odeslano' | 'neodeslano' | 'bez-emailu' | null (není co poslat).
 */
export async function oznamitNaCeste(sql, { poptavkaId, orderId, cislo }, { posli = sendKusNaCeste, znacka = znackaProPletarky, log = null } = {}) {
  const zapis = (text, akce) => zapisUdalost(sql, poptavkaId, 'pletarky', text, { akce, zasilka: cislo }, null);
  let q;
  try {
    [q] = await sql`
      SELECT p.cislo, p.jazyk, p.shop_id, o.email, o.order_number,
             EXISTS (SELECT 1 FROM poptavky_udalosti u WHERE u.poptavka_id = p.id
                        AND u.detail @> ${sql.json({ akce: AKCE_CHYBA, zasilka: cislo })}) AS chyba_zapsana
        FROM poptavky p JOIN shop_orders o ON o.id = ${orderId}
       WHERE p.id = ${poptavkaId} AND o.status <> 'Stornována'
         AND EXISTS (SELECT 1 FROM poptavky_udalosti u WHERE u.poptavka_id = p.id
                        AND u.detail @> ${sql.json({ akce: 'predano', zasilka: cislo, od_dopravce: true })}
                        AND u.created_at > NOW() - make_interval(hours => ${ZKOUSET_HODIN}))
         AND NOT EXISTS (SELECT 1 FROM poptavky_udalosti u WHERE u.poptavka_id = p.id
                            AND u.detail @> ${sql.json({ akce: AKCE, zasilka: cislo })})`;
    if (!q) return null;
    if (!maEmail(q.email)) {
      if (!q.chyba_zapsana) await zapis('Zákazník nedostal e-mail, že je kus na cestě: objednávka nemá platnou adresu', AKCE_CHYBA);
      return 'bez-emailu';
    }
    const z = await znacka(q.shop_id);
    if (z.duvod) throw Object.assign(new Error('chybí značka e-shopu'), { code: 'znacka' });
    const [issuer = {}] = await sql`SELECT name, address, zip, city, ico FROM company_settings LIMIT 1`;
    await posli({
      brand: z.brand, issuer, objednavka: { cislo: q.order_number, email: q.email }, jazyk: q.jazyk,
      zasilka: formatujCisloZasilky(cislo), idempotencyKey: `kus-na-ceste-${orderId}-${cislo}`,
    });
  } catch (err) {
    log?.warn?.({ poptavka: poptavkaId, zasilka: cislo, chyba: textChyby(err) }, 'E-mail zákazníkovi, že je kus na cestě, neodešel');
    if (q && !q.chyba_zapsana) {
      await zapis('E-mail zákazníkovi, že je kus na cestě, se nepodařilo odeslat. Zkusí se znovu.', AKCE_CHYBA).catch(() => {});
    }
    return 'neodeslano';
  }
  try {
    await zapis('Zákazník dostal e-mail, že je kus na cestě', AKCE);
  } catch (err) {
    log?.error?.({ poptavka: poptavkaId, zasilka: cislo, chyba: textChyby(err) }, 'Odeslání e-mailu, že je kus na cestě, se nepodařilo zapsat');
  }
  return 'odeslano';
}
